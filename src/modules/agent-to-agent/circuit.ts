export const WINDOW_MS = 60_000;
export const MAX_RESERVATIONS = 32_768;

export type PeerRoute = { source_group: string; target_group: string };

/**
 * Burst heuristic, not turn attribution. Only host-resolved group edges
 * participate, in reservation order. A failed write can conservatively
 * count until the window expires.
 */
export function allowsPeerWake(routes: readonly PeerRoute[], from: string, to: string): boolean {
  if (routes.length >= MAX_RESERVATIONS) return false;

  // For each group, track the most arrivals at the proposed target on
  // any time-ordered walk ending there. Parallel one-way sends don't
  // stack; interleaved unrelated routes don't reset a returning walk.
  const arrivals = new Map<string, number>();
  for (const route of routes) {
    const count = (arrivals.get(route.source_group) ?? 0) + Number(route.target_group === to);
    if (count > (arrivals.get(route.target_group) ?? 0)) arrivals.set(route.target_group, count);
  }
  // A third arrival along one walk would repeat two returns to this peer.
  return (arrivals.get(from) ?? 0) < 2;
}
