/**
 * Poll outbound mailboxes and deliver undelivered messages through channel adapters.
 * SQLite reads runner-owned outbound state read-only and records delivery in
 * host-owned inbound state; other implementations preserve that ownership.
 *
 * Two poll loops share one body (`deliverToSessions`): the active poll every
 * ~1s over sessions with a running/idle container, the sweep poll every ~60s
 * over every active session. Each visits up to DELIVERY_CONCURRENCY sessions
 * at once and re-arms at a fixed rate measured from the tick's START, so a
 * slow tick (remote mailbox, many sessions) neither serializes every
 * session's latency nor adds a full interval of dead time after it.
 */
import { createHash } from 'node:crypto';
import {
  getRunningSessions,
  getActiveSessions,
  getSession,
  createPendingQuestion,
  isTaskThread,
  TASKS_SYSTEM_THREAD_ID,
} from './db/sessions.js';
import { appendRunLog } from './modules/scheduling/run-log.js';
import { getAgentGroup } from './db/agent-groups.js';
import { configFromDb } from './container-config.js';
import { getContainerConfig } from './db/container-configs.js';
import { getDb, hasTable } from './db/connection.js';
import {
  getMessagingGroup,
  getMessagingGroupByPlatform,
  getMessagingGroupForOwnDestination,
} from './db/messaging-groups.js';
import {
  clearDeliveryAttempt,
  deferDeliveryAttempt,
  getSessionDeliveryAttempts,
  markDeliveryQueued,
  recordDeliveryAttempt,
  type DeliveryAttemptRow,
} from './db/coordination.js';
import { isChannelUnavailableError } from './channels/channel-unavailable.js';
import {
  runGuarded,
  splitReplayPayload,
  type DeliveryGuardSpec,
  type GuardedDeliveryHandler,
} from './delivery-guard.js';
import { emitEngineEvent, type EngineEventMap } from './engine/events.js';
import { isUnguarded, type Unguarded } from './guard/index.js';
import { mapConcurrent } from './concurrency.js';
import { fanOutboundMessage } from './modules/cross-session-context/index.js';
import { log } from './log.js';
import { logId } from './log-id.js';
import { normalizeOptions } from './channels/ask-question.js';
import { clearOutbox, readOutboxFiles, withExistingMailboxSession } from './session-manager.js';
import { pauseTypingRefreshAfterDelivery, setTypingAdapter } from './modules/typing/index.js';
import type { OutboundFile } from './channels/adapter.js';
import type { AgentGroup, PendingApproval, Session } from './types.js';
import type { OutboundMessage } from './mailbox/index.js';
import { retryWhileBusy } from './mailbox/sqlite/busy.js';
import { readUndelivered } from './mailbox/undelivered.js';

const ACTIVE_POLL_MS = 1000;
const SWEEP_POLL_MS = 60_000;
const MAX_DELIVERY_ATTEMPTS = 3;
/**
 * Delay before the next real attempt after a failed one, indexed by the
 * number of attempts already spent before this failure. Without it the 1s
 * active poll burned all three attempts in ~2s, so any blip longer than that
 * (reconnect, 5xx burst) permanently lost the message.
 */
const RETRY_BACKOFF_MS = [5_000, 30_000] as const;
/** Re-try cadence while a channel reports itself unavailable (a hold). */
const UNAVAILABLE_RETRY_MS = 15_000;
/**
 * How long a message may be held for an unavailable channel before it fails
 * permanently. Measured from when delivery first found the message stuck —
 * its own first hold, or the first drain that queued it behind a stuck
 * message to the same destination — or from its latest real attempt. So a
 * channel that is down overnight still gets its replies, and no reply goes
 * out more than ~24h after delivery first tried it.
 */
const MAX_UNAVAILABLE_HOLD_MS = 24 * 60 * 60 * 1000;
/**
 * Sessions drained in parallel per poll tick. A visit is one mailbox round
 * trip (read the queue) plus the channel sends; serially, a tick scaled as
 * sessions × mailbox latency, so ~12 running sessions on a 40 ms/hop remote
 * mailbox already overran the 1 s active interval. Sessions are independent
 * (per-session re-entry is guarded by `inflightDeliveries`; the two polls
 * already interleave across sessions), and message order WITHIN a session is
 * unchanged — drainSession still delivers its rows one by one.
 */
const DELIVERY_CONCURRENCY = 8;

/** How long a drain waits on one send. Past it the row is parked (overdueDeliveries) and the drain returns. */
const DELIVERY_DEADLINE_MS = 60_000;
/**
 * How long a poll tick waits on one session's drain. A slower drain finishes in the background, still holding
 * inflightDeliveries, so later ticks skip that session; backgroundDrains caps how many.
 */
const TICK_DRAIN_WAIT_MS = 5_000;
/**
 * How long a parked send may stay unsettled before its row is marked failed. One hour, a policy set well past the
 * retry and timeout bounds channel SDKs already have; any send still pending then is given up on.
 */
const OVERDUE_GIVE_UP_MS = 60 * 60_000;
/**
 * Parked sends one session may have at once; past it the session sends nothing new. A given-up send frees its
 * slot while it may still be out, so this bounds new sends per give-up window, not sends outstanding.
 */
const MAX_PARKED_PER_SESSION = 3;

/**
 * Attempt counts live in the `delivery_attempts` table, so they survive a
 * host restart: a poison message gets MAX_DELIVERY_ATTEMPTS total, not
 * MAX_DELIVERY_ATTEMPTS per process lifetime (the old in-memory counter
 * reset on every restart, so a crash-looping host retried it forever).
 * Bookkeeping failures must never break delivery: a failed record skips the
 * give-up decision for this tick (the message just retries next poll), and a
 * failed clear leaves a stale row the next lifecycle of the same id clears.
 */
async function recordAttemptRow(
  messageId: string,
  sessionId: string,
  err: unknown,
  priorAttempts: number,
): Promise<number | null> {
  /* eslint-disable no-catch-all/no-catch-all -- attempt bookkeeping must never break delivery */
  try {
    const nowMs = Date.now();
    const delay = RETRY_BACKOFF_MS[Math.min(priorAttempts, RETRY_BACKOFF_MS.length - 1)];
    return await recordDeliveryAttempt({
      messageId,
      sessionId,
      now: new Date(nowMs).toISOString(),
      nextAttemptAt: new Date(nowMs + delay).toISOString(),
      error: err instanceof Error ? err.message : String(err),
    });
  } catch (recordErr) {
    log.error('Failed to record delivery attempt — retrying next poll without a count', {
      messageId,
      sessionId,
      err: recordErr,
    });
    return null;
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

/**
 * The session's attempt/hold rows, read once per drain. A failed read only
 * loses scheduling for this tick (every pending row is treated as due, the
 * pre-backoff behaviour); it never blocks delivery.
 */
async function readAttemptRows(sessionId: string): Promise<Map<string, DeliveryAttemptRow>> {
  /* eslint-disable no-catch-all/no-catch-all -- attempt bookkeeping must never break delivery */
  try {
    return await getSessionDeliveryAttempts(sessionId);
  } catch (err) {
    log.warn('Failed to read delivery attempt rows — treating every pending message as due', { sessionId, err });
    return new Map();
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

async function markQueuedRow(messageId: string, sessionId: string): Promise<void> {
  /* eslint-disable no-catch-all/no-catch-all -- attempt bookkeeping must never break delivery */
  try {
    await markDeliveryQueued({
      messageId,
      sessionId,
      now: new Date().toISOString(),
      reason: 'queued behind an undelivered message to the same destination',
    });
  } catch (err) {
    log.warn('Failed to mark queued delivery — hold clock starts at its first attempt', { messageId, sessionId, err });
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

/**
 * Per-destination FIFO key. Once a message to a destination is held, backed
 * off or failed in a drain, later messages to the same destination wait for
 * a later tick, so a reply written after an outage never overtakes the one
 * held during it.
 */
function destinationKey(msg: OutboundMessage): string | null {
  if (msg.kind === 'system' || msg.kind === 'task_log' || !msg.channelType || !msg.platformId) return null;
  return `${msg.channelType}\u0000${msg.platformId}\u0000${msg.threadId ?? ''}`;
}

async function clearAttemptRow(messageId: string): Promise<void> {
  /* eslint-disable no-catch-all/no-catch-all -- attempt bookkeeping must never break delivery */
  try {
    await clearDeliveryAttempt(messageId);
  } catch (err) {
    log.warn('Failed to clear delivery attempt row', { messageId, err });
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

/**
 * Sessions whose outbound queue is currently being drained.
 *
 * The active poll (1s, running sessions) and the sweep poll (60s, all
 * active sessions) both call deliverSessionMessages, and a running session
 * is in *both* result sets. Without this guard, the two timer chains can
 * race on the same outbound row: both read it as undelivered, both call
 * the channel adapter, both markDelivered (idempotent in the DB via
 * INSERT OR IGNORE — but the user has already seen the message twice).
 *
 * Skipping (vs. queueing) is correct: any message left over when the
 * second caller skips will be picked up on the next poll tick (~1s).
 * The value is the running drain, so `settleSessionDelivery` can wait for
 * an in-flight send to finish instead of racing it.
 */
const inflightDeliveries = new Map<string, Promise<void>>();

/**
 * Outbound suppressor. Called for every due row before it is sent; a
 * non-null string drops the row: it is marked failed mailbox-side (so it is
 * never retried or sent later) without the agent-facing failure feedback a
 * real delivery failure produces. A host uses this to cancel the rest of a
 * turn the user asked it to stop. Suppressors must not throw; a throw is
 * logged and treated as "not suppressed" so a broken hook can never wedge
 * delivery.
 */
export type OutboundSuppressor = (msg: OutboundMessage, session: Session) => string | null;

const outboundSuppressors: OutboundSuppressor[] = [];

export function registerOutboundSuppressor(fn: OutboundSuppressor): () => void {
  outboundSuppressors.push(fn);
  return () => {
    const i = outboundSuppressors.indexOf(fn);
    if (i >= 0) outboundSuppressors.splice(i, 1);
  };
}

/** Same Stop veto for a host-owned direct post. Unlike normal delivery,
 * any error here must withhold this optional recovery. No transport access. */
export function hostPostAllowed(session: Session, row: OutboundMessage) {
  return outboundSuppressors.every((suppress) => suppress(row, session) === null);
}
function suppressionReason(msg: OutboundMessage, session: Session): string | null {
  for (const suppress of outboundSuppressors) {
    try {
      const reason = suppress(msg, session);
      if (reason) return reason;
      // eslint-disable-next-line no-catch-all/no-catch-all -- a broken host hook must never wedge delivery
    } catch (err) {
      log.warn('Outbound suppressor threw — ignoring', { messageId: msg.id, sessionId: session.id, err });
    }
  }
  return null;
}

/**
 * Wait for any in-flight drain of this session's outbound queue (a send
 * already handed to the channel cannot be recalled, so it is allowed to
 * finish), then run one full drain pass so suppressors see every queued
 * row now. Resolves once both have finished. No-op for an unknown session.
 */
export async function settleSessionDelivery(sessionId: string): Promise<void> {
  const running = inflightDeliveries.get(sessionId);
  if (running) await running.catch(() => undefined);
  const session = await getSession(sessionId);
  if (!session) return;
  await deliverSessionMessages(session).catch((err) =>
    log.warn('settleSessionDelivery drain failed', { sessionId, err }),
  );
  // A poll may have started a drain between the wait and our call (ours then
  // skipped). That drain read the queue after this call began; wait for it.
  const raced = inflightDeliveries.get(sessionId);
  if (raced) await raced.catch(() => undefined);
}

/**
 * Run the suppressors over every undelivered row of a session, including
 * rows whose deliver_after is still in the future (the normal drain never
 * sees those until they come due). Suppressed rows are dropped exactly as in
 * a drain; nothing is ever sent from here. Returns the dropped ids.
 */
export async function dropSuppressedOutbound(sessionId: string): Promise<string[]> {
  if (outboundSuppressors.length === 0) return [];
  const session = await getSession(sessionId);
  if (!session) return [];
  // getDueMessages is bounded per call: page through (readUndelivered).
  const rows = await withExistingMailboxSession(session.agent_group_id, session.id, (mailbox) =>
    readUndelivered(mailbox, mailbox.getDeliveredIds(), { includeNotYetDue: true }),
  );
  const dropped: string[] = [];
  for (const msg of rows ?? []) {
    const reason = suppressionReason(msg, session);
    if (!reason) continue;
    await dropSuppressed(session.agent_group_id, session, msg, reason);
    dropped.push(msg.id);
  }
  return dropped;
}

/**
 * Per session, ids of rows whose send passed its deadline and has not settled. Drains skip them, so a send that
 * may still land is not repeated once its row is recorded: a late success marks the row delivered, a late failure
 * counts an attempt and the next tick retries, and at OVERDUE_GIVE_UP_MS the row is marked failed (it stays failed
 * if the send lands later). A row leaves only after that bookkeeping. Later rows keep going meanwhile, so a parked
 * row can land after them, the same reordering a failed-then-retried row already has.
 */
const overdueDeliveries = new Map<string, Set<string>>();

function unparkDelivery(sessionId: string, messageId: string): void {
  const parked = overdueDeliveries.get(sessionId);
  if (!parked) return;
  parked.delete(messageId);
  if (parked.size === 0) overdueDeliveries.delete(sessionId);
}

/**
 * Drains a tick stopped waiting on (see TICK_DRAIN_WAIT_MS), shared by both
 * polls. Capped at DELIVERY_CONCURRENCY, so drains in flight stay bounded:
 * each poll's DELIVERY_CONCURRENCY plus this many. Past the cap a tick waits
 * on its drains again, so with more hung sessions than the cap a tick slows
 * by about one deadline per DELIVERY_CONCURRENCY of them.
 */
const backgroundDrains = new Set<Promise<void>>();

export function _resetDeliveryStateForTesting(): void {
  inflightDeliveries.clear();
  overdueDeliveries.clear();
  backgroundDrains.clear();
}

export interface ChannelDeliveryAdapter {
  deliver(
    channelType: string,
    platformId: string,
    threadId: string | null,
    kind: string,
    content: string,
    files?: OutboundFile[],
    /** Turn-authoritative triggering inbound message id, when present. */
    inReplyTo?: string | null,
    /** Per-session assistant brand from the agent group's container config. */
    assistantName?: string,
    /** Separator used by shared-number adapters when prefixing the brand. */
    assistantPrefixSeparator?: string,
    /** Per-agent-group link-preview suppression. */
    suppressEmbeds?: boolean,
    /** Delivering adapter instance (defaults to channelType downstream).
     *  Host-internal only — containers never see instance. */
    instance?: string,
    /** Session and outbound row id, unique host-wide and the same on every retry: lets a split reply resume. */
    deliveryId?: string,
  ): Promise<string | undefined>;
  setTyping?(
    channelType: string,
    platformId: string,
    threadId: string | null,
    instance?: string,
    status?: string,
    statusKind?: 'auto' | 'agent',
  ): Promise<void>;
}

let deliveryAdapter: ChannelDeliveryAdapter | null = null;
let activePolling = false;
let sweepPolling = false;

/**
 * Callbacks fired when the delivery adapter is first set (and again if it's
 * replaced). Lets modules that need the adapter at boot (e.g. approvals →
 * gateway approval handlers) hook in without core calling into the module directly.
 *
 * Not a general-purpose registry — narrow lifecycle hook only.
 */
type AdapterReadyCallback = (adapter: ChannelDeliveryAdapter) => void | Promise<void>;
const adapterReadyCallbacks: AdapterReadyCallback[] = [];

/** Current delivery adapter or null if not yet set. Modules use this in live
 *  message-flow handlers where the adapter is guaranteed to be set. For
 *  boot-time setup (before the adapter is ready), use onDeliveryAdapterReady. */
export function getDeliveryAdapter(): ChannelDeliveryAdapter | null {
  return deliveryAdapter;
}

export function onDeliveryAdapterReady(cb: AdapterReadyCallback): void {
  adapterReadyCallbacks.push(cb);
  if (deliveryAdapter) {
    // Already set — fire immediately so late registrations still run.
    void Promise.resolve()
      .then(() => cb(deliveryAdapter as ChannelDeliveryAdapter))
      .catch((err) => log.error('onDeliveryAdapterReady callback threw', { err }));
  }
}

import { inWriter, revokeWriter } from './writer-epoch.js';
type Attempt = EngineEventMap['outbound.attempt'];
/** Only the host journal at the pre-submit boundary may retire a row.
 * Never classify an adapter exception by name, text or retry disposition. */
export class RetireOutbound extends Error {
  constructor(readonly reason: 'duplicate' | 'withdrawn' | 'unattributed') {
    super(reason);
  }
}
class JournalRetired extends Error {}
type DeliveryJournal = (attempt: Attempt) => void | Promise<void>;
let deliveryJournal: DeliveryJournal | undefined;
/** Await host authorization and persistence before adapter dispatch. Once the
 * adapter may have acted, journal errors must never cause a second send. */
export function setDeliveryJournal(journal?: DeliveryJournal): void {
  deliveryJournal = journal;
}
async function recordAttempt(event: Attempt): Promise<void> {
  try {
    if (event.phase === 'submit' && event.messageId.startsWith('continuation-') && !deliveryJournal)
      throw Error('No protected result verifier');
    if (event.phase === 'submit') revokeWriter(event.sessionId);
    await deliveryJournal?.(event);
  } catch (err) {
    if (event.phase === 'submit') {
      if (err instanceof RetireOutbound) throw new JournalRetired(err.reason);
      throw err;
    }
    log.error('Delivery journal outcome unavailable', { phase: event.phase });
  }
  emitEngineEvent('outbound.attempt', event);
}
export function setDeliveryAdapter(adapter: ChannelDeliveryAdapter): void {
  deliveryAdapter = adapter;
  // Forward to the typing module so it can fire setTyping on its own
  // interval. Direct call, not a registry — typing is a default module.
  setTypingAdapter(adapter);
  for (const cb of adapterReadyCallbacks) {
    void Promise.resolve()
      .then(() => cb(adapter))
      .catch((err) => log.error('onDeliveryAdapterReady callback threw', { err }));
  }
}

/** Start the active container poll loop (~1s). */
export function startActiveDeliveryPoll(): void {
  if (activePolling) return;
  activePolling = true;
  void pollActive();
}

/** Start the sweep poll loop (~60s). */
export function startSweepDeliveryPoll(): void {
  if (sweepPolling) return;
  sweepPolling = true;
  void pollSweep();
}

async function pollActive(): Promise<void> {
  if (!activePolling) return;
  const startedAt = Date.now();

  try {
    await deliverToSessions(await getRunningSessions());
  } catch (err) {
    log.error('Active delivery poll error', { err });
  }

  if (!activePolling) return;
  setTimeout(() => void pollActive(), nextTickDelay(startedAt, ACTIVE_POLL_MS));
}

async function pollSweep(): Promise<void> {
  if (!sweepPolling) return;
  const startedAt = Date.now();

  try {
    await deliverToSessions(await getActiveSessions());
  } catch (err) {
    log.error('Sweep delivery poll error', { err });
  }

  if (!sweepPolling) return;
  setTimeout(() => void pollSweep(), nextTickDelay(startedAt, SWEEP_POLL_MS));
}

/**
 * Fixed-rate cadence: the next tick starts `intervalMs` after this one
 * STARTED, never before this one ended (ticks don't overlap — the same
 * promise chain arms the next). A tick that overran its interval re-arms
 * after a short breather (a tenth of the interval) rather than spinning.
 */
function nextTickDelay(startedAt: number, intervalMs: number): number {
  return Math.max(Math.floor(intervalMs / 10), intervalMs - (Date.now() - startedAt));
}

/**
 * One poll tick's body: drain every listed session, DELIVERY_CONCURRENCY at a
 * time. A session whose drain throws (central lookup failed, mailbox
 * unavailable) is logged and skipped; it never costs the other sessions
 * their turn this tick.
 */
export async function deliverToSessions(sessions: readonly Session[]): Promise<void> {
  const results = await mapConcurrent(sessions, DELIVERY_CONCURRENCY, (session) => drainWithinTick(session));
  results.forEach((result, i) => {
    if (result.status === 'rejected') {
      log.error('Session delivery failed', { sessionId: sessions[i].id, err: result.reason });
    }
  });
}

/** Drain a session, but hand it to the background past TICK_DRAIN_WAIT_MS. */
async function drainWithinTick(session: Session): Promise<void> {
  const drain = deliverSessionMessages(session);
  if ((await settlesWithin(drain, TICK_DRAIN_WAIT_MS)) || backgroundDrains.size >= DELIVERY_CONCURRENCY) return drain;
  backgroundDrains.add(drain);
  void drain
    .catch((err) => log.error('Session delivery failed', { sessionId: session.id, err }))
    .finally(() => backgroundDrains.delete(drain));
}

export async function deliverSessionMessages(session: Session): Promise<void> {
  // Reject re-entry from a concurrent poll on the same session — see the
  // comment on inflightDeliveries above.
  if (inflightDeliveries.has(session.id)) return;
  const run = drainSession(session).finally(() => {
    inflightDeliveries.delete(session.id);
  });
  inflightDeliveries.set(session.id, run);
  await run;
}

async function drainSession(session: Session): Promise<void> {
  const agentGroup = await getAgentGroup(session.agent_group_id);
  if (!agentGroup) return;

  // Snapshot parked rows BEFORE reading the queue: a parked row is recorded
  // before it leaves overdueDeliveries, so a row whose send may still land
  // reads as parked or recorded, never as neither.
  const parked = new Set(overdueDeliveries.get(session.id));
  if (parked.size >= MAX_PARKED_PER_SESSION) return;

  // Read the queue in one short mailbox session, then deliver with NO
  // session held open: delivery handlers (agent-to-agent routing, approval
  // notifications, cli_request → dispatch) open their own sessions on this
  // same key, and implementations may serialize session() per key — holding
  // the session across delivery would deadlock them. Same re-entry class the
  // reconciler avoids around requestWake (see reconcile-session.ts).
  let delivered: Set<string>;
  let pending: OutboundMessage[];
  try {
    const existing = await withExistingMailboxSession(agentGroup.id, session.id, (mailbox) => {
      const delivered = mailbox.getDeliveredIds();
      // Invalidate before the first await, including rows held in a drain
      // after a supervised runner has gone away.
      const captured = {
        delivered,
        // Paged, so held rows at the head never hide later ones (system
        // rows such as identity_turn_begin above all): readUndelivered. A
        // parked row's send may still land, so it is never sent again.
        pending: readUndelivered(mailbox, delivered, { markOversizedDue: true }).filter(
          (candidate) => !parked.has(candidate.id),
        ),
      };
      if (captured.pending.some((row) => row.kind !== 'system')) revokeWriter(session.id);
      return captured;
    });
    if (!existing) return;
    ({ delivered, pending } = existing);
  } catch (err) {
    // A runner-owned SQLite mailbox can briefly need rollback recovery while
    // the host is opening it read-only. That SQLITE_READONLY*/SQLITE_BUSY*
    // family is a retry-next-poll soft skip; every other mailbox fault is real.
    const code = (err as { code?: string } | null)?.code ?? '';
    if (code.startsWith('SQLITE_READONLY') || code.startsWith('SQLITE_BUSY')) {
      log.debug('Session mailbox busy mid-journal, will retry next poll', {
        agentGroupId: agentGroup.id,
        sessionId: session.id,
        code,
      });
    } else {
      log.error('Session mailbox delivery failed', {
        agentGroupId: agentGroup.id,
        sessionId: session.id,
        err,
      });
    }
    return;
  }

  for (const hook of batchPreviewHooks) {
    try {
      await hook(
        pending.map(({ kind, content }) => ({ kind, content })),
        session,
      );
    } catch (err) {
      log.warn('Delivery batch-preview hook failed', { sessionId: session.id, err });
    }
  }

  const attemptRows = pending.length > 0 ? await readAttemptRows(session.id) : new Map<string, DeliveryAttemptRow>();
  const blockedDestinations = new Set<string>();

  for (const msg of pending) {
    const suppressed = outboundSuppressors.length > 0 ? suppressionReason(msg, session) : null;
    if (suppressed) {
      await dropSuppressed(agentGroup.id, session, msg, suppressed);
      continue;
    }
    const destination = destinationKey(msg);
    const attemptRow = attemptRows.get(msg.id);
    if (destination !== null && blockedDestinations.has(destination)) {
      // Queued behind a stuck message. Start its own hold clock now, once;
      // otherwise its 24h window would only begin when it reaches the front,
      // and a backlog of N replies would stretch an outage to N×24h.
      if (!attemptRow) await markQueuedRow(msg.id, session.id);
      continue;
    }
    if (attemptRow?.next_attempt_at && attemptRow.next_attempt_at > new Date().toISOString()) {
      if (destination !== null) blockedDestinations.add(destination);
      continue;
    }

    // Stop a concurrent typing tick before the channel HTTP request lands.
    if (msg.kind !== 'system' && msg.channelType !== 'agent') {
      pauseTypingRefreshAfterDelivery(session.id);
    }
    const firstDelivery = delivered.size === 0;
    const send = sendMessage(agentGroup, session, msg);
    if (!(await settlesWithin(send, DELIVERY_DEADLINE_MS))) {
      parkOverdueDelivery(msg, session, agentGroup, send, firstDelivery, attemptRow);
      // Later rows wait for the next tick, so a stuck channel costs this
      // session one deadline per tick at most.
      return;
    }
    try {
      await completeDelivery(msg, session, agentGroup, await send, firstDelivery);
      delivered.add(msg.id);
    } catch (err) {
      if (err instanceof JournalRetired) {
        await dropSuppressed(agentGroup.id, session, msg, err.message);
        continue;
      }
      if (destination !== null) blockedDestinations.add(destination);
      await failDelivery(msg, session, agentGroup, err, attemptRow);
    }
  }
}

/** One row's channel send. A failure before the send starts rejects the same way. */
async function sendMessage(
  agentGroup: AgentGroup,
  session: Session,
  msg: OutboundMessage,
): Promise<string | undefined> {
  return deliverMessage(await withPlatformReplyTarget(agentGroup.id, session, msg), session, msg.inReplyTo);
}

/** True when `promise` settles, either way, within `ms`. Never rejects. */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([
      promise.then(
        () => true,
        () => true,
      ),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Throws only if marking fails. */
async function completeDelivery(
  msg: OutboundMessage,
  session: Session,
  agentGroup: AgentGroup,
  platformMsgId: string | undefined,
  firstDelivery: boolean,
): Promise<void> {
  // The send already happened: a briefly container-locked inbound.db must
  // not turn into a failed delivery and a duplicate re-send. markDelivered
  // is idempotent, so retry a busy lock asynchronously (busy.ts).
  const marked = await retryWhileBusy(() =>
    withExistingMailboxSession(agentGroup.id, session.id, (mailbox) => {
      mailbox.markDelivered(msg.id, platformMsgId ?? null);
      return true;
    }),
  );
  if (marked === undefined) throw new Error(`mailbox disappeared before marking ${msg.id} delivered`);
  await clearAttemptRow(msg.id);
  emitEngineEvent('outbound.delivered', {
    sessionId: session.id,
    agentGroupId: session.agent_group_id,
    channelType: msg.channelType ?? '',
    platformId: msg.platformId ?? '',
  });

  if (msg.kind !== 'system' && msg.channelType !== 'agent') {
    pauseTypingRefreshAfterDelivery(session.id);
    if (msg.kind !== 'task_log') {
      // Cross-session context: echo the delivered reply into the
      // conversation's recently active sibling sessions. Unawaited — the
      // next part of a multi-part reply must not wait on ambient writes.
      void fanOutboundMessage(
        {
          id: msg.id,
          kind: msg.kind,
          platform_id: msg.platformId,
          channel_type: msg.channelType,
          content: msg.content,
          platform_message_id: platformMsgId,
        },
        session,
        agentGroup,
      );
      for (const hook of postDeliveryHooks) {
        try {
          await hook(msg, session, { firstDelivery });
        } catch (err) {
          log.warn('Post-delivery hook failed', { messageId: msg.id, sessionId: session.id, err });
        }
      }
    }
  }
}

/** Never throws. `attemptRow` is the row's attempt state as the drain read it. */
async function failDelivery(
  msg: OutboundMessage,
  session: Session,
  agentGroup: AgentGroup,
  failure: unknown,
  attemptRow: DeliveryAttemptRow | undefined,
): Promise<void> {
  // Adapters can echo the destination or reply target in their error text.
  const original = failure instanceof Error ? failure.message : String(failure);
  let reason = original;
  for (const id of [msg.platformId, msg.inReplyTo]) {
    if (id && reason.includes(id)) reason = reason.replaceAll(id, () => logId(id)!);
  }
  const err = reason === original ? failure : new Error(reason);

  if (!attemptRow || (attemptRow.attempts === 0 && attemptRow.next_attempt_at === null)) {
    await reportDeliveryFailure(agentGroup.id, session, msg, err, 'retrying');
  }

  if (isChannelUnavailableError(failure)) {
    await holdForUnavailableChannel(agentGroup.id, session, msg, attemptRow, err);
    return;
  }

  const attempts = await recordAttemptRow(msg.id, session.id, err, attemptRow?.attempts ?? 0);
  if (attempts !== null && attempts >= MAX_DELIVERY_ATTEMPTS) {
    log.error('Message delivery failed permanently, giving up', {
      messageId: msg.id,
      sessionId: session.id,
      attempts,
      err,
    });
    await failPermanently(agentGroup.id, session, msg, err);
  } else {
    log.warn('Message delivery failed, will retry', {
      messageId: msg.id,
      sessionId: session.id,
      // null: the bookkeeping write itself failed; count unknown this tick.
      attempt: attempts,
      maxAttempts: MAX_DELIVERY_ATTEMPTS,
      err,
    });
  }
}

/** Park a send past its deadline; overdueDeliveries says what happens to the row next. */
function parkOverdueDelivery(
  msg: OutboundMessage,
  session: Session,
  agentGroup: AgentGroup,
  send: Promise<string | undefined>,
  firstDelivery: boolean,
  attemptRow: DeliveryAttemptRow | undefined,
): void {
  overdueDeliveries.set(session.id, (overdueDeliveries.get(session.id) ?? new Set<string>()).add(msg.id));
  const context = {
    messageId: msg.id,
    sessionId: session.id,
    channelType: msg.channelType,
    deadlineMs: DELIVERY_DEADLINE_MS,
  };
  // A system row is a host action (an agent's image rebuild runs for
  // minutes), so a long one is expected, not a stuck channel.
  if (msg.kind === 'system')
    log.info('System action still running past the delivery deadline, parked until it settles', context);
  else log.warn('Message delivery passed its deadline, parked until the send settles', context);

  let gaveUp = false;
  const giveUp = setTimeout(() => {
    gaveUp = true;
    log.error('Parked delivery never settled, marking it failed', {
      messageId: msg.id,
      sessionId: session.id,
      giveUpMs: OVERDUE_GIVE_UP_MS,
    });
    const err = new Error(`send did not settle within ${OVERDUE_GIVE_UP_MS} ms`);
    void failPermanently(agentGroup.id, session, msg, err).finally(() => unparkDelivery(session.id, msg.id));
  }, OVERDUE_GIVE_UP_MS);
  giveUp.unref();

  // After the give-up the row is recorded and unparked there, so a settle changes nothing.
  void send
    .finally(() => clearTimeout(giveUp))
    .then(async (platformMsgId) => {
      if (gaveUp) {
        log.warn('Parked send landed after the give-up, the row stays marked failed', {
          messageId: msg.id,
          sessionId: session.id,
          platformMsgId: logId(platformMsgId),
        });
        return;
      }
      await completeDelivery(msg, session, agentGroup, platformMsgId, firstDelivery);
      log.info('Overdue message delivery landed', { messageId: msg.id, sessionId: session.id });
    })
    .catch(async (err) => {
      if (gaveUp) return;
      if (err instanceof JournalRetired) await dropSuppressed(agentGroup.id, session, msg, err.message);
      else await failDelivery(msg, session, agentGroup, err, attemptRow);
    })
    .finally(() => {
      if (!gaveUp) unparkDelivery(session.id, msg.id);
    });
}

/** A suppressed row is closed as failed (never sent, never retried), quietly. */
async function dropSuppressed(
  agentGroupId: string,
  session: Session,
  msg: OutboundMessage,
  reason: string,
): Promise<void> {
  try {
    // A suppressed row must not stay queued over a brief runner lock (a
    // later drain could send what Stop withheld): idempotent, retry (busy.ts).
    const marked = await retryWhileBusy(() =>
      withExistingMailboxSession(agentGroupId, session.id, (mailbox) => {
        mailbox.markDeliveryFailed(msg.id);
        return true;
      }),
    );
    if (marked === undefined) throw new Error(`mailbox disappeared before dropping ${msg.id}`);
    await clearAttemptRow(msg.id);
    log.info('Outbound suppressed — not delivered', {
      messageId: msg.id,
      sessionId: session.id,
      kind: msg.kind,
      reason,
    });
    // eslint-disable-next-line no-catch-all/no-catch-all -- the row stays due; the next poll re-applies the suppressor
  } catch (err) {
    // Left due: the next poll consults the suppressor again before any send.
    log.error('Failed to drop suppressed outbound', { messageId: msg.id, sessionId: session.id, err });
  }
}

/** Existing projection feeds Agents/activity; a non-trigger system row informs the next turn. */
async function reportDeliveryFailure(
  agentGroupId: string,
  session: Session,
  msg: OutboundMessage,
  err: unknown,
  status: 'retrying' | 'failed',
): Promise<void> {
  const reason = err instanceof Error ? err.message : String(err);
  emitEngineEvent('outbound.failed', {
    sessionId: session.id,
    agentGroupId,
    channelType: msg.channelType ?? '',
    platformId: msg.platformId ?? '',
    err: new Error(`Delivery ${status} (${msg.id}): ${reason}`),
  });
  try {
    await withExistingMailboxSession(agentGroupId, session.id, async (mailbox) => {
      await mailbox.insertMessage({
        id: `delivery-feedback:${msg.id}:${status}`,
        kind: 'system',
        timestamp: new Date().toISOString(),
        platformId: null,
        channelType: null,
        threadId: null,
        trigger: false,
        processAfter: null,
        recurrence: null,
        content: JSON.stringify({
          action: 'outbound_delivery',
          status,
          result: {
            messageId: msg.id,
            channelType: msg.channelType,
            platformId: logId(msg.platformId),
            reason,
            guidance:
              status === 'retrying'
                ? 'Host will retry; do not resend this message.'
                : 'Message was not delivered. Do not assume the audience saw it.',
          },
        }),
      });
    });
    // eslint-disable-next-line no-catch-all/no-catch-all -- feedback must never break delivery retry/ack bookkeeping
  } catch (feedbackErr) {
    log.error('Failed to persist delivery feedback for agent', {
      messageId: msg.id,
      sessionId: session.id,
      err: feedbackErr,
    });
  }
}

/**
 * Terminal failure: mark the row failed mailbox-side, clear its attempt row
 * and tell observers. Bookkeeping errors are logged, never thrown — the next
 * tick re-reads the queue and tries again.
 */
async function failPermanently(
  agentGroupId: string,
  session: Session,
  msg: OutboundMessage,
  err: unknown,
): Promise<void> {
  try {
    // Terminal: a brief runner lock must not re-queue a row that already
    // used its attempts (and skip the agent's failure report). Idempotent,
    // so retry (busy.ts).
    const marked = await retryWhileBusy(() =>
      withExistingMailboxSession(agentGroupId, session.id, (mailbox) => {
        mailbox.markDeliveryFailed(msg.id);
        return true;
      }),
    );
    if (marked === undefined) {
      throw new Error(`mailbox disappeared before marking ${msg.id} failed`, { cause: err });
    }
    await clearAttemptRow(msg.id);
    await reportDeliveryFailure(agentGroupId, session, msg, err, 'failed');
  } catch (markErr) {
    log.error('Failed to record permanent delivery failure', {
      messageId: msg.id,
      sessionId: session.id,
      err: markErr,
    });
  }
}

/**
 * The channel said it cannot send right now (`ChannelUnavailableError`).
 * Hold the message without spending an attempt and re-try it every
 * UNAVAILABLE_RETRY_MS until the channel recovers. A hold that outlives
 * MAX_UNAVAILABLE_HOLD_MS fails permanently like any exhausted message.
 */
async function holdForUnavailableChannel(
  agentGroupId: string,
  session: Session,
  msg: OutboundMessage,
  attemptRow: DeliveryAttemptRow | undefined,
  err: unknown,
): Promise<void> {
  const nowMs = Date.now();
  const reason = err instanceof Error ? err.message : String(err);
  const holdStartedMs = attemptRow?.last_attempt_at ? Date.parse(attemptRow.last_attempt_at) : nowMs;
  if (Number.isFinite(holdStartedMs) && nowMs - holdStartedMs >= MAX_UNAVAILABLE_HOLD_MS) {
    log.error('Channel unavailable past the hold window, giving up', {
      messageId: msg.id,
      sessionId: session.id,
      channelType: msg.channelType,
      heldSince: attemptRow?.last_attempt_at,
      err,
    });
    await failPermanently(agentGroupId, session, msg, err);
    return;
  }

  /* eslint-disable no-catch-all/no-catch-all -- attempt bookkeeping must never break delivery */
  try {
    await deferDeliveryAttempt({
      messageId: msg.id,
      sessionId: session.id,
      now: new Date(nowMs).toISOString(),
      nextAttemptAt: new Date(nowMs + UNAVAILABLE_RETRY_MS).toISOString(),
      error: reason,
    });
  } catch (deferErr) {
    log.error('Failed to record delivery hold — retrying next poll', {
      messageId: msg.id,
      sessionId: session.id,
      err: deferErr,
    });
    return;
  }
  /* eslint-enable no-catch-all/no-catch-all */

  // Warn when a hold starts or its reason changes; the 15s re-tries of the
  // same hold stay at debug so a long outage doesn't flood the log.
  const fields = {
    messageId: msg.id,
    sessionId: session.id,
    channelType: msg.channelType,
    platformId: logId(msg.platformId),
    retryInMs: UNAVAILABLE_RETRY_MS,
    reason,
  };
  if (attemptRow?.last_error !== reason)
    log.warn('Channel unavailable — holding message without spending an attempt', fields);
  else log.debug('Channel still unavailable — message held', fields);
}

/**
 * Never hand a channel adapter a reply reference that is not a platform
 * message. Containers built before the runner-side guard can still inherit a
 * host-synthesized wake id (`chief-nudge:<approval>`); Discord then rejects
 * the whole post ("not snowflake") and retries exhaust. Drop just the
 * reference and post unthreaded. Router-namespaced platform ids and raw
 * delivered ids pass through unchanged; agent-to-agent routing keeps its id.
 */
async function withPlatformReplyTarget<
  T extends { id: string; kind: string; channelType: string | null; inReplyTo: string | null },
>(agentGroupId: string, session: Session, msg: T): Promise<T> {
  if (!msg.inReplyTo || msg.kind === 'system' || msg.kind === 'task_log' || msg.channelType === 'agent') return msg;
  const replyTo = msg.inReplyTo;
  const synthetic = await withExistingMailboxSession(agentGroupId, session.id, (mailbox) =>
    mailbox.isSyntheticInboundMessage(replyTo),
  );
  if (!synthetic) return msg;
  log.warn('Dropping non-platform reply reference; posting unthreaded', {
    messageId: msg.id,
    sessionId: session.id,
    inReplyTo: logId(replyTo),
  });
  return { ...msg, inReplyTo: null };
}

async function deliverMessage(
  msg: {
    id: string;
    kind: string;
    platformId: string | null;
    channelType: string | null;
    threadId: string | null;
    content: string;
    inReplyTo: string | null;
  },
  session: Session,
  originalReply: string | null,
): Promise<string | undefined> {
  if (!deliveryAdapter) {
    log.warn('No delivery adapter configured, dropping message', { id: msg.id });
    return;
  }

  const content = JSON.parse(msg.content);

  // System actions — handle internally (cli_request, etc.)
  if (msg.kind === 'system') {
    await inWriter(session.id, () => handleSystemAction(content, session, { messageId: msg.id }));
    return;
  }

  // Task-run log: the runner mirrors a run's final text here (one-door
  // delivery — final text never reaches a channel; the send_message tool is
  // the only delivery path from a task session). Append to the series log,
  // never deliver. The caller marks it delivered so it isn't retried.
  if (msg.kind === 'task_log') {
    if (session.messaging_group_id === null && isTaskThread(session.thread_id) && session.thread_id) {
      const series = session.thread_id.slice(`${TASKS_SYSTEM_THREAD_ID}:`.length);
      try {
        await appendRunLog(session.agent_group_id, series, typeof content.text === 'string' ? content.text : '');
      } catch (err) {
        log.warn('Failed to append task run log', { id: msg.id, sessionId: session.id, err });
      }
    } else {
      log.warn('task_log row outside a task session — ignoring', { id: msg.id, sessionId: session.id });
    }
    return;
  }

  // Agent-to-agent — route to target session via the agent-to-agent module.
  // Guarded by the channel_type check. If the module isn't installed the
  // `agent_destinations` table won't exist and `routeAgentMessage`'s permission
  // check will throw, which falls into the normal retry → mark-failed path.
  if (msg.channelType === 'agent') {
    if (!(await hasTable(getDb(), 'agent_destinations'))) {
      throw new Error(`agent-to-agent module not installed — cannot route message ${msg.id}`);
    }
    const { routeAgentMessage } = await import('./modules/agent-to-agent/agent-route.js');
    await routeAgentMessage(
      {
        id: msg.id,
        platform_id: msg.platformId,
        content: msg.content,
        in_reply_to: msg.inReplyTo,
      },
      session,
    );
    return;
  }

  // Permission check: the source agent must be allowed to deliver to this
  // channel destination. Two ways it passes:
  //
  //   1. The target is the session's own origin chat (session.messaging_group_id
  //      matches). An agent can always reply to the chat it was spawned from;
  //      requiring a destinations row for the obvious case is a footgun.
  //
  //   2. Otherwise, the agent must have an explicit agent_destinations row
  //      targeting that messaging group. createMessagingGroupAgent() inserts
  //      these automatically when wiring, so an operator wiring additional
  //      chats to the agent doesn't need a separate ACL step.
  //
  // Failures throw — unlike a silent `return`, an Error falls into the retry
  // path in deliverSessionMessages and eventually marks the message as failed
  // (instead of marking it delivered when nothing was actually delivered,
  // which was the pre-refactor bug).
  let deliverInstance: string | undefined;
  if (msg.channelType && msg.platformId) {
    // Resolve origin first, then this agent's destination-owned instance,
    // then the platform fallback. Every central lookup is awaited.
    const originMg = session.messaging_group_id ? await getMessagingGroup(session.messaging_group_id) : undefined;
    const mg =
      originMg && originMg.channel_type === msg.channelType && originMg.platform_id === msg.platformId
        ? originMg
        : ((await getMessagingGroupForOwnDestination(session.agent_group_id, msg.channelType, msg.platformId)) ??
          (await getMessagingGroupByPlatform(msg.channelType, msg.platformId)));
    const destination = `${msg.channelType}/${logId(msg.platformId)}`;
    if (!mg) {
      throw new Error(`unknown messaging group for ${destination} (message ${msg.id})`);
    }
    if (mg.detached_at) {
      throw new Error(`messaging group ${mg.id} is detached (bot removed from ${destination} at ${mg.detached_at})`);
    }

    const isOriginChat = session.messaging_group_id === mg.id;
    if (!isOriginChat && (await hasTable(getDb(), 'agent_destinations'))) {
      const row = await getDb().get<{ local_name: string }>(
        'SELECT local_name FROM agent_destinations WHERE agent_group_id = ? AND target_type = ? AND target_id = ? LIMIT 1',
        session.agent_group_id,
        'channel',
        mg.id,
      );
      if (!row) {
        throw new Error(`unauthorized channel destination: ${session.agent_group_id} cannot send to ${destination}`);
      }

      const { runDestinationGuards } = await import('./engine/destination-guards.js');
      const verdict = await runDestinationGuards({
        agentGroupId: session.agent_group_id,
        sessionId: session.id,
        messagingGroup: mg,
        destination: {
          localName: row.local_name,
          targetType: 'channel',
          targetId: mg.id,
        },
      });
      if (!verdict.allowed) {
        throw new Error(
          `destination guard rejected: ${session.agent_group_id} → ${destination} (${row.local_name}) — ${verdict.reason}`,
        );
      }
    }
    deliverInstance = mg.instance;
  }

  // Track pending questions for ask_user_question flow.
  // Guarded: without the interactive module, `pending_questions` doesn't
  // exist and we skip persistence — the card still delivers to the user,
  // but the response path has nowhere to land and will log unclaimed.
  if (content.type === 'ask_question' && content.questionId && (await hasTable(getDb(), 'pending_questions'))) {
    const title = content.title as string | undefined;
    const rawOptions = content.options as unknown;
    if (!title || !Array.isArray(rawOptions)) {
      log.error('ask_question missing required title/options — not persisting', {
        questionId: content.questionId,
      });
    } else {
      const inserted = await createPendingQuestion({
        question_id: content.questionId,
        session_id: session.id,
        message_out_id: msg.id,
        platform_id: msg.platformId,
        channel_type: msg.channelType,
        thread_id: msg.threadId,
        title,
        question: typeof content.question === 'string' ? content.question : '',
        options: normalizeOptions(rawOptions as never),
        created_at: new Date().toISOString(),
      });
      if (inserted) {
        log.info('Pending question created', { questionId: content.questionId, sessionId: session.id });
      }
    }
  }

  // Channel delivery
  if (!msg.channelType || !msg.platformId) {
    log.warn('Message missing routing fields', { id: msg.id });
    return;
  }

  // Read file attachments from outbox if the content declares files.
  // File I/O lives in session-manager.ts (symmetric with inbound
  // extractAttachmentFiles) — delivery just hands buffers to the adapter.
  const files =
    Array.isArray(content.files) && content.files.length > 0
      ? readOutboxFiles(session.agent_group_id, session.id, msg.id, content.files as string[])
      : undefined;

  let assistantName: string | undefined;
  let assistantPrefixSeparator: string | undefined;
  let suppressEmbeds: boolean | undefined;
  try {
    const currentAgentGroup = await getAgentGroup(session.agent_group_id);
    if (currentAgentGroup) {
      const row = await getContainerConfig(currentAgentGroup.id);
      if (row) {
        const cfg = configFromDb(row, currentAgentGroup);
        assistantName = cfg.assistantName;
        assistantPrefixSeparator = cfg.assistantPrefixSeparator;
        suppressEmbeds = cfg.suppressEmbeds;
      }
    }
  } catch (err) {
    log.debug('Failed to resolve per-session assistant brand', { err, sessionId: session.id });
  }

  // Agent-asked questions keep their own markup; host-built cards never come
  // through here, so only they get a channel's card-text escape.
  const deliveredContent =
    content.type === 'ask_question'
      ? JSON.stringify({ ...content, fromAgent: true })
      : withPlatformMessageId(content, msg.content, session.agent_group_id);
  // A row id is unique only within its session's mailbox; the session id makes it unique host-wide.
  const deliveryId = `${session.id}:${msg.id}`;
  const attempt = {
    sessionId: session.id,
    agentGroupId: session.agent_group_id,
    messageId: msg.id,
    channelType: msg.channelType,
    platformId: msg.platformId,
    threadId: msg.threadId,
    deliveryId,
    replyTo: originalReply,
    failureNotice: content.failureNotice === true,
    textHash:
      !files?.length && typeof content.text === 'string' && content.text
        ? createHash('sha256').update(content.text).digest('hex')
        : undefined,
  };
  await recordAttempt({ ...attempt, phase: 'submit' });
  let platformMsgId: string | undefined;
  try {
    platformMsgId = await deliveryAdapter.deliver(
      msg.channelType,
      msg.platformId,
      msg.threadId,
      msg.kind,
      deliveredContent,
      files,
      msg.inReplyTo,
      assistantName,
      assistantPrefixSeparator,
      suppressEmbeds,
      deliverInstance,
      deliveryId,
    );
  } catch (err) {
    await recordAttempt({ ...attempt, phase: 'uncertain' });
    throw err;
  }
  await recordAttempt({ ...attempt, phase: 'ack', receipt: platformMsgId });
  log.info('Message delivered', {
    id: msg.id,
    channelType: msg.channelType,
    platformId: logId(msg.platformId),
    platformMsgId: logId(platformMsgId),
    fileCount: files?.length,
  });

  clearOutbox(session.agent_group_id, session.id, msg.id);

  return platformMsgId;
}

/**
 * Post-delivery hooks.
 *
 * Registered modules observe each successfully delivered user-facing
 * message (non-system, non-agent, non-task_log) right after it is marked
 * delivered, with a first-delivery flag. This gives channel modules a
 * supported seam for one-time follow-through on a session's first outbound
 * message (e.g. onboarding affordances) without hardcoding platform
 * behavior in the delivery core.
 *
 * Hooks are decoration only: each invocation is wrapped in try/catch, so a
 * failing hook can never affect delivery, markDelivered, or retries.
 */
export interface PostDeliveryInfo {
  /**
   * True when this is the first message ever marked delivered in this
   * session. One row carries it, except while rows sent before any landed
   * are parked past their delivery deadline: each of those, and the next
   * row that goes out, can carry it too. Every delivered row counts toward
   * the flag (including system rows the hook itself never fires for); the
   * hook only ever observes user-facing rows.
   */
  firstDelivery: boolean;
}

export type PostDeliveryHook = (msg: OutboundMessage, session: Session, info: PostDeliveryInfo) => void | Promise<void>;

const postDeliveryHooks: PostDeliveryHook[] = [];

export function registerPostDeliveryHook(hook: PostDeliveryHook): void {
  postDeliveryHooks.push(hook);
}

/**
 * Delivery action registry.
 *
 * Modules register handlers for system-kind outbound message actions via
 * `registerDeliveryAction`. Unknown actions log "Unknown system action".
 *
 * Privileged delivery actions (create_agent, install_packages,
 * add_mcp_server) register with a guard spec: every path to the handler body
 * — dispatch, approved replay, test lookup — goes through the guard consult
 * (allow / hold / deny), so there is no unguarded route to it. On approve,
 * the continuation re-enters the same entry carrying the approval row as its
 * grant (`reenterGuardedDeliveryAction`), so the structural checks are
 * re-run live. Plain actions (the cli_request bridge — its inner
 * commands are guarded at dispatch) register with an
 * explicit `unguarded(<reason>)` declaration instead of a spec — omission is
 * not representable, so the decision to run unguarded is visible, and
 * justified, at the registration site.
 */
/**
 * Handlers run with NO mailbox session held — they (and anything they call,
 * e.g. writeSessionMessage or dispatch) open their own sessions. Never
 * accept or capture an open MailboxSession here: implementations may
 * serialize session() per key, and a held session would deadlock them.
 */
/** Where a delivered action came from. `messageId` is the outbound row id:
 * stable across delivery retries of the same row, so handlers can derive
 * idempotency keys from it (a handler that fails after a durable effect is
 * re-run with the same id). */
export interface DeliveryActionContext {
  messageId: string;
}

export type DeliveryActionHandler = (
  content: Record<string, unknown>,
  session: Session,
  context?: DeliveryActionContext,
) => Promise<void>;

type DeliveryEntry =
  { guard: Unguarded; handler: DeliveryActionHandler } | { guard: DeliveryGuardSpec; handler: GuardedDeliveryHandler };

// Lazy because module barrels register actions while delivery.ts is still
// evaluating through circular imports. A hoisted var avoids a TDZ.
// eslint-disable-next-line no-var
var deliveryActionsSingleton: Map<string, DeliveryEntry> | undefined;
function getDeliveryActions(): Map<string, DeliveryEntry> {
  if (!deliveryActionsSingleton) deliveryActionsSingleton = new Map<string, DeliveryEntry>();
  return deliveryActionsSingleton;
}

function isUnguardedEntry(entry: DeliveryEntry): entry is Extract<DeliveryEntry, { guard: Unguarded }> {
  return isUnguarded(entry.guard);
}

/** See the batch-preview invocation in the delivery poll for semantics. */
type DeliveryBatchPreviewHook = (
  batch: Array<{ kind: string; content: string }>,
  session: Session,
) => void | Promise<void>;
const batchPreviewHooks: DeliveryBatchPreviewHook[] = [];
export function registerDeliveryBatchPreview(hook: DeliveryBatchPreviewHook): void {
  batchPreviewHooks.push(hook);
}

export function registerDeliveryAction(action: string, handler: DeliveryActionHandler, unguardedDecl: Unguarded): void;
export function registerDeliveryAction(action: string, handler: GuardedDeliveryHandler, spec: DeliveryGuardSpec): void;
export function registerDeliveryAction(
  action: string,
  handler: DeliveryActionHandler | GuardedDeliveryHandler,
  guardDecl: DeliveryGuardSpec | Unguarded,
): void {
  const existing = getDeliveryActions().get(action);
  if (existing) {
    // Replacing a guard-wrapped action with an unguarded handler would
    // disarm the guard while its catalog entry still exists — refuse. A
    // skill that wants to extend a guarded action must compose at the
    // module's exported functions instead, or re-register with a guard spec
    // of its own.
    if (isUnguarded(guardDecl) && !isUnguardedEntry(existing)) {
      throw new Error(
        `delivery action "${action}" is guard-wrapped; re-registering it without a guard spec would disarm the guard`,
      );
    }
    log.warn('Delivery action handler overwritten', { action });
  }
  // The overloads pair each handler shape with its declaration; the merged
  // implementation signature erases that pairing, hence the one cast.
  getDeliveryActions().set(action, { guard: guardDecl, handler } as DeliveryEntry);
}

/**
 * Approve continuation for a guard-wrapped delivery action: re-enter the
 * entry with the approval row as the grant. The guard treats the grant as
 * hold-satisfied but re-runs the structural checks, so approve-then-revoke
 * does not execute. Domains register this as their approval handler in the
 * same line that registers the action.
 */
export function reenterGuardedDeliveryAction(action: string) {
  return async (ctx: { session: Session; payload: Record<string, unknown>; approval: PendingApproval }) => {
    const entry = getDeliveryActions().get(action);
    if (!entry || isUnguardedEntry(entry)) {
      log.warn('Approved replay for an action that is not guard-wrapped — dropping', { action });
      return;
    }
    const { content, context } = splitReplayPayload(ctx.payload);
    await runGuarded(action, entry.guard, entry.handler, content, ctx.session, ctx.approval, context);
  };
}

/**
 * The invocable for a registered action — the raw handler for unguarded
 * entries, the guard-consulting path for guarded ones. Dispatch and tests
 * both come through here; there is no route around the guard.
 */
export function getDeliveryAction(action: string): DeliveryActionHandler | undefined {
  const entry = getDeliveryActions().get(action);
  if (!entry) return undefined;
  if (isUnguardedEntry(entry)) return entry.handler;
  return (content, session, context) => runGuarded(action, entry.guard, entry.handler, content, session, null, context);
}

/**
 * Handle system actions from the container agent.
 * These are written to messages_out because the container can't write to inbound.db.
 * The host applies them to inbound.db here.
 */
async function handleSystemAction(
  content: Record<string, unknown>,
  session: Session,
  context?: DeliveryActionContext,
): Promise<void> {
  const action = content.action as string;
  log.info('System action from agent', { sessionId: session.id, action });

  const registered = getDeliveryAction(action);
  if (registered) {
    await registered(content, session, context);
    return;
  }

  log.warn('Unknown system action', { action });
}

export function stopDeliveryPolls(): void {
  activePolling = false;
  sweepPolling = false;
}

/**
 * The router stores inbound rows as `<platform message id>:<agent group id>`
 * (see messageIdForAgent in router.ts), and the agent's add_reaction tool
 * hands that row id back as the target. The platform only knows the part
 * before the suffix — Telegram answers "message to react not found" — so
 * strip it before the adapter sees the operation.
 */
export function withPlatformMessageId(content: unknown, raw: string, agentGroupId: string): string {
  if (!content || typeof content !== 'object') return raw;
  const { operation, messageId } = content as { operation?: unknown; messageId?: unknown };
  const suffix = `:${agentGroupId}`;
  if (!operation || typeof messageId !== 'string' || !messageId.endsWith(suffix)) return raw;
  return JSON.stringify({ ...content, messageId: messageId.slice(0, -suffix.length) });
}
