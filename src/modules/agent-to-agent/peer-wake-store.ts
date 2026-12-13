import type { DbDriver } from '../../db/driver.js';
import { allowsPeerWake, MAX_RESERVATIONS, type PeerRoute, WINDOW_MS } from './circuit.js';
import { MAX_EDGE_SENDS, MAX_FILE_SENDS, MAX_GROUP_SENDS } from './send-budget.js';

export async function reservePeerWake(db: DbDriver, from: string, to: string, files = false): Promise<boolean> {
  // SQLite takes the writer lock (BEGIN IMMEDIATE) before sampling the clock.
  // Commit before the target can poll a copy; never fall back to local state.
  return db.transaction(async () => {
    const now = Date.now();
    await db.run('DELETE FROM peer_wake_reservations WHERE reserved_at <= ?', new Date(now - WINDOW_MS).toISOString());
    const routes = await db.all<PeerRoute & { seq: number; has_files: number | null }>(
      'SELECT seq, source_group, target_group, has_files FROM peer_wake_reservations ORDER BY seq LIMIT ?',
      MAX_RESERVATIONS,
    );
    // Count actual route attempts, not holds. Self reminders consume both
    // directional budgets but are neither hops nor returns between peers.
    if (routes.length >= MAX_RESERVATIONS) return false;
    let edge = 0;
    let fileTransfers = 0;
    let outgoing = 0;
    let incoming = 0;
    const peers: PeerRoute[] = [];
    for (const route of routes) {
      if (route.source_group === from) {
        outgoing++;
        if (route.target_group === to) {
          edge++;
          if (route.has_files === 1) fileTransfers++;
        }
      }
      if (route.target_group === to) incoming++;
      if (from !== to && route.source_group !== route.target_group) peers.push(route);
    }
    if (files && fileTransfers >= MAX_FILE_SENDS) return false;
    if (edge >= MAX_EDGE_SENDS || outgoing >= MAX_GROUP_SENDS || incoming >= MAX_GROUP_SENDS) return false;
    if (from !== to && !allowsPeerWake(peers, from, to)) return false;

    await db.run(
      'INSERT INTO peer_wake_reservations (seq, source_group, target_group, reserved_at,has_files) VALUES (?, ?, ?, ?, ?)',
      (routes.at(-1)?.seq ?? 0) + 1,
      from,
      to,
      new Date(now).toISOString(),
      files ? 1 : 0,
    );
    return true;
  });
}
