import type { AgentGroup } from './types.js';

/** Legacy sibling request metadata, retained for resolver compatibility. */
export interface SharedGroupRef {
  id?: string;
  folder: string;
  name: string;
  channel: string;
  qmdCollection?: string;
}

export type SharedGroupsResolver = (agentGroup: AgentGroup) => SharedGroupRef[];

let _resolver: SharedGroupsResolver | null = null;

/**
 * Register at host boot. Null or an empty result allows normal startup without
 * sibling mounts. Resolver exceptions still count as an empty result.
 *
 * Until trusted snapshots are supported, any nonempty result makes buildMounts
 * reject that session before container startup, even for read-only requests.
 * The engine neither mounts sibling paths nor emits NANOCLAW_SHARED_GROUPS_JSON.
 * Explicit opt-in callers must unregister or return [] to allow those sessions.
 */
export function setSharedGroupsResolver(fn: SharedGroupsResolver | null): void {
  _resolver = fn;
}

/** Resolve request metadata only; mount admission belongs to buildMounts. */
export function resolveSharedGroups(agentGroup: AgentGroup): SharedGroupRef[] {
  if (!_resolver) return [];
  try {
    return _resolver(agentGroup);
  } catch {
    return [];
  }
}
