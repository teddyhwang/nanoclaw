import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

import { SqliteDriver } from '../../db/drivers/sqlite.js';
import { migration030 } from '../../db/migrations/030-peer-wake-reservations.js';
import { runMigrations } from '../../db/migrations/index.js';
import { reservePeerWake } from './peer-wake-store.js';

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
  await runMigrations(first, [migration030]);
  expect(await reservePeerWake(first, 'a', 'b')).toBe(true);
  clock.mockReturnValue(1);
  for (const [from, to] of ['ba', 'ab', 'ba']) expect(await reservePeerWake(first, from, to)).toBe(true);
  await first.close();
  connections.delete(first);

  const reopened = open();
  await runMigrations(reopened, [migration030]);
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
  ]);
});

it('serializes writers across connections and never admits on lock failure', async () => {
  directory = mkdtempSync(join(tmpdir(), 'peer-wake-'));
  const left = open();
  await runMigrations(left, [migration030]);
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
