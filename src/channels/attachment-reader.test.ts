import { afterEach, describe, expect, it, vi } from 'vitest';

import { readAttachment } from './attachment-reader.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('attachment reader', () => {
  it('skips missing, invalid and over-budget SDK sizes without trying an untrusted URL', async () => {
    const fetchData = vi.fn(async () => Buffer.from('ok'));
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    for (const size of [undefined, 0, -1, NaN, Infinity, 0.5, 11, Number.MAX_SAFE_INTEGER + 1]) {
      const att = { type: 'file' as const, size, url: 'https://media.invalid/file', fetchData };
      expect(await readAttachment(att, 10, () => true)).toBeNull();
    }
    expect(fetchData).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('prefers a bounded Discord attachment stream, without redirect or SDK retry', async () => {
    const fetchData = vi.fn(async () => Buffer.from('unused'));
    const fetch = vi.fn().mockResolvedValueOnce(new Response('ok')).mockResolvedValueOnce(new Response('too large'));
    vi.stubGlobal('fetch', fetch);
    const url = 'https://cdn.discordapp.com/attachments/1/2/file';
    const att = { type: 'file' as const, url, fetchData };
    const account = (size: number) => size <= 2;
    expect(await readAttachment(att, 2, account)).toEqual(Buffer.from('ok'));
    expect(await readAttachment(att, 2, account)).toBeNull();
    expect(fetch).toHaveBeenCalledWith(url, expect.objectContaining({ redirect: 'error' }));
    expect(fetchData).not.toHaveBeenCalled();
  });

  it('does not substitute lookalike or private URLs for an authenticated SDK call', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    for (const url of [
      'https://cdn.discordapp.com.invalid/attachments/1/2/file',
      'http://cdn.discordapp.com/attachments/1/2/file',
      'https://cdn.discordapp.com/private/file',
      'https://media.invalid/file',
    ]) {
      const fetchData = vi.fn(async () => Buffer.from('ok'));
      const att = { type: 'file' as const, size: 2, url, fetchData };
      expect(await readAttachment(att, 2, () => true)).toEqual(Buffer.from('ok'));
      expect(fetchData).toHaveBeenCalledOnce();
    }
    expect(fetch).not.toHaveBeenCalled();
  });
});
