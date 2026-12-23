import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

// One unit per eligible attachment, not per envelope. Independent rolling
// budgets: changing sessions doesn't reset a sender, or vice versa.
export const MEDIA_LIMITS = { sender: 4, session: 8, windowMs: 60_000 } as const;

interface MediaWork {
  agentGroupId: string;
  sessionId: string;
  messageId: string;
  channelType: string;
  senderId: string;
  units: number;
  /** Replay barrier identity; default is this session's copy of the message. */
  replayKey?: string[];
}

export type MediaClaim = 'reserved' | 'duplicate' | 'refused';

function digest(...parts: string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/** Host-only sidecar, never the engine DB or agent-writable mailbox. A
 * committed claim is final even after a crash, provider error or failed
 * mailbox insert. Expired usage is pruned on the next new reservation;
 * the opaque replay key remains for the lifetime of the installation.
 */
export function reserveMedia(dataDir: string, work: MediaWork): boolean {
  return claimMedia(dataDir, work) === 'reserved';
}

/** reserveMedia, telling a replay apart from a limit or unavailable ledger. */
export function claimMedia(dataDir: string, work: MediaWork): MediaClaim {
  const { agentGroupId, sessionId, messageId, channelType, senderId, units } = work;
  if (!Number.isSafeInteger(units) || units < 1 || units > MEDIA_LIMITS.sender) return 'refused';
  if (![agentGroupId, sessionId, messageId, channelType, senderId].every((s) => typeof s === 'string' && s.trim()))
    return 'refused';
  const key = digest(...(work.replayKey ?? [agentGroupId, sessionId, messageId]));
  const sender = digest(channelType, senderId);
  const session = digest(agentGroupId, sessionId);
  const root = path.join(dataDir, 'media-reservations');
  try {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const parent = fs.lstatSync(root);
    if (!parent.isDirectory() || parent.uid !== process.geteuid?.() || parent.mode & 0o077) return 'refused';
    const db = new Database(path.join(root, 'claims.sqlite'), { timeout: 50 });
    try {
      // Keep replay barriers instead of evicting them. At capacity new
      // inputs still reach the mailbox but never trigger paid processing.
      const pageSize = db.pragma('page_size', { simple: true }) as number;
      db.pragma('max_page_count = ' + Math.floor((64 * 1024 * 1024) / pageSize));
      db.exec(`CREATE TABLE IF NOT EXISTS claims (id TEXT PRIMARY KEY) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS usage (sender TEXT, session TEXT, units INTEGER, expires TEXT);
        CREATE INDEX IF NOT EXISTS usage_expiry ON usage(expires);
        CREATE INDEX IF NOT EXISTS usage_sender ON usage(sender);
        CREATE INDEX IF NOT EXISTS usage_session ON usage(session)`);
      return db
        .transaction((): MediaClaim => {
          if (db.prepare('SELECT 1 FROM claims WHERE id = ?').get(key)) return 'duplicate';
          const now = Date.now();
          db.prepare('DELETE FROM usage WHERE expires <= ?').run(new Date(now).toISOString());
          const used = db
            .prepare(
              `SELECT
          (SELECT coalesce(sum(units),0) FROM usage WHERE sender = ?) AS sender,
          (SELECT coalesce(sum(units),0) FROM usage WHERE session = ?) AS session`,
            )
            .get(sender, session) as { sender: number; session: number };
          if (used.sender + units > MEDIA_LIMITS.sender || used.session + units > MEDIA_LIMITS.session)
            return 'refused';
          db.prepare('INSERT INTO claims VALUES (?)').run(key);
          db.prepare('INSERT INTO usage VALUES (?, ?, ?, ?)').run(
            sender,
            session,
            units,
            new Date(now + MEDIA_LIMITS.windowMs).toISOString(),
          );
          return 'reserved';
        })
        .immediate();
    } finally {
      db.close();
    }
    // eslint-disable-next-line no-catch-all/no-catch-all -- unavailable or contended ledger means file-only delivery
  } catch {
    return 'refused';
  }
}
