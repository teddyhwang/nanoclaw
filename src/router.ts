/**
 * Inbound message routing.
 *
 * Channel adapter event → resolve messaging group → sender resolver →
 * resolve/pick agent → access gate → resolve/create session → write
 * messages_in → wake container.
 *
 * Two module hooks (registered by the permissions module):
 *   - `setSenderResolver` runs BEFORE agent resolution so user rows get
 *     upserted even if the message ends up dropped by agent wiring.
 *     Without the module, userId is null and downstream code tolerates it.
 *   - `setAccessGate` runs AFTER agent resolution so policy decisions can
 *     branch on the target agent group. Without the module, access is
 *     allow-all.
 *
 * `dropped_messages` is core audit infra. Core writes rows for structural
 * drops (no agent wired, no trigger match); the access gate writes rows
 * for policy refusals.
 */
import { emitEngineEvent } from './engine/events.js';
import { recordVoiceHistory } from './media/voice-history.js';
import { getChannelAdapter, getChannelDefaults } from './channels/channel-registry.js';
import { resolveThreadPolicy, resolveUnknownSenderPolicy } from './channels/channel-defaults.js';
import { gateCommand } from './command-gate.js';
import { getDeliveryAdapter } from './delivery.js';
import { getAgentGroup } from './db/agent-groups.js';
import { getInboundConsumer } from './db/consumed-inbound.js';
import { recordDroppedMessage } from './db/dropped-messages.js';
import {
  createMessagingGroupIfAbsent,
  getMessagingGroupAgents,
  getMessagingGroupWithAgentCount,
} from './db/messaging-groups.js';
import { findMostRecentClosedSessionForAgent, findSessionByAgentGroup, findSessionForAgent } from './db/sessions.js';
import { backfillSession, fanInboundMessage } from './modules/cross-session-context/index.js';
import { gatherWakeContext, takeWriteTurn } from './wake-context.js';
import { startTypingRefresh, stopTypingRefresh } from './modules/typing/index.js';
import { log } from './log.js';
import { resolveSession, withExistingMailboxSession, writeSessionMessage } from './session-manager.js';
import { requestWake } from './request-wake.js';
import { getSession } from './db/sessions.js';
import { commandText, slashCommandName } from './slash-command.js';
import { matchesTrigger } from './trigger-matcher.js';
import type { AgentGroup, MessagingGroup, MessagingGroupAgent, Session } from './types.js';
import type { InboundEvent } from './channels/adapter.js';

function generateId(): string {
  return `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Sender-resolver hook. Runs before agent resolution.
 *
 * The permissions module registers this to extract the sender's namespaced
 * user id and upsert the users row. Returns null when the payload doesn't
 * carry enough info to identify a sender. Without the hook, every message
 * arrives at the gate with userId=null.
 */
export type SenderResolverFn = (event: InboundEvent) => string | null | Promise<string | null>;

let senderResolver: SenderResolverFn | null = null;

export function setSenderResolver(fn: SenderResolverFn): void {
  if (senderResolver && senderResolver !== fn)
    throw new Error('Sender resolver already installed; register with addSenderResolver');
  senderResolver = fn;
}

/**
 * Access-gate hook. Runs after agent resolution.
 *
 * The permissions module registers this; without it, core defaults to
 * allow-all. The gate receives the raw event so it can extract the sender
 * name for audit-trail purposes, and it is responsible for recording its
 * own `dropped_messages` row on refusal (structural drops are already
 * recorded by core before the gate runs).
 */
export type AccessGateResult =
  /** `dropRecorded`: the gate already logged this drop with its own reason. */
  { allowed: true } | { allowed: false; reason: string; dropRecorded?: boolean };

export type AccessGateFn = (
  event: InboundEvent,
  userId: string | null,
  mg: MessagingGroup,
  agentGroupId: string,
  intent?: 'engage' | 'context',
) => AccessGateResult | Promise<AccessGateResult>;

let accessGate: AccessGateFn | null = null;

export function setAccessGate(fn: AccessGateFn): void {
  if (accessGate && accessGate !== fn) throw new Error('Access gate already installed; register with addAccessGate');
  accessGate = fn;
}

/**
 * Per-wiring sender-scope hook. Runs alongside the access gate for each
 * agent that would otherwise engage — lets the permissions module enforce
 * `sender_scope='known'` on wirings that are stricter than the messaging
 * group's `unknown_sender_policy`. When the hook isn't registered (module
 * not installed), sender_scope is a no-op.
 */
export type SenderScopeGateFn = (
  event: InboundEvent,
  userId: string | null,
  mg: MessagingGroup,
  agent: MessagingGroupAgent,
) => AccessGateResult | Promise<AccessGateResult>;

let senderScopeGate: SenderScopeGateFn | null = null;

export function setSenderScopeGate(fn: SenderScopeGateFn): void {
  if (senderScopeGate && senderScopeGate !== fn)
    throw new Error('Sender scope gate already installed; register with addSenderScopeGate');
  senderScopeGate = fn;
}

/**
 * Per-wiring engagement-gate hook. For each wired agent, core decides whether
 * an inbound message will 'wake' the agent, 'accumulate' (stored as context),
 * or 'drop'. Registered gates then run in registration order before the
 * message is delivered to that wiring's session mailbox (when core engagement
 * fires and the access or sender-scope gate refuses, those gates have already
 * run and may have recorded a drop or sender-approval prompt).
 *
 * A gate can only narrow the outcome ('wake' -> 'accumulate' -> 'drop'), so it
 * can never admit a sender refused by the access or sender-scope gate. A gate
 * returning 'accumulate' on a wiring whose ignored_message_policy is 'drop'
 * clamps immediately to 'drop' so subsequent gates see the effective outcome.
 * Gates are invoked even when the outcome is already 'drop' so rate or loop
 * limiters can observe unaddressed traffic. Both wake and silent context
 * require access and sender-scope admission; a drop does not imply admission.
 *
 * Gates receive shallow-isolated snapshots of event, mg, and wiring so
 * mutations inside a gate cannot alter routing or subsequent wirings. A throw
 * or invalid return value logs an error and fails closed to 'drop' for that
 * wiring (later gates for the same wiring see 'drop' and cannot widen it)
 * without aborting delivery to other wired agents. Returns an idempotent
 * unregister function.
 */
export type EngagementOutcome = 'wake' | 'accumulate' | 'drop';

export interface EngagementGateInput {
  event: Readonly<InboundEvent>;
  userId: string | null;
  mg: Readonly<MessagingGroup>;
  wiring: Readonly<MessagingGroupAgent>;
  /** Thread id after the wiring's thread policy (null = no thread). */
  threadId: string | null;
  outcome: EngagementOutcome;
}

export type EngagementGateFn = (input: EngagementGateInput) => EngagementOutcome | Promise<EngagementOutcome>;

const OUTCOME_RANK: Record<EngagementOutcome, number> = { drop: 0, accumulate: 1, wake: 2 };

interface EngagementGateEntry {
  gate: EngagementGateFn;
}

const engagementGates = new Set<EngagementGateEntry>();

export function registerEngagementGate(fn: EngagementGateFn): () => void {
  const entry: EngagementGateEntry = { gate: fn };
  engagementGates.add(entry);
  return () => {
    engagementGates.delete(entry);
  };
}

async function applyEngagementGates(input: EngagementGateInput): Promise<EngagementOutcome> {
  const clamp = (value: EngagementOutcome): EngagementOutcome =>
    value === 'accumulate' && input.wiring.ignored_message_policy !== 'accumulate' ? 'drop' : value;
  let outcome = clamp(input.outcome);
  if (engagementGates.size === 0) return outcome;
  const snapshot = [...engagementGates];
  for (const { gate } of snapshot) {
    const gateEvent: InboundEvent = {
      ...input.event,
      message: { ...input.event.message },
      ...(input.event.replyTo ? { replyTo: { ...input.event.replyTo } } : {}),
    };
    let asked: unknown;
    try {
      asked = await gate({
        event: gateEvent,
        userId: input.userId,
        mg: { ...input.mg },
        wiring: { ...input.wiring },
        threadId: input.threadId,
        outcome,
      });
    } catch (err) {
      log.error('Engagement gate threw; failing closed to drop for wiring', {
        messagingGroupId: input.mg.id,
        agentGroupId: input.wiring.agent_group_id,
        err,
      });
      outcome = 'drop';
      continue;
    }
    if (typeof asked !== 'string' || !Object.hasOwn(OUTCOME_RANK, asked)) {
      log.error('Engagement gate returned invalid outcome; failing closed to drop for wiring', {
        messagingGroupId: input.mg.id,
        agentGroupId: input.wiring.agent_group_id,
        returned: asked,
      });
      outcome = 'drop';
      continue;
    }
    const candidate = asked as EngagementOutcome;
    if (OUTCOME_RANK[candidate] < OUTCOME_RANK[outcome]) outcome = clamp(candidate);
  }
  return outcome;
}

/**
 * Message-interceptor hook. Runs at the very top of routeInbound, before
 * messaging-group resolution. When an interceptor returns true the message is
 * consumed and routing stops. Multiple interceptors may register; they run in
 * registration order and the first to claim the message (return true) wins.
 *
 * Used by modules to capture free-text DM replies during multi-step approval
 * flows — the permissions module (agent naming during channel registration)
 * and the approvals module (reject-with-reason capture).
 */
export type MessageInterceptorFn = (event: InboundEvent) => Promise<boolean>;

const messageInterceptors: MessageInterceptorFn[] = [];

export function registerMessageInterceptor(fn: MessageInterceptorFn): void {
  messageInterceptors.push(fn);
}

/**
 * Engage-decision observer. Fires once per (event, wiring) pair immediately
 * after `evaluateEngage` has decided, carrying the inputs AND the verdict.
 *
 * This is deliberately an OBSERVER, not a gate: the return value is ignored
 * and observers are invoked fire-and-forget, so nothing here can change
 * whether a message engages or add latency to routing. It exists so a host
 * can evaluate an alternative engage strategy (e.g. a classifier) against
 * the live regex/mention verdict on real traffic before anything is allowed
 * to act on it. A gate would conflate measurement with control; the point of
 * this seam is to measure first.
 *
 * Why here and not in a message interceptor: interceptors run at the top of
 * `routeInbound`, before messaging-group resolution, so they cannot see the
 * per-wiring `engage_mode` or the verdict this hook reports.
 *
 * Observers MUST NOT throw. Errors are caught and dropped to a debug log;
 * an observer is never allowed to break delivery.
 */
export interface EngageObservation {
  event: InboundEvent;
  agent: MessagingGroupAgent;
  messagingGroup: MessagingGroup;
  /** Plain text extracted from the inbound, as `evaluateEngage` saw it. */
  text: string;
  isMention: boolean;
  isReplyToBot: boolean;
  isReaction: boolean;
  /** What the live engage logic decided. The ground truth to compare against. */
  engaged: boolean;
}

export type EngageObserverFn = (obs: EngageObservation) => void | Promise<void>;

const engageObservers: EngageObserverFn[] = [];

export function registerEngageObserver(fn: EngageObserverFn): () => void {
  engageObservers.push(fn);
  return () => {
    const i = engageObservers.indexOf(fn);
    if (i >= 0) engageObservers.splice(i, 1);
  };
}

function notifyEngageObservers(obs: EngageObservation): void {
  if (engageObservers.length === 0) return;
  for (const observe of engageObservers) {
    // Fire-and-forget by design: routing must not await an observer. Both
    // the sync throw and the async rejection are swallowed.
    try {
      void Promise.resolve(observe(obs)).catch((err) => {
        log.debug('engage observer failed', { err });
      });
    } catch (err) {
      log.debug('engage observer threw synchronously', { err });
    }
  }
}

/**
 * Channel-registration hook. Runs when the router sees a mention/DM on a
 * messaging group that has no wirings AND hasn't been denied. The hook is
 * expected to escalate to an owner (card, etc.) and arrange for future
 * replay via routeInbound after approval. Fire-and-forget from the
 * router's perspective.
 *
 * Registered by the permissions module. Without the module the router
 * silently records the drop with reason='no_agent_wired' and moves on.
 */
export type ChannelRequestGateFn = (mg: MessagingGroup, event: InboundEvent) => Promise<void>;

let channelRequestGate: ChannelRequestGateFn | null = null;

export function setChannelRequestGate(fn: ChannelRequestGateFn): void {
  if (channelRequestGate) {
    log.warn('Channel-request gate overwritten');
  }
  channelRequestGate = fn;
}

/**
 * Session-created hook. When an engaged (waking) message creates a
 * brand-new session, registered hooks are notified after the triggering
 * message is written to the session's inbound DB, with the resolved
 * messaging group, thread id, session mode, and triggering message.
 *
 * Channel modules can use it for platform-specific conversation bootstrap
 * (thread naming, retiring onboarding affordances) without the router
 * carrying platform timing knowledge. The hook fires for every
 * created+engaged session — is_group / session-mode filtering is the
 * consumer's business.
 *
 * Fire-and-forget: hooks are try/caught (and async rejections logged), so
 * a failing hook can never affect routing or the container wake. No-op
 * when nothing is registered.
 */
export interface SessionCreatedEvent {
  /** The just-created session. */
  session: Session;
  /** The messaging group the triggering message arrived on. */
  mg: MessagingGroup;
  /** Platform address of the triggering inbound event. */
  platformId: string;
  /** Resolved thread id after the wiring's thread policy (null = no thread). */
  threadId: string | null;
  /** Resolved session mode after the wiring's thread policy. */
  sessionMode: MessagingGroupAgent['session_mode'];
  /** The triggering inbound message as received from the adapter. */
  message: { id: string; kind: string; content: string; timestamp: string };
}

export type SessionCreatedHook = (event: SessionCreatedEvent) => void | Promise<void>;

const sessionCreatedHooks: SessionCreatedHook[] = [];

export function registerSessionCreatedHook(hook: SessionCreatedHook): void {
  sessionCreatedHooks.push(hook);
}

function dispatchSessionCreated(event: SessionCreatedEvent): void {
  for (const hook of sessionCreatedHooks) {
    try {
      Promise.resolve(hook(event)).catch((err) =>
        log.error('Session-created hook failed', { sessionId: event.session.id, err }),
      );
    } catch (err) {
      log.error('Session-created hook threw', { sessionId: event.session.id, err });
    }
  }
}

function safeParseContent(raw: string): { text?: string; sender?: string; senderId?: string } {
  try {
    return JSON.parse(raw);
  } catch {
    return { text: raw };
  }
}

/**
 * Route an inbound message from a channel adapter to the correct session.
 * Creates messaging group + session if they don't exist yet.
 */
export function routeInbound(event: InboundEvent): Promise<void> {
  return routeAdapterInbound(event);
}

/** @internal Receiver history comes only from live adapter setup, never the event envelope. */
export async function routeAdapterInbound(event: InboundEvent, receivingBotUserId?: string): Promise<void> {
  // A reply a host prompt already consumed never reached any session's
  // inbound.db, so session dedup can't catch a recovered (startup/reconnect
  // backfill) or redelivered copy. Drop it before anything else sees it.
  const consumedBy = await getInboundConsumer(event);
  if (consumedBy) {
    log.info('Inbound already consumed by a host prompt, skipping', {
      channelType: event.channelType,
      platformId: event.platformId,
      messageId: event.message.id,
      consumedBy,
    });
    return;
  }

  // Pre-route interceptors — let modules consume messages before any routing
  // (e.g. free-text DM replies during multi-step approval flows). They run in
  // registration order; the first to claim the message stops routing. The
  // sequential await is intentional — first-to-claim is order-dependent.
  for (const intercept of messageInterceptors) {
    if (await intercept(event)) return;
  }

  // 0. Apply the adapter's thread policy. Non-threaded adapters (Telegram,
  //    WhatsApp, iMessage, email) collapse threads to the channel. Resolved
  //    by the RECEIVING instance — sibling instances of one platform can
  //    differ in thread support.
  const adapter = getChannelAdapter(event.instance ?? event.channelType);
  if (adapter && !adapter.supportsThreads) {
    event = { ...event, threadId: null };
  } else if (event.threadId !== null && event.threadId === event.platformId) {
    // Chat SDK uses channel id as a top-level pseudo-thread on flat surfaces.
    event = { ...event, threadId: null };
  }

  const isMention = event.message.isMention === true;
  const isBotLoopback = event.message.isBotMessage === true;
  const isSelfEcho = event.message.isSelfMessage === true;
  const isBackfill = event.message.isBackfill === true;

  // 1. Combined lookup: messaging_group row + count of wired agents in a
  //    single query. Cheap short-circuit for the common "unwired channel"
  //    case — one DB read and we're out, no auto-create, no sender
  //    resolution, no log spam. Exact-on-instance: an unknown named
  //    instance falls through to auto-create rather than hijacking a
  //    sibling instance's row.
  const found = await getMessagingGroupWithAgentCount(
    event.channelType,
    event.platformId,
    event.instance ?? event.channelType,
  );

  let mg: MessagingGroup;
  let agentCount: number;
  if (!found) {
    // No messaging_groups row. Auto-create only when the message warrants
    // attention (the bot was addressed — @mention or DM). Plain chatter in
    // channels we merely sit in stays silent — no row, no DB writes.
    if (!isMention || isBotLoopback || isBackfill) return;
    const mgId = `mg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    mg = {
      id: mgId,
      channel_type: event.channelType,
      platform_id: event.platformId,
      // Persist the receiving instance — without this, the first bot's row
      // would absorb every sibling instance's traffic.
      instance: event.instance ?? event.channelType,
      name: null,
      is_group: event.message.isGroup ? 1 : 0,
      // Policy from the receiving channel's declared defaults (DM vs group
      // context); undeclared adapters resolve through the behavior-faithful
      // fallback, which is 'request_approval' in both contexts — identical
      // to the historical hardcode.
      unknown_sender_policy: resolveUnknownSenderPolicy(
        event.instance ?? event.channelType,
        event.message.isGroup === true,
        event.channelType,
      ),
      denied_at: null,
      created_at: new Date().toISOString(),
    };
    const created = await createMessagingGroupIfAbsent(
      mg,
      !isSelfEcho && event.message.kind === 'chat-sdk' ? receivingBotUserId : undefined,
    );
    const resolved = await getMessagingGroupWithAgentCount(
      event.channelType,
      event.platformId,
      event.instance ?? event.channelType,
    );
    if (!resolved) throw new Error('Messaging group disappeared after first-message insert');
    mg = resolved.mg;
    agentCount = resolved.agentCount;
    if (created) {
      log.info('Auto-created messaging group', {
        id: mgId,
        channelType: event.channelType,
        platformId: event.platformId,
      });
    }
  } else {
    mg = found.mg;
    agentCount = found.agentCount;
  }

  // 1b. No wirings — either silent drop (plain chatter / denied channel) or
  //     escalate to owner for channel-registration approval.
  if (agentCount === 0) {
    if (!isMention || isBotLoopback || isBackfill) return;
    if (mg.denied_at) {
      log.debug('Message dropped — channel was denied by owner', {
        messagingGroupId: mg.id,
        deniedAt: mg.denied_at,
      });
      return;
    }

    const parsed = safeParseContent(event.message.content);
    await recordDroppedMessage({
      channel_type: event.channelType,
      platform_id: event.platformId,
      user_id: null,
      sender_name: parsed.sender ?? null,
      reason: 'no_agent_wired',
      messaging_group_id: mg.id,
      agent_group_id: null,
    });

    if (channelRequestGate) {
      // Fire-and-forget escalation. The gate is expected to build a card,
      // persist pending_channel_approvals, and replay the event via
      // routeInbound after approval. Errors are logged internally — the
      // user's message still stays dropped here either way.
      void channelRequestGate(mg, event).catch((err) =>
        log.error('Channel-request gate threw', { messagingGroupId: mg.id, err }),
      );
    } else {
      log.warn('MESSAGE DROPPED — no agent groups wired and no channel-request gate registered', {
        messagingGroupId: mg.id,
        channelType: event.channelType,
        platformId: event.platformId,
      });
    }
    return;
  }

  // 2. Sender resolution (permissions module upserts the users row as a
  //    side effect so later role/access lookups find a real record).
  //    Without the module, userId is null — downstream tolerates it.
  const userId: string | null = senderResolver ? await senderResolver(event) : null;
  emitEngineEvent('inbound.routed', { event, userId });

  // 3. Fetch wired agents in full (we already know the count is > 0; now
  //    we need their actual rows for fan-out).
  const agents = await getMessagingGroupAgents(mg.id);

  // 4. Fan-out: evaluate each wired agent independently against engage_mode,
  //    sender_scope, and access gate. An agent that engages gets its own
  //    session and container wake. An agent that declines but has
  //    ignored_message_policy='accumulate' still gets the message stored in
  //    its session without triggering a wake so the context is available when it does
  //    engage later. Drop policy = skip silently.
  //
  //    Subscribe (for mention-sticky wirings on threaded platforms) fires
  //    once per message from this loop — the first engaging mention-sticky
  //    wiring triggers adapter.subscribe(...); subsequent wirings don't
  //    re-subscribe (chat.subscribe is idempotent anyway, but the flag
  //    avoids the extra await).
  const parsed = safeParseContent(event.message.content);
  const messageText = parsed.text ?? '';
  const replyToMessageId =
    typeof (parsed as { replyTo?: { messageId?: string } }).replyTo?.messageId === 'string'
      ? (parsed as { replyTo: { messageId: string } }).replyTo.messageId
      : null;
  const replyBotInChain = (parsed as { replyTo?: { botInChain?: boolean } }).replyTo?.botInChain === true;

  // Per-wiring thread policy inputs, resolved once per event. Each wiring's
  // threads override (NULL = inherit) resolves against the channel's declared
  // defaults, hard-bounded by the live adapter's raw capability. Undeclared
  // adapters resolve through the behavior-faithful fallback, so a NULL-threads
  // wiring reproduces the historical supportsThreads-derived routing exactly.
  const channelDefaults = getChannelDefaults(mg.instance ?? mg.channel_type, mg.channel_type);
  const supportsThreads = adapter?.supportsThreads === true;

  let engagedCount = 0;
  let accumulatedCount = 0;
  let dropRecorded = false;
  let subscribed = false;

  try {
    for (const agent of agents) {
      const agentGroup = await getAgentGroup(agent.agent_group_id);
      if (!agentGroup) continue;

      // Effective thread id for THIS wiring: the event-derived address is
      // policy-stripped when the wiring (or its channel declaration) opts out
      // of threads. event.replyTo is operator intent from the CLI admin
      // transport and is never nulled. Guard: platform thread ids must never
      // collide with the reserved 'system:%' session namespace
      // (src/db/sessions.ts) — they are platform-native identifiers, and this
      // is the only place an inbound thread id enters session resolution.
      const threadsEnabled = resolveThreadPolicy(
        agent.threads ?? null,
        channelDefaults,
        mg.is_group === 1,
        supportsThreads,
      );
      const effectiveThreadId = threadsEnabled ? event.threadId : null;
      const effectiveSessionMode =
        threadsEnabled && agent.session_mode !== 'agent-shared' && mg.is_group !== 0
          ? 'per-thread'
          : agent.session_mode;

      const isReplyToBotOutbound =
        !isBotLoopback && replyToMessageId
          ? await isReplyToOurBot(
              agent.agent_group_id,
              mg.id,
              effectiveThreadId,
              effectiveSessionMode,
              replyToMessageId,
            )
          : false;
      const isReplyToBot = !isBotLoopback && (isReplyToBotOutbound || replyBotInChain);
      const isReaction = event.message.kind === 'reaction';
      const engages =
        isBotLoopback || isBackfill
          ? false
          : isReaction
            ? evaluateReactionEngage(isReplyToBotOutbound)
            : evaluateEngage(agent, messageText, isMention, isReplyToBot);

      // Report the decision to observers (non-vetoing, fire-and-forget). Skips
      // loopback/backfill: those are forced non-engage for mechanical reasons
      // and carry no signal about whether a real message deserved a reply.
      if (!isBotLoopback && !isBackfill) {
        notifyEngageObservers({
          event,
          agent,
          messagingGroup: mg,
          text: messageText,
          isMention,
          isReplyToBot,
          isReaction,
          engaged: engages,
        });
      }

      // Silent context also enters the session and can stage attachments.
      // Apply both policies before resolving a session, without prompting
      // anyone to approve a message that did not address this agent.
      const accumulate = !engages && !isSelfEcho && agent.ignored_message_policy === 'accumulate';
      const access =
        (engages || accumulate) && accessGate
          ? await accessGate(event, userId, mg, agent.agent_group_id, engages ? 'engage' : 'context')
          : null;
      if (access && !access.allowed && access.dropRecorded) dropRecorded = true;
      const accessOk = (engages || accumulate) && (access?.allowed ?? true);
      const scopeOk = accessOk && (!senderScopeGate || (await senderScopeGate(event, userId, mg, agent)).allowed);

      const outcome = await applyEngagementGates({
        event,
        userId,
        mg,
        wiring: agent,
        threadId: effectiveThreadId,
        outcome: !scopeOk ? 'drop' : engages ? 'wake' : 'accumulate',
      });

      if (outcome === 'wake') {
        await deliverToAgent(
          agent,
          agentGroup,
          mg,
          event,
          userId,
          effectiveSessionMode,
          effectiveThreadId,
          true,
          isReplyToBotOutbound,
        );
        engagedCount++;

        // Mention-sticky: ask the adapter to subscribe the thread so the
        // platform's subscribed-message path carries follow-ups without
        // requiring another @mention. Uses this wiring's OWN effective thread
        // id — a non-null value already implies the adapter supports threads
        // (resolveThreadPolicy hard-ANDs the capability). DMs, non-threaded
        // platforms, and thread-opted-out wirings skip.
        if (
          !subscribed &&
          agent.engage_mode === 'mention-sticky' &&
          adapter?.subscribe &&
          effectiveThreadId !== null &&
          mg.is_group !== 0
        ) {
          subscribed = true;
          // Fire-and-forget — subscribe is platform-side bookkeeping and
          // shouldn't block message routing. Errors are logged inside the
          // adapter (or by the promise rejection handler below).
          void adapter.subscribe(event.platformId, effectiveThreadId).catch((err) => {
            log.warn('adapter.subscribe failed', { channelType: event.channelType, threadId: effectiveThreadId, err });
          });
        }
      } else if (isSelfEcho) {
        log.debug('Self-echo dropped (not stored as accumulate context)', {
          agentGroupId: agent.agent_group_id,
          messageId: event.message.id,
        });
      } else if (outcome === 'accumulate') {
        await deliverToAgent(
          agent,
          agentGroup,
          mg,
          event,
          userId,
          effectiveSessionMode,
          effectiveThreadId,
          false,
          isReplyToBotOutbound,
        );
        accumulatedCount++;
      } else {
        log.debug('Message not engaged for agent (drop policy)', {
          agentGroupId: agent.agent_group_id,
          engage_mode: agent.engage_mode,
          engages,
          accessOk,
          scopeOk,
        });
      }
    }
  } finally {
    // After the fan-out, so an addressed session claims its own budget first.
    // Not awaited: history never delays the next message or a reply.
    void recordVoiceHistory(event, userId, mg);
  }

  if (engagedCount + accumulatedCount === 0) {
    const dropReason = isSelfEcho ? 'self_echo' : 'no_agent_engaged';
    // One row per chat: a second write here would replace the gate's reason.
    if (!dropRecorded) {
      await recordDroppedMessage({
        channel_type: event.channelType,
        platform_id: event.platformId,
        user_id: userId,
        sender_name: parsed.sender ?? null,
        reason: dropReason,
        messaging_group_id: mg.id,
        agent_group_id: null,
      });
    }
    emitEngineEvent('inbound.dropped', {
      reason: dropReason,
      channelType: event.channelType,
      platformId: event.platformId,
      userId,
    });
  }
}

/**
 * Decide whether a given wired agent should engage on this message.
 *
 *   'pattern'        — regex test on text; '.' = always
 *   'mention'        — bot must be mentioned on the platform. Resolved by
 *                      the adapter (SDK-level) and forwarded as
 *                      `event.message.isMention`. Agent display name
 *                      (`agent_group.name`) is irrelevant — users address
 *                      the bot via its platform username (@botname on
 *                      Telegram, user-id mention on Slack/Discord), not
 *                      via the agent's NanoClaw-side display name. If a
 *                      user wants to disambiguate between multiple agents
 *                      wired to one chat, use engage_mode='pattern' with
 *                      the disambiguator as the regex.
 *   'mention-sticky' — same host trigger set as mention: platform mention,
 *                      this-agent outbound reply, or bot participation in the
 *                      reply chain. SDK subscription carries real thread
 *                      stickiness; session existence never does.
 */
async function isReplyToOurBot(
  agentGroupId: string,
  messagingGroupId: string,
  threadId: string | null,
  mode: MessagingGroupAgent['session_mode'],
  platformMessageId: string,
): Promise<boolean> {
  const lookupThread = mode === 'per-thread' ? threadId : null;
  const active =
    mode === 'agent-shared'
      ? await findSessionByAgentGroup(agentGroupId)
      : await findSessionForAgent(agentGroupId, messagingGroupId, lookupThread, mode);
  const closed = await findMostRecentClosedSessionForAgent(agentGroupId, messagingGroupId, lookupThread, mode);

  for (const session of [active, closed]) {
    if (!session) continue;
    try {
      const delivered = await withExistingMailboxSession(agentGroupId, session.id, (mailbox) =>
        mailbox.wasDeliveredByBot(platformMessageId),
      );
      if (delivered) return true;
    } catch {
      // Audit-preserved closed storage may later be GC'd; treat that as a miss.
    }
  }
  return false;
}

function evaluateEngage(agent: MessagingGroupAgent, text: string, isMention: boolean, isReplyToBot: boolean): boolean {
  switch (agent.engage_mode) {
    case 'pattern':
      return matchesTrigger(agent.engage_pattern, text);
    case 'mention':
    case 'mention-sticky':
      // SDK subscription supplies real stickiness on threaded platforms.
      // Never use session existence: flat reply surfaces would wake forever.
      return isMention || isReplyToBot;
    default:
      log.warn('Unknown engage_mode — treating as no-engage. Check wiring configuration.', {
        engage_mode: agent.engage_mode,
        wiring_id: agent.id,
      });
      return false;
  }
}

function evaluateReactionEngage(isReplyToBot: boolean): boolean {
  return isReplyToBot;
}

async function deliverToAgent(
  agent: MessagingGroupAgent,
  agentGroup: AgentGroup,
  mg: MessagingGroup,
  event: InboundEvent,
  userId: string | null,
  effectiveSessionMode: MessagingGroupAgent['session_mode'],
  effectiveThreadId: string | null,
  wake: boolean,
  isReplyToOwnOutbound: boolean,
): Promise<void> {
  // The inbound row's (channel_type, platform_id, thread_id) is the address
  // the agent's reply will be delivered to. Normally it mirrors the source
  // (stamped from the event, with the wiring's thread policy applied). When
  // the caller supplied `replyTo` (CLI admin transport acting on operator
  // intent), the reply is redirected there — replyTo is exempt from
  // thread-policy stripping.
  const deliveryAddr = event.replyTo ?? {
    channelType: event.channelType,
    platformId: event.platformId,
    threadId: effectiveThreadId,
  };

  // Command gate: classify slash commands before they reach the container.
  // Filtered commands are dropped silently. Denied admin commands get a
  // permission-denied reply sent straight to the chat: outbound.db belongs to
  // the container, and a host write there can collide with its writes. It runs
  // before resolveSession: a filtered or denied command creates no session,
  // which mention-sticky would read as an active thread.
  if (event.message.kind === 'chat' || event.message.kind === 'chat-sdk') {
    const gate = await gateCommand(event.message.content, userId, agent.agent_group_id);
    if (gate.action === 'filter') {
      log.debug('Filtered command dropped by gate', { agentGroupId: agent.agent_group_id });
      return;
    }
    if (gate.action === 'deny') {
      // Nobody addressed the agent: a silently accumulated message gets no reply.
      if (!wake) return;
      log.info('Admin command denied by gate', { command: gate.command, userId, agentGroupId: agent.agent_group_id });
      const adapter = getDeliveryAdapter();
      if (!adapter) {
        log.warn('Permission-denied reply not sent: no delivery adapter', { command: gate.command });
        return;
      }
      try {
        await adapter.deliver(
          deliveryAddr.channelType,
          deliveryAddr.platformId,
          deliveryAddr.threadId,
          'chat',
          JSON.stringify({ text: `Permission denied: ${gate.command} requires admin access.` }),
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          event.replyTo ? undefined : mg.instance,
        );
        // eslint-disable-next-line no-catch-all/no-catch-all -- a failed reply must not fail inbound routing
      } catch (err) {
        log.error('Failed to deliver permission-denied reply', { command: gate.command, err });
      }
      return;
    }
  }

  const { session, created } = await resolveSession(
    agent.agent_group_id,
    mg.id,
    effectiveThreadId,
    effectiveSessionMode,
  );

  let content = stampReplyToBot(event.message.content, isReplyToOwnOutbound);
  if (wake) content = stampEngagement(content, agent.engage_mode);

  const messageId = messageIdForAgent(event.message.id, agent.agent_group_id);
  // In arrival order: a message waiting for wake context is not overtaken. The
  // finally releases the turn on every way out, so no exit holds the next message.
  const turn = takeWriteTurn(session.id);
  try {
    if (wake) {
      // Cross-session context backfill: a just-born or long-idle session is
      // seeded with its conversation's recent top-level timeline from the
      // conversation's hot set BEFORE the triggering message is written, so
      // replying to something said in another thread lands with that context
      // in view. Bounded (K sources, read concurrently); a hot session is a
      // one-query no-op. Never throws.
      await backfillSession(agentGroup, session, mg, { created });
      // The runner runs a command only when nothing comes before it.
      if (slashCommandName(commandText(event.message.content)) === null) {
        await gatherWakeContext({ agentGroup, session, mg, wiring: agent, created, trigger: event.message });
      }
    }

    await turn.previous;
    // Both events fire from onWritten: the moment the row is durable and
    // before the write yields, so protected provenance captured from
    // principal.input is in place before a running runner's claim of this row
    // can reach the host (see SessionMessageWriteOptions.onWritten).
    await writeSessionMessage(
      session.agent_group_id,
      session.id,
      {
        id: messageId,
        kind: event.message.kind,
        timestamp: event.message.timestamp,
        platformId: deliveryAddr.platformId,
        channelType: deliveryAddr.channelType,
        threadId: deliveryAddr.threadId,
        content,
        trigger: wake,
      },
      {
        // The host router, never serialized content, selects the media budget actor.
        mediaPrincipal: wake && !event.message.isBotMessage ? (userId ?? undefined) : undefined,
        onWritten: ({ content: persistedContent }) => {
          emitEngineEvent('inbound.written', {
            sessionId: session.id,
            agentGroupId: session.agent_group_id,
            messageId,
            trigger: wake,
          });
          if (wake)
            emitEngineEvent('principal.input', {
              sessionId: session.id,
              agentGroupId: session.agent_group_id,
              messageId,
              kind: 'human',
              content: persistedContent,
              channelType: event.channelType,
              platformId: event.platformId,
              threadId: event.threadId ?? null,
              isBotMessage: event.message.isBotMessage,
              sourceUserId: userId,
            });
        },
      },
    );
  } finally {
    turn.release();
  }
  if (created) emitEngineEvent('session.created', { session, created });

  if (wake && created) {
    dispatchSessionCreated({
      session,
      mg,
      platformId: event.platformId,
      threadId: effectiveThreadId,
      sessionMode: effectiveSessionMode,
      message: {
        id: event.message.id,
        kind: event.message.kind,
        content: event.message.content,
        timestamp: event.message.timestamp,
      },
    });
  }

  log.info('Message routed', {
    sessionId: session.id,
    agentGroup: agent.agent_group_id,
    engage_mode: agent.engage_mode,
    kind: event.message.kind,
    userId,
    wake,
    created,
    agentGroupName: agentGroup.name,
  });

  if (wake) {
    startTypingRefresh(
      session.id,
      session.agent_group_id,
      event.channelType,
      event.platformId,
      effectiveThreadId,
      mg.instance,
    );
    const freshSession = await getSession(session.id);
    if (freshSession) {
      const woke = await requestWake(freshSession, 'inbound-message');
      // requestWake never throws — it returns false on transient spawn
      // failure (host-sweep retries). Stop the typing indicator we just
      // started so it doesn't leak; the inbound row stays pending.
      if (!woke) stopTypingRefresh(freshSession.id);
    }

    // Cross-session context: fan the triggering message into the
    // conversation's recently active sibling sessions as trigger=0
    // 'session-echo' rows. Only the engaged branch fans — the accumulate
    // branch (trigger=0) never does, so ambient backlog is never copied
    // twice. Fired AFTER the wake and left unawaited: echoes are ambient
    // context for OTHER sessions and must never sit between a user's message
    // and its container. Bounded audience + concurrent writes; never throws.
    void fanInboundMessage({
      session,
      mg,
      messageId,
      kind: event.message.kind,
      channelType: deliveryAddr.channelType,
      content: event.message.content,
      timestamp: event.message.timestamp,
    });
  }
}

function stampReplyToBot(content: string, isReplyToBot: boolean): string {
  if (!isReplyToBot) return content;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(content) as Record<string, unknown>;
  } catch {
    return content;
  }
  if (!parsed || typeof parsed !== 'object') return content;
  const replyTo = parsed.replyTo;
  if (!replyTo || typeof replyTo !== 'object') return content;
  return JSON.stringify({ ...parsed, replyTo: { ...(replyTo as Record<string, unknown>), toBot: true } });
}

function stampEngagement(content: string, engageMode: string | null | undefined): string {
  if (!engageMode) return content;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(content) as Record<string, unknown>;
  } catch {
    return content;
  }
  if (!parsed || typeof parsed !== 'object') return content;
  return JSON.stringify({ ...parsed, engageMode });
}

/**
 * When fanning out, the same inbound message lands in multiple per-agent
 * session DBs. messages_in.id is PRIMARY KEY, so reuse of the raw id would
 * collide across sessions (or, more subtly, within one session if re-routed
 * after a retry). Namespace by agent_group_id to keep ids unique per session.
 */
function messageIdForAgent(baseId: string | undefined, agentGroupId: string): string {
  const id = baseId && baseId.length > 0 ? baseId : generateId();
  return `${id}:${agentGroupId}`;
}

export const _internals = {
  evaluateEngage,
  evaluateReactionEngage,
  stampReplyToBot,
  stampEngagement,
};
