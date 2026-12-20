import { createHash, randomUUID } from 'node:crypto';
import type { Database } from 'bun:sqlite';

type Binding = { occurrence: string; revision: string | null };
type Observation = { id: string; timestamp: string; seq: number | null; kind: string; trigger: number };
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
// Never wait out the normal mailbox busy timeout on the Stop/result path.
// No await, reentry or user callbacks while this connection-local value is set.
function withoutWait(db: Database, write: () => void) {
  const old = (db.prepare('PRAGMA busy_timeout').get() as { timeout: number }).timeout;
  if (!Number.isSafeInteger(old) || old < 0) throw Error();
  if (old === 0) {
    write();
    return;
  }
  try {
    db.exec('PRAGMA busy_timeout=0');
    write();
  } finally {
    db.exec('PRAGMA busy_timeout=' + old);
  }
}
// A runner serves one mailbox. Never open a DB from a callback. Keep this
// separate from claim handling: this table is NOT a dispatch or replay log.
export class ExecutionEvidence {
  private ready = new Map<string, Binding>();
  private pending = new WeakMap<object, Map<string, string>>();
  private writer?: Database;
  reset() {
    this.ready.clear();
    this.pending = new WeakMap();
    this.writer = undefined;
  }
  bind(writer: Database) {
    this.writer = writer;
  }
  observe(db: Database, rows: Observation[]) {
    const wakes = rows.filter((x) => x.trigger === 1);
    for (const r of rows) this.ready.delete(r.id);
    if (!wakes.length) return;
    try {
      const lookup = db.prepare('SELECT occurrence,revision FROM evidence_admission_v1 WHERE binding=?');
      for (const r of wakes.slice(0, 512)) {
        const key = createHash('sha256')
          .update(JSON.stringify([r.id, r.kind, r.timestamp, r.seq]))
          .digest('hex');
        const admission = lookup.get(key) as Binding | undefined;
        if (
          !admission ||
          !/^[0-9a-f]{64}$/.test(admission.occurrence) ||
          (admission.revision !== null && !uuid.test(admission.revision))
        )
          continue;
        if (this.ready.size >= 512) this.ready.delete(this.ready.keys().next().value!);
        this.ready.set(r.id, admission);
      }
    } catch {
      /* old host or no proof */
    }
  }
  // Call only AFTER query/push returned or the script child emitted spawn.
  // Entry means runner dispatch, not model inference, a tool effect or delivery.
  enter(owner: object, ids: string[], stage: 'provider' | 'script') {
    const db = this.writer;
    if (!db) return;
    const at = Date.now();
    try {
      const attempts = new Map<string, string>();
      const partition = this.pending.get(owner) ?? new Map<string, string>();
      for (const id of new Set(ids)) if (this.ready.has(id) && !partition.has(id)) attempts.set(id, randomUUID());
      if (!attempts.size) return;
      withoutWait(
        db,
        db.transaction(() => {
          db.exec(
            'CREATE TABLE IF NOT EXISTS evidence_execution_v1(seq INTEGER PRIMARY KEY,attempt TEXT UNIQUE NOT NULL, occurrence TEXT NOT NULL,revision TEXT,stage TEXT NOT NULL,entered_ms INTEGER NOT NULL,completed_ms INTEGER,outcome TEXT)',
          );
          const stmt = db.prepare(
            'INSERT INTO evidence_execution_v1(attempt,occurrence,revision,stage,entered_ms) VALUES(?,?,?,?,?)',
          );
          for (const [id, token] of attempts) {
            const { occurrence, revision } = this.ready.get(id)!;
            stmt.run(token, occurrence, revision, stage, at);
          }
          db.exec(
            'DELETE FROM evidence_execution_v1 WHERE seq <= (SELECT seq FROM evidence_execution_v1 ORDER BY seq DESC LIMIT 1 OFFSET 512)',
          );
        }),
      );
      for (const [id, token] of attempts) partition.set(id, token);
      this.pending.set(owner, partition);
    } catch {
      /* telemetry failure must not fail a turn */
    }
  }
  finish(owner: object, ids: string[], failed: boolean) {
    const db = this.writer,
      partition = this.pending.get(owner);
    if (!db || !partition) return;
    const at = Date.now();
    try {
      withoutWait(
        db,
        db.transaction(() => {
          const update = db.prepare(
            'UPDATE evidence_execution_v1 SET completed_ms=?,outcome=? WHERE attempt=? AND entered_ms<=? AND completed_ms IS NULL',
          );
          for (const id of ids) {
            const token = partition.get(id);
            // 'returned' = a result/exit boundary was reached, NOT success:
            // superseded pushes and nonzero script exits also return.
            if (token) update.run(at, failed ? 'error' : 'returned', token, at);
          }
        }),
      );
    } catch {
      /* leave open */
    } finally {
      for (const id of ids) partition.delete(id);
      if (!partition.size) this.pending.delete(owner);
    }
  }
}
export const evidence = new ExecutionEvidence();
