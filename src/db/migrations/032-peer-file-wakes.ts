import type { DbDriver } from '../driver.js';
import type { Migration } from './index.js';

// Older rows retain their ordered edge and rate charge, but the host
// cannot reconstruct whether files accompanied them.
export const migration032: Migration = {
  version: 32,
  name: 'peer-file-wakes',
  async up(db) {
    await db.exec('ALTER TABLE peer_wake_reservations ADD COLUMN has_files INTEGER CHECK (has_files IN (0,1));');
  },
};
export async function rollbackMigration032(db: DbDriver): Promise<void> {
  await db.exec('ALTER TABLE peer_wake_reservations DROP COLUMN has_files;');
  await db.run('DELETE FROM schema_version WHERE name = ?', migration032.name);
}
