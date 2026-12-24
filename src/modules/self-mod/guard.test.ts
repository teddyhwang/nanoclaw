/**
 * Self-mod guard: requests run when asked. install_packages is still denied on
 * a runtime that cannot rebuild the image (read from capabilities(), not kind).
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
import { selfModAddMcpServer, selfModInstallPackages } from './guard.js';

// Who may ask is covered in turn-requester.test.ts.
vi.mock('../permissions/turn-requester.js', () => ({ requesterHasAdminPrivilege: async () => true }));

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
  it('is allowed with no approval on a driver that declares imageBuild (docker)', async () => {
    withDocker();
    const decision = await guard(selfModInstallPackages, { actor: agent, payload: { apt: ['jq'] } });
    expect(decision.effect).toBe('allow');
  });

  it('DENIES at request time on a driver without imageBuild, naming the capability', async () => {
    withoutImageBuild();
    const decision = await guard(selfModInstallPackages, { actor: agent, payload: { apt: ['jq'] } });
    expect(decision.effect).toBe('deny');
    // The refusal must name the capability so the agent can explain the
    // refusal instead of retrying a permanent condition.
    expect(decision.reason).toContain('imageBuild');
  });

  it('still refuses non-agent callers on a capable driver', async () => {
    withDocker();
    const decision = await guard(selfModInstallPackages, { actor: { kind: 'host' }, payload: {} });
    expect(decision.effect).toBe('deny');
  });
});

describe('add_mcp_server needs no rebuild and must not inherit the gate', () => {
  it('runs a reviewed server with no approval, without imageBuild', async () => {
    withoutImageBuild();
    const decision = await guard(selfModAddMcpServer, { actor: agent, payload: server });
    expect(decision.effect).toBe('allow');
  });

  it('still refuses a server without a public profile', async () => {
    const decision = await guard(selfModAddMcpServer, { actor: agent, payload: { ...server, name: 'other' } });
    expect(decision.effect).toBe('deny');
  });
});
