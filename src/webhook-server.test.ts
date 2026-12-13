/**
 * Webhook server route/handler split tests.
 *
 * The route key (URL segment, `/webhook/<routingPath>`) and the handler key
 * (`chat.webhooks[adapterName]`) are independent: a named adapter instance
 * registers its own Chat under its own URL while dispatching to the same
 * SDK adapter name. The 2-arg default keeps the historical single-instance
 * route byte-identical. Use an ephemeral loopback listener.
 */
import { once } from 'node:events';
import http from 'node:http';

import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import type { Chat } from 'chat';

import { allocateFreePort } from './test-utils/free-port.js';
import {
  getWebhookStatus,
  MAX_WEBHOOK_BODY_BYTES,
  registerWebhookAdapter,
  stopWebhookServer,
} from './webhook-server.js';

let PORT: number;

/** Minimal Chat stand-in: only `webhooks` is touched by the server. */
function stubChat(tag: string, adapterName = 'slack'): { chat: Chat; calls: string[] } {
  const calls: string[] = [];
  const chat = {
    webhooks: {
      [adapterName]: async (req: Request) => {
        calls.push(await req.text());
        return new Response(JSON.stringify({ via: tag }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    },
  } as unknown as Chat;
  return { chat, calls };
}

async function post(path: string, body: string): Promise<Response> {
  // The server starts listening asynchronously after registration — retry
  // briefly on connection refusal instead of sleeping a fixed amount.
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetch(`http://127.0.0.1:${PORT}${path}`, { method: 'POST', body });
    } catch (err) {
      if (attempt >= 20) throw err;
      await new Promise((r) => setTimeout(r, 25));
    }
  }
}

beforeEach(async () => {
  PORT = await allocateFreePort('127.0.0.1');
  process.env.WEBHOOK_PORT = String(PORT);
  process.env.WEBHOOK_HOST = '127.0.0.1';
});

afterEach(async () => {
  await stopWebhookServer();
  delete process.env.WEBHOOK_PORT;
  delete process.env.WEBHOOK_HOST;
});

describe('registerWebhookAdapter — route/handler split', () => {
  it('2-arg default: /webhook/<adapterName> dispatches to chat.webhooks[adapterName]', async () => {
    const { chat, calls } = stubChat('default');
    registerWebhookAdapter(chat, 'slack');

    const res = await post('/webhook/slack', 'payload-default');
    expect(res.status).toBe(200);
    expect(getWebhookStatus()).toEqual({
      id: res.headers.get('x-nanoclaw-webhook-id'),
      host: '127.0.0.1',
      port: PORT,
      paths: ['/webhook/slack'],
    });
    expect(await res.json()).toEqual({ via: 'default' });
    expect(calls).toEqual(['payload-default']);
  });

  it('3-arg: routes by routingPath, dispatches by adapterName; the bare route stays unregistered', async () => {
    const { chat, calls } = stubChat('tester');
    registerWebhookAdapter(chat, 'slack', 'slack-tester');

    const res = await post('/webhook/slack-tester', 'payload-tester');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ via: 'tester' });
    expect(calls).toEqual(['payload-tester']);

    // Only the routed entry exists — /webhook/slack must 404, not leak into
    // the named instance's Chat.
    const miss = await post('/webhook/slack', 'stray');
    expect(miss.status).toBe(404);
    expect(calls).toEqual(['payload-tester']);
  });

  it('two same-adapterName registrations under distinct paths hit their own Chat instances', async () => {
    const worker = stubChat('worker');
    const tester = stubChat('tester');
    registerWebhookAdapter(worker.chat, 'slack');
    registerWebhookAdapter(tester.chat, 'slack', 'slack-tester');

    const r1 = await post('/webhook/slack', 'to-worker');
    const r2 = await post('/webhook/slack-tester', 'to-tester');
    expect(await r1.json()).toEqual({ via: 'worker' });
    expect(await r2.json()).toEqual({ via: 'tester' });
    expect(worker.calls).toEqual(['to-worker']);
    expect(tester.calls).toEqual(['to-tester']);
  });

  it('preserves a UTF-8 body exactly at the byte limit', async () => {
    const { chat, calls } = stubChat('limit');
    registerWebhookAdapter(chat, 'slack');
    const body = 'é'.repeat(MAX_WEBHOOK_BODY_BYTES / 2);
    const res = await post('/webhook/slack', body);
    expect(res.status).toBe(200);
    expect(calls).toEqual([body]);
  });

  it.each(['declared', 'chunked'])('rejects %s overflow before upload ends or dispatch starts', async (mode) => {
    const { chat, calls } = stubChat('limit');
    registerWebhookAdapter(chat, 'slack');
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const headers =
        mode === 'declared' ? { 'Content-Length': MAX_WEBHOOK_BODY_BYTES + 1 } : { 'Transfer-Encoding': 'chunked' };
      const req = http.request(
        { host: '127.0.0.1', port: PORT, method: 'POST', path: '/webhook/slack', headers },
        resolve,
      );
      req.on('error', reject);
      req.setTimeout(2000, () => req.destroy(new Error('Expected early rejection')));
      req.flushHeaders();
      if (mode === 'chunked') {
        req.write(Buffer.alloc(MAX_WEBHOOK_BODY_BYTES));
        req.write('x');
      }
    });
    const closed = once(response.socket, 'close');
    response.resume();
    await closed;
    expect(response.statusCode).toBe(413);
    expect(response.headers.connection).toBe('close');
    expect(calls).toEqual([]);
    expect((await post('/webhook/slack', 'next')).status).toBe(200);
    expect(calls).toEqual(['next']);
  });

  it('unregistered path 404s', async () => {
    const { chat } = stubChat('only');
    registerWebhookAdapter(chat, 'slack');
    const res = await post('/webhook/nope', 'x');
    expect(res.status).toBe(404);
  });
});
