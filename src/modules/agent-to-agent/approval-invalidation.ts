import { getDb } from '../../db/connection.js';

// Run inside the mutation transaction. An approved row may already be in a
// callback, but the guard still requires its live status before replay.
export async function expireUnauthorizedCreates(userId: string, groupId: string | null): Promise<void> {
  // Module cards historically only recorded session_id. Keep approvals where
  // a second role continuously covers the requesting group.
  await getDb().run(
    `UPDATE pending_approvals SET status = 'expired'
     WHERE action = 'create_agent' AND status IN ('pending', 'approved') AND approver_user_id = ?
       AND EXISTS (
         SELECT 1 FROM sessions s WHERE s.id = pending_approvals.session_id
           AND s.agent_group_id = COALESCE(?, s.agent_group_id)
           AND NOT EXISTS (
             SELECT 1 FROM user_roles r WHERE r.user_id = pending_approvals.approver_user_id
               AND ((r.role IN ('owner', 'admin') AND r.agent_group_id IS NULL)
                 OR (r.role = 'admin' AND r.agent_group_id = s.agent_group_id))
           )
       )`,
    userId,
    groupId,
  );
}

/** A single directed policy, or all policies touching a group during teardown. */
export async function expireMessageApprovals(groupId: string, targetId?: string): Promise<void> {
  const db = getDb();
  // The card's platform_id is the approver DM, not the message destination.
  // Decode only live gate requests; malformed payloads cannot authorize replay.
  const rows = await db.all<{ approval_id: string; payload: string }>(
    `SELECT approval_id, payload FROM pending_approvals
     WHERE action = 'a2a_message_gate' AND status IN ('pending', 'approved')`,
  );
  for (const row of rows) {
    let held: { sourceAgentGroupId?: unknown; platform_id?: unknown } | null;
    try {
      held = JSON.parse(row.payload);
    } catch (err) {
      if (err instanceof SyntaxError) continue;
      throw err;
    }
    const from = held?.sourceAgentGroupId;
    const to = held?.platform_id;
    const matches = targetId === undefined ? from === groupId || to === groupId : from === groupId && to === targetId;
    if (matches) {
      await db.run(
        `UPDATE pending_approvals SET status = 'expired'
         WHERE approval_id = ? AND action = 'a2a_message_gate' AND status IN ('pending', 'approved')`,
        row.approval_id,
      );
    }
  }
}
