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
import { getDeliveryAction } from '../../delivery.js';

const SESSION = { id: 'sess-1', agent_group_id: 'ag-1' } as Session;

async function runCreateAgent(content: Record<string, unknown>): Promise<void> {
  const wrapped = getDeliveryAction('create_agent');
  expect(wrapped).toBeDefined();
  await wrapped!(content, SESSION);
}

function liveGrant(approvalId: string, payload: Record<string, unknown>): PendingApproval {
  const row = {
    approval_id: approvalId,
    session_id: SESSION.id,
    request_id: approvalId,
    action: 'create_agent',
    payload: JSON.stringify(payload),
    created_at: new Date().toISOString(),
    agent_group_id: 'ag-1',
    channel_type: null,
    platform_id: null,
    platform_message_id: null,
    expires_at: null,
    status: 'approved',
    title: '',
    options_json: '[]',
    approver_user_id: 'telegram:admin',
  } as PendingApproval;
  liveApprovals.set(approvalId, row);
  return row;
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

describe('create_agent — proposal limits and approval content', () => {
  beforeEach(() => {
    mockGetContainerConfig.mockReturnValue({ cli_scope: 'group' });
  });

  it.each([
    { name: 'S' + 'é'.repeat(64) },
    { name: 'Scout', instructions: 'é'.repeat(512) + ' ' },
    { name: 'Scout', template: 'sales/sdr', instructions: 'x'.repeat(1025) },
    { name: 'Scout', extra: { value: 'é'.repeat(2048) } },
  ])('refuses over-budget request %# before consulting the guard', async (content) => {
    await runCreateAgent(content);
    expect(mockGetContainerConfig).not.toHaveBeenCalled();
    expect(mockRequestApproval).not.toHaveBeenCalled();
    expect(mockCreateAgentGroup).not.toHaveBeenCalled();
    expect(notifyTexts().at(-1)).toContain('byte limits');
  });

  it('accepts the exact UTF-8 limits, including serialized extra fields', async () => {
    const content = { name: 'A' + 'é'.repeat(63) + 'B', instructions: 'é'.repeat(512), extra: '' };
    content.extra = 'x'.repeat(4096 - Buffer.byteLength(JSON.stringify(content)));
    await runCreateAgent(content);
    expect(mockRequestApproval).toHaveBeenCalledTimes(1);
    expect(mockRequestApproval.mock.calls[0][0].question).toContain(content.instructions);
    await runCreateAgent({ ...content, extra: content.extra + 'x' });
    expect(mockGetContainerConfig).toHaveBeenCalledTimes(1);
    expect(mockRequestApproval).toHaveBeenCalledTimes(1);
  });

  it('shows and replays the same complete, normalized instructions', async () => {
    const instructions = 'Plan\n`review`\u200b then finish';
    await runCreateAgent({ name: 'Scout', instructions: '  ' + instructions + '\n' });
    const { payload, question } = mockRequestApproval.mock.calls[0][0];
    expect(payload).toEqual({ name: 'Scout', instructions });
    expect(question).toContain('Instructions: "Plan\\n\\u0060review\\u0060\\u200b then finish"');
    await approvalHandlers.get('create_agent')!({
      session: SESSION,
      payload,
      approval: liveGrant('approved', payload),
      userId: 'telegram:admin',
      notify: vi.fn(),
    });
    expect(mockInitGroupFilesystem).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ instructions }));
  });

  it('rejects instructions that cannot round-trip through UTF-8 staging', async () => {
    await runCreateAgent({ name: 'Scout', instructions: 'plan\ud800' });
    expect(mockRequestApproval).not.toHaveBeenCalled();
    expect(notifyTexts().at(-1)).toContain('Unicode');
  });

  it('binds the entire instruction tail at the byte limit', async () => {
    const prefix = 'a'.repeat(1023);
    await runCreateAgent({ name: 'Scout', instructions: prefix + 'A' });
    const { payload, question } = mockRequestApproval.mock.calls[0][0];
    expect(question).toContain(`"${prefix}A"`);
    await approvalHandlers.get('create_agent')!({
      session: SESSION,
      payload: { ...payload, instructions: prefix + 'B' },
      approval: liveGrant('changed-tail', payload),
      userId: 'telegram:admin',
      notify: vi.fn(),
    });
    expect(mockCreateAgentGroup).not.toHaveBeenCalled();
  });

  it('refuses rather than truncating a card expanded by escaping', async () => {
    await runCreateAgent({ name: 'Scout', instructions: '`'.repeat(400) });
    expect(mockRequestApproval).not.toHaveBeenCalled();
    expect(notifyTexts().at(-1)).toContain('too long to show in full');
  });

  it('deduplicates normalized proposals during dispatch and from stored rows', async () => {
    const proposal = { name: 'Scout', instructions: 'help' };
    await Promise.all([runCreateAgent(proposal), runCreateAgent({ ...proposal, instructions: ' help ' })]);
    expect(mockRequestApproval).toHaveBeenCalledTimes(1);
    pendingRows.mockResolvedValue([
      { session_id: SESSION.id, payload: JSON.stringify({ ...proposal, __deliveryMessageId: 'prior' }) },
    ]);
    await runCreateAgent(proposal);
    expect(mockRequestApproval).toHaveBeenCalledTimes(1);
    await runCreateAgent({ ...proposal, instructions: 'different' });
    expect(mockRequestApproval).toHaveBeenCalledTimes(2);
  });

  it('bounds pending proposals per session and across sessions of the same source group', async () => {
    const rows = (ids: string[]) =>
      ids.map((session_id, i) => ({ session_id, payload: JSON.stringify({ name: 'Other' + i }) }));
    pendingRows
      .mockResolvedValueOnce(rows([SESSION.id, SESSION.id]))
      .mockResolvedValueOnce(rows(['a', 'b', 'c', 'd']))
      .mockResolvedValueOnce(rows(['a', 'b', 'c']));
    for (const count of [0, 0, 1]) {
      await runCreateAgent({ name: 'Scout' });
      expect(mockRequestApproval).toHaveBeenCalledTimes(count);
    }
    expect(pendingRows).toHaveBeenCalledWith(
      expect.stringContaining('s.agent_group_id = ?'),
      SESSION.agent_group_id,
      expect.any(String),
      expect.any(String),
      4,
    );
  });

  it('bounds concurrent distinct proposals and releases reservations after delivery', async () => {
    await Promise.all(['One', 'Two', 'Three'].map((name) => runCreateAgent({ name })));
    expect(mockRequestApproval).toHaveBeenCalledTimes(2);
    await runCreateAgent({ name: 'Three' });
    expect(mockRequestApproval).toHaveBeenCalledTimes(3);
  });
});

describe('create_agent — guard-based authorization (wrapped delivery action)', () => {
  it('global scope: creates directly, no approval requested', async () => {
    mockGetContainerConfig.mockReturnValue({ cli_scope: 'global' });

    await runCreateAgent({ name: 'Scout', instructions: 'help' });

    expect(mockRequestApproval).not.toHaveBeenCalled();
    expect(mockCreateAgentGroup).toHaveBeenCalledTimes(1);
    expect(mockInitGroupFilesystem).toHaveBeenCalledTimes(1);
  });

  it('child inherits the creator provider (codex parent → codex child)', async () => {
    // A subagent must run on the same authenticated runtime as its creator —
    // on a codex-only install a claude default would 401. The provider is
    // passed to initGroupFilesystem, which stamps the child's config row.
    // Red-on-delete: dropping the inheritance lets the child fall through to the
    // instance default instead of codex.
    mockGetContainerConfig.mockReturnValue({ cli_scope: 'global', provider: 'codex' });

    await runCreateAgent({ name: 'Scout', instructions: 'help' });

    expect(mockInitGroupFilesystem).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ provider: 'codex' }),
    );
  });

  it('claude creator pins the child to claude, not the instance default', async () => {
    mockGetContainerConfig.mockReturnValue({ cli_scope: 'global' }); // parent has no explicit provider

    await runCreateAgent({ name: 'Scout', instructions: 'help' });

    // The child inherits the parent's EFFECTIVE provider (claude), passed
    // explicitly so it never falls through to a non-claude instance default.
    expect(mockInitGroupFilesystem).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ provider: 'claude' }),
    );
  });

  it('group scope (default): requires approval, does NOT create directly', async () => {
    mockGetContainerConfig.mockReturnValue({ cli_scope: 'group' });

    await runCreateAgent({ name: 'Scout', instructions: 'help' });

    expect(mockRequestApproval).toHaveBeenCalledTimes(1);
    expect(mockRequestApproval.mock.calls[0][0]).toMatchObject({ action: 'create_agent' });
    expect(mockCreateAgentGroup).not.toHaveBeenCalled();
    expect(mockInitGroupFilesystem).not.toHaveBeenCalled();
  });

  it('quotes the requested agent name in the card title and question', async () => {
    mockGetContainerConfig.mockReturnValue({ cli_scope: 'group' });

    await runCreateAgent({ name: 'Scout\nApproved', instructions: 'help' });

    const opts = mockRequestApproval.mock.calls[0][0] as { title: string; question: string };
    expect(opts.title).toBe('Create agent: "Scout\\nApproved"');
    expect(opts.question).toContain('sub-agent "Scout\\nApproved"');
  });

  it('missing config: fails closed to approval (no direct create)', async () => {
    mockGetContainerConfig.mockReturnValue(undefined);

    await runCreateAgent({ name: 'Scout' });

    expect(mockRequestApproval).toHaveBeenCalledTimes(1);
    expect(mockCreateAgentGroup).not.toHaveBeenCalled();
  });

  it('disabled/other scope: requires approval', async () => {
    mockGetContainerConfig.mockReturnValue({ cli_scope: 'disabled' });

    await runCreateAgent({ name: 'Scout' });

    expect(mockRequestApproval).toHaveBeenCalledTimes(1);
    expect(mockCreateAgentGroup).not.toHaveBeenCalled();
  });

  it('empty name: neither creates nor requests approval', async () => {
    mockGetContainerConfig.mockReturnValue({ cli_scope: 'global' });

    await runCreateAgent({ name: '' });

    expect(mockRequestApproval).not.toHaveBeenCalled();
    expect(mockCreateAgentGroup).not.toHaveBeenCalled();
  });

  it('skips deleted-group residue on disk when minting the folder (A4)', async () => {
    // groups/scout exists on disk but no DB row claims it (the mocked
    // getAgentGroupByFolder always returns undefined) — exactly the state
    // `ncl groups delete` leaves behind. The dedupe loop must treat disk
    // presence as taken and mint scout-2, never adopt the residue.
    mockGetContainerConfig.mockReturnValue({ cli_scope: 'global' });
    fs.mkdirSync(path.join(A2A_TEST_ROOT, 'groups', 'scout'), { recursive: true });
    try {
      await runCreateAgent({ name: 'Scout', instructions: 'help' });

      expect(mockCreateAgentGroup).toHaveBeenCalledTimes(1);
      expect(mockCreateAgentGroup.mock.calls[0][0]).toMatchObject({ folder: 'scout-2' });
    } finally {
      fs.rmSync(A2A_TEST_ROOT, { recursive: true, force: true });
    }
  });
});

// What the name alone decides is refused before the hold, so no admin is carded for it.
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
describe('create_agent — a taken folder is found after authorization', () => {
  afterEach(() => {
    fs.rmSync(A2A_TEST_ROOT, { recursive: true, force: true });
  });

  async function approve(payload: Record<string, unknown>): Promise<void> {
    await approvalHandlers.get('create_agent')!({
      session: SESSION,
      payload,
      approval: liveGrant('appr-ca-taken', payload),
      userId: 'telegram:admin',
      notify: vi.fn(),
    });
  }

  it('group scope: a taken and a free name get the same card', async () => {
    mockGetContainerConfig.mockReturnValue({ cli_scope: 'group' });
    const name = 'b'.repeat(62);
    await runCreateAgent({ name });
    fs.mkdirSync(path.join(A2A_TEST_ROOT, 'groups', name), { recursive: true });
    await runCreateAgent({ name });

    expect(mockRequestApproval).toHaveBeenCalledTimes(2);
    expect(notifyTexts()).toEqual([]);
  });

  it('group scope: the approved replay refuses the overflowing suffix, saying the name is taken', async () => {
    mockGetContainerConfig.mockReturnValue({ cli_scope: 'group' });
    const name = 'b'.repeat(62);
    fs.mkdirSync(path.join(A2A_TEST_ROOT, 'groups', name), { recursive: true });

    await runCreateAgent({ name });
    await approve({ name, instructions: null });

    expect(mockRequestApproval).toHaveBeenCalledTimes(1);
    expect(mockCreateAgentGroup).not.toHaveBeenCalled();
    expect(notifyTexts()).toEqual([
      `Cannot create agent "${name}": Invalid group folder "${name}-2" — too long: 64 characters, at most 63 ("${name}" is already taken). Nothing was created.`,
    ]);
  });

  it('global scope: refused at once, saying the name is taken', async () => {
    mockGetContainerConfig.mockReturnValue({ cli_scope: 'global' });
    const name = 'b'.repeat(62);
    fs.mkdirSync(path.join(A2A_TEST_ROOT, 'groups', name), { recursive: true });

    await runCreateAgent({ name });

    expect(mockRequestApproval).not.toHaveBeenCalled();
    expect(mockCreateAgentGroup).not.toHaveBeenCalled();
    expect(notifyTexts().at(-1)).toContain(`("${name}" is already taken). Nothing was created.`);
  });
});

// An install migrated from v1 can hold an agent "Global" under global-2; asking for it again must
// reach the create (its collision answer, or a wrapper's resume), not the folder refusal.
describe('create_agent — a name the requester already has', () => {
  beforeEach(() => {
    existingDestinations.add('ag-1/global');
  });
  afterEach(() => {
    existingDestinations.clear();
  });

  it('gets the collision answer, not the folder reason (global scope)', async () => {
    mockGetContainerConfig.mockReturnValue({ cli_scope: 'global' });

    await runCreateAgent({ name: 'Global' });

    expect(mockCreateAgentGroup).not.toHaveBeenCalled();
    expect(notifyTexts()).toEqual(['Cannot create agent "Global": you already have a destination named "global".']);
  });

  it('is held for the admin as before (group scope)', async () => {
    mockGetContainerConfig.mockReturnValue({ cli_scope: 'group' });

    await runCreateAgent({ name: 'Global' });

    expect(mockRequestApproval).toHaveBeenCalledTimes(1);
    expect(notifyTexts()).toEqual([]);
  });
});

describe('create_agent — the folder limit', () => {
  it('a name at the limit is created', async () => {
    mockGetContainerConfig.mockReturnValue({ cli_scope: 'global' });
    const name = 'a'.repeat(63);

    await runCreateAgent({ name });

    expect(mockCreateAgentGroup.mock.calls[0][0]).toMatchObject({ folder: name });
  });

  it('a name taken between the card and the approval is refused on the approved replay', async () => {
    mockGetContainerConfig.mockReturnValue({ cli_scope: 'group' });
    const name = 'e'.repeat(62);
    await runCreateAgent({ name });
    expect(mockRequestApproval).toHaveBeenCalledTimes(1);

    fs.mkdirSync(path.join(A2A_TEST_ROOT, 'groups', name), { recursive: true });
    try {
      const payload = { name, instructions: null };
      await approvalHandlers.get('create_agent')!({
        session: SESSION,
        payload,
        approval: liveGrant('appr-ca-race', payload),
        userId: 'telegram:admin',
        notify: vi.fn(),
      });

      expect(mockCreateAgentGroup).not.toHaveBeenCalled();
      expect(mockRequestApproval).toHaveBeenCalledTimes(1);
      expect(notifyTexts().at(-1)).toContain(`("${name}" is already taken). Nothing was created.`);
    } finally {
      fs.rmSync(A2A_TEST_ROOT, { recursive: true, force: true });
    }
  });
});

describe('create_agent — approved replay (grant-carrying re-entry)', () => {
  it('valid grant executes exactly once — decide hold is satisfied, create runs', async () => {
    mockGetContainerConfig.mockReturnValue({ cli_scope: 'group' });
    const payload = { name: 'Scout', instructions: 'help' };
    const approval = liveGrant('appr-ca-1', payload);

    const continuation = approvalHandlers.get('create_agent');
    expect(continuation).toBeDefined();
    await continuation!({ session: SESSION, payload, approval, userId: 'telegram:admin', notify: vi.fn() });

    expect(mockCreateAgentGroup).toHaveBeenCalledTimes(1);
    expect(mockRequestApproval).not.toHaveBeenCalled(); // no second card
  });

  it.each(['role revoked', 'expired', 'not approved', 'new instructions', 'other session'] as const)(
    'refuses replay after %s even with a scope upgrade',
    async (reason) => {
      mockGetContainerConfig.mockReturnValue({ cli_scope: 'global' });
      const payload = { name: 'Scout', instructions: 'help' };
      const approval = liveGrant('appr-changed', payload);
      if (reason === 'role revoked') adminCheck.mockResolvedValueOnce(false);
      if (reason === 'expired') approval.created_at = new Date(Date.now() - 16 * 60_000).toISOString();
      if (reason === 'not approved') approval.status = 'pending';
      if (reason === 'other session') approval.session_id = 'other';
      if (reason === 'new instructions') payload.instructions = 'changed';
      await approvalHandlers.get('create_agent')!({
        session: SESSION,
        payload,
        approval,
        userId: 'telegram:admin',
        notify: vi.fn(),
      });
      if (reason === 'role revoked') expect(adminCheck).toHaveBeenCalledWith('telegram:admin', SESSION.agent_group_id);
      expect(mockCreateAgentGroup).not.toHaveBeenCalled();
      expect(mockRequestApproval).not.toHaveBeenCalled();
    },
  );

  it('dead grant (row already resolved) refuses the replay', async () => {
    mockGetContainerConfig.mockReturnValue({ cli_scope: 'group' });
    const payload = { name: 'Scout', instructions: 'help' };
    const approval = liveGrant('appr-ca-2', payload);
    liveApprovals.delete('appr-ca-2'); // resolution consumed the row

    await approvalHandlers.get('create_agent')!({
      session: SESSION,
      payload,
      approval,
      userId: 'telegram:admin',
      notify: vi.fn(),
    });

    expect(mockCreateAgentGroup).not.toHaveBeenCalled();
    expect(mockRequestApproval).not.toHaveBeenCalled(); // refused, not re-held
  });

  it('mismatched grant (approved for a different name) refuses the replay', async () => {
    mockGetContainerConfig.mockReturnValue({ cli_scope: 'group' });
    const approval = liveGrant('appr-ca-3', { name: 'OtherAgent' });

    await approvalHandlers.get('create_agent')!({
      session: SESSION,
      payload: { name: 'Scout' },
      approval,
      userId: 'telegram:admin',
      notify: vi.fn(),
    });

    expect(mockCreateAgentGroup).not.toHaveBeenCalled();
    expect(mockRequestApproval).not.toHaveBeenCalled();
  });
});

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

  it('refuses an approved legacy ref even after a scope upgrade', async () => {
    mockGetContainerConfig.mockReturnValue({ cli_scope: 'global' });
    const approval = liveGrant('appr-tpl-1', { name: 'SDR', template: 'sales/sdr', instructions: null });

    await approvalHandlers.get('create_agent')!({
      session: SESSION,
      payload: JSON.parse(approval.payload),
      approval,
      userId: 'telegram:admin',
      notify: vi.fn(),
    });

    expect(notifyTexts().at(-1)).toContain('immutable template');
  });

  it('an approval for a plain create never covers a templated request', async () => {
    mockGetContainerConfig.mockReturnValue({ cli_scope: 'group' });
    const plain = liveGrant('appr-tpl-2', { name: 'SDR', instructions: null });

    await approvalHandlers.get('create_agent')!({
      session: SESSION,
      payload: { name: 'SDR', instructions: null, template: 'sales/sdr' },
      approval: plain,
      userId: 'telegram:admin',
      notify: vi.fn(),
    });

    expect(mockCreateAgentFromTemplate).not.toHaveBeenCalled();
  });
});
