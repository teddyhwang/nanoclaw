import { describe, it, expect, beforeEach, afterEach } from 'bun:test';

import { initTestSessionDb, closeSessionDb, getInboundDb } from './mailbox/sqlite/connection.js';
import { getUndeliveredMessages } from './db/messages-out.js';
import { getPendingMessages } from './db/messages-in.js';
import type { MessageInRow } from './db/messages-in.js';
import { MockProvider } from './providers/mock.js';
import { runPollLoop } from './poll-loop.js';
import { isUploadTraceCommand, uploadTrace } from './upload-trace.js';

beforeEach(() => {
  initTestSessionDb();
});

afterEach(() => {
  closeSessionDb();
});

describe('isUploadTraceCommand', () => {
  const make = (text: unknown) => ({ content: JSON.stringify({ text }) }) as MessageInRow;

  it('matches /upload-trace (case-insensitive, with args)', () => {
    expect(isUploadTraceCommand(make('/upload-trace'))).toBe(true);
    expect(isUploadTraceCommand(make('/UPLOAD-TRACE'))).toBe(true);
    expect(isUploadTraceCommand(make('  /upload-trace now '))).toBe(true);
  });

  it('does not match other text or commands', () => {
    expect(isUploadTraceCommand(make('hello'))).toBe(false);
    expect(isUploadTraceCommand(make('/upload'))).toBe(false);
    expect(isUploadTraceCommand(make('/clear'))).toBe(false);
    expect(isUploadTraceCommand({ content: 'not json' } as MessageInRow)).toBe(false);
  });
});

describe('uploadTrace — synthetic Hub responses only', () => {
  const api = 'https://huggingface.co/api/';
  const id = 'example/nanoclaw-traces';
  const endpoint = `datasets/${id}`;
  const metadata = { id, author: 'example', private: true };
  const response = (body: unknown, status = 200) => `${JSON.stringify(body)}\n${status}`;
  const who = response({ name: 'example' });
  const missing = response({}, 404);
  const created = response({ url: `https://huggingface.co/${endpoint}` }, 201);
  const verified = response(metadata);
  const committed = response({ commitOid: 'a'.repeat(40) });
  const diagnostic = 'https://synthetic:marker@invalid.example/metadata?detail=hidden';

  function run(...responses: (string | Error)[]) {
    const events: string[] = [];
    const inputs: (string | undefined)[] = [];
    const message = uploadTrace('mock', {
      locate: () => '/synthetic/trace.jsonl',
      read: () => {
        events.push('read');
        return 'c3ludGhldGlj';
      },
      curl: (args, input) => {
        events.push(args[0].replace(api, ''));
        inputs.push(input);
        const next = responses.shift();
        if (next instanceof Error) throw next;
        return next ?? '';
      },
    });
    expect(message).not.toMatch(/marker|hidden|invalid\.example|metadata/);
    return { message, events, inputs };
  }

  it('reads once and commits only after confirming the existing private dataset', () => {
    const { message, events, inputs } = run(who, verified, committed);
    expect(events).toEqual(['whoami-v2', endpoint, 'read', `${endpoint}/commit/main`]);
    expect(inputs[0]).toBeUndefined();
    expect(inputs[1]).toBeUndefined();
    expect(inputs[2]).toContain('c3ludGhldGlj');
    expect(message).toStartWith('Uploaded');
  });

  it('requests private creation only on 404 and verifies again before reading', () => {
    const { events, inputs } = run(who, missing, created, verified, committed);
    expect(events).toEqual(['whoami-v2', endpoint, 'repos/create', endpoint, 'read', `${endpoint}/commit/main`]);
    expect(inputs.slice(0, 4)).toEqual([
      undefined,
      undefined,
      JSON.stringify({ type: 'dataset', name: 'nanoclaw-traces', private: true }),
      undefined,
    ]);
  });

  it('stops on ambiguous identity without reflecting gateway links or errors', () => {
    for (const reply of [
      response({ secret_url: diagnostic }, 401),
      response({ name: diagnostic }),
      'bad',
      new Error(diagnostic),
    ]) {
      expect(run(reply).events).toEqual(['whoami-v2']);
    }
  });

  it('does not treat failed or ambiguous creation as permission to proceed', () => {
    for (const reply of [
      response({}, 409),
      response({}, 500),
      response({ url: diagnostic }),
      response({ url: `https://huggingface.co/${endpoint}`, private: false }),
      '{}\n200',
      new Error(diagnostic),
    ]) {
      expect(run(who, missing, reply, verified).events).toEqual(['whoami-v2', endpoint, 'repos/create']);
    }
  });

  it('rejects unverified destinations both before and after creation without reading the trace', () => {
    for (const reply of [
      response({ ...metadata, error: diagnostic }),
      response({ ...metadata, private: false }),
      response({ ...metadata, private: 'true' }),
      response({ ...metadata, private: undefined }),
      response({ ...metadata, author: 'other' }),
      response({ ...metadata, author: undefined }),
      response({ ...metadata, id: 'other/nanoclaw-traces' }),
      response({ ...metadata, id: 'example/other' }),
      response(metadata, 302),
      response(metadata, 403),
      response(metadata, 500),
      `${diagnostic}\n200`,
      new Error(diagnostic),
    ]) {
      expect(run(who, reply).events).toEqual(['whoami-v2', endpoint]);
      expect(run(who, missing, created, reply).events).toEqual(['whoami-v2', endpoint, 'repos/create', endpoint]);
    }
  });

  it('does not report success or repeat a commit on ambiguous results', () => {
    for (const reply of [response({}, 302), response({ error: diagnostic }), new Error(diagnostic)]) {
      const { message, events } = run(who, verified, reply);
      expect(message).not.toContain('Uploaded');
      expect(events).toHaveLength(4);
    }
  });
});

describe('poll loop — /upload-trace command', () => {
  it('handles the command in the runner, writes a status, skips query', async () => {
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, content)
         VALUES ('m-upload-trace', 'chat', datetime('now'), 'pending', 'chan-1', 'discord', ?)`,
      )
      .run(JSON.stringify({ text: '/upload-trace' }));

    // If the provider were ever queried it would emit this — asserting its
    // absence proves the runner intercepted /upload-trace instead of the LLM.
    const provider = new MockProvider({}, () => '<message to="discord-test">should not run</message>');
    const controller = new AbortController();
    const loopPromise = runPollLoopWithTimeout(provider, controller.signal, 5000);

    await waitFor(() => getUndeliveredMessages().length > 0, 5000);
    controller.abort();

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    // A status line from uploadTrace() — never the provider's reply.
    const text = JSON.parse(out[0].content).text as string;
    expect(text.length).toBeGreaterThan(0);
    expect(text).not.toBe('should not run');

    // Command message was completed (not left pending).
    expect(getPendingMessages()).toHaveLength(0);

    await loopPromise.catch(() => {});
  });
});

async function runPollLoopWithTimeout(provider: MockProvider, signal: AbortSignal, timeoutMs: number): Promise<void> {
  return Promise.race([
    runPollLoop({ provider, providerName: 'mock', cwd: '/tmp', signal }),
    new Promise<void>((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')));
    }),
    new Promise<void>((_, reject) => setTimeout(() => reject(new Error('timeout')), timeoutMs)),
  ]);
}

async function waitFor(condition: () => boolean, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
