import Database from 'better-sqlite3';
import fs from 'fs';
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';

import './guard.js'; // register the a2a.send catalog entry (incl. the policy hold)
import { routeAgentMessage } from './agent-route.js';
import { sendBudget } from './send-budget.js';
import { createDestination, deleteDestination, deleteAllDestinationsTouching } from './db/agent-destinations.js';
import { getMessagePolicy, removeMessagePolicy, setMessagePolicy } from './db/agent-message-policies.js';
import { applyA2aMessageGate } from './message-gate.js';
import { initTestDb, closeDb, runMigrations, createAgentGroup } from '../../db/index.js';
import { getDb } from '../../db/connection.js';
import { wakeContainer } from '../../container-runner.js';
import { createPendingApproval, createSession, deletePendingApproval, getPendingApproval } from '../../db/sessions.js';
import { requestApproval } from '../approvals/index.js';
import { inboundDbPath } from '../../mailbox/sqlite/paths.js';
import { initSessionFolder, sessionDir } from '../../session-manager.js';
import type { PendingApproval, Session } from '../../types.js';

vi.mock('../../container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

vi.mock('../approvals/index.js', async (importActual) => {
  const actual = await importActual<typeof import('../approvals/index.js')>();
  return { ...actual, requestApproval: vi.fn().mockResolvedValue(undefined) };
});

const TEST_DIR = vi.hoisted(() => `/tmp/nanoclaw-test-a2a-gate-${crypto.randomUUID()}`);
vi.mock('../../config.js', async () => {
  const actual = await vi.importActual('../../config.js');
  return { ...actual, DATA_DIR: TEST_DIR };
});

const A = 'ag-A';
const B = 'ag-B';

function now(): string {
  return new Date().toISOString();
}

async function policyCount(): Promise<number> {
  return (await getDb().get<{ n: number }>('SELECT COUNT(*) AS n FROM agent_message_policies'))!.n;
}

function readInbound(agentGroupId: string, sessionId: string) {
  const db = new Database(inboundDbPath(agentGroupId, sessionId), { readonly: true });
  const rows = db.prepare('SELECT id, platform_id, content FROM messages_in ORDER BY seq').all() as Array<{
    id: string;
    platform_id: string | null;
    content: string;
  }>;
  db.close();
  return rows;
}

function makeSession(id: string, agentGroupId: string): Session {
  return {
    id,
    agent_group_id: agentGroupId,
    session_mode: 'agent-shared',
    messaging_group_id: null,
    thread_id: null,
    agent_provider: null,
    status: 'active',
    container_status: 'stopped',
    last_active: null,
    created_at: now(),
  };
}

/** Seed a live a2a hold row (what requestApproval writes) and return it as the grant. */
async function seedA2aHold(
  approvalId: string,
  payload: Record<string, unknown>,
  createdAt = now(),
): Promise<PendingApproval> {
  const policy = await getMessagePolicy(A, B);
  await createPendingApproval({
    approval_id: approvalId,
    session_id: 'sess-A',
    request_id: approvalId,
    action: 'a2a_message_gate',
    payload: JSON.stringify({ sourceAgentGroupId: A, policyVersion: policy?.created_at, ...payload }),
    status: 'approved',
    created_at: createdAt,
    agent_group_id: A,
    title: 'Message approval',
    options_json: '[]',
    approver_user_id: 'telegram:dana',
  });
  return (await getPendingApproval(approvalId))!;
}

describe('agent message policies', () => {
  let SA: Session;
  let SB: Session;

  beforeEach(async () => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
    const db = await initTestDb();
    await runMigrations(db);
    sendBudget.clear();
    vi.mocked(requestApproval).mockClear();

    await createAgentGroup({ id: A, name: 'A', folder: 'a', agent_provider: null, created_at: now() });
    await createAgentGroup({ id: B, name: 'B', folder: 'b', agent_provider: null, created_at: now() });
    SA = makeSession('sess-A', A);
    SB = makeSession('sess-B', B);
    await createSession(SA);
    await createSession(SB);
    initSessionFolder(A, SA.id);
    initSessionFolder(B, SB.id);
    // A→B connection wired.
    await createDestination({
      agent_group_id: A,
      local_name: 'b',
      target_type: 'agent',
      target_id: B,
      created_at: now(),
    });
  });

  afterEach(async () => {
    await closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  // ── policy table round-trip ──

  it('set / get / remove round-trip, incl. approver', async () => {
    expect(await getMessagePolicy(A, B)).toBeUndefined();

    await setMessagePolicy(A, B, 'telegram:sam', now());
    expect(await getMessagePolicy(A, B)).toMatchObject({
      from_agent_group_id: A,
      to_agent_group_id: B,
      approver: 'telegram:sam',
    });
    expect(await policyCount()).toBe(1);

    // Upsert updates the approver without inserting a duplicate row.
    await setMessagePolicy(A, B, 'telegram:dana', now());
    expect((await getMessagePolicy(A, B))!.approver).toBe('telegram:dana');
    expect(await policyCount()).toBe(1);

    expect(await removeMessagePolicy(A, B)).toBe(true);
    expect(await getMessagePolicy(A, B)).toBeUndefined();
    expect(await removeMessagePolicy(A, B)).toBe(false);
  });

  // ── gate behavior in routeAgentMessage ──

  it('no policy → routes normally, no approval requested', async () => {
    await routeAgentMessage(
      { id: 'm1', platform_id: B, content: JSON.stringify({ text: 'hi B' }), in_reply_to: null },
      SA,
    );
    expect(readInbound(B, SB.id)).toHaveLength(1);
    expect(requestApproval).not.toHaveBeenCalled();
  });

  it('does not ask again for an already delivered direct emission after a policy change', async () => {
    const msg = { id: 'lost-ack', platform_id: B, content: 'original', in_reply_to: null };
    await routeAgentMessage(msg, SA);
    await setMessagePolicy(A, B, 'telegram:dana', now());
    await routeAgentMessage(msg, SA);
    expect(readInbound(B, SB.id)).toHaveLength(1);
    expect(requestApproval).not.toHaveBeenCalled();
    await expect(routeAgentMessage({ ...msg, content: 'changed' }, SA)).rejects.toThrow(/changed since acceptance/);
    await routeAgentMessage({ ...msg, id: 'independent' }, SA);
    expect(requestApproval).toHaveBeenCalledOnce();
  });

  it('never acknowledges an incomplete approved transfer; retries stage in a fresh folder', async () => {
    await setMessagePolicy(A, B, 'telegram:dana', now());
    const dir = sessionDir(A, SA.id) + '/outbox/transfer';
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(dir + '/one.txt', 'one');
    fs.writeFileSync(dir + '/two.txt', 'two');
    const msg = {
      id: 'transfer',
      platform_id: B,
      content: JSON.stringify({ text: 'both', files: ['one.txt', 'two.txt'] }),
      in_reply_to: null,
    };
    await routeAgentMessage(msg, SA);
    const approval = await seedA2aHold('approve-transfer', vi.mocked(requestApproval).mock.calls[0][0].payload);
    const inbox = sessionDir(B, SB.id) + '/inbox';
    fs.mkdirSync(inbox, { recursive: true });
    fs.renameSync(inbox, inbox + '-held');
    fs.writeFileSync(inbox, 'blocked');
    await expect(routeAgentMessage(msg, SA, { grant: approval })).rejects.toThrow(/stage all approved/);
    expect(readInbound(B, SB.id)).toHaveLength(0);
    fs.unlinkSync(inbox);
    fs.renameSync(inbox + '-held', inbox);
    await routeAgentMessage(msg, SA, { grant: approval });
    const [row] = readInbound(B, SB.id);
    expect(JSON.parse(row.content).attachments).toHaveLength(2);
    expect(fs.readFileSync(inbox + '/' + row.id + '/two.txt', 'utf8')).toBe('two');
  });

  it('policy present → holds the message and requests approval from the policy approver', async () => {
    await setMessagePolicy(A, B, 'telegram:dana', now());

    await routeAgentMessage(
      { id: 'm2', platform_id: B, content: JSON.stringify({ text: 'sensitive' }), in_reply_to: null },
      SA,
    );

    // Held: nothing routed to B.
    expect(readInbound(B, SB.id)).toHaveLength(0);
    // One approval requested, to the policy's approver.
    expect(requestApproval).toHaveBeenCalledTimes(1);
    const opts = vi.mocked(requestApproval).mock.calls[0][0];
    expect(opts.action).toBe('a2a_message_gate');
    expect(opts.approverUserId).toBe('telegram:dana');
    expect(opts.payload).toMatchObject({ id: 'm2', platform_id: B });
    expect(JSON.parse(String(opts.payload.content)).text).toBe('sensitive');
  });

  it('refuses incomplete cards before requesting approval', async () => {
    await setMessagePolicy(A, B, 'telegram:dana', now());
    await expect(
      routeAgentMessage(
        { id: 'too-long', platform_id: B, content: JSON.stringify({ text: 'x'.repeat(2100) }), in_reply_to: null },
        SA,
      ),
    ).rejects.toThrow(/too long/);
    expect(requestApproval).not.toHaveBeenCalled();
    expect(readInbound(B, SB.id)).toHaveLength(0);
  });
  it('rejects a changed body for the same approved target', async () => {
    await setMessagePolicy(A, B, 'telegram:dana', now());
    const payload = { id: 'held', platform_id: B, content: JSON.stringify({ text: 'first' }), in_reply_to: null };
    const approval = await seedA2aHold('appr-content', payload);
    const notify = vi.fn();
    await applyA2aMessageGate({
      session: SA,
      userId: 'telegram:dana',
      notify,
      payload: { ...payload, content: JSON.stringify({ text: 'second' }) },
      approval,
    });
    expect(notify).toHaveBeenCalledOnce();
    expect(readInbound(B, SB.id)).toHaveLength(0);
  });
  it('self-message is never gated even if a policy row somehow exists', async () => {
    await setMessagePolicy(A, A, 'telegram:dana', now()); // pathological, but must be ignored
    await routeAgentMessage(
      { id: 'self', platform_id: A, content: JSON.stringify({ text: 'note' }), in_reply_to: null },
      SA,
    );
    expect(requestApproval).not.toHaveBeenCalled();
    expect(readInbound(A, SA.id)).toHaveLength(1);
  });

  it('ghost policy (policy row, no destination row) still denies — deny beats the policy hold', async () => {
    await deleteDestination(A, 'b'); // removes A→B — the destination ACL now denies
    await setMessagePolicy(A, B, 'telegram:dana', now()); // ...but a stale policy row remains

    await expect(
      routeAgentMessage({ id: 'ghost', platform_id: B, content: JSON.stringify({ text: 'x' }), in_reply_to: null }, SA),
    ).rejects.toThrow(/unauthorized agent-to-agent/);
    expect(requestApproval).not.toHaveBeenCalled();
    expect(readInbound(B, SB.id)).toHaveLength(0);
  });

  // ── approve handler re-enters the guarded route with the grant ──

  it('applyA2aMessageGate delivers the held message to the target (valid grant)', async () => {
    await setMessagePolicy(A, B, 'telegram:dana', now());
    const payload = { id: 'held-1', platform_id: B, content: JSON.stringify({ text: 'approved!' }), in_reply_to: null };
    const approval = await seedA2aHold('appr-a2a-1', payload);

    const notify = vi.fn();
    await applyA2aMessageGate({ session: SA, userId: 'telegram:dana', notify, payload, approval });

    const bRows = readInbound(B, SB.id);
    expect(bRows).toHaveLength(1);
    expect(JSON.parse(bRows[0].content).text).toBe('approved!');
    expect(notify).not.toHaveBeenCalled();
    // The hold is satisfied by the grant — no second card.
    expect(requestApproval).not.toHaveBeenCalled();
  });

  it('deduplicates an approved text replay per mailbox, not by outbound id or content', async () => {
    await setMessagePolicy(A, B, 'telegram:dana', now());
    const payload = { id: 'same', platform_id: B, content: 'repeat', in_reply_to: null };
    const first = await seedA2aHold('first', payload);
    const second = await seedA2aHold('second', payload);
    vi.mocked(wakeContainer).mockClear();
    const replay = (grant: PendingApproval) => routeAgentMessage(payload, SA, { grant });
    await replay(first);
    sendBudget.clear();
    await replay(first);
    expect(readInbound(B, SB.id)).toHaveLength(1);
    expect(wakeContainer).toHaveBeenCalledTimes(1);
    expect(await getDb().all('SELECT seq FROM peer_wake_reservations')).toHaveLength(1);

    await Promise.all([replay(second), replay(second)]);
    expect(readInbound(B, SB.id)).toHaveLength(2);
    expect(wakeContainer).toHaveBeenCalledTimes(2);
    await deleteDestination(A, 'b');
    await expect(replay(first)).rejects.toThrow(/unauthorized agent-to-agent/);
  });

  it('destination revoked between hold and approve → refused cleanly, requester told, nothing delivered', async () => {
    await setMessagePolicy(A, B, 'telegram:dana', now());
    const payload = { id: 'held-2', platform_id: B, content: JSON.stringify({ text: 'stale' }), in_reply_to: null };
    const approval = await seedA2aHold('appr-a2a-2', payload);

    await deleteDestination(A, 'b'); // revoke A→B while the card is pending

    const notify = vi.fn();
    // An expected policy refusal — resolves (no throw), so the response
    // handler never records it as a handler crash.
    await applyA2aMessageGate({ session: SA, userId: 'telegram:dana', notify, payload, approval });

    expect(readInbound(B, SB.id)).toHaveLength(0);
    expect(notify).toHaveBeenCalledWith(expect.stringMatching(/not delivered.*no destination for/));
  });

  it('mismatched grant (held for another target) refuses the replay cleanly', async () => {
    await setMessagePolicy(A, B, 'telegram:dana', now());
    // Grant was approved for a message to A (different target than the replay).
    const approval = await seedA2aHold('appr-a2a-3', { id: 'other', platform_id: A, content: '{}', in_reply_to: null });
    const payload = { id: 'held-3', platform_id: B, content: JSON.stringify({ text: 'swap' }), in_reply_to: null };

    const notify = vi.fn();
    await applyA2aMessageGate({ session: SA, userId: 'telegram:dana', notify, payload, approval });

    expect(readInbound(B, SB.id)).toHaveLength(0);
    expect(notify).toHaveBeenCalledWith(expect.stringMatching(/not delivered.*invalid or mismatched grant/));
  });

  it('a grant only works while its row is live (executes once)', async () => {
    await setMessagePolicy(A, B, 'telegram:dana', now());
    const payload = { id: 'held-4', platform_id: B, content: JSON.stringify({ text: 'once' }), in_reply_to: null };
    const approval = await seedA2aHold('appr-a2a-4', payload);

    await deletePendingApproval(approval.approval_id); // resolution already consumed the row

    const notify = vi.fn();
    await applyA2aMessageGate({ session: SA, userId: 'telegram:dana', notify, payload, approval });

    expect(readInbound(B, SB.id)).toHaveLength(0);
    expect(notify).toHaveBeenCalledWith(expect.stringMatching(/not delivered.*invalid or mismatched grant/));
  });

  it.each(['removed', 'replaced', 'renewed', 'expired', 'wrong clicker'] as const)(
    'declines a %s approval',
    async (mode) => {
      const stamp = now();
      await setMessagePolicy(A, B, 'telegram:dana', stamp);
      const payload = { id: 'held', platform_id: B, content: JSON.stringify({ text: 'test' }), in_reply_to: null };
      const approval = await seedA2aHold(
        'held',
        payload,
        mode === 'expired' ? new Date(Date.now() - 16 * 60_000).toISOString() : now(),
      );
      if (mode === 'removed') await removeMessagePolicy(A, B);
      if (mode === 'replaced' || mode === 'renewed')
        await setMessagePolicy(A, B, mode === 'replaced' ? 'telegram:sam' : 'telegram:dana', stamp);
      const notify = vi.fn();
      await applyA2aMessageGate({
        session: SA,
        userId: mode === 'wrong clicker' ? 'telegram:sam' : 'telegram:dana',
        notify,
        payload,
        approval,
      });
      expect(notify).toHaveBeenCalledOnce();
      expect(readInbound(B, SB.id)).toHaveLength(0);
    },
  );

  it('expires a claimed card even when a removed policy returns with the identical version', async () => {
    const stamp = now();
    await setMessagePolicy(A, B, 'telegram:dana', stamp);
    const payload = { id: 'held', platform_id: B, content: JSON.stringify({ text: 'test' }), in_reply_to: null };
    const approval = await seedA2aHold('held', payload);
    await removeMessagePolicy(A, B);
    expect((await getPendingApproval('held'))?.status).toBe('expired');
    await setMessagePolicy(A, B, 'telegram:dana', stamp);
    const notify = vi.fn();
    await applyA2aMessageGate({ session: SA, userId: 'telegram:dana', notify, payload, approval });
    expect(notify).toHaveBeenCalledOnce();
    expect(readInbound(B, SB.id)).toHaveLength(0);
  });

  it('deduplicates approved file callbacks after validation and keeps distinct approvals independent', async () => {
    await setMessagePolicy(A, B, 'telegram:dana', now());
    const dir = sessionDir(A, SA.id) + '/outbox/file-send';
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(dir + '/doc.txt', 'one');
    const msg = {
      id: 'file-send',
      platform_id: B,
      content: JSON.stringify({ text: 'report', files: ['doc.txt'] }),
      in_reply_to: null,
    };
    await routeAgentMessage(msg, SA);
    const payload = vi.mocked(requestApproval).mock.calls[0][0].payload;
    const first = await seedA2aHold('first-file', payload);
    const second = await seedA2aHold('second-file', payload);
    const replay = (grant: PendingApproval) => routeAgentMessage(msg, SA, { grant });
    vi.mocked(wakeContainer).mockClear();
    sendBudget.clear();
    await Promise.all([replay(first), replay(first)]);
    sendBudget.clear();
    await replay(first);
    await replay(second);
    const rows = readInbound(B, SB.id);
    expect(rows).toHaveLength(2);
    expect(wakeContainer).toHaveBeenCalledTimes(2);
    const inbox = sessionDir(B, SB.id) + '/inbox';
    expect(fs.readdirSync(inbox).sort()).toEqual(rows.map((r) => r.id).sort());
    for (const row of rows) expect(fs.readFileSync(inbox + '/' + row.id + '/doc.txt', 'utf8')).toBe('one');
    fs.writeFileSync(dir + '/doc.txt', 'two');
    await expect(replay(first)).rejects.toThrow(/changed since approval/);
    await deleteDestination(A, 'b');
    await expect(replay(first)).rejects.toThrow(/unauthorized agent-to-agent/);
    expect(wakeContainer).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])('binds the exact held bytes to the card (changed=%s)', async (changed) => {
    await setMessagePolicy(A, B, 'telegram:dana', now());
    const dir = sessionDir(A, SA.id) + '/outbox/held';
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(dir + '/doc.txt', 'one');
    await routeAgentMessage(
      {
        id: 'held',
        platform_id: B,
        content: JSON.stringify({ text: 'report', files: ['doc.txt'] }),
        in_reply_to: null,
      },
      SA,
    );
    const payload = vi.mocked(requestApproval).mock.calls[0][0].payload;
    const approval = await seedA2aHold('files', payload);
    if (changed) fs.writeFileSync(dir + '/doc.txt', 'two');
    const notify = vi.fn();
    await applyA2aMessageGate({ session: SA, userId: 'telegram:dana', notify, payload, approval });
    expect(readInbound(B, SB.id)).toHaveLength(changed ? 0 : 1);
    expect(notify).toHaveBeenCalledTimes(changed ? 1 : 0);
  });
  // ── ghost-gate cleanup ──

  it('deleting the connection drops its policy', async () => {
    await setMessagePolicy(A, B, 'telegram:dana', now());
    await deleteDestination(A, 'b'); // removes the A→B agent destination
    expect(await getMessagePolicy(A, B)).toBeUndefined();
  });

  it('deleteAllDestinationsTouching drops policies on both sides', async () => {
    await setMessagePolicy(A, B, 'telegram:dana', now());
    await setMessagePolicy(B, A, 'telegram:dana', now());
    await seedA2aHold('forward', { platform_id: B });
    await seedA2aHold('reverse', { sourceAgentGroupId: B, platform_id: A });
    await deleteAllDestinationsTouching(A);
    expect((await getPendingApproval('forward'))?.status).toBe('expired');
    expect((await getPendingApproval('reverse'))?.status).toBe('expired');
    expect(await getMessagePolicy(A, B)).toBeUndefined();
    expect(await getMessagePolicy(B, A)).toBeUndefined();
  });
});
