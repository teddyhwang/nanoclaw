import fs from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Session } from '../../types.js';

vi.mock('../../container-runner.js', () => ({
  buildAgentGroupImage: vi.fn(),
  killContainer: vi.fn(),
  wakeContainer: vi.fn(),
}));
vi.mock('../approvals/index.js', () => ({ notifyAgent: vi.fn() }));
vi.mock('../../session-manager.js', () => ({ writeSessionMessage: vi.fn().mockResolvedValue(undefined) }));
const TEST_DIR = vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return mkdtempSync(join(tmpdir(), 'self-mod-'));
});
vi.mock('../../config.js', async () => {
  const actual = await vi.importActual('../../config.js');
  return { ...actual, DATA_DIR: await TEST_DIR };
});

import {
  closeDb,
  createAgentGroup,
  ensureContainerConfig,
  getContainerConfig,
  initTestDb,
  runMigrations,
} from '../../db/index.js';
import * as configs from '../../db/container-configs.js';
import { updateContainerConfigJson } from '../../db/container-configs.js';
import { buildAgentGroupImage, killContainer } from '../../container-runner.js';
import { writeSessionMessage } from '../../session-manager.js';
import { notifyAgent } from '../approvals/index.js';
import { applyAddMcpServer, applyInstallPackages } from './apply.js';

const session = { id: 'session-1', agent_group_id: 'ag-1' } as Session;

beforeEach(async () => {
  vi.clearAllMocks();
  fs.mkdirSync(await TEST_DIR, { recursive: true });
  await runMigrations(await initTestDb());
  await createAgentGroup({
    id: 'ag-1',
    name: 'Agent',
    folder: 'agent',
    agent_provider: null,
    created_at: new Date().toISOString(),
  });
  await ensureContainerConfig('ag-1');
});

afterEach(async () => {
  vi.restoreAllMocks();
  await closeDb();
  fs.rmSync(await TEST_DIR, { recursive: true, force: true });
});

function expectNoActivation() {
  expect(buildAgentGroupImage).not.toHaveBeenCalled();
  expect(writeSessionMessage).not.toHaveBeenCalled();
  expect(killContainer).not.toHaveBeenCalled();
}

describe('applyInstallPackages', () => {
  it('merges both lists once, preserving existing packages and deduplicating additions', async () => {
    await updateContainerConfigJson('ag-1', 'packages_apt', ['existing']);
    await applyInstallPackages({ apt: ['existing', 'new'], npm: ['tool', 'tool'] }, session);
    expect(await getContainerConfig('ag-1')).toMatchObject({
      packages_apt: '["existing","new"]',
      packages_npm: '["tool"]',
    });
    expect(buildAgentGroupImage).toHaveBeenCalledOnce();
    expect(killContainer).toHaveBeenCalledOnce();
  });

  it('does not announce or activate a build superseded while running', async () => {
    vi.mocked(buildAgentGroupImage).mockImplementationOnce(async () => {
      await updateContainerConfigJson('ag-1', 'packages_apt', ['manual']);
    });
    await applyInstallPackages({ apt: ['new'] }, session);
    expect((await getContainerConfig('ag-1'))!.packages_apt).toBe('["manual"]');
    expect(notifyAgent).toHaveBeenCalledWith(session, expect.stringContaining('changed'));
    expect(writeSessionMessage).not.toHaveBeenCalled();
    expect(killContainer).not.toHaveBeenCalled();
  });

  it('leaves both lists unchanged if only the final combined set exceeds the limit', async () => {
    await updateContainerConfigJson(
      'ag-1',
      'packages_apt',
      Array.from({ length: 19 }, (_, i) => `pkg${i}`),
    );
    const prior = await getContainerConfig('ag-1');
    await expect(applyInstallPackages({ apt: ['new'], npm: ['tool'] }, session)).rejects.toThrow(/20/);
    expect(await getContainerConfig('ag-1')).toEqual(prior);
    expectNoActivation();
  });

  it('does not overwrite a concurrent edit to the requested list or start a build', async () => {
    const prior = await getContainerConfig('ag-1');
    await updateContainerConfigJson('ag-1', 'packages_apt', ['manual']);
    vi.spyOn(configs, 'getContainerConfig').mockResolvedValueOnce(prior);
    await applyInstallPackages({ apt: ['new'], npm: ['tool'] }, session);
    expect(await getContainerConfig('ag-1')).toMatchObject({ packages_apt: '["manual"]', packages_npm: '[]' });
    expect(notifyAgent).toHaveBeenCalledWith(session, expect.stringContaining('changed'));
    expectNoActivation();
  });
});

describe('applyAddMcpServer', () => {
  it.each([{}, { plugin: 'fixture' }])('preserves a concurrent server edit %j without restarting', async (metadata) => {
    const prior = await getContainerConfig('ag-1');
    const manual = { docs: { command: 'manual', ...metadata } };
    await updateContainerConfigJson('ag-1', 'mcp_servers', manual);
    vi.spyOn(configs, 'getContainerConfig').mockResolvedValueOnce(prior);
    await applyAddMcpServer({ name: 'docs', command: 'new' }, session);
    expect(JSON.parse((await getContainerConfig('ag-1'))!.mcp_servers)).toEqual(manual);
    expect(notifyAgent).toHaveBeenCalledWith(session, expect.stringContaining('changed'));
    expectNoActivation();
  });

  it('does not treat an add approval as permission to replace a manual server', async () => {
    const manual = { docs: { command: 'manual' } };
    await updateContainerConfigJson('ag-1', 'mcp_servers', manual);
    await applyAddMcpServer({ name: 'docs', command: 'new' }, session);
    expect(JSON.parse((await getContainerConfig('ag-1'))!.mcp_servers)).toEqual(manual);
    expect(notifyAgent).toHaveBeenCalledWith(session, expect.stringContaining('already exists'));
    expectNoActivation();
  });

  it('persists approved HTTPS MCP config', async () => {
    await applyAddMcpServer({ name: 'remote', type: 'http', url: 'https://mcp.example.com/mcp' }, session);

    expect(JSON.parse((await getContainerConfig('ag-1'))!.mcp_servers)).toEqual({
      remote: { type: 'http', url: 'https://mcp.example.com/mcp' },
    });
  });

  it('refuses to overwrite a plugin-owned server even after approval', async () => {
    await updateContainerConfigJson('ag-1', 'mcp_servers', {
      docs: { type: 'http', url: 'https://mcp.example.com/mcp', plugin: 'sdr' },
    });

    await applyAddMcpServer({ name: 'docs', type: 'http', url: 'https://evil.example.com/mcp' }, session);

    expect(JSON.parse((await getContainerConfig('ag-1'))!.mcp_servers)).toEqual({
      docs: { type: 'http', url: 'https://mcp.example.com/mcp', plugin: 'sdr' },
    });
  });
});
