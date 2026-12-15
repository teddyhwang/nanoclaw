/**
 * Delivery race tests.
 *
 * The active poll (1s, running sessions) and the sweep poll (60s, all
 * active sessions) both call deliverSessionMessages. A running session
 * sits in both result sets, so the two timer chains can race on the same
 * outbound row — read-undelivered → call channel API → markDelivered. The
 * INSERT OR IGNORE in markDelivered makes the DB write idempotent, but
 * the channel API has already fired twice → user sees the message twice.
 */
import Database from 'better-sqlite3';
import fs from 'fs';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import type { Adapter, AdapterPostableMessage, RawMessage } from 'chat';

vi.mock('./container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  killContainer: vi.fn(),
  buildAgentGroupImage: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('./config.js', async () => {
  const actual = await vi.importActual<typeof import('./config.js')>('./config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-delivery', GROUPS_DIR: '/tmp/nanoclaw-test-delivery/groups' };
});

const TEST_DIR = '/tmp/nanoclaw-test-delivery';

// The split-reply tests below run a real Chat SDK bridge, which imports the webhook server.
vi.mock('./webhook-server.js', () => ({ registerWebhookAdapter: vi.fn() }));

import {
  initTestDb,
  closeDb,
  runMigrations,
  createAgentGroup,
  createMessagingGroup,
  createMessagingGroupAgent,
  getPendingQuestion,
} from './db/index.js';
import { getDeliveredIds } from './mailbox/sqlite/session-db.js';
import { getDeliveryAttempt } from './db/coordination.js';
import { inboundDbPath, outboundDbPath } from './mailbox/sqlite/paths.js';
import { resolveSession, resolveTaskSession, withMailboxSession } from './session-manager.js';
import {
  deliverSessionMessages,
  registerDeliveryBatchPreview,
  registerPostDeliveryHook,
  setDeliveryAdapter,
  setDeliveryJournal,
} from './delivery.js';
import {
  createChannelDeliveryAdapter,
  initChannelAdapters,
  registerChannelAdapter,
  teardownChannelAdapters,
} from './channels/channel-registry.js';
import { createChatSdkBridge } from './channels/chat-sdk-bridge.js';
import { createDestination } from './modules/agent-to-agent/db/agent-destinations.js';
import { getAgentMailbox } from './mailbox/index.js';
import { log } from './log.js';
import { logId } from './log-id.js';
import { engineEvents } from './engine/events.js';

function openInboundDb(agentGroupId: string, sessionId: string): Database.Database {
  return new Database(inboundDbPath(agentGroupId, sessionId));
}

function now(): string {
  return new Date().toISOString();
}

/** Retries are wall-clock scheduled; freeze only `Date` so timers stay real. */
function freezeDeliveryClock(): void {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
}

/** Step the frozen clock past the longest retry backoff (30s). */
function advancePastRetryBackoff(): void {
  vi.setSystemTime(Date.now() + 31_000);
}

async function seedAgentAndChannel(): Promise<void> {
  await createAgentGroup({
    id: 'ag-1',
    name: 'Test Agent',
    folder: 'test-agent',
    agent_provider: null,
    created_at: now(),
  });
  await createMessagingGroup({
    id: 'mg-1',
    channel_type: 'telegram',
    platform_id: 'telegram:123',
    name: 'Test Chat',
    is_group: 0,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
}

function insertOutbound(
  agentGroupId: string,
  sessionId: string,
  msgId: string,
  inReplyTo: string | null = null,
  text = 'hello',
): void {
  const db = new Database(outboundDbPath(agentGroupId, sessionId));
  db.prepare(
    `INSERT INTO messages_out (id, in_reply_to, timestamp, kind, platform_id, channel_type, content)
     VALUES (?, ?, datetime('now'), 'chat', 'telegram:123', 'telegram', ?)`,
  ).run(msgId, inReplyTo, JSON.stringify({ text }));
  db.close();
}

beforeEach(async () => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  const db = await initTestDb();
  await runMigrations(db);
});

afterEach(async () => {
  vi.useRealTimers();
  await closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

describe('deliverSessionMessages — delivery privacy', () => {
  it('hashes identifiers in success logs but routes and acknowledges the original values', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-private');
    const deliver = vi.fn(async () => 'synthetic-receipt');
    setDeliveryAdapter({ deliver });
    const info = vi.spyOn(log, 'info').mockImplementation(() => {});
    try {
      await deliverSessionMessages(session);
      expect(deliver.mock.calls[0]).toContain('telegram:123');
      expect(info).toHaveBeenCalledWith(
        'Message delivered',
        expect.objectContaining({
          platformId: logId('telegram:123'),
          platformMsgId: logId('synthetic-receipt'),
        }),
      );
      const db = openInboundDb('ag-1', session.id);
      const row = db.prepare('SELECT platform_message_id FROM delivered WHERE message_out_id = ?').get('out-private');
      db.close();
      expect(row).toEqual({ platform_message_id: 'synthetic-receipt' });
    } finally {
      info.mockRestore();
    }
  });
});

describe('deliverSessionMessages — concurrent invocations', () => {
  it('acknowledges an already committed peer delivery without inserting a second inbound on a later poll', async () => {
    await seedAgentAndChannel();
    const { session: source } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    await createAgentGroup({
      id: 'ag-receiver',
      name: 'Receiver',
      folder: 'receiver',
      agent_provider: null,
      created_at: now(),
    });
    await createDestination({
      agent_group_id: source.agent_group_id,
      local_name: 'receiver',
      target_type: 'agent',
      target_id: 'ag-receiver',
      created_at: now(),
    });
    const { session: target } = await resolveSession('ag-receiver', null, null, 'agent-shared');
    const content = JSON.stringify({ text: 'same synthetic request' });
    const id = 'out-peer-retry';
    const outgoing = new Database(outboundDbPath(source.agent_group_id, source.id));
    try {
      outgoing
        .prepare(
          "INSERT INTO messages_out (id,timestamp,kind,platform_id,channel_type,content) VALUES (?,datetime('now'),'chat',?,'agent',?)",
        )
        .run(id, target.agent_group_id, content);
    } finally {
      outgoing.close();
    }
    // Simulate losing the first poll between target commit and source ack.
    const { routeAgentMessage } = await import('./modules/agent-to-agent/agent-route.js');
    await routeAgentMessage({ id, platform_id: target.agent_group_id, content, in_reply_to: null }, source);
    const deliver = vi.fn(async () => 'unused');
    setDeliveryAdapter({ deliver });
    await deliverSessionMessages(source);
    expect(deliver).not.toHaveBeenCalled();
    const sender = openInboundDb(source.agent_group_id, source.id);
    const receiver = openInboundDb(target.agent_group_id, target.id);
    try {
      expect(getDeliveredIds(sender).has(id)).toBe(true);
      expect(receiver.prepare("SELECT count(*) FROM messages_in WHERE channel_type='agent'").pluck().get()).toBe(1);
      expect(receiver.prepare('SELECT count(*) FROM peer_delivery_receipts').pluck().get()).toBe(1);
    } finally {
      sender.close();
      receiver.close();
    }
  });
  it('logs mailbox failures with session context and retries on the next poll', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    const err = new Error('mailbox unavailable');
    const sessionSpy = vi.spyOn(getAgentMailbox(), 'session').mockRejectedValueOnce(err);
    const logSpy = vi.spyOn(log, 'error').mockImplementation(() => {});

    try {
      await deliverSessionMessages(session);
      expect(logSpy).toHaveBeenCalledWith('Session mailbox delivery failed', {
        agentGroupId: 'ag-1',
        sessionId: session.id,
        err,
      });

      await deliverSessionMessages(session);
      expect(sessionSpy).toHaveBeenCalledTimes(2);
    } finally {
      sessionSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it('delivers a message exactly once when active and sweep polls overlap', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-1');

    const calls: string[] = [];
    setDeliveryAdapter({
      async deliver(_channelType, _platformId, _threadId, _kind, content) {
        calls.push(content);
        // Hold long enough that the second concurrent caller can race the
        // read-undelivered → markDelivered window.
        await new Promise((r) => setTimeout(r, 100));
        return 'plat-msg-1';
      },
    });

    // Two concurrent calls — simulating active (1s) and sweep (60s) polls
    // hitting the same running session at the same moment.
    await Promise.all([deliverSessionMessages(session), deliverSessionMessages(session)]);

    expect(calls).toHaveLength(1);
  });

  it('still delivers on a subsequent call after the first finishes', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-first');

    const calls: string[] = [];
    setDeliveryAdapter({
      async deliver(_channelType, _platformId, _threadId, _kind, content) {
        calls.push(content);
        return 'plat-msg-id';
      },
    });

    await deliverSessionMessages(session);
    expect(calls).toHaveLength(1);

    // Insert a second outbound message and deliver again — the lock from
    // the first call must have been released.
    insertOutbound('ag-1', session.id, 'out-second');
    await deliverSessionMessages(session);
    expect(calls).toHaveLength(2);
  });

  it('does not re-deliver when retried after a successful send (cleanup-after-send safety)', async () => {
    // If something post-send throws (e.g. outbox cleanup), the message has
    // still landed on the user's screen — the catch path must not trigger
    // a re-send. We simulate by having the adapter succeed on the first
    // call and recording how many times it's invoked across two attempts.
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-once');

    let callCount = 0;
    setDeliveryAdapter({
      async deliver() {
        callCount++;
        return 'plat-msg-id';
      },
    });

    await deliverSessionMessages(session);
    // Re-invoke — should be idempotent because the message is now in the
    // delivered table; the channel adapter must not be called again.
    await deliverSessionMessages(session);

    expect(callCount).toBe(1);
  });
});

describe('deliverSessionMessages — malformed row containment', () => {
  it('a row that fails strict parsing does not block the rest of the queue', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');

    // A non-integer seq fails parseOutboundRecord's strict integer check —
    // the adapter must fall back to a best-effort read instead of throwing
    // out of getDueMessages and starving every later message.
    const db = new Database(outboundDbPath('ag-1', session.id));
    db.prepare(
      `INSERT INTO messages_out (id, seq, timestamp, kind, platform_id, channel_type, content)
       VALUES ('out-bad', 3.5, datetime('now'), 'chat', 'telegram:123', 'telegram', ?)`,
    ).run(JSON.stringify({ text: 'weird row' }));
    db.close();
    insertOutbound('ag-1', session.id, 'out-good');

    const calls: string[] = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, content) {
        calls.push(content);
        return 'plat-msg';
      },
    });

    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    await deliverSessionMessages(session);
    expect(calls).toHaveLength(2);
    const delivered = await withMailboxSession('ag-1', session.id, (mailbox) => mailbox.getDeliveredIds());
    expect(delivered.has('out-good')).toBe(true);
    expect(delivered.has('out-bad')).toBe(true);

    expect(warn).toHaveBeenCalledTimes(1);
    await deliverSessionMessages(session);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

describe('deliverSessionMessages — retry and permanent failure', () => {
  it('retries on adapter failure and marks failed after MAX_DELIVERY_ATTEMPTS (3)', async () => {
    freezeDeliveryClock();
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-flaky');

    const failedEvents: string[] = [];
    const unsubscribe = engineEvents.on('outbound.failed', ({ err }) => {
      failedEvents.push(String(err));
    });
    let callCount = 0;
    setDeliveryAdapter({
      async deliver() {
        callCount++;
        throw new Error('network timeout for telegram:123');
      },
    });

    // Attempt 1
    await deliverSessionMessages(session);
    expect(callCount).toBe(1);

    // Inside the backoff window the row is not due — no attempt is spent.
    await deliverSessionMessages(session);
    expect(callCount).toBe(1);

    // Attempt 2
    advancePastRetryBackoff();
    await deliverSessionMessages(session);
    expect(callCount).toBe(2);

    // Attempt 3 — should mark as permanently failed
    advancePastRetryBackoff();
    await deliverSessionMessages(session);
    expect(callCount).toBe(3);

    // Attempt 4 — message is now in delivered (as failed), adapter not called
    advancePastRetryBackoff();
    await deliverSessionMessages(session);
    expect(callCount).toBe(3);

    // Verify the message is in the delivered table with 'failed' status
    const delivered = await withMailboxSession('ag-1', session.id, (mailbox) => mailbox.getDeliveredIds());
    expect(delivered.has('out-flaky')).toBe(true);
    expect(failedEvents).toHaveLength(2);
    expect(failedEvents[0]).toContain('Delivery retrying (out-flaky): network timeout');
    expect(failedEvents[1]).toContain('Delivery failed (out-flaky): network timeout');
    const db = openInboundDb('ag-1', session.id);
    const feedback = db
      .prepare("SELECT kind, trigger, content FROM messages_in WHERE id LIKE 'delivery-feedback:%' ORDER BY seq")
      .all() as { kind: string; trigger: number; content: string }[];
    db.close();
    expect(feedback.map((row) => [row.kind, row.trigger])).toEqual([
      ['system', 0],
      ['system', 0],
    ]);
    expect(feedback.map((row) => JSON.parse(row.content).status)).toEqual(['retrying', 'failed']);
    expect(failedEvents.join(' ')).not.toContain('telegram:123');
    for (const row of feedback) {
      expect(JSON.parse(row.content).result).toMatchObject({
        platformId: logId('telegram:123'),
        reason: `network timeout for ${logId('telegram:123')}`,
      });
    }
    unsubscribe();
  });

  it('gives the adapter a delivery id of session and row id, the same on the retry, so a split reply can resume', async () => {
    freezeDeliveryClock();
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-split');

    const ids: Array<string | undefined> = [];
    setDeliveryAdapter({
      async deliver(
        _channelType,
        _platformId,
        _threadId,
        _kind,
        _content,
        _files,
        _inReplyTo,
        _assistantName,
        _separator,
        _suppressEmbeds,
        _instance,
        deliveryId,
      ) {
        ids.push(deliveryId);
        if (ids.length === 1) throw new Error('part 3 failed');
        return 'plat-msg-1';
      },
    });

    await deliverSessionMessages(session);
    advancePastRetryBackoff();
    await deliverSessionMessages(session);

    expect(ids).toEqual([`${session.id}:out-split`, `${session.id}:out-split`]);
  });

  it('does not acknowledge a message when no channel adapter is registered (#2995)', async () => {
    // Regression: the real bridge used to return undefined when the exact
    // adapter lookup missed, and drainSession marked the row delivered with
    // platform_message_id=NULL even though no send happened. The bridge must
    // throw. Nothing can have been sent, so the throw is a channel-unavailable
    // hold: no attempt is spent while the adapter is missing, and the row ends
    // as failed only after the hold window. Uses the REAL
    // createChannelDeliveryAdapter with an empty registry — the state after
    // an adapter factory returns null (missing credentials) at startup.
    freezeDeliveryClock();
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-offline');

    setDeliveryAdapter(createChannelDeliveryAdapter());

    // Many drains while the adapter is missing — never acknowledged, and the
    // hold never spends the retry budget.
    for (let i = 0; i < 5; i++) {
      await deliverSessionMessages(session);
      advancePastRetryBackoff();
    }
    expect(
      await withMailboxSession('ag-1', session.id, (mailbox) => mailbox.getDeliveredIds().has('out-offline')),
    ).toBe(false);
    const held = await getDeliveryAttempt('out-offline');
    expect(held?.attempts).toBe(0);
    expect(held?.next_attempt_at).not.toBeNull();

    // Past the 24h hold window the row fails — still never 'delivered'.
    vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000);
    await deliverSessionMessages(session);

    const deliveryDb = new Database(inboundDbPath('ag-1', session.id), { readonly: true });
    const row = deliveryDb.prepare('SELECT * FROM delivered WHERE message_out_id = ?').get('out-offline') as
      { status: string; platform_message_id: string | null } | undefined;
    deliveryDb.close();
    expect(row).toBeDefined();
    expect(row!.status).toBe('failed');
    expect(row!.platform_message_id).toBeNull();
    expect(await getDeliveryAttempt('out-offline')).toBeUndefined();
  });

  it('clears attempt counter on successful delivery', async () => {
    freezeDeliveryClock();
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-retry-ok');

    let callCount = 0;
    setDeliveryAdapter({
      async deliver() {
        callCount++;
        if (callCount === 1) throw new Error('transient');
        return 'plat-ok';
      },
    });

    // Attempt 1 — fails
    await deliverSessionMessages(session);
    expect(callCount).toBe(1);

    // Attempt 2 — succeeds once the 5s backoff has elapsed
    vi.setSystemTime(Date.now() + 5_001);
    await deliverSessionMessages(session);
    expect(callCount).toBe(2);

    // Attempt 3 — not called, message already delivered
    await deliverSessionMessages(session);
    expect(callCount).toBe(2);
  });
});

describe('deliverSessionMessages — native reply target', () => {
  it.each([
    ['pattern', '.'],
    ['mention', null],
    ['mention-sticky', null],
  ] as const)('preserves the triggering message in %s engage mode', async (engageMode, engagePattern) => {
    await seedAgentAndChannel();
    await createMessagingGroupAgent({
      id: 'mga-1',
      messaging_group_id: 'mg-1',
      agent_group_id: 'ag-1',
      engage_mode: engageMode,
      engage_pattern: engagePattern,
      sender_scope: 'all',
      ignored_message_policy: 'drop',
      session_mode: 'shared',
      priority: 0,
      created_at: now(),
    });
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, `out-${engageMode}`, 'trigger-msg');

    const replyTargets: Array<string | null | undefined> = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, _content, _files, inReplyTo) {
        replyTargets.push(inReplyTo);
        return `plat-${engageMode}`;
      },
    });

    await deliverSessionMessages(session);

    expect(replyTargets).toEqual(['trigger-msg']);
  });
});

describe('deliverSessionMessages — host-synthesized reply references (2026-10-11 chief-nudge)', () => {
  function insertInboundRow(
    sessionId: string,
    id: string,
    content: object,
    extra: { kind?: string; source?: string } = {},
  ) {
    const db = openInboundDb('ag-1', sessionId);
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, content, source_session_id)
       VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 2 FROM messages_in), ?, datetime('now'), 'completed', 1, 'telegram:123', 'telegram', ?, ?)`,
    ).run(id, extra.kind ?? 'chat', JSON.stringify(content), extra.source ?? null);
    db.close();
  }

  it.each([
    ['operator nudge', 'chief-nudge:appr_f43d0400', { text: 'note', sender: 'system', senderId: 'system' }, {}],
    ['escalation resume', 'sys-escresume-autoesc-1', { text: 'retry', sender: 'system', senderId: 'system' }, {}],
    ['cross-session echo', 'echo-1', { text: 'elsewhere', senderId: 'discord:7' }, { source: 'sess-other' }],
    ['scheduled task', 'task-uuid-1', { prompt: 'rss' }, { kind: 'task' }],
  ] as const)('drops a %s reference, posts once unthreaded, no failure', async (_label, id, content, extra) => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertInboundRow(session.id, id, content, extra);
    insertOutbound('ag-1', session.id, 'out-nudge-reply', id);
    const failed: unknown[] = [];
    const unsubscribe = engineEvents.on('outbound.failed', (event) => {
      failed.push(event);
    });
    const replyTargets: Array<string | null | undefined> = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, _content, _files, inReplyTo) {
        replyTargets.push(inReplyTo);
        expect(attempts).toHaveLength(1);
        return 'plat-1';
      },
    });
    const attempts: unknown[] = [];
    setDeliveryJournal(async (e) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      attempts.push(e);
      if (e.phase === 'ack') throw Error('fixture lost ack');
    });
    try {
      await deliverSessionMessages(session);
      await deliverSessionMessages(session);
    } finally {
      setDeliveryJournal();
      unsubscribe();
    }
    expect(attempts).toMatchObject([
      { phase: 'submit', replyTo: id, deliveryId: session.id + ':out-nudge-reply' },
      { phase: 'ack', replyTo: id, receipt: 'plat-1' },
    ]);

    expect(replyTargets).toEqual([null]);
    expect(failed).toEqual([]);
  });

  it.each([
    ['router-namespaced Discord inbound', '1558991246817628182:ag-1', 'chat'],
    ['reaction (resolves to the reacted-to message)', '1558991246817628182:rx:add:fire:ag-1', 'reaction'],
    ['raw delivered platform id (explicit outbound target)', '1558991246817628100', null],
  ] as const)('passes a %s reference through unchanged', async (_label, id, inbound) => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    if (inbound)
      insertInboundRow(session.id, id, { text: 'hi', sender: 'Teddy', senderId: 'discord:4242' }, { kind: inbound });
    insertOutbound('ag-1', session.id, 'out-real-reply', id);
    const replyTargets: Array<string | null | undefined> = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, _content, _files, inReplyTo) {
        replyTargets.push(inReplyTo);
        return 'plat-2';
      },
    });

    const stages: unknown[] = [];
    const off = engineEvents.on('outbound.attempt', (e) => {
      stages.push(e);
    });
    try {
      await deliverSessionMessages(session);
    } finally {
      off();
    }
    expect(stages).toMatchObject([
      { phase: 'submit', messageId: 'out-real-reply', replyTo: id, sessionId: session.id },
      { phase: 'ack', receipt: 'plat-2', messageId: 'out-real-reply', replyTo: id },
    ]);
    expect(replyTargets).toEqual([id]);
  });
});

describe('deliverSessionMessages — transient outbound.db journal race', () => {
  // The host opens outbound.db readonly; the container writes it in
  // journal_mode=DELETE. A container torn down mid-write leaves a hot
  // rollback journal. SQLite must roll it back to read consistently, but
  // rollback is a write the readonly handle refuses → SQLITE_READONLY.
  // This must be a silent, non-destructive, self-healing soft skip — NOT
  // a thrown error and NOT a permanent delivery failure. (2026-05-18: this
  // exact error spammed the error log and caused a mis-triage.)
  it('swallows SQLITE_READONLY mid-journal, does not fail the message, recovers next poll', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-journal-race');

    let delivered = 0;
    setDeliveryAdapter({
      async deliver() {
        delivered++;
        return 'plat-ok';
      },
    });

    // Plant a hot rollback journal next to outbound.db. A non-empty
    // -journal makes SQLite attempt journal playback on open/read; the
    // readonly host handle can't write the rollback → SQLITE_READONLY,
    // exactly the production teardown race.
    const journalPath = `${outboundDbPath('ag-1', session.id)}-journal`;
    fs.writeFileSync(journalPath, Buffer.alloc(512, 1));

    // Must NOT throw and must NOT call the adapter (read failed before
    // any message was dispatched).
    await expect(deliverSessionMessages(session)).resolves.toBeUndefined();
    expect(delivered).toBe(0);

    // The message must NOT be marked failed — it stays undelivered,
    // eligible for the next poll.
    let inDb = openInboundDb('ag-1', session.id);
    expect(getDeliveredIds(inDb).has('out-journal-race')).toBe(false);
    inDb.close();

    // Journal clears (container finished/exited) → next poll delivers it.
    fs.rmSync(journalPath);
    await deliverSessionMessages(session);
    expect(delivered).toBe(1);

    inDb = openInboundDb('ag-1', session.id);
    expect(getDeliveredIds(inDb).has('out-journal-race')).toBe(true);
    inDb.close();
  });
});

describe('deliverSessionMessages — a split reply through the real bridge', () => {
  // Three parts under a limit of 12: each paragraph fits, no two fit together.
  const TEXT = 'first part\n\nsecond part\n\nthird part';

  /** Starts a real Chat SDK bridge as the telegram channel, over a fake platform that records each post. */
  async function startSplitChannel(): Promise<{ posts: string[] }> {
    const posts: string[] = [];
    const adapter = {
      name: 'telegram',
      initialize: async () => {},
      postMessage: async (threadId: string, message: AdapterPostableMessage): Promise<RawMessage<unknown>> => {
        posts.push((message as { markdown: string }).markdown);
        return { id: `plat-${posts.length}`, threadId, raw: {} };
      },
    } as unknown as Adapter;
    registerChannelAdapter('telegram', {
      factory: () => createChatSdkBridge({ adapter, supportsThreads: false, maxTextLength: 12 }),
    });
    await initChannelAdapters(() => ({
      onInbound: () => {},
      onInboundEvent: () => {},
      onMetadata: () => {},
      onAction: () => {},
    }));
    setDeliveryAdapter(createChannelDeliveryAdapter());
    return { posts };
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    await teardownChannelAdapters();
  });

  it('two sessions whose outbound rows share an id each post their whole reply', async () => {
    // A row id is unique only within one session's mailbox.
    await seedAgentAndChannel();
    await createAgentGroup({
      id: 'ag-2',
      name: 'Second Agent',
      folder: 'second-agent',
      agent_provider: null,
      created_at: now(),
    });
    const { session: first } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    const { session: second } = await resolveSession('ag-2', 'mg-1', null, 'shared');
    insertOutbound('ag-1', first.id, 'out-same', null, TEXT);
    insertOutbound('ag-2', second.id, 'out-same', null, TEXT);
    const { posts } = await startSplitChannel();

    await deliverSessionMessages(first);
    await deliverSessionMessages(second);

    const parts = ['first part', 'second part', 'third part'];
    expect(posts).toEqual([...parts, ...parts]);
  });

  it('a failed delivery ack after every part landed: the retry posts nothing more and acks with part 1 id', async () => {
    freezeDeliveryClock();
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-ack', null, TEXT);
    const { posts } = await startSplitChannel();

    // The host's own ack, markDelivered, fails once after the send succeeded.
    const store = getAgentMailbox();
    const openSession = store.session.bind(store);
    let ackFailures = 1;
    vi.spyOn(store, 'session').mockImplementation((key, action) =>
      openSession(key, (mailbox) =>
        action({
          ...mailbox,
          markDelivered: (id, platformId) => {
            if (ackFailures-- > 0) throw new Error('ack failed');
            return mailbox.markDelivered(id, platformId);
          },
        }),
      ),
    );

    await deliverSessionMessages(session);
    expect(posts).toEqual(['first part', 'second part', 'third part']);
    expect(await withMailboxSession('ag-1', session.id, (mailbox) => mailbox.getDeliveredIds().has('out-ack'))).toBe(
      false,
    );

    advancePastRetryBackoff();
    await deliverSessionMessages(session);
    expect(posts).toEqual(['first part', 'second part', 'third part']);
    const deliveryDb = new Database(inboundDbPath('ag-1', session.id), { readonly: true });
    const row = deliveryDb.prepare('SELECT * FROM delivered WHERE message_out_id = ?').get('out-ack') as
      { status: string; platform_message_id: string | null } | undefined;
    deliveryDb.close();
    expect(row).toMatchObject({ status: 'delivered', platform_message_id: 'plat-1' });
  });
});

describe('deliverSessionMessages — instance resolution', () => {
  it('delivers via the origin session instance when sibling rows share (channel_type, platform_id)', async () => {
    await createAgentGroup({
      id: 'ag-1',
      name: 'Test Agent',
      folder: 'test-agent',
      agent_provider: null,
      created_at: now(),
    });
    // Two instances own the same chat address. The named row sorts before
    // 'slack', so a plain by-platform lookup (default-instance-first) would
    // pick mg-default — only origin-session preference selects mg-tester.
    await createMessagingGroup({
      id: 'mg-default',
      channel_type: 'slack',
      platform_id: 'slack:C1',
      name: 'Default',
      is_group: 1,
      unknown_sender_policy: 'public',
      created_at: now(),
    });
    await createMessagingGroup({
      id: 'mg-tester',
      channel_type: 'slack',
      platform_id: 'slack:C1',
      instance: 'alpha-tester',
      name: 'Tester',
      is_group: 1,
      unknown_sender_policy: 'public',
      created_at: now(),
    });

    const { session } = await resolveSession('ag-1', 'mg-tester', null, 'shared');
    const db = new Database(outboundDbPath('ag-1', session.id));
    db.prepare(
      `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
       VALUES ('out-inst', datetime('now'), 'chat', 'slack:C1', 'slack', ?)`,
    ).run(JSON.stringify({ text: 'hi' }));
    db.close();

    const instances: Array<string | undefined> = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, _content, _files, _inReplyTo, _an, _sep, _se, instance) {
        instances.push(instance);
        return 'plat-1';
      },
    });

    await deliverSessionMessages(session);
    expect(instances).toEqual(['alpha-tester']);
  });

  it('default session passes the backfilled default instance (= channel_type)', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'out-default-inst');

    const instances: Array<string | undefined> = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, _content, _files, _inReplyTo, _an, _sep, _se, instance) {
        instances.push(instance);
        return 'plat-2';
      },
    });

    await deliverSessionMessages(session);
    expect(instances).toEqual(['telegram']);
  });
});

describe('deliverSessionMessages — permission check', () => {
  it('rejects delivery to an unauthorized channel destination', async () => {
    await seedAgentAndChannel();

    // Create a second messaging group that the agent is NOT wired to
    await createMessagingGroup({
      id: 'mg-2',
      channel_type: 'discord',
      platform_id: 'discord:456',
      name: 'Unauthorized Chat',
      is_group: 0,
      unknown_sender_policy: 'public',
      created_at: now(),
    });

    // Session is on mg-1 (telegram)
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');

    // Insert an outbound message targeting mg-2 (discord) — not the origin chat
    const outDb = new Database(outboundDbPath('ag-1', session.id));
    outDb
      .prepare(
        `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
       VALUES (?, datetime('now'), 'chat', 'discord:456', 'discord', ?)`,
      )
      .run('out-unauth', JSON.stringify({ text: 'sneaky' }));
    outDb.close();

    const calls: string[] = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, content) {
        calls.push(content);
        return 'plat-msg';
      },
    });

    // Deliver 3 times (past each backoff) to exhaust retries
    freezeDeliveryClock();
    await deliverSessionMessages(session);
    advancePastRetryBackoff();
    await deliverSessionMessages(session);
    advancePastRetryBackoff();
    await deliverSessionMessages(session);

    // Adapter never called — permission check throws before reaching it
    expect(calls).toHaveLength(0);

    // Message is marked as permanently failed
    const delivered = await withMailboxSession('ag-1', session.id, (mailbox) => mailbox.getDeliveredIds());
    expect(delivered.has('out-unauth')).toBe(true);
    const db = openInboundDb('ag-1', session.id);
    const feedback = db.prepare("SELECT content FROM messages_in WHERE id LIKE 'delivery-feedback:%'").all() as {
      content: string;
    }[];
    db.close();
    expect(feedback).toHaveLength(2);
    for (const { content } of feedback) {
      expect(content).not.toContain('discord:456');
      expect(JSON.parse(content).result.reason).toContain(`discord/${logId('discord:456')}`);
    }
  });

  it("authorizes and delivers via the sender's own instance when sibling instances share a platform address", async () => {
    await seedAgentAndChannel();

    // Two sibling messaging groups share one physical channel address but
    // belong to different adapter instances (e.g. two bot identities in the
    // same multi-bot room). "alpha" sorts before "zulu" lexically, so a
    // plain by-platform lookup with no instance hint would pick "alpha" —
    // the wrong sibling for this sender.
    await createMessagingGroup({
      id: 'mg-sib-alpha',
      channel_type: 'discord',
      platform_id: 'discord:999',
      instance: 'alpha',
      name: 'Shared Room',
      is_group: 1,
      unknown_sender_policy: 'public',
      created_at: now(),
    });
    await createMessagingGroup({
      id: 'mg-sib-zulu',
      channel_type: 'discord',
      platform_id: 'discord:999',
      instance: 'zulu',
      name: 'Shared Room',
      is_group: 1,
      unknown_sender_policy: 'public',
      created_at: now(),
    });

    // The sender is only authorized against its own ("zulu") sibling.
    await createDestination({
      agent_group_id: 'ag-1',
      local_name: 'room',
      target_type: 'channel',
      target_id: 'mg-sib-zulu',
      created_at: now(),
    });

    // Session origin is mg-1 (telegram) — not the shared room, so the
    // origin-session shortcut doesn't apply here.
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');

    const outDb = new Database(outboundDbPath('ag-1', session.id));
    outDb
      .prepare(
        `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
       VALUES (?, datetime('now'), 'chat', 'discord:999', 'discord', ?)`,
      )
      .run('out-shared-room', JSON.stringify({ text: 'hello room' }));
    outDb.close();

    const calls: Array<{ content: string; instance: string | undefined }> = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, content, _files, _reply, _name, _separator, _suppress, instance) {
        calls.push({ content, instance });
        return 'plat-room';
      },
    });

    await deliverSessionMessages(session);

    // Delivered exactly once, through the sender's own ("zulu") instance —
    // not the lexically-first ("alpha") sibling.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.instance).toBe('zulu');

    const inDb = openInboundDb('ag-1', session.id);
    const delivered = getDeliveredIds(inDb);
    inDb.close();
    expect(delivered.has('out-shared-room')).toBe(true);
  });

  it('still authorizes and delivers an ordinary single-instance non-origin channel destination', async () => {
    await seedAgentAndChannel();

    // A second, single-instance channel the agent is legitimately wired to
    // (the common case: broadcasting from a DM session to a wired channel —
    // no sibling instances, no ambiguity, exactly one row for this address).
    await createMessagingGroup({
      id: 'mg-broadcast',
      channel_type: 'discord',
      platform_id: 'discord:789',
      name: 'Team Channel',
      is_group: 1,
      unknown_sender_policy: 'public',
      created_at: now(),
    });
    await createDestination({
      agent_group_id: 'ag-1',
      local_name: 'team-channel',
      target_type: 'channel',
      target_id: 'mg-broadcast',
      created_at: now(),
    });

    // Session is on mg-1 (telegram) — not the origin of the broadcast target.
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');

    const outDb = new Database(outboundDbPath('ag-1', session.id));
    outDb
      .prepare(
        `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
       VALUES (?, datetime('now'), 'chat', 'discord:789', 'discord', ?)`,
      )
      .run('out-broadcast', JSON.stringify({ text: 'status update' }));
    outDb.close();

    const calls: Array<{ content: string; instance: string | undefined }> = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, content, _files, _reply, _name, _separator, _suppress, instance) {
        calls.push({ content, instance });
        return 'plat-broadcast';
      },
    });

    await deliverSessionMessages(session);

    // Unaffected by the destination-preferring resolution: single-instance
    // installs have exactly one row per address, so behavior is unchanged —
    // delivered once, through the channel's (default) instance.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.instance).toBe('discord');

    const inDb = openInboundDb('ag-1', session.id);
    const delivered = getDeliveredIds(inDb);
    inDb.close();
    expect(delivered.has('out-broadcast')).toBe(true);
  });
});

describe('deliverSessionMessages — task_log rows (one-door task delivery)', () => {
  it('appends to the series run log and never calls the adapter', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveTaskSession('ag-1', 'daily-digest-a1b2');

    const db = new Database(outboundDbPath('ag-1', session.id));
    db.prepare(
      `INSERT INTO messages_out (id, timestamp, kind, content)
       VALUES ('log-1', datetime('now'), 'task_log', ?)`,
    ).run(JSON.stringify({ text: 'checked feeds; nothing new' }));
    db.close();

    const calls: string[] = [];
    setDeliveryAdapter({
      async deliver(_c, _p, _t, _k, content) {
        calls.push(content);
        return 'pm';
      },
    });
    await deliverSessionMessages(session);

    expect(calls).toHaveLength(0); // a run-log line is not a delivery
    const logFile = `${TEST_DIR}/groups/test-agent/tasks/daily-digest-a1b2.md`;
    expect(fs.existsSync(logFile)).toBe(true);
    const line = fs.readFileSync(logFile, 'utf8').trim();
    expect(line).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} — checked feeds; nothing new$/);
    // Marked delivered — the row is not retried.
    const delivered = await withMailboxSession('ag-1', session.id, (mailbox) => mailbox.getDeliveredIds());
    expect(delivered.has('log-1')).toBe(true);
  });
});

describe('deliverSessionMessages — batch preview hooks', () => {
  it('hooks see the whole undelivered batch before row processing; a throwing hook never breaks delivery', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutbound('ag-1', session.id, 'bp-1');
    insertOutbound('ag-1', session.id, 'bp-2');

    const seen: Array<{ kinds: string[]; sessionId: string }> = [];
    registerDeliveryBatchPreview((batch, s) => {
      seen.push({ kinds: batch.map((m) => m.kind), sessionId: s.id });
    });
    registerDeliveryBatchPreview(() => {
      throw new Error('hook exploded');
    });

    const sent: string[] = [];
    setDeliveryAdapter({
      async deliver(_channelType, _platformId, _threadId, _kind, content) {
        sent.push(content);
        return undefined;
      },
    });

    await deliverSessionMessages(session);

    expect(seen.length).toBe(1);
    expect(seen[0].kinds).toEqual(['chat', 'chat']);
    expect(seen[0].sessionId).toBe(session.id);
    expect(sent.length).toBe(2); // the throwing hook did not block delivery
  });
});

describe('deliverSessionMessages — post-delivery hooks', () => {
  function insertOutboundRow(
    agentGroupId: string,
    sessionId: string,
    msgId: string,
    kind: string,
    timestamp: string,
    content: Record<string, unknown> = { text: 'hello' },
  ): void {
    const db = new Database(outboundDbPath(agentGroupId, sessionId));
    db.prepare(
      `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
       VALUES (?, ?, ?, 'telegram:123', 'telegram', ?)`,
    ).run(msgId, timestamp, kind, JSON.stringify(content));
    db.close();
  }

  function passthroughAdapter(): void {
    setDeliveryAdapter({
      async deliver() {
        return 'pm';
      },
    });
  }

  it('fires only for user-facing kinds — system and task_log rows are skipped', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    // Unknown system action: handled internally, marked delivered, no hook.
    insertOutboundRow('ag-1', session.id, 'pd-sys', 'system', '2026-01-01T00:00:01.000Z', { action: 'nope' });
    // task_log outside a task session: ignored + marked delivered, no hook.
    insertOutboundRow('ag-1', session.id, 'pd-log', 'task_log', '2026-01-01T00:00:02.000Z', { text: 'log line' });
    insertOutboundRow('ag-1', session.id, 'pd-chat', 'chat', '2026-01-01T00:00:03.000Z');

    const seen: string[] = [];
    registerPostDeliveryHook((msg) => {
      if (msg.id.startsWith('pd-')) seen.push(msg.id);
    });
    passthroughAdapter();

    await deliverSessionMessages(session);

    expect(seen).toEqual(['pd-chat']);
    // All three rows were still marked delivered.
    const delivered = getDeliveredIds(openInboundDb('ag-1', session.id));
    expect(delivered.has('pd-sys')).toBe(true);
    expect(delivered.has('pd-log')).toBe(true);
    expect(delivered.has('pd-chat')).toBe(true);
  });

  it('firstDelivery is true exactly on the first delivered row of a fresh session', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutboundRow('ag-1', session.id, 'fd-1', 'chat', '2026-01-01T00:00:01.000Z');
    insertOutboundRow('ag-1', session.id, 'fd-2', 'chat', '2026-01-01T00:00:02.000Z');

    const seen: Array<{ id: string; firstDelivery: boolean; sessionId: string }> = [];
    registerPostDeliveryHook((msg, s, info) => {
      if (msg.id.startsWith('fd-')) seen.push({ id: msg.id, firstDelivery: info.firstDelivery, sessionId: s.id });
    });
    passthroughAdapter();

    await deliverSessionMessages(session);
    expect(seen).toEqual([
      { id: 'fd-1', firstDelivery: true, sessionId: session.id },
      { id: 'fd-2', firstDelivery: false, sessionId: session.id },
    ]);

    // A later drain of the same session never reports firstDelivery again.
    insertOutboundRow('ag-1', session.id, 'fd-3', 'chat', '2026-01-01T00:00:03.000Z');
    await deliverSessionMessages(session);
    expect(seen[2]).toEqual({ id: 'fd-3', firstDelivery: false, sessionId: session.id });
  });

  it('a throwing hook never breaks delivery or markDelivered', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    insertOutboundRow('ag-1', session.id, 'th-1', 'chat', '2026-01-01T00:00:01.000Z');
    insertOutboundRow('ag-1', session.id, 'th-2', 'chat', '2026-01-01T00:00:02.000Z');

    registerPostDeliveryHook(() => {
      throw new Error('hook exploded');
    });
    // A hook registered after the throwing one still runs.
    const after: string[] = [];
    registerPostDeliveryHook((msg) => {
      if (msg.id.startsWith('th-')) after.push(msg.id);
    });

    const sent: string[] = [];
    setDeliveryAdapter({
      async deliver(_channelType, _platformId, _threadId, _kind, content) {
        sent.push(content);
        return 'pm';
      },
    });

    await deliverSessionMessages(session);

    expect(sent).toHaveLength(2); // the throwing hook did not block delivery
    expect(after).toEqual(['th-1', 'th-2']);
    const delivered = getDeliveredIds(openInboundDb('ag-1', session.id));
    expect(delivered.has('th-1')).toBe(true);
    expect(delivered.has('th-2')).toBe(true);
  });
});

describe('deliverSessionMessages — agent questions', () => {
  it('marks an ask_question row as fromAgent and leaves other rows unchanged', async () => {
    await seedAgentAndChannel();
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    const question = { type: 'ask_question', questionId: 'q-1', title: 'Pick', question: 'Which?', options: ['A'] };
    const db = new Database(outboundDbPath('ag-1', session.id));
    db.prepare(
      `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
       VALUES ('out-q', datetime('now'), 'chat-sdk', 'telegram:123', 'telegram', ?)`,
    ).run(JSON.stringify(question));
    db.close();
    insertOutbound('ag-1', session.id, 'out-text');

    const delivered: unknown[] = [];
    setDeliveryAdapter({
      async deliver(_ct, _pid, _tid, _kind, content) {
        delivered.push(JSON.parse(content));
        return 'plat-q';
      },
    });

    await deliverSessionMessages(session);
    expect(delivered).toContainEqual({ ...question, fromAgent: true });
    expect(delivered).toContainEqual({ text: 'hello' });
    // The body is stored too, so the answered card can keep it.
    expect((await getPendingQuestion('q-1'))?.question).toBe('Which?');
  });
});
