import type { DbDriver } from '../driver.js';
import type { Migration } from './index.js';

// Host-only burst history. Sequence, not wall time, orders concurrent reservations.
export const migration030: Migration = {
  version: 30,
  name: 'peer-wake-reservations',
  async up(db) {
    await db.exec(`
      CREATE TABLE IF NOT EXISTS peer_wake_reservations (
        seq INTEGER PRIMARY KEY,
        source_group TEXT NOT NULL,
        target_group TEXT NOT NULL,
        reserved_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_peer_wake_reserved_at ON peer_wake_reservations(reserved_at);
    `);
  },
};

/** Manual rollback discards the current peer wake window. */
export async function rollbackMigration030(db: DbDriver): Promise<void> {
  await db.exec('DROP TABLE IF EXISTS peer_wake_reservations;');
  await db.run('DELETE FROM schema_version WHERE name = ?', migration030.name);
}
