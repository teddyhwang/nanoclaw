import { describe, expect, it } from 'vitest';

import { ABSOLUTE_CEILING_MS, CLAIM_STARTUP_GRACE_MS, CLAIM_STUCK_MS, decideStuckAction } from './reconcile-session.js';

describe('decideStuckAction heartbeat timing', () => {
  const start = Date.UTC(2026, 0, 1);
  const baseline = {
    containerStartedAtMs: start,
    containerState: null,
    claims: [],
    idleTimeoutMs: 1000,
  };

  it.each([NaN, Infinity, -Infinity, start + ABSOLUTE_CEILING_MS + 2])(
    'keeps the original startup deadline for heartbeat %s',
    (heartbeatMtimeMs) => {
      const args = { ...baseline, heartbeatMtimeMs };
      const deadline = start + ABSOLUTE_CEILING_MS;
      expect(decideStuckAction({ ...args, now: deadline })).toEqual({ action: 'ok' });
      expect(decideStuckAction({ ...args, now: deadline + 1 })).toEqual({
        action: 'kill-ceiling',
        heartbeatAgeMs: ABSOLUTE_CEILING_MS + 1,
        ceilingMs: ABSOLUTE_CEILING_MS,
      });
    },
  );

  it('allows startup grace but does not count a future heartbeat as claim progress', () => {
    const toleranceMs = Math.max(CLAIM_STARTUP_GRACE_MS, CLAIM_STUCK_MS);
    const deadline = start + toleranceMs;
    const args = {
      containerState: null,
      heartbeatMtimeMs: deadline + 2,
      claims: [{ messageId: 'm', statusChanged: new Date(start).toISOString() }],
    };
    expect(decideStuckAction({ ...args, now: deadline })).toEqual({ action: 'ok' });
    expect(decideStuckAction({ ...args, now: deadline + 1 })).toEqual({
      action: 'kill-claim',
      messageId: 'm',
      claimAgeMs: toleranceMs + 1,
      toleranceMs,
    });
    expect(decideStuckAction({ ...args, now: deadline + 2 })).toEqual({ action: 'ok' });
  });

  it('uses a valid heartbeat for idle timing even after the startup deadline', () => {
    const now = start + ABSOLUTE_CEILING_MS + 1;
    expect(decideStuckAction({ ...baseline, now, heartbeatMtimeMs: now - 1001 })).toEqual({
      action: 'stop-idle',
      idleAgeMs: 1001,
      idleTimeoutMs: 1000,
    });
  });
});
