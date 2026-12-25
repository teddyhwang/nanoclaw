/**
 * Who to send a plain notice to (owner, global admin, scoped admin), and how
 * to tell an agent something.
 */
import { getSession } from '../../db/sessions.js';
import { requestWake } from '../../request-wake.js';
import { writeSessionMessage } from '../../session-manager.js';
import type { MessagingGroup, Session } from '../../types.js';
import { getAdminsOfAgentGroup, getGlobalAdmins, getOwners } from '../permissions/db/user-roles.js';
import { ensureUserDm } from '../permissions/user-dm.js';

// ── Approver picking ──

/**
 * Ordered list of user IDs eligible to approve an action for the given agent
 * group. Preference: admins @ that group → global admins → owners.
 */
export async function pickApprover(agentGroupId: string | null): Promise<string[]> {
  const approvers: string[] = [];
  const seen = new Set<string>();
  const add = (id: string): void => {
    if (!seen.has(id)) {
      seen.add(id);
      approvers.push(id);
    }
  };

  if (agentGroupId) {
    for (const r of await getAdminsOfAgentGroup(agentGroupId)) add(r.user_id);
  }
  for (const r of await getGlobalAdmins()) add(r.user_id);
  for (const r of await getOwners()) add(r.user_id);

  return approvers;
}

/**
 * Walk the approver list and return the first (approverId, messagingGroup)
 * pair we can actually deliver to. Returns null if nobody is reachable.
 *
 * Tie-break: prefer approvers reachable on the same channel kind as the
 * origin; else first in list. A same-channel origin resolves through its
 * exact adapter instance.
 */
export async function pickApprovalDelivery(
  approvers: string[],
  originChannelType: string,
  originInstance?: string,
): Promise<{ userId: string; messagingGroup: MessagingGroup } | null> {
  for await (const candidate of approvalDeliveryCandidates(approvers, originChannelType, originInstance)) {
    return candidate;
  }
  return null;
}

/**
 * Every resolvable (approver, DM) pair in `pickApprovalDelivery`'s order,
 * lazily: a caller that must confirm delivery moves on to the next pair when
 * a send fails (e.g. no bot has a DM with that approver) without resolving
 * DMs for approvers it never needs.
 */
export async function* approvalDeliveryCandidates(
  approvers: string[],
  originChannelType: string,
  originInstance?: string,
): AsyncGenerator<{ userId: string; messagingGroup: MessagingGroup }> {
  if (originChannelType) {
    for (const userId of approvers) {
      if (channelTypeOf(userId) !== originChannelType) continue;
      const mg = await ensureUserDm(userId, originInstance === undefined ? undefined : { instance: originInstance });
      if (mg) yield { userId, messagingGroup: mg };
    }
  }
  for (const userId of approvers) {
    if (originChannelType && channelTypeOf(userId) === originChannelType) continue;
    const mg = await ensureUserDm(userId);
    if (mg) yield { userId, messagingGroup: mg };
  }
}

function channelTypeOf(userId: string): string {
  const idx = userId.indexOf(':');
  return idx < 0 ? '' : userId.slice(0, idx);
}

/** Send a system chat to the agent's session. */
export async function notifyAgent(session: Session, text: string): Promise<void> {
  await writeSessionMessage(session.agent_group_id, session.id, {
    id: `sys-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    kind: 'chat',
    timestamp: new Date().toISOString(),
    platformId: session.agent_group_id,
    channelType: 'agent',
    threadId: null,
    content: JSON.stringify({ text, sender: 'system', senderId: 'system' }),
  });
  const fresh = await getSession(session.id);
  if (fresh) await requestWake(fresh, 'inbound-message');
}
