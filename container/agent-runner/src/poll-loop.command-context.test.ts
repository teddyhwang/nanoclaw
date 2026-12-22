/**
 * Runner commands beside other rows: accumulated context never wakes a turn,
 * and the command and the message after it each reply in their own thread.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { getUndeliveredMessages } from './db/messages-out.js';
import { closeSessionDb, getInboundDb, getOutboundDb, initTestSessionDb } from './mailbox/sqlite/connection.js';
import { runPollLoop } from './poll-loop.js';
import { MockProvider } from './providers/mock.js';
import type { AgentQuery, QueryInput } from './providers/types.js';

let seq = 0;
beforeEach(() => {
  seq = 0;
  initTestSessionDb();
  getInboundDb().exec(
    `INSERT INTO destinations (name, display_name, type, channel_type, platform_id)
     VALUES ('main', 'Main', 'channel', 'slack', 'channel-1')`,
  );
});
afterEach(() => closeSessionDb());

function insert(id: string, text: string, threadId: string, trigger: 0 | 1): void {
  seq += 2;
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content)
       VALUES (?, ?, 'chat', ?, 'pending', ?, 'channel-1', 'slack', ?, ?)`,
    )
    .run(id, seq, new Date().toISOString(), trigger, threadId, JSON.stringify({ text, senderId: 'slack:one' }));
}

class RecordingProvider extends MockProvider {
  prompts: string[] = [];
  constructor() {
    super({}, () => '<message to="main">answer</message>');
  }
  query(input: QueryInput): AgentQuery {
    this.prompts.push(input.prompt);
    return super.query(input);
  }
}

function replies(): Array<[string, string | null]> {
  return getUndeliveredMessages()
    .filter((m) => m.kind === 'chat')
    .map((m) => [(JSON.parse(m.content) as { text: string }).text, m.thread_id]);
}

async function run(until: () => boolean): Promise<RecordingProvider> {
  const provider = new RecordingProvider();
  const controller = new AbortController();
  const loop = runPollLoop({
    provider,
    providerContract: { textDelivery: 'mid-turn-complete', commands: { formatting: 'xml' } },
    providerName: 'mock',
    cwd: '/workspace/agent',
    signal: controller.signal,
  });
  try {
    const deadline = Date.now() + 3000;
    while (!until() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 300));
  } finally {
    controller.abort();
    await loop.catch(() => {});
  }
  return provider;
}

describe('a runner command batched with other messages', () => {
  it('starts no turn for accumulated context and leaves it pending', async () => {
    insert('context', 'background note', 'thread-context', 0);
    insert('command', '/clear', 'thread-command', 1);
    const provider = await run(() => replies().length > 0);
    expect(provider.prompts).toHaveLength(0);
    expect(replies().map(([text]) => text)).toEqual(['Session cleared.']);
    expect(getOutboundDb().prepare("SELECT status FROM processing_ack WHERE message_id = 'context'").get()).toBeNull();
  });

  it('replies to the command and to the following message in their own threads', async () => {
    insert('command', '/clear', 'thread-command', 1);
    insert('request', 'a question', 'thread-request', 1);
    await run(() => replies().length >= 2);
    expect(replies().sort()).toEqual([
      ['Session cleared.', 'thread-command'],
      ['answer', 'thread-request'],
    ]);
  });

  it('keeps those threads when the message arrived before the command', async () => {
    insert('request', 'a question', 'thread-request', 1);
    insert('command', '/clear', 'thread-command', 1);
    await run(() => replies().length >= 2);
    expect(replies().sort()).toEqual([
      ['Session cleared.', 'thread-command'],
      ['answer', 'thread-request'],
    ]);
  });
});
