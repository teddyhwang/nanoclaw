/**
 * Two-DB connection layer.
 *
 * The session uses two SQLite files to eliminate write contention across
 * the host-container mount boundary:
 *
 *   mailbox/inbound.db — host writes new messages here; container opens READ-ONLY
 *                      (and the folder is a read-only mount)
 *   outbound.db — container writes responses + acks here; host opens read-only
 *
 * Each file has one writing side while a container runs, so host and
 * container do not contend for its write lock. Inside the container, the
 * runner, the MCP server and each `ncl` call all write outbound.db, so its
 * opener must wait for the lock.
 *
 * ⚠ Cross-mount visibility: inbound.db MUST be journal_mode=DELETE (set by
 * the host when the file is created). WAL's `-shm` is memory-mapped and
 * VirtioFS does not propagate mmap coherency from host to guest, so a
 * WAL-mode inbound.db would leave this reader frozen on an early snapshot
 * and it would silently never see new host messages. See
 * src/session-manager.ts for the full set of cross-mount invariants and
 * scripts/sanity-live-poll.ts for the empirical validation.
 */
import { Database } from 'bun:sqlite';

// inbound.db sits in the host's own mailbox folder, bind-mounted read-only over
// /workspace/mailbox (host: src/mailbox/sqlite/paths.ts CONTAINER_MAILBOX_PATH),
// so this runner can read it but cannot write or replace it.
const DEFAULT_INBOUND_PATH = '/workspace/mailbox/inbound.db';
const DEFAULT_OUTBOUND_PATH = '/workspace/outbound.db';

let _inbound: Database | null = null;
let _outbound: Database | null = null;
let _testMode = false;

// A VM file share such as Docker Desktop's does not carry the host's SQLite
// locks into the container, so a read can land mid host write: the host's live
// journal then looks like one needing rollback, or a page reads torn. Both
// clear once the host commits; anything else, or a lasting one, throws.
const MID_WRITE_ERRORS = new Set(['SQLITE_READONLY_ROLLBACK', 'SQLITE_CORRUPT']);
const MID_WRITE_RETRY_MS = 1000;
const MID_WRITE_BACKOFF_MS = 10;

/**
 * Run `read` against a fresh read-only inbound.db connection, closed after.
 *
 * Fresh every time because host writes don't reliably invalidate SQLite's
 * caches across virtiofs/NFS mounts; opening costs microseconds. `read` must
 * return materialized rows (`.get()`/`.all()`), and may run more than once.
 */
export function readInbound<T>(read: (db: Database) => T, path = DEFAULT_INBOUND_PATH): T {
  if (_testMode && _inbound && path === DEFAULT_INBOUND_PATH) return read(_inbound);
  const deadline = Date.now() + MID_WRITE_RETRY_MS;
  for (;;) {
    const db = new Database(path, { readonly: true });
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      db.exec('PRAGMA mmap_size = 0');
      return read(db);
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (typeof code !== 'string' || !MID_WRITE_ERRORS.has(code) || Date.now() >= deadline) throw error;
    } finally {
      db.close();
    }
    Bun.sleepSync(MID_WRITE_BACKOFF_MS);
  }
}

/**
 * Open inbound.db read-only with mmap and page cache disabled. Optimus'
 * production reads go through `withInboundDb()` (below), which wraps this in
 * its own retry; upstream's `readInbound()` above is kept for its API.
 */
export function openInboundDb(): Database {
  // In test mode return a thin wrapper over the in-memory singleton.
  // Callers do try/finally { db.close() } — the wrapper no-ops close()
  // so the singleton survives for the rest of the test.
  if (_testMode && _inbound) {
    const db = _inbound;
    return {
      prepare: (sql: string) => db.prepare(sql),
      exec: (sql: string) => db.exec(sql),
      close: () => {},
    } as unknown as Database;
  }
  const db = new Database(DEFAULT_INBOUND_PATH, { readonly: true });
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA mmap_size = 0');
  return db;
}

/**
 * Run a read against a freshly-opened inbound.db, retrying on transient
 * SQLITE_CORRUPT.
 *
 * Why this exists (S405): inbound.db is journal_mode=DELETE and read
 * over VirtioFS. The host commits a write by modifying pages in place
 * then deleting inbound.db-journal. busy_timeout makes a reader wait on
 * a *lock*, but VirtioFS does not propagate the host's page writes to
 * the guest atomically — a reader that opens between the host's
 * page-modify and journal-delete can read a half-updated B-tree and
 * get "database disk image is malformed". The lock was respected; the
 * mount's non-atomic page propagation is the hole, so busy_timeout
 * alone cannot prevent it. Empirically this fired ~90×/day on the
 * merged Degenerates session (one agent-shared inbound.db written by a
 * every-5-minute recurrence while the container polled it), each
 * occurrence crashing the runner code=1 → host respawn → crash-loop.
 *
 * The same torn window also surfaces as *open*-time failures, not just
 * malformed-page reads: if the reader's `new Database()` lands while the
 * host has the journal present (or between page-modify and
 * journal-delete), bun:sqlite reports `unable to open database file`
 * (SQLITE_CANTOPEN) or `file is not a database` (SQLITE_NOTADB) instead
 * of `malformed`. These are the *same* transient VirtioFS race — the
 * on-disk file is fine a few ms later — so they must be retried too. A
 * narrower match (malformed/CORRUPT only) let these escape the guard
 * and crash-loop the Degenerates container fatally (Barret @mentions in
 * AI-chat went unanswered: host woke the container, the spawn-time
 * `getInboundDb()` open hit this window, process.exit(1), repeat).
 *
 * A third shape is `attempt to write a readonly database`
 * (SQLITE_READONLY_ROLLBACK, errno 776) on a plain SELECT. The host's
 * write transaction leaves `inbound.db-journal` on disk until it
 * commits; a reader that opens in that window sees a *hot journal*,
 * and SQLite must roll it back before reading — which a readonly
 * handle cannot do, so the read fails with READONLY. Same torn window,
 * same fix: once the host commits and deletes the journal a reopen
 * reads cleanly. Unclassified, it escaped withInboundDb and killed the
 * runner from the idle poll (`Fatal error: attempt to write a readonly
 * database`, ~200 container logs; reproduced 465× in a 16s host-write
 * stress against a readonly VirtioFS reader, 2026-09-29).
 *
 * The torn state is transient: the host write completes in
 * milliseconds, so a reopened connection a few ms later sees a
 * consistent file. We close, back off, reopen, and retry. This cannot
 * regress behavior — without it the same read throws fatally today
 * (index.ts → process.exit(1)); the worst case here is the same fatal
 * throw after the retries are exhausted.
 *
 * `PRAGMA integrity_check` is deliberately NOT run — it passes on a
 * transient torn read (the on-disk file is fine; only the reader's
 * VirtioFS view was momentarily inconsistent) so it would give false
 * confidence and waste a poll. The reopen IS the check.
 */
const INBOUND_CORRUPT_RETRIES = 5;
const INBOUND_CORRUPT_BACKOFF_MS = 40;

export function isTransientInboundError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  // bun:sqlite surfaces the sqlite text; match on the message rather
  // than a code so it works regardless of driver error shape. Every
  // shape is the same transient VirtioFS torn-window race (see the
  // docstring above) — malformed/CORRUPT are torn *reads*; CANTOPEN /
  // NOTADB are the torn *open* (journal present, or a momentarily
  // zero/short file the guest sees mid-propagation); READONLY is the
  // readonly handle refusing to roll back the host's hot journal. The
  // on-disk file is consistent again within ms, so all are safe to
  // reopen-retry. READONLY is only transient here because every inbound
  // handle is readonly by design — the container never writes inbound.db.
  const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : '';
  return (
    msg.includes('database disk image is malformed') ||
    msg.includes('SQLITE_CORRUPT') ||
    msg.includes('unable to open database file') ||
    msg.includes('SQLITE_CANTOPEN') ||
    msg.includes('file is not a database') ||
    msg.includes('SQLITE_NOTADB') ||
    msg.includes('attempt to write a readonly database') ||
    msg.includes('SQLITE_READONLY') ||
    code.startsWith('SQLITE_READONLY')
  );
}

export function withInboundDb<T>(fn: (db: Database) => T): T {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= INBOUND_CORRUPT_RETRIES; attempt++) {
    let db: Database | undefined;
    try {
      // Opening is inside the retry boundary: VirtioFS torn windows can fail
      // before a handle exists (SQLITE_CANTOPEN/NOTADB), not only on reads.
      db = openInboundDb();
      return fn(db);
    } catch (err) {
      lastErr = err;
      if (!isTransientInboundError(err) || attempt === INBOUND_CORRUPT_RETRIES) {
        throw err;
      }
      // Transient torn read/open — close, let the host write settle, reopen.
      // Synchronous busy-wait (not setTimeout): callers are synchronous and
      // the backoff is far cheaper than a crash plus host respawn.
      const until = Date.now() + INBOUND_CORRUPT_BACKOFF_MS * (attempt + 1);
      while (Date.now() < until) {
        /* brief settle before reopen */
      }
    } finally {
      try {
        db?.close();
      } catch {
        /* best-effort: a corrupt handle may throw on close */
      }
    }
  }
  // Unreachable: the loop either returns or throws on the last attempt.
  throw lastErr;
}

/**
 * Open the inbound singleton, retrying the transient VirtioFS torn-open
 * race (SQLITE_CANTOPEN/NOTADB/CORRUPT — see isTransientInboundError). This
 * is the spawn-time path: `buildSystemPromptAddendum()` calls
 * `getInboundDb()` before the poll loop, so if the very first open
 * lands in the host's journal/page-propagation window it would
 * otherwise throw straight to `main().catch → process.exit(1)` and
 * crash-loop the container (the Barret-in-AI-chat outage). withInboundDb
 * guards *reads*; this guards the singleton's *open* with the same
 * close-backoff-reopen contract. Cannot regress: without it the same
 * open throws fatally today; worst case is the same fatal throw after
 * retries are exhausted.
 */
function openInboundSingleton(): Database {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= INBOUND_CORRUPT_RETRIES; attempt++) {
    try {
      const db = new Database(DEFAULT_INBOUND_PATH, { readonly: true });
      db.exec('PRAGMA busy_timeout = 5000');
      db.exec('PRAGMA mmap_size = 0');
      return db;
    } catch (err) {
      lastErr = err;
      if (!isTransientInboundError(err) || attempt === INBOUND_CORRUPT_RETRIES) {
        throw err;
      }
      const until = Date.now() + INBOUND_CORRUPT_BACKOFF_MS * (attempt + 1);
      while (Date.now() < until) {
        /* brief settle before reopen */
      }
    }
  }
  // Unreachable: the loop either returns or throws on the last attempt.
  throw lastErr;
}

/**
 * Inbound DB — long-lived singleton. Production readers must NOT use it:
 * even tables the host writes once (destinations, session_routing) live
 * in the same file as messages_in, which the host writes continuously,
 * so a read through a long-lived handle can land in the host's
 * hot-journal window and throw a transient READONLY/CORRUPT with no
 * retry. Every production read goes through `withInboundDb()`; this
 * remains for tests, where it is the in-memory fixture handle.
 */
export function getInboundDb(): Database {
  if (!_inbound) {
    _inbound = openInboundSingleton();
  }
  return _inbound;
}

/**
 * Outbound DB, written by several container processes: the runner, the MCP
 * server and each `ncl` call. `path` (tests only) applies to the first open.
 */
export function getOutboundDb(path = DEFAULT_OUTBOUND_PATH): Database {
  if (!_outbound) {
    _outbound = new Database(path);
    // busy_timeout first: bun:sqlite defaults it to 0, and the first schema
    // read (journal_mode) fails at once while one of those writers holds the lock.
    _outbound.exec('PRAGMA busy_timeout = 5000');
    _outbound.exec('PRAGMA journal_mode = DELETE');
    _outbound.exec('PRAGMA foreign_keys = ON');
    // Lightweight forward-compat: session_state was added after the initial
    // v2 schema, so older session DBs don't have it. Create it on demand
    // instead of requiring a formal migration pass. Also handle the case
    // where an earlier revision of this table existed without updated_at —
    // ALTER TABLE to add any missing columns.
    _outbound.exec(`
      CREATE TABLE IF NOT EXISTS session_state (
        key        TEXT PRIMARY KEY,
        value      TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    const cols = new Set(
      (_outbound.prepare("PRAGMA table_info('session_state')").all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (!cols.has('updated_at')) {
      _outbound.exec(
        `ALTER TABLE session_state ADD COLUMN updated_at TEXT NOT NULL DEFAULT '1970-01-01T00:00:00.000Z'`,
      );
    }
    _outbound.exec(`UPDATE session_state SET updated_at = '1970-01-01T00:00:00.000Z' WHERE updated_at = ''`);
    // container_state: tracks the current tool in flight (if any) so the host
    // sweep can widen its stuck tolerance when Bash is running with a user-
    // declared long timeout. Forward-compat for older outbound.db files.
    _outbound.exec(`
      CREATE TABLE IF NOT EXISTS container_state (
        id                       INTEGER PRIMARY KEY CHECK (id = 1),
        current_tool             TEXT,
        tool_declared_timeout_ms INTEGER,
        tool_started_at          TEXT,
        updated_at               TEXT NOT NULL
      );
    `);
    // task_fires: per-fire history of scheduled-task turns (series_id,
    // task_id, status, assistant_text, dispatched). status is one of
    // completed|silent|error|gated. Forward-compat for outbound.dbs
    // created before this table existed. See src/db/schema.ts for the
    // column docstring.
    _outbound.exec(`
      CREATE TABLE IF NOT EXISTS task_fires (
        id             TEXT PRIMARY KEY,
        series_id      TEXT NOT NULL,
        task_id        TEXT NOT NULL,
        fired_at       TEXT NOT NULL,
        status         TEXT NOT NULL,
        assistant_text TEXT,
        dispatched     TEXT NOT NULL DEFAULT '[]',
        error_message  TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_task_fires_series ON task_fires(series_id, fired_at);
    `);
  }
  return _outbound;
}

/**
 * Record that a tool is starting. `declaredTimeoutMs` is the tool's own
 * timeout hint when one is available (Bash exposes it in the tool_use input);
 * omit for tools with no declared timeout.
 */
export function sqliteSetContainerToolInFlight(tool: string, declaredTimeoutMs: number | null): void {
  const now = new Date().toISOString();
  getOutboundDb()
    .prepare(
      `INSERT INTO container_state (id, current_tool, tool_declared_timeout_ms, tool_started_at, updated_at)
       VALUES (1, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         current_tool = excluded.current_tool,
         tool_declared_timeout_ms = excluded.tool_declared_timeout_ms,
         tool_started_at = excluded.tool_started_at,
         updated_at = excluded.updated_at`,
    )
    .run(tool, declaredTimeoutMs, now, now);
}

/** Clear the in-flight tool — called on PostToolUse / PostToolUseFailure. */
export function sqliteClearContainerToolInFlight(): void {
  const now = new Date().toISOString();
  getOutboundDb()
    .prepare(
      `INSERT INTO container_state (id, current_tool, tool_declared_timeout_ms, tool_started_at, updated_at)
       VALUES (1, NULL, NULL, NULL, ?)
       ON CONFLICT(id) DO UPDATE SET
         current_tool = NULL,
         tool_declared_timeout_ms = NULL,
         tool_started_at = NULL,
         updated_at = excluded.updated_at`,
    )
    .run(now);
}

/**
 * Clear stale processing_ack entries on container startup.
 * If the previous container crashed, 'processing' entries are leftover.
 * Clearing them lets the new container re-process those messages.
 */
export function sqliteClearStaleProcessingAcks(): void {
  getOutboundDb().prepare("DELETE FROM processing_ack WHERE status = 'processing'").run();
}

/** For tests — creates in-memory DBs with the session schemas. */
export function initTestSessionDb(): { inbound: Database; outbound: Database } {
  _testMode = true;
  _inbound = new Database(':memory:');
  _inbound.exec('PRAGMA foreign_keys = ON');
  _inbound.exec(`
    CREATE TABLE messages_in (
      id             TEXT PRIMARY KEY,
      seq            INTEGER UNIQUE,
      kind           TEXT NOT NULL,
      timestamp      TEXT NOT NULL,
      status         TEXT DEFAULT 'pending',
      process_after  TEXT,
      recurrence     TEXT,
      series_id      TEXT,
      tries          INTEGER DEFAULT 0,
      trigger        INTEGER NOT NULL DEFAULT 1,
      platform_id    TEXT,
      channel_type   TEXT,
      thread_id      TEXT,
      content        TEXT NOT NULL,
      on_wake        INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE delivered (
      message_out_id      TEXT PRIMARY KEY,
      platform_message_id TEXT,
      status              TEXT NOT NULL DEFAULT 'delivered',
      delivered_at        TEXT NOT NULL
    );
    CREATE TABLE destinations (
      name            TEXT PRIMARY KEY,
      display_name    TEXT,
      type            TEXT NOT NULL,
      channel_type    TEXT,
      platform_id     TEXT,
      agent_group_id  TEXT
    );
  `);

  _outbound = new Database(':memory:');
  _outbound.exec('PRAGMA foreign_keys = ON');
  _outbound.exec(`
    CREATE TABLE messages_out (
      id             TEXT PRIMARY KEY,
      seq            INTEGER UNIQUE,
      in_reply_to    TEXT,
      timestamp      TEXT NOT NULL,
      deliver_after  TEXT,
      recurrence     TEXT,
      kind           TEXT NOT NULL,
      platform_id    TEXT,
      channel_type   TEXT,
      thread_id      TEXT,
      content        TEXT NOT NULL
    );
    CREATE TABLE processing_ack (
      message_id     TEXT PRIMARY KEY,
      status         TEXT NOT NULL,
      status_changed TEXT NOT NULL
    );
    CREATE TABLE session_state (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE container_state (
      id                       INTEGER PRIMARY KEY CHECK (id = 1),
      current_tool             TEXT,
      tool_declared_timeout_ms INTEGER,
      tool_started_at          TEXT,
      updated_at               TEXT NOT NULL
    );
    CREATE TABLE task_fires (
      id             TEXT PRIMARY KEY,
      series_id      TEXT NOT NULL,
      task_id        TEXT NOT NULL,
      fired_at       TEXT NOT NULL,
      status         TEXT NOT NULL,
      assistant_text TEXT,
      dispatched     TEXT NOT NULL DEFAULT '[]',
      error_message  TEXT
    );
    CREATE INDEX idx_task_fires_series ON task_fires(series_id, fired_at);
  `);

  return { inbound: _inbound, outbound: _outbound };
}

import { evidence } from '../../execution-evidence.js';
export function closeSessionDb(): void {
  evidence.reset();
  _inbound?.close();
  _inbound = null;
  _testMode = false;
  _outbound?.close();
  _outbound = null;
}
