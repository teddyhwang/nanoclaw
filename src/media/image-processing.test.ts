import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import sharp from 'sharp';

vi.mock('sharp', () => ({ default: vi.fn() }));

// child_process.execFile must be mocked BEFORE the production module loads
// (it imports execFile at module init via `promisify(execFile)`). vi.hoisted
// exposes mutable state to the top-level vi.mock factory.
const { mockState } = vi.hoisted(() => ({
  mockState: {
    behavior: 'ok' as 'ok' | 'throw',
    outputSize: 50_000 as number | 'omit' | 'empty',
    width: 640,
    calls: [] as Array<{ args: readonly string[] }>,
  },
}));

vi.mock('child_process', () => {
  const execFile = (
    binary: string,
    args: readonly string[],
    _options: unknown,
    cb: (err: Error | null, out: { stdout: string; stderr: string }) => void,
  ): void => {
    mockState.calls.push({ args });
    if (mockState.behavior === 'throw') {
      cb(new Error('ffmpeg not found'), { stdout: '', stderr: '' });
      return;
    }
    if (binary === 'ffprobe') {
      cb(null, {
        stdout: JSON.stringify({ streams: [{ codec_type: 'video', width: mockState.width, height: 480 }] }),
        stderr: '',
      });
      return;
    }
    const outputPath = args.at(-1);
    if (outputPath && mockState.outputSize !== 'omit') {
      const bytes = mockState.outputSize === 'empty' ? Buffer.alloc(0) : Buffer.alloc(mockState.outputSize, 0x47);
      fs.writeFileSync(outputPath, bytes);
    }
    cb(null, { stdout: '', stderr: '' });
  };
  return { execFile };
});

import { MAX_IMAGE_PIXELS } from './decoder-limits.js';
import {
  MAX_ANIMATED_GIF_BYTES,
  maybeResizeImage,
  maybeTranscodeAnimated,
  RESIZE_THRESHOLD_BYTES,
  shouldTranscodeAnimated,
} from './image-processing.js';

it('limits sharp before resizing and preserves the original on failure', async () => {
  const input = Buffer.alloc(RESIZE_THRESHOLD_BYTES + 1);
  const timeout = vi.fn(() => {
    throw new Error('resize failed');
  });
  vi.mocked(sharp).mockReturnValueOnce({ timeout } as unknown as ReturnType<typeof sharp>);
  expect(await maybeResizeImage(input, 'image/png')).toBe(input);
  expect(sharp).toHaveBeenCalledWith(input, { limitInputPixels: MAX_IMAGE_PIXELS, pages: 1 });
  expect(timeout).toHaveBeenCalledWith({ seconds: 10 });
});

describe('shouldTranscodeAnimated', () => {
  it('flags image-classified MP4 animation but preserves real videos', () => {
    expect(shouldTranscodeAnimated('video', 'video/mp4', 500_000)).toBe(false);
    expect(shouldTranscodeAnimated('image', 'video/mp4', 500_000)).toBe(true);
  });

  it('flags image/gif regardless of size (WhatsApp ships MP4-as-gif)', () => {
    expect(shouldTranscodeAnimated('image', 'image/gif', 100)).toBe(true);
    expect(shouldTranscodeAnimated('image', 'image/gif', 10_000_000)).toBe(true);
  });

  it('passes through static images', () => {
    expect(shouldTranscodeAnimated('image', 'image/jpeg', 1_000_000)).toBe(false);
    expect(shouldTranscodeAnimated('image', 'image/png', 1_000_000)).toBe(false);
    expect(shouldTranscodeAnimated('image', 'image/webp', 1_000_000)).toBe(false);
  });

  it('passes through audio/file/missing-mime', () => {
    expect(shouldTranscodeAnimated('audio', 'audio/ogg', 50_000)).toBe(false);
    expect(shouldTranscodeAnimated('file', 'application/pdf', 50_000)).toBe(false);
    expect(shouldTranscodeAnimated('image', undefined, 50_000)).toBe(false);
  });

  it('skips zero-byte gifs (corrupt download)', () => {
    expect(shouldTranscodeAnimated('image', 'image/gif', 0)).toBe(false);
  });
});

describe('maybeTranscodeAnimated', () => {
  beforeEach(() => {
    mockState.behavior = 'ok';
    mockState.outputSize = 50_000;
    mockState.calls = [];
    mockState.width = 640;
  });

  afterEach(() => {
    for (const { args } of mockState.calls) expect(fs.existsSync(args.at(-1)!)).toBe(false);
  });

  it('transcodes a video/mp4 buffer to image/gif under budget', async () => {
    mockState.outputSize = 250_000;
    const result = await maybeTranscodeAnimated(Buffer.from('fake-mp4-bytes'), 'video/mp4');
    expect(result.ok).toBe(true);
    expect(result.mimeType).toBe('image/gif');
    expect(result.buffer?.length).toBe(250_000);
    expect(mockState.calls).toHaveLength(2);
    const args = mockState.calls[1].args.join(' ');
    expect(args).toContain('-t 6 -i');
    expect(args).toContain('-frames:v 90');
    expect(args).toMatch(/palettegen/);
    expect(args).toMatch(/paletteuse/);
    expect(args).toMatch(/-t 6/);
    expect(args).toMatch(/-loop 0/);
    expect(args).toMatch(/fps=15/);
  });

  it('drops the output when it exceeds MAX_ANIMATED_GIF_BYTES', async () => {
    mockState.outputSize = MAX_ANIMATED_GIF_BYTES + 1024;
    const result = await maybeTranscodeAnimated(Buffer.from('huge-input'), 'video/mp4');
    expect(result.ok).toBe(false);
    expect(result.buffer).toBeNull();
    expect(result.reason).toBe('output_oversize');
  });

  it('drops the output when ffmpeg writes an empty file', async () => {
    mockState.outputSize = 'empty';
    const result = await maybeTranscodeAnimated(Buffer.from('x'), 'image/gif');
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('output_empty');
  });

  it('drops the output when ffmpeg produces no file', async () => {
    mockState.outputSize = 'omit';
    const result = await maybeTranscodeAnimated(Buffer.from('x'), 'image/gif');
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('ffmpeg_failed');
  });

  it('returns ffmpeg_failed when the binary errors (e.g. not installed)', async () => {
    mockState.behavior = 'throw';
    const result = await maybeTranscodeAnimated(Buffer.from('whatever'), 'image/gif');
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('ffmpeg_failed');
  });

  it('rejects oversized dimensions before invoking the palette filter', async () => {
    mockState.width = 50000;
    expect((await maybeTranscodeAnimated(Buffer.from('x'), 'image/gif')).ok).toBe(false);
    expect(mockState.calls).toHaveLength(1);
  });
});
