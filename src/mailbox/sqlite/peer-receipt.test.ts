import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

import type { InboundMessage } from '../types.js';
import { wrapSqliteInbound } from './index.js';
import { ensureSchema, insertMessage, openInboundDb } from './session-db.js';
import { materializeTaskOccurrence } from './tasks.js';

const message: InboundMessage = {
  id: 'first',
  kind: 'chat',
  channelType: 'agent',
  platformId: 'group',
  sourceSessionId: 'session',
  timestamp: '2026-01-01T00:00:00.000Z',
  content: '{"text":"synthetic"}',
  threadId: null,
  recurrence: null,
  processAfter: null,
};
const receipt = { key: 'a'.repeat(64), digest: 'b'.repeat(64) };
const other = { ...receipt, key: 'c'.repeat(64) };
const retry = { ...message, id: 'retry' };
let dir: string;
let file: string;
let db: Database.Database;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-receipt-'));
  file = path.join(dir, 'inbound.db');
  ensureSchema(file, 'inbound');
  db = openInboundDb(file);
});

afterEach(() => {
  if (db.open) db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function rows() {
  return db.prepare('SELECT id, seq FROM messages_in ORDER BY seq').all();
}

function hasTable() {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'peer_delivery_receipts'").get();
}

const EVIDENCE =
  'CREATE TABLE evidence_admission_v1 (seq INTEGER PRIMARY KEY, binding TEXT UNIQUE NOT NULL, occurrence TEXT NOT NULL, revision TEXT, due_ms INTEGER, admitted_ms INTEGER NOT NULL)';
function failEvidence(mode: 'ROLLBACK' | 'ABORT') {
  db.exec(`CREATE TABLE IF NOT EXISTS ${EVIDENCE.slice('CREATE TABLE '.length)}`);
  db.exec('DROP TRIGGER IF EXISTS fail_evidence');
  db.exec(
    `CREATE TRIGGER fail_evidence BEFORE INSERT ON evidence_admission_v1 BEGIN SELECT RAISE(${mode}, 'forced'); END`,
  );
}
const admissions = () => db.prepare('SELECT COUNT(*) FROM evidence_admission_v1').pluck().get() as number;

it('an evidence error that rolls back a whole transaction never orphans a peer receipt', async () => {
  failEvidence('ROLLBACK');
  const inbound = wrapSqliteInbound(db);
  expect(await inbound.insertMessage(message, receipt)).toBe(true);
  expect(db.inTransaction).toBe(false);
  expect(rows()).toEqual([{ id: 'first', seq: 2 }]);
  expect(inbound.getPeerReceipt(receipt.key)).toMatchObject({ messageId: 'first' });
  expect(admissions()).toBe(0);
  expect(await inbound.insertMessage(retry, receipt)).toBe(false);
});

const occurrence = (id: string) => ({
  id,
  seriesId: 'series',
  kind: 'task' as const,
  content: '{}',
  platformId: null,
  channelType: null,
  threadId: null,
  scheduledFor: '2026-01-01T00:00:00.000Z',
});
const tasks = () => db.prepare("SELECT id FROM messages_in WHERE kind = 'task' ORDER BY seq").pluck().all();

it('materializeTaskOccurrence: evidence error keeps the task; whole-transaction rollback is surfaced, never hidden', () => {
  failEvidence('ABORT');
  materializeTaskOccurrence(db, occurrence('t1'));
  expect(tasks()).toEqual(['t1']);
  failEvidence('ROLLBACK');
  expect(() => materializeTaskOccurrence(db, occurrence('t2'))).toThrow(/forced/);
  expect(db.inTransaction).toBe(false);
  expect(tasks()).toEqual(['t1']);
  expect(admissions()).toBe(0);
});

it("inside a caller's transaction no evidence is written and the caller's rollback stays authoritative", () => {
  failEvidence('ROLLBACK');
  db.transaction(() => {
    expect(insertMessage(db, message)).toBe(true);
    materializeTaskOccurrence(db, occurrence('t1'));
  })();
  expect(rows()).toHaveLength(2);
  expect(admissions()).toBe(0);
  db.exec('DROP TRIGGER fail_evidence');
  expect(() =>
    db.transaction(() => {
      insertMessage(db, retry);
      throw new Error('caller abort');
    })(),
  ).toThrow(/caller abort/);
  expect(rows()).toHaveLength(2);
  expect(admissions()).toBe(0);
});

it('peer admission is recorded only after message and receipt commit', async () => {
  const inbound = wrapSqliteInbound(db);
  expect(await inbound.insertMessage(message, receipt)).toBe(true);
  expect(admissions()).toBe(1);
  expect(inbound.getPeerReceipt(receipt.key)).toMatchObject({ messageId: 'first' });
});

it('normal path: statement-level evidence error keeps the message; a whole-transaction rollback is surfaced', async () => {
  const inbound = wrapSqliteInbound(db);
  failEvidence('ABORT');
  expect(await inbound.insertMessage(message)).toBe(true);
  expect(rows()).toEqual([{ id: 'first', seq: 2 }]);
  failEvidence('ROLLBACK');
  await expect(Promise.resolve().then(() => inbound.insertMessage(retry))).rejects.toThrow(/forced/);
  expect(db.inTransaction).toBe(false);
  expect(rows()).toEqual([{ id: 'first', seq: 2 }]);
  expect(admissions()).toBe(0);
  db.exec('DROP TRIGGER fail_evidence');
  expect(await inbound.insertMessage(retry)).toBe(true);
  expect(admissions()).toBe(1);
});

it('persists only emission metadata across reopen and deduplicates independently of retry ids and status', async () => {
  const inbound = wrapSqliteInbound(db);
  expect(await inbound.insertMessage(message, receipt)).toBe(true);
  inbound.markMessagesCompleted([message.id]);
  db.close();
  db = openInboundDb(file);
  const reopened = wrapSqliteInbound(db);
  expect(reopened.getPeerReceipt(receipt.key)).toEqual({
    messageId: 'first',
    digest: receipt.digest,
    sourceSessionId: 'session',
    sourceGroupId: 'group',
  });
  expect(db.prepare('SELECT * FROM peer_delivery_receipts').get()).toEqual({
    receipt_key: receipt.key,
    digest: receipt.digest,
    message_id: 'first',
    source_session_id: 'session',
    source_group_id: 'group',
  });
  expect(await reopened.insertMessage(message, receipt)).toBe(false);
  expect(await reopened.insertMessage(retry, receipt)).toBe(false);
  expect(await reopened.insertMessage(retry, other)).toBe(true);
  expect(rows()).toEqual([
    { id: 'first', seq: 2 },
    { id: 'retry', seq: 4 },
  ]);
});

it('never infers or relabels legacy rows, including when a retry id collides', async () => {
  const inbound = wrapSqliteInbound(db);
  expect(await inbound.insertMessage(message)).toBe(true);
  expect(await inbound.insertMessage(message)).toBe(false);
  expect(inbound.getPeerReceipt(receipt.key)).toBeUndefined();
  await expect(inbound.insertMessage(message, receipt)).rejects.toThrow(/collision/);
  expect(hasTable()).toBe(false);
  expect(await inbound.insertMessage(retry, receipt)).toBe(true);
  await expect(inbound.insertMessage(message, receipt)).rejects.toThrow(/collision/);
  await expect(inbound.insertMessage(retry, other)).rejects.toThrow(/collision/);
  expect(inbound.getPeerReceipt(other.key)).toBeUndefined();
  expect(inbound.getPeerReceipt(receipt.key)?.messageId).toBe('retry');
});

it('rolls back the inbound when recording its receipt fails', async () => {
  const inbound = wrapSqliteInbound(db);
  await inbound.insertMessage(message, receipt);
  db.exec(`CREATE TRIGGER skip_receipt BEFORE INSERT ON peer_delivery_receipts BEGIN SELECT RAISE(IGNORE); END`);
  await expect(inbound.insertMessage(retry, other)).rejects.toThrow(/not recorded/);
  expect(inbound.getPeerReceipt(other.key)).toBeUndefined();
  expect(rows()).toEqual([{ id: 'first', seq: 2 }]);
});

it('rechecks after a competing writer commits the first receipt', async () => {
  const competing = openInboundDb(file);
  try {
    db.exec('BEGIN IMMEDIATE');
    const waiting = wrapSqliteInbound(competing).insertMessage(retry, receipt);
    expect(await wrapSqliteInbound(db).insertMessage(message, receipt)).toBe(true);
    db.exec('COMMIT');
    expect(await waiting).toBe(false);
    expect(rows()).toEqual([{ id: 'first', seq: 2 }]);
  } finally {
    competing.close();
  }
});

it('rejects invalid hashes and non-triggering, non-peer or unidentified messages before creating storage', async () => {
  const inbound = wrapSqliteInbound(db);
  for (const bad of ['A'.repeat(64), 'a'.repeat(63), 'g'.repeat(64), 'a'.repeat(65)]) {
    expect(() => inbound.getPeerReceipt(bad)).toThrow(/Invalid/);
    await expect(inbound.insertMessage(message, { ...receipt, key: bad })).rejects.toThrow(/Invalid/);
    await expect(inbound.insertMessage(message, { ...receipt, digest: bad })).rejects.toThrow(/Invalid/);
  }
  const invalid: Partial<InboundMessage>[] = [
    { kind: 'chat-sdk' },
    { channelType: 'channel' },
    { trigger: false },
    { platformId: null },
    { platformId: ' ' },
    { sourceSessionId: null },
    { sourceSessionId: '' },
    { id: '' },
  ];
  for (const patch of invalid) await expect(inbound.insertMessage({ ...message, ...patch }, receipt)).rejects.toThrow();
  expect(hasTable()).toBe(false);
  expect(rows()).toEqual([]);
});

it('rejects a different digest or either different source identifier', async () => {
  const inbound = wrapSqliteInbound(db);
  await inbound.insertMessage(message, receipt);
  await expect(inbound.insertMessage(retry, { ...receipt, digest: other.key })).rejects.toThrow(/Conflicting/);
  await expect(inbound.insertMessage({ ...retry, sourceSessionId: 'other' }, receipt)).rejects.toThrow(/Conflicting/);
  await expect(inbound.insertMessage({ ...retry, platformId: 'other' }, receipt)).rejects.toThrow(/Conflicting/);
  expect(rows()).toEqual([{ id: 'first', seq: 2 }]);
});

it.each([
  'DELETE FROM messages_in',
  'UPDATE messages_in SET trigger = 0',
  "UPDATE messages_in SET platform_id = 'different'",
  "UPDATE peer_delivery_receipts SET source_session_id = 'different'",
  "UPDATE peer_delivery_receipts SET digest = 'invalid'",
])('fails closed on inconsistent stored evidence: %s', async (sql) => {
  const inbound = wrapSqliteInbound(db);
  await inbound.insertMessage(message, receipt);
  db.exec(sql);
  expect(() => inbound.getPeerReceipt(receipt.key)).toThrow(/Inconsistent/);
  await expect(inbound.insertMessage(retry, receipt)).rejects.toThrow(/Inconsistent/);
  expect(db.prepare('SELECT 1 FROM messages_in WHERE id = ?').get(retry.id)).toBeUndefined();
});
