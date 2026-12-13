import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

import { SqliteDriver } from '../../db/drivers/sqlite.js';
import { migration030 } from '../../db/migrations/030-peer-wake-reservations.js';
import { migration032 } from '../../db/migrations/032-peer-file-wakes.js';
import { runMigrations } from '../../db/migrations/index.js';
import { reservePeerWake } from './peer-wake-store.js';

it.each(['a', 'b'])('keeps the four file-bearing wake slots for a to %s across writer reopen', async (target) => {
  directory = mkdtempSync(join(tmpdir(), 'peer-wake-'));
  const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
  const first = open();
  await runMigrations(first, [migration030, migration032]);
  expect(await reservePeerWake(first, 'a', target, true)).toBe(true);
  clock.mockReturnValue(1);
  for (let i = 1; i < 4; i++) expect(await reservePeerWake(first, 'a', target, true)).toBe(true);
  await first.close();
  connections.delete(first);
  const reopened = open();
  expect(await reservePeerWake(reopened, 'a', target, true)).toBe(false);
  expect(await reservePeerWake(reopened, 'a', target, false)).toBe(true);
  expect(await reservePeerWake(reopened, 'a', 'other', true)).toBe(true);
  clock.mockReturnValue(60_000);
  expect(await reservePeerWake(reopened, 'a', target, true)).toBe(true);
  expect(await reservePeerWake(reopened, 'a', target, true)).toBe(false);
});

const connections = new Set<SqliteDriver>();
let directory: string;

function open() {
  const db = new SqliteDriver(new Database(join(directory, 'central.db'), { timeout: 0 }));
  connections.add(db);
  return db;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const db of connections) await db.close();
  connections.clear();
  rmSync(directory, { recursive: true, force: true });
});

it('retains tied reservations across reopen and expires only the oldest at exactly 60 seconds', async () => {
  directory = mkdtempSync(join(tmpdir(), 'peer-wake-'));
  const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
  const first = open();
  await runMigrations(first, [migration030, migration032]);
  expect(await reservePeerWake(first, 'a', 'b')).toBe(true);
  clock.mockReturnValue(1);
  for (const [from, to] of ['ba', 'ab', 'ba']) expect(await reservePeerWake(first, from, to)).toBe(true);
  await first.close();
  connections.delete(first);

  const reopened = open();
  await runMigrations(reopened, [migration030, migration032]);
  clock.mockReturnValue(59_999);
  expect(await reservePeerWake(reopened, 'a', 'b')).toBe(false);
  expect(await reservePeerWake(reopened, 'a', 'a')).toBe(true);
  clock.mockReturnValue(60_000);
  expect(await reservePeerWake(reopened, 'a', 'b')).toBe(true);
  expect(await reservePeerWake(reopened, 'b', 'a')).toBe(false);
  expect(await reopened.all('SELECT seq FROM peer_wake_reservations ORDER BY seq')).toEqual([
    { seq: 2 },
    { seq: 3 },
    { seq: 4 },
    { seq: 5 },
    { seq: 6 },
  ]);
});

it.each(['a', 'b'])('persists eight a → %s reservations and releases only expired slots', async (target) => {
  directory = mkdtempSync(join(tmpdir(), 'peer-wake-'));
  const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
  const first = open();
  await runMigrations(first, [migration030, migration032]);
  expect(await reservePeerWake(first, 'a', target)).toBe(true);
  clock.mockReturnValue(1);
  for (let i = 1; i < 8; i++) expect(await reservePeerWake(first, 'a', target)).toBe(true);
  await first.close();
  connections.delete(first);

  const reopened = open();
  clock.mockReturnValue(59_999);
  expect(await reservePeerWake(reopened, 'a', target)).toBe(false);
  expect(await reservePeerWake(reopened, 'a', 'other')).toBe(true);
  expect(await reservePeerWake(reopened, 'other-source', target)).toBe(true);
  clock.mockReturnValue(60_000);
  expect(await reservePeerWake(reopened, 'a', target)).toBe(true);
  expect(await reservePeerWake(reopened, 'a', target)).toBe(false);
});

it('ignores self reminders when counting returns on ordered peer walks', async () => {
  directory = mkdtempSync(join(tmpdir(), 'peer-wake-'));
  const db = open();
  await runMigrations(db, [migration030, migration032]);
  for (const [from, to] of ['ab', 'bb', 'bb', 'ba', 'aa', 'ab', 'ba']) {
    expect(await reservePeerWake(db, from, to)).toBe(true);
  }
  expect(await reservePeerWake(db, 'a', 'b')).toBe(false);
});

it('counts self wakes in both directional limits across restart', async () => {
  directory = mkdtempSync(join(tmpdir(), 'peer-wake-'));
  vi.spyOn(Date, 'now').mockReturnValue(0);
  const first = open();
  await runMigrations(first, [migration030, migration032]);
  for (let i = 0; i < 8; i++) expect(await reservePeerWake(first, 'a', 'a')).toBe(true);
  for (let i = 0; i < 16; i++) {
    expect(await reservePeerWake(first, 'a', 'dest-' + i)).toBe(true);
    expect(await reservePeerWake(first, 'src-' + i, 'a')).toBe(true);
  }
  await first.close();
  connections.delete(first);

  const reopened = open();
  expect(await reservePeerWake(reopened, 'a', 'new')).toBe(false);
  expect(await reservePeerWake(reopened, 'new', 'a')).toBe(false);
  expect(await reservePeerWake(reopened, 'new', 'other')).toBe(true);
});

it('serializes the last self slot across writers', async () => {
  directory = mkdtempSync(join(tmpdir(), 'peer-wake-'));
  const left = open();
  await runMigrations(left, [migration030, migration032]);
  const right = open();
  for (let i = 0; i < 7; i++) expect(await reservePeerWake(left, 'a', 'a')).toBe(true);
  await right.transaction(async () => {
    expect(await reservePeerWake(right, 'a', 'a')).toBe(true);
    await expect(reservePeerWake(left, 'a', 'a')).rejects.toMatchObject({ code: 'SQLITE_BUSY' });
  });
  expect(await reservePeerWake(left, 'a', 'a')).toBe(false);
});

it('serializes writers across connections and never admits on lock failure', async () => {
  directory = mkdtempSync(join(tmpdir(), 'peer-wake-'));
  const left = open();
  await runMigrations(left, [migration030, migration032]);
  const right = open();
  expect(await reservePeerWake(left, 'a', 'b')).toBe(true);
  expect(await reservePeerWake(right, 'b', 'a')).toBe(true);
  expect(await reservePeerWake(left, 'a', 'b')).toBe(true);
  await right.transaction(async () => {
    expect(await reservePeerWake(right, 'b', 'a')).toBe(true);
    await expect(reservePeerWake(left, 'a', 'b')).rejects.toMatchObject({ code: 'SQLITE_BUSY' });
  });
  expect(await reservePeerWake(left, 'a', 'b')).toBe(false);
  expect(await reservePeerWake(right, 'a', 'b')).toBe(false);
});
