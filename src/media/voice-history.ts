/**
 * Words of every new voice message into the host's searchable history, whether
 * or not any agent was addressed. Runs beside routing: it never writes a
 * session mailbox, wakes an agent or sends anything. A host opts chats in with
 * setVoiceHistoryPolicy; without one nothing happens.
 */
import { limitInboundAttachments } from '../attachment-budget.js';
import type { InboundEvent } from '../channels/adapter.js';
import { emitEngineEvent } from '../engine/events.js';
import { log } from '../log.js';
import type { MessagingGroup } from '../types.js';

import { mediaKind } from './kind.js';
import { VOICE_TRANSCRIPTION_FAILED, VOICE_TRANSCRIPTION_UNAVAILABLE } from './transcription.js';
import { transcribeVoiceMessage } from './voice.js';

/** Older arrivals are redelivery or catch-up, not new messages. */
const MAX_AGE_MS = 15 * 60_000;
const TIMEOUT_MS = 5 * 60_000;

let wantsHistory: ((platformId: string) => boolean) | null = null;

export function setVoiceHistoryPolicy(policy: ((platformId: string) => boolean) | null): void {
  wantsHistory = policy;
}

const note = (why: string) => `[Voice message not transcribed: ${why}]`;

export async function recordVoiceHistory(
  event: InboundEvent,
  userId: string | null,
  mg: MessagingGroup,
): Promise<void> {
  try {
    const { message, channelType, platformId } = event;
    if (!wantsHistory || (message.kind !== 'chat' && message.kind !== 'chat-sdk')) return;
    if (message.isBotMessage || message.isSelfMessage || message.isBackfill) return;
    if (!message.id || mg.denied_at || mg.detached_at) return;
    const parsed = JSON.parse(message.content) as { attachments?: Array<Record<string, unknown>> };
    const attachments = parsed?.attachments;
    if (!Array.isArray(attachments) || attachments.length === 0) return;
    limitInboundAttachments(attachments);
    const clips = attachments.filter((att) => mediaKind(att) === 'audio');
    // A voice message whose audio never arrived still gets its note.
    const missing = attachments.some((att) => (att.type === 'audio' || att.type === 'voice') && !att.data);
    if ((!clips.length && !missing) || !wantsHistory(platformId)) return;

    const lines = await historyLines();
    if (lines.length) {
      emitEngineEvent('inbound.transcribed', {
        channelType,
        platformId,
        instance: event.instance ?? channelType,
        messageId: message.id,
        text: lines.join('\n'),
      });
    }

    async function historyLines(): Promise<string[]> {
      if (!clips.length) return [note('the audio was not received')];
      if (!userId?.startsWith(channelType + ':') || userId.length <= channelType.length + 1) {
        return [note('the sender could not be verified')];
      }
      if (Date.now() - Date.parse(message.timestamp) > MAX_AGE_MS) return [note('it arrived late')];
      let timer: NodeJS.Timeout | undefined;
      const result = await Promise.race([
        transcribeVoiceMessage({
          channelType,
          platformId,
          messageId: message.id,
          senderId: userId,
          agentGroupId: 'history',
          sessionId: JSON.stringify([channelType, platformId, event.threadId]),
          clips: clips.map((att) => ({
            buffer: Buffer.from(att.data as string, 'base64'),
            filename: typeof att.name === 'string' ? att.name : undefined,
            mimeType: att.mimeType as string,
          })),
        }),
        new Promise<null>((resolve) => {
          timer = setTimeout(resolve, TIMEOUT_MS, null);
          timer.unref();
        }),
      ]);
      clearTimeout(timer);
      if (!result) return [note('transcription timed out')];
      if (result.status === 'duplicate') return [];
      if (result.status === 'limited') return [note('rate limit reached')];
      return result.transcripts.map((t) =>
        t && t !== VOICE_TRANSCRIPTION_FAILED && t !== VOICE_TRANSCRIPTION_UNAVAILABLE
          ? `[Voice: ${t.trim()}]`
          : note('transcription failed'),
      );
    }
    // eslint-disable-next-line no-catch-all/no-catch-all -- history enrichment must never affect routing
  } catch {
    log.warn('Voice history failed');
  }
}
