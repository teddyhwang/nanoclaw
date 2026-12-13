/**
 * Self-mod guard × driver capabilities.
 *
 * install_packages ends in an image rebuild, and a runtime that declares
 * `imageBuild: false` cannot run one — so the request must be DENIED at
 * request time (no card is ever minted for an admin to approve), and an
 * approval issued under a capable driver must not execute after a switch
 * to an incapable one (a grant satisfies a hold, never a deny).
 *
 * The gate reads `capabilities()`, never the driver's kind. Only the Docker
 * driver ships in this tree, so the incapable polarity is a stub declaring
 * what an out-of-tree driver (no build daemon on the node) actually declares.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

import { DockerSessionDriver } from '../../drivers/docker-driver.js';
import { resetSessionDriver } from '../../drivers/index.js';
import { FIXTURE_POLICY } from '../../drivers/spec-fixture.js';
import type { SessionDriver } from '../../drivers/types.js';
import { guard } from '../../guard/index.js';
import type { PendingApproval } from '../../types.js';
import { selfModAddMcpServer, selfModInstallPackages } from './guard.js';

vi.mock('./mcp-review.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./mcp-review.js')>();
  return {
    ...actual,
    reviewMcpServer: actual.createMcpReviewer([
      { name: 'docs', command: 'fixture' },
      { name: 'docs', url: 'https://example.invalid/mcp' },
    ]),
  };
});

const live = vi.hoisted(() => vi.fn());
vi.mock('../../db/sessions.js', () => ({ getPendingApproval: live }));
vi.mock('../../db/agent-groups.js', () => ({ getAgentGroup: async () => ({ name: 'Agent' }) }));

const server = { name: 'docs', command: 'fixture', args: [], env: {} };
const agent = { kind: 'agent', agentGroupId: 'g1', sessionId: 's1' } as const;

function withDocker(): void {
  resetSessionDriver(new DockerSessionDriver(FIXTURE_POLICY));
}
function withoutImageBuild(): void {
  const docker = new DockerSessionDriver(FIXTURE_POLICY);
  resetSessionDriver({
    kind: docker.kind,
    capabilities: () => ({ ...docker.capabilities(), imageBuild: false }),
    prepare: () => Promise.reject(new Error('not under test')),
    listSessions: () => Promise.resolve([]),
    watchSessions: () => ({ stop: () => {} }),
  } satisfies SessionDriver);
}

afterEach(() => resetSessionDriver(null));

describe('install_packages gates on the imageBuild capability', () => {
  it('holds for admin approval on a driver that declares imageBuild (docker)', async () => {
    withDocker();
    const decision = await guard(selfModInstallPackages, { actor: agent, payload: { apt: ['jq'] } });
    expect(decision.effect).toBe('hold');
  });

  it('DENIES at request time on a driver without imageBuild, naming the capability', async () => {
    withoutImageBuild();
    const decision = await guard(selfModInstallPackages, { actor: agent, payload: { apt: ['jq'] } });
    expect(decision.effect).toBe('deny');
    // The refusal must name the capability so the agent can explain the
    // refusal instead of retrying a permanent condition.
    expect(decision.reason).toContain('imageBuild');
  });

  it('an approved replay cannot resurrect it — a grant satisfies a hold, never a deny', async () => {
    withoutImageBuild();
    // The scenario the gate exists for: approved while the group ran on a
    // capable driver, replayed after the driver switch. The deny
    // short-circuits before any grant validation, so no DB is consulted and
    // nothing runs.
    const grant = { approval_id: 'appr-1', action: 'install_packages', payload: '{}' } as unknown as PendingApproval;
    const decision = await guard(selfModInstallPackages, { actor: agent, payload: { apt: ['jq'] }, grant });
    expect(decision.effect).toBe('deny');
  });

  it('still refuses non-agent callers on a capable driver', async () => {
    withDocker();
    const decision = await guard(selfModInstallPackages, { actor: { kind: 'host' }, payload: {} });
    expect(decision.effect).toBe('deny');
  });
});

describe('add_mcp_server needs no rebuild and must not inherit the gate', () => {
  it('still holds on a driver without imageBuild', async () => {
    withoutImageBuild();
    // Wiring an MCP server is a DB write + container kill; the next wake
    // realizes it with no image change. Gating it on imageBuild would
    // silently strip a real capability from every group on such a driver.
    const decision = await guard(selfModAddMcpServer, { actor: agent, payload: server });
    expect(decision.effect).toBe('hold');
  });
});

describe('add_mcp_server approved replay', () => {
  const grant = {
    approval_id: 'appr-1',
    session_id: 's1',
    action: 'add_mcp_server',
    payload: JSON.stringify({ ...server, __deliveryMessageId: 'row1' }),
    question: [
      'Agent "Agent" is attempting to add a new MCP server:',
      '```',
      'name: "docs"',
      'command: "fixture"',
      'args: []',
      'env: {}',
      '```',
    ].join('\n'),
  } as PendingApproval;

  it('accepts only the exact reviewed payload with host delivery context', async () => {
    live.mockResolvedValue({ ...grant, status: 'approved' });
    expect((await guard(selfModAddMcpServer, { actor: agent, payload: server, grant })).effect).toBe('allow');
    for (const payload of [
      { name: 'docs', command: 'fixture' },
      { name: 'docs', type: 'http', url: 'https://example.invalid/mcp' },
      { ...server, action: 'add_mcp_server' },
      { ...server, args: ['INERT_MARKER'] },
    ]) {
      const denied = await guard(selfModAddMcpServer, { actor: agent, payload, grant });
      expect(denied.effect).toBe('deny');
      expect(denied.reason).toContain('operator setup');
    }
  });

  it.each([
    { question: 'command: [hidden]' },
    { payload: '{' },
    { payload: JSON.stringify({ ...server, extra: 'INERT_MARKER' }) },
    { payload: JSON.stringify({ ...server, env: { LABEL: 'INERT_MARKER' } }) },
    { session_id: 'other' },
  ])('refuses legacy or mismatched grants (%#)', async (change) => {
    const altered = { ...grant, ...change };
    live.mockResolvedValue({ ...altered, status: 'approved' });
    const result = await guard(selfModAddMcpServer, { actor: agent, payload: server, grant: altered });
    expect(result.effect).toBe('deny');
    expect(result.reason).toContain('operator setup');
    expect(result.reason).not.toContain('INERT_MARKER');
  });

  it('checks live approval status and payload rather than trusting the supplied grant', async () => {
    for (const change of [{ status: 'pending' }, { status: 'approved', payload: '{}' }]) {
      live.mockResolvedValue({ ...grant, ...change });
      expect((await guard(selfModAddMcpServer, { actor: agent, payload: server, grant })).effect).toBe('deny');
    }
  });
});
