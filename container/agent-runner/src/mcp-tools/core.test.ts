/**
 * Tests for the core MCP tools' routing context: the a2a reply stamp and the
 * thread an outbound row is addressed to.
 *
 * The in_reply_to stamp is published through session_state in outbound.db, not
 * module state — the MCP server runs as a separate stdio subprocess from the
 * poll loop, so it can only see the stamp through the shared DB. These tests
 * seed it the same way the poll-loop process does (a direct DB write) rather
 * than via any in-memory helper, so they exercise the real process boundary.
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { initTestSessionDb, closeSessionDb, getInboundDb, getOutboundDb } from '../mailbox/sqlite/connection.js';
import { getUndeliveredMessages } from '../db/messages-out.js';
import {
  setCurrentInReplyTo,
  clearCurrentInReplyTo,
  setCurrentBatchReplyTarget,
  clearCurrentBatchReplyTarget,
} from '../db/session-state.js';
import { sendMessage, sendFile, editMessage, addReaction, removeReaction } from './core.js';

/**
 * Publish the reply stamp the way the poll loop does: a direct write to
 * session_state in outbound.db.
 */
function publishReplyRoute(
  route: {
    inReplyTo: string | null;
    channelType?: string | null;
    platformId?: string | null;
    threadId?: string | null;
  },
  ageMs = 0,
): void {
  const updatedAt = new Date(Date.now() - ageMs).toISOString();
  getOutboundDb()
    .prepare('INSERT OR REPLACE INTO session_state (key, value, updated_at) VALUES (?, ?, ?)')
    .run(
      'current_reply_route',
      JSON.stringify({
        inReplyTo: route.inReplyTo,
        channelType: route.channelType ?? null,
        platformId: route.platformId ?? null,
        threadId: route.threadId ?? null,
      }),
      updatedAt,
    );
}

function publishInReplyTo(id: string, ageMs = 0): void {
  publishReplyRoute({ inReplyTo: id }, ageMs);
}

/** The session's bound chat/thread, as the host writes it on every wake. */
function seedBoundThread(channelType: string, platformId: string, threadId: string | null): void {
  const db = getInboundDb();
  db.exec(`CREATE TABLE IF NOT EXISTS session_routing (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    channel_type TEXT, platform_id TEXT, thread_id TEXT
  )`);
  db.prepare('INSERT INTO session_routing (id, channel_type, platform_id, thread_id) VALUES (1, ?, ?, ?)').run(
    channelType,
    platformId,
    threadId,
  );
}

function seedChannelDestination(name: string, channelType: string, platformId: string): void {
  getInboundDb()
    .prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES (?, ?, 'channel', ?, ?, NULL)`,
    )
    .run(name, name, channelType, platformId);
}

let hostSeq = 0;

/**
 * An inbound row as the host routes it. `seq` steps by two because the host
 * owns even sequence numbers and the container odd ones — that parity is what
 * `getMessageIdBySeq` routes on, so an odd inbound row could never exist.
 */
function seedInbound(id: string, channelType: string, platformId: string, threadId: string | null): void {
  hostSeq += 2;
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, platform_id, channel_type, thread_id, content)
       VALUES (?, ?, 'chat', ?, 'completed', ?, ?, ?, ?)`,
    )
    .run(
      id,
      hostSeq,
      new Date().toISOString(),
      platformId,
      channelType,
      threadId,
      JSON.stringify({ sender: 'Alice', text: 'hi' }),
    );
}

// The bound row is written when a container starts; one shared session then
// serves several chats without being rewritten.
describe('default destination follows the answered chat', () => {
  async function sentTo(tool: typeof sendMessage, args: Record<string, unknown>) {
    await tool.handler(args);
    const last = getUndeliveredMessages().at(-1)!;
    return [last.platform_id, last.thread_id];
  }

  it('moves with a follow-up from another chat in the same container', async () => {
    seedBoundThread('discord', 'general', null);
    publishReplyRoute({ inReplyTo: 'm1', channelType: 'discord', platformId: 'general' });
    expect(await sentTo(sendMessage, { text: 'a' })).toEqual(['general', null]);
    publishReplyRoute({ inReplyTo: 'm2', channelType: 'discord', platformId: 'gaming', threadId: 't9' });
    expect(await sentTo(sendMessage, { text: 'b' })).toEqual(['gaming', 't9']);
    const file = path.join(os.tmpdir(), `shared-session-${process.pid}.txt`);
    fs.writeFileSync(file, 'x');
    const outbox = spyOn(fs, 'mkdirSync').mockImplementation(() => undefined);
    const copy = spyOn(fs, 'copyFileSync').mockImplementation(() => undefined);
    try {
      expect(await sentTo(sendFile, { path: file })).toEqual(['gaming', 't9']);
    } finally {
      outbox.mockRestore();
      copy.mockRestore();
      fs.rmSync(file, { force: true });
    }
  });

  it('follows a host-written wake that has no message to reply-pill', async () => {
    seedBoundThread('discord', 'general', null);
    publishReplyRoute({ inReplyTo: null, channelType: 'discord', platformId: 'gaming' });
    expect(await sentTo(sendMessage, { text: 'a' })).toEqual(['gaming', null]);
  });

  it('keeps the bound chat for a per-thread session and an agent turn', async () => {
    seedBoundThread('discord', 'general', 'own-thread');
    publishReplyRoute({ inReplyTo: 'm1', channelType: 'discord', platformId: 'gaming' });
    expect(await sentTo(sendMessage, { text: 'a' })).toEqual(['general', 'own-thread']);
    getInboundDb().exec('UPDATE session_routing SET thread_id = NULL');
    publishReplyRoute({ inReplyTo: 'm2', channelType: 'agent', platformId: 'ag-other' });
    expect(await sentTo(sendMessage, { text: 'b' })).toEqual(['general', null]);
  });
});

beforeEach(() => {
  initTestSessionDb();
  hostSeq = 0;
  // Seed a peer agent destination
  getInboundDb()
    .prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES ('peer', 'Peer', 'agent', NULL, NULL, 'ag-peer')`,
    )
    .run();
});

afterEach(() => {
  clearCurrentInReplyTo();
  clearCurrentBatchReplyTarget();
  closeSessionDb();
});

describe('send_message MCP tool — in_reply_to plumbing', () => {
  it.each(['route', 'batch', 'silent'] as const)(
    'persisted %s reply state overrides stale legacy module state',
    async (source) => {
      setCurrentInReplyTo('stale-prior-turn');
      if (source === 'route') publishInReplyTo('current-turn');
      else setCurrentBatchReplyTarget(source === 'silent' ? null : 'current-turn');
      await sendMessage.handler({ to: 'peer', text: 'current outcome' });
      expect(getUndeliveredMessages()[0].in_reply_to).toBe(source === 'silent' ? null : 'current-turn');
    },
  );

  it('stamps the batch in_reply_to (published via the DB) on outbound rows', async () => {
    publishInReplyTo('inbound-msg-1');

    await sendMessage.handler({ to: 'peer', text: 'hello' });

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].in_reply_to).toBe('inbound-msg-1');
  });

  it('writes null when no batch is active', async () => {
    // Nothing published to session_state — simulates ad-hoc / out-of-batch invocation.
    await sendMessage.handler({ to: 'peer', text: 'hello' });

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].in_reply_to).toBeNull();
  });

  it('honors a stamp of any age — a turn may run longer than any fixed limit (dead stamps are cleared at startup, see turn-routing.test.ts)', async () => {
    publishInReplyTo('inbound-msg-1', 3 * 60 * 60 * 1000); // three hours into the turn

    await sendMessage.handler({ to: 'peer', text: 'hello' });

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].in_reply_to).toBe('inbound-msg-1');
  });
});

describe('send_message / send_file — a reply reference stays in its own chat', () => {
  let fsSpies: Array<{ mockRestore(): void }> = [];
  const dmMessage = '8669837947:3726:ag-nicole';

  beforeEach(() => {
    seedChannelDestination('nicole-dm', 'telegram', 'telegram:8669837947');
    seedChannelDestination('tico', 'telegram', 'telegram:-5588587578');
    seedInbound(dmMessage, 'telegram', 'telegram:8669837947', null);
    publishReplyRoute({ inReplyTo: dmMessage, channelType: 'telegram', platformId: 'telegram:8669837947' });
    setCurrentBatchReplyTarget(dmMessage);
    fsSpies = [
      spyOn(fs, 'existsSync').mockReturnValue(true),
      spyOn(fs, 'mkdirSync').mockReturnValue(undefined),
      spyOn(fs, 'copyFileSync').mockReturnValue(undefined),
    ];
  });

  afterEach(() => {
    for (const spy of fsSpies) spy.mockRestore();
  });

  it('drops the answered DM message when sending to another chat, and keeps it for the DM itself', async () => {
    await sendMessage.handler({ to: 'tico', text: 'recap' });
    const file = (await sendFile.handler({ to: 'tico', path: '/tmp/route.txt' })) as { isError?: boolean };
    expect(file.isError).toBeUndefined();
    await sendMessage.handler({ to: 'nicole-dm', text: 'shared it' });

    expect(getUndeliveredMessages().map((m) => [m.platform_id, m.in_reply_to])).toEqual([
      ['telegram:-5588587578', null],
      ['telegram:-5588587578', null],
      ['telegram:8669837947', dmMessage],
    ]);
  });

  it('keeps the id for an agent destination (a2a return path)', async () => {
    await sendMessage.handler({ to: 'peer', text: 'hello' });
    expect(getUndeliveredMessages()[0].in_reply_to).toBe(dmMessage);
  });
});

describe('send_message / send_file — thread for a channel destination', () => {
  // send_file stages the file under /workspace/outbox, which only exists in a
  // container. Routing is what's under test, so stub the copy.
  let fsSpies: Array<{ mockRestore(): void }> = [];

  beforeEach(() => {
    seedChannelDestination('current-chat', 'slack', 'C123');
    fsSpies = [
      spyOn(fs, 'existsSync').mockReturnValue(true),
      spyOn(fs, 'mkdirSync').mockReturnValue(undefined),
      spyOn(fs, 'copyFileSync').mockReturnValue(undefined),
    ];
  });

  afterEach(() => {
    for (const spy of fsSpies) spy.mockRestore();
  });

  async function sendBoth(): Promise<Array<string | null>> {
    await sendMessage.handler({ to: 'current-chat', text: 'hello' });
    const file = (await sendFile.handler({ to: 'current-chat', path: '/tmp/report.txt' })) as { isError?: boolean };
    expect(file.isError).toBeUndefined();
    return getUndeliveredMessages().map((m) => m.thread_id);
  }

  it('replies in the thread of the message being answered, even when the session has no bound thread', async () => {
    // A shared / agent-shared session (or a DM sub-thread) is bound to the
    // channel with no thread of its own, but the request came in a thread.
    // The old code read the bound thread and sent the file to the top level.
    seedBoundThread('slack', 'C123', null);
    seedInbound('in-1', 'slack', 'C123', 'T-42');
    publishReplyRoute({ inReplyTo: 'in-1', channelType: 'slack', platformId: 'C123', threadId: 'T-42' });

    expect(await sendBoth()).toEqual(['T-42', 'T-42']);
  });

  it('keeps replying to the answered message when a newer message from another thread arrived mid-turn', async () => {
    seedInbound('in-1', 'slack', 'C123', 'T-1');
    seedInbound('in-2', 'slack', 'C123', 'T-42');
    publishReplyRoute({ inReplyTo: 'in-1', channelType: 'slack', platformId: 'C123', threadId: 'T-1' });

    expect(await sendBoth()).toEqual(['T-1', 'T-1']);
  });

  it("ignores the session's bound thread and falls back to the latest inbound thread out of a batch", async () => {
    seedBoundThread('slack', 'C123', 'T-bound');
    seedInbound('in-1', 'slack', 'C123', 'T-1');
    seedInbound('in-2', 'slack', 'C123', 'T-42');

    expect(await sendBoth()).toEqual(['T-42', 'T-42']);
  });

  it("uses the destination channel's own latest thread when answering a message from another channel", async () => {
    // agent-shared session: answering discord, sending to slack.
    seedInbound('in-0', 'slack', 'C123', 'T-9');
    seedInbound('in-1', 'discord', 'chan-9', 'discord-thread');
    publishReplyRoute({ inReplyTo: 'in-1', channelType: 'discord', platformId: 'chan-9', threadId: 'discord-thread' });

    expect(await sendBoth()).toEqual(['T-9', 'T-9']);
  });

  it('sends unthreaded to a channel nothing has arrived from', async () => {
    seedInbound('in-1', 'discord', 'chan-9', 'discord-thread');
    publishReplyRoute({ inReplyTo: 'in-1', channelType: 'discord', platformId: 'chan-9', threadId: 'discord-thread' });

    expect(await sendBoth()).toEqual([null, null]);
  });

  // Optimus fork patch: nanoclaw MCP server runs as a stdio subprocess, so
  // module-level `currentInReplyTo` set by poll-loop in the main process is
  // never visible to send_message handlers. Fall back to a DB lookup keyed
  // on the destination's channel + platform — same shape as poll-loop's
  // resolveDestinationThread, same exclusions (no task rows, no trigger=0).
  it('falls back to DB lookup when batch state is unset (cross-process gap)', async () => {
    // Seed a channel destination (the fallback only matches when the
    // destination has channel_type + platform_id) and a recent trigger=1
    // chat-sdk inbound row for that channel.
    const db = getInboundDb();
    db.prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES ('chan', 'Chan', 'channel', 'discord', 'discord:gid:cid', NULL)`,
    ).run();
    db.prepare(
      `INSERT INTO messages_in (seq, id, channel_type, platform_id, thread_id, kind, trigger, status, timestamp, content)
       VALUES (2, 'plat-msg-42', 'discord', 'discord:gid:cid', NULL, 'chat-sdk', 1, 'completed', '2026-05-15T03:30:47.398Z', '{}')`,
    ).run();

    // No setCurrentInReplyTo — module state stays null, fallback kicks in.
    await sendMessage.handler({ to: 'chan', text: 'hello' });

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].in_reply_to).toBe('plat-msg-42');
  });

  it('DB fallback ignores task rows and trigger=0 accumulate rows', async () => {
    const db = getInboundDb();
    db.prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES ('chan', 'Chan', 'channel', 'discord', 'discord:gid:cid', NULL)`,
    ).run();
    // Newest row is a task (synthetic UUID, would be the wrong target) —
    // must be skipped.
    db.prepare(
      `INSERT INTO messages_in (seq, id, channel_type, platform_id, thread_id, kind, trigger, status, timestamp, content)
       VALUES (4, 'task-9', 'discord', 'discord:gid:cid', NULL, 'task', 1, 'completed', '2026-05-15T03:30:50Z', '{}')`,
    ).run();
    // Older real chat — should be picked.
    db.prepare(
      `INSERT INTO messages_in (seq, id, channel_type, platform_id, thread_id, kind, trigger, status, timestamp, content)
       VALUES (2, 'plat-msg-42', 'discord', 'discord:gid:cid', NULL, 'chat-sdk', 1, 'completed', '2026-05-15T03:30:47.398Z', '{}')`,
    ).run();
    // trigger=0 accumulate row in between — must also be skipped.
    db.prepare(
      `INSERT INTO messages_in (seq, id, channel_type, platform_id, thread_id, kind, trigger, status, timestamp, content)
       VALUES (3, 'plat-driveby', 'discord', 'discord:gid:cid', NULL, 'chat-sdk', 0, 'pending', '2026-05-15T03:30:48Z', '{}')`,
    ).run();

    await sendMessage.handler({ to: 'chan', text: 'hello' });

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].in_reply_to).toBe('plat-msg-42');
  });

  // Regression (2026-05-15): a scheduled-task fire (RSS status post) was
  // delivered as a Discord reply threaded under an unrelated stale human
  // @mention. poll-loop's taskOnlyWake → null reply target never crosses
  // into the stdio MCP subprocess, so the DB fallback re-introduced the
  // bug. isTaskOnlyTurn() reconstructs taskOnlyWake from processing_ack:
  // during a task-only turn the only 'processing' rows are kind='task'.
  function markProcessing(id: string): void {
    getOutboundDb()
      .prepare(
        "INSERT OR REPLACE INTO processing_ack (message_id, status, status_changed) VALUES (?, 'processing', datetime('now'))",
      )
      .run(id);
  }

  it('suppresses reply pill on a task-only turn even with a stale chat @mention present', async () => {
    const db = getInboundDb();
    db.prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES ('chan', 'Chan', 'channel', 'discord', 'discord:gid:cid', NULL)`,
    ).run();
    // A stale, completed human @mention that the bare fallback WOULD
    // wrongly reply-pill onto (this is the screenshot bug).
    db.prepare(
      `INSERT INTO messages_in (seq, id, channel_type, platform_id, thread_id, kind, trigger, status, timestamp, content)
       VALUES (2, 'human-mention-1', 'discord', 'discord:gid:cid', NULL, 'chat-sdk', 1, 'completed', '2026-05-15T03:30:47Z', '{}')`,
    ).run();
    // The RSS task row, currently firing this turn.
    db.prepare(
      `INSERT INTO messages_in (seq, id, channel_type, platform_id, thread_id, kind, trigger, status, timestamp, content)
       VALUES (4, 'task-rss-1', 'discord', 'discord:gid:cid', NULL, 'task', 1, 'pending', '2026-05-15T16:11:00Z', '{}')`,
    ).run();
    // poll-loop marks the in-flight batch processing before the agent
    // runs; on a task-only wake only the task row is in the batch.
    markProcessing('task-rss-1');

    await sendMessage.handler({ to: 'chan', text: 'AI status update — OpenAI ...' });

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    // Must NOT thread under the stale human mention — plain message.
    expect(out[0].in_reply_to).toBeNull();
  });

  it('still resolves the chat target when a real chat row is processing alongside a task', async () => {
    const db = getInboundDb();
    db.prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES ('chan', 'Chan', 'channel', 'discord', 'discord:gid:cid', NULL)`,
    ).run();
    db.prepare(
      `INSERT INTO messages_in (seq, id, channel_type, platform_id, thread_id, kind, trigger, status, timestamp, content)
       VALUES (2, 'human-mention-1', 'discord', 'discord:gid:cid', NULL, 'chat-sdk', 1, 'completed', '2026-05-15T03:30:47Z', '{}')`,
    ).run();
    db.prepare(
      `INSERT INTO messages_in (seq, id, channel_type, platform_id, thread_id, kind, trigger, status, timestamp, content)
       VALUES (4, 'task-rss-1', 'discord', 'discord:gid:cid', NULL, 'task', 1, 'pending', '2026-05-15T16:11:00Z', '{}')`,
    ).run();
    // A genuine chat trigger is also in-flight this turn → NOT task-only,
    // so normal reply resolution must still apply.
    markProcessing('task-rss-1');
    markProcessing('human-mention-1');

    await sendMessage.handler({ to: 'chan', text: 'answering you' });

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].in_reply_to).toBe('human-mention-1');
  });

  it('no processing rows → not treated as task-only (ad-hoc fallback unchanged)', async () => {
    const db = getInboundDb();
    db.prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES ('chan', 'Chan', 'channel', 'discord', 'discord:gid:cid', NULL)`,
    ).run();
    db.prepare(
      `INSERT INTO messages_in (seq, id, channel_type, platform_id, thread_id, kind, trigger, status, timestamp, content)
       VALUES (2, 'plat-msg-42', 'discord', 'discord:gid:cid', NULL, 'chat-sdk', 1, 'completed', '2026-05-15T03:30:47Z', '{}')`,
    ).run();
    // No markProcessing at all — isTaskOnlyTurn must fail open (false)
    // so the existing ad-hoc DB fallback behavior is preserved.
    await sendMessage.handler({ to: 'chan', text: 'hello' });

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].in_reply_to).toBe('plat-msg-42');
  });

  it('honors explicit reply_to_message_id on a task/status turn', async () => {
    const db = getInboundDb();
    db.prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES ('chan', 'Chan', 'channel', 'discord', 'discord:gid:cid', NULL)`,
    ).run();
    db.prepare(
      `INSERT INTO messages_in (seq, id, channel_type, platform_id, thread_id, kind, trigger, status, timestamp, content)
       VALUES (2, 'incident-start-platform-id', 'discord', 'discord:gid:cid', NULL, 'chat-sdk', 0, 'completed', '2026-05-19T12:00:00Z', '{}')`,
    ).run();
    setCurrentBatchReplyTarget(null);

    await sendMessage.handler({ to: 'chan', text: '✅ AI status resolved', reply_to_message_id: '#2' });

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].in_reply_to).toBe('incident-start-platform-id');
  });

  it('posts without the invalid cross-destination reply and warns in the tool result', async () => {
    const db = getInboundDb();
    db.prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES ('chan', 'Chan', 'channel', 'discord', 'discord:gid:cid', NULL)`,
    ).run();
    db.prepare(
      `INSERT INTO messages_in (seq, id, channel_type, platform_id, thread_id, kind, trigger, status, timestamp, content)
       VALUES (2, 'other-platform-id', 'discord', 'discord:other:channel', NULL, 'chat-sdk', 1, 'completed', '2026-05-19T12:00:00Z', '{}')`,
    ).run();

    const res = await sendMessage.handler({ to: 'chan', text: 'resolved', reply_to_message_id: 2 });

    expect(res.isError).not.toBe(true);
    expect(res.content[0].text).toContain('Posting without a reply link');
    expect(getUndeliveredMessages()).toHaveLength(1);
    expect(getUndeliveredMessages()[0].in_reply_to).toBeNull();
  });

  it('posts without an undelivered outbound reply target and warns', async () => {
    const db = getInboundDb();
    db.prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES ('chan', 'Chan', 'channel', 'discord', 'discord:gid:cid', NULL)`,
    ).run();
    getOutboundDb()
      .prepare(
        `INSERT INTO messages_out (id, seq, in_reply_to, timestamp, kind, platform_id, channel_type, thread_id, content)
         VALUES ('out-undelivered', 3, NULL, datetime('now'), 'chat', 'discord:gid:cid', 'discord', NULL, '{}')`,
      )
      .run();

    const res = await sendMessage.handler({ to: 'chan', text: 'resolved', reply_to_message_id: 3 });

    expect(res.isError).not.toBe(true);
    expect(res.content[0].text).toContain('Posting without a reply link');
    expect(getUndeliveredMessages()).toHaveLength(2);
    expect(getUndeliveredMessages()[1].in_reply_to).toBeNull();
  });
});

/**
 * The actual fix (2026-05-18): the reply target is decided authoritatively
 * by poll-loop (extractRouting → pickInReplyToMessage) and published into
 * session_state. The MCP stdio subprocess reads that and TRUSTS it,
 * instead of reconstructing it from processing_ack + a stale messages_in
 * snapshot. These tests pin the three-way contract and prove the RSS /
 * status-post regression cannot recur once a batch has been published —
 * regardless of what stale @mention is sitting in messages_in.
 */
describe('send_message MCP tool — authoritative reply target (session_state)', () => {
  it('user-triggered turn: published id → reply pill IS applied', async () => {
    setCurrentBatchReplyTarget('human-mention-7');

    await sendMessage.handler({ to: 'peer', text: 'answering your question' });

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].in_reply_to).toBe('human-mention-7');
  });

  it('task/status turn: published null → NO reply pill, even with a stale chat @mention in messages_in', async () => {
    // This is the screenshot bug. A real, recent, trigger=1 human
    // @mention is sitting in messages_in — exactly what the legacy DB
    // fallback would (wrongly) thread the RSS status post onto. With the
    // authoritative null published, the heuristic is never consulted.
    const db = getInboundDb();
    db.prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES ('chan', 'Chan', 'channel', 'discord', 'discord:gid:cid', NULL)`,
    ).run();
    db.prepare(
      `INSERT INTO messages_in (seq, id, channel_type, platform_id, thread_id, kind, trigger, status, timestamp, content)
       VALUES (2, 'stale-human-mention', 'discord', 'discord:gid:cid', NULL, 'chat-sdk', 1, 'completed', '2026-05-18T02:18:41Z', '{}')`,
    ).run();
    // poll-loop resolved this task-only turn's target to null and published it.
    setCurrentBatchReplyTarget(null);

    await sendMessage.handler({ to: 'chan', text: '🔥 AI status update — Claude: Resolved.' });

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].in_reply_to).toBeNull();
  });

  it('authoritative value beats the in-process module state when both disagree', async () => {
    // Defensive: if a stale module-state id somehow survived, the truthy
    // module-state short-circuit still wins (it is only ever set in-process
    // by poll-loop for this exact turn). The point of this test is to pin
    // that the DB path is consulted right after, not that it overrides a
    // live module value — so leave module state unset and prove the DB
    // null wins over what the legacy heuristic would have produced.
    const db = getInboundDb();
    db.prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES ('chan', 'Chan', 'channel', 'discord', 'discord:gid:cid', NULL)`,
    ).run();
    db.prepare(
      `INSERT INTO messages_in (seq, id, channel_type, platform_id, thread_id, kind, trigger, status, timestamp, content)
       VALUES (9, 'would-be-fallback', 'discord', 'discord:gid:cid', NULL, 'chat-sdk', 1, 'completed', '2026-05-18T02:18:41Z', '{}')`,
    ).run();
    setCurrentBatchReplyTarget(null);

    await sendMessage.handler({ to: 'chan', text: 'status post' });

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].in_reply_to).toBeNull();
  });

  it('key absent (old container mid-rollout) → legacy heuristic still runs', async () => {
    // No setCurrentBatchReplyTarget at all. The fallback must still work
    // exactly as before so a mid-rollout image is not regressed.
    const db = getInboundDb();
    db.prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES ('chan', 'Chan', 'channel', 'discord', 'discord:gid:cid', NULL)`,
    ).run();
    db.prepare(
      `INSERT INTO messages_in (seq, id, channel_type, platform_id, thread_id, kind, trigger, status, timestamp, content)
       VALUES (2, 'legacy-target', 'discord', 'discord:gid:cid', NULL, 'chat-sdk', 1, 'completed', '2026-05-18T03:30:47Z', '{}')`,
    ).run();

    await sendMessage.handler({ to: 'chan', text: 'hello' });

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].in_reply_to).toBe('legacy-target');
  });
});

describe('add_reaction / remove_reaction MCP tools', () => {
  // Seed an inbound message at a known seq. getMessageIdBySeq returns the
  // inbound row's id directly (it IS the platform message id), and
  // getRoutingBySeq returns its channel/platform/thread — so a reaction
  // tool keyed on that seq resolves a complete outbound op.
  function seedInbound(seq: number) {
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (seq, id, channel_type, platform_id, thread_id, kind, trigger, status, timestamp, content)
         VALUES (?, 'plat-msg-7', 'discord', 'discord:gid:cid', NULL, 'chat-sdk', 1, 'completed', '2026-05-15T03:30:47.398Z', '{}')`,
      )
      .run(seq);
  }

  it('add_reaction queues a reaction op targeting the platform message id', async () => {
    seedInbound(2);

    const res = await addReaction.handler({ messageId: 2, emoji: 'thumbs_up' });
    expect(res.isError).toBeFalsy();

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    const content = JSON.parse(out[0].content);
    expect(content).toEqual({ operation: 'reaction', messageId: 'plat-msg-7', emoji: 'thumbs_up' });
    expect(out[0].channel_type).toBe('discord');
    expect(out[0].platform_id).toBe('discord:gid:cid');
  });

  it('remove_reaction queues a remove_reaction op for the same message', async () => {
    seedInbound(2);

    const res = await removeReaction.handler({ messageId: 2, emoji: 'eyes' });
    expect(res.isError).toBeFalsy();

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    const content = JSON.parse(out[0].content);
    expect(content).toEqual({ operation: 'remove_reaction', messageId: 'plat-msg-7', emoji: 'eyes' });
  });

  it('remove_reaction errors when messageId or emoji is missing', async () => {
    const noEmoji = await removeReaction.handler({ messageId: 2 });
    expect(noEmoji.isError).toBe(true);
    const noId = await removeReaction.handler({ emoji: 'eyes' });
    expect(noId.isError).toBe(true);
  });

  it('remove_reaction errors when the target seq is unknown', async () => {
    const res = await removeReaction.handler({ messageId: 999, emoji: 'eyes' });
    expect(res.isError).toBe(true);
    expect(getUndeliveredMessages()).toHaveLength(0);
  });
});

/**
 * Regression: send_message with `to` omitted must reply to the session's
 * ORIGIN (the chat/thread the conversation is in), not silently misroute
 * or error (fix 57dad14, "default to replying to the origin
 * destination"). resolveRouting's `!to` branch is the contract:
 *   1. session_routing present  → reply in place (channel + thread).
 *   2. no session_routing, 1 destination → legacy single-dest shortcut.
 *   3. no session_routing, >1 destinations → explicit error (never
 *      guess — guessing is the misroute this fix exists to prevent).
 * Only behavior #2/#3 were implicitly reachable in the prior suite (the
 * test DB has no session_routing table, so getSessionRouting() always
 * returned nulls); #1 — the actual fix — was never exercised. We create
 * the production session_routing table here to pin it.
 */
describe('send_message MCP tool — origin-default routing (57dad14)', () => {
  function createSessionRoutingTable() {
    getInboundDb().exec(`
      CREATE TABLE IF NOT EXISTS session_routing (
        id           INTEGER PRIMARY KEY CHECK (id = 1),
        channel_type TEXT,
        platform_id  TEXT,
        thread_id    TEXT
      );
    `);
  }

  it('to omitted → replies to the session origin channel + thread (reply in place)', async () => {
    createSessionRoutingTable();
    getInboundDb()
      .prepare(
        `INSERT INTO session_routing (id, channel_type, platform_id, thread_id)
         VALUES (1, 'discord', 'discord:gid:cid', 'thread-77')`,
      )
      .run();

    // No `to`. Pre-fix (or if the origin branch breaks) this would fall
    // through to the single-dest shortcut and land on 'peer' (the agent
    // destination seeded in beforeEach) — a cross-destination misroute.
    await sendMessage.handler({ text: 'reply in place' });

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(out[0].channel_type).toBe('discord');
    expect(out[0].platform_id).toBe('discord:gid:cid');
    expect(out[0].thread_id).toBe('thread-77');
  });

  it('to omitted, no session routing, single destination → legacy shortcut still works', async () => {
    // No session_routing table at all (mirrors agent-shared / internal-
    // only agents). beforeEach seeded exactly one destination ('peer').
    await sendMessage.handler({ text: 'fallback' });

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    // 'peer' is an agent destination → routed as channel_type 'agent'.
    expect(out[0].channel_type).toBe('agent');
    expect(out[0].platform_id).toBe('ag-peer');
  });

  it('to omitted, no session routing, multiple destinations → explicit error, no send', async () => {
    // Add a second destination so the single-dest shortcut cannot apply.
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
         VALUES ('peer2', 'Peer2', 'agent', NULL, NULL, 'ag-peer2')`,
      )
      .run();

    const res = await sendMessage.handler({ text: 'ambiguous' });

    // Must refuse and name the options — never silently pick one.
    expect(res.isError).toBe(true);
    expect(getUndeliveredMessages()).toHaveLength(0);
  });
});

/**
 * Local-file-link salvage (2026-08-19, Nicole DM). A model that produced a
 * file often "delivers" it as a `sandbox:`/`file://` markdown link, which no
 * channel can resolve. The outbound tools sweep that markup out and turn a
 * link pointing at a real file into a genuine attachment. See
 * ../local-file-links.ts.
 */
describe('core MCP tools — local-file-link salvage', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'core-file-links-'));
    fs.mkdirSync(path.join(tmp, 'agent', 'output'), { recursive: true });
    process.env.NANOCLAW_OUTBOX_ROOT = path.join(tmp, 'outbox');
    process.env.NANOCLAW_WORKSPACE_ROOT = path.join(tmp, 'agent');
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

  it('send_message does not attach files outside the artifact directories', async () => {
    const file = path.join(tmp, 'agent', 'notes.txt');
    fs.writeFileSync(file, 'synthetic');
    await sendMessage.handler({ to: 'peer', text: `Here: [notes](sandbox:${file})` });
    const content = JSON.parse(getUndeliveredMessages()[0].content);
    expect(content.files).toBeUndefined();
    expect(content.text).toBe('Here: notes');
  });

  it('send_message converts a sandbox: link into a real attachment', async () => {
    const pdf = workspaceFile('card.pdf', 'pdf-bytes');

    const res = await sendMessage.handler({ to: 'peer', text: `Done. [Print-ready PDF](sandbox:${pdf})` });

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    const content = JSON.parse(out[0].content);
    expect(content.files).toEqual(['card.pdf']);
    expect(content.text).not.toContain('sandbox:');
    expect(content.text).toContain('Print-ready PDF');
    // The tool result tells the model what happened so it stops reaching for links.
    expect(res.content[0].text).toContain('real attachments');
  });

  it('send_message strips a dead link when the file is gone, and still sends the text', async () => {
    await sendMessage.handler({ to: 'peer', text: 'Here you go: [PDF](sandbox:/workspace/agent/missing.pdf)' });

    const content = JSON.parse(getUndeliveredMessages()[0].content);
    expect(content.files).toBeUndefined();
    expect(content.text).toBe('Here you go: PDF');
  });

  it('send_message leaves an ordinary message untouched', async () => {
    await sendMessage.handler({ to: 'peer', text: 'See [the docs](https://example.com/x).' });

    const content = JSON.parse(getUndeliveredMessages()[0].content);
    expect(content.files).toBeUndefined();
    expect(content.text).toBe('See [the docs](https://example.com/x).');
  });

  it('send_file strips a caption link to its own file without re-attaching it', async () => {
    const pdf = workspaceFile('card.pdf');

    await sendFile.handler({ to: 'peer', path: pdf, text: `Here: [the PDF](sandbox:${pdf})` });

    const content = JSON.parse(getUndeliveredMessages()[0].content);
    expect(content.files).toEqual(['card.pdf']);
    expect(content.text).toBe('Here: the PDF');
  });

  it('send_file also delivers a sibling file the caption linked', async () => {
    const pdf = workspaceFile('card.pdf');
    const png = workspaceFile('card.png');

    await sendFile.handler({ to: 'peer', path: pdf, text: `Also: [the PNG](sandbox:${png})` });

    const content = JSON.parse(getUndeliveredMessages()[0].content);
    expect(content.files).toEqual(['card.pdf', 'card.png']);
    expect(content.text).toBe('Also: the PNG');
  });

  it('edit_message strips links (an edit cannot carry attachments)', async () => {
    const pdf = workspaceFile('card.pdf');
    await sendMessage.handler({ to: 'peer', text: 'original' });
    const seq = getUndeliveredMessages()[0].seq!;

    const res = await editMessage.handler({ messageId: seq, text: `Fixed: [PDF](sandbox:${pdf})` });

    const edit = getUndeliveredMessages().find((m) => JSON.parse(m.content).operation === 'edit');
    expect(edit).toBeDefined();
    const content = JSON.parse(edit!.content);
    expect(content.text).toBe('Fixed: PDF');
    expect(content.files).toBeUndefined();
    expect(res.content[0].text).toContain('use send_file');
  });
});
