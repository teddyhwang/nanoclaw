import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { initTestSessionDb, closeSessionDb, getInboundDb, getOutboundDb } from './mailbox/sqlite/connection.js';
import { getPendingMessages, markCompleted, type MessageInRow } from './db/messages-in.js';
import { getUndeliveredMessages } from './db/messages-out.js';
import { getAgentMailbox } from './mailbox/index.js';
import { formatMessages, extractRouting, GENERIC_FAILURE_NOTICE, isClearCommand, isRunnerCommand } from './formatter.js';
import { isHandledErrorResultEcho, processQuery } from './poll-loop.js';
import { AUTH_FAILURE_USER_TEXT } from './provider-auth-failure.js';
import { OVERLOADED_USER_TEXT, RATE_LIMIT_USER_TEXT } from './user-failure-notice.js';
import { FAILED_TURN_KEY, consumeFailedTurnNotice } from './failed-turn-notice.js';
import { confirmationGatePaused, noteToolResult, resetConfirmationGateState } from './confirmation-gate-state.js';
import { MockProvider } from './providers/mock.js';
import {
  prependDeliveryFeedback,
  shouldSendErrorResponseForBatch,
  deliverMidTurnBlocks,
  dispatchResultText,
  isAwaitingSensitiveConfirmation,
  shouldKeepaliveBridge,
} from './poll-loop.js';
import type { RoutingContext } from './formatter.js';
import type { AgentQuery, ProviderEvent, ProviderExchange } from './providers/types.js';

beforeEach(() => {
  initTestSessionDb();
});

afterEach(() => {
  closeSessionDb();
});

function insertMessage(
  id: string,
  kind: string,
  content: object,
  opts?: { processAfter?: string; trigger?: 0 | 1; onWake?: 0 | 1; timestamp?: string },
) {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, process_after, trigger, on_wake, content)
     VALUES (?, ?, ?, 'pending', ?, ?, ?, ?)`,
    )
    .run(
      id,
      kind,
      opts?.timestamp ?? new Date().toISOString(),
      opts?.processAfter ?? null,
      opts?.trigger ?? 1,
      opts?.onWake ?? 0,
      JSON.stringify(content),
    );
}

/**
 * Insert + read-back as a plain MessageInRow shape. Used by tests that
 * need to exercise the formatter on row kinds that `getPendingMessages`
 * filters out (notably `kind='system'`, which is excluded at the SQL
 * layer so unconsumed MCP-tool responses can't starve the LIMIT —
 * production code never reaches formatMessages with a system row).
 */
function readMessageInRow(id: string, kind: string, content: object) {
  insertMessage(id, kind, content);
  return getInboundDb().prepare('SELECT * FROM messages_in WHERE id = ?').get(id) as Parameters<
    typeof formatMessages
  >[0][number];
}

describe('formatter', () => {
  it('should format a single chat message', () => {
    insertMessage('m1', 'chat', { sender: 'John', text: 'Hello world' });
    const messages = getPendingMessages();
    const prompt = formatMessages(messages);
    expect(prompt).toContain('sender="John"');
    expect(prompt).toContain('Hello world');
  });

  it('should format multiple chat messages as distinct <message> blocks', () => {
    insertMessage('m1', 'chat', { sender: 'John', text: 'Hello' });
    insertMessage('m2', 'chat', { sender: 'Jane', text: 'Hi there' });
    const messages = getPendingMessages();
    const prompt = formatMessages(messages);
    // The <messages> envelope was dropped in fe2e881b (#2556) so the SDK calls
    // the API; each message is now its own self-contained <message> block.
    expect(prompt).not.toContain('<messages>');
    expect(prompt.match(/<message /g) ?? []).toHaveLength(2);
    expect(prompt).toContain('sender="John"');
    expect(prompt).toContain('sender="Jane"');
  });

  it('should format task messages', () => {
    insertMessage('m1', 'task', { prompt: 'Review open PRs' });
    const messages = getPendingMessages();
    const prompt = formatMessages(messages);
    expect(prompt).toContain('<task');
    expect(prompt).toContain('Review open PRs');
  });

  it('should format webhook messages', () => {
    insertMessage('m1', 'webhook', { source: 'github', event: 'push', payload: { ref: 'main' } });
    const messages = getPendingMessages();
    const prompt = formatMessages(messages);
    expect(prompt).toContain('<webhook');
    expect(prompt).toContain('source="github"');
    expect(prompt).toContain('event="push"');
  });

  it('should format system messages', () => {
    // System rows are MCP-tool responses that don't reach the agent
    // via the poll loop (it strips them, and `getPendingMessages` now
    // excludes them at the SQL layer to keep them from counting toward
    // the LIMIT). The formatter retains a kind='system' branch for
    // tests / future use; call it directly here.
    const messages = [
      readMessageInRow('m1', 'system', { action: 'register_group', status: 'success', result: { id: 'ag-1' } }),
    ];
    const prompt = formatMessages(messages);
    expect(prompt).toContain('<system_response');
    expect(prompt).toContain('action="register_group"');
  });

  it('should handle mixed kinds', () => {
    insertMessage('m1', 'chat', { sender: 'John', text: 'Hello' });
    const chatMessages = getPendingMessages();
    // System row read directly — see above re: getPendingMessages
    // excluding kind='system'.
    const systemMessage = readMessageInRow('m2', 'system', { action: 'test', status: 'ok', result: null });
    const prompt = formatMessages([...chatMessages, systemMessage]);
    expect(prompt).toContain('sender="John"');
    expect(prompt).toContain('<system_response');
  });

  it('should escape XML in content', () => {
    insertMessage('m1', 'chat', { sender: 'A<B', text: 'x > y && z' });
    const messages = getPendingMessages();
    const prompt = formatMessages(messages);
    expect(prompt).toContain('A&lt;B');
    expect(prompt).toContain('x &gt; y &amp;&amp; z');
  });
});

describe('accumulate gate (trigger column)', () => {
  it('getPendingMessages returns both trigger=0 and trigger=1 rows', () => {
    // trigger=0 rides along as context, trigger=1 is the wake-eligible row.
    // The poll loop's gate depends on this data contract.
    insertMessage('m1', 'chat', { sender: 'A', text: 'chit chat' }, { trigger: 0 });
    insertMessage('m2', 'chat', { sender: 'B', text: 'actual mention' }, { trigger: 1 });
    const messages = getPendingMessages();
    expect(messages).toHaveLength(2);
    const byId = Object.fromEntries(messages.map((m) => [m.id, m]));
    expect(byId.m1.trigger).toBe(0);
    expect(byId.m2.trigger).toBe(1);
  });

  it('trigger=0-only batch: gate predicate `some(trigger===1)` is false', () => {
    insertMessage('m1', 'chat', { sender: 'A', text: 'noise' }, { trigger: 0 });
    insertMessage('m2', 'chat', { sender: 'B', text: 'more noise' }, { trigger: 0 });
    const messages = getPendingMessages();
    // This is the exact predicate the poll loop uses to skip accumulate-only
    // batches — gate should be false, so the loop sleeps without waking the agent.
    expect(messages.some((m) => m.trigger === 1)).toBe(false);
  });

  it('mixed batch: gate is true → loop proceeds, accumulated rows ride along', () => {
    insertMessage('m1', 'chat', { sender: 'A', text: 'earlier chatter' }, { trigger: 0 });
    insertMessage('m2', 'chat', { sender: 'B', text: 'the real mention' }, { trigger: 1 });
    const messages = getPendingMessages();
    expect(messages.some((m) => m.trigger === 1)).toBe(true);
    // Both messages are present for the formatter → agent sees the prior context.
    expect(messages.map((m) => m.id).sort()).toEqual(['m1', 'm2']);
  });

  it('age-out: trigger=0 row older than 24h is excluded', () => {
    // Stale accumulate context shouldn't ride along forever. Without
    // the age cap, sessions that accumulate weeks/months of group
    // chatter compete with fresh context inside the LIMIT and waste
    // prompt budget on dead messages — observed S331 in #boysnight.
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    insertMessage(
      'old-noise',
      'chat',
      { sender: 'A', text: 'ancient chitchat' },
      { trigger: 0, timestamp: twoDaysAgo },
    );
    insertMessage('fresh-trigger', 'chat', { sender: 'B', text: 'actual mention' }, { trigger: 1 });

    const messages = getPendingMessages();
    expect(messages.map((m) => m.id)).toEqual(['fresh-trigger']);
  });

  it('age-out: trigger=1 row older than 24h is still included (due work, age does not matter)', () => {
    // Trigger=1 represents work the host queued (recurring tasks like
    // dream-* maintenance, or replayed wake messages). Even if a
    // recurring task fired hours/days ago and never got picked up
    // (the bug S331 fixed), the row should still be visible — it
    // represents work that needs to happen, not context that's gone
    // stale. The age cap only applies to trigger=0 accumulate rows.
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    insertMessage('old-task', 'task', { prompt: 'maintenance' }, { trigger: 1, timestamp: threeDaysAgo });

    const messages = getPendingMessages();
    expect(messages.map((m) => m.id)).toEqual(['old-task']);
  });

  it('age-out: trigger=0 row inside 24h window is included normally', () => {
    // Sanity check that the age cap doesn't drop recent context.
    const oneHourAgo = new Date(Date.now() - 1 * 60 * 60 * 1000).toISOString();
    insertMessage(
      'recent-noise',
      'chat',
      { sender: 'A', text: 'recent chitchat' },
      { trigger: 0, timestamp: oneHourAgo },
    );
    insertMessage('fresh-trigger', 'chat', { sender: 'B', text: 'mention' }, { trigger: 1 });

    const messages = getPendingMessages();
    expect(messages.map((m) => m.id).sort()).toEqual(['fresh-trigger', 'recent-noise']);
  });

  it('cross-channel trigger only carries accumulated rows from that same channel', () => {
    // Degenerates 2026-05-26: a General-channel trigger swept in a
    // stale Cook-channel trigger=0 question from the shared agent session,
    // and the model answered Cook even though General caused the wake.
    // Accumulated context must be route-scoped to the actual chat trigger.
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, trigger, platform_id, channel_type, content)
         VALUES (?, 'chat-sdk', datetime('now', '-3 minutes'), 'pending', ?, ?, 'discord', ?)`,
      )
      .run('cook-context', 0, 'discord:guild:cook', JSON.stringify({ sender: 'mackchiu', text: 'onion rings?' }));
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, trigger, platform_id, channel_type, content)
         VALUES (?, 'chat-sdk', datetime('now', '-2 minutes'), 'pending', ?, ?, 'discord', ?)`,
      )
      .run('general-context', 0, 'discord:guild:general', JSON.stringify({ sender: 'Teddy', text: 'context' }));
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, trigger, platform_id, channel_type, content)
         VALUES (?, 'chat-sdk', datetime('now'), 'pending', ?, ?, 'discord', ?)`,
      )
      .run('general-trigger', 1, 'discord:guild:general', JSON.stringify({ sender: 'Teddy', text: '@Optimus ping' }));

    expect(getPendingMessages().map((m) => m.id)).toEqual(['general-context', 'general-trigger']);
  });

  it('cross-channel chat triggers are processed one route at a time', () => {
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, trigger, platform_id, channel_type, content)
         VALUES (?, 'chat-sdk', datetime('now', '-1 minute'), 'pending', 1, ?, 'discord', ?)`,
      )
      .run('older-cook-trigger', 'discord:guild:cook', JSON.stringify({ text: '@Optimus cook' }));
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, trigger, platform_id, channel_type, content)
         VALUES (?, 'chat-sdk', datetime('now'), 'pending', 1, ?, 'discord', ?)`,
      )
      .run('newer-general-trigger', 'discord:guild:general', JSON.stringify({ text: '@Optimus general' }));

    expect(getPendingMessages().map((m) => m.id)).toEqual(['newer-general-trigger']);
  });

  it('trigger column defaults to 1 for legacy inserts without explicit value', () => {
    // The schema default is 1 (see src/db/schema.ts INBOUND_SCHEMA) — existing
    // rows / tests without the column set are effectively wake-eligible.
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, content)
         VALUES ('m1', 'chat', datetime('now'), 'pending', '{"text":"hi"}')`,
      )
      .run();
    const [msg] = getPendingMessages();
    expect(msg.trigger).toBe(1);
  });
});

describe('on_wake filtering', () => {
  it('first poll returns on_wake=1 messages', () => {
    insertMessage('m1', 'chat', { sender: 'system', text: 'Resuming.' }, { onWake: 1 });
    const messages = getPendingMessages(true);
    expect(messages).toHaveLength(1);
    expect(messages[0].id).toBe('m1');
  });

  it('subsequent polls skip on_wake=1 messages', () => {
    insertMessage('m1', 'chat', { sender: 'system', text: 'Resuming.' }, { onWake: 1 });
    const messages = getPendingMessages(false);
    expect(messages).toHaveLength(0);
  });

  it('normal messages returned regardless of isFirstPoll', () => {
    insertMessage('m1', 'chat', { sender: 'A', text: 'hello' });
    expect(getPendingMessages(true)).toHaveLength(1);

    // Reset: mark completed so we can re-test with a fresh message
    markCompleted(['m1']);
    insertMessage('m2', 'chat', { sender: 'A', text: 'hello again' });
    expect(getPendingMessages(false)).toHaveLength(1);
  });

  it('mixed batch: first poll returns both normal and on_wake messages', () => {
    insertMessage('m1', 'chat', { sender: 'A', text: 'user msg' });
    insertMessage('m2', 'chat', { sender: 'system', text: 'Resuming.' }, { onWake: 1 });
    const messages = getPendingMessages(true);
    expect(messages).toHaveLength(2);
    expect(messages.map((m) => m.id).sort()).toEqual(['m1', 'm2']);
  });

  it('mixed batch: subsequent poll returns only normal messages', () => {
    insertMessage('m1', 'chat', { sender: 'A', text: 'user msg' });
    insertMessage('m2', 'chat', { sender: 'system', text: 'Resuming.' }, { onWake: 1 });
    const messages = getPendingMessages(false);
    expect(messages).toHaveLength(1);
    expect(messages[0].id).toBe('m1');
  });

  it('on_wake defaults to 0 for inserts without explicit value', () => {
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, content)
         VALUES ('m1', 'chat', datetime('now'), 'pending', '{"text":"hi"}')`,
      )
      .run();
    // Should be returned even on non-first poll (on_wake=0)
    expect(getPendingMessages(false)).toHaveLength(1);
  });
});

describe('routing', () => {
  it('should extract routing from messages', () => {
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, thread_id, content)
       VALUES ('m1', 'chat', datetime('now'), 'pending', 'chan-123', 'discord', 'thread-456', '{"text":"hi"}')`,
      )
      .run();

    const messages = getPendingMessages();
    const routing = extractRouting(messages);
    expect(routing.platformId).toBe('chan-123');
    expect(routing.channelType).toBe('discord');
    expect(routing.threadId).toBe('thread-456');
    expect(routing.inReplyTo).toBe('m1');
  });
});

describe('origin metadata (from= attribute)', () => {
  function seedDestination(name: string, channelType: string, platformId: string): void {
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
         VALUES (?, ?, 'channel', ?, ?, NULL)`,
      )
      .run(name, name, channelType, platformId);
  }

  function insertWithRouting(
    id: string,
    kind: string,
    content: object,
    channelType: string | null,
    platformId: string | null,
  ): void {
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, content)
         VALUES (?, ?, datetime('now'), 'pending', ?, ?, ?)`,
      )
      .run(id, kind, platformId, channelType, JSON.stringify(content));
  }

  it('chat message includes from= when destination matches', () => {
    seedDestination('discord-main', 'discord', 'chan-1');
    insertWithRouting('m1', 'chat', { sender: 'Alice', text: 'hi' }, 'discord', 'chan-1');
    const prompt = formatMessages(getPendingMessages());
    expect(prompt).toContain('from="discord-main"');
  });

  it('chat message falls back to raw routing when no destination matches', () => {
    insertWithRouting('m1', 'chat', { sender: 'Alice', text: 'hi' }, 'telegram', 'chat-999');
    const prompt = formatMessages(getPendingMessages());
    expect(prompt).toContain('from="unknown:telegram:chat-999"');
  });

  it('chat message omits from= when routing is null', () => {
    insertMessage('m1', 'chat', { sender: 'Alice', text: 'hi' });
    const prompt = formatMessages(getPendingMessages());
    expect(prompt).not.toContain('from=');
  });

  it('task message includes from= when destination matches', () => {
    seedDestination('slack-ops', 'slack', 'C-OPS');
    insertWithRouting('t1', 'task', { prompt: 'check status' }, 'slack', 'C-OPS');
    const prompt = formatMessages(getPendingMessages());
    expect(prompt).toContain('<task');
    expect(prompt).toContain('from="slack-ops"');
  });

  it('task message omits from= when routing is null', () => {
    insertMessage('t1', 'task', { prompt: 'check status' });
    const prompt = formatMessages(getPendingMessages());
    expect(prompt).toContain('<task');
    expect(prompt).not.toContain('from=');
  });

  it('webhook message includes from= when destination matches', () => {
    seedDestination('github-ch', 'github', 'repo-1');
    insertWithRouting('w1', 'webhook', { source: 'github', event: 'push', payload: {} }, 'github', 'repo-1');
    const prompt = formatMessages(getPendingMessages());
    expect(prompt).toContain('<webhook');
    expect(prompt).toContain('from="github-ch"');
  });

  it('system message includes from= when destination matches', () => {
    // Same caveat as the formatter > system messages test: getPendingMessages
    // excludes kind='system' at the SQL layer to prevent unconsumed MCP-tool
    // responses from starving the LIMIT. Pull the row directly for the
    // formatter check.
    seedDestination('discord-main', 'discord', 'chan-1');
    insertWithRouting('s1', 'system', { action: 'test', status: 'ok', result: null }, 'discord', 'chan-1');
    const row = getInboundDb().prepare('SELECT * FROM messages_in WHERE id = ?').get('s1') as Parameters<
      typeof formatMessages
    >[0][number];
    const prompt = formatMessages([row]);
    expect(prompt).toContain('<system_response');
    expect(prompt).toContain('from="discord-main"');
  });
});

describe('mock provider', () => {
  it('should produce init + result events', async () => {
    const provider = new MockProvider({}, (prompt) => `Echo: ${prompt}`);
    const query = provider.query({
      prompt: 'Hello',
      cwd: '/tmp',
    });

    const events: ProviderEvent[] = [];
    setTimeout(() => query.end(), 50);

    for await (const event of query.events) {
      events.push(event);
    }

    const typed = events.filter((e) => e.type !== 'activity');
    expect(typed.length).toBeGreaterThanOrEqual(3);
    expect(typed[0].type).toBe('init');
    // The mock streams text before the result repeats it.
    expect(typed[1].type).toBe('text');
    expect(typed[2].type).toBe('result');
    expect((typed[2] as { text: string }).text).toBe('Echo: Hello');
  });

  it('should handle push() during active query', async () => {
    const provider = new MockProvider({}, (prompt) => `Re: ${prompt}`);
    const query = provider.query({
      prompt: 'First',
      cwd: '/tmp',
    });

    const events: ProviderEvent[] = [];

    setTimeout(() => query.push('Second'), 30);
    setTimeout(() => query.end(), 60);

    for await (const event of query.events) {
      events.push(event);
    }

    const results = events.filter((e): e is Extract<ProviderEvent, { type: 'result' }> => e.type === 'result');
    expect(results).toHaveLength(2);
    expect(results[0].text).toBe('Re: First');
    expect(results[1].text).toBe('Re: Second');
  });
});

describe('streamed task delivery keeps the one-door echo contract', () => {
  it('delivers a task mid-turn/final block exactly once and records that dispatch', async () => {
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
         VALUES ('discord-task', 'Discord Task', 'channel', 'discord', 'chan-task', NULL)`,
      )
      .run();

    async function* events(): AsyncGenerator<ProviderEvent> {
      const block = '<message to="discord-task">Task result.</message>';
      yield { type: 'init', continuation: 'task-session' };
      yield { type: 'text', text: block };
      yield { type: 'result', text: block };
    }

    const query: AgentQuery = {
      push: () => {},
      end: () => {},
      events: events(),
      abort: () => {},
    };
    const taskFireContexts = [
      {
        seriesId: 'series-1',
        taskId: 'task-1',
        dispatched: [],
        assistantText: null,
        written: false,
      },
    ];

    await processQuery(
      query,
      {
        platformId: null,
        channelType: null,
        threadId: 'system:tasks:series-1',
        inReplyTo: null,
        taskFire: true,
      },
      ['task-1'],
      'claude',
      null,
      false,
      'TestBot',
      taskFireContexts,
      null,
      undefined,
      'task prompt',
      undefined,
      true,
    );

    const chatRows = getUndeliveredMessages().filter((row) => row.kind === 'chat');
    expect(chatRows).toHaveLength(1);
    expect(JSON.parse(chatRows[0].content).text).toBe('Task result.');
    expect(chatRows[0].in_reply_to).toBeNull();

    const fire = getOutboundDb()
      .prepare("SELECT status, dispatched FROM task_fires WHERE task_id = 'task-1'")
      .get() as { status: string; dispatched: string };
    expect(fire.status).toBe('completed');
    expect(JSON.parse(fire.dispatched)).toEqual([{ destination: 'discord-task', body: 'Task result.' }]);
  });
});

describe('error response gating', () => {
  it('suppresses user-visible errors for task-only batches', () => {
    insertMessage('m1', 'task', { prompt: 'Silent maintenance' });
    expect(shouldSendErrorResponseForBatch(getPendingMessages())).toBe(false);
  });

  it('keeps user-visible errors for chat-triggered batches', () => {
    insertMessage('m1', 'chat', { sender: 'User', text: 'Help' });
    expect(shouldSendErrorResponseForBatch(getPendingMessages())).toBe(true);
  });
});

describe('end-to-end with mock provider', () => {
  it('should read messages_in, process with mock provider, write messages_out', async () => {
    // Insert a chat message into inbound DB
    insertMessage('m1', 'chat', { sender: 'User', text: 'What is 2+2?' });

    // Read and process
    const messages = getPendingMessages();
    expect(messages).toHaveLength(1);

    const routing = extractRouting(messages);
    const prompt = formatMessages(messages);

    // Create mock provider and run query
    const provider = new MockProvider({}, () => 'The answer is 4');
    const query = provider.query({
      prompt,
      cwd: '/tmp',
    });

    // Process events — simulate what poll-loop does
    const { markProcessing } = await import('./db/messages-in.js');
    const { writeMessageOut } = await import('./db/messages-out.js');

    markProcessing(['m1']);

    setTimeout(() => query.end(), 50);

    for await (const event of query.events) {
      if (event.type === 'result' && event.text) {
        await writeMessageOut({
          id: `out-${Date.now()}`,
          in_reply_to: routing.inReplyTo,
          kind: 'chat',
          platform_id: routing.platformId,
          channel_type: routing.channelType,
          thread_id: routing.threadId,
          content: JSON.stringify({ text: event.text }),
        });
      }
    }

    markCompleted(['m1']);

    // Verify: message was processed (not pending, acked in processing_ack)
    const processed = getPendingMessages();
    expect(processed).toHaveLength(0);

    // Verify: response was written to outbound DB
    const outMessages = getUndeliveredMessages();
    expect(outMessages).toHaveLength(1);
    expect(JSON.parse(outMessages[0].content).text).toBe('The answer is 4');
    expect(outMessages[0].in_reply_to).toBe('m1');
  });
});

describe('dispatchResultText safety net (local fork patch)', () => {
  const ROUTING: RoutingContext = {
    platformId: 'discord:1158397269079506955:1192937484582142012',
    channelType: 'discord',
    threadId: null,
    inReplyTo: 'm1',
  };

  function insertChannelDestination(name: string): void {
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
         VALUES (?, ?, 'channel', ?, ?, NULL)`,
      )
      .run(name, name, ROUTING.channelType!, ROUTING.platformId!);
  }

  it('suppresses bare result text and emits only a silent control row when no <message> block is present', async () => {
    insertChannelDestination('boys-night');

    await dispatchResultText('Calendar event created and the knowledge base updated.', ROUTING);

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].kind).toBe('system');
    expect(JSON.parse(out[0].content)).toEqual({ action: 'silent_turn_complete' });
    expect(out[0].channel_type).toBeNull();
    expect(out[0].platform_id).toBeNull();
  });

  it('does not invoke safety net when at least one <message> block is dispatched (mixed turn)', async () => {
    insertChannelDestination('boys-night');

    await dispatchResultText(
      'Some scratchpad notes.\n<message to="boys-night">Booked.</message>\nMore scratchpad.',
      ROUTING,
    );

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    const text = JSON.parse(out[0].content).text;
    expect(text).toBe('Booked.');
    expect(text).not.toContain('[degraded');
  });

  it('strips nested <internal> blocks from delivered <message> bodies', async () => {
    insertChannelDestination('boys-night');

    await dispatchResultText(
      '<message to="boys-night">Visible line.<internal>private scratchpad</internal>Still visible.</message>',
      ROUTING,
    );

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    const text = JSON.parse(out[0].content).text;
    expect(text).toBe('Visible line.Still visible.');
    expect(text).not.toContain('<internal>');
    expect(text).not.toContain('private scratchpad');
  });

  it('drops a <message> body that consists entirely of nested <internal> scratchpad', async () => {
    insertChannelDestination('boys-night');

    await dispatchResultText(
      '<message to="boys-night"><internal>Task aborted: already passed. No post warranted.</internal></message>',
      ROUTING,
    );

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].kind).toBe('system');
    expect(JSON.parse(out[0].content)).toEqual({ action: 'silent_turn_complete' });
    expect(out[0].channel_type).toBeNull();
    expect(out[0].platform_id).toBeNull();
  });

  it('recovers a final <message> block whose closing </message> was dropped by the model (2026-05-28 epicure pairing)', async () => {
    // Long-bodied Claude replies occasionally end without emitting the
    // trailing `</message>`. Pre-fix, the strict regex matched zero blocks
    // and the entire (correct) answer was suppressed as scratchpad,
    // triggering the "no <message to=...> blocks" retry nudge. Tolerate it
    // by treating end-of-text as an implicit close on the trailing opener.
    insertChannelDestination('boys-night');

    await dispatchResultText(
      '<message to="boys-night" reply_to_message_id="#1">Epicure pulled the pairing graph for beef + onion and the strongest universal bridges are cumin, paprika, parsley, red pepper, and olive oil.',
      ROUTING,
    );

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    const text = JSON.parse(out[0].content).text;
    expect(text).toContain('cumin, paprika, parsley');
    expect(text).not.toContain('<message');
    expect(text).not.toContain('</message>');
  });

  it('does not synthesize a close when a properly closed <message> block is followed by unwrapped trailing text', async () => {
    // The recovery must not fire when the LAST opener already has its
    // matching `</message>` — trailing scratchpad after a closed block is
    // a normal mixed turn (covered by the test above) and should keep
    // hitting the existing scratchpad path, not get re-wrapped.
    insertChannelDestination('boys-night');

    await dispatchResultText(
      '<message to="boys-night">Done.</message>\nSome trailing scratchpad notes that include the substring <message but no real opener.',
      ROUTING,
    );

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    const text = JSON.parse(out[0].content).text;
    expect(text).toBe('Done.');
  });

  it('allows an explicit reply_to_message_id on a task-style <message> block', async () => {
    insertChannelDestination('boys-night');
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (seq, id, channel_type, platform_id, thread_id, kind, trigger, status, timestamp, content)
         VALUES (2, 'incident-start-platform-id', ?, ?, NULL, 'chat-sdk', 1, 'completed', '2026-05-19T12:00:00Z', '{}')`,
      )
      .run(ROUTING.channelType, ROUTING.platformId);

    await dispatchResultText('<message to="boys-night" reply_to_message_id="#2">✅ AI status resolved</message>', {
      ...ROUTING,
      inReplyTo: null,
    });

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0].content).text).toContain('AI status resolved');
    expect(out[0].in_reply_to).toBe('incident-start-platform-id');
  });

  describe('inherited reply target from a host-synthesized wake (2026-10-11 ai-friends "chief-nudge")', () => {
    function insertWake(seq: number, id: string, content: object): void {
      getInboundDb()
        .prepare(
          `INSERT INTO messages_in (seq, id, channel_type, platform_id, thread_id, kind, trigger, status, timestamp, content)
           VALUES (?, ?, ?, ?, NULL, 'chat', 1, 'pending', '2026-10-12T00:33:00Z', ?)`,
        )
        .run(seq, id, ROUTING.channelType, ROUTING.platformId, JSON.stringify(content));
    }

    it('posts a plain operator-nudge reply exactly once, unthreaded, in the nudged chat', async () => {
      insertChannelDestination('ai-friends');
      insertWake(6545, 'chief-nudge:appr_f43d0400-d580-4d0d-a420-81a29872815c', {
        text: '[Operator note from Teddy via Dashboard Chats — instructions for you]\nPost the summary.',
        sender: 'system',
        senderId: 'system',
        senderName: 'Operator (Dashboard Chats)',
        source: 'dashboard_operator_nudge',
      });
      const routing = extractRouting(getPendingMessages());
      expect(routing.platformId).toBe(ROUTING.platformId);
      expect(routing.channelType).toBe('discord');
      expect(routing.inReplyTo).toBeNull();

      const result = await dispatchResultText('<message to="ai-friends">Summary post.</message>', routing);
      expect(result.sent).toBe(1);
      const out = getUndeliveredMessages().filter((row) => row.kind === 'chat');
      expect(out).toHaveLength(1);
      expect(out[0].in_reply_to).toBeNull();
      expect(out[0].platform_id).toBe(ROUTING.platformId);
      expect(JSON.parse(out[0].content).text).toBe('Summary post.');
      // The MCP/destination fallback sees the same newest wake: no reference,
      // and never an older human message instead.
      expect(getAgentMailbox().operations.getLatestInboundRoute('discord', ROUTING.platformId!)).toEqual({
        threadId: null,
        inReplyTo: null,
      });
      // An explicit reply to the wake's seq is refused (posts unthreaded).
      expect(getAgentMailbox().operations.getReplyTargetMessageIdBySeq(6545)).toBeNull();
    });

    it('keeps a valid router-namespaced Discord reply reference unchanged', async () => {
      insertChannelDestination('ai-friends');
      const id = '1558991246817628182:ag-1778154011329-g9zust';
      insertWake(6546, id, { text: 'what do you think?', sender: 'Teddy', senderId: 'discord:4242' });
      const routing = extractRouting(getPendingMessages());
      expect(routing.inReplyTo).toBe(id);
      await dispatchResultText('<message to="ai-friends">Reply.</message>', routing);
      const out = getUndeliveredMessages().filter((row) => row.kind === 'chat');
      expect(out).toHaveLength(1);
      expect(out[0].in_reply_to).toBe(id);
      expect(getAgentMailbox().operations.getLatestInboundRoute('discord', ROUTING.platformId!)?.inReplyTo).toBe(id);
      expect(getAgentMailbox().operations.getReplyTargetMessageIdBySeq(6546)).toBe(id);
    });
  });

  it('natively replies to an accumulated trigger=0 inbound chat row', async () => {
    insertChannelDestination('boys-night');
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (seq, id, channel_type, platform_id, thread_id, kind, trigger, status, timestamp, content)
         VALUES (444, 'ambient-side-comment-platform-id', ?, ?, NULL, 'chat-sdk', 0, 'completed', '2026-06-04T14:15:24Z', '{}')`,
      )
      .run(ROUTING.channelType, ROUTING.platformId);

    const result = await dispatchResultText(
      '<message to="boys-night" reply_to_message_id="#444">Ambient reply.</message>',
      ROUTING,
    );

    expect(result.sent).toBe(1);
    const out = getUndeliveredMessages();
    expect(out[0].in_reply_to).toBe('ambient-side-comment-platform-id');
    expect(prependDeliveryFeedback('next turn')).toBe('next turn');
  });

  it('consumes host delivery failures in the next turn even after ambient context ages out', () => {
    insertMessage(
      'delivery-feedback:post:failed',
      'system',
      {
        action: 'outbound_delivery',
        status: 'failed',
        result: { reason: 'adapter timeout', messageId: 'post' },
      },
      { trigger: 0, timestamp: '2020-01-01T00:00:00Z' },
    );
    expect(getPendingMessages()).toHaveLength(0);
    expect(prependDeliveryFeedback('next turn')).toContain('adapter timeout');
    expect(prependDeliveryFeedback('later turn')).toBe('later turn');
  });

  for (const target of ['cross-channel', 'cross-platform', 'unknown', 'reaction', 'system', 'task', 'malformed']) {
    it(`posts without a reply link and returns context feedback for ${target} target`, async () => {
      insertChannelDestination('boys-night');
      if (!['unknown', 'malformed'].includes(target)) {
        getInboundDb()
          .prepare(
            `INSERT INTO messages_in (seq, id, channel_type, platform_id, kind, trigger, status, timestamp, content)
           VALUES (444, 'not-replyable', ?, ?, ?, 1, 'completed', '2026-06-04T14:15:24Z', '{}')`,
          )
          .run(
            target === 'cross-platform' ? 'telegram' : ROUTING.channelType,
            target === 'cross-channel' ? 'other-channel' : ROUTING.platformId,
            ['reaction', 'system', 'task'].includes(target) ? target : 'chat-sdk',
          );
      }
      const warnings: string[] = [];
      const logger = spyOn(console, 'error').mockImplementation((...args) => {
        warnings.push(args.join(' '));
      });
      try {
        const result = await dispatchResultText(
          `<message to="boys-night" reply_to_message_id="${target === 'malformed' ? 'garbage' : '#444'}">Still post this.</message>`,
          ROUTING,
        );
        expect(result.sent).toBe(1);
        const out = getUndeliveredMessages().filter((row) => row.kind === 'chat');
        expect(out).toHaveLength(1);
        expect(out[0].in_reply_to).toBeNull();
        expect(JSON.parse(out[0].content).text).toBe('Still post this.');
        expect(warnings.join(' ')).toContain('posting without a reply link');
        expect(prependDeliveryFeedback('next turn')).toContain('posting without a reply link');
        expect(prependDeliveryFeedback('later turn')).toBe('later turn');
      } finally {
        logger.mockRestore();
      }
    });
  }

  it('same-channel dispatch reply pill stays on the turn-authoritative target even when a NEWER trigger=1 inbound exists in the channel', async () => {
    // 2026-05-23 New York Crew WhatsApp regression: while Optimus was
    // answering Jon's older hotel-name request, Nicole sent a new
    // @optimus request. The destination-thread hunt picks "newest
    // trigger=1 in channel" by seq DESC, so destRouting.inReplyTo
    // resolved to Nicole's just-arrived row. The pre-fix fallback
    // `destRouting.inReplyTo ?? routing.inReplyTo` let that shadow the
    // authoritative routing target (Jon's row) and the reply pill
    // attached to Nicole's message — the agent's text addressed Jon
    // about hotels, but the platform reply chain pointed at Nicole's
    // km-conversion request. On a same-channel dispatch routing.inReplyTo
    // must win regardless of what the destination hunt finds.
    insertChannelDestination('boys-night');
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (seq, id, channel_type, platform_id, thread_id, kind, trigger, status, timestamp, content)
         VALUES (10, 'newer-different-user-msg', ?, ?, NULL, 'chat', 1, 'pending', '2026-05-23T11:01:00Z', '{}')`,
      )
      .run(ROUTING.channelType, ROUTING.platformId);

    await dispatchResultText('<message to="boys-night">Done.</message>', ROUTING);

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].in_reply_to).toBe('m1');
    expect(out[0].in_reply_to).not.toBe('newer-different-user-msg');
  });

  it('keeps task-style <message> blocks standalone when no explicit reply target is supplied', async () => {
    insertChannelDestination('boys-night');
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (seq, id, channel_type, platform_id, thread_id, kind, trigger, status, timestamp, content)
         VALUES (2, 'stale-human-platform-id', ?, ?, NULL, 'chat-sdk', 1, 'completed', '2026-05-19T12:00:00Z', '{}')`,
      )
      .run(ROUTING.channelType, ROUTING.platformId);

    await dispatchResultText('<message to="boys-night">🔥 AI status update</message>', { ...ROUTING, inReplyTo: null });

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].in_reply_to).toBeNull();
  });

  it('emits silent_turn_complete control row (no chat) for empty/whitespace-only result text', async () => {
    insertChannelDestination('boys-night');

    await dispatchResultText('   \n\n   ', ROUTING);

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].kind).toBe('system');
    expect(out[0].channel_type).toBeNull();
    expect(out[0].platform_id).toBeNull();
    expect(JSON.parse(out[0].content)).toEqual({ action: 'silent_turn_complete' });
  });

  it('SUPPRESSES the scary degraded fallback on an addressed turn that is awaiting sensitive-gate confirmation', async () => {
    // 2026-05-18 confidence-killer: a gated request makes the model end
    // its turn with only `<internal>Waiting for X confirmation.</internal>`
    // (zero <message>) — an addressed, zero-output turn. Pre-fix this hit
    // the "[degraded — likely tool failure] this is a bug, try again"
    // safety-net BEFORE the user even tapped Confirm; the real answer
    // arrived ~20s later. It is an EXPECTED pause, not a failure: must
    // emit a quiet silent_turn_complete, NOT a chat message.
    insertChannelDestination('boys-night');

    await dispatchResultText(
      '<internal>Waiting for Google Calendar confirmation.</internal>',
      ROUTING,
      true, // addressed
    );

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].kind).toBe('system');
    expect(JSON.parse(out[0].content)).toEqual({
      action: 'silent_turn_complete',
    });
    // Crucially: NO scary "this is a bug / tool failure" chat message.
    const anyChat = out.find((m) => m.channel_type !== null);
    expect(anyChat).toBeUndefined();
  });

  it('REGRESSION GUARD: a genuine no-output addressed turn gets a non-alarming scoped fallback', async () => {
    // The real tool-failure case (2026-05-17 AI Friends) must not silently
    // disappear or synthesize an alarming internal diagnostic.
    insertChannelDestination('boys-night');

    await dispatchResultText(
      '<internal>search_conversations returned nothing and I have no answer.</internal>',
      ROUTING,
      true, // addressed
    );

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].kind).toBe('chat');
    expect(JSON.parse(out[0].content).text).toBe(
      "I couldn't complete that request or produce a reliable reply. Please try again.",
    );
    expect(out[0].channel_type).toBe(ROUTING.channelType);
  });

  it('treats an internal-only result on a host system wake as a deliberate no-op', async () => {
    // 2026-10-22 Nicole Telegram DM: an escalation resume and its result wake
    // (isMention, sender 'system') arrived after the request was already
    // answered. The agent correctly returned only an <internal> note, but the
    // addressed safety net sent the user-facing failure fallback twice.
    insertChannelDestination('boys-night');

    await dispatchResultText(
      '<internal>Already answered earlier; no new request or user-facing update needed.</internal>',
      { ...ROUTING, systemWake: true },
      true, // addressed (system wakes set isMention)
    );

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].kind).toBe('system');
    expect(JSON.parse(out[0].content)).toEqual({ action: 'silent_turn_complete' });
  });

  it('still sends the failure fallback for a truly empty result on a system wake', async () => {
    insertChannelDestination('boys-night');

    await dispatchResultText('', { ...ROUTING, systemWake: true }, true);

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].kind).toBe('chat');
    expect(JSON.parse(out[0].content).text).toBe(
      "I couldn't complete that request or produce a reliable reply. Please try again.",
    );
  });

  it('honors an explicit silent-turn marker on an addressed follow-up', async () => {
    // New York Crew, 2026-09-03: the taco question was answered, then a
    // trailing video arrived as a second addressed push. The provider marked
    // it intentionally silent, but the generic addressed-empty safety net sent
    // a false failure after the successful answer.
    insertChannelDestination('boys-night');

    await dispatchResultText(
      '<internal>silent turn</internal>\n\n<internal-trace>userMessage</internal-trace>',
      ROUTING,
      true,
    );

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].kind).toBe('system');
    expect(JSON.parse(out[0].content)).toEqual({
      action: 'silent_turn_complete',
    });
  });

  it('emits silent_turn_complete (not safety-net chat) for <internal>-only output (private maintenance turn)', async () => {
    insertChannelDestination('boys-night');

    await dispatchResultText(
      '<internal>Nothing new to save. The Tico calendar preference and the security rule were already saved in the previous maintenance task.</internal>',
      ROUTING,
    );

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].kind).toBe('system');
    expect(JSON.parse(out[0].content).action).toBe('silent_turn_complete');
    // Must NOT have produced a chat message — the indicator-clear is the
    // only outbound; nothing user-facing.
    expect(out[0].channel_type).toBeNull();
  });

  it('emits silent_turn_complete when only <internal> tags + whitespace remain after strip', async () => {
    insertChannelDestination('boys-night');

    await dispatchResultText(
      '\n  <internal>silent decision</internal>\n  <internal>another silent thought</internal>  \n',
      ROUTING,
    );

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0].content).action).toBe('silent_turn_complete');
  });

  it('does NOT emit silent_turn_complete when a <message> block was sent (typing pause comes from delivery instead)', async () => {
    insertChannelDestination('boys-night');

    await dispatchResultText('<message to="boys-night">Done.</message>', ROUTING);

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].kind).toBe('chat');
    expect(JSON.parse(out[0].content).text).toBe('Done.');
  });

  it('emits silent_turn_complete when unwrapped text is suppressed', async () => {
    insertChannelDestination('boys-night');

    await dispatchResultText('Bare unwrapped reply that should be retried, not sent.', ROUTING);

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].kind).toBe('system');
    expect(JSON.parse(out[0].content)).toEqual({
      action: 'silent_turn_complete',
    });
  });

  it('dedupes near-duplicate <message> blocks within one turn (whitespace-insensitive)', async () => {
    // Real failure 2026-05-12 in Tico+Janathan WA group: the model
    // emitted two <message to="chat"> blocks that differed only by a
    // single trailing space before \n. Without per-turn dedup, both
    // dispatched and the user saw the same Suno-suggestion message
    // twice ~3 sec apart.
    insertChannelDestination('boys-night');

    await dispatchResultText(
      '<message to="boys-night">Okay FINE, that\'s fair 😂 \n\nHere — drop them into suno.com.</message>' +
        '<message to="boys-night">Okay FINE, that\'s fair 😂\n\nHere — drop them into suno.com.</message>',
      ROUTING,
    );

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0].content).text).toContain('Okay FINE');
  });

  it('still allows two <message> blocks when bodies differ in substance', async () => {
    insertChannelDestination('boys-night');

    await dispatchResultText(
      '<message to="boys-night">First reply.</message>' +
        '<message to="boys-night">Second, genuinely different reply.</message>',
      ROUTING,
    );

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(2);
    expect(JSON.parse(out[0].content).text).toBe('First reply.');
    expect(JSON.parse(out[1].content).text).toBe('Second, genuinely different reply.');
  });

  it('dedupes a final <message> block that was already sent through a tool this turn', async () => {
    insertChannelDestination('boys-night');
    const { writeMessageOut } = await import('./db/messages-out.js');
    const turnStartedAt = '2026-06-04 00:00:00';

    await writeMessageOut({
      id: 'tool-sent-1',
      kind: 'chat',
      channel_type: ROUTING.channelType,
      platform_id: ROUTING.platformId,
      content: JSON.stringify({
        text: '## Recap — last 24h\n\n- **One thing.** Already sent via send_message.',
      }),
    });

    await dispatchResultText(
      '<message to="boys-night">## Recap — last 24h\n\n- **One thing.** Already sent via send_message.</message>',
      ROUTING,
      false,
      turnStartedAt,
    );

    const out = getUndeliveredMessages().filter((m) => m.kind === 'chat');
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0].content).text).toContain('Already sent via send_message');
  });

  it('drops with log when routing has no origin channel (defensive)', async () => {
    const blankRouting: RoutingContext = {
      platformId: null,
      channelType: null,
      threadId: null,
      inReplyTo: null,
    };

    await dispatchResultText('I did the thing.', blankRouting);

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].kind).toBe('system');
    expect(out[0].channel_type).toBeNull();
    expect(out[0].platform_id).toBeNull();
    expect(JSON.parse(out[0].content)).toEqual({
      action: 'silent_turn_complete',
    });
  });

  it('addressed + zero output: sends a scoped failure fallback instead of going silent', async () => {
    insertChannelDestination('boys-night');

    await dispatchResultText('   \n\n   ', ROUTING, /* addressed */ true);

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].kind).toBe('chat');
    expect(out[0].channel_type).toBe(ROUTING.channelType);
    expect(out[0].platform_id).toBe(ROUTING.platformId);
    expect(out[0].in_reply_to).toBe(ROUTING.inReplyTo);
    expect(JSON.parse(out[0].content).text).toBe(
      "I couldn't complete that request or produce a reliable reply. Please try again.",
    );
  });

  it('addressed + zero <message> blocks but a tool DID deliver a chat row: silent_turn_complete, NO degraded fallback', async () => {
    // The image-generation shape (2026-05-21 Discord Teddy DM): the
    // agent called generate_image then send_file. send_file writes a
    // kind='chat' row straight to outbound.db — no <message> block — so
    // dispatchResultText sees sent===0 on an addressed turn. With a
    // turnStartedAt anchor it must see the tool-delivered chat row and
    // end the turn cleanly instead of firing the scary fallback.
    insertChannelDestination('boys-night');
    const { writeMessageOut } = await import('./db/messages-out.js');
    const turnStartedAt = '2026-05-21T00:00:00';
    // Simulate send_file's outbound row, written DURING the turn.
    await writeMessageOut({
      id: 'img-out-1',
      kind: 'chat',
      channel_type: ROUTING.channelType,
      platform_id: ROUTING.platformId,
      content: JSON.stringify({ text: 'Ready to assist.', files: ['x.webp'] }),
    });

    // Agent's result text has no <message> block (it delivered via the
    // tool) — addressed turn, but turnStartedAt is supplied.
    await dispatchResultText('   \n\n   ', ROUTING, /* addressed */ true, turnStartedAt);

    const out = getUndeliveredMessages();
    // The send_file row, plus a silent_turn_complete control row — and
    // crucially NO degraded-fallback chat row.
    const degraded = out.filter((m) => JSON.parse(m.content).text?.includes?.('addressed turn produced no output'));
    expect(degraded).toHaveLength(0);
    const control = out.filter((m) => JSON.parse(m.content).action === 'silent_turn_complete');
    expect(control).toHaveLength(1);
  });

  it('tool delivery suppresses a wrapping retry without addressed attribution', async () => {
    const { writeMessageOut } = await import('./db/messages-out.js');
    const turnStartedAt = '2026-08-11T00:00:00';
    await writeMessageOut({
      id: 'file-out-with-caption',
      kind: 'chat',
      channel_type: ROUTING.channelType,
      platform_id: ROUTING.platformId,
      content: JSON.stringify({ text: 'Image caption', files: ['image.png'] }),
    });

    const result = await dispatchResultText(
      '<internal>File sent with caption.</internal>\n\n<internal-trace>send_file</internal-trace>',
      ROUTING,
      false,
      turnStartedAt,
    );

    expect(result.hasUnwrapped).toBe(false);
    const out = getUndeliveredMessages();
    expect(out.filter((row) => row.kind === 'chat')).toHaveLength(1);
    expect(out.filter((row) => JSON.parse(row.content).action === 'silent_turn_complete')).toHaveLength(1);
  });

  it.each([
    ['Checking availability now.', 'No morning slots were available. Nothing booked.'],
    ['Finance report: new transactions.', 'No morning slots were available. Nothing booked.'],
    ['Daily recap: lots happened today.', 'Recap sent (#29021).'],
  ])('task turn preserves distinct result after earlier send: %s', async (earlier, final) => {
    // A destination is not a task/result identity. Even a receipt-looking
    // summary cannot prove that a co-batched request has been answered.
    insertChannelDestination('boys-night');
    const { writeMessageOut } = await import('./db/messages-out.js');
    await writeMessageOut({
      id: 'earlier-task-send',
      kind: 'chat',
      channel_type: ROUTING.channelType,
      platform_id: ROUTING.platformId,
      content: JSON.stringify({ text: earlier }),
    });
    await dispatchResultText(
      `<message to="boys-night">${final}</message>`,
      ROUTING,
      false,
      '2026-06-10T00:00:00',
      false,
      true,
    );
    const rows = getUndeliveredMessages().filter((m) => m.kind === 'chat');
    expect(rows.map((m) => JSON.parse(m.content).text)).toEqual([earlier, final]);
  });

  it('task turn still suppresses the same recap already sent via tool', async () => {
    insertChannelDestination('boys-night');
    const { writeMessageOut } = await import('./db/messages-out.js');
    await writeMessageOut({
      id: 'recap-task-send',
      kind: 'chat',
      channel_type: ROUTING.channelType,
      platform_id: ROUTING.platformId,
      content: JSON.stringify({ text: 'Daily recap: lots happened today.' }),
    });
    await dispatchResultText(
      '<message to="boys-night">Daily recap: lots happened today.</message>',
      ROUTING,
      false,
      '2026-06-10T00:00:00',
      false,
      true,
    );
    expect(getUndeliveredMessages().filter((m) => m.kind === 'chat')).toHaveLength(1);
  });

  it('task turn permits multiple different final blocks to one destination', async () => {
    insertChannelDestination('boys-night');
    await dispatchResultText(
      '<message to="boys-night">First task result.</message><message to="boys-night">Second task result.</message>',
      ROUTING,
      false,
      '2026-06-10T00:00:00',
      false,
      true,
    );
    expect(getUndeliveredMessages().filter((m) => m.kind === 'chat')).toHaveLength(2);
  });

  it('chat turn (not task): a final <message> after a mid-turn tool send to the same destination is NOT suppressed', async () => {
    // The task-turn suppression must NOT bleed into chat turns: an addressed
    // chat turn may legitimately send a file/message via a tool and then a
    // separate follow-up <message> to the same channel. Task turns now use
    // the same destination-and-body dedup, not an exactly-one-message cap.
    insertChannelDestination('boys-night');
    const { writeMessageOut } = await import('./db/messages-out.js');
    const turnStartedAt = '2026-06-10T00:00:00';
    await writeMessageOut({
      id: 'tool-out-1',
      kind: 'chat',
      channel_type: ROUTING.channelType,
      platform_id: ROUTING.platformId,
      content: JSON.stringify({ text: 'Here is the file.', files: ['x.pdf'] }),
    });

    await dispatchResultText(
      '<message to="boys-night">And here is the follow-up note.</message>',
      ROUTING,
      /* addressed */ true,
      turnStartedAt,
      /* compactedDuringTurn */ false,
      /* taskTurn */ false,
    );

    const out = getUndeliveredMessages();
    const followup = out.filter((m) => {
      try {
        return JSON.parse(m.content).text === 'And here is the follow-up note.';
      } catch {
        return false;
      }
    });
    expect(followup).toHaveLength(1);
  });

  it('addressed + <internal>-only output: sends scoped failure fallback', async () => {
    insertChannelDestination('boys-night');

    await dispatchResultText('<internal>I cannot answer this, search failed</internal>', ROUTING, true);

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].kind).toBe('chat');
    expect(JSON.parse(out[0].content).text).toBe(
      "I couldn't complete that request or produce a reliable reply. Please try again.",
    );
  });

  it('addressed + compacted + internal-only output: stays silent after tool delivery completed the turn', async () => {
    insertChannelDestination('boys-night');
    const { writeMessageOut } = await import('./db/messages-out.js');
    const turnStartedAt = '2026-06-07 20:04:00';
    await writeMessageOut({
      id: 'progress-ack',
      kind: 'chat',
      channel_type: ROUTING.channelType,
      platform_id: ROUTING.platformId,
      content: JSON.stringify({ text: 'Here are the requested photos.', files: ['one.jpg', 'two.jpg'] }),
    });

    await dispatchResultText(
      '<internal>Resumed after compaction; the requested action may have completed.</internal>',
      ROUTING,
      true,
      turnStartedAt,
      true,
    );

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(2);
    expect(JSON.parse(out[1].content)).toEqual({ action: 'silent_turn_complete' });
  });

  it('addressed + compacted + internal-only output: notifies when nothing was delivered', async () => {
    insertChannelDestination('boys-night');

    await dispatchResultText(
      '<internal>Compacted before the requested action could be confirmed.</internal>',
      ROUTING,
      true,
      '2026-06-07 20:04:00',
      true,
    );

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0].content).text).toContain('compacted before I could send a final status update');
  });

  it('NOT addressed + zero output: keeps silent_turn_complete (ambient/maintenance unchanged)', async () => {
    insertChannelDestination('boys-night');

    // Same empty turn, but not addressed (ambient group lull / task).
    await dispatchResultText('   \n\n   ', ROUTING, /* addressed */ false);

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].kind).toBe('system');
    expect(JSON.parse(out[0].content)).toEqual({ action: 'silent_turn_complete' });
  });

  it('addressed defaults to false: omitting the arg preserves prior silent behavior', async () => {
    insertChannelDestination('boys-night');

    // No third arg — every pre-existing caller/test path.
    await dispatchResultText('<internal>silent</internal>', ROUTING);

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0].content).action).toBe('silent_turn_complete');
  });

  it('addressed + a real <message> block: normal delivery, no fallback (addressed satisfied)', async () => {
    insertChannelDestination('boys-night');

    await dispatchResultText('<message to="boys-night">Here is your answer.</message>', ROUTING, true);

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].kind).toBe('chat');
    const text = JSON.parse(out[0].content).text;
    expect(text).toBe('Here is your answer.');
    expect(text).not.toContain('addressed turn produced no output');
  });

  it('addressed + zero output but no origin channel: emits only silent control row', async () => {
    const blankRouting: RoutingContext = {
      platformId: null,
      channelType: null,
      threadId: null,
      inReplyTo: null,
    };

    await dispatchResultText('   ', blankRouting, true);

    // No channel to deliver fallback text to, so the runner emits only an
    // internal control row and does not fabricate a chat destination.
    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].kind).toBe('system');
    expect(out[0].channel_type).toBeNull();
    expect(out[0].platform_id).toBeNull();
    expect(JSON.parse(out[0].content)).toEqual({
      action: 'silent_turn_complete',
    });
  });
});

describe('isAwaitingSensitiveConfirmation (false-degraded suppression detector)', () => {
  it('matches the model\'s standard "waiting for <provider> confirmation" internal note', () => {
    expect(isAwaitingSensitiveConfirmation('<internal>Waiting for Google Calendar confirmation.</internal>')).toBe(
      true,
    );
    expect(isAwaitingSensitiveConfirmation('Waiting for iXACT confirmation')).toBe(true);
  });

  it("matches the gate's verbatim pending-result language", () => {
    expect(
      isAwaitingSensitiveConfirmation("`google_call` is awaiting the user's confirmation (a prompt is shown in chat)."),
    ).toBe(true);
    expect(isAwaitingSensitiveConfirmation('A confirm prompt has been posted in the chat.')).toBe(true);
  });

  it('does NOT match a genuine tool failure / no-answer turn (the real degraded case must survive)', () => {
    expect(
      isAwaitingSensitiveConfirmation(
        '<internal>search_conversations returned nothing and I have no answer.</internal>',
      ),
    ).toBe(false);
    expect(isAwaitingSensitiveConfirmation('the calendar API returned a 500 error')).toBe(false);
    expect(isAwaitingSensitiveConfirmation('')).toBe(false);
    // Mentions "confirm" but not as a pending-gate pause — must not
    // over-match and silence a real reply.
    expect(isAwaitingSensitiveConfirmation('I booked it. Can you confirm the date works for you?')).toBe(false);
  });

  it('matches the verbatim Boys Night 2026-08-01 text that slipped through', () => {
    // The live false failure. Every pre-fix pattern missed by a word or a
    // sentence boundary: the model wrote "Waiting **on**" (not "waiting
    // for"), and the period right after "prompt" stopped `[^.]*` from
    // reaching a pending-ish qualifier.
    expect(
      isAwaitingSensitiveConfirmation(
        '<internal>Precedent confirmed: same pattern as August. Waiting on the calendarList ' +
          'confirmation prompt. Ending turn without commentary per tool instruction.</internal>',
      ),
    ).toBe(true);
  });

  it('matches common paraphrases of the same pause', () => {
    expect(isAwaitingSensitiveConfirmation('<internal>Waiting on Google confirmation.</internal>')).toBe(true);
    expect(isAwaitingSensitiveConfirmation('Awaiting your confirmation.')).toBe(true);
    expect(isAwaitingSensitiveConfirmation('The confirmation card is up.')).toBe(true);
    expect(isAwaitingSensitiveConfirmation('Ending my turn without commentary.')).toBe(true);
  });
});

describe('confirmation-gate state (authoritative tool-result signal)', () => {
  it('flags the turn from the gate tool result, independent of model prose', () => {
    resetConfirmationGateState();
    expect(confirmationGatePaused()).toBe(false);
    // Verbatim gate pending-result, as the tool returns it.
    noteToolResult(
      "`google_call` is awaiting the user's confirmation (a prompt is already shown in chat). " +
        'Do NOT message the user about it and do NOT re-issue this call. End your turn now without commentary.',
      isAwaitingSensitiveConfirmation,
    );
    expect(confirmationGatePaused()).toBe(true);
  });

  it('ignores ordinary tool results and resets between turns', () => {
    resetConfirmationGateState();
    noteToolResult('{"items":[{"id":"tico","summary":"Tico"}]}', isAwaitingSensitiveConfirmation);
    noteToolResult('', isAwaitingSensitiveConfirmation);
    expect(confirmationGatePaused()).toBe(false);

    noteToolResult("is awaiting the user's confirmation", isAwaitingSensitiveConfirmation);
    expect(confirmationGatePaused()).toBe(true);
    // Reset is load-bearing: a sticky flag would silence the safety net for
    // genuinely broken later turns in the same container.
    resetConfirmationGateState();
    expect(confirmationGatePaused()).toBe(false);
  });
});

describe('shouldKeepaliveBridge', () => {
  // Guards the post-result keep-warm wedge fix (2026-05-20). The
  // keepalive's only job is bridging legitimate LLM-only gaps; past the
  // inactivity window it MUST step aside so host-sweep's stop-idle path
  // can fire on a stalled half-open stream. See STREAM_INACTIVITY_MS in
  // poll-loop.ts for the full incident context.
  const INACTIVITY = 5 * 60_000;

  it('bridges while the stream is freshly active', () => {
    const now = 1_000_000_000;
    expect(shouldKeepaliveBridge({ lastEventAt: now, now, inactivityMs: INACTIVITY })).toBe(true);
    expect(shouldKeepaliveBridge({ lastEventAt: now - 1_000, now, inactivityMs: INACTIVITY })).toBe(true);
  });

  it('bridges up to and including the inactivity boundary (slow LLM-only window stays alive)', () => {
    const now = 1_000_000_000;
    // Exactly at the boundary still counts as "recent enough" — a
    // healthy slow generation must not be killed by an off-by-one.
    expect(shouldKeepaliveBridge({ lastEventAt: now - INACTIVITY, now, inactivityMs: INACTIVITY })).toBe(true);
  });

  it('stops bridging once the inactivity window is exceeded (stalled half-open stream)', () => {
    const now = 1_000_000_000;
    expect(shouldKeepaliveBridge({ lastEventAt: now - INACTIVITY - 1, now, inactivityMs: INACTIVITY })).toBe(false);
    // Two-hour stall — the exact 2026-05-20 incident shape.
    expect(shouldKeepaliveBridge({ lastEventAt: now - 2 * 60 * 60_000, now, inactivityMs: INACTIVITY })).toBe(false);
  });
});

/**
 * Build a one-shot stub query that yields init + a single result event, then
 * ends. `pushes` records any follow-ups the loop tried to inject (e.g. the
 * re-wrap nudge), so a test can assert the loop did NOT re-hammer.
 */
function makeResultQuery(result: ProviderEvent): { query: AgentQuery; pushes: string[] } {
  const pushes: string[] = [];
  async function* events(): AsyncGenerator<ProviderEvent> {
    yield { type: 'init', continuation: 'sess-1' };
    yield result;
  }
  return {
    pushes,
    query: {
      push: (m: string) => {
        pushes.push(m);
      },
      end: () => {},
      events: events(),
      abort: () => {},
    },
  };
}

const ERR_ROUTING = {
  platformId: 'chan-1',
  channelType: 'discord',
  threadId: null,
  inReplyTo: 'm1',
};

const AGENT_ROUTING = { platformId: 'ag-a', channelType: 'agent', threadId: null, inReplyTo: 'm1' };

it('does not push accumulated-only follow-ups into an active query', async () => {
  const pushes: string[] = [];

  async function* events(): AsyncGenerator<ProviderEvent> {
    yield { type: 'init', continuation: 'sess-1' };
    insertMessage('m1', 'chat', { sender: 'A', text: 'context only' }, { trigger: 0 });
    await new Promise((resolve) => setTimeout(resolve, 750));
  }

  await processQuery(
    {
      push: (message) => pushes.push(message),
      end: () => {},
      events: events(),
      abort: () => {},
    },
    ERR_ROUTING,
    [],
    'claude',
    null,
    false,
    'TestBot',
    [],
    null,
    undefined,
    'prompt',
    undefined,
  );

  expect(pushes).toHaveLength(0);
  expect(getPendingMessages().map((m) => m.id)).toEqual(['m1']);
});

describe('error result with no <message> envelope', () => {
  function initialRows() {
    insertMessage('m1', 'chat', { senderId: 'discord:one', text: 'original request' });
    insertMessage('context', 'chat', { senderId: 'discord:two', text: 'ambient text' }, { trigger: 0 });
    getInboundDb().exec("UPDATE messages_in SET platform_id = 'chan-1', channel_type = 'discord'");
    return getPendingMessages();
  }

  it('does not infer provenance from a prompt alone', async () => {
    const { query } = makeResultQuery({ type: 'result', text: null, isError: true });
    const routing = { ...ERR_ROUTING, senderId: 'discord:one' };
    await processQuery(query, routing, ['m1'], 'mock', undefined, '<message>x</message>');
    expect(getAgentMailbox().operations.getState(FAILED_TURN_KEY)).toBeUndefined();
  });

  it('a resend into the still-open query retires that route marker', async () => {
    const rows = initialRows();
    const pushes: string[] = [];
    async function* events(): AsyncGenerator<ProviderEvent> {
      yield { type: 'init', continuation: 'sess-1' };
      yield { type: 'result', text: null, isError: true };
      expect(getAgentMailbox().operations.getState(FAILED_TURN_KEY)?.value).toContain('original request');
      insertMessage('m2', 'chat', { senderId: 'discord:one', text: 'resend' });
      getInboundDb()
        .prepare("UPDATE messages_in SET platform_id = 'chan-1', channel_type = 'discord' WHERE id = 'm2'")
        .run();
      const deadline = Date.now() + 2500;
      while (pushes.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
      yield { type: 'result', text: '<message to="discord-test">answered</message>' };
    }
    await processQuery(
      { push: (m) => pushes.push(m), end: () => {}, events: events(), abort: () => {} },
      extractRouting(rows),
      rows.map((row) => row.id),
      'claude',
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
    );
    expect(pushes[0]).toContain('resend');
    expect(pushes.some((p) => p.includes('<failed_request>'))).toBe(false);
    expect(getAgentMailbox().operations.getState(FAILED_TURN_KEY)).toBeUndefined();
  });

  it('delivers a safe failure notice to the triggering channel and does not nudge', async () => {
    const budgetText = 'Spending limit reached. Add your own key at https://example.com/keys';
    const { query, pushes } = makeResultQuery({ type: 'result', text: budgetText, isError: true });
    const rows = initialRows();
    const routing = extractRouting(rows);
    await processQuery(
      query,
      routing,
      rows.map((row) => row.id),
      'claude',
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
    );

    const out = getUndeliveredMessages();
    const delivered = out.filter((row) => row.kind === 'chat');
    expect(delivered).toHaveLength(1);
    expect(JSON.parse(delivered[0].content)).toEqual({
      text: "Sorry, I hit a problem and couldn't finish that. Please send it again.",
      failureNotice: true,
    });
    expect(delivered[0].platform_id).toBe('chan-1');
    expect(delivered[0].channel_type).toBe('discord');
    // No re-wrap nudge — an error result must not re-hammer the gateway.
    expect(pushes).toHaveLength(0);
    // B(ii) prototype: the failed request is remembered for the next turn on
    // this route only, and nothing is sent or retried on its own.
    expect(getAgentMailbox().operations.getState(FAILED_TURN_KEY)).toBeDefined();
    expect(consumeFailedTurnNotice({ ...routing, senderId: 'discord:two' })).toBeUndefined();
    const reminder = consumeFailedTurnNotice(routing);
    expect(reminder).toContain('>original request</message>');
    expect(reminder).not.toContain('ambient text');
    expect(getUndeliveredMessages().filter((row) => row.kind === 'chat')).toHaveLength(1);
  });

  it('suppresses a terminal error result for a task-only turn', async () => {
    const { query, pushes } = makeResultQuery({
      type: 'result',
      text: 'Both claude and codex have reached their usage limits.',
      isError: true,
    });

    await processQuery(
      query,
      ERR_ROUTING,
      ['task-1'],
      'claude',
      null,
      false,
      'TestBot',
      [
        {
          seriesId: 'series-1',
          taskId: 'task-1',
          dispatched: [],
          assistantText: null,
          written: false,
        },
      ],
      null,
      undefined,
      'task prompt',
      undefined,
    );

    expect(getUndeliveredMessages().filter((row) => row.kind === 'chat')).toHaveLength(0);
    expect(pushes).toHaveLength(0);
    expect(getAgentMailbox().operations.getState(FAILED_TURN_KEY)).toBeUndefined();
  });

  // Danielle DM, 2026-09-24: the revoked OneCLI Claude token produced this
  // exact result text, which was posted verbatim to a user.
  const REVOKED = 'Failed to authenticate. API Error: 401 OAuth access token has been revoked.';

  function systemActions(): Array<Record<string, unknown>> {
    return getUndeliveredMessages()
      .filter((row) => row.kind === 'system')
      .map((row) => JSON.parse(row.content) as Record<string, unknown>);
  }

  it('replaces a revoked-credential error with a plain notice and alerts the host', async () => {
    const { query, pushes } = makeResultQuery({ type: 'result', text: REVOKED, isError: true });

    await processQuery(
      query,
      ERR_ROUTING,
      ['m1'],
      'claude',
      null,
      false,
      'TestBot',
      [],
      null,
      undefined,
      'prompt',
      undefined,
    );

    const chats = getUndeliveredMessages().filter((row) => row.kind === 'chat');
    expect(chats).toHaveLength(1);
    expect(JSON.parse(chats[0].content).text).toBe(AUTH_FAILURE_USER_TEXT);
    expect(chats[0].content).not.toContain('401');
    const alerts = systemActions().filter((a) => a.action === 'provider_auth_failure');
    expect(alerts).toEqual([
      { action: 'provider_auth_failure', provider: 'claude', failedOverTo: null, turnKind: 'chat' },
    ]);
    expect(pushes).toHaveLength(0);
  });

  // Danielle DM / Oct 26 Discord: a non-auth failure notice reached the user
  // with no operator alert. Every non-auth notice now raises one bounded alert.
  const STALL =
    'Provider invocation failed (unknown); upstream details withheld; Provider diagnostic={"classification":"unknown","status":200,"terminationSource":"local_no_output_deadline","noRetryReason":"no_output_deadline","provider":"openai-codex"}';

  it('alerts the operator once, without content, when a non-auth failure notice reaches a user', async () => {
    const { query } = makeResultQuery({ type: 'result', text: STALL, isError: true });
    await processQuery(query, ERR_ROUTING, ['m1'], 'pi_rpc', null, false, 'TestBot', [], null, undefined, 'prompt', undefined);

    const chats = getUndeliveredMessages().filter((row) => row.kind === 'chat');
    expect(chats).toHaveLength(1);
    expect(JSON.parse(chats[0].content).failureNotice).toBe(true);
    const alerts = systemActions().filter((a) => a.action === 'failure_notice_delivered');
    expect(alerts).toEqual([
      {
        action: 'failure_notice_delivered',
        errorClass: 'unknown/no_output_deadline',
        provider: 'pi_rpc',
        channelType: ERR_ROUTING.channelType,
      },
    ]);
    expect(JSON.stringify(alerts)).not.toContain('withheld');
    expect(systemActions().filter((a) => a.action === 'provider_auth_failure')).toHaveLength(0);
  });

  // Escalation 2026-10-14: an error result's raw provider text (API body,
  // request id, provider names) was posted verbatim to users.
  const RAW_PROVIDER_ERROR =
    'API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"},"request_id":"req_011CTestRequestId"} at https://api.anthropic.com/v1/messages (claude-opus-4)';

  it('sends a clean notice for a raw provider error and keeps the raw detail in the operator alert', async () => {
    const { query } = makeResultQuery({ type: 'result', text: null, isError: true, error: RAW_PROVIDER_ERROR });
    await processQuery(query, ERR_ROUTING, ['m1'], 'claude', null, false, 'TestBot', [], null, undefined, 'prompt', undefined);

    const chats = getUndeliveredMessages().filter((row) => row.kind === 'chat');
    expect(chats).toHaveLength(1);
    expect(JSON.parse(chats[0].content)).toEqual({ text: OVERLOADED_USER_TEXT, failureNotice: true });
    const text = JSON.parse(chats[0].content).text as string;
    for (const leak of ['500', 'req_', 'http', 'claude', 'api_error', '{']) expect(text).not.toContain(leak);
    const alerts = systemActions().filter((a) => a.action === 'failure_notice_delivered');
    expect(alerts).toHaveLength(1);
    expect(alerts[0].errorClass).toBe('upstream_unavailable');
    expect(alerts[0].rawError).toBe(RAW_PROVIDER_ERROR);
  });

  it('maps the dual usage-limit error (which names both providers) to the plain rate-limit notice', async () => {
    const { query } = makeResultQuery({
      type: 'result',
      text: null,
      isError: true,
      error: 'Both claude and codex have reached their usage limits. Please try again after one of the limits resets.',
    });
    await processQuery(query, ERR_ROUTING, ['m1'], 'claude', null, false, 'TestBot', [], null, undefined, 'prompt', undefined);
    const chats = getUndeliveredMessages().filter((row) => row.kind === 'chat');
    expect(chats.map((row) => JSON.parse(row.content).text)).toEqual([RATE_LIMIT_USER_TEXT]);
    expect(systemActions().find((a) => a.action === 'failure_notice_delivered')?.rawError).toContain('codex');
  });

  it('leaves auth failure notices to the provider_auth_failure alert', async () => {
    const { query } = makeResultQuery({ type: 'result', text: REVOKED, isError: true });
    await processQuery(query, ERR_ROUTING, ['m1'], 'claude', null, false, 'TestBot', [], null, undefined, 'prompt', undefined);
    expect(systemActions().filter((a) => a.action === 'failure_notice_delivered')).toHaveLength(0);
    expect(systemActions().filter((a) => a.action === 'provider_auth_failure')).toHaveLength(1);
  });

  it('does not dispatch raw credential errors hidden inside a message envelope', async () => {
    const { query } = makeResultQuery({
      type: 'result',
      text: `<message to="current">${REVOKED}</message>`,
      isError: true,
    });
    await processQuery(
      query,
      ERR_ROUTING,
      ['m1'],
      'claude',
      null,
      false,
      'TestBot',
      [],
      null,
      undefined,
      'prompt',
      undefined,
    );
    const chats = getUndeliveredMessages().filter((row) => row.kind === 'chat');
    expect(chats).toHaveLength(1);
    expect(JSON.parse(chats[0].content).text).toBe(AUTH_FAILURE_USER_TEXT);
    expect(JSON.stringify(systemActions())).not.toContain(REVOKED);
  });

  it('alerts the host but stays silent in-channel for a task-only auth failure', async () => {
    const { query } = makeResultQuery({ type: 'result', text: REVOKED, isError: true });

    await processQuery(
      query,
      ERR_ROUTING,
      ['task-1'],
      'claude',
      null,
      false,
      'TestBot',
      [{ seriesId: 'series-1', taskId: 'task-1', dispatched: [], assistantText: null, written: false }],
      null,
      undefined,
      'task prompt',
      undefined,
    );

    expect(getUndeliveredMessages().filter((row) => row.kind === 'chat')).toHaveLength(0);
    const alerts = systemActions().filter((a) => a.action === 'provider_auth_failure');
    expect(alerts).toHaveLength(1);
    expect(alerts[0].turnKind).toBe('task');
  });

  it('swallows the SDK teardown echo of an already-handled error result (no second post)', async () => {
    async function* events(): AsyncGenerator<ProviderEvent> {
      yield { type: 'init', continuation: 'sess-1' };
      yield { type: 'result', text: REVOKED, isError: true };
      throw new Error(`Claude Code returned an error result: ${REVOKED}`);
    }
    const query: AgentQuery = { push: () => {}, end: () => {}, events: events(), abort: () => {} };

    const result = await processQuery(
      query,
      ERR_ROUTING,
      ['m1'],
      'claude',
      null,
      false,
      'TestBot',
      [],
      null,
      undefined,
      'prompt',
      undefined,
    );

    expect(result.sawResult).toBe(true);
    const chats = getUndeliveredMessages().filter((row) => row.kind === 'chat');
    expect(chats).toHaveLength(1);
    expect(JSON.parse(chats[0].content).text).toBe(AUTH_FAILURE_USER_TEXT);
  });

  it('still throws a different failure that follows an error result', async () => {
    async function* events(): AsyncGenerator<ProviderEvent> {
      yield { type: 'init', continuation: 'sess-1' };
      yield { type: 'result', text: REVOKED, isError: true };
      throw new Error('Claude Code process exited with code 1');
    }
    const query: AgentQuery = { push: () => {}, end: () => {}, events: events(), abort: () => {} };

    await expect(
      processQuery(
        query,
        ERR_ROUTING,
        ['m1'],
        'claude',
        null,
        false,
        'TestBot',
        [],
        null,
        undefined,
        'prompt',
        undefined,
      ),
    ).rejects.toThrow('exited with code 1');
  });

  it.each([
    '<internal>PRIVATE THOUGHTS</internal>\n\nOpenCode prompt failed: {"responseHeaders":{"authorization":"fixture-secret"}}',
    'Unwrapped private reasoning\n\n{"responseBody":"fixture-secret"}',
    '',
  ])('keeps failed-turn scratchpad and diagnostics out of chat: %s', async (text) => {
    const { query, pushes } = makeResultQuery({ type: 'result', text, isError: true });
    const exchanges: ProviderExchange[] = [];
    await processQuery(query, ERR_ROUTING, ['m1'], 'mock', (exchange) => exchanges.push(exchange), 'prompt', undefined);
    expect(getUndeliveredMessages().map((row) => JSON.parse(row.content).text)).toEqual([
      "Sorry, I hit a problem and couldn't finish that. Please send it again.",
    ]);
    expect(exchanges).toHaveLength(1);
    expect(exchanges[0].status).toBe('error');
    expect(exchanges[0].result).toBe(text);
    expect(pushes).toHaveLength(0);
  });

  it('delivers completed wrapped output and one safe notice while archiving failure exactly once', async () => {
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
      VALUES ('main', 'main', 'channel', 'discord', 'chan-1', NULL)`,
      )
      .run();
    const text = '<message to="main">Completed before failure.</message>\n\nBackend failed.';
    const { query, pushes } = makeResultQuery({ type: 'result', text, isError: true });
    const exchanges: ProviderExchange[] = [];
    await processQuery(query, ERR_ROUTING, ['m1'], 'mock', (exchange) => exchanges.push(exchange), 'prompt', undefined);
    expect(
      getUndeliveredMessages()
        .filter((row) => row.kind === 'chat')
        .map((row) => JSON.parse(row.content).text),
    ).toEqual(['Completed before failure.', "Sorry, I hit a problem and couldn't finish that. Please send it again."]);
    expect(exchanges).toEqual([{ prompt: 'prompt', result: text, continuation: 'sess-1', status: 'error' }]);
    expect(pushes).toHaveLength(0);
  });

  it('sanitizes the upstream dedicated auth-error field and emits metadata-only alerting', async () => {
    const { query } = makeResultQuery({ type: 'result', text: null, error: REVOKED, isError: true });
    await processQuery(
      query,
      ERR_ROUTING,
      ['m1'],
      'claude',
      null,
      false,
      'TestBot',
      [],
      null,
      undefined,
      'prompt',
      undefined,
    );
    expect(
      getUndeliveredMessages()
        .filter((row) => row.kind === 'chat')
        .map((row) => JSON.parse(row.content).text),
    ).toEqual([AUTH_FAILURE_USER_TEXT]);
    expect(systemActions().filter((a) => a.action === 'provider_auth_failure')).toHaveLength(1);
    expect(JSON.stringify(systemActions())).not.toContain(REVOKED);
  });

  it.each([
    ['provider error', 'billing hard-stop', 'billing hard-stop'],
    ['fallback text', undefined, "Sorry, I hit a problem and couldn't finish that. Please send it again."],
  ])('logs a skipped notice once when answering a failure notice: %s', async (_label, error, expected) => {
    const { query } = makeResultQuery({ type: 'result', text: '', isError: true, error });
    const noticeRouting = { ...AGENT_ROUTING, failureNoticeWake: true };
    const lines: string[] = [];
    const spy = spyOn(console, 'error').mockImplementation((line) => {
      lines.push(String(line));
    });
    try {
      await processQuery(query, noticeRouting, ['m1'], 'mock', undefined, 'prompt', undefined);
    } finally {
      spy.mockRestore();
    }

    expect(lines.filter((line) => line.includes(expected))).toHaveLength(1);
    expect(getUndeliveredMessages()).toHaveLength(0);
  });

  it('still nudges (and does not deliver) a normal unwrapped result', async () => {
    const { query, pushes } = makeResultQuery({ type: 'result', text: 'bare text, no envelope' });

    await processQuery(
      query,
      ERR_ROUTING,
      ['m1'],
      'claude',
      null,
      false,
      'TestBot',
      [],
      null,
      undefined,
      'prompt',
      undefined,
    );

    expect(getUndeliveredMessages().filter((row) => row.kind === 'chat')).toHaveLength(0);
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toContain('was not delivered');
  });
});

describe('a2a failure notices (never answer a notice with a notice)', () => {
  function insertRow(
    id: string,
    content: object | string,
    channelType: string | null,
    platformId: string | null,
    opts: { trigger?: 0 | 1; onWake?: 0 | 1 } = {},
  ): void {
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, trigger, on_wake, content)
         VALUES (?, 'chat', datetime('now'), 'pending', ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        platformId,
        channelType,
        opts.trigger ?? 1,
        opts.onWake ?? 0,
        typeof content === 'string' ? content : JSON.stringify(content),
      );
  }

  /** One failing turn over every pending row, as the poll loop would run it. */
  async function failTurn(): Promise<void> {
    const rows = getPendingMessages(true);
    const { query } = makeResultQuery({ type: 'result', text: '', isError: true, error: 'Incorrect API key' });
    await processQuery(query, extractRouting(rows), [], 'mock', undefined, 'prompt', undefined);
    markCompleted(rows.map((m) => m.id));
  }

  /** Outbound agent-route rows; routeToSession then starts a fresh inbox. */
  function agentOutbound(): Array<{ platform_id: string | null; content: string }> {
    return getUndeliveredMessages().filter((m) => m.channel_type === 'agent');
  }

  /** The host's a2a route: a fresh session inbox, content passed unchanged. */
  function routeToSession(content: string, fromAgent: string, id: string): void {
    closeSessionDb();
    initTestSessionDb();
    insertRow(id, content, 'agent', fromAgent);
  }

  it('A asks B, B fails: A gets exactly one notice, and a failure there sends nothing back', async () => {
    // B's session: A's request arrives and B's turn fails.
    insertRow('a2a-1', { text: 'please summarize the report', sender: 'A' }, 'agent', 'ag-a');
    await failTurn();
    const toA = agentOutbound();
    expect(toA).toHaveLength(1);
    expect(toA[0].platform_id).toBe('ag-a');
    // The raw provider error never crosses to the other agent either.
    expect(JSON.parse(toA[0].content)).toEqual({ text: GENERIC_FAILURE_NOTICE, failureNotice: true });

    // A's session: the notice arrives from B and A's turn fails too.
    routeToSession(toA[0].content, 'ag-b', 'a2a-2');
    const lines: string[] = [];
    const spy = spyOn(console, 'error').mockImplementation((line) => {
      lines.push(String(line));
    });
    try {
      await failTurn();
    } finally {
      spy.mockRestore();
    }
    expect(getUndeliveredMessages()).toHaveLength(0);
    expect(lines.filter((line) => line.includes('notice not sent'))).toHaveLength(1);
  });

  it('a self-addressed restart message that fails stops after one notice', async () => {
    const restart = { text: 'verify the new tool', sender: 'system', senderId: 'system' };
    insertRow('restart-1', restart, 'agent', 'ag-self', { onWake: 1 });
    let notices = 0;
    for (let hop = 0; hop < 5; hop++) {
      await failTurn();
      const out = agentOutbound();
      if (out.length === 0) break;
      notices += out.length;
      // Self-send: the host routes the notice straight back to this session.
      routeToSession(out[0].content, 'ag-self', `a2a-hop-${hop}`);
    }
    expect(notices).toBe(1);
  });

  it('a batch mixing a failure notice with a real message still gets a notice', async () => {
    insertRow('n1', { text: 'Incorrect API key', failureNotice: true }, 'agent', 'ag-b');
    insertRow('m2', { text: 'any update?', sender: 'Alice' }, 'discord', 'chan-1');
    await failTurn();
    const out = getUndeliveredMessages().filter((row) => row.kind === 'chat');
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0].content).failureNotice).toBe(true);
    // The requester hears about it, not the agent whose notice came first.
    expect([out[0].channel_type, out[0].platform_id, out[0].in_reply_to]).toEqual(['discord', 'chan-1', 'm2']);
  });

  it.each([
    ['accumulated context', { channelType: 'discord', platformId: 'chan-1', trigger: 0 as 0 | 1 }],
    ['a cross-session echo', { channelType: 'session-echo', platformId: null, trigger: 1 as 0 | 1 }],
  ])('%s riding along with a failure notice does not earn a notice', async (_label, extra) => {
    insertRow('c1', { text: 'context', sender: 'Bob' }, extra.channelType, extra.platformId, {
      trigger: extra.trigger,
    });
    insertRow('n1', { text: 'Incorrect API key', failureNotice: true }, 'agent', 'ag-b');
    await failTurn();
    expect(getUndeliveredMessages()).toHaveLength(0);
  });

  it('a plain agent route still gets its notice', async () => {
    const { query } = makeResultQuery({ type: 'result', text: '', isError: true });
    await processQuery(query, AGENT_ROUTING, ['m1'], 'mock', undefined, 'prompt', undefined);
    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].channel_type).toBe('agent');
    expect(out[0].platform_id).toBe('ag-a');
  });

  it('context between a leading notice and the request does not take the route', () => {
    const row = (id: string, channel: string, platform: string, trigger: number, content: object) =>
      ({
        id,
        kind: 'chat',
        trigger,
        channel_type: channel,
        platform_id: platform,
        thread_id: null,
        content: JSON.stringify(content),
      }) as unknown as MessageInRow;
    const routing = extractRouting([
      row('n1', 'agent', 'ag-b', 1, { text: 'Incorrect API key', failureNotice: true }),
      row('c1', 'discord', 'chan-x', 0, { text: 'context' }),
      row('m2', 'discord', 'chan-1', 1, { text: 'any update?' }),
    ]);
    expect([routing.platformId, routing.inReplyTo, routing.failureNoticeWake]).toEqual(['chan-1', 'm2', false]);
  });

  it('a failure notice is never a runner command', () => {
    insertRow('n1', { text: '/clear is required before retrying', failureNotice: true }, 'agent', 'ag-b');
    insertRow('n2', { text: '/compact failed', failureNotice: true }, 'agent', 'ag-b');
    const [clearLike, compactLike] = getPendingMessages();
    expect(isClearCommand(clearLike)).toBe(false);
    expect(isRunnerCommand(compactLike, 'claude')).toBe(false);
  });

  it.each([
    ['{"text":"hi","failureNotice":"true"}', false],
    ['{"text":"hi","failureNotice":true}', true],
    ['not json', false],
    ['null', false],
  ])('extractRouting reads the marker strictly: %s', (content, expected) => {
    insertRow('x1', content, 'agent', 'ag-b');
    expect(extractRouting(getPendingMessages()).failureNoticeWake).toBe(expected);
  });
});

/**
 * Local-file-link salvage on the `<message>` dispatch path (2026-08-19,
 * Nicole DM). The MCP `send_message` path is covered in mcp-tools/core.test.ts;
 * this is the other writer of agent-authored chat text.
 */
describe('dispatchResultText — local-file-link salvage', () => {
  const ROUTING: RoutingContext = {
    platformId: 'telegram:8669837947',
    channelType: 'telegram',
    threadId: null,
    inReplyTo: 'm1',
  };

  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'poll-loop-file-links-'));
    fs.mkdirSync(path.join(tmp, 'agent', 'output'), { recursive: true });
    process.env.NANOCLAW_OUTBOX_ROOT = path.join(tmp, 'outbox');
    process.env.NANOCLAW_WORKSPACE_ROOT = path.join(tmp, 'agent');
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
         VALUES ('nicole-dm', 'nicole-dm', 'channel', ?, ?, NULL)`,
      )
      .run(ROUTING.channelType!, ROUTING.platformId!);
  });

  afterEach(() => {
    delete process.env.NANOCLAW_OUTBOX_ROOT;
    delete process.env.NANOCLAW_WORKSPACE_ROOT;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const workspaceFile = (name: string, contents = 'bytes'): string => {
    const full = path.join(tmp, 'agent', 'output', name);
    fs.writeFileSync(full, contents);
    return full;
  };

  it.each(['stream', 'result'])('sweeps decoded links only after removing private %s text', async (path) => {
    const file = workspaceFile('sample.pdf');
    const hidden = workspaceFile('draft.pdf');
    const block =
      `<message to="nicole-dm">&lt;internal&gt;[draft](sandbox:${hidden})&lt;/internal&gt;` +
      `[Q&amp;A](sandbox&#58;${file})</message>`;
    if (path === 'stream') await deliverMidTurnBlocks(block, ROUTING);
    else await dispatchResultText(block, ROUTING);

    const chat = getUndeliveredMessages().filter((row) => row.kind === 'chat');
    expect(chat).toHaveLength(1);
    expect(JSON.parse(chat[0].content)).toEqual({ text: 'Q&A', files: ['sample.pdf'] });
  });

  it('delivers the linked files as attachments and drops the sandbox: markup', async () => {
    const pdf = workspaceFile('card-print.pdf', 'PDF');
    const png = workspaceFile('card-300dpi.png', 'PNG');

    const result = await dispatchResultText(
      `<message to="nicole-dm">Done — recreated at standard business-card size.\n\n` +
        `[Print-ready PDF](sandbox:${pdf})\n\n[300-DPI PNG](sandbox:${png})</message>`,
      ROUTING,
    );

    expect(result.sent).toBe(1);
    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    const content = JSON.parse(out[0].content);
    expect(content.files).toEqual(['card-print.pdf', 'card-300dpi.png']);
    expect(content.text).not.toContain('sandbox:');
    expect(content.text).toContain('Print-ready PDF');
    // The bytes actually landed where the host will look for them.
    expect(fs.readFileSync(path.join(tmp, 'outbox', out[0].id, 'card-print.pdf'), 'utf-8')).toBe('PDF');
  });

  it('drops a link-only block whose file does not exist rather than posting a blank message', async () => {
    const result = await dispatchResultText(
      '<message to="nicole-dm">sandbox:/workspace/agent/gone.pdf</message>',
      ROUTING,
    );

    expect(result.sent).toBe(0);
    const out = getUndeliveredMessages();
    // Only the silent-turn control row — no empty chat message.
    expect(out.every((m) => m.kind === 'system')).toBe(true);
  });

  it('still delivers surrounding prose when the linked file is missing', async () => {
    await dispatchResultText(
      '<message to="nicole-dm">Here you go: [the PDF](sandbox:/workspace/agent/gone.pdf)</message>',
      ROUTING,
    );

    const chat = getUndeliveredMessages().filter((m) => m.kind === 'chat');
    expect(chat).toHaveLength(1);
    const content = JSON.parse(chat[0].content);
    expect(content.text).toBe('Here you go: the PDF');
    expect(content.files).toBeUndefined();
  });

  it('leaves an ordinary message untouched', async () => {
    await dispatchResultText('<message to="nicole-dm">See [the docs](https://example.com/x).</message>', ROUTING);

    const content = JSON.parse(getUndeliveredMessages()[0].content);
    expect(content.text).toBe('See [the docs](https://example.com/x).');
    expect(content.files).toBeUndefined();
  });
});

// September 10 Tico: two scheduled jobs shared one provider turn. Both the
// acknowledgment and the unrelated finance send arrived, but golf's final did not.
describe('co-batched task result delivery', () => {
  it.each([false, true])(
    'keeps final outcome after tool acknowledgment and unrelated task (streamed=%s)',
    async (streamed) => {
      getInboundDb()
        .prepare(
          `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id) VALUES ('tico', 'Tico', 'channel', 'whatsapp', 'tico-chat', NULL)`,
        )
        .run();
      const { writeMessageOut } = await import('./db/messages-out.js');
      const final = '<message to="tico">No morning slots were available. Nothing booked.</message>';
      async function* events(): AsyncGenerator<ProviderEvent> {
        yield { type: 'init', continuation: 'task-session' };
        for (const [id, text] of [
          ['golf-ack', 'Checking availability now.'],
          ['finance-report', 'Finance report: new transactions.'],
        ]) {
          await writeMessageOut({
            id,
            kind: 'chat',
            channel_type: 'whatsapp',
            platform_id: 'tico-chat',
            content: JSON.stringify({ text }),
          });
        }
        if (streamed) yield { type: 'text', text: final };
        yield { type: 'result', text: final };
      }
      const query: AgentQuery = { push: () => {}, end: () => {}, abort: () => {}, events: events() };
      await processQuery(
        query,
        { platformId: null, channelType: null, threadId: 'system:tasks:golf', inReplyTo: null, taskFire: true },
        ['golf-task', 'finance-task'],
        streamed ? 'claude' : 'codex',
        null,
        false,
        'TestBot',
        [
          { seriesId: 'golf', taskId: 'golf-task', dispatched: [], assistantText: null, written: false },
          { seriesId: 'finance', taskId: 'finance-task', dispatched: [], assistantText: null, written: false },
        ],
        null,
        undefined,
        'Check golf and report finance',
        undefined,
        streamed,
      );
      expect(
        getUndeliveredMessages()
          .filter((m) => m.kind === 'chat')
          .map((m) => JSON.parse(m.content).text),
      ).toEqual([
        'Checking availability now.',
        'Finance report: new transactions.',
        'No morning slots were available. Nothing booked.',
      ]);
    },
  );
});

describe('isHandledErrorResultEcho', () => {
  const text = 'Failed to authenticate. API Error: 401 OAuth access token has been revoked.';
  const echo = new Error(`Claude Code returned an error result: ${text}`);

  it('matches the SDK re-throw of the last handled error result', () => {
    expect(isHandledErrorResultEcho(echo, text, 1, false)).toBe(true);
  });

  it('never matches before any result, while a later turn is in flight, or without a handled error', () => {
    expect(isHandledErrorResultEcho(echo, text, 0, false)).toBe(false);
    expect(isHandledErrorResultEcho(echo, text, 1, true)).toBe(false);
    expect(isHandledErrorResultEcho(echo, null, 1, false)).toBe(false);
    expect(isHandledErrorResultEcho(echo, '   ', 1, false)).toBe(false);
    expect(isHandledErrorResultEcho(new Error(`different error containing ${text}`), text, 1, false)).toBe(false);
  });

  it('does not match an unrelated failure', () => {
    expect(isHandledErrorResultEcho(new Error('Claude Code process exited with code 137'), text, 1, false)).toBe(false);
  });
});
