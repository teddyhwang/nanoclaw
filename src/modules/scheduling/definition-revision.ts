import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';

// Host-only schedule.db. Install forward without reinterpreting the provenance
// of existing series. No prompts or credentials are copied into the ledger.
export const REVISION_SCHEMA = `
CREATE TABLE IF NOT EXISTS task_definition_revisions (
  revision TEXT PRIMARY KEY,
  series_id TEXT NOT NULL,
  agent_group_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  issuer TEXT NOT NULL,
  recorded_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_definition_revisions_series ON task_definition_revisions(series_id);
CREATE TABLE IF NOT EXISTS task_definition_heads (
  series_id TEXT PRIMARY KEY,
  revision TEXT NOT NULL REFERENCES task_definition_revisions(revision)
);
`;

type Definition = {
  series_id: string;
  agent_group_id: string;
  kind: string;
  content: string;
  recurrence: string | null;
  channel_type: string | null;
  platform_id: string | null;
  thread_id: string | null;
};

// The fire cursor, Stop/pause and assignment are separate live authorities.
// Do not sign a mutable cursor as part of the standing executable definition.
function digest(row: Definition) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'schedule-content-v1',
        row.agent_group_id,
        row.series_id,
        row.kind,
        row.content,
        row.channel_type,
        row.platform_id,
        row.thread_id,
        row.recurrence,
      ]),
    )
    .digest('hex');
}

function current(db: Database.Database, group: string, id: string) {
  if (!db.inTransaction) throw new Error('Schedule writer transaction required');
  const row = db
    .prepare<[string, string], Definition>(
      "SELECT * FROM task_series WHERE agent_group_id=? AND series_id=? AND status IN ('pending','paused')",
    )
    .get(group, id);
  if (!row || row.kind !== 'task') throw new Error('No matching active task definition');
  return row;
}

/** A missing half of a ledger is never a legacy series. */
export function checkedRevision(db: Database.Database, row: Definition): string | null {
  const head = db
    .prepare<
      [string],
      { revision: string; digest: string | null; agent_group_id: string | null; series_id: string | null }
    >(
      `
    SELECT h.revision,r.digest,r.agent_group_id,r.series_id FROM task_definition_heads h
    LEFT JOIN task_definition_revisions r ON r.revision=h.revision
    WHERE h.series_id=?
  `,
    )
    .get(row.series_id);
  if (!head) {
    if (!db.prepare('SELECT 1 FROM task_definition_revisions WHERE series_id=? LIMIT 1').get(row.series_id))
      return null;
  } else if (
    head.series_id === row.series_id &&
    head.agent_group_id === row.agent_group_id &&
    head.digest === digest(row) &&
    head.revision
  ) {
    return head.revision;
  }
  throw new Error('Unverified task definition revision');
}

/** Call before merging an authorized edit, never after a failed read. */
export function assertTaskDefinition(db: Database.Database, group: string, id: string): void {
  const row = current(db, group, id);
  db.exec(REVISION_SCHEMA);
  checkedRevision(db, row);
}

/** The host has already checked the editor. Record the actual committed
 * bytes in the same transaction, not a caller's description of the edit. */
export function sealTaskDefinition(db: Database.Database, group: string, id: string, issuer: string): string {
  if (issuer !== 'operator' && !/^account:[^\s\p{Cc}]{1,256}$/u.test(issuer)) throw new Error('Invalid task issuer');
  const row = current(db, group, id);
  db.exec(REVISION_SCHEMA);
  const revision = randomUUID();
  db.prepare(
    `INSERT INTO task_definition_revisions
    (revision,series_id,agent_group_id,digest,issuer,recorded_at) VALUES (?,?,?,?,?,?)`,
  ).run(revision, id, group, digest(row), issuer, new Date().toISOString());
  db.prepare(
    `INSERT INTO task_definition_heads (series_id,revision) VALUES (?,?)
    ON CONFLICT(series_id) DO UPDATE SET revision=excluded.revision`,
  ).run(id, revision);
  return revision;
}
