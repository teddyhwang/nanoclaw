/**
 * Tests for create_agent host-side authorization.
 *
 * Regression guard for the audit finding: `create_agent` is a privileged
 * central-DB write with no host-side authz. Authorization is the guard's
 * `agents.create` decision — trusted owner agent groups ('global') create
 * directly; confined groups ('group', the default and the prompt-injection
 * victim) hold for admin approval. These tests drive the REAL wrapped
 * delivery action (the only reachable path) and the approve continuation's
 * grant-carrying re-entry.
 */
import fs from 'fs';
import path from 'path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PendingApproval, Session } from '../../types.js';

// The folder-dedupe loop is disk-aware (A4): point GROUPS_DIR at a temp root
// so the residue-skip test controls what is on disk. Absent for every other
// test, so their behavior is unchanged.
const adminCheck = vi.hoisted(() => vi.fn().mockResolvedValue(true));
vi.mock('../permissions/db/user-roles.js', async (orig) => ({
  ...(await orig<typeof import('../permissions/db/user-roles.js')>()),
  hasAdminPrivilege: adminCheck,
}));
const A2A_TEST_ROOT = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  return mkdtempSync(`${tmpdir()}/a2a-create-`);
});
vi.mock('../../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config.js')>()),
  GROUPS_DIR: `${A2A_TEST_ROOT}/groups`,
}));

// Mocks for the collaborators the branch decides between / depends on.
// vi.hoisted: the module barrel import below runs before this file's const
// initializers, and the mock factories close over this state.
const {
  mockRequestApproval,
  mockGetContainerConfig,
  mockCreateAgentGroup,
  mockInitGroupFilesystem,
  mockWriteDestinations,
  mockNotifyWrite,
  mockEnsureTemplateLocal,
  mockCreateAgentFromTemplate,
  existingDestinations,
  liveApprovals,
  approvalHandlers,
} = vi.hoisted(() => ({
  mockRequestApproval: vi.fn().mockResolvedValue(undefined),
  mockGetContainerConfig: vi.fn(),
  mockCreateAgentGroup: vi.fn(),
  mockInitGroupFilesystem: vi.fn(),
  mockWriteDestinations: vi.fn(),
  mockNotifyWrite: vi.fn().mockResolvedValue(undefined),
  mockEnsureTemplateLocal: vi.fn(),
  mockCreateAgentFromTemplate: vi.fn(),
  existingDestinations: new Set<string>(),
  liveApprovals: new Map<string, import('../../types.js').PendingApproval>(),
  approvalHandlers: new Map<string, (ctx: Record<string, unknown>) => Promise<void>>(),
}));

vi.mock('../approvals/index.js', () => ({
  requestApproval: (...a: unknown[]) => mockRequestApproval(...a),
  notifyAgent: vi.fn(),
  registerApprovalHandler: (action: string, handler: (ctx: Record<string, unknown>) => Promise<void>) => {
    approvalHandlers.set(action, handler);
  },
}));
vi.mock('../../db/container-configs.js', () => ({
  getContainerConfig: (...a: unknown[]) => mockGetContainerConfig(...a),
  ensureContainerConfig: () => {},
}));
vi.mock('../../db/agent-groups.js', () => ({
  getAgentGroup: (id: string) => ({ id, name: id.toUpperCase(), folder: id, agent_provider: null, created_at: '' }),
  getAgentGroupByFolder: () => undefined,
  createAgentGroup: (...a: unknown[]) => mockCreateAgentGroup(...a),
}));
vi.mock('../../group-init.js', () => ({
  initGroupFilesystem: (...a: unknown[]) => mockInitGroupFilesystem(...a),
}));
vi.mock('./write-destinations.js', () => ({
  writeDestinations: (...a: unknown[]) => mockWriteDestinations(...a),
}));
vi.mock('./db/agent-destinations.js', () => ({
  getDestinationByName: (group: string, name: string) =>
    existingDestinations.has(`${group}/${name}`) ? { target_type: 'agent', target_id: 'ag-existing' } : undefined,
  createDestination: vi.fn(),
  hasDestination: () => true,
  normalizeName: (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
}));
// notifyAgent writes to the session inbound.db + wakes the container; stub both.
// delivery.ts and agent-route.ts pull more session-manager exports at import time.
vi.mock('../../session-manager.js', () => ({
  writeSessionMessage: (...a: unknown[]) => mockNotifyWrite(...a),
  openInboundDb: vi.fn(),
  openOutboundDb: vi.fn(),
  clearOutbox: vi.fn(),
  readOutboxFiles: vi.fn().mockReturnValue([]),
  resolveSession: vi.fn(),
  sessionDir: vi.fn().mockReturnValue('/tmp/nowhere'),
}));
// No create_agent path may fetch or stamp a mutable template.
vi.mock('../../templates/library.js', () => ({
  ensureTemplateLocal: (...a: unknown[]) => mockEnsureTemplateLocal(...a),
}));
vi.mock('../../templates/create-agent.js', () => ({
  createAgentFromTemplate: (...a: unknown[]) => mockCreateAgentFromTemplate(...a),
}));
vi.mock('../../container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
}));
const pendingRows = vi.hoisted(() => vi.fn());
vi.mock('../../db/connection.js', () => ({ getDb: () => ({ all: pendingRows }) }));
vi.mock('../../db/sessions.js', () => ({
  getSession: (id: string) => ({ id, agent_group_id: 'ag-1' }),
  getPendingApproval: (id: string) => liveApprovals.get(id),
  getRunningSessions: () => [],
  getActiveSessions: () => [],
  createPendingQuestion: vi.fn(),
}));

// The a2a module barrel registers ./guard.js (catalog entries) and the
// guard-wrapped create_agent delivery action — the path under test.
import './index.js';
import { setTurnRequesterResolver } from '../permissions/turn-requester.js';
import { getDeliveryAction } from '../../delivery.js';

const SESSION = { id: 'sess-1', agent_group_id: 'ag-1' } as Session;

async function runCreateAgent(content: Record<string, unknown>): Promise<void> {
  const wrapped = getDeliveryAction('create_agent');
  expect(wrapped).toBeDefined();
  await wrapped!(content, SESSION);
}

beforeEach(() => {
  vi.clearAllMocks();
  liveApprovals.clear();
  pendingRows.mockResolvedValue([]);
});

function notifyTexts(): string[] {
  return mockNotifyWrite.mock.calls.map((c) => JSON.parse((c[2] as { content: string }).content).text as string);
}

afterAll(() => {
  fs.rmSync(A2A_TEST_ROOT, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('create_agent runs when asked', () => {
  it.each(['global', 'group', undefined])('creates once with no approval (scope %s)', async (scope) => {
    mockGetContainerConfig.mockReturnValue(scope ? { cli_scope: scope } : undefined);
    setTurnRequesterResolver(() => ['owner']);
    pendingRows.mockResolvedValue([{ user_id: 'telegram:owner' }]);
    existingDestinations.clear();
    mockCreateAgentGroup.mockClear();
    await runCreateAgent({ name: 'Scout', instructions: 'Look' });
    expect(mockCreateAgentGroup).toHaveBeenCalledTimes(1);
    expect(mockRequestApproval).not.toHaveBeenCalled();
    existingDestinations.add('ag-1/scout');
    await runCreateAgent({ name: 'Scout', instructions: 'Look' });
    expect(mockCreateAgentGroup).toHaveBeenCalledTimes(1);
  });
});

describe.each(['global', 'group'])(
  'create_agent — a name whose folder cannot be a group folder is refused (%s scope)',
  (scope) => {
    beforeEach(() => {
      mockGetContainerConfig.mockReturnValue({ cli_scope: scope });
    });
    afterEach(() => {
      fs.rmSync(A2A_TEST_ROOT, { recursive: true, force: true });
    });

    function expectRefusedWithNothingCreated(folder: string, why: string): void {
      expect(mockRequestApproval).not.toHaveBeenCalled();
      expect(mockEnsureTemplateLocal).not.toHaveBeenCalled();
      expect(mockCreateAgentGroup).not.toHaveBeenCalled();
      expect(mockCreateAgentFromTemplate).not.toHaveBeenCalled();
      expect(mockInitGroupFilesystem).not.toHaveBeenCalled();
      expect(mockWriteDestinations).not.toHaveBeenCalled();
      const text = notifyTexts().at(-1);
      expect(text).toContain(`Invalid group folder "${folder}" — ${why}.`);
      expect(text).toMatch(/^Cannot create agent ".+Nothing was created\.$/);
    }

    it('a longer name than the limit', async () => {
      const name = 'a'.repeat(70);

      await runCreateAgent({ name });

      expectRefusedWithNothingCreated(name, 'too long: 70 characters, at most 63');
    });

    // A v1 migration copies groups/global onto disk; the refusal must not depend on it.
    it.each([
      ['a fresh install', false],
      ['an install migrated from v1 (groups/global on disk)', true],
    ])('"Global", as reserved, on %s', async (_install, migrated) => {
      if (migrated) fs.mkdirSync(path.join(A2A_TEST_ROOT, 'groups', 'global'), { recursive: true });

      await runCreateAgent({ name: 'Global' });

      expectRefusedWithNothingCreated('global', 'reserved');
    });
  },
);

// Whether another group holds a folder is not a confined agent's to learn, so a clash whose suffix
// overflows is found only after authorization: on the approved replay, or directly in global scope.
describe('create_agent — from a template', () => {
  afterEach(() => {
    expect(mockRequestApproval).not.toHaveBeenCalled();
    expect(mockEnsureTemplateLocal).not.toHaveBeenCalled();
    expect(mockCreateAgentFromTemplate).not.toHaveBeenCalled();
    expect(mockCreateAgentGroup).not.toHaveBeenCalled();
    expect(mockInitGroupFilesystem).not.toHaveBeenCalled();
    expect(mockWriteDestinations).not.toHaveBeenCalled();
  });

  it.each(['global', 'group'])('refuses unverified templates before authorization (%s)', async (cli_scope) => {
    mockGetContainerConfig.mockReturnValue({ cli_scope });
    for (const template of ['local/one', 'sales/sdr', '', null, { ref: 'local/one' }]) {
      await runCreateAgent({ name: 'Scout', template, instructions: 'help', version: 'a'.repeat(40), manifest: {} });
      expect(notifyTexts().at(-1)).toContain('immutable template');
    }
    expect(mockGetContainerConfig).not.toHaveBeenCalled();
  });

  it('does not let wrapper cards silently drop a template', async () => {
    const { createAgentHoldPayload, templateApprovalNote } = await import('./create-agent.js');
    const request = { name: 'Scout', template: 'local/one', instructions: 'help' };
    expect(() => createAgentHoldPayload(request)).toThrow('immutable template');
    expect(() => templateApprovalNote(request)).toThrow('immutable template');
  });
});
