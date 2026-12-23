/**
 * CLI admin transport: a routed line's `to.instance` reaches the router as
 * InboundEvent.instance.
 *
 * What breaks without it: init-first-agent's welcome for a named adapter
 * instance (a second Telegram bot registered as `telegram-mega`) arrives
 * instance-less, the router resolves the DEFAULT instance's row, and the
 * welcome leaves through the wrong bot (or auto-creates an unwired row).
 * Kill condition: delete `instance: to.instance` from the routed InboundEvent
 * in handleLine (or the instance parse in parseAddress) and the first case
 * goes red; drop the `log.warn` on a rejected `to.instance` and the last case
 * goes red.
 *
 * Chat delivery forwards the runner's failureNotice flag so the setup ping
 * can tell a failed run from a real reply. Kill condition: drop the flag from
 * deliver() and the failure-notice case goes red.
 */
import fs from 'fs';
import net from 'net';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { log } from '../log.js';
import type { ChannelAdapter, InboundEvent } from './adapter.js';

vi.mock('../env.js', () => ({ readEnvFile: () => ({}) }));
vi.mock('../log.js', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { FAILURE_NOTICE_FIELD } from './cli.js';
import { getChannelAdapterExact, initChannelAdapters, teardownChannelAdapters } from './channel-registry.js';
import { _resetEnginePathsForTests, setEnginePaths } from '../engine/paths.js';

let nextEvent: ((event: InboundEvent) => void) | null = null;
let nextChat: (() => void) | null = null;

let TEST_DIR: string;
let adapter: ChannelAdapter;

beforeEach(() => {
  TEST_DIR = fs.mkdtempSync('/tmp/cli-test-');
  setEnginePaths({ dataDir: TEST_DIR });
});

async function start() {
  await initChannelAdapters((instance) => {
    adapter = instance;
    return {
      onInbound() {
        nextChat?.();
      },
      onInboundEvent(event) {
        nextEvent?.(event);
      },
      onMetadata() {},
      onAction() {},
    };
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  try {
    await teardownChannelAdapters();
  } finally {
    _resetEnginePathsForTests();
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  }
});

describe('cli channel: socket setup', () => {
  it('publishes a verified private socket at the existing path without changing the parent', async () => {
    fs.chmodSync(TEST_DIR, 0o755);
    await start();
    expect(adapter.isConnected()).toBe(true);
    const sock = path.join(TEST_DIR, 'cli.sock');
    const endpoint = fs.realpathSync(sock);
    const directory = fs.lstatSync(path.dirname(endpoint));
    expect(directory.uid).toBe(process.geteuid!());
    expect(directory.mode & 0o7777).toBe(0o700);
    expect(fs.statSync(sock).isSocket()).toBe(true);
    expect(fs.statSync(sock).mode & 0o7777).toBe(0o600);
    expect(fs.statSync(TEST_DIR).mode & 0o7777).toBe(0o755);
    await adapter.teardown();
    expect(fs.readdirSync(TEST_DIR)).toEqual([]);
  });

  it.each(['throws', 'wrong mode'])('closes the listener and rolls back if chmod %s', async (failure) => {
    const chmod = fs.chmodSync;
    const change = vi.spyOn(fs, 'chmodSync').mockImplementation((file) => {
      if (failure === 'throws') throw new Error('chmod failed');
      chmod(file, 0o700);
    });
    const close = vi.spyOn(net.Server.prototype, 'close');
    await start();
    expect(change).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(adapter.isConnected()).toBe(false);
    expect(getChannelAdapterExact('cli')).toBeUndefined();
    expect(fs.readdirSync(TEST_DIR)).toEqual([]);
  });

  it('refuses a shared writable parent without tightening its mode', async () => {
    fs.chmodSync(TEST_DIR, 0o770);
    await start();
    expect(adapter.isConnected()).toBe(false);
    expect(fs.statSync(TEST_DIR).mode & 0o7777).toBe(0o770);
    expect(fs.readdirSync(TEST_DIR)).toEqual([]);
  });

  it('rejects a non-private socket directory before binding and removes the empty fixture', async () => {
    const mkdir = fs.mkdtempSync;
    vi.spyOn(fs, 'mkdtempSync').mockImplementation((prefix) => {
      const dir = mkdir(prefix);
      fs.chmodSync(dir, 0o755);
      return dir;
    });
    const listen = vi.spyOn(net.Server.prototype, 'listen');
    await start();
    expect(adapter.isConnected()).toBe(false);
    expect(listen).not.toHaveBeenCalled();
    expect(fs.readdirSync(TEST_DIR)).toEqual([]);
  });

  it('leaves a pre-existing entry untouched on setup failure and teardown', async () => {
    const sock = path.join(TEST_DIR, 'cli.sock');
    fs.writeFileSync(sock, 'existing');
    await start();
    expect(adapter.isConnected()).toBe(false);
    await adapter.teardown();
    expect(fs.readdirSync(TEST_DIR)).toEqual(['cli.sock']);
    expect(fs.readFileSync(sock, 'utf8')).toBe('existing');
  });

  async function otherListener(name: string): Promise<net.Server> {
    fs.mkdirSync(path.join(TEST_DIR, name), { mode: 0o700 });
    const server = net.createServer((socket) => socket.end());
    await new Promise<void>((resolve) => server.listen(path.join(TEST_DIR, name, 'b'), resolve));
    fs.renameSync(path.join(TEST_DIR, name, 'b'), path.join(TEST_DIR, name, 's'));
    fs.symlinkSync(`${name}/s`, path.join(TEST_DIR, 'cli.sock'));
    return server;
  }

  it('replaces the link and socket left by an unclean stop', async () => {
    // Closed without teardown: the renamed socket file and the link remain.
    const server = await otherListener('old123');
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await start();
    expect(adapter.isConnected()).toBe(true);
    expect(fs.readlinkSync(path.join(TEST_DIR, 'cli.sock'))).not.toBe('old123/s');
    expect(fs.existsSync(path.join(TEST_DIR, 'old123'))).toBe(false);
  });

  it('leaves a socket another listener is using', async () => {
    const server = await otherListener('live123');
    try {
      await start();
      expect(adapter.isConnected()).toBe(false);
      expect(fs.readlinkSync(path.join(TEST_DIR, 'cli.sock'))).toBe('live123/s');
      expect(fs.readdirSync(TEST_DIR).sort()).toEqual(['cli.sock', 'live123']);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('does not clean up a replacement at the verified socket path', async () => {
    let replacement = '';
    vi.spyOn(fs, 'chmodSync').mockImplementation((file) => {
      replacement = String(file);
      fs.renameSync(replacement, `${replacement}.old`);
      fs.writeFileSync(replacement, 'replacement', { mode: 0o600 });
    });
    await start();
    expect(adapter.isConnected()).toBe(false);
    expect(fs.readFileSync(replacement, 'utf8')).toBe('replacement');
  });
});

/** Write one routed (`to`-bearing) line over the socket; resolve with the event the adapter handed the host. */
function routed(to: Record<string, unknown>): Promise<InboundEvent> {
  return new Promise((resolve, reject) => {
    nextEvent = resolve;
    const socket = net.connect(path.join(TEST_DIR, 'cli.sock'), () => {
      socket.end(JSON.stringify({ text: 'hello', to }) + '\n');
    });
    socket.once('error', reject);
  });
}

describe('cli channel: routed message carries to.instance', () => {
  beforeEach(start);
  const to = { channelType: 'telegram', platformId: 'telegram:42', threadId: null };

  it('stamps a named instance onto the InboundEvent', async () => {
    const event = await routed({ ...to, instance: 'telegram-mega' });
    expect(event).toMatchObject({ channelType: 'telegram', platformId: 'telegram:42', instance: 'telegram-mega' });
  });

  it('leaves instance undefined when the address has none (default instance)', async () => {
    const event = await routed(to);
    expect(event.instance).toBeUndefined();
  });

  it('drops an instance that is not URL-safe and warns so the downgrade is visible', async () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    try {
      const event = await routed({ ...to, instance: 'bad/key' });
      expect(event.instance).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('non-URL-safe to.instance'), { instance: 'bad/key' });
    } finally {
      warn.mockRestore();
    }
  });
});

/** Connect a chat client, deliver one outbound content object, resolve with the line the client reads. */
async function deliverToChat(content: Record<string, unknown>): Promise<Record<string, unknown>> {
  const socket = net.connect(path.join(TEST_DIR, 'cli.sock'));
  const line = new Promise<Record<string, unknown>>((resolve, reject) => {
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const idx = buffer.indexOf('\n');
      if (idx < 0) return;
      const raw = buffer.slice(0, idx);
      Promise.resolve()
        .then(() => JSON.parse(raw))
        .then(resolve, reject);
    });
    socket.once('error', reject);
    socket.once('close', () => reject(new Error('socket closed before a line arrived')));
  });
  const inbound = new Promise<void>((resolve) => {
    nextChat = resolve;
    socket.write(JSON.stringify({ text: 'ping' }) + '\n');
  });
  // A socket failure before the inbound callback rejects here instead of hanging.
  await Promise.race([inbound, line.then(() => undefined)]);
  await getChannelAdapterExact('cli')!.deliver('local', null, { kind: 'chat', content });
  const received = await line;
  socket.end();
  return received;
}

describe('cli channel: chat delivery', () => {
  beforeEach(start);
  it('forwards the failureNotice flag on a runner failure notice', async () => {
    const line = await deliverToChat({
      text: "Sorry, something went wrong and I couldn't answer. Whoever runs this NanoClaw can look into it using the logs: https://docs.nanoclaw.dev/operate/troubleshooting#start-here",
      failureNotice: true,
    });
    expect(line).toEqual({
      text: "Sorry, something went wrong and I couldn't answer. Whoever runs this NanoClaw can look into it using the logs: https://docs.nanoclaw.dev/operate/troubleshooting#start-here",
      failureNotice: true,
    });
  });

  it('sends a normal reply without the flag', async () => {
    expect(await deliverToChat({ text: 'pong' })).toEqual({ text: 'pong' });
  });
});

// The runner can't share host modules, so its notice constants have copies here,
// in the chat client and in setup; one test keeps them in sync.
describe('runner notice constants', () => {
  it('match their host copies', () => {
    const read = (file: string) => fs.readFileSync(path.join(process.cwd(), file), 'utf-8');
    const runner = read('container/agent-runner/src/formatter.ts');
    expect(runner.match(/const FAILURE_NOTICE_FIELD = '([^']+)'/)?.[1]).toBe(FAILURE_NOTICE_FIELD);
    expect(read('scripts/chat.ts').match(/const FAILURE_NOTICE_FIELD = '([^']+)'/)?.[1]).toBe(FAILURE_NOTICE_FIELD);
    const notice = /const GENERIC_FAILURE_NOTICE =\s*"([^"]+)";/;
    expect(runner.match(notice)?.[1]).toBeTruthy();
    expect(read('setup/lib/agent-ping.ts').match(notice)?.[1]).toBe(runner.match(notice)?.[1]);
  });
});
