/**
 * Guard decision-function unit tests: decide is the decision, the runtime
 * backstop against forged action values, and the fail-closed posture on a
 * throwing decide.
 *
 * Uses synthetic actions defined per test — the catalog is per-worker module
 * state with no reset, so action names are unique.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { guard } from './guard.js';
import { defineGuardedAction, type GuardedAction } from './guard-actions.js';
import { ALLOW, DENY, type GuardInput } from './types.js';

vi.mock('../log.js', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const AGENT = { kind: 'agent', agentGroupId: 'ag-1', sessionId: 'sess-1' } as const;

function input(extra: Partial<GuardInput> = {}): GuardInput {
  return { actor: AGENT, payload: {}, ...extra };
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('decide is the decision', () => {
  it('decide allow → allow', async () => {
    const action = defineGuardedAction({ action: 't.allow1', decide: () => ALLOW('ok') });
    expect((await guard(action, input())).effect).toBe('allow');
  });

  it('decide deny → deny, carrying the reason', async () => {
    const action = defineGuardedAction({ action: 't.deny1', decide: () => DENY('structurally unauthorized') });
    const d = await guard(action, input());
    expect(d.effect).toBe('deny');
    if (d.effect === 'deny') expect(d.reason).toBe('structurally unauthorized');
  });

  it('a forged action value (not from defineGuardedAction) is denied', async () => {
    const forged = { action: 't.forged', decide: () => ALLOW('never vetted') } as unknown as GuardedAction;
    const d = await guard(forged, input());
    expect(d.effect).toBe('deny');
    if (d.effect === 'deny') expect(d.reason).toContain('undefined action');
  });
});

describe('fail-closed posture', () => {
  it('a throwing decide denies', async () => {
    const action = defineGuardedAction({
      action: 't.f1',
      decide: () => {
        throw new Error('boom');
      },
    });
    expect((await guard(action, input())).effect).toBe('deny');
  });
});
