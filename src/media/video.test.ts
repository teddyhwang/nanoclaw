import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ffmpeg, probeMedia } from './decoder-limits.js';

vi.mock('./transcription.js', () => ({
  transcribeAudio: vi.fn(),
  VOICE_TRANSCRIPTION_FAILED: 'failed',
  VOICE_TRANSCRIPTION_UNAVAILABLE: 'unavailable',
}));
vi.mock('./decoder-limits.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./decoder-limits.js')>()),
  probeMedia: vi.fn().mockRejectedValue(new Error('invalid media')),
  ffmpeg: vi.fn(),
}));

import {
  canDownscaleFitGeminiInline,
  formatVideoMarker,
  parseMeanVolumeDb,
  parseGeminiVideoOutput,
  pickFrameCount,
  pickFrameTimestamps,
  processVideo,
} from './video.js';

describe('pickFrameCount', () => {
  it('uses duration tiers', () => {
    expect(pickFrameCount(5)).toBe(2);
    expect(pickFrameCount(10)).toBe(2);
    expect(pickFrameCount(11)).toBe(3);
    expect(pickFrameCount(60)).toBe(3);
    expect(pickFrameCount(120)).toBe(5);
    expect(pickFrameCount(180)).toBe(5);
    expect(pickFrameCount(400)).toBe(8);
    expect(pickFrameCount(600)).toBe(8);
    expect(pickFrameCount(601)).toBe(10);
    expect(pickFrameCount(3600)).toBe(10);
  });
});

describe('pickFrameTimestamps', () => {
  it('returns empty for non-positive inputs', () => {
    expect(pickFrameTimestamps(0, 3)).toEqual([]);
    expect(pickFrameTimestamps(60, 0)).toEqual([]);
    expect(pickFrameTimestamps(-1, 3)).toEqual([]);
  });

  it('returns the midpoint for a single frame', () => {
    expect(pickFrameTimestamps(60, 1)).toEqual([30]);
  });

  it('spreads frames evenly with an end offset to avoid black EOF frames', () => {
    // last = 60 - 0.1 = 59.9; count=3 → [0, 29.95, 59.9]
    const ts = pickFrameTimestamps(60, 3);
    expect(ts).toHaveLength(3);
    expect(ts[0]).toBe(0);
    expect(ts[1]).toBeCloseTo(29.95, 5);
    expect(ts[2]).toBeCloseTo(59.9, 5);
  });

  it('never seeks to the absolute end', () => {
    const ts = pickFrameTimestamps(10, 2);
    expect(ts[ts.length - 1]).toBeLessThan(10);
  });
});

describe('canDownscaleFitGeminiInline', () => {
  it('allows short clips whose target bitrate fits the 18MB ceiling', () => {
    expect(canDownscaleFitGeminiInline(120)).toBe(true);
  });

  it('rejects long clips before wasting time on a predictably oversized encode', () => {
    expect(canDownscaleFitGeminiInline(1020)).toBe(false);
  });
});

describe('formatVideoMarker', () => {
  it('renders both transcript and summary', () => {
    expect(formatVideoMarker('hello', 'a wave')).toBe('[Video: hello | Summary: a wave]');
  });

  it('renders transcript only', () => {
    expect(formatVideoMarker('hello', '')).toBe('[Video: hello]');
    expect(formatVideoMarker('hello', '   ')).toBe('[Video: hello]');
  });

  it('renders summary only', () => {
    expect(formatVideoMarker('', 'a wave')).toBe('[Video: Summary: a wave]');
  });

  it('distinguishes audio outcomes from an untyped empty transcript', () => {
    expect(formatVideoMarker('', 'a wave', 'failed')).toBe('[Video: audio transcription failed | Summary: a wave]');
    expect(formatVideoMarker('', '', 'no_audio')).toBe('[Video: no audio track]');
    expect(formatVideoMarker('', '', 'silent')).toBe('[Video: silent audio track]');
  });

  it('renders the empty placeholder when neither is present', () => {
    expect(formatVideoMarker('', '')).toBe('[Video: (no speech, no visual summary)]');
    expect(formatVideoMarker('  ', '\n')).toBe('[Video: (no speech, no visual summary)]');
  });
});

describe('processVideo guards', () => {
  let frameDir: string;
  beforeEach(() => {
    vi.mocked(ffmpeg).mockReset();
    frameDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ncl-video-guard-'));
  });
  afterEach(() => {
    fs.rmSync(frameDir, { recursive: true, force: true });
  });

  it('never starts extraction after a failed preflight', async () => {
    expect(await processVideo(Buffer.from('invalid'), { frameDir })).toBeNull();
    expect(ffmpeg).not.toHaveBeenCalled();
  });

  it('retains frames and no-audio status for a short clip', async () => {
    vi.mocked(probeMedia).mockResolvedValueOnce({ seconds: 1, hasAudio: false });
    vi.mocked(ffmpeg).mockImplementation(async (_input, _seconds, args) => {
      fs.writeFileSync(args.at(-1)!, 'frame');
      return { stdout: '', stderr: '' };
    });
    const result = await processVideo(Buffer.from('fixture'), { frameDir });
    expect(result?.frames).toHaveLength(2);
    expect(result?.transcriptStatus).toBe('no_audio');
  });

  it('bounds audio extraction and silence detection independently of frame capture', async () => {
    vi.mocked(probeMedia).mockResolvedValueOnce({ seconds: 10, hasAudio: true });
    vi.mocked(ffmpeg)
      .mockClear()
      .mockImplementation(async (_input, _seconds, args) => {
        if (args.at(-1) !== '-') fs.writeFileSync(args.at(-1)!, 'fixture');
        return { stdout: '', stderr: 'mean_volume: -inf dB' };
      });
    const result = await processVideo(Buffer.from('fixture'), { frameDir });
    expect(result?.transcriptStatus).toBe('silent');
    expect(vi.mocked(ffmpeg).mock.calls.map(([, seconds]) => seconds)).toEqual([2, 2, 11, 11]);
  });

  it('returns null on an empty buffer', async () => {
    const out = await processVideo(Buffer.alloc(0), { frameDir });
    expect(out).toBeNull();
  });

  it('returns null for unreadable media even when no Gemini credential is available', async () => {
    const out = await processVideo(Buffer.from('not a real video'), {
      frameDir,
      getCredential: () => null,
    });
    expect(out).toBeNull();
  });

  it('returns null (does not throw) when the credential reader throws', async () => {
    const out = await processVideo(Buffer.from('not a real video'), {
      frameDir,
      getCredential: () => {
        throw new Error('reader boom');
      },
    });
    expect(out).toBeNull();
  });
});

describe('parseMeanVolumeDb', () => {
  it('parses ffmpeg volumedetect output', () => {
    expect(parseMeanVolumeDb('[Parsed_volumedetect] mean_volume: -23.4 dB')).toBe(-23.4);
  });

  it('recognizes digital silence', () => {
    expect(parseMeanVolumeDb('[Parsed_volumedetect] mean_volume: -inf dB')).toBe(Number.NEGATIVE_INFINITY);
  });

  it('returns null when ffmpeg emitted no volume measurement', () => {
    expect(parseMeanVolumeDb('conversion failed')).toBeNull();
  });
});

describe('parseGeminiVideoOutput', () => {
  it('parses well-formed structured JSON', () => {
    const out = parseGeminiVideoOutput('{"transcript":"hello there","summary":"a person waves"}');
    expect(out).toEqual({ transcript: 'hello there', summary: 'a person waves' });
  });

  it('strips ```json fences before parsing', () => {
    const out = parseGeminiVideoOutput('```json\n{"transcript":"hi","summary":"s"}\n```');
    expect(out).toEqual({ transcript: 'hi', summary: 's' });
  });

  it('recovers a leading transcript when a later field breaks JSON', () => {
    // A malformed object: transcript is a valid JSON string literal but the
    // summary value is unquoted, so JSON.parse throws. The leading
    // transcript must still be recovered rather than the whole thing lost.
    const malformed = '{"transcript":"I have loops that are running.","summary":broken}';
    const out = parseGeminiVideoOutput(malformed);
    expect(out?.transcript).toBe('I have loops that are running.');
  });

  it('un-escapes embedded quotes in a recovered transcript', () => {
    const malformed = '{"transcript":"he said \\"hi\\" to me","summary":oops}';
    const out = parseGeminiVideoOutput(malformed);
    expect(out?.transcript).toBe('he said "hi" to me');
  });

  it('returns null for empty / unrecoverable input', () => {
    expect(parseGeminiVideoOutput('')).toBeNull();
    expect(parseGeminiVideoOutput('not json at all, no fields')).toBeNull();
  });
});
