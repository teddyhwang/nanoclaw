/**
 * Who is behind the running turn, for actions only an owner or admin may ask
 * for. The host supplies the verified person's linked sender ids from its own
 * turn record (a scheduled task counts as its verified owner). Nothing from
 * agent or message text is read. No host resolver means nobody is verified.
 */
import { getDb } from '../../db/connection.js';
import { hasAdminPrivilege } from './db/user-roles.js';

export type TurnRequesterResolver = (session: { agentGroupId: string; sessionId: string }) => readonly string[];

let resolver: TurnRequesterResolver | null = null;

export function setTurnRequesterResolver(fn: TurnRequesterResolver | null): void {
  resolver = fn;
}

export const OWNER_ONLY =
  'only an owner or admin of this agent can ask for this, and this request is not verified as coming from one. ' +
  'Nothing was changed. Tell the person that plainly and do not retry.';

export async function requesterHasAdminPrivilege(agentGroupId: string, sessionId?: string): Promise<boolean> {
  const ids = new Set(sessionId ? resolver?.({ agentGroupId, sessionId }) : []);
  if (!ids.size) return false;
  const rows = await getDb().all<{ user_id: string }>('SELECT DISTINCT user_id FROM user_roles');
  for (const { user_id } of rows) {
    // Role ids are "<channel>:<sender>"; the host links the bare sender id.
    if (!ids.has(user_id) && !ids.has(user_id.slice(user_id.indexOf(':') + 1))) continue;
    if (await hasAdminPrivilege(user_id, agentGroupId)) return true;
  }
  return false;
}
