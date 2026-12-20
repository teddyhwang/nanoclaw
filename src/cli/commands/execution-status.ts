import { createHash } from 'node:crypto';
import { existsSync, lstatSync, realpathSync, openSync, closeSync, readSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import Database from 'better-sqlite3';
import { DATA_DIR } from '../../config.js';
import { getDb } from '../../db/connection.js';
import { register } from '../registry.js';
import { readRuntimeStatus } from './runtime-status.js';

// One statement on the existing host connection. Positive protections only:
// never use absence as an idle, dispatch, effect, or retention authorization.
export const protectionSQL = `SELECT s.id,s.agent_group_id,s.status,s.container_status,
 (SELECT incarnation FROM session_claims c WHERE c.session_id=s.id) generation,
 (SELECT updated_at FROM session_claims c WHERE c.session_id=s.id) claim_updated,
 EXISTS(SELECT 1 FROM session_claims c WHERE c.session_id=s.id AND (c.claimed_by IS NOT NULL OR c.container_ref IS NOT NULL OR c.stop_intent IS NOT NULL)) claimed,
 EXISTS(SELECT 1 FROM pending_approvals p WHERE p.session_id=s.id) approval,
 EXISTS(SELECT 1 FROM confirmation_grants p WHERE p.session_id=s.id) grant_ref,
 EXISTS(SELECT 1 FROM pending_questions p WHERE p.session_id=s.id) question,
 EXISTS(SELECT 1 FROM pending_inbound_completions p WHERE p.session_id=s.id) completion,
 EXISTS(SELECT 1 FROM delivery_attempts p WHERE p.session_id=s.id) delivery,
 EXISTS(SELECT 1 FROM wake_signals p WHERE p.session_id=s.id AND p.consumed_at IS NULL) wake,
 s.status='closed' AND NOT EXISTS(SELECT 1 FROM sessions c WHERE c.status='closed' AND c.agent_group_id=s.agent_group_id AND c.messaging_group_id IS s.messaging_group_id AND c.thread_id IS s.thread_id AND c.session_mode IS s.session_mode AND c.created_at>s.created_at) latest
 FROM sessions s ORDER BY s.id LIMIT 1025`;
const flags = ['claimed', 'approval', 'grant_ref', 'question', 'completion', 'delivery', 'wake', 'latest'] as const;
type ProtectedRow = { id: string; agent_group_id: string; status: string; container_status: string } & Record<
  (typeof flags)[number],
  number
>;
// This directory is explicitly excluded from every container mount. Optional
// embedded-host journal. Refuse WAL/journal sidecars; never migrate or create.
export function recovery(data: string) {
  const file = path.join(data, 'requester-provenance', 'continuations.sqlite');
  function stamp() {
    if (
      realpathSync(file) !== path.join(realpathSync(data), 'requester-provenance', 'continuations.sqlite') ||
      ['-wal', '-shm', '-journal'].some((x) => existsSync(file + x))
    )
      throw Error();
    const s = lstatSync(file, { bigint: true });
    if (!s.isFile() || !s.size || s.nlink !== 1n) throw Error();
    return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs];
  }
  try {
    const original = stamp();
    // SQLite may create shm even on a read-only WAL open. Inspect the file
    // format first; the private journal is rollback-mode only.
    const fd = openSync(file, 'r');
    try {
      const versions = Buffer.alloc(2);
      if (readSync(fd, versions, 0, 2, 18) !== 2 || versions[0] !== 1 || versions[1] !== 1) return null;
    } finally {
      closeSync(fd);
    }
    if (!isDeepStrictEqual(original, stamp())) return null;
    const db = new Database(file, { readonly: true, fileMustExist: true, timeout: 0 });
    try {
      if (db.pragma('journal_mode', { simple: true }) !== 'delete') return null;
      const rows = db
        .prepare(
          'SELECT session FROM intents UNION SELECT session FROM handoff UNION SELECT session FROM host_retry_lease UNION SELECT session FROM retry_publication ORDER BY session LIMIT 1025',
        )
        .pluck()
        .all();
      if (
        rows.length > 1024 ||
        !rows.every((id) => typeof id === 'string' && id.length > 0) ||
        !isDeepStrictEqual(original, stamp())
      )
        return null;
      return { rows, original };
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}
const sample = async () => ({ host: await getDb().all<ProtectedRow>(protectionSQL), journal: recovery(DATA_DIR) });
const key = (s: string) =>
  createHash('sha256')
    .update('execution-status-v1:' + s)
    .digest('hex');
// An interval observation, not a cross-store lock. Compare the full unredacted
// runtime identity internally and return only allowlisted booleans. Never
// publish a clean judgment, even for two identical samples (ABA is possible).
export async function snapshot(read = sample, runtime = readRuntimeStatus, clock = Date.now) {
  const from = clock();
  const unknown = () => ({ version: 1, from, to: clock(), state: 'unknown', sessions: null }) as const;
  try {
    const before = await read();
    if (before.host.length > 1024) return unknown();
    const a = await runtime();
    const b = await runtime();
    const after = await read();
    const to = clock();
    if (
      to < from ||
      to - from > 5000 ||
      ![a, b].every(
        (x) =>
          Date.parse(x.observed_from) >= from &&
          Date.parse(x.observed_to) >= Date.parse(x.observed_from) &&
          Date.parse(x.observed_to) <= to,
      ) ||
      Date.parse(a.observed_to) > Date.parse(b.observed_from) ||
      !a.complete ||
      !b.complete ||
      !a.instance_id ||
      a.instance_id !== b.instance_id ||
      !isDeepStrictEqual(a.registry, b.registry) ||
      !isDeepStrictEqual(a.sessions, b.sessions) ||
      !isDeepStrictEqual(before, after)
    )
      return unknown();
    const inventory = new Map(a.sessions.map((x) => [x.session_id, x]));
    if (
      inventory.size !== a.sessions.length ||
      inventory.size !== before.host.length ||
      new Set(before.host.map((x) => x.id)).size !== inventory.size
    )
      return unknown();
    const sessions = before.host.map((row) => {
      const x = inventory.get(row.id);
      if (
        !x?.persisted ||
        !row.id ||
        typeof x.host.adopting !== 'boolean' ||
        typeof x.host.waking !== 'boolean' ||
        x.persisted.agent_group_id !== row.agent_group_id ||
        x.persisted.status !== row.status ||
        x.persisted.container_status !== row.container_status ||
        x.classification === 'unknown' ||
        flags.some((f) => row[f] !== 0 && row[f] !== 1)
      )
        throw Error();
      return {
        key: key(row.id),
        active: !!x.host.active,
        adopting: x.host.adopting,
        waking: x.host.waking,
        occupied: x.classification !== 'not_running',
        containers: x.runtimes.length,
        running: x.runtimes.filter((r) => r.phase === 'running').length,
        terminal: ['closed', 'archived'].includes(row.status) && row.container_status === 'stopped',
        holds: flags.filter((f) => row[f] === 1),
        journal: before.journal ? before.journal.rows.includes(row.id) : null,
      };
    });
    return {
      version: 1,
      from,
      to,
      // Deliberately measured from the FIRST read (data age), not from `to`:
      // a slow sample is closer to expiry, never extended. Samples longer than
      // the window are refused above, so expires > to always holds here.
      expires: from + 5000,
      state: before.journal ? 'sampled' : 'partial',
      atomic: false,
      unverified: ['historical-identity', 'board', 'incident', 'execution-effects', 'delivery-receipts'],
      sessions,
    } as const;
  } catch {
    return unknown();
  }
}
register({
  name: 'execution-status',
  description: 'Bounded host protection sample, not an idle lock.',
  access: 'hidden',
  hostOnly: true,
  parseArgs: () => ({}),
  handler: () => snapshot(),
});
