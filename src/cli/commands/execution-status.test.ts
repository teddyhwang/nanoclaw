import { it, expect, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { recovery, snapshot } from './execution-status.js';
import { dispatch } from '../dispatch.js';
vi.mock('../../db/container-configs.js', () => ({ getContainerConfig: async () => ({ cli_scope: 'global' }) }));
const row = {
  id: 'synthetic-private-id',
  agent_group_id: 'private-group',
  status: 'closed',
  container_status: 'stopped',
  claimed: 1,
  approval: 1,
  grant_ref: 0,
  question: 0,
  completion: 1,
  delivery: 1,
  wake: 0,
  latest: 1,
};
const read = async () => ({ host: [{ ...row }], journal: { rows: [row.id], original: [1n] } });
const make = () => ({
  observed_from: new Date().toISOString(),
  observed_to: new Date().toISOString(),
  complete: true,
  instance_id: 'private-instance',
  sessions: [
    {
      session_id: row.id,
      persisted: row,
      classification: 'starting',
      host: { active: null, waking: true, adopting: true },
      runtimes: [{}],
    },
  ],
});
it('returns only protected metadata and reports unknown recovery, never contents', async () => {
  const runtime = vi.fn().mockImplementation(make);
  const a = await snapshot(read, runtime);
  expect(a).toMatchObject({
    state: 'sampled',
    sessions: [
      {
        occupied: true,
        adopting: true,
        waking: true,
        journal: true,
        holds: ['claimed', 'approval', 'completion', 'delivery', 'latest'],
      },
    ],
  });
  expect(JSON.stringify(a)).not.toContain('private');
  expect(await snapshot(async () => ({ host: [row], journal: null }), runtime)).toMatchObject({
    state: 'partial',
    sessions: [{ journal: null }],
  });
});
it('rejects stale, incomplete, identity disagreement, changing protections or adoption', async () => {
  const rt = vi.fn().mockImplementation(make);
  let clock = 0;
  expect((await snapshot(read, rt, () => (clock += 6000))).state).toBe('unknown');
  for (const value of [
    { ...make(), complete: false },
    { ...make(), instance_id: 'changed' },
    { ...make(), sessions: [] },
  ]) {
    rt.mockResolvedValueOnce(value);
    expect((await snapshot(read, rt)).sessions).toBeNull();
  }
  const changed = make();
  changed.sessions[0].host.adopting = false;
  rt.mockResolvedValueOnce(changed);
  expect((await snapshot(read, rt)).sessions).toBeNull();
  const r = vi
    .fn()
    .mockImplementation(read)
    .mockResolvedValueOnce({ host: [{ ...row, approval: 0 }], journal: null });
  expect((await snapshot(r, rt)).sessions).toBeNull();
  const stale = { ...make(), observed_from: new Date(0).toISOString() };
  expect((await snapshot(read, vi.fn().mockResolvedValue(stale))).sessions).toBeNull();
});
it('refuses container callers before any projection', async () => {
  expect(
    await dispatch(
      { id: 'fixture', command: 'execution-status', args: {} },
      { caller: 'agent', sessionId: 's', agentGroupId: 'g', messagingGroupId: 'm' },
    ),
  ).toMatchObject({ ok: false, error: { code: 'forbidden' } });
});
it('reads only recovery session references; unavailable and WAL remain unknown', () => {
  const dir = mkdtempSync(join(tmpdir(), 'journal-fixture-'));
  const p = join(dir, 'requester-provenance');
  mkdirSync(p);
  try {
    expect(recovery(dir)).toBeNull();
    expect(readdirSync(p)).toEqual([]);
    const db = new Database(join(p, 'continuations.sqlite'));
    try {
      for (const table of ['intents', 'handoff', 'host_retry_lease', 'retry_publication'])
        db.exec('create table ' + table + '(session text, secret text)');
      db.exec("insert into handoff values('fixture','private')");
      expect(recovery(dir)?.rows).toEqual(['fixture']);
      db.pragma('journal_mode=WAL');
      expect(recovery(dir)).toBeNull();
    } finally {
      db.close();
    }
    expect(recovery(dir)).toBeNull();
    expect(readdirSync(p)).toEqual(['continuations.sqlite']);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
