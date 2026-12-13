import { isDeepStrictEqual } from 'node:util';

import { quoteForCard } from '../../card-text.js';

// Also exported by request.ts for the template/plugin stamp path.
export const SECRET_ENV_KEY_RE = /(TOKEN|SECRET|PASSW(OR)?D|API_?KEY|APIKEY|CREDENTIAL|PRIVATE_?KEY|AUTH)/i;
export const SECRET_VALUE_RE = /^(sk-|ghp_|github_pat_|xox[a-z]-|AKIA|-----BEGIN )/;

export const MCP_REFUSAL =
  'Cannot approve this MCP configuration. Ask an administrator to use operator setup (ncl groups config add-mcp-server) outside chat. Do not send credentials.';

type PublicProfile = Readonly<{ name: string; command: string } | { name: string; url: string }>;

// Host administrator policy, not agent-group config or a list inferred from
// installed servers. Add only public, credential-free literals here and rebuild
// the host. A profile authorizes review, never automatic installation.
const ADMIN_PUBLIC_PROFILES: readonly PublicProfile[] = Object.freeze([]);

function publicPayload(profile: PublicProfile) {
  const { name } = profile;
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(name) || SECRET_VALUE_RE.test(name)) return;
  if ('command' in profile) {
    const { command } = profile;
    if (!isDeepStrictEqual(profile, { name, command })) return;
    if (!/^[a-z][a-z0-9_-]{0,63}$/.test(command) || SECRET_VALUE_RE.test(command)) return;
    return { name, command, args: [], env: {} };
  }
  const { url } = profile;
  if (!isDeepStrictEqual(profile, { name, url })) return;
  // Match the literal, not a URL parser's normalized path or origin.
  if (url.length > 270 || !/^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}\/mcp$/.test(url)) return;
  return { name, type: 'http' as const, url };
}

/** Snapshot the operator's policy. Never render, hash or persist unmatched input. */
export function createMcpReviewer(profiles: readonly PublicProfile[]) {
  const allowed = profiles.map(publicPayload).filter((payload) => payload !== undefined);
  return (content: Record<string, unknown>) => {
    if (!content || typeof content !== 'object' || Array.isArray(content)) return { error: MCP_REFUSAL };
    const { action, ...request } = content;
    if (Object.hasOwn(content, 'action') && action !== 'add_mcp_server') return { error: MCP_REFUSAL };
    for (const profile of allowed) {
      // Accept omitted transport defaults on initial requests only. The
      // container emits explicit empty args/env and type:http respectively.
      const normalized = profile.type === 'http' ? { type: 'http', ...request } : { args: [], env: {}, ...request };
      if (!isDeepStrictEqual(normalized, profile)) continue;
      const payload = structuredClone(profile);
      const lines = Object.entries(payload).map(([key, value]) => `${key}: ${JSON.stringify(value)}`);
      return { payload, lines };
    }
    return { error: MCP_REFUSAL };
  };
}

export const reviewMcpServer = createMcpReviewer(ADMIN_PUBLIC_PROFILES);

export function mcpQuestion(agentName: string, lines: string[]): string | undefined {
  const question =
    `Agent ${quoteForCard(agentName)} is attempting to add a new MCP server:\n` + '```\n' + lines.join('\n') + '\n```';
  return Buffer.byteLength(question) <= 1500 ? question : undefined;
}
