import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApprovalAdmission, type Reservation } from './approval-admission.js';

const ctx = { caller: 'agent' as const, sessionId: 's', agentGroupId: 'g', messagingGroupId: 'm' };
const frame = { id: 'id', command: 'example', args: { a: 1, b: ['x', 'y'] } };
const hold = {
  session_id: 's',
  agent_group_id: null,
  status: 'pending' as const,
  expires_at: null,
  payload: JSON.stringify({ callerContext: ctx, frame }),
};

type Rows = Parameters<Reservation['admit']>[1];
function attempt(gate: ApprovalAdmission, caller = ctx, rows: Rows = []) {
  const slot = gate.reserve(caller, frame);
  if (typeof slot === 'string') throw new Error('Unexpected active reservation');
  try {
    return slot.admit(frame, rows);
  } finally {
    slot.release();
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('approval admission', () => {
  it('limits attempts over a rolling minute per session and across sibling sessions', () => {
    const gate = new ApprovalAdmission();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    for (const sessionId of ['a', 'b', 'c']) {
      const caller = { ...ctx, sessionId };
      for (let i = 0; i < 4; i++) expect(attempt(gate, caller)).toBe('ready');
      expect(attempt(gate, caller)).toBe('busy');
    }
    clock.mockReturnValue(59_999);
    expect(attempt(gate)).toBe('busy');
    expect(attempt(gate, { ...ctx, agentGroupId: 'other' })).toBe('ready');
    clock.mockReturnValue(60_000);
    expect(attempt(gate)).toBe('ready');
  });

  it('counts unresolved rows across sessions even when group is stored only in the payload', () => {
    const gate = new ApprovalAdmission();
    const rows = Array.from({ length: 12 }, (_, i) => {
      const sessionId = `other-${i}`;
      return {
        ...hold,
        session_id: sessionId,
        payload: JSON.stringify({ callerContext: { ...ctx, sessionId }, frame }),
      };
    });
    expect(attempt(gate, ctx, rows)).toBe('busy');
    expect(attempt(gate, ctx, rows.slice(1))).toBe('ready');
    expect(attempt(gate, { ...ctx, agentGroupId: 'other' }, rows)).toBe('ready');
  });

  it('counts awaiting reason but not terminal or expired rows, without changing deadlines', () => {
    const gate = new ApprovalAdmission();
    const row = { ...hold, status: 'awaiting_reason' as const };
    const rows = [row, row, row];
    expect(attempt(gate, ctx, [...rows, row])).toBe('busy');
    const expired = Object.freeze({ ...hold, expires_at: new Date(0).toISOString() });
    expect(attempt(gate, ctx, [...rows, expired, { ...hold, status: 'approved' }])).toBe('ready');
  });

  it('ignores correlation ID and key order but not caller context, command or argument values', () => {
    const gate = new ApprovalAdmission();
    const stored = (original: typeof frame) => ({
      ...hold,
      payload: JSON.stringify({ callerContext: ctx, frame: original }),
    });
    const duplicate = stored({ ...frame, id: 'original', args: { b: ['x', 'y'], a: 1 } });
    for (let i = 0; i < 6; i++) expect(attempt(gate, ctx, [duplicate])).toBe('duplicate');
    expect(attempt(gate, { ...ctx, messagingGroupId: 'different' }, [hold])).toBe('ready');
    expect(attempt(gate, ctx, [stored({ ...frame, command: 'different' })])).toBe('ready');
    expect(attempt(gate, ctx, [stored({ ...frame, args: { a: 1, b: ['y', 'x'] } })])).toBe('ready');
  });
});
