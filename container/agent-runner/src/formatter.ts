import { inboxPath, readInboxFile } from './inbox-file.js';
import path from 'path';

import { findByRouting } from './destinations.js';
import { isHostSyntheticContent, isInheritableReplyTarget } from './reply-target.js';
import { readLatestTaskFire } from './db/task-fires.js';
import type { MessageInRow } from './db/messages-in.js';
import { TIMEZONE, formatLocalTime, formatLocalStamp } from './timezone.js';
import { formatRecentReplies } from './recent-reply.js';
import './providers/index.js';
import './provider-contracts/index.js';
import { getProviderRuntimeContract } from './providers/provider-registry.js';
import { commandText, slashCommandName, withoutBotSuffix } from './slash-command.generated.js';

/**
 * channel_type marking cross-session context copies (accumulate fan-out from
 * the agent group's other sessions). Echo rows are ambient context only: they
 * never provide reply routing, never count as commands, and render as
 * <cross-session-context> blocks.
 */
export const SESSION_ECHO_CHANNEL = 'session-echo';

export function isSessionEcho(msg: MessageInRow): boolean {
  return msg.channel_type === SESSION_ECHO_CHANNEL;
}

/**
 * Content flag the runner sets on its own failure notices. The host passes
 * this boolean through on validated peer messages, so the receiving agent recognizes it and
 * a failure there sends no notice back (never answer an error with an error).
 */
export const FAILURE_NOTICE_FIELD = 'failureNotice';

/**
 * Notice text when the provider gave no error of its own. Optimus words it for
 * the person in the chat, not the operator; copies in setup/lib/agent-ping.ts
 * are pinned to this by src/channels/cli.test.ts.
 */
export const GENERIC_FAILURE_NOTICE = "Sorry, I hit a problem and couldn't finish that. Please send it again.";

export function isFailureNotice(msg: MessageInRow): boolean {
  try {
    return JSON.parse(msg.content)?.[FAILURE_NOTICE_FIELD] === true;
  } catch {
    return false;
  }
}

/**
 * Command categories for messages starting with '/'.
 * - admin: admin-only; the host router gates them on channel messages
 *   (src/command-gate.ts)
 * - filtered: silently drop (mark completed without processing)
 * - passthrough: pass raw to the agent (no XML wrapping)
 * - none: not a command — format normally
 */
export type CommandCategory = 'admin' | 'filtered' | 'passthrough' | 'none';

/** Commands the runner itself handles, whatever provider is active. */
const RUNNER_ADMIN_COMMANDS = ['/clear', '/upload-trace'];

interface CommandSets {
  admin: ReadonlySet<string>;
  filtered: ReadonlySet<string>;
}

const commandSetsByProvider = new Map<string, CommandSets>();

/**
 * The command lists for the ACTIVE provider: the runner's own commands plus
 * the native admin/filtered commands its contract declares. Another
 * registered contract's lists are never consulted — a session runs exactly
 * one provider. A provider without a contract contributes nothing.
 */
// What the formatter applied to every provider before runtime contracts
// existed. Only the contractless fallback reads these; a declared contract
// supplies its own lists.
const LEGACY_NATIVE_ADMIN_COMMANDS = ['/remote-control', '/compact', '/context', '/cost', '/files'];
const LEGACY_NATIVE_FILTERED_COMMANDS = ['/help', '/login', '/logout', '/doctor', '/config', '/start'];

function commandSets(providerName: string): CommandSets {
  const cached = commandSetsByProvider.get(providerName);
  if (cached) return cached;
  const contract = getProviderRuntimeContract(providerName);
  const sets: CommandSets = {
    // A provider with no contract keeps the lists the formatter hard-coded
    // before contracts existed, so a pre-contract payload sees no change.
    admin: new Set([...RUNNER_ADMIN_COMMANDS, ...(contract?.commands.nativeAdmin ?? LEGACY_NATIVE_ADMIN_COMMANDS)]),
    filtered: new Set(contract?.commands.nativeFiltered ?? LEGACY_NATIVE_FILTERED_COMMANDS),
  };
  commandSetsByProvider.set(providerName, sets);
  return sets;
}

export interface CommandInfo {
  category: CommandCategory;
  command: string; // the command name (e.g., '/clear')
  text: string; // full text; a command's `@botname` suffix is dropped
  senderId: string | null;
}

/**
 * Categorize a message as a command or not.
 * Only applies to chat/chat-sdk messages. `providerName` is the active
 * provider whose contract supplies the native command lists.
 *
 * The extracted `senderId` uses the namespaced user-id form
 * `<channel_type>:<raw>` (see src/cli/resources/users.ts). chat-sdk-bridge
 * serializes `author.userId` as a raw platform id with no prefix, so we
 * prefix it here. If the id already contains a `:` we assume it's
 * pre-namespaced (non-chat-sdk adapters that populate `senderId` directly)
 * and leave it alone.
 */
export function categorizeMessage(msg: MessageInRow, providerName: string): CommandInfo {
  const text = commandText(msg.content);
  const senderId = extractSenderId(msg, parseContent(msg.content));

  // Cross-session echo rows are ambient copies of another conversation —
  // a copied "/clear" etc. must never execute here. Nor may a failure
  // notice whose error text happens to start with a slash.
  // The host gate names commands with the same parse (slash-command.generated.ts).
  const command = isSessionEcho(msg) || isFailureNotice(msg) ? null : slashCommandName(text);
  if (command === null) {
    return { category: 'none', command: '', text, senderId };
  }

  const dispatchText = withoutBotSuffix(text);
  const commands = commandSets(providerName);
  if (commands.admin.has(command)) {
    return { category: 'admin', command, text: dispatchText, senderId };
  }

  if (commands.filtered.has(command)) {
    return { category: 'filtered', command, text: dispatchText, senderId };
  }

  return { category: 'passthrough', command, text: dispatchText, senderId };
}

/**
 * Narrow check for /clear — the only command the runner handles directly.
 * All other command gating (filtered, admin) is done by the host router
 * before messages reach the container.
 */
export function isClearCommand(msg: MessageInRow): boolean {
  if (isSessionEcho(msg) || isFailureNotice(msg)) return false;
  // Exact name, never a prefix: the host gate only admin-checks '/clear'.
  return slashCommandName(commandText(msg.content)) === '/clear';
}

/**
 * True for any chat that needs the outer loop's command path: /clear plus
 * admin/passthrough slash commands the SDK can only dispatch when they are
 * a query's first input. Used by the follow-up poller to bail out and let
 * the outer loop reopen the query.
 */
export function isRunnerCommand(msg: MessageInRow, providerName: string): boolean {
  if (msg.kind !== 'chat' && msg.kind !== 'chat-sdk') return false;
  const cat = categorizeMessage(msg, providerName).category;
  return cat === 'admin' || cat === 'passthrough';
}

/**
 * Extract a namespaced sender id from a message row. Handles both pre-
 * namespaced senders (e.g. `discord:@me:123`) and bare platform ids that
 * need the channel_type prefix added. Returns null when the message has
 * no author info — most often system rows.
 */
export function extractMessageSender(msg: MessageInRow): string | null {
  let content: unknown;
  try {
    content = JSON.parse(msg.content);
  } catch {
    return null;
  }
  return extractSenderId(msg, content);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractSenderId(msg: MessageInRow, content: any): string | null {
  // `chat-sdk` adapters use senderId / author.userId. The native WhatsApp
  // adapter writes the participant JID as `sender` instead. Omitting that
  // shape made every WhatsApp group participant look anonymous, so the
  // poll-loop treated a different person's interjection as a same-sender
  // follow-up and could suppress the active result as superseded (Tico:
  // Teddy's broad golf answer was dropped when Nicole asked "Centennial?",
  // 2026-08-27).
  const raw: string | null = content?.senderId || content?.author?.userId || content?.sender || null;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  // Already namespaced (e.g. "telegram:123") — use as-is.
  if (raw.includes(':')) return raw;
  // Raw platform id from chat-sdk serialization — prefix with channel type.
  if (!msg.channel_type) return raw;
  return `${msg.channel_type}:${raw}`;
}

/**
 * Routing context extracted from messages_in rows.
 * Copied to messages_out by default so responses go back to the sender.
 */
export interface RoutingContext {
  /** Normalized principal only when all waking rows agree on one human and route. */
  senderId?: string;
  platformId: string | null;
  channelType: string | null;
  threadId: string | null;
  inReplyTo: string | null;
  /** Batch is a task fire. Explicit sends must not inherit the series id as
   *  in_reply_to, or host task-fire suppression can drop them as echoes. */
  taskFire: boolean;
  /** Every non-echo row that woke this turn is a failure notice. */
  failureNoticeWake?: boolean;
  /**
   * Every non-echo row that woke this turn is a host-synthesized system wake
   * (escalation resume/result, Chats reply, operator nudge: `senderId`
   * `'system'`). No person wrote anything this turn, so a deliberate
   * internal-only result is a no-op, not a failed reply. Set only when true.
   */
  systemWake?: boolean;
}

/**
 * Pick the message whose id should land in `in_reply_to` on outbound
 * rows. The intent of an inbound batch's reply target is "the message
 * the agent is responding to" — which is the *triggering* message
 * (engage_mode match: @mention, reply-to-bot, pattern, etc.), not
 * necessarily the newest message in the batch.
 *
 * Failure case this guards against: two near-simultaneous inbound
 * messages where the newest is a non-trigger drive-by ("optimus is
 * smarter again", "Sorta", emoji, ack) and the older one is the
 * actual @mention the agent is answering. We walk to find the newest
 * `trigger=1` row.
 *
 * Caller-order independence: `getPendingMessages` returns rows in
 * `seq ASC` (oldest first) for chronological prompt formatting, while
 * the picker wants newest-first to pick the most-recent triggering row.
 * We sort by `seq` internally so the picker is correct regardless of
 * input order (oldest-first, newest-first, or unsorted).
 *
 * If no `trigger=1` non-task row exists, returns `null` — NOT a
 * fallback to the newest `trigger=0` row. A `trigger=0` chat row is
 * accumulate-only context the agent did not wake for and is not
 * answering; pinning a reply pill to it is wrong. This is exactly the
 * recurring AI-Friends RSS regression: a recurring task fires while a
 * human's earlier `trigger=0` message sits accumulated in the same
 * batch — the task row is correctly excluded, but the old
 * `trigger ?? chatLike[0]` fallback then picked the human's
 * non-trigger message, so the RSS/status post rendered as a reply pill
 * to it (observed live 2026-05-21 in #ai: an OpenAI-status post pilled
 * onto Teddy's "it wasn't an image it was this message"). `null` is the
 * authoritative "no reply pill" signal `resolveDispatchReplyTarget`
 * depends on — its contract ("`null` for a task-only / accumulate-only
 * turn") was being violated here. Matches the `kind != 'task' AND
 * trigger = 1` filter `resolveDestinationThread` already uses.
 *
 * Returns the triggering message, or null when the batch is empty or
 * contains no `trigger=1` non-task row.
 */
export function pickInReplyToMessage(messages: MessageInRow[]): MessageInRow | null {
  if (messages.length === 0) return null;
  // Task rows are synthesized by the scheduler — their id is a fresh UUID,
  // not a platform message id, so using it as a reply target is meaningless
  // for chat adapters and harmful for Discord, which falls back to replying
  // to the channel's most-recent real message (observed on recurring RSS
  // posts in ai-friends, 2026-05-11). Exclude them at the picker level.
  const chatLike = messages.filter((m) => m.kind !== 'task' && !isSessionEcho(m));
  if (chatLike.length === 0) return null;
  // Walk newest-first independent of caller input order. Order keys,
  // most-specific first:
  //   1. `seq`     — host writer assigns this; monotonic per session.
  //   2. `timestamp` — ISO `datetime('now')` from the writer; coarser
  //      (second-resolution) but always present, so it tiebreaks two
  //      rows the same writer flushed in one tick.
  //   3. insertion index — final fallback when both seq AND timestamp
  //      tie (test fixtures using `datetime('now')` for back-to-back
  //      inserts hit this; a stable sort would otherwise preserve
  //      input order, and `find(trigger===1)` would pick the OLDEST
  //      trigger row instead of the newest).
  //
  // Only a triggering row is a valid reply target — no trigger=1 row →
  // null (never a trigger=0 accumulate-only drive-by). See docstring.
  const indexed = chatLike.map((m, idx) => ({ m, idx }));
  indexed.sort((a, b) => {
    const seqDelta = (b.m.seq ?? 0) - (a.m.seq ?? 0);
    if (seqDelta !== 0) return seqDelta;
    const tsDelta = (b.m.timestamp ?? '').localeCompare(a.m.timestamp ?? '');
    if (tsDelta !== 0) return tsDelta;
    return b.idx - a.idx;
  });
  return indexed.find((x) => x.m.trigger === 1)?.m ?? null;
}

/**
 * Extract routing context from a batch of messages.
 *
 * `platformId`, `channelType`, and `threadId` come from the newest
 * triggering row when there is one. Mixed agent-shared batches can carry
 * accumulated context from other wired channels before the actual trigger
 * row; using the first row would route degraded fallbacks and implicit
 * replies to the wrong channel. Cross-session echoes are ambient context:
 * they never select a route or reply target, even if a malformed echo row
 * carries routing fields or `trigger=1`. A failure notice routes only when
 * no real message woke the turn, so a failure answers the requester, not the
 * agent that failed.
 */
export function extractRouting(messages: MessageInRow[]): RoutingContext {
  const nonEcho = messages.filter((m) => !isSessionEcho(m));
  const waking = nonEcho.filter((m) => m.trigger !== 0);
  const real = messages.filter((m) => !isFailureNotice(m));
  const firstNonEcho = real.find((m) => !isSessionEcho(m)) ?? nonEcho[0];
  const replyTarget = pickInReplyToMessage(real) ?? pickInReplyToMessage(messages);
  const routeSource = replyTarget ?? firstNonEcho;
  const senderId = waking.every((m) => m.trigger === 1) ? commonChatSender(waking) : null;
  return {
    ...(senderId ? { senderId } : {}),
    platformId: routeSource?.platform_id ?? null,
    channelType: routeSource?.channel_type ?? null,
    threadId: routeSource?.thread_id ?? null,
    // The newest waking row still decides the route; a host-synthesized one
    // (operator nudge, escalation resume) is not a platform message, so the
    // post goes out unthreaded instead of naming a non-existent message.
    inReplyTo: replyTarget && isInheritableReplyTarget(replyTarget) ? replyTarget.id : null,
    // Echo rows riding along with a task remain ambient context and do not
    // change the local task-fire semantics. Echo-only batches are not tasks.
    taskFire: messages.some((m) => m.kind === 'task') && messages.every((m) => m.kind === 'task' || isSessionEcho(m)),
    // Accumulated trigger=0 context rides along but did not wake the turn.
    failureNoticeWake: waking.length > 0 && waking.every(isFailureNotice),
    ...(isSystemWake(waking) ? { systemWake: true } : {}),
  };
}

export const OPERATOR_NOTE_ID_PREFIX = 'chief-nudge:';
export function isOperatorNoteRow(m: MessageInRow): boolean {
  return m.kind === 'chat' && m.id.startsWith(OPERATOR_NOTE_ID_PREFIX);
}

/** Validate identity and route together. Display names are not provenance. */
function commonChatSender(rows: MessageInRow[]): string | null {
  const first = rows[0];
  if (!first?.platform_id || !first.channel_type || first.channel_type === 'agent') return null;
  let sender: string | null = null;
  for (const row of rows) {
    if (
      isOperatorNoteRow(row) ||
      isSessionEcho(row) ||
      (row.kind !== 'chat' && row.kind !== 'chat-sdk') ||
      row.source_session_id ||
      row.platform_id !== first.platform_id ||
      row.channel_type !== first.channel_type ||
      row.thread_id === undefined ||
      row.thread_id !== first.thread_id ||
      isFailureNotice(row) ||
      isHostSyntheticContent(row.content)
    )
      return null;
    // `sender` can be a display name. Only the native WhatsApp adapter uses it as a participant JID.
    const content = parseContent(row.content);
    const ids = [content?.senderId, content?.author?.userId].filter((id) => id != null);
    if (!ids.length && row.kind === 'chat' && row.channel_type === 'whatsapp') ids.push(content?.sender);
    if (!ids.length) return null;
    for (const raw of ids) {
      if (typeof raw !== 'string' || !raw.trim()) return null;
      const id = extractSenderId(row, { senderId: raw });
      if (!id || (sender !== null && sender !== id)) return null;
      sender = id;
    }
  }
  return sender;
}

/** Scope context without changing which triggers are claimed or assigning an identity.
 * A mixed or unattributed human wake cannot establish any matching context.
 * A synthetic follow-up in a personal stream cannot widen that stream either. */
export function scopePromptRows(rows: MessageInRow[], personalStream = false): MessageInRow[] {
  const waking = rows.filter((m) => m.trigger === 1 && !isSessionEcho(m));
  const humanWake = waking.some(
    (m) =>
      (m.kind === 'chat' || m.kind === 'chat-sdk') &&
      m.channel_type !== 'agent' &&
      !isOperatorNoteRow(m) &&
      !isFailureNotice(m) &&
      !isHostSyntheticContent(m.content),
  );
  if (!humanWake && !personalStream) return rows;
  const sender = commonChatSender(waking);
  return rows.filter(
    (m) =>
      (m.trigger === 1 && !isSessionEcho(m)) ||
      isOwnPostIn(m, waking) ||
      (m.trigger === 0 && sender !== null && commonChatSender([waking[0], m]) === sender),
  );
}

/**
 * The agent's own message, already posted in a waking chat: a report, reminder,
 * alert or operator post the host recorded for it. Everyone there has seen it,
 * so it carries no other sender's context into the turn.
 */
function isOwnPostIn(m: MessageInRow, waking: MessageInRow[]): boolean {
  return (
    m.trigger === 0 &&
    isSessionEcho(m) &&
    parseContent(m.content)?.self === true &&
    waking.some((w) => w.platform_id === m.platform_id)
  );
}

/** True when every waking row is a host-synthesized chat wake (no human input). */
function isSystemWake(waking: MessageInRow[]): boolean {
  return (
    waking.length > 0 &&
    waking.every((m) => (m.kind === 'chat' || m.kind === 'chat-sdk') && isHostSyntheticContent(m.content))
  );
}

/**
 * Did a human aim this turn directly at THIS agent?
 *
 * `true` ⟺ at least one wake-eligible chat row in the batch is either an
 * explicit @mention of this agent or a reply to one of this agent's own
 * messages. This is the container-side analogue of the host's
 * `classifyWakeCause` (modules/typing/index.ts) `addressed` signal, but
 * strictly better: the host has to regex-scrape the message text because
 * it claims the routing-time `isMention` boolean isn't persisted — it
 * *is*, at the top level of the chat-row content the channel adapter
 * writes, so we read it directly here.
 *
 * Why this exists: a silent turn is acceptable for ambient group chatter
 * or a maintenance task, but NEVER when a human @mentioned the agent or
 * replied to it — that reads as the bot being broken (the exact 2026-05-17
 * AI Friends incident: the agent went silent on a reply-to-bot follow-up
 * after `search_conversations` failed). `dispatchResultText` consumes this
 * to force an explicit "I couldn't do that" reply instead of
 * `silent_turn_complete` on an addressed-but-empty turn.
 *
 * Signal priority (each independently sufficient):
 *   1. `content.isMention === true` AND the mention targets THIS bot.
 *      The SDK/adapter `isMention` boolean is NOT "mentions me" — for
 *      chat-sdk Discord it is "a mention exists", true for `<@anyone>`.
 *      A message @mentioning a *different* bot in the same channel
 *      therefore looked like this bot was addressed; the bot correctly
 *      stayed silent and the `sent===0 && addressed` safety-net fired a
 *      spurious "[degraded — addressed turn produced no output]" with no
 *      prompt behind it (AI Friends, 2026-05-19). When the row carries
 *      `content.botUserId` (Discord, stamped by the chat-sdk bridge),
 *      `isMention` only counts if the text contains an explicit
 *      `<@thisBotId>` / `<@!thisBotId>` token. When `botUserId` is
 *      absent (non-Discord, or unconfigured) we keep the old permissive
 *      behavior — `isMention === true` alone is sufficient — because
 *      those platforms' `isMention` is already self-specific and we have
 *      no token to attribute.
 *   2. A reply whose parent is one of THIS agent's messages —
 *      `content.replyTo` present AND (`replyTo.toBot === true` OR
 *      `replyTo.sender` equals this agent's `assistantName`). The sender
 *      match is the robust path; `toBot` is a bonus, never required. A
 *      reply to *another human* that merely happens to wake the agent is
 *      deliberately NOT "addressed" — that's the host classifier's bug we
 *      don't reproduce.
 *
 * `assistantName` is `RunnerConfig.assistantName` (e.g. "Optimus"); pass
 * "" to skip the sender-name path (tests / unconfigured). Pure: no I/O,
 * unit-testable like the sibling batch helpers.
 */
export function isAddressedTurn(messages: MessageInRow[], assistantName: string): boolean {
  const self = assistantName.trim().toLowerCase();
  for (const m of messages) {
    if (isSessionEcho(m)) continue;
    if (m.kind !== 'chat' && m.kind !== 'chat-sdk') continue;
    if (m.trigger !== 1) continue;
    let parsed: {
      isMention?: unknown;
      botUserId?: unknown;
      text?: unknown;
      replyTo?: { toBot?: unknown; sender?: unknown };
      engageMode?: unknown;
    };
    try {
      parsed = JSON.parse(m.content) as typeof parsed;
    } catch {
      continue;
    }
    // Host-stamped engagement signal (router.stampEngagement, wake=true only).
    // `engage_mode='pattern'` is sufficient on its own: `evaluateEngage` only
    // returns true when the per-wiring regex matched, so a pattern wake IS
    // the operator's configured "this message is for THIS agent" signal.
    // Without this, dedicated-bot wirings (every DM, every `pattern='.'`
    // group like Nook/Tico) look ambient inside the container because no
    // @mention/replyTo is present, the agent goes silent, and the user sees
    // the bot as broken (2026-05-27 Nook incident). `mention` and
    // `mention-sticky` deliberately fall through — those modes can wake for
    // a mention of a *different* bot in a multi-bot channel (AI Friends), so
    // we still need the isMention/botUserId discriminator below to attribute
    // the address to THIS bot.
    if (parsed.engageMode === 'pattern') return true;
    if (parsed.isMention === true) {
      const botUserId = typeof parsed.botUserId === 'string' ? parsed.botUserId : '';
      if (botUserId.length === 0) {
        // No bot id to attribute the mention to (non-Discord platform, or
        // unconfigured). Keep the historical permissive behavior — these
        // platforms' isMention is already self-specific.
        return true;
      }
      // Discord: trust isMention only if the text explicitly mentions
      // THIS bot. `<@id>` and `<@!id>` are both valid Discord user-mention
      // forms. A mention of a different participant (the AI-Friends
      // multi-bot case) has isMention=true but no `<@thisBotId>` token,
      // so it correctly does NOT count as addressed.
      const text = typeof parsed.text === 'string' ? parsed.text : '';
      if (text.includes(`<@${botUserId}>`) || text.includes(`<@!${botUserId}>`)) return true;
    }
    const replyTo = parsed.replyTo;
    if (replyTo) {
      if (replyTo.toBot === true) return true;
      const sender = typeof replyTo.sender === 'string' ? replyTo.sender.trim().toLowerCase() : '';
      if (self.length > 0 && sender.length > 0 && sender === self) return true;
    }
  }
  return false;
}

/**
 * Format a batch of messages_in rows into a prompt string.
 *
 * Prepends a `<context timezone="<IANA>" />` header so the agent always knows
 * what timezone it's in — every timestamp it sees in message bodies is the
 * user's local time, and every time it produces (schedules, suggests) should
 * be interpreted as local time in that same zone. This header is v1 behavior
 * (src/v1/router.ts:20-22); dropping it led to misinterpretations where the
 * agent scheduled tasks for the wrong hour.
 *
 * Strips routing fields — the agent never sees platform_id, channel_type, thread_id.
 */
export function formatMessages(messages: MessageInRow[]): string {
  const header = `<context timezone="${escapeXml(TIMEZONE)}" />\n`;
  if (messages.length === 0) return header;

  // Group by kind
  const chatMessages = messages.filter((m) => m.kind === 'chat' || m.kind === 'chat-sdk');
  const reactionMessages = messages.filter((m) => m.kind === 'reaction');
  const taskMessages = messages.filter((m) => m.kind === 'task');
  const webhookMessages = messages.filter((m) => m.kind === 'webhook');
  const systemMessages = messages.filter((m) => m.kind === 'system');

  const parts: string[] = [];

  if (chatMessages.length > 0) {
    // A reply sent seconds before these messages likely crossed with them;
    // show its exact send time so the agent acknowledges, not repeats it.
    const recent = formatRecentReplies(chatMessages);
    if (recent) parts.push(recent);
    parts.push(formatChatMessages(chatMessages));
  }
  if (reactionMessages.length > 0) {
    parts.push(...reactionMessages.map(formatReactionMessage));
  }
  if (taskMessages.length > 0) {
    parts.push(...taskMessages.map(formatTaskMessage));
  }
  if (webhookMessages.length > 0) {
    parts.push(...webhookMessages.map(formatWebhookMessage));
  }
  if (systemMessages.length > 0) {
    parts.push(...systemMessages.map(formatSystemMessage));
  }

  return header + parts.join('\n\n');
}

export function formatChatMessages(messages: MessageInRow[]): string {
  // Each `<message id="..." from="...">...</message>` block is self-contained;
  // concatenating them reads to the agent as a sequence of distinct messages.
  // Earlier revisions wrapped multi-message batches in an outer `<messages>`
  // envelope, but the Claude Agent SDK responded to that shape with a
  // synthetic stub (`model: "<synthetic>"`, `content: "No response
  // requested."`) instead of calling the API — see #2555 for the full trace.
  // The fix is simply to drop the wrapper; the single-message path (which
  // already worked) is now just the N=1 case of the same code.
  return messages.map(formatSingleChat).join('\n');
}

function formatSingleChat(msg: MessageInRow): string {
  if (isSessionEcho(msg)) return formatEchoMessage(msg);
  const content = parseContent(msg.content);
  const sender =
    content.senderName || content.author?.fullName || content.author?.userName || content.sender || 'Unknown';
  const time = formatLocalTime(msg.timestamp, TIMEZONE);
  const text = content.text || '';
  const idAttr = msg.seq != null ? ` id="${msg.seq}"` : '';
  const replyId = replyMessageId(content.replyTo);
  const replyAttr = replyId ? ` reply_to="${escapeXml(replyId)}"` : '';
  const replyPrefix = formatReplyContext(content.replyTo);
  const linksSuffix = formatLinks(content.links, text);
  const attachmentsSuffix = formatAttachments(content.attachments, msg.id);
  const appContextSuffix = formatAppContext(content.app_context);

  const fromAttr = originAttr(msg);

  return `<message${idAttr}${fromAttr} sender="${escapeXml(sender)}" time="${escapeXml(time)}"${replyAttr}>${replyPrefix}${escapeXml(text)}${linksSuffix}${attachmentsSuffix}${appContextSuffix}</message>`;
}

/**
 * Render a cross-session context copy. No id/reply_to attributes — echo rows
 * are ambient context, not addressable messages. `from` is the human label of
 * the source conversation (e.g. "#Pixel room", "DM with Gavriel") written by
 * the host at fan-out time; content.text is already truncated host-side.
 */
function formatEchoMessage(msg: MessageInRow): string {
  const content = parseContent(msg.content);
  const block = formatContextBlock(content.block, msg.timestamp);
  if (block) return block;
  const label = content.echo?.label || 'another conversation';
  // `self` marks the agent's own post; the host sets it in backfill and the outbound fan.
  const sender = content.self ? 'you' : content.sender || 'Unknown';
  const time = formatLocalStamp(new Date(msg.timestamp), TIMEZONE);
  // Timeline rows are the conversation's own preceding history — FIRST-CLASS
  // context this thread continues from, unlike cross-session-context ambient
  // echoes from other live surfaces which must never be acted on in-place.
  // dm-timeline = a DM's timeline; channel-timeline = a group conversation's
  // (per-thread groups).
  if (content.echo?.surface === 'dm-timeline' || content.echo?.surface === 'channel-timeline') {
    const tag = content.echo.surface === 'channel-timeline' ? 'channel-history' : 'dm-history';
    return `<${tag} sender="${escapeXml(sender)}" time="${escapeXml(time)}">${escapeXml(content.text || '')}</${tag}>`;
  }
  return `<cross-session-context from="${escapeXml(label)}" sender="${escapeXml(sender)}" time="${escapeXml(time)}">${escapeXml(content.text || '')}</cross-session-context>`;
}

/** Element names a context block may use: nothing that could close or open other markup. */
const CONTEXT_BLOCK_TAG = /^[a-z][a-z-]{0,39}$/;

interface ContextBlockContent {
  tag?: unknown;
  about?: unknown;
  lines?: Array<{ sender?: string; time?: string; text?: string; self?: boolean }>;
}

/**
 * Render a host-written context block (one row, many lines) as
 * `<tag about="...">` with one line element per line. The block says what it
 * holds in `about`, so no block needs its own branch here. Null when the row
 * carries no valid block.
 */
function formatContextBlock(block: ContextBlockContent | undefined, fallbackTime: string): string | null {
  if (!block || typeof block.tag !== 'string' || !CONTEXT_BLOCK_TAG.test(block.tag) || !Array.isArray(block.lines)) {
    return null;
  }
  const lines = block.lines.map((line) => {
    const sender = line.self ? 'you' : String(line.sender || 'Unknown');
    const time = formatLocalStamp(new Date(line.time ?? fallbackTime), TIMEZONE);
    return `<line sender="${escapeXml(sender)}" time="${escapeXml(time)}">${escapeXml(String(line.text ?? ''))}</line>`;
  });
  const about = typeof block.about === 'string' ? block.about : '';
  return `<${block.tag} about="${escapeXml(about)}">\n${lines.join('\n')}\n</${block.tag}>`;
}

/**
 * Build a ` from="destination_name"` attribute string from a message's routing
 * fields. Shared by all formatters so the agent always knows where a message
 * originated — critical for explicit addressing.
 */
function originAttr(msg: MessageInRow): string {
  const fromDest = findByRouting(msg.channel_type, msg.platform_id);
  if (fromDest) return ` from="${escapeXml(fromDest.name)}"`;
  if (msg.channel_type || msg.platform_id) {
    return ` from="unknown:${escapeXml(msg.channel_type || '')}:${escapeXml(msg.platform_id || '')}"`;
  }
  return '';
}

function formatTaskMessage(msg: MessageInRow): string {
  const content = parseContent(msg.content);
  const from = originAttr(msg);
  const time = formatLocalTime(msg.process_after ?? msg.timestamp, TIMEZONE);
  const currentTime = new Date().toLocaleString('en-US', {
    timeZone: TIMEZONE,
    dateStyle: 'full',
    timeStyle: 'short',
  });
  const parts: string[] = [];
  const previousFailure = describePreviousTaskFailure(msg.series_id);
  if (previousFailure) parts.push(previousFailure, '');
  if (content.scriptOutput) {
    parts.push('Script output:', jsonForBlock(content.scriptOutput, 2), '');
  }
  // Only '<' can close the block. Prompts often hold shell commands and URLs,
  // so '&', '>' and '"' must reach the agent unchanged.
  parts.push('Instructions:', stripLegacyTaskContract(content.prompt || '').replace(/</g, '&lt;'));
  return `<task${from} time="${escapeXml(time)}" current_time="${escapeXml(currentTime)}">${parts.join('\n')}</task>`;
}

/**
 * A run that follows a failed fire must know it. Without this, a recovery
 * re-fire (operator sets process_after=now after an auth outage) renders with
 * `time` = the recovery time, and the agent — which cannot see task_fires —
 * reported "scheduled tasks fire hours late" as a scheduler gap (Tico Dream,
 * 2026-09-24: both 04:00 and 09:00 fires had 401'd on time).
 */
function describePreviousTaskFailure(seriesId: string | null): string | null {
  if (!seriesId) return null;
  let fire;
  try {
    fire = readLatestTaskFire(seriesId);
  } catch {
    return null;
  }
  if (!fire || fire.status !== 'error') return null;
  const when = formatLocalStamp(new Date(fire.firedAt), TIMEZONE);
  const error = (fire.errorMessage || 'unknown error').replace(/\s+/g, ' ').trim().slice(0, 200);
  return (
    `Previous run: this task's last run (${escapeXml(when)}) failed before finishing — ${escapeXml(error)}. ` +
    'This run is the next attempt; if it starts later than the schedule, that is a recovery re-run, ' +
    'not scheduler lag. Cover anything the failed run should have handled.'
  );
}

const LEGACY_TASK_CONTRACT_MARKERS = [
  '\n\n[A task serves the user two separate ways —',
  '\n\n[Task delivery contract:',
];

/**
 * PR #2981 persisted its generated delivery contract inside each task prompt.
 * New sessions receive the contract from their runtime system prompt instead.
 * Strip only a known generated suffix, at read time, so existing task rows stay
 * compatible without a session-DB migration or contradictory model guidance.
 */
export function stripLegacyTaskContract(prompt: string): string {
  if (!prompt.trimEnd().endsWith(']')) return prompt;

  let contractStart = -1;
  for (const marker of LEGACY_TASK_CONTRACT_MARKERS) {
    contractStart = Math.max(contractStart, prompt.lastIndexOf(marker));
  }
  return contractStart >= 0 ? prompt.slice(0, contractStart).trimEnd() : prompt;
}

function formatWebhookMessage(msg: MessageInRow): string {
  const content = parseContent(msg.content);
  const source = content.source || 'unknown';
  const event = content.event || 'unknown';
  const from = originAttr(msg);
  return `<webhook${from} source="${escapeXml(source)}" event="${escapeXml(event)}">${jsonForBlock(content.payload || content, 2)}</webhook>`;
}

function formatSystemMessage(msg: MessageInRow): string {
  const content = parseContent(msg.content);
  const from = originAttr(msg);
  return `<system_response${from} action="${escapeXml(content.action || 'unknown')}" status="${escapeXml(content.status || 'unknown')}">${jsonForBlock(content.result || null)}</system_response>`;
}

/**
 * Render an inbound emoji reaction (`kind: 'reaction'`).
 *
 * `added="true"` — the user added the reaction; `added="false"` — they
 * removed one they'd previously added. `by` is the reacting user. `on_mine`
 * is true when the reaction targeted one of this agent's own messages — the
 * router stamps `replyTo.toBot=true` (same `wasDeliveredByBot` machinery as
 * reply-to-bot) for exactly that case, so it's the cross-platform-uniform
 * "they reacted to something I said" signal. The element is self-closing:
 * a reaction carries no body, only the act itself.
 */
function formatReactionMessage(msg: MessageInRow): string {
  const content = parseContent(msg.content);
  const from = originAttr(msg);
  const time = formatLocalTime(msg.timestamp, TIMEZONE);
  const sender =
    content.senderName || content.author?.fullName || content.author?.userName || content.sender || 'Unknown';
  const emoji = content.emoji ?? content.rawEmoji ?? '?';
  const added = content.added === true || content.added === 'true';
  const onMine = content.replyTo?.toBot === true;
  const onMineAttr = onMine ? ' on_mine="true"' : '';
  return `<reaction${from} by="${escapeXml(sender)}" added="${added}" emoji="${escapeXml(String(emoji))}"${onMineAttr} time="${escapeXml(time)}" />`;
}

/**
 * Render the quoted original inside the <message> body.
 *
 * Matches v1 format (src/v1/router.ts:10-18): `<quoted_message from="X">Y</quoted_message>`.
 * Requires BOTH sender and text — if only id is present the reply_to attribute
 * on the parent <message> carries the link without an inline preview.
 *
 * `mine="true"` is added when the host detected the pill-reply pointing at a
 * prior bot outbound for this agent (router.stampReplyToBot). Platform-uniform
 * signal: Discord / Telegram / WhatsApp all reach this branch the same way.
 *
 * Deeper reply ancestors (H-D2): when a chain-walking extractor populated
 * `replyTo.ancestors` (grandparent and up, nearest-first), render them as
 * additional `<quoted_message depth="N">` blocks ABOVE the direct parent,
 * oldest-first, so a multi-level reply thread reads top-down (oldest
 * ancestor → … → direct parent → this message). The ancestors are embedded
 * in the inbound row, so the chain survives session rotation by construction
 * — no prompt-window resolution needed. `depth="1"` is the direct parent,
 * `depth="2"` its parent, etc.
 *
 * No truncation here (v1 didn't truncate).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function replyMessageId(replyTo: any): string | null {
  const value = replyTo?.id ?? replyTo?.messageId;
  if (typeof value === 'string' && value.length > 0) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function formatReplyContext(replyTo: any): string {
  if (!replyTo) return '';
  const sender = replyTo.sender;
  // A selected fragment (Telegram TextQuote) is what the user pointed at;
  // keep it next to the full parent so a short reply resolves to it.
  const quote = typeof replyTo.quote === 'string' && replyTo.quote.trim() ? replyTo.quote : '';
  const text = replyTo.text || quote;
  if (!sender || !text) return '';
  const mineAttr = replyTo.toBot === true ? ' mine="true"' : '';
  const quoteAttr = quote ? ` quote="${escapeXml(quote)}"` : '';
  const parentMessageId = replyMessageId(replyTo);
  const parentMessageIdAttr = parentMessageId ? ` message_id="${escapeXml(parentMessageId)}"` : '';

  // Ancestors above the direct parent, nearest-first in the source array.
  // Render oldest-first so the rendered order is chronological top-down.
  const ancestors = Array.isArray(replyTo.ancestors) ? replyTo.ancestors : [];
  const ancestorBlocks: string[] = [];
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const a = ancestors[i];
    const aSender = a?.sender;
    const aText = a?.text;
    if (typeof aSender !== 'string' || typeof aText !== 'string') continue;
    if (!aSender || !aText.trim()) continue;
    const ancestorMessageId = replyMessageId(a);
    const ancestorMessageIdAttr = ancestorMessageId ? ` message_id="${escapeXml(ancestorMessageId)}"` : '';
    // depth: nearest ancestor (ancestors[0], grandparent) is depth 2; the
    // direct parent below is depth 1.
    const depth = i + 2;
    ancestorBlocks.push(
      `  <quoted_message from="${escapeXml(aSender)}"${ancestorMessageIdAttr} depth="${depth}">${escapeXml(aText)}</quoted_message>`,
    );
  }

  const parentBlock = `  <quoted_message from="${escapeXml(sender)}"${parentMessageIdAttr}${mineAttr}${quoteAttr}${ancestorBlocks.length > 0 ? ' depth="1"' : ''}>${escapeXml(text)}</quoted_message>`;

  return `\n${[...ancestorBlocks, parentBlock].join('\n')}\n`;
}

/**
 * Render agent-mode app context — the entities the user was viewing when
 * they sent this message (content.app_context = { entities: [{ type, id },
 * …] }, attached by the chat-sdk bridge). One compact line inside the
 * message block; malformed/empty context renders nothing.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function formatAppContext(appContext: any): string {
  if (!appContext || !Array.isArray(appContext.entities)) return '';
  const items = appContext.entities
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .filter((e: any) => typeof e?.type === 'string' && e.type && typeof e?.id === 'string' && e.id)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .map((e: any) => `${e.type} ${e.id}`);
  if (items.length === 0) return '';
  return `\n(viewing: ${escapeXml(items.join(', '))})`;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function formatLinks(links: any[] | undefined, text: string): string {
  if (!Array.isArray(links) || links.length === 0) return '';
  const urls = [
    ...new Set(
      links.flatMap((link) =>
        typeof link?.url === 'string' && link.url && !text.includes(link.url) ? [link.url] : [],
      ),
    ),
  ];
  return urls.length === 0 ? '' : `\n${urls.map((url) => `[link: ${escapeXml(url)}]`).join('\n')}`;
}

/**
 * Inline-text limit for shared `.txt`/`.md`/`.json`/etc. attachments. Mirrors
 * v1's `TEXT_INLINE_MAX_BYTES` in apps/nanoclaw/src/channels/discord-attachments.ts.
 * Files at or below this size are decoded and embedded directly in an
 * `<attached_file>` block inside the user message; bigger files keep the
 * existing path/url marker so the agent can `bash Read` selectively.
 */
const TEXT_INLINE_MAX_BYTES = 64 * 1024;

const TEXT_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.json',
  '.jsonl',
  '.csv',
  '.tsv',
  '.log',
  '.xml',
  '.yaml',
  '.yml',
  '.toml',
  '.ini',
  '.env',
]);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isTextEligible(att: any): boolean {
  const contentType = String(att?.mimeType || att?.contentType || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (contentType.startsWith('text/')) return true;
  if (contentType === 'application/json' || contentType.endsWith('+json')) {
    return true;
  }
  if (contentType === 'application/xml' || contentType.endsWith('+xml')) {
    return true;
  }
  const name = String(att?.name || att?.filename || '');
  const ext = path.extname(name).toLowerCase();
  return TEXT_EXTENSIONS.has(ext);
}

/**
 * Read text bytes for an inline-eligible attachment. Two paths:
 *
 *   1. `att.data` (base64) — present at the inbound-event boundary
 *      before the engine writes the file. Rare in steady-state; mostly
 *      seen by tests that bypass the engine's `materializeInbox`.
 *   2. `att.localPath` — every channel (Discord, Telegram, Slack via
 *      chat-sdk-bridge; WhatsApp native) lands per-session attachments
 *      at `<sessionDir>/inbox/<messageId>/<filename>`, surfaced to the
 *      container as `localPath: 'inbox/<messageId>/<filename>'` and
 *      mounted under `/workspace/`. Read from disk.
 *
 * Returns null when bytes are unavailable or oversized — caller falls
 * back to the path/url marker.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function readInlineText(att: any, messageId: string | undefined, root: string): string | null {
  if (typeof att?.data === 'string' && att.data.length > 0) {
    // Base64-encoded length × 3/4 ≈ decoded length. Cheap pre-flight check
    // to avoid materializing 5 MB into a Buffer just to throw it away.
    const approxBytes = Math.floor((att.data.length * 3) / 4);
    if (approxBytes > TEXT_INLINE_MAX_BYTES) return null;
    try {
      const buf = Buffer.from(att.data, 'base64');
      if (buf.length === 0 || buf.length > TEXT_INLINE_MAX_BYTES) return null;
      return decodeAttachmentText(buf);
    } catch {
      return null;
    }
  }
  if (messageId && typeof att?.localPath === 'string') {
    const bytes = readInboxFile(messageId, att.localPath, TEXT_INLINE_MAX_BYTES, root);
    return bytes ? decodeAttachmentText(bytes) : null;
  }
  return null;
}

function decodeAttachmentText(buffer: Buffer): string {
  // Replace embedded NULs so the value is XML-safe; agents reading the
  // block see the file's logical contents, not a binary smear if the
  // mimeType lied.
  return buffer.toString('utf8').split('\0').join('�');
}

/**
 * Attachment names, paths and contents are data, never part of the
 * surrounding message protocol.
 */
function formatInlineTextAttachmentBlock(name: string, workspacePath: string, text: string): string {
  return [
    `[Attached file content: ${escapeXml(name)}]`,
    `<attached_file name="${escapeXml(name)}" path="${escapeXml(workspacePath)}">`,
    escapeXml(text),
    '</attached_file>',
  ].join('\n');
}

/**
 * Render the attachments suffix appended to a `<message>` body. For each
 * attachment:
 *
 *   - Text-eligible (mimeType or extension) AND bytes available AND ≤ 64 KB
 *     → inline content inside `<attached_file>`. Mirrors v1's behavior in
 *     `apps/nanoclaw/src/channels/discord-attachments.ts:formatInlineTextAttachment`,
 *     which the v2 cutover dropped — leaving agents with `[file: name —
 *     saved to /workspace/...]` markers and forcing them to `bash Read`
 *     every shared file.
 *   - Otherwise → existing path or URL marker. Images stay marker-only here
 *     because the provider pulls them out as multimodal blocks downstream
 *     (see `extractImageAttachments`).
 */
export const UNSAVED_ATTACHMENT_NOTE =
  'not received; the file could not be saved. If it matters, say so and ask the user to resend';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function formatAttachments(attachments: any[] | undefined, messageId?: string, root = '/workspace'): string {
  if (!Array.isArray(attachments) || attachments.length === 0) return '';
  const parts = attachments.map((a) => {
    const name = a.name || a.filename || 'attachment';
    const type = String(a.type || 'file');
    const localPath = inboxPath(a.localPath, messageId) ?? '';
    const url = a.url || '';
    // No saved file and no URL: the host could not save the bytes (name
    // collision, write failure, failed download). Say so plainly — a bare
    // `[image: attachment]` reads like a normal placeholder and the agent
    // would answer as if it had seen everything. Text files whose bytes are
    // still inline are fine (they get inlined below), as are transcribed
    // voice notes.
    if (!localPath && !url) {
      const recovered =
        ((type === 'audio' || type === 'voice') && typeof a.transcript === 'string' && a.transcript.trim()) ||
        (type !== 'image' && type !== 'video' && type !== 'audio' && type !== 'voice' && isTextEligible(a)
          ? readInlineText(a, messageId, root)
          : null);
      if (!recovered) {
        const lost = `[${escapeXml(type)}: ${escapeXml(name)} — ${UNSAVED_ATTACHMENT_NOTE}]`;
        const videoMarker = type === 'video' && typeof a.videoMarker === 'string' ? a.videoMarker.trim() : '';
        return videoMarker ? `${lost}\n${escapeXml(videoMarker)}` : lost;
      }
    }
    const baseMarker = localPath
      ? `[${escapeXml(type)}: ${escapeXml(name)} — saved to ${escapeXml(localPath)}]`
      : url
        ? `[${escapeXml(type)}: ${escapeXml(name)} (${escapeXml(url)})]`
        : `[${escapeXml(type)}: ${escapeXml(name)}]`;
    // Audio attachments may carry a host-transcribed text via
    // `att.transcript` (engine session-manager runs this pass for every
    // channel). Surface it directly so the agent sees what was said,
    // not an opaque `[audio: voice.ogg]` marker. Images and video have
    // their own multimodal pipelines (see extractImageAttachments)
    // that pull bytes out separately.
    if (type === 'audio' || type === 'voice') {
      const transcript = typeof a.transcript === 'string' ? a.transcript.trim() : '';
      if (transcript.length > 0) {
        return `${baseMarker}\n[Voice: ${escapeXml(transcript)}]`;
      }
      return baseMarker;
    }
    if (type === 'video') {
      // Host-side video processing (engine session-manager) stamps a
      // ready-made `[Video: …]` marker plus the raw transcript/summary, and
      // appends the extracted keyframes as separate `type:'image'`
      // attachments (which extractImageAttachments pulls into vision blocks).
      // Surface the text here so the agent gets the spoken content + visual
      // summary alongside the frames; fall back to the base marker when the
      // host produced nothing (no API key / processing failed).
      const videoMarker = typeof a.videoMarker === 'string' ? a.videoMarker.trim() : '';
      if (videoMarker.length > 0) {
        return `${baseMarker}\n${escapeXml(videoMarker)}`;
      }
      const transcript = typeof a.transcript === 'string' ? a.transcript.trim() : '';
      const summary = typeof a.summary === 'string' ? a.summary.trim() : '';
      if (transcript.length > 0 || summary.length > 0) {
        const t = transcript ? `[Video: ${escapeXml(transcript)}]` : '';
        const s = summary ? `[Video Summary: ${escapeXml(summary)}]` : '';
        return [baseMarker, t, s].filter(Boolean).join('\n');
      }
      return baseMarker;
    }
    if (type === 'image') {
      return baseMarker;
    }
    if (!isTextEligible(a)) return baseMarker;
    const text = readInlineText(a, messageId, root);
    if (text === null || text.trim().length === 0) return baseMarker;
    const block = formatInlineTextAttachmentBlock(name, localPath, text);
    return `${baseMarker}\n${block}`;
  });
  return '\n' + parts.join('\n');
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parseContent(json: string): any {
  try {
    return JSON.parse(json);
  } catch {
    return { text: json };
  }
}

function escapeXml(str: string): string {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * JSON embedded in a prompt block. '<' only ever occurs inside JSON strings,
 * where `<` is an equivalent escape — so the payload cannot close its
 * block and stays valid, readable JSON.
 */
function jsonForBlock(value: unknown, space?: number): string {
  return JSON.stringify(value, null, space).replace(/</g, '\\u003c');
}

/**
 * Strip `<internal>...</internal>` blocks from agent output, then trim.
 * Ported from v1 (src/v1/router.ts:25-27). Used to remove the agent's
 * own scratchpad/reasoning before a reply goes out over a channel.
 */
export function stripInternalTags(text: string): string {
  return text.replace(/<internal>[\s\S]*?<\/internal>/g, '').trim();
}

/**
 * Walk a batch of messages and collect image attachments suitable for
 * Anthropic vision multimodal blocks. Each result is `{ messageId, name,
 * absolutePath, mediaType }` where `absolutePath` is the container's view
 * of the file (`/workspace/<localPath>`) — caller reads bytes off disk.
 *
 * Only `type === 'image'` attachments with a `localPath` are surfaced.
 * Attachments without `localPath` (e.g. download failed host-side, or
 * non-image types) are skipped. mediaType is normalized to one of the
 * four Anthropic-accepted forms; mismatched mimeTypes (e.g. `image/heic`)
 * are dropped because the SDK rejects them with a 400.
 */
export interface InboundImageRef {
  messageId: string;
  name: string;
  absolutePath: string;
  mediaType: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';
}

const ACCEPTED_IMAGE_TYPES: ReadonlySet<InboundImageRef['mediaType']> = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
]);

function normalizeMediaType(raw: string | undefined): InboundImageRef['mediaType'] | null {
  if (!raw) return null;
  const lower = raw.toLowerCase();
  // Some platforms emit `image/jpg` or `image/x-png`; map common variants.
  if (lower === 'image/jpg' || lower === 'image/pjpeg') return 'image/jpeg';
  if (ACCEPTED_IMAGE_TYPES.has(lower as InboundImageRef['mediaType'])) {
    return lower as InboundImageRef['mediaType'];
  }
  return null;
}

export function extractImageAttachments(messages: MessageInRow[]): InboundImageRef[] {
  const refs: InboundImageRef[] = [];
  for (const msg of messages) {
    const content = parseContent(msg.content);
    const attachments = content?.attachments;
    if (!Array.isArray(attachments)) continue;
    for (const att of attachments) {
      if (att?.type !== 'image') continue;
      const absolutePath = inboxPath(att.localPath, msg.id);
      if (!absolutePath) continue;
      const mediaType = normalizeMediaType(att.mimeType);
      if (!mediaType) continue;
      refs.push({
        messageId: msg.id,
        name: att.name || att.filename || 'image',
        absolutePath,
        mediaType,
      });
    }
  }
  return refs;
}
