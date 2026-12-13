import { describe, expect, it, vi } from 'vitest';

import { createMcpReviewer, MCP_REFUSAL, reviewMcpServer as defaultReview } from './mcp-review.js';

vi.mock('../../env.js', () => ({ readEnvFile: () => ({}) }));

const stdio = { name: 'sample', command: 'fixture' };
const http = { name: 'sample', url: 'https://example.invalid/mcp' };
const reviewMcpServer = createMcpReviewer([stdio, http]);
const marker = 'INERT_MARKER';

describe('MCP configuration review', () => {
  it.each([
    { ...stdio, env: { SERVICE_TOKEN: marker } },
    { ...stdio, env: { PASSWORD: marker } },
    { ...stdio, env: { LABEL: `sk-${marker}` } },
    { ...stdio, env: { LABEL: `Bearer ${marker}` } },
    { ...stdio, env: { LABEL: `https://example.invalid/?api_key=${marker}` } },
    { ...stdio, args: ['--api-key', marker] },
    { ...stdio, args: ['Bearer', marker] },
    { ...stdio, args: [`--client-secret=${marker}`] },
    { ...stdio, args: [`--label=ghp_${marker}`] },
    { ...stdio, args: [`Authorization: Basic ${marker}`] },
    { ...stdio, instructions: `token: ${marker}` },
    { ...stdio, command: `sk-${marker}` },
    { ...stdio, name: `sk-${marker}` },
    { ...http, headers: { 'X-Api-Key': marker } },
    { ...http, headers: { Cookie: marker } },
    { ...http, headers: { 'X-Label': `Bearer ${marker}` } },
    { ...http, url: `${http.url}/token/${marker}` },
    { ...http, url: `${http.url}/sk-${marker}` },
    { ...http, url: `${http.url}/%73k-${marker}` },
    { ...http, url: `${http.url}?label=sk-${marker}` },
    { ...http, url: `${http.url}?access_token=${marker}` },
    { ...http, url: `https://sample:${marker}@example.invalid/mcp` },
  ])('returns only a fixed rejection for sensitive configuration (%#)', (input) => {
    const result = reviewMcpServer(input);
    expect(result).toEqual({ error: expect.any(String) });
    expect(JSON.stringify(result)).not.toContain(marker);
  });

  it.each([
    { ...stdio, name: 'invalid]' },
    { ...stdio, cwd: 'fixture' },
    { ...stdio, env: { 'BAD KEY': 'sample' } },
    { ...stdio, env: ['sample'] },
    { ...stdio, args: [123] },
    { ...http, env: { LABEL: 'public' } },
    { ...http, args: ['public'] },
  ])('retains config denials (%#)', (input) => {
    expect(reviewMcpServer(input).error).toBeDefined();
  });

  it('trusts no vendors or commands by default', () => {
    for (const server of [stdio, http]) expect(defaultReview(server)).toEqual({ error: MCP_REFUSAL });
  });

  it('snapshots the administrator registry and never shares mutable results', () => {
    const profile = { ...stdio };
    const review = createMcpReviewer([profile]);
    profile.command = 'other';
    const result = review(stdio);
    expect(result.payload).toEqual({ ...stdio, args: [], env: {} });
    expect(result.lines).toEqual(['name: "sample"', 'command: "fixture"', 'args: []', 'env: {}']);
    Object.assign(result.payload!, { command: 'other' });
    expect(review(profile)).toEqual({ error: MCP_REFUSAL });
    expect(review(stdio).payload).toEqual({ ...stdio, args: [], env: {} });
  });

  it.each([
    { ...stdio, action: 'other' },
    { ...stdio, command: 'other' },
    { ...stdio, name: 'other' },
    { ...stdio, instructions: 'Public docs' },
    { ...stdio, timeout: 5 },
    { ...stdio, env: { LABEL: marker } },
    { ...stdio, args: [marker] },
    { ...stdio, hidden: marker },
    { ...stdio, __deliveryMessageId: marker },
    { ...http, headers: { Label: marker } },
    { ...http, url: http.url + '?label=' + marker },
    { ...http, url: http.url + '/' + marker },
    { ...http, url: 'https://example.invalid/other/../mcp' },
  ])('rejects every unlisted variation (%#)', (input) => {
    expect(reviewMcpServer(input)).toEqual({ error: MCP_REFUSAL });
  });

  it.each([
    { ...stdio, command: 'fixture --flag' },
    { ...stdio, command: '/path/to/bin' },
    { ...stdio, args: [marker] },
    { ...stdio, env: { LABEL: marker } },
    { ...http, headers: { Label: marker } },
    { ...http, url: http.url + '?public=1' },
    { ...http, url: http.url + '/opaque' },
    { ...http, url: 'https://user:pass@example.invalid/mcp' },
  ])('cannot register unsupported settings even by mistake (%#)', (profile) => {
    expect(createMcpReviewer([profile])(profile)).toEqual({ error: MCP_REFUSAL });
  });
});
