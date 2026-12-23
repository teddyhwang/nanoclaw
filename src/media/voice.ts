/**
 * One transcription per voice message, shared by every session that receives
 * it and by the host's searchable history.
 */
import { DATA_DIR } from '../config.js';
import { getPlatformCredentialReader } from '../engine/platform-credentials.js';
import { log } from '../log.js';

import { claimMedia } from './reservation.js';
import { transcribeAudio } from './transcription.js';

/** How long a settled result stays shareable with other sessions. */
const SHARE_MS = 10 * 60_000;

export interface VoiceClip {
  buffer: Buffer;
  filename?: string;
  mimeType?: string;
}

export interface VoiceWork {
  channelType: string;
  platformId: string;
  /** Platform message id, without any per-agent suffix. */
  messageId: string;
  senderId: string;
  /** Scope of the per-session limit; the first caller's session pays. */
  agentGroupId: string;
  sessionId: string;
  clips: VoiceClip[];
}

export type VoiceResult =
  /** One entry per clip; undefined when that provider call threw. */
  | { status: 'done'; transcripts: Array<string | undefined> }
  | { status: 'limited' }
  /** Claimed by an earlier process: never transcribed again. */
  | { status: 'duplicate' };

const shared = new Map<string, Promise<VoiceResult>>();

export function transcribeVoiceMessage(work: VoiceWork): Promise<VoiceResult> {
  const key = JSON.stringify([work.channelType, work.platformId, work.messageId]);
  let result = shared.get(key);
  if (!result) {
    result = run(work);
    shared.set(key, result);
    void result.finally(() => setTimeout(() => shared.delete(key), SHARE_MS).unref());
  }
  return result;
}

async function run(work: VoiceWork): Promise<VoiceResult> {
  const claim = claimMedia(DATA_DIR, {
    agentGroupId: work.agentGroupId,
    sessionId: work.sessionId,
    messageId: work.messageId,
    channelType: work.channelType,
    senderId: work.senderId,
    units: work.clips.length,
    replayKey: ['voice', work.channelType, work.platformId, work.messageId],
  });
  if (claim !== 'reserved') return { status: claim === 'duplicate' ? 'duplicate' : 'limited' };
  const transcripts: Array<string | undefined> = [];
  for (const clip of work.clips) {
    try {
      transcripts.push(
        await transcribeAudio(clip.buffer, {
          filename: clip.filename,
          mimeType: clip.mimeType,
          getCredential: getPlatformCredentialReader() ?? undefined,
        }),
      );
      // eslint-disable-next-line no-catch-all/no-catch-all -- optional enrichment, retain the file
    } catch {
      log.warn('Voice transcription failed — continuing without transcript');
      transcripts.push(undefined);
    }
  }
  return { status: 'done', transcripts };
}
