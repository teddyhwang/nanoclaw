/**
 * Agent-to-agent guard adapter: the module's catalog entries (imported by
 * ./index.ts). create_agent runs when asked. a2a.send checks access: a missing
 * destination row or target group denies; self-sends need no row.
 */
import { getAgentGroup } from '../../db/agent-groups.js';
import { ALLOW, DENY, defineGuardedAction } from '../../guard/index.js';
import { hasDestination } from './db/agent-destinations.js';

export const agentsCreate = defineGuardedAction({
  action: 'agents.create',
  decide: (input) =>
    input.actor.kind === 'agent'
      ? ALLOW('requested by the agent')
      : DENY('create_agent is a container-originated action.'),
});

export const a2aSend = defineGuardedAction({
  action: 'a2a.send',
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
    if (isSelf) return ALLOW('self-send');
    return ALLOW('destination grant exists');
  },
});
