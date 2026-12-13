import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';

import { sendBudget } from './send-budget.js';
import { buildGateQuestion, forwardAttachedFiles, isSafeAttachmentName, routeAgentMessage } from './agent-route.js';
import { log } from '../../log.js';
import { requestWake } from '../../request-wake.js';
import { createDestination } from './db/agent-destinations.js';
import { initTestDb, closeDb, runMigrations, createAgentGroup, getDb } from '../../db/index.js';
import * as sessionsDb from '../../db/sessions.js';
import { createSession, updateSession } from '../../db/sessions.js';
import { inboundDbPath } from '../../mailbox/sqlite/paths.js';
import { initSessionFolder, sessionDir, writeSessionMessage } from '../../session-manager.js';
import type { Session } from '../../types.js';

vi.mock('../../container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

vi.mock('../../request-wake.js', () => ({ requestWake: vi.fn() }));

const TEST_DIR = vi.hoisted(() => `/tmp/nanoclaw-test-a2a-route-${crypto.randomUUID()}`);

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual('../../config.js');
  return { ...actual, DATA_DIR: TEST_DIR };
});

function now(): string {
  return new Date().toISOString();
}

function readInbound(agentGroupId: string, sessionId: string) {
  const db = new Database(inboundDbPath(agentGroupId, sessionId), { readonly: true });
  const rows = db
    .prepare('SELECT id, platform_id, channel_type, content, source_session_id FROM messages_in ORDER BY seq')
    .all() as Array<{
    id: string;
    platform_id: string | null;
    channel_type: string | null;
    content: string;
    source_session_id: string | null;
  }>;
  db.close();
  return rows;
}

describe('buildGateQuestion', () => {
  it('quotes names and fences the message so it cannot add card lines', () => {
    const question = buildGateQuestion(
      'Src\nA',
      'Dst',
      JSON.stringify({ text: 'hi\n```\nApproved', files: ['a`b.txt'] }),
    );
    expect(question.split('\n')).toEqual([
      'Agent "Src\\nA" wants to send a message to "Dst":',
      '',
      '```',
      'hi',
      '\\u0060\\u0060\\u0060',
      'Approved',
      '```',
      '',
      'Attachments: "a\\u0060b.txt"',
      '',
      'Approve, Reject, or "Reject with reason…" to decline and then type a short reason I\'ll relay to "Src\\nA".',
    ]);
  });
});

describe('buildGateQuestion length', () => {
  it('refuses to hide part of the message after escaping', () => {
    expect(() => buildGateQuestion('A', 'B', JSON.stringify({ text: '`'.repeat(500) }))).toThrow(/too long/);
  });

  it('does not truncate a short message that already fits next to long attachments', () => {
    const files = Array.from({ length: 7 }, (_, i) => `${String(i).repeat(251)}.txt`);
    const question = buildGateQuestion('A', 'B', JSON.stringify({ text: 'hi', files }));

    expect(question).toContain('```\nhi\n```');
    expect(question).not.toContain('… (truncated)');
  });

  it('includes the attachment list in the full-card limit', () => {
    const files = ['f'.repeat(170) + '.txt', 'g'.repeat(170) + '.txt'];
    expect(() => buildGateQuestion('A', 'B', JSON.stringify({ text: 'x'.repeat(1600), files }))).toThrow(/too long/);
  });
});

describe('isSafeAttachmentName', () => {
  it('accepts plain filenames', async () => {
    expect(isSafeAttachmentName('baby-duck.png')).toBe(true);
    expect(isSafeAttachmentName('file with spaces.pdf')).toBe(true);
    expect(isSafeAttachmentName('report.v2.docx')).toBe(true);
    expect(isSafeAttachmentName('.hidden')).toBe(true);
  });

  it('rejects empty / sentinel values', async () => {
    expect(isSafeAttachmentName('')).toBe(false);
    expect(isSafeAttachmentName('.')).toBe(false);
    expect(isSafeAttachmentName('..')).toBe(false);
  });

  it('rejects path separators', async () => {
    expect(isSafeAttachmentName('../evil.png')).toBe(false);
    expect(isSafeAttachmentName('/etc/passwd')).toBe(false);
    expect(isSafeAttachmentName('nested/file.txt')).toBe(false);
    expect(isSafeAttachmentName('windows\\path.exe')).toBe(false);
  });

  it('rejects NUL bytes', async () => {
    expect(isSafeAttachmentName('clean\0.png')).toBe(false);
  });

  it('rejects anything path.basename would strip', async () => {
    expect(isSafeAttachmentName('a/b')).toBe(false);
    expect(isSafeAttachmentName('./thing')).toBe(false);
  });

  it('rejects non-string input', async () => {
    expect(isSafeAttachmentName(null as unknown as string)).toBe(false);
    expect(isSafeAttachmentName(undefined as unknown as string)).toBe(false);
  });
});

/**
 * Return-path routing: when an a2a reply targets an agent group with multiple
 * sessions, it must land in the *originating* session — not the newest one.
 *
 * Setup: agent A has two active sessions S1 (older) + S2 (newer).
 * Agent B is the peer A talks to. Bidirectional destinations wired.
 */
describe('routeAgentMessage return-path', () => {
  const A = 'ag-A';
  const B = 'ag-B';
  let S1: Session;
  let S2: Session;
  let SB: Session;

  beforeEach(async () => {
    sendBudget.clear();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });

    const db = await initTestDb();
    await runMigrations(db);

    await createAgentGroup({ id: A, name: 'A', folder: 'a', agent_provider: null, created_at: now() });
    await createAgentGroup({ id: B, name: 'B', folder: 'b', agent_provider: null, created_at: now() });

    // S1 is the originating chat; S2 is A's sole agent-shared fallback.
    S1 = {
      id: 'sess-A-old',
      session_mode: 'shared',
      agent_group_id: A,
      messaging_group_id: null,
      thread_id: 'test:old',
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: '2026-01-01T00:00:00.000Z',
    };
    S2 = {
      id: 'sess-A-new',
      session_mode: 'agent-shared',
      agent_group_id: A,
      messaging_group_id: null,
      thread_id: null,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: '2026-02-01T00:00:00.000Z',
    };
    SB = {
      id: 'sess-B',
      session_mode: 'agent-shared',
      agent_group_id: B,
      messaging_group_id: null,
      thread_id: null,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: '2026-01-15T00:00:00.000Z',
    };
    await createSession(S1);
    await createSession(S2);
    await createSession(SB);
    initSessionFolder(A, S1.id);
    initSessionFolder(A, S2.id);
    initSessionFolder(B, SB.id);

    await createDestination({
      agent_group_id: A,
      local_name: 'b',
      target_type: 'agent',
      target_id: B,
      created_at: now(),
    });
    await createDestination({
      agent_group_id: B,
      local_name: 'a',
      target_type: 'agent',
      target_id: A,
      created_at: now(),
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('keeps one inbound and wake per source emission across replays, including concurrent retries', async () => {
    vi.mocked(requestWake).mockClear();
    const msg = { id: 'first', platform_id: B, content: 'same text', in_reply_to: null };
    await Promise.all([routeAgentMessage(msg, S1), routeAgentMessage(msg, S1)]);
    sendBudget.clear();
    await routeAgentMessage(msg, S1);
    expect(readInbound(B, SB.id)).toHaveLength(1);
    expect(requestWake).toHaveBeenCalledOnce();
    expect(await getDb().all('SELECT seq FROM peer_wake_reservations')).toHaveLength(1);
    for (const change of [{ content: 'changed body' }, { in_reply_to: 'changed reply' }])
      await expect(routeAgentMessage({ ...msg, ...change }, S1)).rejects.toThrow(/changed since acceptance/);
    expect(requestWake).toHaveBeenCalledOnce();
    await routeAgentMessage({ ...msg, id: 'second' }, S1);
    await routeAgentMessage(msg, S2);
    expect(readInbound(B, SB.id).map((r) => r.source_session_id)).toEqual([S1.id, S1.id, S2.id]);
    expect(requestWake).toHaveBeenCalledTimes(3);
  });

  it('does not duplicate a committed handoff when wake failed after insertion', async () => {
    const msg = { id: 'wake-failure', platform_id: B, content: 'work', in_reply_to: null };
    vi.mocked(requestWake).mockClear().mockRejectedValueOnce(new Error('synthetic wake failure'));
    await expect(routeAgentMessage(msg, S1)).rejects.toThrow('synthetic wake failure');
    await routeAgentMessage(msg, S1);
    expect(requestWake).toHaveBeenCalledOnce();
    expect(readInbound(B, SB.id)).toHaveLength(1);
    expect(inboundStatus(B, SB.id)[0].status).toBe('pending');
  });

  it('keeps one fresh folder for a file delivery retry and refuses changed bytes', async () => {
    const msg = {
      id: 'file-row',
      platform_id: B,
      content: JSON.stringify({ text: 'packet', files: ['doc.txt'] }),
      in_reply_to: null,
    };
    const dir = path.join(sessionDir(A, S1.id), 'outbox', msg.id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'doc.txt'), 'original');
    const inbox = path.join(sessionDir(B, SB.id), 'inbox');
    await Promise.all([routeAgentMessage(msg, S1), routeAgentMessage(msg, S1)]);
    const rows = readInbound(B, SB.id);
    expect(rows).toHaveLength(1);
    const dest = path.join(inbox, rows[0].id, 'doc.txt');
    expect(fs.readdirSync(inbox)).toEqual([rows[0].id]);
    expect(fs.readFileSync(dest, 'utf8')).toBe('original');
    fs.writeFileSync(path.join(dir, 'doc.txt'), 'other');
    await expect(routeAgentMessage(msg, S1)).rejects.toThrow(/changed since acceptance/);
    expect(fs.readdirSync(inbox)).toEqual([rows[0].id]);
    expect(fs.readFileSync(dest, 'utf8')).toBe('original');
  });

  it('forward direction: stamps source_session_id on the target inbound row', async () => {
    // A.S1 emits an outbound a2a to B.
    await routeAgentMessage(
      {
        id: 'msg-from-A-S1',
        platform_id: B,
        content: JSON.stringify({ text: 'hello B' }),
        in_reply_to: null,
      },
      S1,
    );

    const bRows = readInbound(B, SB.id);
    expect(bRows).toHaveLength(1);
    expect(bRows[0].platform_id).toBe(A);
    expect(bRows[0].source_session_id).toBe(S1.id); // <- the return address
  });

  it('reply direction: routes back to the originating session, not the newest', async () => {
    // A.S1 sends to B.
    await routeAgentMessage(
      {
        id: 'msg-from-A-S1',
        platform_id: B,
        content: JSON.stringify({ text: 'ping' }),
        in_reply_to: null,
      },
      S1,
    );

    // Capture the synthetic id the host stamped on B's inbound — that's what
    // B's container would reference as `in_reply_to` when replying.
    const bRows = readInbound(B, SB.id);
    const yId = bRows[0].id;

    // B replies to that message.
    await routeAgentMessage(
      {
        id: 'msg-from-B',
        platform_id: A,
        content: JSON.stringify({ text: 'pong' }),
        in_reply_to: yId,
      },
      SB,
    );

    const s1Rows = readInbound(A, S1.id);
    const s2Rows = readInbound(A, S2.id);

    // The reply lands in S1 (originator) even though S2 is newer.
    expect(s1Rows).toHaveLength(1);
    expect(s1Rows[0].platform_id).toBe(B);
    expect(JSON.parse(s1Rows[0].content).text).toBe('pong');
    expect(s2Rows).toHaveLength(0);
  });

  it('fallback: a2a with no in_reply_to falls through to newest-session lookup', async () => {
    // No prior conversation. B initiates an a2a to A out of the blue.
    await routeAgentMessage(
      {
        id: 'msg-from-B-fresh',
        platform_id: A,
        content: JSON.stringify({ text: 'unsolicited' }),
        in_reply_to: null,
      },
      SB,
    );

    // Newest session wins (current heuristic, preserved).
    const s1Rows = readInbound(A, S1.id);
    const s2Rows = readInbound(A, S2.id);
    expect(s1Rows).toHaveLength(0);
    expect(s2Rows).toHaveLength(1);
  });

  it('peer-affinity fallback: with no in_reply_to, routes to most recent peer-source session', async () => {
    // A.S1 sends to B (establishing affinity: B's last contact from A was via S1).
    await routeAgentMessage(
      {
        id: 'msg-from-A-S1-pre',
        platform_id: B,
        content: JSON.stringify({ text: 'context-establishing' }),
        in_reply_to: null,
      },
      S1,
    );

    // B sends a follow-up but its container forgot to set in_reply_to (e.g.
    // emitted via an MCP tool path that doesn't thread the batch's in_reply_to
    // through). The host should still route this to S1 because S1 is the
    // session most recently in conversation with B — not the chronologically
    // newest session of A.
    await routeAgentMessage(
      {
        id: 'msg-from-B-followup',
        platform_id: A,
        content: JSON.stringify({ text: 'standing by' }),
        in_reply_to: null,
      },
      SB,
    );

    const s1Rows = readInbound(A, S1.id);
    const s2Rows = readInbound(A, S2.id);
    // Affinity wins: reply to S1, not the newer S2.
    expect(s1Rows).toHaveLength(1);
    expect(JSON.parse(s1Rows[0].content).text).toBe('standing by');
    expect(s2Rows).toHaveLength(0);
  });

  it('stale origin fallback: closed origin session falls through to newest active', async () => {
    // A.S1 sends to B, establishing source_session_id = S1.id on B's inbound.
    await routeAgentMessage(
      { id: 'msg-fwd', platform_id: B, content: JSON.stringify({ text: 'hello' }), in_reply_to: null },
      S1,
    );
    const bRows = readInbound(B, SB.id);
    const inboundId = bRows[0].id;

    // Close S1 — simulates session cleanup or channel disconnect.
    await updateSession(S1.id, { status: 'closed' });

    // B replies. origin points to S1 (closed), should fall through to S2.
    await routeAgentMessage(
      { id: 'msg-reply-stale', platform_id: A, content: JSON.stringify({ text: 'reply' }), in_reply_to: inboundId },
      SB,
    );

    const s1Rows = readInbound(A, S1.id);
    const s2Rows = readInbound(A, S2.id);
    expect(s1Rows).toHaveLength(0);
    expect(s2Rows).toHaveLength(1);
  });

  /**
   * The interleaving a chat delete can cause: the inbox insert lands, then the delete's
   * transaction commits while the last_active bump waits on it (the central driver holds
   * other queries until a transaction ends), then the bump runs against a deleted row.
   */
  function deleteTargetsBeforeTheirBump(targets: (sessionId: string) => boolean): void {
    const original = sessionsDb.updateSession;
    vi.spyOn(sessionsDb, 'updateSession').mockImplementation(async (id, updates) => {
      if (updates.last_active && targets(id)) await getDb().run('DELETE FROM sessions WHERE id = ?', id);
      return original(id, updates);
    });
  }

  function inboundStatus(agentGroupId: string, sessionId: string): Array<{ id: string; status: string }> {
    const db = new Database(inboundDbPath(agentGroupId, sessionId), { readonly: true });
    const rows = db.prepare('SELECT id, status FROM messages_in ORDER BY seq').all() as Array<{
      id: string;
      status: string;
    }>;
    db.close();
    return rows;
  }

  it('routes again when the target session is deleted while its message lands', async () => {
    deleteTargetsBeforeTheirBump((id) => id === SB.id);

    await routeAgentMessage(
      { id: 'msg-mid-delete', platform_id: B, content: JSON.stringify({ text: 'hello' }), in_reply_to: null },
      S1,
    );

    const live = await getDb().all<{ id: string }>('SELECT id FROM sessions WHERE agent_group_id = ?', B);
    expect(live).toHaveLength(1);
    expect(live[0].id).not.toBe(SB.id);
    const rows = readInbound(B, live[0].id);
    expect(rows).toHaveLength(1);
    expect(rows[0].source_session_id).toBe(S1.id);
    // The copy left in the deleted session's inbox is failed, so its dying container skips it.
    expect(inboundStatus(B, SB.id).map((row) => row.status)).toEqual(['failed']);
  });

  it('throws, leaving the message for delivery to retry, when every attempt loses its target', async () => {
    deleteTargetsBeforeTheirBump(() => true);

    await expect(
      routeAgentMessage(
        { id: 'msg-always-deleted', platform_id: B, content: JSON.stringify({ text: 'hello' }), in_reply_to: null },
        S1,
      ),
    ).rejects.toThrow(/deleted on every routing attempt/);
  });

  it('cross-agent-group guard: origin session belonging to wrong agent group is rejected', async () => {
    // Third agent group C sends to B, stamping source_session_id = SC on B's inbound.
    const C = 'ag-C';
    await createAgentGroup({ id: C, name: 'C', folder: 'c', agent_provider: null, created_at: now() });
    const SC: Session = {
      id: 'sess-C',
      session_mode: 'agent-shared',
      agent_group_id: C,
      messaging_group_id: null,
      thread_id: null,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: '2026-03-01T00:00:00.000Z',
    };
    await createSession(SC);
    initSessionFolder(C, SC.id);
    await createDestination({
      agent_group_id: C,
      local_name: 'b',
      target_type: 'agent',
      target_id: B,
      created_at: now(),
    });

    await routeAgentMessage(
      { id: 'msg-from-C', platform_id: B, content: JSON.stringify({ text: 'from C' }), in_reply_to: null },
      SC,
    );
    const bRows = readInbound(B, SB.id);
    const cInboundId = bRows.find((r) => r.platform_id === C)!.id;

    // B replies to A, but in_reply_to references the C-originated row.
    // Guard rejects (SC belongs to C, not A) → falls through to newest of A.
    await routeAgentMessage(
      {
        id: 'msg-reply-tamper',
        platform_id: A,
        content: JSON.stringify({ text: 'misdirected' }),
        in_reply_to: cInboundId,
      },
      SB,
    );

    const s1Rows = readInbound(A, S1.id);
    const s2Rows = readInbound(A, S2.id);
    expect(s1Rows).toHaveLength(0);
    expect(s2Rows).toHaveLength(1);
  });

  it('in_reply_to referencing a non-a2a row falls through to newest session', async () => {
    // Write a channel message into B's inbound (no source_session_id).
    await writeSessionMessage(B, SB.id, {
      id: 'channel-msg-1',
      kind: 'chat',
      timestamp: now(),
      platformId: 'user-123',
      channelType: 'slack',
      threadId: null,
      content: 'hello from slack',
    });

    // B replies to A with in_reply_to pointing to the channel message.
    // source_session_id is null → peer-affinity finds nothing → newest of A.
    await routeAgentMessage(
      {
        id: 'msg-reply-channel',
        platform_id: A,
        content: JSON.stringify({ text: 'response' }),
        in_reply_to: 'channel-msg-1',
      },
      SB,
    );

    const s1Rows = readInbound(A, S1.id);
    const s2Rows = readInbound(A, S2.id);
    expect(s1Rows).toHaveLength(0);
    expect(s2Rows).toHaveLength(1);
  });

  it('self-message is allowed without a destination row', async () => {
    // A targets itself — no agent_destinations row exists for A→A.
    await routeAgentMessage(
      { id: 'self-msg', platform_id: A, content: JSON.stringify({ text: 'self-note' }), in_reply_to: null },
      S1,
    );

    // Lands in S2 (newest active session of A via resolveSession fallback).
    const s2Rows = readInbound(A, S2.id);
    expect(s2Rows).toHaveLength(1);
    expect(JSON.parse(s2Rows[0].content).text).toBe('self-note');
  });

  it('stops alternating wakes across sessions without a peer notice or a target copy', async () => {
    vi.mocked(requestWake).mockClear();
    for (const [i, source] of [S1, SB, S2, SB].entries()) {
      await routeAgentMessage(
        { id: `hop-${i}`, platform_id: source === SB ? A : B, content: 'handoff', in_reply_to: null },
        source,
      );
    }
    expect(requestWake).toHaveBeenCalledTimes(4);
    // Clearing process-local transfer limits must not erase the host's wake history.
    sendBudget.clear();
    const outbound = {
      id: 'blocked',
      platform_id: B,
      content: JSON.stringify({ text: 'another hop', failureNotice: true }),
      in_reply_to: 'unrelated',
      depth: 0,
    };
    await expect(routeAgentMessage(outbound, S1)).rejects.toThrow(/peer wake circuit/);
    expect(requestWake).toHaveBeenCalledTimes(4);
    expect(readInbound(B, SB.id)).toHaveLength(2);
    expect(readInbound(A, S1.id)).toHaveLength(1);
    expect(readInbound(A, S2.id)).toHaveLength(1);
  });

  it('keeps caller depth out of handoffs and charges the normal edge budget', async () => {
    const msg = { id: 'handoff', platform_id: B, content: JSON.stringify({ text: 'review' }), in_reply_to: null };
    const outbound = { ...msg, depth: 0, causalDepth: 99 };
    await routeAgentMessage(outbound, S1);
    expect(JSON.parse(readInbound(B, SB.id)[0].content)).toEqual({ text: 'review' });

    for (let i = 1; i < 8; i++) await routeAgentMessage({ ...msg, id: `follow-${i}` }, S1);
    await expect(routeAgentMessage({ ...outbound, id: 'extra' }, S1)).rejects.toThrow(/budget/);
    expect(readInbound(B, SB.id)).toHaveLength(8);
    expect(readInbound(A, S1.id)).toHaveLength(0);
  });
  it.each(['/clear', ' /upload-trace', '/model test', '/custom@bot'])(
    'refuses command %s from peer and self before delivery',
    async (text) => {
      for (const target of [A, B])
        await expect(
          routeAgentMessage(
            { id: 'command', platform_id: target, content: JSON.stringify({ text }), in_reply_to: null },
            S1,
          ),
        ).rejects.toThrow(/cannot run commands/);
      expect(readInbound(B, SB.id)).toHaveLength(0);
      expect(readInbound(A, S2.id)).toHaveLength(0);
    },
  );
  it('refuses sender-supplied metadata and oversized content before resolving attachments', async () => {
    for (const body of [
      { text: 'hi', depth: 0 },
      { text: 'hi', causalDepth: 1 },
      { text: 'hi', attachments: [] },
      { text: 'hi', localPath: 'ignored' },
      { text: 'hi', author: {} },
      { text: 'x'.repeat(33000) },
      { text: 'hi', files: Array.from({ length: 9 }, (_, i) => i + '.txt') },
    ]) {
      await expect(
        routeAgentMessage({ id: 'bad', platform_id: B, content: JSON.stringify(body), in_reply_to: null }, S1),
      ).rejects.toThrow();
    }
    expect(readInbound(B, SB.id)).toHaveLength(0);
  });
  it('does not copy an oversized regular file or include its reference', async () => {
    const dir = path.join(sessionDir(A, S1.id), 'outbox', 'large');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'large.bin'), '');
    fs.truncateSync(path.join(dir, 'large.bin'), 8 * 1024 * 1024 + 1);
    await routeAgentMessage(
      {
        id: 'large',
        platform_id: B,
        content: JSON.stringify({ text: 'note', files: ['large.bin'] }),
        in_reply_to: null,
      },
      S1,
    );
    expect(JSON.parse(readInbound(B, SB.id)[0].content)).toEqual({ text: 'note', attachments: [] });
  });

  it('file forwarding: copies bytes from source outbox to target inbox', async () => {
    // Place a file in S1's outbox for the message.
    const outboxDir = path.join(sessionDir(A, S1.id), 'outbox', 'msg-with-file');
    fs.mkdirSync(outboxDir, { recursive: true });
    fs.writeFileSync(path.join(outboxDir, 'report.pdf'), 'fake-pdf-bytes');

    await routeAgentMessage(
      {
        id: 'msg-with-file',
        platform_id: B,
        content: JSON.stringify({ text: 'see attached', files: ['report.pdf'] }),
        in_reply_to: null,
      },
      S1,
    );

    const bRows = readInbound(B, SB.id);
    expect(bRows).toHaveLength(1);
    const parsed = JSON.parse(bRows[0].content);
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0].name).toBe('report.pdf');
    expect(parsed.attachments[0].type).toBe('file');

    // Verify actual file bytes were copied to the target inbox.
    const targetPath = path.join(sessionDir(B, SB.id), parsed.attachments[0].localPath);
    expect(fs.existsSync(targetPath)).toBe(true);
    expect(fs.readFileSync(targetPath, 'utf-8')).toBe('fake-pdf-bytes');
  });

  it('file forwarding: skips symlinked source files', async () => {
    const secretPath = path.join(TEST_DIR, 'host-secret.txt');
    fs.writeFileSync(secretPath, 'host-secret-bytes');

    const outboxDir = path.join(sessionDir(A, S1.id), 'outbox', 'msg-with-symlink');
    fs.mkdirSync(outboxDir, { recursive: true });
    fs.symlinkSync(secretPath, path.join(outboxDir, 'safe-name.txt'));

    await routeAgentMessage(
      {
        id: 'msg-with-symlink',
        platform_id: B,
        content: JSON.stringify({ text: 'see attached', files: ['safe-name.txt'] }),
        in_reply_to: null,
      },
      S1,
    );

    const bRows = readInbound(B, SB.id);
    expect(bRows).toHaveLength(1);
    const parsed = JSON.parse(bRows[0].content);
    expect(parsed.attachments).toHaveLength(0);
  });

  // #2828 — target-side symlink containment. A compromised target agent can
  // write inside its own session dir; these tests prove it cannot redirect a
  // forwarded attachment outside the session sandbox via a pre-placed symlink.

  it('file forwarding (#2828): skips a symlinked target inbox dir, writes nothing outside', async () => {
    const warnSpy = vi.spyOn(log, 'warn');
    const canaryDir = path.join(TEST_DIR, 'canary-outside-inbox');
    fs.mkdirSync(canaryDir, { recursive: true });

    // Source has a real attachment to forward.
    const outboxDir = path.join(sessionDir(A, S1.id), 'outbox', 'msg-evil-inbox');
    fs.mkdirSync(outboxDir, { recursive: true });
    fs.writeFileSync(path.join(outboxDir, 'pwn.txt'), 'attacker-bytes');

    // Target pre-places its whole `inbox` as a symlink pointing outside.
    const targetInbox = path.join(sessionDir(B, SB.id), 'inbox');
    fs.rmSync(targetInbox, { recursive: true, force: true });
    fs.symlinkSync(canaryDir, targetInbox);

    await routeAgentMessage(
      {
        id: 'msg-evil-inbox',
        platform_id: B,
        content: JSON.stringify({ text: 'see attached', files: ['pwn.txt'] }),
        in_reply_to: null,
      },
      S1,
    );

    // Message still routes — just with no attachments.
    const bRows = readInbound(B, SB.id);
    expect(bRows).toHaveLength(1);
    expect(JSON.parse(bRows[0].content).attachments).toHaveLength(0);

    // Nothing was written through the symlink to the canary location.
    expect(fs.readdirSync(canaryDir)).toHaveLength(0);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('file forwarding (#2828): skips a symlinked inbox/<msgId> subdir, writes nothing outside', async () => {
    const warnSpy = vi.spyOn(log, 'warn');
    const canaryDir = path.join(TEST_DIR, 'canary-outside-subdir');
    fs.mkdirSync(canaryDir, { recursive: true });

    const outboxDir = path.join(sessionDir(A, S1.id), 'outbox', 'msg-evil-subdir');
    fs.mkdirSync(outboxDir, { recursive: true });
    fs.writeFileSync(path.join(outboxDir, 'pwn.txt'), 'attacker-bytes');

    // The forwarded a2a msg id generated inside routeAgentMessage is random, so
    // a symlink can't be pre-placed at inbox/<that-id>. Drive forwardAttachedFiles
    // directly with a fixed target message id and plant the symlink at that path.
    const targetMsgId = 'evil-subdir-msg';
    const realInbox = path.join(sessionDir(B, SB.id), 'inbox');
    fs.mkdirSync(realInbox, { recursive: true });
    fs.symlinkSync(canaryDir, path.join(realInbox, targetMsgId));

    const attachments = forwardAttachedFiles(
      { agentGroupId: A, sessionId: S1.id, messageId: 'msg-evil-subdir', filenames: ['pwn.txt'] },
      { agentGroupId: B, sessionId: SB.id, messageId: targetMsgId },
    );

    expect(attachments).toHaveLength(0);
    expect(fs.readdirSync(canaryDir)).toHaveLength(0);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('file forwarding (#2828): refuses a pre-existing symlinked dst file (COPYFILE_EXCL)', async () => {
    const warnSpy = vi.spyOn(log, 'warn');
    const canaryFile = path.join(TEST_DIR, 'canary-dst-target.txt');
    fs.writeFileSync(canaryFile, 'original-canary');

    const outboxDir = path.join(sessionDir(A, S1.id), 'outbox', 'msg-evil-dst');
    fs.mkdirSync(outboxDir, { recursive: true });
    fs.writeFileSync(path.join(outboxDir, 'doc.txt'), 'attacker-bytes');

    // inbox/<msgId>/ is a real dir, but contains a pre-placed symlink named
    // exactly like the incoming attachment, pointing at the canary file.
    // We can only do this once we know the a2a msg id, which is generated
    // inside routeAgentMessage. So we instead drive forwardAttachedFiles
    // directly with a fixed target message id.
    const targetMsgId = 'fixed-evil-dst';
    const realInboxSubdir = path.join(sessionDir(B, SB.id), 'inbox', targetMsgId);
    fs.mkdirSync(realInboxSubdir, { recursive: true });
    fs.symlinkSync(canaryFile, path.join(realInboxSubdir, 'doc.txt'));

    const attachments = forwardAttachedFiles(
      { agentGroupId: A, sessionId: S1.id, messageId: 'msg-evil-dst', filenames: ['doc.txt'] },
      { agentGroupId: B, sessionId: SB.id, messageId: targetMsgId },
    );

    // The exclusive write failed → nothing forwarded.
    expect(attachments).toHaveLength(0);
    // Canary file untouched (symlink not followed/overwritten).
    expect(fs.readFileSync(canaryFile, 'utf-8')).toBe('original-canary');
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('file forwarding: refuses a symlinked source outbox root, copies nothing', async () => {
    // A host directory shaped like an outbox message dir.
    const hostDir = path.join(TEST_DIR, 'host-outside');
    fs.mkdirSync(path.join(hostDir, 'msg-root'), { recursive: true });
    fs.writeFileSync(path.join(hostDir, 'msg-root', 'secret.txt'), 'host-secret-bytes');

    // Source replaces its whole `outbox` with a symlink to it.
    const sourceOutbox = path.join(sessionDir(A, S1.id), 'outbox');
    fs.rmSync(sourceOutbox, { recursive: true, force: true });
    fs.symlinkSync(hostDir, sourceOutbox);

    const attachments = forwardAttachedFiles(
      { agentGroupId: A, sessionId: S1.id, messageId: 'msg-root', filenames: ['secret.txt'] },
      { agentGroupId: B, sessionId: SB.id, messageId: 'fwd-root' },
    );

    expect(attachments).toHaveLength(0);
    expect(fs.existsSync(path.join(sessionDir(B, SB.id), 'inbox', 'fwd-root', 'secret.txt'))).toBe(false);
  });

  it('file forwarding (#2828 regression): a normal forward still works end-to-end', async () => {
    const outboxDir = path.join(sessionDir(A, S1.id), 'outbox', 'msg-ok-file');
    fs.mkdirSync(outboxDir, { recursive: true });
    fs.writeFileSync(path.join(outboxDir, 'ok.txt'), 'legit-bytes');

    await routeAgentMessage(
      {
        id: 'msg-ok-file',
        platform_id: B,
        content: JSON.stringify({ text: 'see attached', files: ['ok.txt'] }),
        in_reply_to: null,
      },
      S1,
    );

    const bRows = readInbound(B, SB.id);
    expect(bRows).toHaveLength(1);
    const parsed = JSON.parse(bRows[0].content);
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0].name).toBe('ok.txt');
    const targetPath = path.join(sessionDir(B, SB.id), parsed.attachments[0].localPath);
    expect(fs.existsSync(targetPath)).toBe(true);
    expect(fs.readFileSync(targetPath, 'utf-8')).toBe('legit-bytes');
  });
});
