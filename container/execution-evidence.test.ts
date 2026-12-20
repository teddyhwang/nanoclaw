import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { it, expect } from 'vitest';
import { ExecutionEvidence } from './agent-runner/src/execution-evidence.js';
import { INBOUND_SCHEMA } from '../src/mailbox/sqlite/schema.js';
import { materializeTaskOccurrence } from '../src/mailbox/sqlite/tasks.js';
import { insertMessage } from '../src/mailbox/sqlite/session-db.js';
function fixture() {
  const db = new Database(':memory:');
  db.exec(INBOUND_SCHEMA);
  const out = new Database(':memory:');
  const runner = new ExecutionEvidence();
  const task = (i: number, revision?: string) =>
    materializeTaskOccurrence(db, {
      id: 'fixture-' + i,
      seriesId: 'fixture-secret-series',
      content: 'private-value',
      kind: 'task',
      channelType: null,
      platformId: null,
      threadId: null,
      scheduleRevision: revision,
    });
  const observe = () => {
    runner.bind(out as never);
    runner.observe(
      db as never,
      db.prepare('select id,kind,timestamp,seq,[trigger] from messages_in order by seq desc limit 2').all() as never,
    );
  };
  const receipts = () => out.prepare('select * from evidence_execution_v1 order by seq').all();
  return { db, out, runner, task, observe, receipts };
}
it('binds the admission revision once, not a later series edit or replay; separate concurrent attempts and interruption', () => {
  const { db, runner, task, observe, receipts } = fixture();
  const first = randomUUID(),
    later = randomUUID();
  task(1, first);
  task(1, later);
  task(2, later);
  observe();
  const a = {},
    b = {};
  runner.enter(a, ['fixture-1', 'fixture-1'], 'provider');
  runner.enter(b, ['fixture-1', 'fixture-2'], 'provider');
  runner.finish(b, ['fixture-1'], false);
  runner.finish(b, ['fixture-1'], true);
  runner.finish(b, ['fixture-2'], true);
  const rows = receipts();
  expect(rows).toMatchObject([
    { revision: first, completed_ms: null, outcome: null },
    { revision: first, outcome: 'returned' },
    { revision: later, outcome: 'error' },
  ]);
  const [x, y, z] = rows as { attempt: string; occurrence: string }[];
  expect(x.attempt).not.toBe(y.attempt);
  expect(x.occurrence).toBe(y.occurrence);
  expect(x.occurrence).not.toBe(z.occurrence);
  expect(JSON.stringify([rows, db.prepare('select * from evidence_admission_v1').all()])).not.toMatch(
    /private-value|fixture-/,
  );
});
it('no legacy backfill, no failed-open evidence and no completion after reset', () => {
  const { db, out, runner, observe, task, receipts } = fixture();
  task(1);
  db.exec('drop table evidence_admission_v1');
  task(1);
  observe();
  runner.enter({}, ['fixture-1'], 'provider');
  expect(out.prepare('select count(*) from sqlite_master').pluck().get()).toBe(0);
  task(2);
  observe();
  const owner = {};
  runner.enter(owner, ['fixture-2'], 'script');
  runner.reset();
  runner.finish(owner, ['fixture-2'], false);
  expect(receipts()).toMatchObject([{ stage: 'script', revision: null, outcome: null }]);
});
it('bounds both rings and fails open for workflow on storage errors', () => {
  const { db, out, runner, task, observe, receipts } = fixture();
  for (let i = 0; i < 518; i++) task(i);
  expect(db.prepare('select count(*) from evidence_admission_v1').pluck().get()).toBe(512);
  observe();
  for (let i = 0; i < 520; i++) runner.enter({}, ['fixture-517'], 'provider');
  expect(receipts()).toHaveLength(512);
  out.pragma('query_only=ON');
  expect(() => runner.enter({}, ['fixture-517'], 'script')).not.toThrow();
  expect(receipts()).toHaveLength(512);
});
it('repeated materialization keeps one logical tick across bindings; revision and due changes split it', () => {
  const { db } = fixture();
  const revision = randomUUID();
  for (const [i, ms, rev] of [
    [0, 0, revision],
    [1, 0, revision],
    [2, 1, revision],
    [3, 0, randomUUID()],
  ] as const)
    materializeTaskOccurrence(db, {
      id: 'generated-' + i,
      seriesId: 'series',
      scheduledFor: new Date(ms).toISOString(),
      scheduleRevision: rev,
      content: 'x',
      kind: 'task',
      platformId: null,
      threadId: null,
      channelType: null,
    });
  expect(db.prepare('select count(distinct occurrence) from evidence_admission_v1').pluck().get()).toBe(3);
});
it('contended writer cannot stall Stop, claim completion or change normal busy policy', () => {
  const { runner, task, observe } = fixture();
  task(1);
  observe();
  const folder = mkdtempSync(join(tmpdir(), 'runner-lock-'));
  const file = join(folder, 'out.db');
  const writer = new Database(file, { timeout: 3000 });
  const blocker = new Database(file);
  try {
    runner.bind(writer as never);
    const owner = {};
    runner.enter(owner, ['fixture-1'], 'provider');
    blocker.exec('BEGIN IMMEDIATE');
    const start = performance.now();
    runner.enter({}, ['fixture-1'], 'provider');
    runner.finish(owner, ['fixture-1'], false);
    expect(performance.now() - start).toBeLessThan(1500);
    blocker.exec('ROLLBACK');
    expect(writer.pragma('busy_timeout', { simple: true })).toBe(3000);
    expect(writer.prepare('select completed_ms from evidence_execution_v1').all()).toEqual([{ completed_ms: null }]);
  } finally {
    blocker.close();
    writer.close();
    rmSync(folder, { recursive: true });
  }
});
it('ordinary channel wake gets one admission and no contextual trigger', () => {
  const { db } = fixture();
  const msg = {
    id: 'test-id',
    timestamp: '2026-02-01T00:00:00.000Z',
    kind: 'chat',
    channelType: null,
    platformId: null,
    threadId: null,
    processAfter: null,
    recurrence: null,
    content: 'private',
    trigger: true,
  } as const;
  expect(insertMessage(db, msg)).toBe(true);
  expect(insertMessage(db, msg)).toBe(false);
  insertMessage(db, { ...msg, id: 'context', trigger: false });
  expect(db.prepare('select count(*) from evidence_admission_v1').pluck().get()).toBe(1);
});
