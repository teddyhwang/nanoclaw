import { describe, expect, it, vi } from 'vitest';

import { reviewMcpServer } from './mcp-review.js';

vi.mock('../../env.js', () => ({ readEnvFile: () => ({}) }));

const stdio = { name: 'sample', command: 'fixture' };
const http = { name: 'sample', url: 'https://example.invalid/mcp' };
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

  it('keeps public settings visible and unchanged', () => {
    const input = { ...stdio, args: ['--format', 'plain'], env: { LOG_LEVEL: 'info' }, instructions: 'Public docs' };
    const result = reviewMcpServer(input);
    expect(result.payload).toEqual(input);
    expect(result.lines).toContain('args: ["--format","plain"]');
    expect(result.lines).toContain('env: {"LOG_LEVEL":"info"}');
    expect(result.lines).toContain('instructions: "Public docs"');
  });

  it('keeps the origin, public headers and encoded query byte-faithful', () => {
    const input = {
      ...http,
      url: 'https://sk-lookalike.example.invalid/mcp?a=b%26c&debug',
      headers: { 'X-Region': 'west' },
    };
    const result = reviewMcpServer(input);
    expect(result.payload).toEqual({ ...input, type: 'http' });
    expect(result.lines).toContain(`url: "${input.url}"`);
    expect(result.lines).toContain('headers: {"X-Region":"west"}');
  });

  it('accepts 32 args or env entries and rejects 33', () => {
    const args = Array.from({ length: 33 }, (_, i) => `a${i}`);
    const env = (n: number) => Object.fromEntries(args.slice(0, n).map((key) => [key, 'sample']));
    expect(reviewMcpServer({ ...stdio, args: args.slice(0, 32) }).payload).toBeDefined();
    expect(reviewMcpServer({ ...stdio, args }).error).toMatch(/max 32 args/);
    expect(reviewMcpServer({ ...stdio, env: env(32) }).payload).toBeDefined();
    expect(reviewMcpServer({ ...stdio, env: env(33) }).error).toMatch(/max 32 env/);
  });

  it('bounds the normalized payload independently of card size', () => {
    const input = { ...stdio, args: [''], env: {} };
    const filler = 'a'.repeat(16384 - Buffer.byteLength(JSON.stringify(input)));
    expect(reviewMcpServer({ ...input, args: [filler] }).payload).toBeDefined();
    expect(reviewMcpServer({ ...input, args: [`${filler}a`] }).error).toMatch(/16384 bytes/);
  });
});
