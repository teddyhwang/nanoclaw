/**
 * Agent-to-agent message routing.
 *
 * Outbound messages with `channel_type === 'agent'` target another agent
 * group rather than a channel. Permission is enforced via `agent_destinations` —
 * the source agent must have a row for the target. Content is copied into the
 * target's inbound DB; if the source message had `files` (from `send_file`),
 * the actual bytes are copied from the source's outbox into the target's
 * `inbox/<a2a-msg-id>/` directory and surfaced to the target agent as
 * `attachments` (existing formatter convention — see formatter.ts:230).
 * The target agent can then forward the file onward via its own `send_file`
 * call using the absolute `/workspace/inbox/<a2a-msg-id>/<filename>` path.
 *
 * Self-messages are always allowed (used for system notes injected back into
 * an agent's own session, e.g. post-approval follow-up prompts).
 *
 * Core delivery.ts dispatches into this via a dynamic import guarded by a
 * `channel_type === 'agent'` check. When the module is absent the check in
 * core throws with a "module not installed" message so retry → mark failed.
 */
import { createHash, randomUUID } from 'node:crypto';
import { peerDeliveryKey, peerDeliveryDigest, serializePeerDelivery } from './peer-delivery.js';
import { getDb } from '../../db/connection.js';
import { reservePeerWake } from './peer-wake-store.js';
import { getMessagePolicy } from './db/agent-message-policies.js';
import { AnchoredDir } from '../../anchored-dir.js';
import { slashCommandName } from '../../slash-command.js';
import { sendBudget, MAX_FILES, MAX_FILE_BYTES, MAX_MESSAGE_FILE_BYTES } from './send-budget.js';
import { fenceForCard, quoteForCard } from '../../card-text.js';
import { MAX_CARD_QUESTION_LENGTH } from '../../channels/ask-question.js';
import { inboxFolderName, isSafeAttachmentName } from '../../attachment-safety.js';
import { getAgentGroup } from '../../db/agent-groups.js';
import { findSessionByAgentGroup, getSession } from '../../db/sessions.js';
import { requestWake } from '../../request-wake.js';
import { GuardDenyError, guard } from '../../guard/index.js';
import { log } from '../../log.js';
import {
  resolveSession,
  sessionDir,
  withExistingMailboxSession,
  writeSessionMessageOnce,
} from '../../session-manager.js';
import type { PendingApproval, Session } from '../../types.js';
import { requestApproval } from '../approvals/index.js';
import { A2A_MESSAGE_GATE_ACTION, a2aSend } from './guard.js';

export { isSafeAttachmentName };
export { A2A_MESSAGE_GATE_ACTION } from './guard.js';

export interface ForwardedAttachment {
  name: string;
  filename: string;
  type: 'file';
  localPath: string;
}

/**
 * Copy file attachments from the source agent's outbox into the target
 * agent's inbox. Returns attachments using the formatter's existing
 * `{name, type, localPath}` convention — target agent reads `localPath`
 * as relative to `/workspace/`, matching how channel-inbound attachments
 * are surfaced today.
 *
 * Missing source files and unsafe (path-traversal) filenames are skipped
 * with a warning rather than failing the whole route — a bad filename
 * reference shouldn't kill the accompanying text.
 */
export function forwardAttachedFiles(source: AttachmentSource, target: AttachmentTarget): ForwardedAttachment[] {
  return writeSnapshot(readSnapshot(source), target);
}

type AttachmentSource = { agentGroupId: string; sessionId: string; messageId: string; filenames: string[] };
type AttachmentTarget = Omit<AttachmentSource, 'filenames'>;
type Snapshot = Array<{ filename: string; bytes: Buffer }>;

function readSnapshot(source: AttachmentSource): Snapshot {
  if (!source.filenames.length || source.filenames.length > MAX_FILES || !isSafeAttachmentName(source.messageId))
    return [];
  let remaining = MAX_MESSAGE_FILE_BYTES;
  const result: Snapshot = [];
  let dir: AnchoredDir | null = null;
  try {
    dir = AnchoredDir.open(sessionDir(source.agentGroupId, source.sessionId), ['outbox', source.messageId]);
    if (!dir) return [];
    for (const filename of source.filenames) {
      if (!isSafeAttachmentName(filename)) continue;
      try {
        const bytes = dir.readFile(filename, { maxBytes: Math.min(remaining, MAX_FILE_BYTES) });
        remaining -= bytes.length;
        result.push({ filename, bytes });
      } catch (err) {
        log.warn('agent-route: skipped unreadable attachment', { sourceMsgId: source.messageId, err });
      }
    }
  } catch (err) {
    log.warn('agent-route: rejecting unsafe source outbox dir', { sourceMsgId: source.messageId, err });
  } finally {
    dir?.close();
  }
  return result;
}

function snapshotDigest(snapshot: Snapshot): string {
  const manifest = snapshot.map(({ filename, bytes }) => [filename, createHash('sha256').update(bytes).digest('hex')]);
  return createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
}

function writeSnapshot(snapshot: Snapshot, target: AttachmentTarget): ForwardedAttachment[] {
  const folder = inboxFolderName(target.messageId);
  if (!folder || !snapshot.length) return [];
  const result: ForwardedAttachment[] = [];
  let dir: AnchoredDir | null = null;
  try {
    dir = AnchoredDir.open(sessionDir(target.agentGroupId, target.sessionId), ['inbox', folder], true);
    if (!dir) return [];
    for (const { filename, bytes } of snapshot) {
      try {
        dir.writeNewFile(filename, bytes);
        result.push({ name: filename, filename, type: 'file', localPath: `inbox/${folder}/${filename}` });
      } catch (err) {
        log.warn('agent-route: skipped unsafe or existing attachment', { targetMsgId: target.messageId, err });
      }
    }
  } catch (err) {
    log.warn('agent-route: rejecting unsafe target inbox dir', { targetMsgId: target.messageId, err });
  } finally {
    dir?.close();
  }
  return result;
}

export interface RoutableAgentMessage {
  id: string;
  platform_id: string | null;
  content: string;
  /**
   * For replies, the id of the inbound message being replied to. The
   * container's formatter sets this from the first inbound in the batch
   * (`container/agent-runner/src/formatter.ts`). Used here to route the
   * reply back to the originating session — see `findReplySession`.
   * This is a container-selected routing hint, even on approval replay.
   * Neither it nor peer affinity binds this send to a triggering turn.
   * Causal depth requires that binding from the host; missing is not depth zero.
   */
  in_reply_to: string | null;
}

/**
 * Pick which session of `targetAgentGroupId` should receive this a2a message.
 *
 * Three layers, highest-fidelity first:
 *
 * 1. **Direct return-path** (in_reply_to lookup): if the message is a reply
 *    (`in_reply_to` set), open the source agent's inbound DB and read the
 *    triggering row's `source_session_id`. That column was stamped when the
 *    original outbound was routed — it's the session that started the
 *    conversation, and replies should land there even when the target has
 *    multiple active sessions.
 *
 * 2. **Peer-affinity fallback**: if (1) misses (in_reply_to is null or the
 *    referenced row isn't an a2a inbound), look up the most recent a2a
 *    inbound *from the target agent group* in source's inbound and use its
 *    `source_session_id`. The intuition: the last time this peer talked to
 *    me, which target session was driving? Route the reply there, since
 *    that's the session most plausibly in active conversation.
 *
 * 3. **Newest active session**: legacy heuristic. Used when no prior a2a
 *    has been recorded with `source_session_id` (e.g. fresh installs,
 *    pre-migration data).
 */
async function findReplySession(
  msg: RoutableAgentMessage,
  sourceSession: Session,
  targetAgentGroupId: string,
): Promise<Session | undefined> {
  const originSessionId = await withExistingMailboxSession(sourceSession.agent_group_id, sourceSession.id, (srcDb) => {
    let origin: string | null = null;
    if (msg.in_reply_to) {
      origin = srcDb.getInboundSourceSessionId(msg.in_reply_to);
    }
    if (!origin) {
      // Peer-affinity fallback — covers the case where the container's
      // outbound write didn't carry in_reply_to (e.g. legacy MCP send_message
      // path, container running pre-fix code).
      origin = srcDb.getMostRecentPeerSourceSessionId(targetAgentGroupId);
    }
    return origin;
  });
  if (originSessionId) {
    const candidate = await getSession(originSessionId);
    if (candidate && candidate.agent_group_id === targetAgentGroupId && candidate.status === 'active') {
      return candidate;
    }
  }
  return undefined;
}

type DeliveryReceipt = { key: string; digest: string };

async function alreadyDelivered(
  source: Session,
  target: Session,
  receipt: DeliveryReceipt,
  legacyId?: string,
): Promise<boolean> {
  const prior = await withExistingMailboxSession(target.agent_group_id, target.id, (mailbox) => {
    const existing = mailbox.getPeerReceipt(receipt.key);
    if (existing) {
      if (
        existing.sourceGroupId !== source.agent_group_id ||
        existing.sourceSessionId !== source.id ||
        existing.digest !== receipt.digest
      )
        throw new GuardDenyError('Peer delivery changed since acceptance');
      return true;
    }
    // Only the old approved-text format had a deterministic inbound id.
    return !!legacyId && mailbox.getInboundSourceSessionId(legacyId) === source.id;
  });
  return prior === true;
}

export async function routeAgentMessage(
  msg: RoutableAgentMessage,
  session: Session,
  opts: { grant?: PendingApproval } = {},
): Promise<void> {
  // Snapshot claims once. Live approval validation still happens inside
  // the per-operation queue, including for an exact duplicate.
  const request = { id: msg.id, platform_id: msg.platform_id, content: msg.content, in_reply_to: msg.in_reply_to };
  const source = { ...session };
  const grant = opts.grant ? { ...opts.grant } : undefined;
  const key = peerDeliveryKey(
    source.agent_group_id,
    source.id,
    request.platform_id ?? '',
    request.id,
    grant?.approval_id,
  );
  return serializePeerDelivery(key, () => routeOne(request, source, key, { grant }));
}

async function routeOne(
  msg: RoutableAgentMessage,
  session: Session,
  key: string,
  opts: { grant?: PendingApproval },
): Promise<void> {
  const sourceAgentGroupId = session.agent_group_id;
  const targetAgentGroupId = msg.platform_id;
  if (!targetAgentGroupId) {
    throw new Error(`agent-to-agent message ${msg.id} is missing a target agent group id`);
  }

  // Agent messages have no human command authority, even on self-edges
  // or when an operator approves the transfer of a message.
  const envelope = parseMessageContent(msg.content);
  if (slashCommandName(envelope.text.trim()) !== null) throw new GuardDenyError('Agent messages cannot run commands');

  // The a2a.send decision (guard.ts) carries the checks verbatim in their
  // original order: destination ACL deny, target-exists deny, self-send
  // allow, agent_message_policies hold. An approved replay carries the
  // grant — the hold is satisfied but the structure is re-checked live, so
  // revoking a destination between hold and approve blocks delivery.
  const decision = await guard(a2aSend, {
    actor: { kind: 'agent', agentGroupId: sourceAgentGroupId, sessionId: session.id },
    resource: { from: sourceAgentGroupId, to: targetAgentGroupId },
    payload: { id: msg.id, platform_id: targetAgentGroupId, content: msg.content, in_reply_to: msg.in_reply_to },
    grant: opts.grant ?? null,
  });

  if (decision.effect === 'deny') {
    throw new GuardDenyError(decision.reason);
  }

  if (!sendBudget.reserve(sourceAgentGroupId, targetAgentGroupId, envelope.files.length > 0)) {
    log.warn('Agent message throttled', { from: sourceAgentGroupId, to: targetAgentGroupId });
    throw new GuardDenyError('Agent message budget exhausted');
  }
  // Pin approval to the exact bytes, not to mutable names in the outbox.
  // The same bounded buffers are written on delivery, even on a route retry.
  const snapshot = readSnapshot({
    agentGroupId: sourceAgentGroupId,
    sessionId: session.id,
    messageId: msg.id,
    filenames: envelope.files,
  });
  if ((decision.effect === 'hold' || opts.grant) && snapshot.length !== envelope.files.length)
    throw new GuardDenyError('Cannot approve missing or oversized attachments');
  const fileDigest = snapshot.length ? snapshotDigest(snapshot) : null;
  if (opts.grant && (JSON.parse(opts.grant.payload).fileDigest ?? null) !== fileDigest)
    throw new GuardDenyError('Attachments changed since approval');
  const receipt = { key, digest: peerDeliveryDigest(key, msg.id, msg.content, msg.in_reply_to, fileDigest) };
  // Gated edge: hold the message and return (not throw) so the delivery loop
  // consumes the outbound row; `applyA2aMessageGate` re-enters here with the
  // grant on approve.
  if (decision.effect === 'hold') {
    // An already committed direct send may have lost its source ack just
    // before a policy change. Don't issue a second operation for it. Only
    // inspect an existing target; a pending card must not create a session.
    const priorTarget =
      (await findReplySession(msg, session, targetAgentGroupId)) ?? (await findSessionByAgentGroup(targetAgentGroupId));
    if (priorTarget && (await alreadyDelivered(session, priorTarget, receipt))) return;
    const sourceName = (await getAgentGroup(sourceAgentGroupId))?.name ?? sourceAgentGroupId;
    const targetName = (await getAgentGroup(targetAgentGroupId))?.name ?? targetAgentGroupId;
    const policy = await getMessagePolicy(sourceAgentGroupId, targetAgentGroupId);
    if (!policy || policy.approver !== decision.approverUserId) throw new GuardDenyError('Message policy changed');
    const submission = await requestApproval({
      session,
      agentName: sourceName,
      action: A2A_MESSAGE_GATE_ACTION,
      approverUserId: decision.approverUserId,
      title: GATE_CARD_TITLE,
      question: buildGateQuestion(sourceName, targetName, msg.content),
      payload: {
        sourceAgentGroupId,
        policyVersion: policy.created_at,
        fileDigest,
        id: msg.id,
        platform_id: targetAgentGroupId,
        content: msg.content,
        in_reply_to: msg.in_reply_to,
      },
    });
    if (submission === 'refused') return;
    log.info('Agent message held for approval', {
      from: sourceAgentGroupId,
      to: targetAgentGroupId,
      msgId: msg.id,
    });
    return;
  }

  // Keep the prior deterministic text id so pre-upgrade approvals remain
  // idempotent. Files always use a fresh folder, even after a crash.
  const replayId =
    opts.grant && !envelope.files.length
      ? 'a2a-' +
        createHash('sha256')
          .update(JSON.stringify([session.id, opts.grant.approval_id]))
          .digest('hex')
      : undefined;
  await performAgentRoute(msg, session, targetAgentGroupId, snapshot, receipt, !!opts.grant, replayId);
}

const GATE_CARD_TITLE = 'Message approval';

function parseMessageContent(contentStr: string): { text: string; files: string[]; failureNotice: boolean } {
  if (Buffer.byteLength(contentStr) > 32768) throw new GuardDenyError('Agent message exceeds 32 KiB');
  let body: unknown;
  try {
    body = JSON.parse(contentStr);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    body = { text: contentStr };
  }
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.keys(body).some((key) => key !== 'text' && key !== 'files' && key !== 'failureNotice')
  )
    throw new GuardDenyError('Unsupported agent message envelope');
  const { text = '', files = [] } = body as { text?: unknown; files?: unknown };
  if (
    typeof text !== 'string' ||
    ('failureNotice' in body &&
      (typeof body.failureNotice !== 'boolean' || (body.failureNotice && Array.isArray(files) && files.length > 0))) ||
    !Array.isArray(files) ||
    files.length > MAX_FILES ||
    !files.every(
      (file): file is string =>
        typeof file === 'string' && Buffer.byteLength(file) <= 255 && isSafeAttachmentName(file),
    ) ||
    new Set(files).size !== files.length ||
    (!text.trim() && !files.length)
  )
    throw new GuardDenyError('Invalid agent message or attachments');
  return { text, files, failureNotice: 'failureNotice' in body && body.failureNotice === true };
}

/** Exported for tests. */
export function buildGateQuestion(sourceName: string, targetName: string, contentStr: string): string {
  const { text, files } = parseMessageContent(contentStr);
  const source = quoteForCard(sourceName);
  const head = `Agent ${source} wants to send a message to ${quoteForCard(targetName)}:\n\n`;
  const tailLines = files.length > 0 ? ['', `Attachments: ${files.map(quoteForCard).join(', ')}`] : [];
  tailLines.push(
    '',
    `Approve, Reject, or "Reject with reason…" to decline and then type a short reason I'll relay to ${source}.`,
  );
  const question = head + fenceForCard(text) + '\n' + tailLines.join('\n');
  if (question.length + GATE_CARD_TITLE.length > MAX_CARD_QUESTION_LENGTH)
    throw new GuardDenyError('Message too long for full approval; shorten the text or attachment list');
  return question;
}

/**
 * Cross-session route: pick the target session, forward files, write to its
 * inbound DB, wake it. Module-private — the only door is routeAgentMessage's
 * guard decision (the approve continuation re-enters with a grant rather
 * than calling this directly).
 */
async function performAgentRoute(
  msg: RoutableAgentMessage,
  session: Session,
  targetAgentGroupId: string,
  snapshot: Snapshot,
  receipt: DeliveryReceipt,
  approved: boolean,
  replayId?: string,
): Promise<void> {
  // A chat delete can remove the target session while the write is landing, which
  // leaves the message in an inbox nothing reads; route it once more if so.
  for (let attempt = 1; attempt <= 2; attempt++) {
    const targetSession =
      (await findReplySession(msg, session, targetAgentGroupId)) ??
      (await resolveSession(targetAgentGroupId, null, null, 'agent-shared')).session;
    if (await alreadyDelivered(session, targetSession, receipt, replayId)) return;
    const a2aMsgId = replayId ?? `a2a-${randomUUID()}`;

    // If the source message references files (via `send_file`), forward the
    // bytes from the source's outbox into the target's inbox so the target
    // agent can actually see and re-send them. Without this, agent-to-agent
    // file attachments look like they arrive but the target has no way to
    // read the bytes — they live in a session dir it doesn't mount.
    if (attempt > 1 && !sendBudget.reserve(session.agent_group_id, targetAgentGroupId, snapshot.length > 0))
      throw new GuardDenyError('Agent message retry budget exhausted');
    // Holds don't wake peers. Reserve on actual routing (including approved
    // replays and retries), before even a running target can poll the copy.
    if (!(await reservePeerWake(getDb(), session.agent_group_id, targetAgentGroupId, snapshot.length > 0)))
      throw new GuardDenyError('Agent peer wake circuit open');
    const forwardedContent = forwardFileAttachments(msg, a2aMsgId, snapshot, targetAgentGroupId, targetSession.id);
    if (approved && countForwardedFiles(forwardedContent) !== snapshot.length)
      throw new GuardDenyError('Could not stage all approved attachments');

    const { inserted } = await writeSessionMessageOnce(
      targetAgentGroupId,
      targetSession.id,
      {
        id: a2aMsgId,
        kind: 'chat',
        timestamp: new Date().toISOString(),
        platformId: session.agent_group_id,
        channelType: 'agent',
        threadId: null,
        content: forwardedContent,
        sourceSessionId: session.id,
      },
      { peerReceipt: receipt },
    );
    // Pending rows are reconciled independently, including after a failed wake.
    if (!inserted) return;
    log.info('Agent message routed', {
      from: session.agent_group_id,
      to: targetAgentGroupId,
      targetSession: targetSession.id,
      a2aMsgId,
      forwardedFileCount: countForwardedFiles(forwardedContent),
    });
    const fresh = await getSession(targetSession.id);
    if (fresh) {
      await requestWake(fresh, 'inbound-message');
      return;
    }
    log.warn('Agent message target session was deleted while routing', {
      to: targetAgentGroupId,
      targetSession: targetSession.id,
      a2aMsgId,
      attempt,
    });
    // Its container may still poll that inbox until the sweep stops it; fail the copy so
    // only the re-routed one runs.
    await withExistingMailboxSession(targetAgentGroupId, targetSession.id, (m) => m.markMessageFailed(a2aMsgId));
  }
  // Throwing leaves the source message undelivered, so delivery retries it.
  throw new Error(`agent-to-agent message ${msg.id}: target session deleted on every routing attempt`);
}

/**
 * Parse source content, copy any referenced `files` from source outbox to
 * target inbox, and return a JSON string with an `attachments` array added
 * (formatter.ts:223 already knows how to render this shape).
 *
 * Reconstruct the target envelope from text and host-created records only.
 */
function forwardFileAttachments(
  msg: RoutableAgentMessage,
  a2aMsgId: string,
  snapshot: Snapshot,
  targetAgentGroupId: string,
  targetSessionId: string,
): string {
  const { text, files: filenames, failureNotice } = parseMessageContent(msg.content);
  if (!filenames.length) return JSON.stringify(failureNotice ? { text, failureNotice: true } : { text });

  const attachments = writeSnapshot(snapshot, {
    agentGroupId: targetAgentGroupId,
    sessionId: targetSessionId,
    messageId: a2aMsgId,
  });

  return JSON.stringify({ text, attachments });
}

function countForwardedFiles(contentStr: string): number {
  try {
    const parsed = JSON.parse(contentStr);
    return Array.isArray(parsed.attachments) ? parsed.attachments.length : 0;
  } catch {
    return 0;
  }
}
