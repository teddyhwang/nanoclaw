import { DEFAULT_AGENT_PROVIDER } from '../config.js';
import type { McpServerConfig } from '../container-config.js';
import { parseStoredPackages, validatePackageList } from '../package-policy.js';
import type { ContainerConfigRow, SensitiveGateMode } from '../types.js';
import { getDb } from './connection.js';

const SCALAR_COLUMNS = new Set([
  'provider',
  'model',
  'effort',
  'image_tag',
  'assistant_name',
  'max_messages_per_prompt',
  'cli_scope',
  // Optimus fork patch (migration 016).
  'suppress_embeds',
  'assistant_prefix_separator',
  // Optimus fork patch (migration 017).
  'sensitive_gate_mode',
  'timezone',
  'speed',
]);
const JSON_COLUMNS = new Set(['skills', 'mcp_servers', 'packages_apt', 'packages_npm', 'additional_mounts']);

export async function getContainerConfig(agentGroupId: string): Promise<ContainerConfigRow | undefined> {
  return getDb().get<ContainerConfigRow>('SELECT * FROM container_configs WHERE agent_group_id = ?', agentGroupId);
}

export async function getAllContainerConfigs(): Promise<ContainerConfigRow[]> {
  return getDb().all<ContainerConfigRow>('SELECT * FROM container_configs');
}

/**
 * The single source of truth for "is the sensitive gate on for this agent
 * group?". NULL, missing row, or any unrecognized value ⇒ `'enforce'`
 * (fail-safe default — see migration 017). Only an explicit, deliberate
 * admin `'off'` disables the gate. The gate decision fn and any UI/CLI that
 * reports the mode MUST go through this so the NULL⇒enforce normalization
 * lives in exactly one place.
 */
export async function getSensitiveGateMode(agentGroupId: string): Promise<SensitiveGateMode> {
  const row = await getContainerConfig(agentGroupId);
  return row?.sensitive_gate_mode === 'off' ? 'off' : 'enforce';
}

/** Insert a new config row. Caller must supply all JSON fields (use defaults for empty). */
export async function createContainerConfig(config: ContainerConfigRow): Promise<void> {
  await insertContainerConfig(config, false);
}

/** A group can be initialized while startup backfill is reading its legacy file. */
export function createContainerConfigIfAbsent(config: ContainerConfigRow): Promise<boolean> {
  return insertContainerConfig(config, true);
}

async function insertContainerConfig(config: ContainerConfigRow, ifAbsent: boolean): Promise<boolean> {
  parseStoredPackages(config);
  const result = await getDb().run(
    `INSERT INTO container_configs (
        agent_group_id, provider, model, effort, image_tag, assistant_name,
        max_messages_per_prompt, skills, mcp_servers, packages_apt, packages_npm,
        additional_mounts, cli_scope, suppress_embeds, assistant_prefix_separator,
        timezone, speed, updated_at
      ) VALUES (
        @agent_group_id, @provider, @model, @effort, @image_tag, @assistant_name,
        @max_messages_per_prompt, @skills, @mcp_servers, @packages_apt, @packages_npm,
        @additional_mounts, @cli_scope, @suppress_embeds, @assistant_prefix_separator,
        @timezone, @speed, @updated_at
      )${ifAbsent ? ' ON CONFLICT (agent_group_id) DO NOTHING' : ''}`,
    config,
  );
  return result.changes === 1;
}

/**
 * Create an empty config row with sensible defaults. Idempotent — existing
 * rows are untouched. A fresh row follows the instance default unless the
 * caller supplies a provider; built-in Claude is represented as NULL.
 */
export async function ensureContainerConfig(agentGroupId: string, provider?: string | null): Promise<void> {
  // Single chokepoint for the instance default: a fresh row with no explicit
  // provider is stamped with DEFAULT_AGENT_PROVIDER, so every new-group creation
  // path inherits it without each having to remember. INSERT OR IGNORE keeps an
  // EXISTING row untouched — so this stays "new groups only" for any group that
  // already has a config row (backfillContainerConfigs seeds one for every group
  // at host startup; a non-claude default would only reach a row-less *legacy*
  // group if a creation script reused it before that first backfill ran). Callers
  // that know the provider (subagent → parent's, spawn → resolved) pass it
  // explicitly and override the default.
  // `claude` (the built-in default) and casing normalize to NULL/lowercase so the
  // column matches what resolution lowercases to.
  const normalized = (provider ?? DEFAULT_AGENT_PROVIDER).toLowerCase();
  const stamped = normalized && normalized !== 'claude' ? normalized : null;
  await getDb().run(
    `INSERT INTO container_configs (agent_group_id, provider, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT (agent_group_id) DO NOTHING`,
    agentGroupId,
    stamped,
    new Date().toISOString(),
  );
}

/** Update scalar fields on a config row. Only touches fields present in `updates`. */
export async function updateContainerConfigScalars(
  agentGroupId: string,
  updates: Partial<
    Pick<
      ContainerConfigRow,
      | 'provider'
      | 'model'
      | 'effort'
      | 'image_tag'
      | 'assistant_name'
      | 'max_messages_per_prompt'
      | 'cli_scope'
      | 'suppress_embeds'
      | 'assistant_prefix_separator'
      | 'sensitive_gate_mode'
      | 'timezone'
      | 'speed'
    >
  >,
): Promise<void> {
  const fields: string[] = [];
  const values: Record<string, unknown> = { agent_group_id: agentGroupId };

  for (const [key, value] of Object.entries(updates)) {
    if (value !== undefined) {
      if (!SCALAR_COLUMNS.has(key)) throw new Error(`Invalid scalar column: ${key}`);
      fields.push(`${key} = @${key}`);
      values[key] = value;
    }
  }
  if (fields.length === 0) return;

  fields.push('updated_at = @updated_at');
  values.updated_at = new Date().toISOString();

  await getDb().run(`UPDATE container_configs SET ${fields.join(', ')} WHERE agent_group_id = @agent_group_id`, values);
}

/** One attempt only: never replay an approved merge over a newer manual edit.
 * Compare the original serialized values, not a potentially shared timestamp. */
export async function compareAndSwapSelfModConfig(
  prior: ContainerConfigRow,
  next: { apt: string[]; npm: string[] } | { servers: Record<string, McpServerConfig> },
): Promise<boolean> {
  const packages = 'apt' in next;
  const apt = packages ? JSON.stringify(next.apt) : prior.packages_apt;
  const npm = packages ? JSON.stringify(next.npm) : prior.packages_npm;
  parseStoredPackages({ packages_apt: apt, packages_npm: npm });
  const result = await getDb().run(
    `UPDATE container_configs SET ${packages ? 'packages_apt = ?, packages_npm = ?' : 'mcp_servers = ?'}, updated_at = ?
     WHERE agent_group_id = ? AND packages_apt = ? AND packages_npm = ? AND mcp_servers = ?`,
    ...(packages ? [apt, npm] : [JSON.stringify(next.servers)]),
    new Date().toISOString(),
    prior.agent_group_id,
    prior.packages_apt,
    prior.packages_npm,
    prior.mcp_servers,
  );
  return result.changes === 1;
}

/** Pass the original row for every read/modify/write. Omit it only for intentional
 * complete replacement (setup/import). A conflict requires a fresh decision. */
export async function updateContainerConfigJson(
  agentGroupId: string,
  column: 'skills' | 'mcp_servers' | 'packages_apt' | 'packages_npm' | 'additional_mounts',
  value: unknown,
  prior?: ContainerConfigRow,
): Promise<void> {
  if (!JSON_COLUMNS.has(column)) throw new Error(`Invalid JSON column: ${column}`);
  if (prior && prior.agent_group_id !== agentGroupId) throw new Error('Container config group mismatch');
  if (column === 'packages_apt' || column === 'packages_npm') {
    const encoded = JSON.stringify(validatePackageList(column, value));
    const row = prior ?? (await getContainerConfig(agentGroupId));
    if (!row) throw new Error('Container config not found');
    parseStoredPackages({ ...row, [column]: encoded });
    // The combined limit depends on both lists, even for a one-list change.
    const result = await getDb().run(
      `UPDATE container_configs SET ${column} = ?, updated_at = ?
       WHERE agent_group_id = ? AND packages_apt = ? AND packages_npm = ?`,
      encoded,
      new Date().toISOString(),
      agentGroupId,
      row.packages_apt,
      row.packages_npm,
    );
    if (!result.changes) throw new Error('Package configuration changed; retry the update');
    return;
  }
  const result = await getDb().run(
    `UPDATE container_configs SET ${column} = ?, updated_at = ? WHERE agent_group_id = ?${prior ? ` AND ${column} = ?` : ''}`,
    JSON.stringify(value),
    new Date().toISOString(),
    agentGroupId,
    ...(prior ? [prior[column]] : []),
  );
  if (!result.changes) throw new Error('Container configuration changed or missing; retry the update');
}

export async function deleteContainerConfig(agentGroupId: string): Promise<void> {
  await getDb().run('DELETE FROM container_configs WHERE agent_group_id = ?', agentGroupId);
}
