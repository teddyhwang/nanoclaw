import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';

import { CENTRAL_DB_PATH } from '../config.js';
import { getEnginePaths } from '../engine/paths.js';
import { log } from '../log.js';
import type { DbConfig, DbDriver, DbInitOptions } from './driver.js';
import { createDbDriver } from './driver-registry.js';
import { SqliteDriver } from './drivers/sqlite.js';
import { runMigrations } from './migrations/index.js';

import './compose.js';

let _db: DbDriver | null = null;

export function getDb(): DbDriver {
  if (!_db) throw new Error('Database not initialized. Call initDb() first.');
  return _db;
}

function defaultConfig(): DbConfig {
  return { path: CENTRAL_DB_PATH };
}

function checkPrivateFile(file: string, stat: fs.Stats, uid: number): void {
  if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1) {
    throw new Error(`Unsafe central SQLite file: ${file}`);
  }
}

function preparePrivateStore(config: DbConfig, readonly: boolean): void {
  if (config.url || config.path === ':memory:') return;
  // Embedded hosts can set their data root after config was imported. Other
  // database paths belong to the caller, not to this application's store.
  const db = path.resolve(config.path);
  if (db !== CENTRAL_DB_PATH && db !== path.resolve(getEnginePaths().dataDir, 'v2.db')) return;
  if (config.path.split(path.sep).includes('..')) throw new Error('Unsafe central SQLite path');

  const uid = process.geteuid?.();
  if (uid === undefined) throw new Error('Cannot verify central SQLite ownership');
  const dir = path.dirname(db);
  if (!readonly) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const parent = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!parent && readonly) return; // Preserve the driver's missing-database error.
  if (!parent?.isDirectory() || parent.uid !== uid || (parent.mode & 0o022) !== 0) {
    throw new Error(`Unsafe central SQLite directory: ${dir}`);
  }

  // Validate the whole set before modifying anything. SQLite derives new
  // journal, WAL and SHM permissions from the main database on Unix.
  const files = ['', '-wal', '-shm', '-journal'].map((suffix) => {
    const file = db + suffix;
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat) checkPrivateFile(file, stat, uid);
    return { file, stat };
  });
  if (readonly) return;
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK, O_CREAT, O_EXCL } = fs.constants;
  for (const { file, stat } of files) {
    if (!stat && file !== db) continue;
    if (stat && (stat.mode & 0o7777) === 0o600) continue;
    const flags = O_RDONLY | O_NOFOLLOW | O_NONBLOCK | (stat ? 0 : O_CREAT | O_EXCL);
    const fd = fs.openSync(file, flags, 0o600);
    try {
      const opened = fs.fstatSync(fd);
      checkPrivateFile(file, opened, uid);
      if (stat && (stat.dev !== opened.dev || stat.ino !== opened.ino)) {
        throw new Error(`Central SQLite file changed: ${file}`);
      }
      fs.fchmodSync(fd, 0o600);
    } finally {
      fs.closeSync(fd);
    }
  }
}

export async function initDb(
  target: string | Partial<DbConfig> = CENTRAL_DB_PATH,
  options: DbInitOptions = { role: 'runtime' },
): Promise<DbDriver> {
  if (_db) throw new Error('Central DB is already initialized');
  const config = { ...defaultConfig(), ...(typeof target === 'string' ? { path: target } : target) };
  preparePrivateStore(config, !!options.readonly);
  _db = await createDbDriver(config, options);
  if (options.role !== 'tool') {
    log.info('Central DB initialized', {
      dialect: _db.dialect,
      target: config.url ? 'configured remote target' : config.path,
      role: options.role,
    });
  }
  return _db;
}

export interface InitTestDbOptions {
  fresh?: boolean;
}

/** For tests only — the installed composition owns backend selection/reset. */
export async function initTestDb(options: InitTestDbOptions = {}): Promise<DbDriver> {
  await closeDb();
  const db = await initDb(':memory:', { role: 'test' });
  if (db.prepareTestSchema) {
    await db.prepareTestSchema(options);
    await runMigrations(db, undefined, { mode: 'migrate' });
  }
  return db;
}

/** For tests that intentionally exercise SQLite-specific migrations or pragmas. */
export async function initSqliteTestDb(): Promise<DbDriver> {
  await closeDb();
  const raw = new Database(':memory:');
  raw.pragma('foreign_keys = ON');
  _db = new SqliteDriver(raw);
  return _db;
}

export async function closeDb(): Promise<void> {
  const current = _db;
  _db = null;
  await current?.close();
}

/**
 * Check whether a table exists. Used by core code that touches
 * module-owned tables so that an uninstalled module degrades silently.
 * Each driver owns the dialect-specific lookup and a positive-only cache;
 * creating a fresh test driver or closing the current driver resets it.
 */
export async function hasTable(db: DbDriver, name: string): Promise<boolean> {
  return db.hasTable(name);
}
