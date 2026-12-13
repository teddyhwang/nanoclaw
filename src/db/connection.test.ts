import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { setEnginePaths } from '../engine/paths.js';
import { closeDb, initDb } from './connection.js';

const fixture = vi.hoisted(() => ({ root: '' }));
vi.mock('../config.js', () => ({
  get DATA_DIR() {
    return path.join(fixture.root, 'data');
  },
  get CENTRAL_DB_PATH() {
    return path.join(fixture.root, 'data', 'v2.db');
  },
}));
vi.mock('../gateway-providers/index.js', () => ({ resetGatewayProvider: vi.fn() }));
vi.mock('../log.js', () => ({ log: { info: vi.fn() } }));
vi.mock('./migrations/index.js', () => ({ runMigrations: vi.fn() }));

let dir: string;
let db: string;
const mode = (file: string) => fs.statSync(file).mode & 0o7777;

beforeEach(() => {
  fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'central-store-'));
  dir = path.join(fixture.root, 'data');
  db = path.join(dir, 'v2.db');
  setEnginePaths({ dataDir: dir });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await closeDb();
  fs.rmSync(fixture.root, { recursive: true, force: true });
});

it('creates a private store and SQLite creates private WAL files', async () => {
  const driver = await initDb();
  await driver.exec('CREATE TABLE sample (id INTEGER)');
  expect(mode(dir)).toBe(0o700);
  for (const suffix of ['', '-wal', '-shm']) expect(mode(db + suffix)).toBe(0o600);
});

it('tightens existing files before opening an embedded store without chmodding its directory', async () => {
  const dataDir = path.join(fixture.root, 'embedded');
  setEnginePaths({ dataDir });
  fs.mkdirSync(dataDir);
  fs.chmodSync(dataDir, 0o755);
  const target = path.join(dataDir, 'v2.db');
  const files = ['', '-wal', '-shm', '-journal'].map((suffix) => target + suffix);
  for (const file of files) {
    fs.writeFileSync(file, '');
    fs.chmodSync(file, 0o644);
  }
  // SQLite can remove stale sidecars during open. Observe the descriptor changes instead.
  const chmod = vi.spyOn(fs, 'fchmodSync');
  await initDb(target, { role: 'host' });
  expect(chmod.mock.calls.map(([, bits]) => bits)).toEqual(files.map(() => 0o600));
  expect(mode(target)).toBe(0o600);
  expect(mode(dataDir)).toBe(0o755);
  expect(fs.existsSync(dir)).toBe(false);
});

it.each(['', '-wal', '-shm', '-journal'])('rejects symlinks at v2.db%s before changing files', async (suffix) => {
  fs.mkdirSync(dir);
  const other = path.join(fixture.root, 'other');
  fs.writeFileSync(other, '');
  fs.chmodSync(other, 0o644);
  fs.symlinkSync(other, db + suffix);
  await expect(initDb()).rejects.toThrow('Unsafe central SQLite file');
  expect(mode(other)).toBe(0o644);
  if (suffix) expect(fs.existsSync(db)).toBe(false);
});

it('rejects hard links and non-regular files', async () => {
  fs.mkdirSync(dir);
  fs.writeFileSync(db, '');
  fs.linkSync(db, `${db}-wal`);
  await expect(initDb()).rejects.toThrow('Unsafe central SQLite file');
  fs.unlinkSync(`${db}-wal`);
  fs.mkdirSync(`${db}-shm`);
  await expect(initDb()).rejects.toThrow('Unsafe central SQLite file');
});

it('checks descriptor ownership before chmod', async () => {
  fs.mkdirSync(dir);
  fs.writeFileSync(db, '');
  fs.chmodSync(db, 0o644);
  const stat = fs.statSync(db);
  stat.uid += 1;
  vi.spyOn(fs, 'fstatSync').mockReturnValueOnce(stat);
  await expect(initDb()).rejects.toThrow('Unsafe central SQLite file');
  expect(mode(db)).toBe(0o644);
});

it('rejects linked or shared-writable data directories without changing them', async () => {
  fs.symlinkSync(fixture.root, dir);
  await expect(initDb()).rejects.toThrow('Unsafe central SQLite directory');
  fs.unlinkSync(dir);
  fs.mkdirSync(dir);
  fs.chmodSync(dir, 0o777);
  await expect(initDb()).rejects.toThrow('Unsafe central SQLite directory');
  expect(mode(dir)).toBe(0o777);
});

it('does not create or chmod files for read-only tools', async () => {
  const options = { role: 'tool', readonly: true } as const;
  await expect(initDb(db, options)).rejects.toMatchObject({ code: 'SQLITE_CANTOPEN' });
  expect(fs.existsSync(dir)).toBe(false);
  await initDb();
  await closeDb();
  fs.chmodSync(db, 0o644);
  await initDb(db, options);
  expect(mode(db)).toBe(0o644);
});

it('leaves memory and caller-managed test databases alone', async () => {
  await initDb(':memory:', { role: 'test' });
  await closeDb();
  const other = path.join(fixture.root, 'v2.db');
  fs.writeFileSync(other, '');
  fs.chmodSync(other, 0o644);
  await initDb(other, { role: 'test' });
  expect(mode(other)).toBe(0o644);
  expect(fs.existsSync(dir)).toBe(false);
});
