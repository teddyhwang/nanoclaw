import type { DbDriver } from '../driver.js';
import type { Migration } from './index.js';

// Wiring can change. Only the creator knows the session's scope; historical
// rows stay NULL and do not participate in any conversation uniqueness key.
export const migration029: Migration = {
  version: 29,
  name: 'session-scope',
  async up(db) {
    await db.exec(`
      ALTER TABLE sessions ADD COLUMN session_mode TEXT
        CHECK (session_mode IN ('shared', 'per-thread', 'agent-shared'));
      CREATE UNIQUE INDEX sessions_active_agent_shared ON sessions(agent_group_id)
        WHERE status = 'active' AND session_mode = 'agent-shared';
      CREATE UNIQUE INDEX sessions_active_top_level ON sessions(agent_group_id, messaging_group_id, session_mode)
        WHERE status = 'active' AND thread_id IS NULL AND session_mode IN ('shared', 'per-thread');
      CREATE UNIQUE INDEX sessions_active_thread ON sessions(agent_group_id, messaging_group_id, thread_id)
        WHERE status = 'active' AND session_mode = 'per-thread' AND thread_id IS NOT NULL;
    `);
  },
};

/** Manual rollback loses mode provenance, not sessions or mailbox history. */
export async function rollbackMigration029(db: DbDriver): Promise<void> {
  await db.exec(`
    DROP INDEX IF EXISTS sessions_active_thread;
    DROP INDEX IF EXISTS sessions_active_top_level;
    DROP INDEX IF EXISTS sessions_active_agent_shared;
    ALTER TABLE sessions DROP COLUMN session_mode;
  `);
  await db.run('DELETE FROM schema_version WHERE name = ?', migration029.name);
}
