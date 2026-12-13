import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';

import { CONTAINER_PLUGINS_DIR, mcpServerPluginOwner } from '../container-config.js';
import { DATA_DIR, TIMEZONE } from '../config.js';
import { createAgentGroup, getAgentGroupByFolder } from '../db/agent-groups.js';
import {
  ensureContainerConfig,
  getContainerConfig,
  updateContainerConfigJson,
  updateContainerConfigScalars,
} from '../db/container-configs.js';
import type { McpServerConfig } from '../container-config.js';
import { isValidTimezone } from '../timezone.js';
import { resolveGroupDir } from '../engine/paths.js';
import { assertValidGroupFolder, groupFolderExistsOnDisk } from '../group-folder.js';
import { stageGroupPersona } from '../group-persona.js';
import { log } from '../log.js';
import { normalizeName } from '../modules/agent-to-agent/db/agent-destinations.js';
import { createScheduledTask } from '../modules/scheduling/create.js';
import type { AgentGroup, ContainerConfigRow } from '../types.js';
import { resolveLocalTemplate } from './local-dir.js';
import { pluginDataCwdSubpaths } from './mcp.js';
import { prepareTemplateTasks } from './tasks.js';
import { parseTemplate } from './parse.js';
import { copyPluginDir } from './plugin-dir.js';

export interface CreateAgentOptions {
  name?: string;
  /** IANA timezone for the new group; template task schedules fire in it. Omit to follow the install default. */
  timezone?: string;
  /** Provider for the new group (a sub-agent takes its creator's). Omit for the install default. */
  provider?: string;
}

export interface CreateAgentResult {
  group: AgentGroup;
  /** Named skip/ignore notices from the plugin reader — surface these to the caller. */
  report: string[];
}

/** Group-private skills overlay — where plugin skills are discovered and executed from. */
export function groupSkillsOverlayDir(agentGroupId: string): string {
  return path.join(DATA_DIR, 'v2-sessions', agentGroupId, '.claude-shared', 'skills');
}

/**
 * Mark a template's servers as plugin-owned: the `plugin` ownership marker on
 * every server, plus the container-side `pluginRoot` on stdio servers so the
 * agent-runner can expand ${PLUGIN_ROOT}/${PLUGIN_DATA} and inject both env
 * vars. A stdio server that omits `cwd` gets `${PLUGIN_ROOT}` here — the spec
 * default (§7.2.1: the plugin root MUST be the working directory) materialized
 * once at stamp time so every provider's config writer sees an explicit value.
 * All values are container paths — a host path never leaks into config.
 */
export function markPluginServers(
  servers: Record<string, McpServerConfig>,
  pluginName: string,
): Record<string, McpServerConfig> {
  const pluginRoot = `${CONTAINER_PLUGINS_DIR}/${pluginName}`;
  return Object.fromEntries(
    Object.entries(servers).map(([serverName, server]) => [
      serverName,
      server.type === 'http'
        ? { ...server, plugin: pluginName }
        : { cwd: '${PLUGIN_ROOT}', ...server, plugin: pluginName, pluginRoot },
    ]),
  );
}

/** Replace only this plugin's slice, using the same snapshot as the stamp plan.
 * A manual or foreign server wins a name collision, including on first stamp. */
export async function stampPluginServers(
  prior: ContainerConfigRow,
  pluginName: string,
  servers: Record<string, McpServerConfig>,
): Promise<void> {
  const existing = JSON.parse(prior.mcp_servers) as Record<string, McpServerConfig>;
  if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
    throw new Error('Invalid stored MCP configuration');
  }
  const retained = Object.entries(existing).filter(([, server]) => mcpServerPluginOwner(server) !== pluginName);
  const next = { ...markPluginServers(servers, pluginName), ...Object.fromEntries(retained) };
  await updateContainerConfigJson(prior.agent_group_id, 'mcp_servers', next, prior);
}

/**
 * The folder a stamp named `name` takes: its normalized name, or that plus
 * -<8 hex> when taken. Throws, saying why, when it can't be a group folder;
 * create_agent also runs it after approval, before the fetch. Never before
 * approval: whether another group holds a folder is not a confined agent's to learn.
 */
export async function templateFolder(name: string, id?: string): Promise<string> {
  const base = normalizeName(name);
  assertValidGroupFolder(base);
  // Given the new group's id, also probe the same workspace-aware lookup the
  // container runner mounts from, so a collision in a hook-resolved folder is seen too.
  const occupied =
    groupFolderExistsOnDisk(base) || (id !== undefined && fs.existsSync(resolveGroupDir({ id, folder: base })));
  // A group made by setup or a migration has its row before its folder (made at first spawn).
  if (!occupied && !(await getAgentGroupByFolder(base))) return base;
  const folder = `${base}-${randomUUID().slice(0, 8)}`;
  assertValidGroupFolder(folder, base);
  return folder;
}

/**
 * Stamp a self-contained agent group from a LOCAL plugin ref under
 * TEMPLATES_DIR. The plugin carries skills and MCP servers (portable Agent
 * Plugins surface) plus the optional NanoClaw extension (persona, context
 * extras, paused recurring tasks), but nothing else (no policy, packages, or
 * provider).
 *
 * The template persona is written to the provider-neutral `instructions.prepend.md`
 * (see src/group-persona.ts). Each provider's project-doc composer inlines it at
 * the TOP of the doc it generates every spawn, so the persona is system-prompt
 * tier regardless of which provider the group ends up running. Because the file
 * is provider-agnostic, placement needs no provider knowledge at stamp time (the
 * provider is DB-resolved later, at first spawn).
 *
 * Security invariant: plugin content is data on the host and code only in the
 * container. Everything copied out of the plugin goes through the hardened
 * copier; nothing in the plugin is ever executed host-side.
 *
 * Returns the created group + the reader's report; the caller wires the group
 * to a channel as usual.
 */
export async function createAgentFromTemplate(ref: string, opts?: CreateAgentOptions): Promise<CreateAgentResult> {
  const dir = resolveLocalTemplate(ref);
  const tpl = parseTemplate(dir);
  // The group doesn't exist yet, so resolveGroupTimezone can't apply — the
  // effective timezone is derived from the option here and stamped onto the
  // config row below, BEFORE tasks are created, so a template task's first
  // run and its later re-arms agree on the same zone.
  const timezone = opts?.timezone && isValidTimezone(opts.timezone) ? opts.timezone : undefined;
  const tasks = prepareTemplateTasks(tpl.tasks, timezone ?? TIMEZONE);

  const id = `ag-${randomUUID()}`;
  // Display-name fallback chain: explicit option → manifest extension
  // agentName → plugin folder leaf (exactly the pre-plugin derivation).
  const name = opts?.name ?? tpl.agentName ?? path.basename(dir);
  const folder = await templateFolder(name, id);

  const group: AgentGroup = { id, name, folder, agent_provider: null, created_at: new Date().toISOString() };
  await createAgentGroup(group);
  await ensureContainerConfig(id, opts?.provider);
  if (timezone) await updateContainerConfigScalars(id, { timezone });

  // group-init.ts owns the mkdir at first spawn, but it isn't called here — so we
  // create the dir ourselves to land instructions.prepend.md + context/.
  // Resolved after the row exists so a workspace-aware groupDirResolver sees it:
  // the stamp must land where the container runner will mount the group from.
  const groupDir = resolveGroupDir(group);
  fs.mkdirSync(groupDir, { recursive: true });

  // Persona → provider-neutral prepend, inlined at the top of the group's
  // CLAUDE.md/AGENTS.md every spawn (system-prompt tier on any provider).
  // Optional: a plain conformant plugin has no persona and stamps without one.
  if (tpl.instructions !== undefined) stageGroupPersona(groupDir, tpl.instructions);

  // Context extras keep their template-relative layout, placed next to the doc
  // the persona is inlined into — so a reference written in instructions.md
  // (e.g. `additional_context/faq.md`) resolves unchanged in the agent's
  // workspace. Nothing is injected into the persona; referencing each file from
  // instructions.md is the template author's job (docs/templates.md).
  for (const { name: file, content } of tpl.contextExtras) {
    const dest = path.join(groupDir, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
  }

  // Whole-plugin copy: gives stdio servers a real PLUGIN_ROOT, keeps skill
  // references into sibling plugin files working, and makes re-stamping
  // idempotent (the directory is replaced). Mounted read-only in the
  // container; only plugin-data/ is writable, matching the spec's contract.
  copyPluginDir(dir, path.join(groupDir, 'plugins', tpl.name));
  fs.mkdirSync(path.join(groupDir, 'plugin-data', tpl.name), { recursive: true });
  for (const sub of pluginDataCwdSubpaths(tpl.mcpServers)) {
    fs.mkdirSync(path.join(groupDir, 'plugin-data', tpl.name, sub), { recursive: true });
  }

  const config = await getContainerConfig(id);
  if (!config) throw new Error(`No container config for group: ${id}`);
  await stampPluginServers(config, tpl.name, tpl.mcpServers);

  // Per-group skills overlay — keyed by group id, never shared. Copied through
  // the hardened copier like everything else that leaves the plugin.
  const skillsDir = groupSkillsOverlayDir(id);
  for (const { name: skill, srcDir } of tpl.skills) {
    copyPluginDir(srcDir, path.join(skillsDir, skill));
  }

  // Template tasks require explicit activation. The later welcome flow can
  // present these exact paused tasks and resume only the ones the user accepts.
  for (const task of tasks.values()) await createScheduledTask(id, task, { status: 'paused' });

  for (const line of tpl.report) log.warn('Template reader notice', { ref, notice: line });

  return { group, report: tpl.report };
}
