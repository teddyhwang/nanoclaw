const WINDOW_MS = 60_000;
const MAX_RESERVATIONS = 32_768;

type PeerRoute = { from: string; to: string; at: number };

/**
 * Process-local burst heuristic, not turn attribution. Only host-resolved
 * group edges participate, in reservation order, even for concurrent sends.
 * A failed write can conservatively count until the window expires.
 */
export class PeerWakeCircuit {
  private routes: PeerRoute[] = [];

  clear(): void {
    this.routes = [];
  }

  reserve(from: string, to: string, now = Date.now()): boolean {
    if (from === to) return true;
    this.routes = this.routes.filter((route) => route.at > now - WINDOW_MS);
    if (this.routes.length >= MAX_RESERVATIONS) return false;

    // For each group, track the most arrivals at the proposed target on
    // any time-ordered walk ending there. Parallel one-way sends don't
    // stack; interleaved unrelated routes don't reset a returning walk.
    const arrivals = new Map<string, number>();
    for (const route of this.routes) {
      const count = (arrivals.get(route.from) ?? 0) + Number(route.to === to);
      if (count > (arrivals.get(route.to) ?? 0)) arrivals.set(route.to, count);
    }
    // A third arrival along one walk would repeat two returns to this peer.
    if ((arrivals.get(from) ?? 0) >= 2) return false;
    this.routes.push({ from, to, at: now });
    return true;
  }
}
