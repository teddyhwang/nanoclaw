/**
 * Validation + hold-request builders for agent-initiated self-modification.
 *
 * Two actions the container can write into messages_out (via the self-mod
 * MCP tools): install_packages, add_mcp_server. The delivery registry wraps
 * each one with the guard (see ./guard.ts — eligible requests held from the
 * container path): validation here runs as the wrapper's precheck, and the
 * hold builders create the approval card when the guard holds. On approve,
 * the continuation re-enters the wrapped action and ./apply.ts runs.
 *
 * Host-side sanitization for install_packages is defense-in-depth — the MCP
 * tool validates first. Both layers matter: the DB row carries the payload
 * verbatim through to shell exec on apply.
 */
import { mcpServerPluginOwner } from '../../container-config.js';
import { getAgentGroup } from '../../db/agent-groups.js';
import { getContainerConfig } from '../../db/container-configs.js';
import { log } from '../../log.js';
import type { Session } from '../../types.js';
import { notifyAgent } from '../approvals/index.js';
import { reviewMcpServer } from './mcp-review.js';

export { SECRET_ENV_KEY_RE, SECRET_VALUE_RE } from './mcp-review.js';

export async function validateInstallPackages(content: Record<string, unknown>, session: Session): Promise<boolean> {
  const agentGroup = await getAgentGroup(session.agent_group_id);
  if (!agentGroup) {
    await notifyAgent(session, 'install_packages failed: agent group not found.');
    return false;
  }

  const apt = (content.apt as string[]) || [];
  const npm = (content.npm as string[]) || [];

  const APT_RE = /^[a-z0-9][a-z0-9._+-]*$/;
  const NPM_RE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
  const MAX_PACKAGES = 20;
  if (apt.length + npm.length === 0) {
    await notifyAgent(session, 'install_packages failed: at least one apt or npm package is required.');
    return false;
  }
  if (apt.length + npm.length > MAX_PACKAGES) {
    await notifyAgent(session, `install_packages failed: max ${MAX_PACKAGES} packages per request.`);
    return false;
  }
  const invalidApt = apt.find((p) => !APT_RE.test(p));
  if (invalidApt) {
    await notifyAgent(session, `install_packages failed: invalid apt package name "${invalidApt}".`);
    log.warn('install_packages: invalid apt package rejected', { pkg: invalidApt });
    return false;
  }
  const invalidNpm = npm.find((p) => !NPM_RE.test(p));
  if (invalidNpm) {
    await notifyAgent(session, `install_packages failed: invalid npm package name "${invalidNpm}".`);
    log.warn('install_packages: invalid npm package rejected', { pkg: invalidNpm });
    return false;
  }
  return true;
}

async function prepareMcpRequest(content: Record<string, unknown>, session: Session) {
  const agentGroup = await getAgentGroup(session.agent_group_id);
  if (!agentGroup) {
    await notifyAgent(session, 'add_mcp_server failed: agent group not found.');
    return;
  }
  const review = reviewMcpServer(content);
  if (!review.payload) {
    await notifyAgent(session, `add_mcp_server failed: ${review.error}`);
    return;
  }
  const serverName = review.payload.name;

  // Plugin-owned servers are template content: reject early — the only sanctioned change path is updating the plugin and
  // re-stamping (apply.ts re-checks in case a restamp races).
  const configRow = await getContainerConfig(agentGroup.id);
  const existing = configRow ? (JSON.parse(configRow.mcp_servers) as Record<string, unknown>)[serverName] : undefined;
  const owner = mcpServerPluginOwner(existing);
  if (owner) {
    await notifyAgent(
      session,
      'add_mcp_server failed: server is owned by a plugin. ' +
        'Plugin servers can only be changed by updating the plugin and re-stamping (ncl groups create --template <ref> --yes).',
    );
    return;
  }
  return { agentGroup, payload: review.payload };
}

export async function validateAddMcpServer(content: Record<string, unknown>, session: Session): Promise<boolean> {
  return Boolean(await prepareMcpRequest(content, session));
}
