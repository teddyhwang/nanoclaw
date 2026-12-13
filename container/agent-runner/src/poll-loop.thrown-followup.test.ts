import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import { getPendingMessages, markProcessing } from './db/messages-in.js';
import { getUndeliveredMessages } from './db/messages-out.js';
import { getCurrentReplyRoute, getContinuation, setContinuation } from './db/session-state.js';
import { getAgentMailbox } from './mailbox/index.js';
import { closeSessionDb, getInboundDb, getOutboundDb, initTestSessionDb } from './mailbox/sqlite/connection.js';
import { FAILED_TURN_KEY, type FailedTurnRecord } from './failed-turn-notice.js';
import { processQuery, runPollLoop } from './poll-loop.js';
import type { AgentProvider, ProviderEvent, ProviderExchange } from './providers/types.js';
import { extractRouting, formatMessages, GENERIC_FAILURE_NOTICE } from './formatter.js';

const CONTRACT = { textDelivery: 'mid-turn-complete', commands: { formatting: 'xml' } } as const;
const DIAGNOSTIC = 'Private native provider diagnostic';
const NOTICE = GENERIC_FAILURE_NOTICE;

function insertMessage(id: string, threadId: string, kind = 'chat', text = id, senderId = 'slack:one'): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in
       (id, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content)
       VALUES (?, ?, ?, 'pending', 1, 'channel-1', 'slack', ?, ?)`,
    )
    .run(id, kind, new Date().toISOString(), threadId, JSON.stringify({ text, prompt: text, senderId }));
}

function insertAgentMessage(id: string, content: object): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in
       (id, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content)
       VALUES (?, 'chat', ?, 'pending', 1, 'ag-a', 'agent', NULL, ?)`,
    )
    .run(id, new Date().toISOString(), JSON.stringify(content));
}

/** Remembered unfinished requests per thread (next-turn reminder markers). */
function rememberedByThread(): Record<string, string> {
  const raw = getAgentMailbox().operations.getState(FAILED_TURN_KEY)?.value;
  const records = raw ? (JSON.parse(raw) as FailedTurnRecord[]) : [];
  return Object.fromEntries(records.map((r) => [r.threadId ?? '', r.excerpt]));
}

function visibleRows() {
  return getUndeliveredMessages().filter((row) => row.kind === 'chat');
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2500;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for provider progress');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

beforeEach(() => {
  initTestSessionDb();
  getInboundDb().exec(
    `INSERT INTO destinations (name, display_name, type, channel_type, platform_id)
     VALUES ('main', 'Main', 'channel', 'slack', 'channel-1')`,
  );
});
afterEach(() => closeSessionDb());

async function runFailure(
  events: (pushes: string[], controller: AbortController) => AsyncGenerator<ProviderEvent>,
  initialKind = 'chat',
  pressureRotationTokens?: number,
) {
  const prompts: string[] = [];
  insertMessage('request-a', 'thread-a', initialKind);
  setContinuation('mock', 'previous-session');
  const controller = new AbortController();
  const pushes: string[] = [];
  const exchanges: ProviderExchange[] = [];
  let recovered: unknown;
  const provider: AgentProvider = {
    registerMemorySessionHook: () => {},
    ...(pressureRotationTokens === undefined ? {} : { pressureRotationTokens: () => pressureRotationTokens }),
    isSessionInvalid: (error) => {
      recovered = error;
      return true;
    },
    onExchangeComplete: (exchange) => {
      exchanges.push(exchange);
      if (exchange.status === 'error') controller.abort();
    },
    query: ({ prompt }) => {
      prompts.push(prompt);
      return {
        events: events(pushes, controller),
        push: (text) => pushes.push(text),
        end: () => {},
        abort: () => {},
      };
    },
  };
  await runPollLoop({
    provider,
    providerContract: CONTRACT,
    providerName: 'mock',
    cwd: '/workspace/agent',
    signal: controller.signal,
  });
  expect(recovered).toBeInstanceOf(Error);
  expect((recovered as Error).message).toBe(DIAGNOSTIC);
  expect(getContinuation('mock')).toBeUndefined();
  expect(exchanges.at(-1)?.status).toBe('error');
  expect(exchanges.at(-1)?.result).toContain(DIAGNOSTIC);
  expect(getPendingMessages()).toEqual([]);
  expect(
    visibleRows()
      .map((row) => row.content)
      .join('\n'),
  ).not.toContain(DIAGNOSTIC);
  return { recovered, prompts, pushes, exchanges };
}

describe('provider throws with active or queued turns', () => {
  it('consumes unrelated context without prompting or replaying it on either push', async () => {
    function context(prefix: string) {
      insertMessage(`${prefix}-own`, 'thread-a');
      insertMessage(`${prefix}-other`, 'thread-a', 'chat', 'unrelated', 'slack:two');
      insertMessage(`${prefix}-unknown`, 'thread-a', 'chat', 'unattributed', '');
      getInboundDb().prepare('UPDATE messages_in SET trigger = 0 WHERE id LIKE ?').run(`${prefix}-%`);
    }
    context('early');
    const { prompts, pushes, exchanges } = await runFailure(async function* (queued) {
      yield { type: 'init', continuation: 'session' };
      context('late');
      insertMessage('follow', 'thread-a');
      await waitFor(() => queued.length === 1);
      throw new Error(DIAGNOSTIC);
    });
    expect(prompts[0]).toContain('early-own');
    expect(pushes[0]).toContain('late-own');
    for (const text of [...prompts, ...pushes, ...exchanges.map((e) => e.prompt)]) {
      expect(text).not.toMatch(/unrelated|unattributed/);
    }
    const ack = getOutboundDb().prepare('SELECT status FROM processing_ack WHERE message_id = ?');
    for (const id of ['early-other', 'early-unknown', 'late-other', 'late-unknown']) {
      expect(ack.get(id)).toEqual({ status: 'completed' });
    }
    const replay = rememberedByThread()['thread-a'];
    expect(replay).toContain('follow');
    expect(replay).not.toMatch(/unrelated|unattributed|-own/);
  });

  it('keeps separate requests for two senders behind one visible error in the same thread', async () => {
    insertMessage('first', 'shared');
    const rows = getPendingMessages();
    markProcessing(['first']);
    const pushes: string[] = [];
    async function* events(): AsyncGenerator<ProviderEvent> {
      yield { type: 'init', continuation: 'session' };
      insertMessage('second', 'shared', 'chat', 'second', 'slack:two');
      insertMessage('ambient', 'shared');
      getInboundDb().exec("UPDATE messages_in SET trigger = 0 WHERE id = 'ambient'");
      await waitFor(() => pushes.length === 1);
      insertMessage('mixed-one', 'shared');
      insertMessage('mixed-two', 'shared', 'chat', 'mixed-two', 'slack:two');
      await waitFor(() => pushes.length === 2);
      throw new Error(DIAGNOSTIC);
    }
    // Exercise the queue without the optional active-sender deferral gate.
    await expect(
      processQuery(
        { events: events(), push: (text) => pushes.push(text), end: () => {}, abort: () => {} },
        extractRouting(rows),
        ['first'],
        'mock',
        null,
        false,
        'TestBot',
        [],
        null,
        undefined,
        formatMessages(rows),
        undefined,
        false,
        undefined,
        rows,
      ),
    ).rejects.toThrow(DIAGNOSTIC);
    expect(visibleRows()).toHaveLength(1);
    const records = JSON.parse(getAgentMailbox().operations.getState(FAILED_TURN_KEY)!.value) as FailedTurnRecord[];
    expect(records.map((r) => r.senderId)).toEqual(['slack:one', 'slack:two']);
    expect(records[0].excerpt).toContain('>first</message>');
    expect(records[0].excerpt).not.toContain('second');
    expect(records[1].excerpt).toContain('>second</message>');
    expect(records[1].excerpt).not.toContain('first');
    for (const record of records) expect(record.excerpt).not.toMatch(/ambient|mixed-/);
  });

  it('remembers the original request when a wrapping retry throws', async () => {
    await runFailure(async function* (pushes) {
      yield { type: 'result', text: 'unwrapped answer' };
      await waitFor(() => pushes.length === 1);
      throw new Error(DIAGNOSTIC);
    });
    expect(rememberedByThread()['thread-a']).toContain('>request-a</message>');
  });

  it('handoff turn answering, provider throws: the answered request is not remembered', async () => {
    await runFailure(
      async function* (pushes) {
        yield { type: 'text', text: '<message to="main">Answered A</message>' };
        // Over the pressure threshold: the runner pushes the handoff turn.
        yield { type: 'result', text: '', tokensUsed: 1_000 };
        await waitFor(() => pushes.length === 1);
        throw new Error(DIAGNOSTIC);
      },
      'chat',
      100,
    );
    expect(visibleRows()[0] && JSON.parse(visibleRows()[0].content).text).toBe('Answered A');
    expect(rememberedByThread()).toEqual({});
  });

  it('notifies the unfinished follow-up at its own route, leaving the completed opening turn alone', async () => {
    await runFailure(async function* (pushes) {
      yield { type: 'text', text: '<message to="main">Answered A</message>' };
      yield { type: 'result', text: '' };
      insertMessage('request-b', 'thread-b');
      await waitFor(() => pushes.length === 1);
      expect(getCurrentReplyRoute()?.inReplyTo).toBe('request-b');
      throw new Error(DIAGNOSTIC);
    });
    expect(visibleRows().map((row) => [JSON.parse(row.content).text, row.thread_id, row.in_reply_to])).toEqual([
      ['Answered A', 'thread-a', 'request-a'],
      [NOTICE, 'thread-b', 'request-b'],
    ]);
    // The completed opening turn is not remembered; the failed follow-up is.
    const remembered = rememberedByThread();
    expect(Object.keys(remembered)).toEqual(['thread-b']);
    expect(remembered['thread-b']).toContain('>request-b</message>');
    expect(remembered['thread-b']).not.toContain('<context');
  });

  it('preserves a partial answer and notifies every abandoned route once, including still-queued turns', async () => {
    await runFailure(async function* (pushes) {
      yield { type: 'text', text: '<message to="main">Partial A</message>' };
      for (const [index, [id, thread]] of [
        ['request-b', 'thread-b'],
        ['request-c', 'thread-b'],
        ['request-d', 'thread-d'],
      ].entries()) {
        insertMessage(id, thread);
        await waitFor(() => pushes.length === index + 1);
      }
      expect(getCurrentReplyRoute()?.inReplyTo).toBe('request-a');
      throw new Error(DIAGNOSTIC);
    });
    expect(visibleRows().map((row) => [JSON.parse(row.content).text, row.thread_id])).toEqual([
      ['Partial A', 'thread-a'],
      [NOTICE, 'thread-a'],
      [NOTICE, 'thread-b'],
      [NOTICE, 'thread-d'],
    ]);
    // Still-queued follow-ups keep their excerpts: one marker per sender and route, with
    // every unfinished request on that route.
    const remembered = rememberedByThread();
    expect(Object.keys(remembered).sort()).toEqual(['thread-a', 'thread-b', 'thread-d']);
    expect(remembered['thread-a']).toContain('>request-a</message>');
    expect(remembered['thread-b']).toContain('>request-b</message>');
    expect(remembered['thread-b']).toContain('>request-c</message>');
    expect(remembered['thread-b']).not.toContain('request-d');
    expect(remembered['thread-d']).toContain('>request-d</message>');
  });

  it('notifies each abandoned a2a request, since the host routes by in_reply_to', async () => {
    await runFailure(async function* (pushes) {
      insertAgentMessage('a2a-1', { text: 'from session one' });
      await waitFor(() => pushes.length === 1);
      insertAgentMessage('a2a-2', { text: 'from session two' });
      await waitFor(() => pushes.length === 2);
      throw new Error(DIAGNOSTIC);
    });
    expect(
      visibleRows()
        .filter((row) => row.channel_type === 'agent')
        .map((row) => [JSON.parse(row.content).failureNotice, row.in_reply_to]),
    ).toEqual([
      [true, 'a2a-1'],
      [true, 'a2a-2'],
    ]);
    // Agent routes never get a next-turn reminder; only the human opener does.
    expect(Object.keys(rememberedByThread())).toEqual(['thread-a']);
  });

  it('sends no notice for a queued turn woken only by a failure notice', async () => {
    await runFailure(async function* (pushes) {
      insertAgentMessage('a2a-notice', { text: 'Incorrect API key', failureNotice: true });
      await waitFor(() => pushes.length === 1);
      throw new Error(DIAGNOSTIC);
    });
    expect(visibleRows().map((row) => [row.channel_type, row.in_reply_to])).toEqual([['slack', 'request-a']]);
  });

  it('adds no failure notice after both turns completed', async () => {
    await runFailure(async function* (pushes) {
      yield { type: 'text', text: '<message to="main">Answered A</message>' };
      yield { type: 'result', text: '' };
      insertMessage('request-b', 'thread-b');
      await waitFor(() => pushes.length === 1);
      yield { type: 'text', text: '<message to="main">Answered B</message>' };
      yield { type: 'result', text: '' };
      throw new Error(DIAGNOSTIC);
    });
    expect(visibleRows().map((row) => JSON.parse(row.content).text)).toEqual(['Answered A', 'Answered B']);
  });

  it('masks an initial provider throw before any result', async () => {
    await runFailure(async function* () {
      throw new Error(DIAGNOSTIC);
    });
    expect(visibleRows().map((row) => JSON.parse(row.content).text)).toEqual([NOTICE]);
  });

  it('does not turn a task-session throw into unsolicited chat', async () => {
    await runFailure(async function* () {
      throw new Error(DIAGNOSTIC);
    }, 'task');
    expect(visibleRows()).toEqual([]);
  });

  it('does not send a failure notice when the active query was explicitly cancelled', async () => {
    await runFailure(async function* (_pushes, controller) {
      controller.abort();
      throw new Error(DIAGNOSTIC);
    });
    expect(visibleRows()).toEqual([]);
  });
});

it('does not report slash-command cancellation as a provider failure', async () => {
  insertMessage('request-a', 'thread-a');
  const controller = new AbortController();
  let release: () => void = () => {};
  const aborted = new Promise<void>((resolve) => {
    release = resolve;
  });
  const exchanges: ProviderExchange[] = [];
  const provider: AgentProvider = {
    registerMemorySessionHook: () => {},
    isSessionInvalid: () => false,
    onExchangeComplete: (exchange) => exchanges.push(exchange),
    query: () => ({
      events: (async function* (): AsyncGenerator<ProviderEvent> {
        yield { type: 'init', continuation: 'cancel-session' };
        insertMessage('clear-command', 'thread-b', 'chat', '/clear');
        await aborted;
        throw new Error(DIAGNOSTIC);
      })(),
      push: () => {},
      end: () => {},
      abort: release,
    }),
  };
  const loop = runPollLoop({
    provider,
    providerContract: CONTRACT,
    providerName: 'mock',
    cwd: '/workspace/agent',
    signal: controller.signal,
  });
  try {
    await waitFor(() => visibleRows().some((row) => JSON.parse(row.content).text === 'Session cleared.'));
  } finally {
    controller.abort();
    await loop;
  }
  expect(exchanges.at(-1)?.result).toContain(DIAGNOSTIC);
  expect(visibleRows().map((row) => [JSON.parse(row.content).text, row.thread_id])).toEqual([
    ['Session cleared.', 'thread-b'],
  ]);
});

it('preserves the provider error for recovery when one notice write rejects, and still notices the next route', async () => {
  const failure = new Error(DIAGNOSTIC);
  const write = spyOn(getAgentMailbox().operations, 'writeMessageOut').mockRejectedValueOnce(
    new Error('Mailbox notice write rejected'),
  );
  try {
    const { recovered } = await runFailure(async function* (pushes) {
      insertMessage('request-b', 'thread-b');
      await waitFor(() => pushes.length === 1);
      throw failure;
    });
    expect(recovered).toBe(failure);
    // Rejected notice for thread-a, then thread-b's notice and its operator
    // alert (a rejected notice raises no alert: nothing reached the user).
    expect(write).toHaveBeenCalledTimes(3);
    expect(visibleRows().map((row) => [JSON.parse(row.content).text, row.thread_id])).toEqual([[NOTICE, 'thread-b']]);
  } finally {
    write.mockRestore();
  }
});
