/**
 * Minimal HTTP server for Chat SDK adapter webhooks.
 *
 * Starts lazily on first adapter registration. Routes requests by path:
 *   /webhook/{adapterName} → chat.webhooks[adapterName](request)
 *   /webhook/{path}        → raw handler from registerWebhookHandler(path, ...)
 *
 * Multiple Chat instances can register adapters — each adapter name maps
 * to its owning Chat instance. Raw routes let modules receive non-Chat-SDK
 * webhooks (GitHub, payment providers, health checks) on the same server
 * without editing this file or opening a second port.
 *
 * Listens on WEBHOOK_HOST (default 127.0.0.1) and WEBHOOK_PORT (default 3000).
 */
import http from 'http';
import { randomUUID } from 'node:crypto';

import type { Chat } from 'chat';

import { getWebhookHost, getWebhookPort } from './config.js';
import { log } from './log.js';

interface WebhookEntry {
  chat: Chat;
  adapterName: string;
}

/** Node-style handler for raw (non-Chat-SDK) webhook routes. */
export type RawWebhookHandler = (req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>;

const routes = new Map<string, WebhookEntry>();
const rawRoutes = new Map<string, RawWebhookHandler>();
let server: http.Server | null = null;
let listenerId: string | null = null;

/** Report only a successfully bound listener owned by this host process. */
export function getWebhookStatus(): { id: string; host: string; port: number; paths: string[] } | null {
  const address = server?.address();
  if (!server?.listening || !address || typeof address === 'string' || !listenerId) return null;
  return {
    id: listenerId,
    host: address.address,
    port: address.port,
    paths: [...new Set([...routes.keys(), ...rawRoutes.keys()])].map((p) => `/webhook/${p}`),
  };
}

export const MAX_WEBHOOK_BODY_BYTES = 4 * 1024 * 1024;

/** Return null on overflow, leaving the socket open long enough to send 413. */
async function readBody(req: http.IncomingMessage): Promise<Buffer<ArrayBuffer> | null> {
  if (Number(req.headers['content-length']) > MAX_WEBHOOK_BODY_BYTES) return null;

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_WEBHOOK_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

/** Raw handlers still receive a readable IncomingMessage with the original bytes. */
function replayRequest(req: http.IncomingMessage, body: Buffer): http.IncomingMessage {
  const replay = new http.IncomingMessage(req.socket);
  replay.method = req.method;
  replay.url = req.url;
  replay.httpVersion = req.httpVersion;
  replay.httpVersionMajor = req.httpVersionMajor;
  replay.httpVersionMinor = req.httpVersionMinor;
  replay.rawHeaders = req.rawHeaders;
  replay.headers = req.headers;
  replay.rawTrailers = req.rawTrailers;
  replay.trailers = req.trailers;
  replay.complete = true;
  replay.push(body);
  replay.push(null);
  return replay;
}

/** Convert Node.js IncomingMessage to a Web API Request. */
function toWebRequest(req: http.IncomingMessage, body: Buffer<ArrayBuffer>): Request {
  const host = req.headers.host || 'localhost';
  const url = `http://${host}${req.url}`;

  const headers: Record<string, string> = {};
  for (const [key, val] of Object.entries(req.headers)) {
    if (typeof val === 'string') headers[key] = val;
    else if (Array.isArray(val)) headers[key] = val.join(', ');
  }

  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  return new Request(url, {
    method: req.method || 'GET',
    headers,
    body: hasBody ? body : undefined,
  });
}

/** Write a Web API Response back to a Node.js ServerResponse. */
async function fromWebResponse(webRes: Response, nodeRes: http.ServerResponse): Promise<void> {
  nodeRes.writeHead(webRes.status, Object.fromEntries(webRes.headers.entries()));
  if (webRes.body) {
    const reader = webRes.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        nodeRes.write(value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  nodeRes.end();
}

/**
 * Register a webhook adapter on the shared server.
 * Starts the server lazily on first call.
 *
 * `routingPath` is the URL segment (`/webhook/<routingPath>`); `adapterName`
 * stays the handler key into `chat.webhooks`. The split lets N instances of
 * one platform (each with its own Chat + signing secret) listen on distinct
 * URLs while dispatching to the same SDK adapter name. Defaulting
 * routingPath to adapterName keeps the historical single-instance route
 * byte-identical. Signature adopted verbatim from PR #2617 (@davekim917's
 * #1804 prototype) so the two changes converge textually.
 */
export function registerWebhookAdapter(chat: Chat, adapterName: string, routingPath: string = adapterName): void {
  routes.set(routingPath, { chat, adapterName });
  ensureServer();
  log.info('Webhook adapter registered', { adapter: adapterName, path: `/webhook/${routingPath}` });
}

/**
 * Register a raw Node-style handler at /webhook/{path} on the shared server.
 *
 * For webhooks that don't flow through a Chat SDK adapter (GitHub, payment
 * providers, health checks): modules register their endpoint here instead of
 * editing this file or standing up a second HTTP server on another port.
 * The handler owns the request/response directly.
 *
 * Starts the server lazily on first call.
 */
export function registerWebhookHandler(path: string, handler: RawWebhookHandler): void {
  rawRoutes.set(path, handler);
  ensureServer();
  log.info('Webhook handler registered', { path: `/webhook/${path}` });
}

function ensureServer(): void {
  if (server) return;

  const host = getWebhookHost();
  const port = getWebhookPort();
  const id = randomUUID();

  const candidate = http.createServer((req, res) => {
    res.setHeader('x-nanoclaw-webhook-id', id);
    void (async () => {
      const url = req.url || '/';

      // Route: /webhook/{adapterName}
      const match = url.match(/^\/webhook\/([^/?]+)/);
      if (!match) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not found');
        return;
      }

      const adapterName = match[1];

      try {
        // Raw routes take priority over Chat SDK adapters.
        const entry = rawRoutes.get(adapterName) ?? routes.get(adapterName);
        if (!entry) {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          res.end('Not found');
          return;
        }

        const body = await readBody(req);
        if (body === null) {
          res.writeHead(413, { 'Content-Type': 'text/plain', Connection: 'close' });
          res.end('Payload Too Large', () => req.socket.destroy());
          return;
        }

        if (typeof entry === 'function') {
          await entry(replayRequest(req, body), res);
          return;
        }

        const webReq = toWebRequest(req, body);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const webhooks = entry.chat.webhooks as Record<string, (r: Request, opts?: any) => Promise<Response>>;
        const handler = webhooks[entry.adapterName];
        const webRes = await handler(webReq, {
          waitUntil: (p: Promise<unknown>) => {
            void p.catch(() => {});
          },
        });
        await fromWebResponse(webRes, res);
      } catch (err) {
        log.error('Webhook handler error', { adapter: adapterName, url: req.url, err });
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end('Internal Server Error');
        }
      }
    })();
  });

  // Keep the candidate as the singleton while listen is pending so concurrent
  // registrations cannot create competing listeners. A failed listen must
  // release that singleton, though, or later registrations can never retry.
  server = candidate;
  listenerId = id;
  candidate.on('error', (err) => {
    if (!candidate.listening && server === candidate) server = null;
    log.error('Webhook server error', { host, port, err });
  });

  candidate.listen(port, host, () => {
    log.info('Webhook server started', { host, port, adapters: [...routes.keys()] });
  });
}

/** Shut down the webhook server. */
export async function stopWebhookServer(): Promise<void> {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
    routes.clear();
    rawRoutes.clear();
    log.info('Webhook server stopped');
  }
}
