/**
 * Guard for the raw-route half of src/webhook-server.ts —
 * registerWebhookHandler + the rawRoutes dispatch branch.
 *
 * Drives the REAL shared HTTP server on an ephemeral WEBHOOK_PORT (no
 * mocking of the routing layer): a registered raw route must dispatch,
 * unknown paths must 404, a throwing handler must surface as 500,
 * raw routes must coexist with Chat SDK adapter routes on the same
 * server, and stopWebhookServer must clear them.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { Chat } from 'chat';

import { allocateFreePort } from './test-utils/free-port.js';
import {
  MAX_WEBHOOK_BODY_BYTES,
  registerWebhookAdapter,
  registerWebhookHandler,
  stopWebhookServer,
} from './webhook-server.js';

let PORT: number;

beforeAll(async () => {
  PORT = await allocateFreePort('127.0.0.1');
  process.env.WEBHOOK_PORT = String(PORT);
  process.env.WEBHOOK_HOST = '127.0.0.1';
});

async function post(path: string, body = '{}'): Promise<globalThis.Response> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetch(`http://127.0.0.1:${PORT}/webhook/${path}`, { method: 'POST', body });
    } catch (err) {
      if (attempt >= 40) throw err;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

afterAll(async () => {
  await stopWebhookServer();
  delete process.env.WEBHOOK_PORT;
  delete process.env.WEBHOOK_HOST;
});

describe('webhook server raw routes', () => {
  it('dispatches a registered raw route to its handler', async () => {
    const methods: string[] = [];
    registerWebhookHandler('ping', (req, res) => {
      methods.push(req.method || '');
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('pong');
    });

    const res = await post('ping');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('pong');
    expect(methods).toEqual(['POST']);
  });

  it('preserves raw bytes, URL and content type for a Node stream handler', async () => {
    const chunks: Buffer[] = [];
    registerWebhookHandler('binary', (req, res) => {
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        res.end(`${req.url} ${req.headers['content-type']}`);
      });
    });
    const bytes = Buffer.from([0, 255, 13, 10, 128]);
    const res = await fetch(`http://127.0.0.1:${PORT}/webhook/binary?q=1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: bytes,
    });
    expect(await res.text()).toBe('/webhook/binary?q=1 application/octet-stream');
    expect(Buffer.concat(chunks)).toEqual(bytes);
  });

  it('rejects chunked overflow before calling a raw handler', async () => {
    const handler = vi.fn((_req, res) => {
      res.end('unexpected');
    });
    registerWebhookHandler('bounded', handler);
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_WEBHOOK_BODY_BYTES));
        controller.enqueue(new Uint8Array(1));
        controller.close();
      },
    });
    const init = { method: 'POST', body, duplex: 'half' } as const;
    const res = await fetch(`http://127.0.0.1:${PORT}/webhook/bounded`, init);
    expect(res.status).toBe(413);
    expect(await res.text()).toBe('Payload Too Large');
    expect(handler).not.toHaveBeenCalled();
  });

  it('returns the same plain 404 for every unknown path', async () => {
    const unknownRoute = await post('nope<script>');
    const outsideWebhook = await fetch(`http://127.0.0.1:${PORT}/admin`, { method: 'POST', body: '{}' });

    for (const res of [unknownRoute, outsideWebhook]) {
      expect(res.status).toBe(404);
      expect(await res.text()).toBe('Not found');
    }
  });

  it('turns a throwing handler into a 500 response', async () => {
    registerWebhookHandler('boom', () => {
      throw new Error('handler exploded');
    });

    const res = await post('boom');
    expect(res.status).toBe(500);
    expect(await res.text()).toBe('Internal Server Error');
  });

  it('coexists with Chat SDK adapter routes on the same server', async () => {
    const handler = vi.fn(async () => new Response('ok-chat', { status: 200 }));
    const chat = { webhooks: { fake: handler } } as unknown as Chat;
    registerWebhookAdapter(chat, 'fake');

    const chatRes = await post('fake');
    expect(chatRes.status).toBe(200);
    expect(await chatRes.text()).toBe('ok-chat');
    expect(handler).toHaveBeenCalledTimes(1);

    // The raw route registered earlier is still live alongside it.
    const rawRes = await post('ping');
    expect(rawRes.status).toBe(200);
  });

  it('clears raw routes on stopWebhookServer', async () => {
    await stopWebhookServer();

    // Restart the server with a fresh route; the old raw routes must be gone.
    registerWebhookHandler('fresh', (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('fresh');
    });

    const stale = await post('ping');
    expect(stale.status).toBe(404);

    const fresh = await post('fresh');
    expect(fresh.status).toBe(200);
    expect(await fresh.text()).toBe('fresh');
  });
});
