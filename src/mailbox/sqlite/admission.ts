import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { InboundRecord } from '../model.js';

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const TABLE =
  'CREATE TABLE IF NOT EXISTS evidence_admission_v1 (seq INTEGER PRIMARY KEY, binding TEXT UNIQUE NOT NULL, occurrence TEXT NOT NULL, revision TEXT, due_ms INTEGER, admitted_ms INTEGER NOT NULL)';

export type Admission = { binding: string; occurrence: string; revision: string | null; due: number | null };

// Pure: computes the evidence for a wake row; writes nothing.
export function admission(row: InboundRecord, revision?: string, scheduledFor?: string): Admission | null {
  if (!row.trigger || row.kind === 'system') return null;
  // Only a validated UUID revision is meaningful. Anything else is treated as
  // absent in both the hash and the stored column.
  const rev = revision && UUID.test(revision) ? revision : null;
  const due = scheduledFor && Number.isFinite(Date.parse(scheduledFor)) ? Date.parse(scheduledFor) : null;
  // Binding: this physical mailbox row (id, kind, timestamp and mailbox
  // sequence). The runner recomputes it to join its attempts to admission.
  const binding = createHash('sha256')
    .update(JSON.stringify([row.id, row.kind, row.timestamp, row.sequence]))
    .digest('hex');
  // Occurrence: the logical wake. It excludes session and mailbox sequence, so
  // duplicate materializations of one scheduled tick share it; a scheduled
  // instant replaces the row id/timestamp. A different route or revision
  // splits it rather than silently merging.
  const occurrence = createHash('sha256')
    .update(
      JSON.stringify([
        'occurrence-v1',
        due === null ? row.id : null,
        row.kind,
        due === null ? row.timestamp : due,
        row.seriesId,
        row.channelType,
        row.platformId,
        row.threadId,
        rev,
      ]),
    )
    .digest('hex');
  return { binding, occurrence, revision: rev, due };
}

function write(db: Database.Database, a: Admission) {
  db.exec(TABLE);
  db.prepare(
    'INSERT INTO evidence_admission_v1(binding,occurrence,revision,due_ms,admitted_ms) VALUES(?,?,?,?,?) ON CONFLICT(binding) DO NOTHING',
  ).run(a.binding, a.occurrence, a.revision, a.due, Date.now());
  db.prepare(
    'DELETE FROM evidence_admission_v1 WHERE seq <= (SELECT seq FROM evidence_admission_v1 ORDER BY seq DESC LIMIT 1 OFFSET 512)',
  ).run();
}

/**
 * Run a wake insert and, when it inserted, its admission in ONE transaction.
 * Never records inside a caller's transaction: a swallowed evidence error there
 * could hide a rollback of the caller's own writes. Such callers get no
 * admission here (unknown) and may call admitCommitted() after their commit.
 * Admission runs in a savepoint: an ordinary evidence error only drops the
 * evidence; if SQLite rolled back the whole transaction, the error is rethrown
 * so the insert is never reported as stored when it was not.
 */
export function insertAdmitted(
  db: Database.Database,
  insert: () => InboundRecord | null,
  evidence: (row: InboundRecord) => Admission | null,
): boolean {
  if (db.inTransaction) return insert() !== null;
  return db.transaction(() => {
    const row = insert();
    if (!row) return false;
    const a = evidence(row);
    if (a)
      try {
        db.transaction(() => write(db, a))();
      } catch (err) {
        if (!db.inTransaction) throw err;
      }
    return true;
  })();
}

/** Standalone admission after the caller's transaction committed. Fail-open. */
export function admitCommitted(db: Database.Database, a: Admission | null): void {
  if (!a || db.inTransaction) return;
  try {
    db.transaction(() => write(db, a))();
  } catch {
    // No outer transaction exists, so only the evidence can be lost (unknown).
  }
}
