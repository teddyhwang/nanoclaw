/**
 * Agent-to-agent guard adapter — the module's catalog entries, composed at
 * the module edge (imported by ./index.ts).
 *
 * agents.create — the cli_scope branch moved verbatim out of
 * create-agent.ts: `global` scope creates directly (create_agent is the
 * intended primitive for trusted owner agent groups); anything else — the
 * default `group` scope, and unknown/missing config, fail-closed — holds for
 * the requesting group's admin chain.
 *
 * a2a.send — the decision moved verbatim out of routeAgentMessage, in its
 * original check order: a missing destination row denies; a missing target
 * group denies; self-sends allow without a destination row; an
 * agent_message_policies row for the (from, to) pair holds for the row's
 * named approver. The ghost-policy edge (policy row with no destination row)
 * denies — the destination check precedes the policy check, exactly today's
 * outcome. Policy rows can only tighten (hold), never allow: absence of a
 * row falls through to the structural checks.
 */
import type { PendingApproval } from '../../types.js';
import { hasAdminPrivilege } from '../permissions/db/user-roles.js';
import { getPendingApproval } from '../../db/sessions.js';
import { getAgentGroup } from '../../db/agent-groups.js';
import { getContainerConfig } from '../../db/container-configs.js';
import { ALLOW, DENY, HOLD, defineGuardedAction } from '../../guard/index.js';
import { hasDestination } from './db/agent-destinations.js';
import { getMessagePolicy } from './db/agent-message-policies.js';

/**
 * pending_approvals action string for held a2a messages. Lives here (not in
 * agent-route.ts) so agent-route can import this adapter — loading the
 * consult site guarantees its catalog entry is registered — without a cycle.
 */
export const A2A_MESSAGE_GATE_ACTION = 'a2a_message_gate';

// The callback can carry the pre-transition row. Require the database's
// approved state and compare the stored request before consuming authority.
async function currentApprover(grant: PendingApproval, sessionId?: string): Promise<string | null> {
  const live = await getPendingApproval(grant.approval_id);
  if (
    !sessionId ||
    !live ||
    live.status !== 'approved' ||
    live.session_id !== sessionId ||
    live.action !== grant.action ||
    live.payload !== grant.payload ||
    !live.approver_user_id ||
    live.approver_user_id !== grant.approver_user_id
  )
    return null;
  const age = Date.now() - Date.parse(live.created_at);
  return age >= 0 && age <= 15 * 60_000 ? live.approver_user_id : null;
}

export const agentsCreate = defineGuardedAction({
  action: 'agents.create',
  grantActionName: 'create_agent',
  // Bind a create_agent grant to the name AND template that were approved, so
  // an approval for one never covers a request built from another.
  grantCoversRequest: (grant, input) => {
    try {
      const approved = JSON.parse(grant.payload) as { name?: string; template?: string; instructions?: string };
      if ((approved.instructions ?? null) !== (input.payload.instructions ?? null)) return false;
      return approved.name === input.payload.name && (approved.template ?? null) === (input.payload.template ?? null);
    } catch {
      return false;
    }
  },
  decide: async (input) => {
    if (input.actor.kind !== 'agent') return DENY('create_agent is a container-originated action.');
    const cliScope = (await getContainerConfig(input.actor.agentGroupId))?.cli_scope ?? 'group';
    if (input.grant) {
      // Read the grant last so invalidation during role lookup is visible.
      const approver = input.grant.approver_user_id;
      if (
        !approver ||
        !(await hasAdminPrivilege(approver, input.actor.agentGroupId)) ||
        (await currentApprover(input.grant, input.actor.sessionId)) !== approver
      )
        return DENY('Agent creation needs a current administrator approval');
      // Even a scope upgrade cannot make a mismatched replay valid.
      return HOLD('Check the approved creation request', approver);
    }
    if (cliScope === 'global') {
      // Trusted owner agent group — an approval tap on every sub-agent spawn
      // would be needless friction.
      return ALLOW('trusted global-scope agent group');
    }
    // The realistic prompt-injection victim (default `group` scope) — and any
    // unknown config value, fail-closed — requires an admin before any
    // central-DB write.
    return HOLD('agent-initiated create_agent requires admin approval');
  },
});

export const a2aSend = defineGuardedAction({
  action: 'a2a.send',
  grantActionName: A2A_MESSAGE_GATE_ACTION,
  // A target alone is not approval of a different body or reply route.
  grantCoversRequest: (grant, input) => {
    try {
      const held = JSON.parse(grant.payload) as Record<string, unknown>;
      return (
        held.platform_id === input.resource?.to &&
        held.id === input.payload.id &&
        held.content === input.payload.content &&
        (held.in_reply_to ?? null) === (input.payload.in_reply_to ?? null)
      );
    } catch {
      return false;
    }
  },
  decide: async (input) => {
    if (input.actor.kind !== 'agent') return DENY('agent-to-agent send requires an agent actor');
    const from = input.actor.agentGroupId;
    const to = input.resource?.to ?? '';
    const isSelf = to === from;
    if (!isSelf && !(await hasDestination(from, 'agent', to))) {
      return DENY(`unauthorized agent-to-agent: ${from} has no destination for ${to}`);
    }
    if (!(await getAgentGroup(to))) {
      return DENY(`target agent group ${to} not found for message ${String(input.payload.id)}`);
    }
    if (isSelf && !input.grant) return ALLOW('self-send');
    const policy = await getMessagePolicy(from, to);
    if (input.grant) {
      if (isSelf || !policy || (await currentApprover(input.grant, input.actor.sessionId)) !== policy.approver)
        return DENY('invalid or mismatched grant');
      const held = JSON.parse(input.grant.payload);
      if (held.sourceAgentGroupId !== from || held.policyVersion !== policy.created_at)
        return DENY('message policy changed');
    }
    if (policy) {
      return HOLD(`a2a message policy ${from}→${to} holds for ${policy.approver}`, policy.approver);
    }
    return ALLOW('destination grant exists');
  },
});
