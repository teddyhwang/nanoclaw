import type { DbDriver } from '../driver.js';
import type { Migration } from './index.js';

// Initial discovery only. Existing groups have no inferable receiver history.
export const migration031: Migration = {
  version: 31,
  name: 'messaging-group-origins',
  async up(db) {
    await db.exec(`
      CREATE TABLE IF NOT EXISTS messaging_group_origins (
        messaging_group_id TEXT NOT NULL PRIMARY KEY REFERENCES messaging_groups(id) ON DELETE CASCADE,
        channel_type TEXT NOT NULL,
        instance TEXT NOT NULL,
        platform_id TEXT NOT NULL,
        receiving_bot_user_id TEXT NOT NULL
      );
    `);
  },
};

export async function rollbackMigration031(db: DbDriver): Promise<void> {
  await db.exec('DROP TABLE IF EXISTS messaging_group_origins;');
  await db.run('DELETE FROM schema_version WHERE name = ?', migration031.name);
}
