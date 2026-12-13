/**
 * One-shot "your previous reply did not finish" reminder.
 *
 * When an interactive chat turn ends in a non-retryable provider failure the
 * user is told to send it again and the inbound rows are marked completed, so
 * the request is never picked up by itself. Sessions that resume the same
 * provider thread could still answer it when the user next wrote (Nicole /
 * Sanuki Udon, 2026-10-14: the answer rode in 29 minutes later on an unrelated
 * message), but only by chance, and not at all after a rotation.
 *
 * This records a small marker per sender and chat route in session_state (outbound.db, so
 * it is session-scoped and never crosses sessions) and prepends a <system>
 * reminder to the SAME sender's next turn on the SAME route, at most once,
 * within a TTL. Other routes sharing the session keep their own marker. It
 * never wakes the agent and never sends anything by itself: it only changes
 * what the next user-initiated turn knows. Retry policy is untouched.
 */
import { getAgentMailbox } from './mailbox/index.js';
import type { MessageInRow } from './db/messages-in.js';
import { extractRouting, formatChatMessages, isSessionEcho, type RoutingContext } from './formatter.js';

export const FAILED_TURN_KEY = 'failed_turn_notice';
/** Older failures are stale: the user has moved on or re-asked. */
export const FAILED_TURN_TTL_MS = 6 * 60 * 60 * 1000;
/** Bound on the stored request text (the failed turn's <message> blocks). */
export const FAILED_TURN_EXCERPT_CHARS = 1500;
/** Bound on distinct routes remembered per session. */
const MAX_RECORDS = 8;

export interface FailedTurnRecord {
  senderId: string;
  platformId: string;
  channelType: string;
  threadId: string | null;
  inReplyTo: string | null;
  failedAt: string;
  excerpt: string;
}

function validKey(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validSender(value: unknown): value is string {
  return validKey(value) && /^[^:\s]+:\S+$/.test(value);
}

/** Only human chat routes qualify: no tasks, no a2a, no failure-notice chains. */
export function failedTurnEligible(routing: RoutingContext, isTaskTurn: boolean): boolean {
  return (
    !isTaskTurn &&
    !routing.taskFire &&
    !routing.failureNoticeWake &&
    !routing.systemWake &&
    validSender(routing.senderId) &&
    validKey(routing.platformId) &&
    validKey(routing.channelType) &&
    (routing.threadId === null || validKey(routing.threadId)) &&
    routing.channelType !== 'agent'
  );
}

const MESSAGE_BLOCK = /<message\b[^>]*>[\s\S]*?<\/message>/g;

/**
 * The user's request only: the formatter's `<message>` blocks, whose text is
 * XML-escaped so a block can't end early or smuggle markup. Drops the
 * `<context>` header and runner `<system>` notices (stripped first, so an
 * earlier reminder's quoted request is never re-recorded). A prompt with no
 * `<message>` blocks (e.g. raw webhook JSON) records nothing: its text is not
 * escaped and must never be echoed into a <system> reminder.
 */
export function requestExcerpt(prompt: string): string {
  const blocks = prompt.replace(/<system>[\s\S]*?<\/system>/g, '').match(MESSAGE_BLOCK);
  if (!blocks) return '';
  const text = blocks.join('\n');
  return text.length > FAILED_TURN_EXCERPT_CHARS ? `${text.slice(0, FAILED_TURN_EXCERPT_CHARS)}…` : text;
}

export function buildFailedTurnRecord(
  routing: RoutingContext,
  messages: MessageInRow[],
  now: Date = new Date(),
): FailedTurnRecord | null {
  if (!failedTurnEligible(routing, false) || !Array.isArray(messages)) return null;
  if (messages.some((row) => !row || typeof row !== 'object')) return null;
  // Render only verified triggers, never the provider prompt (which includes ambient history).
  const source = extractRouting(messages);
  if (!source.senderId || !source.platformId || !source.channelType || !sameRoute(source, routing)) return null;
  const triggers = messages.filter((m) => m.trigger === 1 && !isSessionEcho(m));
  const excerpt = requestExcerpt(formatChatMessages(triggers));
  if (!excerpt) return null;
  return {
    senderId: source.senderId,
    platformId: source.platformId,
    channelType: source.channelType,
    threadId: source.threadId,
    inReplyTo: routing.inReplyTo ?? null,
    failedAt: now.toISOString(),
    excerpt,
  };
}

type SenderRoute = Pick<RoutingContext, 'senderId' | 'platformId' | 'channelType' | 'threadId'>;

function sameRoute(record: SenderRoute, routing: SenderRoute): boolean {
  return (
    validSender(record.senderId) &&
    record.senderId === routing.senderId &&
    record.platformId === routing.platformId &&
    record.channelType === routing.channelType &&
    record.threadId === routing.threadId
  );
}

function parseRecord(value: unknown): FailedTurnRecord | null {
  if (!value || typeof value !== 'object') return null;
  const parsed = value as Partial<FailedTurnRecord>;
  if (
    !validSender(parsed.senderId) ||
    !validKey(parsed.platformId) ||
    !validKey(parsed.channelType) ||
    (parsed.threadId !== null && !validKey(parsed.threadId)) ||
    typeof parsed.failedAt !== 'string' ||
    typeof parsed.excerpt !== 'string'
  )
    return null;
  return {
    senderId: parsed.senderId,
    platformId: parsed.platformId,
    channelType: parsed.channelType,
    threadId: parsed.threadId,
    inReplyTo: typeof parsed.inReplyTo === 'string' ? parsed.inReplyTo : null,
    failedAt: parsed.failedAt,
    excerpt: parsed.excerpt,
  };
}

/** Ignore malformed and legacy senderless records, including in mixed arrays. */
function readRecords(): FailedTurnRecord[] {
  const stored = getAgentMailbox().operations.getState(FAILED_TURN_KEY)?.value;
  if (stored === undefined) return [];
  try {
    const parsed = JSON.parse(stored) as unknown;
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list.map(parseRecord).filter((r): r is FailedTurnRecord => r !== null);
  } catch {
    return [];
  }
}

function writeRecords(records: FailedTurnRecord[]): void {
  const ops = getAgentMailbox().operations;
  if (records.length === 0) ops.deleteState(FAILED_TURN_KEY);
  else ops.setState(FAILED_TURN_KEY, JSON.stringify(records.slice(-MAX_RECORDS)));
}

/** Latest failure per sender and route wins. */
export function recordFailedTurn(record: FailedTurnRecord): void {
  if (!parseRecord(record)) return;
  writeRecords([...readRecords().filter((r) => !sameRoute(r, record)), record]);
}

export function clearFailedTurn(): void {
  getAgentMailbox().operations.deleteState(FAILED_TURN_KEY);
}

/**
 * Drop one route's marker without delivering it: the user already wrote
 * again into the still-open query, whose thread holds the failed turn, so a
 * later fresh thread must not resurface it.
 */
export function clearFailedTurnFor(routing: RoutingContext): void {
  if (!failedTurnEligible(routing, false)) return;
  const records = readRecords();
  const kept = records.filter((r) => !sameRoute(r, routing));
  if (kept.length !== records.length) writeRecords(kept);
}

/**
 * Pure decision for one stored marker against this turn.
 * - deliver: same route, fresh -> prepend once and delete
 * - drop: malformed or expired -> delete silently
 * - keep: different route in a shared session -> leave for its own chat
 */
export function decideFailedTurn(
  record: FailedTurnRecord | null,
  routing: RoutingContext,
  now: Date,
  ttlMs: number = FAILED_TURN_TTL_MS,
): 'deliver' | 'drop' | 'keep' {
  if (!record || !parseRecord(record)) return 'drop';
  const age = now.getTime() - Date.parse(record.failedAt);
  if (!Number.isFinite(age) || age < 0 || age > ttlMs) return 'drop';
  return failedTurnEligible(routing, false) && sameRoute(record, routing) ? 'deliver' : 'keep';
}

export function buildFailedTurnNotice(record: FailedTurnRecord): string {
  return (
    `Your previous turn in this chat (at ${record.failedAt}) ended with a technical error before you finished ` +
    `replying, and the user was shown a short error notice instead of your answer. The unfinished request was:\n` +
    `<failed_request>\n${record.excerpt}\n</failed_request>\n` +
    `If it is still relevant and not already answered in this conversation, answer it together with the ` +
    `current message; if the current message repeats it, answer it once. Do not repeat any action that could have had an effect (sending, booking, writing, ` +
    `scheduling) without first checking whether it already happened; if you cannot check, ask the user. ` +
    `Do not mention this note.`
  );
}

/**
 * Called once per interactive turn before the prompt goes to the provider.
 * Never called for Dream or task-only turns.
 */
export function consumeFailedTurnNotice(routing: RoutingContext, now: Date = new Date()): string | undefined {
  const ops = getAgentMailbox().operations;
  const stored = ops.getState(FAILED_TURN_KEY)?.value;
  if (stored === undefined) return undefined;
  let delivered: FailedTurnRecord | undefined;
  const kept: FailedTurnRecord[] = [];
  for (const record of readRecords()) {
    const decision = decideFailedTurn(record, routing, now);
    if (decision === 'keep') kept.push(record);
    else if (decision === 'deliver') delivered = record;
  }
  writeRecords(kept);
  return delivered ? buildFailedTurnNotice(delivered) : undefined;
}
