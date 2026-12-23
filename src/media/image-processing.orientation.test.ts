import sharp from 'sharp';
import { expect, it } from 'vitest';

import { maybeResizeImage, RESIZE_THRESHOLD_BYTES } from './image-processing.js';

const RED = [255, 0, 0];
const GREEN = [0, 255, 0];
const BLUE = [0, 0, 255];
const YELLOW = [255, 255, 0];
const [R, G, B, Y] = ['R', 'G', 'B', 'Y'];

// Stored pixels are red, green / blue, yellow. This is how each orientation is viewed.
const VIEWED: Record<number, string> = {
  1: R + G + B + Y,
  2: G + R + Y + B,
  3: Y + B + G + R,
  4: B + Y + R + G,
  5: R + B + G + Y,
  6: B + R + Y + G,
  7: Y + G + B + R,
  8: G + Y + R + B,
};

const WIDTH = 1200;
const HEIGHT = 800;

function quadrants(): Buffer {
  const raw = Buffer.alloc(WIDTH * HEIGHT * 3);
  for (let y = 0; y < HEIGHT; y++)
    for (let x = 0; x < WIDTH; x++) {
      const row = y < HEIGHT / 2 ? [RED, GREEN] : [BLUE, YELLOW];
      raw.set(row[x < WIDTH / 2 ? 0 : 1], (y * WIDTH + x) * 3);
    }
  return raw;
}

async function corners(image: Buffer): Promise<string> {
  const { data, info } = await sharp(image).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return [
    [0.25, 0.25],
    [0.75, 0.25],
    [0.25, 0.75],
    [0.75, 0.75],
  ]
    .map(([fx, fy]) => {
      const i = (Math.floor(info.height * fy) * info.width + Math.floor(info.width * fx)) * 3;
      const [r, g, b] = data.subarray(i, i + 3);
      return r > 180 && g > 180 ? Y : r > 180 ? R : g > 180 ? G : b > 180 ? B : '?';
    })
    .join('');
}

it.each(['jpeg', 'png', 'webp'] as const)('keeps a large %s upright in every EXIF orientation', async (format) => {
  const raw = quadrants();
  for (let orientation = 1; orientation <= 8; orientation++) {
    const source = sharp(raw, { raw: { width: WIDTH, height: HEIGHT, channels: 3 } }).withMetadata({ orientation });
    const image = await source.toFormat(format).toBuffer();
    // Trailing bytes are ignored by decoders and push the file over the threshold.
    const large = Buffer.concat([image, Buffer.alloc(RESIZE_THRESHOLD_BYTES)]);
    const resized = await maybeResizeImage(large, `image/${format}`);
    const meta = await sharp(resized).metadata();

    expect(meta.format).toBe('jpeg');
    expect(await corners(resized)).toBe(VIEWED[orientation]);
    expect([meta.width, meta.height]).toEqual(orientation < 5 ? [1024, 683] : [683, 1024]);
    expect(await maybeResizeImage(image, `image/${format}`)).toBe(image);
  }
});
