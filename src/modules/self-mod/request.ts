/**
 * Validation + hold-request builders for agent-initiated self-modification.
 *
 * Two actions the container can write into messages_out (via the self-mod
 * MCP tools): install_packages, add_mcp_server. The delivery registry wraps
 * each one with the guard (see ./guard.ts — unconditional hold from the
 * container path): validation here runs as the wrapper's precheck, and the
 * hold builders create the approval card when the guard holds. On approve,
 * the continuation re-enters the wrapped action and ./apply.ts runs.
 *
 * Host-side sanitization for install_packages is defense-in-depth — the MCP
 * tool validates first. Both layers matter: the DB row carries the payload
 * verbatim through to shell exec on apply.
 */
import { quoteForCard } from '../../card-text.js';
import { mcpServerPluginOwner } from '../../container-config.js';
import { getAgentGroup } from '../../db/agent-groups.js';
import { getContainerConfig } from '../../db/container-configs.js';
import { log } from '../../log.js';
import type { Session } from '../../types.js';
import { notifyAgent, requestApproval } from '../approvals/index.js';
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

export async function requestInstallPackagesHold(content: Record<string, unknown>, session: Session): Promise<void> {
  const agentGroup = await getAgentGroup(session.agent_group_id);
  if (!agentGroup) return;
  const apt = (content.apt as string[]) || [];
  const npm = (content.npm as string[]) || [];
  const reason = (content.reason as string) || '';

  const packageList = [...apt.map((p) => `apt: ${p}`), ...npm.map((p) => `npm: ${p}`)].join(', ');
  await requestApproval({
    session,
    agentName: agentGroup.name,
    action: 'install_packages',
    payload: { apt, npm, reason },
    title: 'Install Packages Request',
    question: `Agent ${quoteForCard(agentGroup.name)} is attempting to install a package + rebuild container:\n${packageList}${reason ? `\nReason: ${quoteForCard(reason)}` : ''}`,
  });
}

const MCP_APPROVAL_CARD_MAX_BYTES = 1500;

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

  // Plugin-owned servers are template content: reject before an approval round
  // is spent — the only sanctioned change path is updating the plugin and
  // re-stamping (apply.ts re-checks in case an approval races a restamp).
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
  return { agentGroup, ...review };
}

export async function validateAddMcpServer(content: Record<string, unknown>, session: Session): Promise<boolean> {
  return Boolean(await prepareMcpRequest(content, session));
}

export async function requestAddMcpServerHold(content: Record<string, unknown>, session: Session): Promise<void> {
  const prepared = await prepareMcpRequest(content, session);
  if (!prepared) return;
  const { agentGroup, payload, lines } = prepared;

  // JSON-encode each field (exact boundaries, embedded newlines render as
  // visible \n escapes), escape invisibles/backticks, and wrap the payload
  // in a code fence — no payload content can add lines to the card, spoof
  // another field, or break out of the fence.
  const question =
    `Agent ${quoteForCard(agentGroup.name)} is attempting to add a new MCP server:\n` +
    '```\n' +
    lines.join('\n') +
    '\n' +
    '```';
  if (Buffer.byteLength(question, 'utf8') > MCP_APPROVAL_CARD_MAX_BYTES) {
    await notifyAgent(
      session,
      `add_mcp_server failed: rendered approval card exceeds ${MCP_APPROVAL_CARD_MAX_BYTES} bytes — trim the MCP configuration.`,
    );
    return;
  }
  await requestApproval({
    session,
    agentName: agentGroup.name,
    action: 'add_mcp_server',
    payload,
    title: 'Add MCP Request',
    question,
  });
}
