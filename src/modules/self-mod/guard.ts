/**
 * Self-mod guard adapter: container self-modification runs, with no approval
 * card, when a verified owner or admin of the agent is behind the turn.
 * install_packages also needs a runtime that can rebuild the image, and
 * add_mcp_server a public profile.
 */
import { getSessionDriver } from '../../drivers/index.js';
import { ALLOW, DENY, defineGuardedAction, type GuardInput } from '../../guard/index.js';
import { OWNER_ONLY, requesterHasAdminPrivilege } from '../permissions/turn-requester.js';
import { MCP_REFUSAL, reviewMcpServer } from './mcp-review.js';

function selfModDecide(label: string) {
  return async (input: GuardInput) => {
    if (input.actor.kind !== 'agent') {
      return DENY(`${label} is a container-originated action.`);
    }
    if (!(await requesterHasAdminPrivilege(input.actor.agentGroupId, input.actor.sessionId))) return DENY(OWNER_ONLY);
    return ALLOW('requested by an owner or admin');
  };
}

const allowInstallPackages = selfModDecide('install_packages');
const allowAddMcpServer = selfModDecide('add_mcp_server');
export const selfModInstallPackages = defineGuardedAction({
  action: 'self_mod.install_packages',
  decide: (input) => {
    // The capability gate runs first: a deny for "this runtime cannot do it"
    // comes first. Gate on capabilities(), never on kind (drivers/index.ts).
    if (!getSessionDriver().capabilities().imageBuild) {
      return DENY(
        "install_packages needs an image rebuild and the session runtime does not declare the 'imageBuild' " +
          'capability — packages cannot be installed on this runtime (image changes are built and imported out of band)',
      );
    }
    return allowInstallPackages(input);
  },
});

export const selfModAddMcpServer = defineGuardedAction({
  action: 'self_mod.add_mcp_server',
  decide(input) {
    if (input.actor.kind === 'agent' && !reviewMcpServer(input.payload).payload) return DENY(MCP_REFUSAL);
    return allowAddMcpServer(input);
  },
});
