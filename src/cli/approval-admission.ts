import { isDeepStrictEqual } from 'node:util';

import type { PendingApproval } from '../types.js';
import type { CallerContext, RequestFrame } from './frame.js';

type Agent = Extract<CallerContext, { caller: 'agent' }>;
type Hold = Pick<PendingApproval, 'session_id' | 'agent_group_id' | 'status' | 'expires_at' | 'payload'>;
type Attempt = { sessionId: string; at: number };
export type Reservation = {
  release(): void;
  admit(frame: RequestFrame, rows: Hold[]): 'duplicate' | 'busy' | 'ready';
};

const WINDOW_MS = 60_000;
const SESSION_LIMIT = 4;
const GROUP_LIMIT = 12;

// Correlation IDs are not part of the action. Never return a row, grant or
// execution result to a duplicate, or update the original hold's deadline.
function sameAction(a: RequestFrame, b: RequestFrame | undefined): boolean {
  return a.command === b?.command && isDeepStrictEqual(a.args, b.args);
}

function outstanding(ctx: Agent, req: RequestFrame, rows: Hold[]): 'duplicate' | 'busy' | 'ready' {
  let session = 0;
  let group = 0;
  const now = Date.now();
  for (const row of rows) {
    if (row.status !== 'pending' && row.status !== 'awaiting_reason') continue;
    if (row.expires_at && Date.parse(row.expires_at) <= now) continue;
    let payload: { callerContext?: Agent; frame?: RequestFrame } | null;
    try {
      payload = JSON.parse(row.payload);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      // A malformed row still counts against any known session/group.
      payload = null;
    }
    // Module approvals may store the group only in the original caller context.
    const caller = payload?.callerContext;
    const own = row.session_id === ctx.sessionId;
    if (own || (row.agent_group_id ?? caller?.agentGroupId) === ctx.agentGroupId) group++;
    if (!own) continue;
    session++;
    if (row.status === 'pending' && isDeepStrictEqual(ctx, caller) && sameAction(req, payload?.frame)) {
      return 'duplicate';
    }
  }
  return session >= SESSION_LIMIT || group >= GROUP_LIMIT ? 'busy' : 'ready';
}

/** Single host: serialize each group's store check through card creation. */
export class ApprovalAdmission {
  private active = new Map<string, { ctx: Agent; req: RequestFrame }>();
  private attempts = new Map<string, Attempt[]>();

  reserve(ctx: Agent, req: RequestFrame): Reservation | 'duplicate' | 'busy' {
    const group = ctx.agentGroupId;
    const current = this.active.get(group);
    if (current) {
      return isDeepStrictEqual(ctx, current.ctx) && sameAction(req, current.req) ? 'duplicate' : 'busy';
    }
    this.active.set(group, { ctx, req });
    return {
      release: () => this.active.delete(group),
      admit: (frame: RequestFrame, rows: Hold[]) => {
        const status = outstanding(ctx, frame, rows);
        if (status !== 'ready') return status;

        // Charge attempts (even failed delivery), not denials, help or duplicates.
        const at = performance.now();
        const cutoff = at - WINDOW_MS;
        for (const [key, history] of this.attempts) {
          if (history[history.length - 1].at <= cutoff) this.attempts.delete(key);
        }
        const recent = (this.attempts.get(group) ?? []).filter((entry) => entry.at > cutoff);
        const session = recent.filter((entry) => entry.sessionId === ctx.sessionId);
        if (recent.length >= GROUP_LIMIT || session.length >= SESSION_LIMIT) return 'busy';
        recent.push({ sessionId: ctx.sessionId, at });
        this.attempts.set(group, recent);
        return 'ready';
      },
    };
  }
}
