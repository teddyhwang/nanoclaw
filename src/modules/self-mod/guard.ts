/**
 * Self-mod guard adapter — the module's catalog entries, composed at the
 * module edge (imported by ./index.ts).
 *
 * From the container path, eligible self-modification is held for the agent group's
 * admin chain. (The equivalent host-side mutations — `ncl groups config
 * add-package` etc. — are separate catalog actions derived from the command
 * registry.)
 *
 * One capability gate on top: install_packages ends in an image rebuild
 * (./apply.ts calls buildAgentGroupImage), so on a session runtime that
 * declares `imageBuild: false` it is DENIED at request time — before any
 * card is minted — so an admin is never asked to approve something that
 * cannot happen. And because decide re-runs on every consult and a grant
 * satisfies a hold but NEVER a deny, an approval issued while the install
 * ran on Docker cannot execute after a switch to a driver without
 * imageBuild. add_mcp_server instead requires a public profile and exact preview.
 */
import { isDeepStrictEqual } from 'node:util';

import { getAgentGroup } from '../../db/agent-groups.js';
import { getPendingApproval } from '../../db/sessions.js';
import { DELIVERY_MESSAGE_ID_KEY } from '../../delivery-guard.js';
import { getSessionDriver } from '../../drivers/index.js';
import { DENY, HOLD, defineGuardedAction, type GuardInput } from '../../guard/index.js';
import { MCP_REFUSAL, mcpQuestion, reviewMcpServer } from './mcp-review.js';

function selfModDecide(label: string) {
  return (input: GuardInput) => {
    if (input.actor.kind !== 'agent') {
      return DENY(`${label} is a container-originated action.`);
    }
    return HOLD(`${label} always requires admin approval from the container path`);
  };
}

const holdInstallPackages = selfModDecide('install_packages');

export const selfModInstallPackages = defineGuardedAction({
  action: 'self_mod.install_packages',
  grantActionName: 'install_packages',
  decide: (input) => {
    // The capability gate runs first: a deny for "this runtime cannot do it"
    // must win over a hold even for a request that would otherwise card an
    // admin. Gate on capabilities(), never on kind (drivers/index.ts).
    if (!getSessionDriver().capabilities().imageBuild) {
      return DENY(
        "install_packages needs an image rebuild and the session runtime does not declare the 'imageBuild' " +
          'capability — packages cannot be installed on this runtime (image changes are built and imported out of band)',
      );
    }
    return holdInstallPackages(input);
  },
});

export const selfModAddMcpServer = defineGuardedAction({
  action: 'self_mod.add_mcp_server',
  grantActionName: 'add_mcp_server',
  async decide({ actor, payload, grant }) {
    if (actor.kind !== 'agent') return DENY('add_mcp_server is a container-originated action.');
    const review = reviewMcpServer(payload);
    if (!review.payload) return DENY(MCP_REFUSAL);
    if (grant) {
      // The approval handler holds the pre-CAS snapshot. Require the live
      // approved row, the complete preview, and the exact canonical payload.
      if (!actor.sessionId || grant.session_id !== actor.sessionId || !isDeepStrictEqual(payload, review.payload)) {
        return DENY(MCP_REFUSAL);
      }
      const live = await getPendingApproval(grant.approval_id);
      if (
        live?.status !== 'approved' ||
        live.session_id !== actor.sessionId ||
        live.action !== 'add_mcp_server' ||
        grant.action !== live.action ||
        live.payload !== grant.payload ||
        live.question !== grant.question
      ) {
        return DENY(MCP_REFUSAL);
      }
      const group = await getAgentGroup(actor.agentGroupId);
      if (!group || !live.question || live.question !== mcpQuestion(group.name, review.lines)) return DENY(MCP_REFUSAL);
      // Only requestApproval's host-generated delivery context may be extra.
      let messageId: unknown;
      try {
        messageId = JSON.parse(live.payload)?.[DELIVERY_MESSAGE_ID_KEY];
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err;
        return DENY(MCP_REFUSAL);
      }
      const expected =
        typeof messageId === 'string' && messageId
          ? { ...review.payload, [DELIVERY_MESSAGE_ID_KEY]: messageId }
          : review.payload;
      if (live.payload !== JSON.stringify(expected)) return DENY(MCP_REFUSAL);
    }
    return HOLD('add_mcp_server requires admin approval');
  },
});
