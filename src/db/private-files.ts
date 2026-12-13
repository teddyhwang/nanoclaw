import fs from 'fs';
import path from 'path';

import { prepareDatabaseDirectory } from './database-directory.js';

function checkPrivateFile(file: string, stat: fs.Stats, uid: number): void {
  if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1) {
    throw new Error(`Unsafe central SQLite file: ${file}`);
  }
}

export function preparePrivateFiles(filename: string, readonly: boolean): string {
  if (
    !filename ||
    filename.trim() !== filename ||
    filename.includes('\0') ||
    filename.endsWith(path.sep) ||
    path.basename(filename) === '.' ||
    filename.split(path.sep).includes('..')
  ) {
    throw new Error('Unsafe central SQLite path');
  }
  const uid = process.geteuid?.();
  if (uid === undefined || !Number.isSafeInteger(uid) || uid < 0 || uid >= 0xffffffff) {
    throw new Error('Cannot verify central SQLite ownership');
  }
  const db = path.resolve(filename);
  if (!prepareDatabaseDirectory(path.dirname(db), uid, readonly)) return db;

  // Validate the whole set before modifying anything. SQLite derives new
  // journal, WAL and SHM permissions from the main database on Unix.
  const files = ['', '-wal', '-shm', '-journal'].map((suffix) => {
    const file = db + suffix;
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat) {
      checkPrivateFile(file, stat, uid);
      if (readonly && (stat.mode & 0o077) !== 0) throw new Error(`Unsafe central SQLite file: ${file}`);
    }
    return { file, stat };
  });
  if (readonly) return db;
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
  return db;
}
