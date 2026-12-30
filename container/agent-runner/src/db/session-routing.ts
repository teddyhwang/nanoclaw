/**
 * Reply routing: the chat a tool is working in (`getSessionRouting`) and the thread a send to a channel should land in (`resolveDestinationThread`).
 */
import { getAgentMailbox } from '../mailbox/index.js';
import { getCurrentReplyRoute, type ReplyRoute } from './session-state.js';

export interface SessionRouting {
  channel_type: string | null;
  platform_id: string | null;
  thread_id: string | null;
}

/**
 * The chat of the message being answered, else the chat this session is bound
 * to. The host writes the bound row only when a container starts (see
 * src/session-manager.ts `writeSessionRouting`), and one shared session serves
 * several chats, so it goes stale as soon as a turn comes from another one.
 *
 * The bound row still wins for a session with its own thread (per-thread and
 * task sessions) and for a turn with no channel to answer (a task run, an
 * agent-to-agent message). `thread_id` is always the bound one; see
 * `resolveDestinationThread` for where a send lands.
 */
export function getSessionRouting(): SessionRouting {
  const routing = getAgentMailbox().operations.getSessionRouting();
  const bound = {
    channel_type: routing.channelType,
    platform_id: routing.platformId,
    thread_id: routing.threadId,
  };
  if (bound.thread_id !== null) return bound;
  const route = getCurrentReplyRoute();
  if (!route?.channelType || !route.platformId || route.channelType === 'agent') return bound;
  return { ...bound, channel_type: route.channelType, platform_id: route.platformId };
}

/**
 * The thread a send to `channelType`+`platformId` should land in, plus the
 * inbound id for the a2a return path.
 *
 * When the message being answered (`replyingTo`) came from that channel, its
 * thread is the answer — a reply lands where the request was made even if a
 * newer message from another thread arrived mid-turn. Otherwise fall back to
 * the latest inbound row from that channel (an agent-shared session sending to
 * a channel other than the one it is answering), and to no thread at all when
 * nothing has arrived from it.
 *
 * Never `session_routing.thread_id`: the bound thread is null for every session
 * that isn't per-thread (shared, agent-shared, DM sub-threads) even when the
 * request arrived in a thread. Shared by the poll loop's explicit deliveries and
 * the send tools so `<message to>`, `send_message` and `send_file` all thread
 * identically. Never throws.
 */
export function resolveDestinationThread(
  channelType: string,
  platformId: string,
  replyingTo?: ReplyRoute | null,
): { threadId: string | null; inReplyTo: string | null } | null {
  if (replyingTo && replyingTo.channelType === channelType && replyingTo.platformId === platformId) {
    return { threadId: replyingTo.threadId, inReplyTo: replyingTo.inReplyTo };
  }
  try {
    return getAgentMailbox().operations.getLatestInboundRoute(channelType, platformId);
  } catch (err) {
    console.error(
      `[session-routing] resolveDestinationThread error: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return null;
}

const TASK_THREAD_PREFIX = 'system:tasks:';

/** The task id encoded in this isolated task session's canonical thread id. */
export function getTaskSeriesId(): string | null {
  const threadId = getSessionRouting().thread_id;
  return threadId?.startsWith(TASK_THREAD_PREFIX) ? threadId.slice(TASK_THREAD_PREFIX.length) : null;
}
