/**
 * Self-mod guard adapter: container self-modification runs when asked. What
 * stays is about whether it can run at all: install_packages needs a runtime
 * that can rebuild the image, add_mcp_server needs a public profile.
 */
import { getSessionDriver } from '../../drivers/index.js';
import { ALLOW, DENY, defineGuardedAction, type GuardInput } from '../../guard/index.js';
import { MCP_REFUSAL, reviewMcpServer } from './mcp-review.js';

function selfModDecide(label: string) {
  return (input: GuardInput) => {
    if (input.actor.kind !== 'agent') {
      return DENY(`${label} is a container-originated action.`);
    }
    return ALLOW('requested by the agent');
  };
}

const allowInstallPackages = selfModDecide('install_packages');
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
  decide({ actor, payload }) {
    if (actor.kind !== 'agent') return DENY('add_mcp_server is a container-originated action.');
    if (!reviewMcpServer(payload).payload) return DENY(MCP_REFUSAL);
    return ALLOW('requested by the agent');
  },
});
