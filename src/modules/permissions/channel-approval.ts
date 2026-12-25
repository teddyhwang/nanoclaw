/**
 * Unknown channels. When the router hits an unwired messaging group and the
 * message was addressed to the bot, the channel stays out: the message is
 * dropped and an owner or admin gets one plain message saying who, where and
 * how to add it. Nothing waits on that message. The `pending_channel_approvals`
 * row only records that the notice was sent, so it is sent once per channel,
 * across restarts.
 */
import { approvalPromptDisabled } from '../approvals/recipient-policy.js';
import { quoteForCard } from '../../card-text.js';
import { getAllAgentGroups } from '../../db/agent-groups.js';
import { getChannelAdapter } from '../../channels/channel-registry.js';
import { getMessagingGroup, updateMessagingGroup } from '../../db/messaging-groups.js';
import { getDeliveryAdapter } from '../../delivery.js';
import { log } from '../../log.js';
import { logId } from '../../log-id.js';
import type { InboundEvent, ResolvedConversation } from '../../channels/adapter.js';
import type { MessagingGroup } from '../../types.js';
import { approvalDeliveryCandidates, pickApprover } from '../approvals/primitive.js';
import {
  createPendingChannelApproval,
  deletePendingChannelApproval,
  hasInFlightChannelApproval,
  updatePendingChannelApprovalApprover,
} from './db/pending-channel-approvals.js';

// ── Channel interceptor seam (B2/D24) ──
// A channel module can claim an unknown channel of its own type before the
// owner is told — e.g. the slack-room-membership module's owner-presence rule
// (owner in the room → auto-wire) and its Slackbot shadow-channel backstop.
// The seam is deliberately generic: this module registers/consults by
// channel_type only and never imports channel code. 'handled' = the
// interceptor consumed it (wired, declined or deliberately ignored);
// 'card' = tell the owner. Interceptor errors fall back to telling the owner.

export type ChannelCardDecision = 'card' | 'handled';
export type ChannelCardInterceptor = (mg: MessagingGroup, event: InboundEvent) => Promise<ChannelCardDecision>;

const channelCardInterceptors = new Map<string, ChannelCardInterceptor>();

export function registerChannelCardInterceptor(channelType: string, fn: ChannelCardInterceptor): void {
  if (channelCardInterceptors.has(channelType)) {
    log.warn('Channel interceptor overwritten', { channelType });
  }
  channelCardInterceptors.set(channelType, fn);
}

// ── Undeliverable fallback seam ──
// When no owner or admin DM accepts the notice, the host decides how to tell
// them another way (e.g. a dashboard notice). Carries no user or platform ids:
// only what a notice may show.

export interface ChannelApprovalUndeliverable {
  messagingGroupId: string;
  channelType: string;
  channelName: string | null;
  title: string;
  reason: 'no_reachable_approver' | 'all_deliveries_failed' | 'no_delivery_adapter';
  /** Sends attempted (each failed). */
  attempts: number;
}
export type ChannelApprovalUndeliverableHandler = (info: ChannelApprovalUndeliverable) => Promise<void> | void;

let undeliverableHandler: ChannelApprovalUndeliverableHandler | null = null;

export function setChannelApprovalUndeliverableHandler(fn: ChannelApprovalUndeliverableHandler | null): void {
  undeliverableHandler = fn;
}

async function reportUndeliverable(info: ChannelApprovalUndeliverable): Promise<void> {
  log.warn('Unknown channel notice undeliverable', {
    messagingGroupId: info.messagingGroupId,
    channelType: info.channelType,
    reason: info.reason,
    attempts: info.attempts,
    fallback: undeliverableHandler ? 'host' : 'none',
  });
  if (!undeliverableHandler) return;
  /* eslint-disable no-catch-all/no-catch-all -- a broken host fallback must not fail the inbound route */
  try {
    await undeliverableHandler(info);
  } catch (err) {
    log.warn('Unknown channel notice fallback failed', { messagingGroupId: info.messagingGroupId, err });
  }
  /* eslint-enable no-catch-all/no-catch-all */
}

export interface RequestChannelApprovalInput {
  messagingGroupId: string;
  event: InboundEvent;
}

/** Tell an owner or admin about an unknown channel, once. */
export async function requestChannelApproval(input: RequestChannelApprovalInput): Promise<void> {
  const { messagingGroupId, event } = input;

  if (await hasInFlightChannelApproval(messagingGroupId)) return;

  const originMg = await getMessagingGroup(messagingGroupId);
  const interceptor = originMg ? channelCardInterceptors.get(originMg.channel_type) : undefined;
  if (originMg && interceptor) {
    try {
      if ((await interceptor(originMg, event)) === 'handled') return;
    } catch (err) {
      log.warn('Channel interceptor threw — telling the owner', { messagingGroupId, err });
    }
  }

  // The marker row needs an agent group; approvers are resolved against it.
  const referenceGroup = (await getAllAgentGroups())[0];
  if (!referenceGroup) {
    log.warn('Unknown channel: no agent groups configured. Run /init-first-agent.', { messagingGroupId });
    return;
  }
  const approvers = await pickApprover(referenceGroup.id);
  if (approvers.length === 0) {
    log.warn('Unknown channel: no owner or admin configured', { messagingGroupId });
    return;
  }

  const channelType = originMg?.channel_type ?? event.channelType;
  let conversation: ResolvedConversation | null = null;
  if (originMg) {
    const channelAdapter = getChannelAdapter(originMg.instance ?? originMg.channel_type);
    try {
      conversation = (await channelAdapter?.resolveConversation?.(originMg.platform_id)) ?? null;
      const name =
        originMg.name || conversation?.name || (await channelAdapter?.resolveChannelName?.(originMg.platform_id));
      if (name && !originMg.name) {
        await updateMessagingGroup(originMg.id, { name });
        originMg.name = name;
      }
    } catch {
      /* names are non-critical */
    }
  }

  let senderName: string | undefined;
  let senderId: string | undefined;
  try {
    const parsed = JSON.parse(event.message.content) as Record<string, unknown>;
    senderName = (parsed.senderName ?? parsed.sender) as string | undefined;
    senderId = parsed.senderId as string | undefined;
  } catch {
    // non-critical
  }

  const isGroup = event.message?.isGroup ?? originMg?.is_group === 1;
  const type = conversation?.type ?? (isGroup ? 'channel' : 'direct');
  const channelName = originMg?.name ?? null;
  const who = (senderName ? quoteForCard(senderName) : 'Someone') + (senderId ? ` (${quoteForCard(senderId)})` : '');
  const named = channelName ? ` ${quoteForCard(channelName)}` : '';
  const where =
    type === 'channel'
      ? `mentioned your bot in the channel${named} on ${channelType}`
      : type === 'group_dm'
        ? `mentioned your bot in a group chat${named} on ${channelType}`
        : `sent your bot a DM on ${channelType}`;
  const title =
    type === 'channel' ? 'Unknown channel' : type === 'group_dm' ? 'Unknown group chat' : 'Unknown direct message';
  const text =
    `${who} ${where}. It is ignored until you add it. ` +
    `To add it: in the dashboard open Agents, pick an agent and choose Add chat, ` +
    `or ask an admin agent to run \`ncl wirings create\` for messaging group ${messagingGroupId}.`;

  const undeliverable = (reason: ChannelApprovalUndeliverable['reason'], attempts: number) =>
    reportUndeliverable({ messagingGroupId, channelType, channelName, title, reason, attempts });

  const adapter = getDeliveryAdapter();
  if (!adapter) {
    await undeliverable('no_delivery_adapter', 0);
    return;
  }

  // The row is written before each send, so a repeat or a restart never sends
  // the notice twice. It is removed when no send succeeds.
  let rowCreated = false;
  let attempts = 0;
  for await (const delivery of approvalDeliveryCandidates(approvers, channelType, originMg?.instance)) {
    if (approvalPromptDisabled(delivery.userId)) {
      if (rowCreated) await deletePendingChannelApproval(messagingGroupId);
      log.warn('Unknown channel notice skipped: this recipient is not to be messaged');
      return;
    }
    if (!rowCreated) {
      await createPendingChannelApproval({
        messaging_group_id: messagingGroupId,
        agent_group_id: referenceGroup.id,
        original_message: '{}',
        approver_user_id: delivery.userId,
        created_at: new Date().toISOString(),
        title,
        question: text,
        options_json: '[]',
      });
      rowCreated = true;
    } else {
      await updatePendingChannelApprovalApprover(messagingGroupId, delivery.userId, '[]');
    }
    attempts++;
    try {
      await adapter.deliver(
        delivery.messagingGroup.channel_type,
        delivery.messagingGroup.platform_id,
        null,
        'chat-sdk',
        JSON.stringify({ text }),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        delivery.messagingGroup.instance,
      );
      log.info('Unknown channel notice sent', { messagingGroupId, recipient: logId(delivery.userId), attempts });
      return;
    } catch (err) {
      log.warn('Unknown channel notice failed — trying the next recipient', {
        messagingGroupId,
        recipient: logId(delivery.userId),
        err,
      });
    }
  }

  if (rowCreated) await deletePendingChannelApproval(messagingGroupId);
  await undeliverable(attempts === 0 ? 'no_reachable_approver' : 'all_deliveries_failed', attempts);
}
