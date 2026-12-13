import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { SCHEDULE_SCHEMA, upsertSeries, claimDueOccurrence, getDueSeries, updateSeries } from './schedule-store.js';
import { assertTaskDefinition, sealTaskDefinition } from './definition-revision.js';

let db: Database.Database;
const due = '2026-12-13T12:00:00.000Z';
const sample = {
  seriesId: 'series',
  agentGroupId: 'group',
  processAfter: due,
  recurrence: null,
  content: '{"prompt":"fixture"}',
  channelType: null,
  platformId: null,
  threadId: null,
};
const pending = () => getDueSeries(db, due)[0];
const seal = () => db.transaction(() => sealTaskDefinition(db, 'group', 'series', 'account:fixture')).immediate();

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(SCHEDULE_SCHEMA);
  upsertSeries(db, sample);
});
afterEach(() => db.close());
it('never infers historical approval or seals without the writer transaction', () => {
  expect(pending().scheduleRevision).toBeNull();
  expect(() => sealTaskDefinition(db, 'group', 'series', 'operator')).toThrow(/transaction/);
  expect(() => db.transaction(() => sealTaskDefinition(db, 'other', 'series', 'operator')).immediate()).toThrow();
  expect(claimDueOccurrence(db, pending(), null, due)).toBe(due);
});
it('preserves immutable evidence and invalidates a stale selection even if an edit restores identical bytes', () => {
  const first = seal();
  const old = pending();
  expect(old.scheduleRevision).toBe(first);
  const next = seal();
  expect(next).not.toBe(first);
  expect(claimDueOccurrence(db, old, null, due)).toBeNull();
  expect(db.prepare('SELECT count(*) FROM task_definition_revisions').pluck().get()).toBe(2);
  expect(claimDueOccurrence(db, pending(), null, due)).toBe(due);
});
it('defers an authorized edit made during selection without reporting it as corruption', () => {
  seal();
  const old = pending();
  db.transaction(() => {
    assertTaskDefinition(db, 'group', 'series');
    updateSeries(db, 'series', { prompt: 'edited' });
    sealTaskDefinition(db, 'group', 'series', 'operator');
  }).immediate();
  expect(claimDueOccurrence(db, old, null, due)).toBeNull();
  expect(claimDueOccurrence(db, pending(), null, due)).toBe(due);
});

it('rejects a generic replacement, and refuses unsealed content at claim and before another merge', () => {
  seal();
  expect(() => upsertSeries(db, { ...sample, content: 'other' })).toThrow(/protected/);
  expect(pending().content).toBe(sample.content);
  updateSeries(db, 'series', { prompt: 'not sealed' });
  expect(() => claimDueOccurrence(db, pending(), null, due)).toThrow(/Unverified/);
  expect(() => db.transaction(() => assertTaskDefinition(db, 'group', 'series')).immediate()).toThrow(/Unverified/);
});
it('never falls back to legacy when the head disappears', () => {
  seal();
  db.exec('DELETE FROM task_definition_heads');
  expect(() => claimDueOccurrence(db, pending(), null, due)).toThrow(/Unverified/);
});
it('rolls back authorized content and revision together', () => {
  const first = seal();
  expect(() =>
    db
      .transaction(() => {
        assertTaskDefinition(db, 'group', 'series');
        updateSeries(db, 'series', { prompt: 'new' });
        sealTaskDefinition(db, 'group', 'series', 'operator');
        throw new Error('fixture');
      })
      .immediate(),
  ).toThrow('fixture');
  expect(pending()).toMatchObject({ content: sample.content, scheduleRevision: first });
  expect(db.prepare('SELECT count(*) FROM task_definition_revisions').pluck().get()).toBe(1);
});
