/**
 * Permissions module — sender resolution + access gate.
 *
 * Registers two hooks into the core router:
 *   1. addSenderResolver — runs before agent resolution. Parses the payload,
 *      derives a namespaced user id, and upserts the `users` row on first
 *      sight. Returns null when the payload doesn't carry enough to identify
 *      a sender.
 *   2. addAccessGate — runs after agent resolution. Enforces the
 *      unknown_sender_policy (strict/request_approval/decline_notify/public) and the
 *      owner/global-admin/scoped-admin/member access hierarchy. Records its
 *      own `dropped_messages` row on refusal (structural drops are recorded
 *      by core).
 *
 * Without this module: sender resolution is a no-op (userId=null); the
 * access gate is not registered and core defaults to allow-all.
 */
import { recordDroppedMessage } from '../../db/dropped-messages.js';
import { setChannelRequestGate, type AccessGateResult } from '../../router.js';
import { addAccessGate, addSenderResolver, addSenderScopeGate } from '../../engine/router-hooks.js';
import type { InboundEvent } from '../../channels/adapter.js';
import { log } from '../../log.js';
import { logId } from '../../log-id.js';
import type { MessagingGroup, MessagingGroupAgent } from '../../types.js';
import { guard } from '../../guard/index.js';
import { sendersAdmit } from './guard.js';
import { canAccessAgentGroup } from './access.js';
import { requestChannelApproval } from './channel-approval.js';
import { getUser, upsertUser } from './db/users.js';
import { declineAndNotify, notifyUnknownSender } from './sender-approval.js';

function extractUser(event: InboundEvent): { userId: string; senderName: string | undefined } | null {
  let content: Record<string, unknown>;
  try {
    content = JSON.parse(event.message.content) as Record<string, unknown>;
  } catch {
    return null;
  }

  // chat-sdk-bridge serializes author info as a nested `author.userId` and
  // does NOT populate top-level `senderId`. Older adapters (v1, native) put
  // `senderId` or `sender` directly at the top level. Check all three.
  const senderIdField = typeof content.senderId === 'string' ? content.senderId : undefined;
  const senderField = typeof content.sender === 'string' ? content.sender : undefined;
  const author =
    typeof content.author === 'object' && content.author !== null
      ? (content.author as Record<string, unknown>)
      : undefined;
  const authorUserId = typeof author?.userId === 'string' ? (author.userId as string) : undefined;
  const senderName =
    (typeof content.senderName === 'string' ? content.senderName : undefined) ??
    (typeof author?.fullName === 'string' ? (author.fullName as string) : undefined) ??
    (typeof author?.userName === 'string' ? (author.userName as string) : undefined);

  // A display label is not a chat-sdk identity. Older native adapters
  // can still supply a sender handle when they have no author object.
  const rawHandle =
    senderIdField ?? authorUserId ?? (author || event.message.kind === 'chat-sdk' ? undefined : senderField);
  if (!rawHandle) return null;

  const userId = rawHandle.includes(':') ? rawHandle : `${event.channelType}:${rawHandle}`;
  return { userId, senderName };
}

async function extractAndUpsertUser(event: InboundEvent): Promise<string | null> {
  const sender = extractUser(event);
  if (!sender) return null;
  const { userId, senderName } = sender;
  if (!(await getUser(userId))) {
    await upsertUser({
      id: userId,
      kind: event.channelType,
      display_name: senderName ?? null,
      created_at: new Date().toISOString(),
    });
  }
  return userId;
}

function safeParseContent(raw: string): { text?: string; sender?: string; senderId?: string } {
  try {
    return JSON.parse(raw);
  } catch {
    return { text: raw };
  }
}

async function handleUnknownSender(
  mg: MessagingGroup,
  userId: string | null,
  agentGroupId: string,
  accessReason: string,
  event: InboundEvent,
): Promise<void> {
  const parsed = safeParseContent(event.message.content);
  const senderName = parsed.sender ?? null;
  const dropRecord = {
    channel_type: event.channelType,
    platform_id: event.platformId,
    user_id: userId,
    sender_name: senderName,
    reason: `unknown_sender_${mg.unknown_sender_policy}`,
    messaging_group_id: mg.id,
    agent_group_id: agentGroupId,
  };

  // The admission decision is the guard's senders.admit decision (./guard.ts)
  // — unknown_sender_policy verbatim: strict → deny, request_approval → tell the owner once,
  // public → allow (short-circuited before the gate). Drop-recording and the
  // notice stay here.
  const decision = await guard(sendersAdmit, {
    actor: userId ? { kind: 'human', userId } : { kind: 'system' },
    payload: {
      messagingGroupId: mg.id,
      agentGroupId,
      senderIdentity: userId,
      policy: mg.unknown_sender_policy,
    },
  });

  if (decision.effect === 'allow') return; // 'public' — handled before the gate; fall through silently.

  const isDeclineNotify = mg.unknown_sender_policy === 'decline_notify';

  log.info(
    isDeclineNotify
      ? 'MESSAGE DROPPED — unknown sender (decline-and-notify policy)'
      : mg.unknown_sender_policy === 'request_approval'
        ? 'MESSAGE DROPPED — unknown sender (request-approval policy)'
        : 'MESSAGE DROPPED — unknown sender (strict policy)',
    {
      messagingGroupId: mg.id,
      agentGroupId,
      userId: logId(userId),
      accessReason,
    },
  );
  await recordDroppedMessage(dropRecord);

  // decline_notify: polite in-DM decline + one-line owner FYI, no
  // card. Fire-and-forget like the notice path — declineAndNotify dedupes
  // itself (24h stamp) and logs failures internally; the sender's message
  // stays dropped either way.
  if (isDeclineNotify) {
    // The decline copy assumes a 1:1 DM surface. The policy is
    // settable on groups (ncl / setup register), where delivering it would
    // post the decline publicly into the channel — treat groups as strict:
    // the drop above stands, nothing is sent.
    if (mg.is_group === 1) {
      log.warn('decline_notify on a group messaging group — treated as strict (no public decline)', {
        messagingGroupId: mg.id,
      });
      return;
    }
    declineAndNotify({
      messagingGroupId: mg.id,
      agentGroupId,
      senderIdentity: userId,
      senderName,
      event,
    }).catch((err) => log.error('decline_notify flow threw', { err }));
    return;
  }

  // Fire-and-forget; pick-approver + delivery + row-insert are all async.
  // If it fails it logs internally — the user's message still stays dropped
  // either way. Requires a resolved userId (senderResolver populates users
  // row before the gate fires); if we got here without one, there's nothing
  // to identify for approval and we just drop silently.
  if (mg.unknown_sender_policy === 'request_approval' && userId) {
    notifyUnknownSender({
      messagingGroupId: mg.id,
      agentGroupId,
      senderIdentity: userId,
      senderName,
      event,
    }).catch((err) => log.error('Unknown sender notice threw', { err }));
  }
}

addSenderResolver(extractAndUpsertUser);

// Embedded hosts register plugins before this module loads. Register on
// the same chain: neither the host nor core may replace the other's denial.
addAccessGate(async (event, userId, mg, agentGroupId, intent): Promise<AccessGateResult> => {
  // Public channels skip the access check entirely.
  if (mg.unknown_sender_policy === 'public') {
    return { allowed: true };
  }

  if (!userId) {
    if (intent === 'context') return { allowed: false, reason: 'unknown_user' };
    await handleUnknownSender(mg, null, agentGroupId, 'unknown_user', event);
    return { allowed: false, reason: 'unknown_user', dropRecorded: true };
  }

  const decision = await canAccessAgentGroup(userId, agentGroupId);
  if (decision.allowed) {
    return { allowed: true };
  }

  if (intent === 'context') return { allowed: false, reason: decision.reason };
  await handleUnknownSender(mg, userId, agentGroupId, decision.reason, event);
  return { allowed: false, reason: decision.reason, dropRecorded: true };
});

/**
 * Per-wiring sender-scope enforcement. Stricter than the messaging-group
 * `unknown_sender_policy` — a wiring can require `sender_scope='known'`
 * (explicit owner / admin / member) even on a 'public' messaging group.
 *
 * 'all' is a no-op; any sender passes. 'known' requires a userId that
 * canAccessAgentGroup accepts (owner, admin, or group member).
 */
addSenderScopeGate(
  async (
    _event: InboundEvent,
    userId: string | null,
    _mg: MessagingGroup,
    agent: MessagingGroupAgent,
  ): Promise<AccessGateResult> => {
    if (agent.sender_scope === 'all') return { allowed: true };
    if (!userId) return { allowed: false, reason: 'unknown_user_scope' };
    const decision = await canAccessAgentGroup(userId, agent.agent_group_id);
    if (decision.allowed) return { allowed: true };
    return { allowed: false, reason: `sender_scope_${decision.reason}` };
  },
);

// ── Unknown channels ──

setChannelRequestGate(async (mg, event) => {
  await requestChannelApproval({ messagingGroupId: mg.id, event });
});
