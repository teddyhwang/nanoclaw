import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

// Allow 4K video, high-resolution phone photos and hour-long recordings.
export const MAX_VIDEO_PIXELS = 4096 * 2304;
export const MAX_IMAGE_PIXELS = 50_000_000;
export const MAX_MEDIA_SECONDS = 3600;
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

const inputOptions = ['-protocol_whitelist', 'file', '-max_pixels', String(MAX_VIDEO_PIXELS), '-threads', '2'];

function run(binary: 'ffprobe' | 'ffmpeg', args: string[], timeout: number) {
  return execFileAsync(binary, args, { timeout, killSignal: 'SIGKILL', maxBuffer: 256 * 1024 });
}

// Input-side duration matters for filters (notably palettegen) that buffer
// until EOF. Keep the decoder pixel limit even after a successful probe:
// dimensions and timestamps can change mid-stream.
export async function ffmpeg(input: string, seconds: number, output: string[], seek?: number) {
  return run(
    'ffmpeg',
    [
      '-nostdin',
      '-hide_banner',
      '-nostats',
      '-y',
      ...inputOptions,
      ...(seek === undefined ? [] : ['-ss', seek.toFixed(3)]),
      '-t',
      String(seconds),
      '-i',
      input,
      '-t',
      String(seconds),
      ...output,
    ],
    seek === undefined ? 60_000 : 10_000,
  );
}

interface Stream {
  codec_type?: string;
  width?: number;
  height?: number;
  duration?: string;
}

function duration(value: unknown): number | undefined {
  if (value === undefined || value === 'N/A') return undefined;
  const seconds = typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : NaN;
  if (!(seconds > 0 && seconds <= MAX_MEDIA_SECONDS)) throw new Error('Invalid media duration');
  return seconds;
}

export async function probeMedia(input: string, kind: 'video' | 'animation' | 'audio') {
  const { stdout } = await run(
    'ffprobe',
    [
      '-v',
      'error',
      ...inputOptions,
      '-show_entries',
      'format=duration:stream=codec_type,width,height,duration',
      '-of',
      'json',
      input,
    ],
    5000,
  );
  const { format, streams } = JSON.parse(stdout) as { format?: { duration?: string }; streams?: Stream[] };
  if (!Array.isArray(streams)) throw new Error('Missing streams');
  const required = kind === 'audio' ? 'audio' : 'video';
  if (!streams.some((stream) => stream.codec_type === required)) throw new Error('Missing media track');
  let seconds = duration(format?.duration) ?? 0;
  for (const stream of streams) {
    if (stream.codec_type === 'video') {
      const { width = 0, height = 0 } = stream;
      if (
        !Number.isSafeInteger(width) ||
        !Number.isSafeInteger(height) ||
        width <= 0 ||
        height <= 0 ||
        width * height > MAX_VIDEO_PIXELS
      ) {
        throw new Error('Invalid video dimensions');
      }
    }
    if (stream.codec_type === 'video' || stream.codec_type === 'audio') {
      const trackSeconds = duration(stream.duration);
      if (stream.codec_type === required && trackSeconds) seconds = Math.max(seconds, trackSeconds);
    }
  }
  // Single-frame GIFs can lack timestamps; animation decoding is independently
  // clipped to six seconds on both sides of the filter graph.
  if (!seconds && kind !== 'animation') throw new Error('Missing media duration');
  return { seconds, hasAudio: streams.some((stream) => stream.codec_type === 'audio') };
}
