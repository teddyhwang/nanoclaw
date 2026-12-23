/**
 * CLI channel — talk to your agent from a local terminal via Unix socket.
 *
 * Always-on, zero-credentials channel that ships with main. The daemon
 * listens on `data/cli.sock`; the `scripts/chat.ts` client connects, writes
 * a JSON line per message, reads JSON lines back. The channel plumbs into
 * the normal router/delivery path like any other adapter — `/clear` and
 * other session-level commands work identically.
 *
 * Wire format: one JSON object per line.
 *
 *   Client → server:
 *     { "text": "user message" }                          # default — talk to cli/local
 *     { "text": "...", "to": {"channelType": "discord",
 *                             "platformId": "discord:@me:149...",
 *                             "threadId": null,
 *                             "instance": "discord"} }    # route to a specific mg
 *                                                         # (instance optional; default = channelType)
 *     { "text": "...", "to": {...}, "reply_to": {...} }   # + redirect replies
 *   Server → client:
 *     { "text": "agent reply" }
 *     { "text": "...", "failureNotice": true }            # the agent run failed
 *
 * The `to` and `reply_to` addressing is how admin transports (the bootstrap
 * script) inject messages targeting any wired channel. `reply_to` is a
 * router-layer concept — agents cannot set it; it is carried only on
 * inbound events from CLI clients that hold operator privilege (the socket
 * is chmod 0600, so "connected to this socket" ≈ "is the owner").
 *
 * Single-client chat semantics: one connected terminal at a time. A second
 * "chat" connection closes the first with a "superseded" notice. Admin
 * route-opcode connections (`to` set) are one-shot and do NOT evict an
 * active chat client.
 *
 * deliver() silently no-ops when no client is connected. The outbound row
 * is already in outbound.db, so the message isn't lost — it just doesn't
 * reach this run's terminal. Reconnect to see subsequent replies.
 */
import fs from 'fs';
import net from 'net';
import path from 'path';

import { getEnginePaths } from '../engine/paths.js';
import { log } from '../log.js';
import type {
  ChannelAdapter,
  ChannelDefaults,
  ChannelSetup,
  DeliveryAddress,
  InboundEvent,
  OutboundMessage,
} from './adapter.js';
import { INSTANCE_KEY_RE, registerChannelAdapter } from './channel-registry.js';

const PLATFORM_ID = 'local';

// Copy of the runner's FAILURE_NOTICE_FIELD (container/agent-runner/src/formatter.ts);
// cli.test.ts pins it to that and to scripts/chat.ts so a rename fails a test.
export const FAILURE_NOTICE_FIELD = 'failureNotice';

/**
 * Terminal transport: every line the operator types is for the agent
 * (pattern '.'), the socket is owner-only so senders are trusted ('public'),
 * there is no thread or mention concept. Matches what
 * scripts/init-cli-agent.ts has always created.
 */
const CLI_DEFAULTS: ChannelDefaults = {
  dm: { engageMode: 'pattern', engagePattern: '.', threads: false, unknownSenderPolicy: 'public' },
  group: { engageMode: 'pattern', engagePattern: '.', threads: false, unknownSenderPolicy: 'public' },
  mentions: 'never',
};

function sameFile(a: fs.Stats, b: fs.Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.uid === b.uid && (a.mode & 0o170000) === (b.mode & 0o170000);
}

function removeOwned(file: string, created: fs.Stats): void {
  try {
    const current = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!current || !sameFile(created, current)) return;
    if (created.isDirectory()) fs.rmdirSync(file);
    else fs.unlinkSync(file);
  } catch (err) {
    log.warn('Failed to clean up CLI socket resource', { file, err });
  }
}

/**
 * Remove a socket (or link to one) left behind by an unclean stop. Only our own
 * entry that refuses a connection goes: a listening socket and any other kind
 * of file stay, so publishing over them still fails.
 */
async function removeStaleEndpoint(dataDir: string, sock: string, uid: number): Promise<void> {
  const entry = fs.lstatSync(sock, { throwIfNoEntry: false });
  if (!entry || entry.uid !== uid || !(entry.isSymbolicLink() || entry.isSocket())) return;
  const dead = await new Promise<boolean>((resolve) => {
    // Sends nothing, so a live listener keeps its current chat client.
    const probe = net.connect(sock);
    probe.once('connect', () => {
      probe.destroy();
      resolve(false);
    });
    probe.once('error', (err: NodeJS.ErrnoException) => resolve(err.code === 'ECONNREFUSED' || err.code === 'ENOENT'));
  });
  if (!dead) return;
  const target = entry.isSymbolicLink() ? fs.readlinkSync(sock) : '';
  removeOwned(sock, entry);
  log.info('Removed stale CLI socket', { sock });
  // Our own publication shape is <private dir>/s: drop that leftover too.
  if (!/^[A-Za-z0-9]+\/s$/.test(target)) return;
  const endpoint = path.join(dataDir, target);
  const directory = fs.lstatSync(path.dirname(endpoint), { throwIfNoEntry: false });
  if (!directory?.isDirectory() || directory.uid !== uid) return;
  const socket = fs.lstatSync(endpoint, { throwIfNoEntry: false });
  if (socket?.isSocket()) removeOwned(endpoint, socket);
  removeOwned(path.dirname(endpoint), directory);
}

async function closeServer(server: net.Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function createAdapter(): ChannelAdapter {
  let shutdown: (() => Promise<void>) | null = null;
  let client: net.Socket | null = null;

  const adapter: ChannelAdapter = {
    name: 'cli',
    channelType: 'cli',
    supportsThreads: false,
    defaults: CLI_DEFAULTS,

    async setup(config: ChannelSetup): Promise<void> {
      const uid = process.geteuid?.();
      const { dataDir } = getEnginePaths();
      const sock = path.join(dataDir, 'cli.sock');
      const parent = fs.statSync(dataDir);
      if (uid === undefined || parent.uid !== uid || (parent.mode & 0o022) !== 0) {
        throw new Error('CLI socket requires an owner-controlled data directory');
      }

      // Directory traversal protects the endpoint even where socket mode is
      // ignored. Keep the bind path as short as the original cli.sock path.
      let ready = false;
      const server = net.createServer((socket) => {
        if (!ready) return socket.destroy();
        handleConnection(socket, config);
      });
      const dir = fs.mkdtempSync(path.join(dataDir, path.sep));
      const directory = fs.lstatSync(dir);
      if (!directory.isDirectory() || directory.uid !== uid) throw new Error('Unexpected CLI directory owner or type');
      const bindPath = path.join(dir, 'b');
      const endpoint = path.join(dir, 's');
      let bound: fs.Stats | undefined;
      let link: fs.Stats | undefined;
      const cleanup = async () => {
        ready = false;
        await closeServer(server);
        if (link) removeOwned(sock, link);
        if (bound) removeOwned(endpoint, bound);
        removeOwned(dir, directory);
      };
      try {
        if ((directory.mode & 0o7777) !== 0o700) throw new Error('CLI socket requires a private 0700 directory');
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(bindPath, resolve);
        });
        const initial = fs.lstatSync(bindPath);
        if (!initial.isSocket() || initial.uid !== uid) throw new Error('Unexpected CLI socket owner or type');
        // libuv unlinks its original bind path on close. Move the socket
        // before publication so a replacement is never removed by close().
        fs.renameSync(bindPath, endpoint);
        bound = initial;
        fs.chmodSync(endpoint, 0o600);
        const currentDir = fs.lstatSync(dir);
        if (!sameFile(directory, currentDir) || (currentDir.mode & 0o7777) !== 0o700) {
          throw new Error('Could not verify private CLI socket directory');
        }
        const verified = fs.lstatSync(endpoint);
        if (!verified.isSocket() || !sameFile(initial, verified) || (verified.mode & 0o7777) !== 0o600) {
          throw new Error('Could not verify owner-only CLI socket mode 0600');
        }
        // Publish only after verification. Only a dead leftover is removed:
        // a socket another process is listening on is left alone.
        await removeStaleEndpoint(dataDir, sock, uid);
        const target = path.relative(dataDir, endpoint);
        fs.symlinkSync(target, sock);
        const published = fs.lstatSync(sock);
        if (!published.isSymbolicLink() || published.uid !== uid || fs.readlinkSync(sock) !== target) {
          throw new Error('Could not verify CLI socket link');
        }
        link = published;
        log.info('CLI channel listening', { sock });
        ready = true;
        shutdown = cleanup;
      } catch (err) {
        await cleanup();
        throw err;
      }
    },

    async teardown(): Promise<void> {
      if (client) {
        try {
          client.end();
        } catch {
          // swallow — teardown is best-effort
        }
        client = null;
      }
      const stop = shutdown;
      shutdown = null;
      await stop?.();
    },

    isConnected(): boolean {
      return shutdown !== null;
    },

    async deliver(platformId, _threadId, message: OutboundMessage): Promise<string | undefined> {
      if (platformId !== PLATFORM_ID) return undefined;
      if (!client) {
        // No live terminal — outbound row is already persisted, so this
        // isn't a data loss. User will see it on the next connect cycle
        // (or never, if we don't add scroll-back). Not worth throwing.
        return undefined;
      }
      const text = extractText(message);
      if (text === null) return undefined;
      // Forward the runner's failure flag so clients (the setup ping) can tell
      // a failed run from a real reply without matching notice text.
      const failureNotice = isFailureNotice(message) || undefined;
      try {
        client.write(JSON.stringify({ text, [FAILURE_NOTICE_FIELD]: failureNotice }) + '\n');
      } catch (err) {
        log.warn('Failed to write to CLI client', { err });
      }
      return undefined;
    },
  };

  function handleConnection(socket: net.Socket, config: ChannelSetup): void {
    // Defer the chat-slot swap until we see the first line — if it turns out
    // to be a routed (`to`-bearing) one-shot, we leave the existing chat
    // client in place. Only plain chat connections participate in supersede.
    let claimedChatSlot = false;

    const claimChatSlot = () => {
      if (claimedChatSlot) return;
      claimedChatSlot = true;
      if (client && client !== socket) {
        try {
          client.write(JSON.stringify({ text: '[superseded by a newer client]' }) + '\n');
          client.end();
        } catch {
          // swallow
        }
      }
      client = socket;
      log.info('CLI client connected');
    };

    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let idx: number;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        void handleLine(line, config, claimChatSlot);
      }
    });

    socket.on('close', () => {
      if (client === socket) client = null;
      if (claimedChatSlot) log.info('CLI client disconnected');
    });

    socket.on('error', (err) => {
      log.warn('CLI client socket error', { err });
    });
  }

  async function handleLine(line: string, config: ChannelSetup, claimChatSlot: () => void): Promise<void> {
    let payload: {
      text?: unknown;
      to?: unknown;
      reply_to?: unknown;
      sender?: unknown;
      senderId?: unknown;
    };
    try {
      payload = JSON.parse(line);
    } catch (_err) {
      log.warn('CLI: ignoring non-JSON line from client', { line });
      return;
    }
    if (typeof payload.text !== 'string' || payload.text.length === 0) return;

    const to = parseAddress(payload.to);
    const replyTo = parseAddress(payload.reply_to);

    if (to) {
      // Routed message — admin transport. Build a full InboundEvent targeting
      // `to`'s channel/platform, and let `reply_to` (if any) redirect replies.
      // Does NOT claim the chat slot, so an active terminal chat isn't evicted.
      const event: InboundEvent = {
        channelType: to.channelType,
        instance: to.instance,
        platformId: to.platformId,
        threadId: to.threadId,
        message: {
          id: `cli-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          kind: 'chat',
          timestamp: new Date().toISOString(),
          content: JSON.stringify({
            text: payload.text,
            sender: typeof payload.sender === 'string' ? payload.sender : 'cli',
            senderId: typeof payload.senderId === 'string' ? payload.senderId : `cli:${PLATFORM_ID}`,
          }),
        },
        replyTo: replyTo ?? undefined,
      };
      try {
        await config.onInboundEvent(event);
      } catch (err) {
        log.error('CLI: onInboundEvent threw', { err });
      }
      return;
    }

    // Plain chat — claim the slot (evicting any prior client) and route via
    // the standard onInbound path (adapter injects its own channelType).
    claimChatSlot();
    try {
      await config.onInbound(PLATFORM_ID, null, {
        id: `cli-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        kind: 'chat',
        timestamp: new Date().toISOString(),
        content: {
          text: payload.text,
          sender: 'cli',
          senderId: `cli:${PLATFORM_ID}`,
        },
      });
    } catch (err) {
      log.error('CLI: onInbound threw', { err });
    }
  }

  function parseAddress(raw: unknown): (DeliveryAddress & { instance?: string }) | null {
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as Record<string, unknown>;
    if (typeof obj.channelType !== 'string' || typeof obj.platformId !== 'string') return null;
    const threadId =
      obj.threadId === null || obj.threadId === undefined
        ? null
        : typeof obj.threadId === 'string'
          ? obj.threadId
          : null;
    // Anything that is not a registry key resolves as the default instance;
    // fail closed, but loudly, so a typo in `to.instance` is visible in the log.
    let instance: string | undefined;
    if (typeof obj.instance === 'string') {
      if (INSTANCE_KEY_RE.test(obj.instance)) {
        instance = obj.instance;
      } else {
        log.warn('CLI: ignoring non-URL-safe to.instance, routing to the default instance', { instance: obj.instance });
      }
    }
    return {
      channelType: obj.channelType,
      platformId: obj.platformId,
      threadId,
      instance,
    };
  }

  return adapter;
}

function extractText(message: OutboundMessage): string | null {
  const content = message.content as Record<string, unknown> | string | undefined;
  if (typeof content === 'string') return content;
  if (content && typeof content === 'object' && typeof content.text === 'string') {
    return content.text;
  }
  return null;
}

function isFailureNotice(message: OutboundMessage): boolean {
  const content = message.content as Record<string, unknown> | undefined;
  return typeof content === 'object' && content !== null && content[FAILURE_NOTICE_FIELD] === true;
}

registerChannelAdapter('cli', { factory: createAdapter, defaults: CLI_DEFAULTS });
