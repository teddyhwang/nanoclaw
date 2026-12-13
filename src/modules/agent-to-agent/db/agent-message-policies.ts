/** Per-message approval policies for agent-to-agent connections; no row = free flow. */
import type { AgentMessagePolicy } from '../../../types.js';
import { getDb } from '../../../db/connection.js';
import { expireMessageApprovals } from '../approval-invalidation.js';

export async function getMessagePolicy(
  fromAgentGroupId: string,
  toAgentGroupId: string,
): Promise<AgentMessagePolicy | undefined> {
  return getDb().get<AgentMessagePolicy>(
    'SELECT * FROM agent_message_policies WHERE from_agent_group_id = ? AND to_agent_group_id = ?',
    fromAgentGroupId,
    toAgentGroupId,
  );
}

export async function setMessagePolicy(
  fromAgentGroupId: string,
  toAgentGroupId: string,
  approver: string,
  createdAt: string,
): Promise<void> {
  const db = getDb();
  await db.transaction(async () => {
    await db.run(
      `INSERT INTO agent_message_policies (from_agent_group_id, to_agent_group_id, approver, created_at)
       VALUES (@from_agent_group_id, @to_agent_group_id, @approver, @created_at)
       ON CONFLICT (from_agent_group_id, to_agent_group_id) DO UPDATE SET approver = excluded.approver,
         created_at = CASE WHEN excluded.created_at > agent_message_policies.created_at THEN excluded.created_at
           ELSE strftime('%Y-%m-%dT%H:%M:%fZ', agent_message_policies.created_at, '+0.001 seconds') END`,
      { from_agent_group_id: fromAgentGroupId, to_agent_group_id: toAgentGroupId, approver, created_at: createdAt },
    );
    await expireMessageApprovals(fromAgentGroupId, toAgentGroupId);
  });
}

export async function removeMessagePolicy(fromAgentGroupId: string, toAgentGroupId: string): Promise<boolean> {
  const db = getDb();
  return db.transaction(async () => {
    const info = await db.run(
      'DELETE FROM agent_message_policies WHERE from_agent_group_id = ? AND to_agent_group_id = ?',
      fromAgentGroupId,
      toAgentGroupId,
    );
    if (info.changes) await expireMessageApprovals(fromAgentGroupId, toAgentGroupId);
    return info.changes > 0;
  });
}

/** Delete every policy touching this agent group, so none outlives its connection. */
export async function deletePoliciesTouching(agentGroupId: string): Promise<void> {
  const db = getDb();
  await db.transaction(async () => {
    await db.run(
      'DELETE FROM agent_message_policies WHERE from_agent_group_id = ? OR to_agent_group_id = ?',
      agentGroupId,
      agentGroupId,
    );
    await expireMessageApprovals(agentGroupId);
  });
}
