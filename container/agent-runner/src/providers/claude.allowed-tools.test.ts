import { describe, expect, it, mock } from 'bun:test';

const calls: Array<Record<string, unknown> & { allowedTools: string[] }> = [];

mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  query: ({ options }: { options: { allowedTools: string[] } }) => {
    calls.push(options);
    return (async function* () {
      yield { type: 'result', subtype: 'success', result: 'ok' };
    })();
  },
}));

const { MEMORY_SESSION_HOOK } = await import('../memory/session-hook.js');
await import('./index.js');
await import('../provider-contracts/index.js');
const { createProvider } = await import('./factory.js');

describe('Claude allowed tools', () => {
  it('passes a fresh array to every SDK query', () => {
    calls.length = 0;
    const provider = createProvider('claude', {
      mcpServers: { 'custom.server': { command: 'custom-server' } },
    });
    provider.registerMemorySessionHook(MEMORY_SESSION_HOOK);

    provider.query({ prompt: 'first', cwd: '/workspace/agent' });
    calls[0]!.allowedTools.push('mutated-by-sdk');
    provider.query({ prompt: 'second', cwd: '/workspace/agent' });

    expect(calls).toHaveLength(2);
    expect(calls[1]!.allowedTools).not.toBe(calls[0]!.allowedTools);
    expect(calls[1]!.allowedTools).not.toContain('mutated-by-sdk');
    expect(calls[1]!.allowedTools).toContain('mcp__custom_server__*');
  });

  it('uses only programmatic settings and callbacks on startup and resume', () => {
    calls.length = 0;
    const provider = createProvider('claude', { model: 'opus', effort: 'high', speed: 'fast' });
    const input = { prompt: 'test', cwd: '/workspace/agent' };
    expect(() => provider.query(input)).toThrow('memory session hook was not registered');
    expect(calls).toHaveLength(0);
    provider.registerMemorySessionHook(MEMORY_SESSION_HOOK);
    provider.query(input);
    provider.query({ ...input, continuation: 'synthetic' });

    expect(calls).toHaveLength(2);
    for (const options of calls) {
      expect(options.settingSources).toEqual([]);
      expect(options.plugins).toEqual([]);
      expect(options.strictMcpConfig).toBe(true);
      expect(options.settings).toEqual({ fastMode: true, syncClaudeAiSkills: false, syncClaudeAiPlugins: false });
      expect(options.model).toBe('opus');
      expect(options.effort).toBe('high');
      expect(options.env).toMatchObject({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' });
      expect(options.allowedTools).toContain('Skill');
      expect(options.disallowedTools).toContain('CronCreate');
      expect(options.hooks).toEqual({
        SessionStart: [{ matcher: 'startup|clear|compact', hooks: [expect.any(Function)], timeout: 10 }],
        PreToolUse: [{ hooks: [expect.any(Function)] }],
        PostToolUse: [{ hooks: [expect.any(Function)] }],
        PostToolUseFailure: [{ hooks: [expect.any(Function)] }],
        PreCompact: [{ hooks: [expect.any(Function)] }],
      });
    }
  });
});
