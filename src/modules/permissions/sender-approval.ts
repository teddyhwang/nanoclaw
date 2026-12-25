/**
 * Unknown senders. They stay out until an owner or admin adds them.
 * `request_approval` groups tell an owner once (notifyUnknownSender);
 * `decline_notify` groups decline politely and tell the owner, at most once a
 * day (declineAndNotify). Both use the pending_sender_approvals UNIQUE key to
 * remember what was sent.
 */
import { approvalPromptDisabled } from '../approvals/recipient-policy.js';
import { quoteForCard } from '../../card-text.js';
import { getAgentGroup, getAllAgentGroups } from '../../db/agent-groups.js';
import { getMessagingGroup } from '../../db/messaging-groups.js';
import { getDeliveryAdapter } from '../../delivery.js';
import { log } from '../../log.js';
import { logId } from '../../log-id.js';
import type { InboundEvent } from '../../channels/adapter.js';
import { pickApprovalDelivery, pickApprover } from '../approvals/primitive.js';
import {
  clearDeclineStamp,
  createPendingSenderApproval,
  getDeclineStampAt,
  hasInFlightSenderApproval,
  deletePendingSenderApproval,
  upsertDeclineStamp,
} from './db/pending-sender-approvals.js';
import { getOwners } from './db/user-roles.js';
import { getUser } from './db/users.js';

function generateId(): string {
  return `nsa-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export interface NotifyUnknownSenderInput {
  messagingGroupId: string;
  agentGroupId: string;
  senderIdentity: string; // namespaced user id (channel_type:handle)
  senderName: string | null;
  event: InboundEvent;
}

/**
 * Tell an owner or admin about an unknown sender, once. The sender stays out
 * until added; nothing waits on the message. The row only records that the
 * notice was sent, and is removed when the send fails.
 */
export async function notifyUnknownSender(input: NotifyUnknownSenderInput): Promise<void> {
  const { messagingGroupId, agentGroupId, senderIdentity, senderName } = input;

  // A stale decline stamp (mg was decline_notify before) occupies the
  // UNIQUE(messaging_group_id, sender_identity) key this marker needs.
  await clearDeclineStamp(messagingGroupId, senderIdentity);
  if (await hasInFlightSenderApproval(messagingGroupId, senderIdentity)) return;

  const originMg = await getMessagingGroup(messagingGroupId);
  const originChannelType = originMg?.channel_type ?? '';
  const target = await pickApprovalDelivery(await pickApprover(agentGroupId), originChannelType, originMg?.instance);
  const adapter = getDeliveryAdapter();
  if (!target || !adapter) {
    log.warn('Unknown sender notice skipped — no reachable owner or admin', {
      messagingGroupId,
      agentGroupId,
      senderIdentity: logId(senderIdentity),
    });
    return;
  }
  if (approvalPromptDisabled(target.userId)) {
    log.warn('Unknown sender notice skipped: this recipient is not to be messaged');
    return;
  }

  const who =
    senderName && senderName !== senderIdentity
      ? `${quoteForCard(senderName)} (${quoteForCard(senderIdentity)})`
      : quoteForCard(senderIdentity);
  const where = originMg?.name ? quoteForCard(originMg.name) : `a ${originChannelType} chat`;
  const agentName = (await getAgentGroup(agentGroupId))?.name ?? agentGroupId;
  const text =
    `${who} wrote to your agent ${quoteForCard(agentName)} in ${where} on ${originChannelType}. ` +
    `Their messages are ignored until you add them. To add them, ask that agent, or run ` +
    `\`ncl members add --user ${senderIdentity} --group ${agentGroupId}\`.`;

  const id = generateId();
  await createPendingSenderApproval({
    id,
    messaging_group_id: messagingGroupId,
    agent_group_id: agentGroupId,
    sender_identity: senderIdentity,
    sender_name: senderName,
    original_message: '{}',
    approver_user_id: target.userId,
    created_at: new Date().toISOString(),
    title: 'Unknown sender',
    question: text,
    options_json: '[]',
  });
  try {
    await adapter.deliver(
      target.messagingGroup.channel_type,
      target.messagingGroup.platform_id,
      null,
      'chat-sdk',
      JSON.stringify({ text }),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      target.messagingGroup.instance,
    );
    log.info('Unknown sender notice sent', { messagingGroupId, senderIdentity: logId(senderIdentity) });
  } catch (err) {
    await deletePendingSenderApproval(id);
    log.warn('Unknown sender notice failed', { messagingGroupId, err });
  }
}

// ── Decline-and-notify (unknown_sender_policy = 'decline_notify') ──

/** At most one decline + one FYI per (sender, messaging group) per this window. */
export const DECLINE_NOTIFY_DEDUPE_MS = 24 * 60 * 60 * 1000;

/** Stamp key for a sender the resolver couldn't identify — the messaging
 *  group (a 1:1 DM) still keys the pair, so dedupe holds. */
const UNKNOWN_SENDER_KEY = 'unknown';

/** First owner with a display_name, for the decline copy. */
async function ownerDisplayName(): Promise<string | null> {
  for (const owner of await getOwners()) {
    const name = (await getUser(owner.user_id))?.display_name;
    if (name && name.length > 0) return name;
  }
  return null;
}

export interface DeclineAndNotifyInput {
  messagingGroupId: string;
  /** Approver-resolution anchor; null falls back to global admins/owners. */
  agentGroupId: string | null;
  senderIdentity: string | null; // namespaced user id, when resolvable
  senderName: string | null;
  event: InboundEvent;
  /** Override when the decline is scoped to the conversation, not the sender. */
  dedupeKey?: string;
  /** Override the sender-facing decline copy. */
  declineText?: string;
  /** Override the owner-facing FYI copy; null sends no FYI. */
  fyiText?: string | null;
}

/**
 * The decline_notify continuation: (a) a short polite decline sent as the
 * bot into the sender's DM, (b) a one-line informational FYI to the owner's
 * DM — plain text, NOT an approval card, no buttons. Grants stay explicit
 * (`ncl members add` / a future allow affordance). Callers record the
 * dropped message; dedupe is self-contained here — a persisted decline
 * stamp (pending_sender_approvals shape) suppresses repeats for 24h.
 */
export async function declineAndNotify(input: DeclineAndNotifyInput): Promise<void> {
  const { messagingGroupId, agentGroupId, senderIdentity, senderName, event } = input;

  // Dedupe: at most one decline + FYI per (sender, messaging group) per 24h.
  const senderKey = input.dedupeKey ?? senderIdentity ?? UNKNOWN_SENDER_KEY;
  const stampedAt = await getDeclineStampAt(messagingGroupId, senderKey);
  if (stampedAt && Date.now() - new Date(stampedAt).getTime() < DECLINE_NOTIFY_DEDUPE_MS) {
    log.debug('decline_notify deduped — declined within the last 24h', {
      messagingGroupId,
      senderIdentity: logId(senderIdentity),
    });
    return;
  }

  const adapter = getDeliveryAdapter();
  if (!adapter) {
    log.error('decline_notify skipped — no delivery adapter is wired', { messagingGroupId });
    return;
  }

  // Persist the stamp before sending: a delivery hiccup must not turn into a
  // decline storm on the sender's next message. FK needs a real agent group —
  // fall back to the first one (same reference-group pattern as the channel
  // card flow); with zero agent groups the stamp is skipped (no dedupe, rare
  // bootstrap state) but the decline still goes out.
  const stampAgentGroupId = agentGroupId ?? (await getAllAgentGroups())[0]?.id;
  if (stampAgentGroupId) {
    await upsertDeclineStamp({
      messaging_group_id: messagingGroupId,
      agent_group_id: stampAgentGroupId,
      sender_identity: senderKey,
      sender_name: senderName,
      original_message: JSON.stringify(event),
    });
  } else {
    log.debug('decline_notify stamp skipped — no agent groups exist', { messagingGroupId });
  }

  const originMg = await getMessagingGroup(messagingGroupId);

  // (a) Polite decline in the sender's DM, as the bot. Instance-addressed so
  // a per-agent bot identity registered as its own adapter instance
  // answers as itself.
  const owner = await ownerDisplayName();
  const declineText = input.declineText ?? `I'm ${owner ?? 'my owner'}'s personal agent — I can't help you directly.`;
  try {
    await adapter.deliver(
      event.channelType,
      event.platformId,
      null,
      'chat-sdk',
      JSON.stringify({ text: declineText }),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      originMg?.instance ?? event.instance,
    );
  } catch (err) {
    log.warn('decline_notify: decline delivery failed', { messagingGroupId, err });
  }
  if (input.fyiText === null) {
    log.info('decline_notify handled — owner FYI not requested', {
      messagingGroupId,
      senderIdentity: logId(senderIdentity),
    });
    return;
  }

  // (b) Owner FYI — informational one-liner through the same owner/admin DM
  // resolution the other notices use.
  const approvers = await pickApprover(agentGroupId);
  if (approvers.length === 0) {
    log.warn('decline_notify FYI skipped — no owner or admin configured', {
      messagingGroupId,
      senderIdentity: logId(senderIdentity),
    });
    return;
  }
  const target = await pickApprovalDelivery(approvers, event.channelType, originMg?.instance ?? event.instance);
  if (!target) {
    log.warn('decline_notify FYI skipped — no DM channel for any approver', {
      messagingGroupId,
      senderIdentity: logId(senderIdentity),
    });
    return;
  }

  if (approvalPromptDisabled(target.userId)) {
    log.info('Owner FYI skipped: approval prompting disabled');
    return;
  }
  const senderDisplay = senderName && senderName.length > 0 ? senderName : senderIdentity;
  const who = !senderDisplay
    ? 'An unknown sender'
    : senderIdentity && senderDisplay !== senderIdentity
      ? `${quoteForCard(senderDisplay)} (${quoteForCard(senderIdentity)})`
      : quoteForCard(senderDisplay);
  const fyiText =
    input.fyiText ??
    `FYI: ${who} DMed your agent on ${event.channelType} — I sent a polite decline. Allow them any time with \`ncl members add\`.`;
  try {
    await adapter.deliver(
      target.messagingGroup.channel_type,
      target.messagingGroup.platform_id,
      null,
      'chat-sdk',
      JSON.stringify({ text: fyiText }),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      target.messagingGroup.instance,
    );
    log.info('decline_notify handled — decline sent, owner notified', {
      messagingGroupId,
      senderIdentity: logId(senderIdentity),
      notified: logId(target.userId),
    });
  } catch (err) {
    log.error('decline_notify: owner FYI delivery failed', { messagingGroupId, err });
  }
}
