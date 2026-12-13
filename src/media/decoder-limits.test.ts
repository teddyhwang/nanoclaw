import { describe, expect, it, vi } from 'vitest';

import { ffmpeg, MAX_MEDIA_SECONDS, MAX_VIDEO_PIXELS, probeMedia } from './decoder-limits.js';

const { exec, fixture } = vi.hoisted(() => {
  const fixture = { stdout: '' };
  const exec = vi.fn(
    (
      _bin: string,
      _args: string[],
      _opts: unknown,
      done: (error: null, result: { stdout: string; stderr: string }) => void,
    ) => {
      done(null, { stdout: fixture.stdout, stderr: '' });
    },
  );
  return { exec, fixture };
});
vi.mock('child_process', () => ({ execFile: exec }));

const video = { codec_type: 'video', width: 4096, height: 2304 };
const audio = { codec_type: 'audio' };

describe('decoder limits', () => {
  it('accepts the duration and pixel boundaries and bounds both subprocesses', async () => {
    fixture.stdout = JSON.stringify({ format: { duration: String(MAX_MEDIA_SECONDS) }, streams: [video, audio] });
    expect(await probeMedia('fixture', 'video')).toEqual({ seconds: MAX_MEDIA_SECONDS, hasAudio: true });
    await ffmpeg('fixture', 6, ['output']);
    await ffmpeg('fixture', 2, ['frame'], 1);
    for (const [, args, options] of exec.mock.calls.slice(-3)) {
      expect(options).toMatchObject({ killSignal: 'SIGKILL', maxBuffer: 256 * 1024 });
      const { timeout } = options as { timeout: number };
      expect(timeout).toBeGreaterThan(0);
      expect(timeout).toBeLessThanOrEqual(60000);
      expect(args.join(' ')).toContain(`-max_pixels ${MAX_VIDEO_PIXELS}`);
    }
    expect(exec.mock.calls.at(-1)![1].join(' ')).toContain('-ss 1.000 -t 2 -i fixture -t 2');
  });

  it.each(['0', '-1', 'NaN', 'Infinity', '12abc', '3600.01', 'N/A', undefined])(
    'rejects invalid duration %s',
    async (duration) => {
      fixture.stdout = JSON.stringify({ format: { duration }, streams: [video, audio] });
      await expect(probeMedia('fixture', 'audio')).rejects.toThrow();
      await expect(probeMedia('fixture', 'video')).rejects.toThrow();
    },
  );

  it('accepts track duration when container duration is absent', async () => {
    fixture.stdout = JSON.stringify({ streams: [{ ...audio, duration: '1.25' }] });
    expect(await probeMedia('fixture', 'audio')).toEqual({ seconds: 1.25, hasAudio: true });
    await expect(probeMedia('fixture', 'video')).rejects.toThrow();
  });

  it.each([
    { ...video, width: 4097 },
    { ...video, height: 0 },
    { ...video, width: 1.5 },
    { ...audio, duration: '3601' },
  ])('checks every track even with a valid container duration: %o', async (stream) => {
    fixture.stdout = JSON.stringify({ format: { duration: '1' }, streams: [video, stream] });
    await expect(probeMedia('fixture', 'video')).rejects.toThrow();
  });
});
