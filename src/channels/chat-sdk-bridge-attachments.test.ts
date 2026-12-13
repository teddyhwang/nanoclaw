/**
 * Attachment bytes through the real bridge path: fetchData may return
 * Buffer, ArrayBuffer (Telegram since 4.39) or Uint8Array; all must reach
 * the host as base64 of the same bytes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Adapter } from 'chat';

import type { ChannelSetup, InboundMessage } from './adapter.js';
import { log } from '../log.js';
import { createChatSdkBridge, enrichAttachments, rawAttachmentsToSdkAttachments } from './chat-sdk-bridge.js';

vi.mock('../webhook-server.js', () => ({
  registerWebhookAdapter: vi.fn(),
}));

vi.mock('../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

vi.mock('../media/image-processing.js', () => ({
  maybeResizeImage: vi.fn(async (bytes: Buffer) => bytes),
  shouldTranscodeAnimated: vi.fn(() => false),
}));

interface ChatDriver {
  processMessage(adapter: Adapter, threadId: string, message: unknown): Promise<void>;
}

beforeEach(async () => {
  const { initTestDb } = await import('../db/connection.js');
  const { runMigrations } = await import('../db/migrations/index.js');
  await runMigrations(await initTestDb());
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  const { closeDb } = await import('../db/connection.js');
  await closeDb();
});

describe('chat-sdk bridge attachment download', () => {
  const limit = 10 * 1024 * 1024;

  it('bounds raw and forwarded attachment lists together', () => {
    const raw = { filename: 'example', size: 3 };
    const result = rawAttachmentsToSdkAttachments({
      attachments: [raw],
      message_snapshots: [{ message: { attachments: Array(30).fill(raw) } }],
    });
    expect(result).toHaveLength(10);
  });

  it('rejects declared and actual oversize before media processing, without URL retry', async () => {
    const { maybeResizeImage } = await import('../media/image-processing.js');
    const fetchData = vi.fn(async () => Buffer.alloc(limit + 1));
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const image = { type: 'image' as const, mimeType: 'image/png', fetchData, url: 'https://media.invalid/photo' };
    const entries = await enrichAttachments([
      { ...image, size: limit + 1 },
      { ...image, size: 1 },
    ]);
    expect(fetchData).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(maybeResizeImage).not.toHaveBeenCalled();
    expect(entries.map((e) => e.data)).toEqual([undefined, undefined]);
  });

  it('checks transformed media before encoding', async () => {
    const { maybeResizeImage } = await import('../media/image-processing.js');
    vi.mocked(maybeResizeImage).mockResolvedValueOnce(Buffer.alloc(limit + 1));
    const [entry] = await enrichAttachments([
      { type: 'image', size: 5, mimeType: 'image/png', fetchData: async () => Buffer.from('small') },
    ]);
    expect(maybeResizeImage).toHaveBeenCalledOnce();
    expect(entry.data).toBeUndefined();
  });

  it('charges declared and actual bytes against one message budget', async () => {
    const extra = vi.fn(async () => Buffer.from('unexpected'));
    const entries = await enrichAttachments([
      { type: 'file', size: limit, fetchData: async () => Buffer.from('small') },
      { type: 'file', size: 1, fetchData: async () => Buffer.alloc(limit) },
      { type: 'file', size: 1, fetchData: extra },
    ]);
    expect(entries[1].data).toBeDefined();
    expect(extra).not.toHaveBeenCalled();
  });

  it('cancels an oversized URL response by header or streamed bytes and accepts a small stream', async () => {
    const cancel = vi.fn();
    const response = (size: number, headers?: Record<string, string>) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(size));
          },
          cancel,
        }),
        { headers },
      );
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(response(1, { 'content-length': String(limit + 1) }))
      .mockResolvedValueOnce(response(limit + 1, { 'content-length': '1' }))
      .mockResolvedValueOnce(new Response('ok'));
    vi.stubGlobal('fetch', fetch);
    const entries = await enrichAttachments(Array(3).fill({ type: 'file', url: 'https://media.invalid/item' }));
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(entries.map((e) => e.data)).toEqual([undefined, undefined, Buffer.from('ok').toString('base64')]);
  });

  it('drops excess work immediately and releases capacity when downloads finish', async () => {
    let release!: (data: Buffer) => void;
    const wait = new Promise<Buffer>((resolve) => {
      release = resolve;
    });
    const fetchData = vi.fn(() => wait);
    const run = () => enrichAttachments([{ type: 'file', size: 2, fetchData }]);
    const busy = Array.from({ length: 4 }, run);
    try {
      expect((await run())[0].data).toBeUndefined();
      expect(fetchData).toHaveBeenCalledTimes(4);
    } finally {
      release(Buffer.from('ok'));
      await Promise.all(busy);
    }
    expect((await run())[0].data).toBeDefined();
    expect(fetchData).toHaveBeenCalledTimes(5);
  });

  it('returns metadata on timeout but holds slots until late success or rejection', async () => {
    vi.useFakeTimers();
    const late = Array.from({ length: 4 }, () => {
      let resolve!: (data: Buffer) => void;
      let reject!: (error: Error) => void;
      const promise = new Promise<Buffer>((ok, fail) => {
        resolve = ok;
        reject = fail;
      });
      return { promise, resolve, reject };
    });
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const next = vi.fn(async () => Buffer.from('ok'));
    const item = { type: 'file' as const, size: 2, fetchData: next };
    const busy = late.map(({ promise }) =>
      enrichAttachments([{ ...item, url: 'https://media.invalid/file', fetchData: () => promise }, item]),
    );
    await vi.advanceTimersByTimeAsync(30_000);
    const results = await Promise.all(busy);
    expect((await enrichAttachments([item]))[0].data).toBeUndefined();
    expect(next).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    late[0].reject(new Error('late failure'));
    for (const op of late.slice(1)) op.resolve(Buffer.from('ok'));
    await vi.advanceTimersByTimeAsync(0);
    expect(results.flat().every((entry) => entry.data === undefined && !('url' in entry))).toBe(true);
    expect((await enrichAttachments([item]))[0].data).toBe('b2s=');
  });

  it('keeps URLs and provider error details out of diagnostics', async () => {
    const url = 'https://media.invalid/path?test=private';
    const fail = vi.fn().mockRejectedValue(new Error(url));
    vi.stubGlobal('fetch', fail);
    const entries = await enrichAttachments([
      { type: 'image', size: 1, name: url, mimeType: url, url, fetchData: fail },
    ]);
    expect(entries[0].data).toBeUndefined();
    expect(fail).toHaveBeenCalledOnce();
    expect(JSON.stringify(entries)).not.toContain(url);
    const calls = [...vi.mocked(log.warn).mock.calls, ...vi.mocked(log.error).mock.calls];
    expect(calls.length).toBeGreaterThan(0);
    expect(JSON.stringify(calls, (_, v) => (v instanceof Error ? v.message : v))).not.toContain(url);
  });

  it('base64-encodes Buffer, ArrayBuffer and Uint8Array fetchData results', async () => {
    let chat: ChatDriver | null = null;
    const adapter = {
      name: 'telegram',
      initialize: async (c: ChatDriver) => {
        chat = c;
      },
      channelIdFromThreadId: (threadId: string) => threadId.split(':').slice(0, 2).join(':'),
    } as unknown as Adapter;

    const received: InboundMessage[] = [];
    const hostConfig: ChannelSetup = {
      onInbound: (_platformId, _threadId, message) => {
        received.push(message);
      },
      onInboundEvent: () => {},
      onMetadata: () => {},
      onAction: () => {},
    };

    const bridge = createChatSdkBridge({ adapter, supportsThreads: false });
    await bridge.setup(hostConfig);

    const bytes = Buffer.from('telegram attachment');
    const arrayBuffer = new ArrayBuffer(bytes.length);
    new Uint8Array(arrayBuffer).set(bytes);
    const backing = new Uint8Array(bytes.length + 4);
    backing.set(bytes, 2);

    const fetchers: Array<() => Promise<unknown>> = [
      async () => Buffer.from(bytes),
      async () => arrayBuffer,
      async () => backing.subarray(2, 2 + bytes.length),
    ];
    const payload = {
      id: 'msg-att-1',
      text: 'see attached',
      author: { userId: 'U1', userName: 'human', fullName: 'A Human', isBot: false, isMe: false },
    };
    await chat!.processMessage(adapter, 'telegram:C1:T1', {
      ...payload,
      attachments: fetchers.map((fetchData, i) => ({
        type: 'file',
        name: `f${i}`,
        size: bytes.length,
        fetchMetadata: { fileId: `file${i}` },
        fetchData,
      })),
      isMention: false,
      metadata: { dateSent: new Date('2026-01-01T00:00:00.000Z') },
      raw: undefined,
      toJSON: () => ({ ...payload }),
    });

    await bridge.teardown();
    expect(received).toHaveLength(1);
    const attachments = (received[0].content as { attachments: Array<{ data?: string }> }).attachments;
    expect(attachments.map((a) => a.data)).toEqual(Array(3).fill(bytes.toString('base64')));
  });
});
