import type { DbDriver } from '../../db/driver.js';
import { allowsPeerWake, MAX_RESERVATIONS, type PeerRoute, WINDOW_MS } from './circuit.js';

export async function reservePeerWake(db: DbDriver, from: string, to: string): Promise<boolean> {
  if (from === to) return true;

  // SQLite takes the writer lock (BEGIN IMMEDIATE) before sampling the clock.
  // Commit before the target can poll a copy; never fall back to local state.
  return db.transaction(async () => {
    const now = Date.now();
    await db.run('DELETE FROM peer_wake_reservations WHERE reserved_at <= ?', new Date(now - WINDOW_MS).toISOString());
    const routes = await db.all<PeerRoute & { seq: number }>(
      'SELECT seq, source_group, target_group FROM peer_wake_reservations ORDER BY seq LIMIT ?',
      MAX_RESERVATIONS,
    );
    if (!allowsPeerWake(routes, from, to)) return false;

    await db.run(
      'INSERT INTO peer_wake_reservations (seq, source_group, target_group, reserved_at) VALUES (?, ?, ?, ?)',
      (routes.at(-1)?.seq ?? 0) + 1,
      from,
      to,
      new Date(now).toISOString(),
    );
    return true;
  });
}
