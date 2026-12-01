/**
 * Crossed-reply marker. A person often sends a follow-up ("Compare the two
 * jackets") seconds after the agent already answered it, before reading the
 * answer. The provider transcript holds that answer but no send time, and
 * inbound <message time> is minute-precision, so the next turn cannot tell
 * the messages crossed and repeats the whole answer (Nicole DM, 2026-11-30:
 * reply at 3:32:33 PM, "Compare the two jackets" at 3:32:37 PM).
 *
 * The runner records the latest chat reply per conversation in session state
 * when it queues it, and the next chat prompt for that conversation gets a
 * <recent-reply> block with the exact send time and gap. The kernel's
 * crossed-reply rule tells the agent to acknowledge, not repeat.
 */
import { getAgentMailbox } from './mailbox/index.js';
import type { MessageInRow } from './db/messages-in.js';
import { TIMEZONE, resolveTimezone } from './timezone.js';

/** A reply this recent before the next message most likely crossed with it. */
export const RECENT_REPLY_WINDOW_MS = 2 * 60_000;
const EXCERPT_CHARS = 280;
const STATE_PREFIX = 'last_chat_reply:';

interface RecordedReply {
  id: string;
  at: string;
  text: string;
}

function stateKey(channelType: string, platformId: string): string {
  return `${STATE_PREFIX}${channelType}:${platformId}`;
}

/** Remember a chat reply the runner just queued for a person-facing conversation. Never throws. */
export function recordChatReply(reply: {
  id: string;
  channelType: string | null | undefined;
  platformId: string | null | undefined;
  text: string;
  at?: Date;
}): void {
  if (!reply.channelType || !reply.platformId || reply.channelType === 'agent') return;
  const text = reply.text.trim();
  if (!text) return;
  try {
    const record: RecordedReply = {
      id: reply.id,
      at: (reply.at ?? new Date()).toISOString(),
      text: text.length > EXCERPT_CHARS ? `${text.slice(0, EXCERPT_CHARS).trimEnd()}…` : text,
    };
    getAgentMailbox().operations.setState(stateKey(reply.channelType, reply.platformId), JSON.stringify(record));
  } catch {
    // Context only: a failed record must never block delivery.
  }
}

function escapeXml(str: string): string {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function sentTime(date: Date): string {
  return date.toLocaleTimeString('en-US', {
    timeZone: resolveTimezone(TIMEZONE),
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  });
}

/**
 * <recent-reply> blocks for each conversation in this chat batch whose last
 * reply went out at most RECENT_REPLY_WINDOW_MS before its earliest new
 * triggering message. Replies the host reports failed are skipped. Returns ''
 * when nothing qualifies or no mailbox is available.
 */
export function formatRecentReplies(messages: MessageInRow[]): string {
  const earliest = new Map<string, { channelType: string; platformId: string; at: number }>();
  for (const m of messages) {
    if (m.trigger !== 1 || (m.kind !== 'chat' && m.kind !== 'chat-sdk')) continue;
    if (!m.channel_type || !m.platform_id || m.channel_type === 'session-echo' || m.channel_type === 'agent') continue;
    const at = Date.parse(m.timestamp);
    if (!Number.isFinite(at)) continue;
    const key = stateKey(m.channel_type, m.platform_id);
    const prev = earliest.get(key);
    if (!prev || at < prev.at) earliest.set(key, { channelType: m.channel_type, platformId: m.platform_id, at });
  }
  if (earliest.size === 0) return '';

  const blocks: string[] = [];
  try {
    const ops = getAgentMailbox().operations;
    for (const [key, inbound] of earliest) {
      const raw = ops.getState(key)?.value;
      if (!raw) continue;
      let reply: RecordedReply;
      try {
        reply = JSON.parse(raw) as RecordedReply;
      } catch {
        continue;
      }
      const sentAt = Date.parse(reply.at);
      const gap = inbound.at - sentAt;
      // A message that arrived before the reply was queued was a mid-turn
      // input, not a crossed follow-up; that path has its own handling.
      if (!Number.isFinite(sentAt) || gap < 0 || gap > RECENT_REPLY_WINDOW_MS) continue;
      const status = ops.getDeliveryStatus?.(reply.id) ?? null;
      if (status === 'failed') continue;
      const to = ops.findDestinationByRouting(inbound.channelType, inbound.platformId)?.name;
      const toAttr = to ? ` to="${escapeXml(to)}"` : '';
      blocks.push(
        `<recent-reply${toAttr} sent="${sentTime(new Date(sentAt))}" seconds_before_next_message="${Math.round(gap / 1000)}" status="${status ?? 'queued'}">${escapeXml(reply.text)}</recent-reply>`,
      );
    }
  } catch {
    return '';
  }
  return blocks.join('\n');
}
