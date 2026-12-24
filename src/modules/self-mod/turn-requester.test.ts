/**
 * install_packages, add_mcp_server and create_agent through the real delivery
 * poll: they run once for a verified owner or admin of the agent, never for a
 * group member or an unverified turn, and ask for no approval.
 */
import Database from 'better-sqlite3';
import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { TEST_DIR, install, mcp, create, notify, card } = vi.hoisted(() => ({
  TEST_DIR: '/tmp/nanoclaw-test-turn-requester',
  install: vi.fn(),
  mcp: vi.fn(),
  create: vi.fn(),
  notify: vi.fn(),
  card: vi.fn(),
}));
vi.mock('../../container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  killContainer: vi.fn(),
  buildAgentGroupImage: vi.fn(),
}));
vi.mock('../../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config.js')>()),
  DATA_DIR: TEST_DIR,
  GROUPS_DIR: `${TEST_DIR}/groups`,
}));
vi.mock('./apply.js', () => ({ applyInstallPackages: install, applyAddMcpServer: mcp }));
vi.mock('../agent-to-agent/create-agent.js', () => ({ createAgent: create, validateCreateAgent: () => true }));
vi.mock('../approvals/index.js', () => ({
  notifyAgent: notify,
  requestApproval: card,
  registerApprovalHandler: vi.fn(),
}));
vi.mock('./mcp-review.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./mcp-review.js')>();
  return { ...actual, reviewMcpServer: actual.createMcpReviewer([{ name: 'docs', command: 'fixture' }]) };
});

import { closeDb, createAgentGroup, createMessagingGroup, initTestDb, runMigrations } from '../../db/index.js';
import { deliverSessionMessages, setDeliveryAdapter } from '../../delivery.js';
import { DockerSessionDriver } from '../../drivers/docker-driver.js';
import { resetSessionDriver } from '../../drivers/index.js';
import { FIXTURE_POLICY } from '../../drivers/spec-fixture.js';
import { outboundDbPath } from '../../mailbox/sqlite/paths.js';
import { resolveSession } from '../../session-manager.js';
import { grantRole } from '../permissions/db/user-roles.js';
import { upsertUser } from '../permissions/db/users.js';
import { OWNER_ONLY, setTurnRequesterResolver } from '../permissions/turn-requester.js';
import './index.js';
import '../agent-to-agent/index.js';

const now = () => new Date().toISOString();
const ACTIONS = [
  { action: 'install_packages', apt: ['jq'], npm: [], reason: 'test' },
  { action: 'add_mcp_server', name: 'docs', command: 'fixture', args: [], env: {} },
  { action: 'create_agent', name: 'Scout' },
];
const ran = () => [install, mcp, create].map((f) => f.mock.calls.length);

beforeEach(async () => {
  vi.clearAllMocks();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  await runMigrations(await initTestDb());
  resetSessionDriver(new DockerSessionDriver(FIXTURE_POLICY));
  setDeliveryAdapter({ deliver: vi.fn(async () => 'receipt') });
  await createAgentGroup({ id: 'ag-1', name: 'A', folder: 'a', agent_provider: null, created_at: now() });
  await createMessagingGroup({
    id: 'mg-1',
    channel_type: 'telegram',
    platform_id: 'telegram:1',
    name: 'Group',
    is_group: 1,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
  for (const [id, role, group] of [
    ['telegram:owner', 'owner', null],
    ['telegram:admin', 'admin', 'ag-1'],
    ['telegram:member', null, null],
  ] as const) {
    await upsertUser({ id, kind: 'telegram', display_name: id, created_at: now() });
    if (role) await grantRole({ user_id: id, role, agent_group_id: group, granted_by: null, granted_at: now() });
  }
});

afterEach(async () => {
  setTurnRequesterResolver(null);
  resetSessionDriver(null);
  await closeDb();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

async function askAllThreeTwice(): Promise<void> {
  const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
  const db = new Database(outboundDbPath('ag-1', session.id));
  for (const [i, content] of ACTIONS.entries()) {
    db.prepare("INSERT INTO messages_out (id,timestamp,kind,content) VALUES (?,datetime('now'),'system',?)").run(
      `out-${i}`,
      // Text from the agent claiming an identity counts for nothing.
      JSON.stringify(content.action === 'add_mcp_server' ? content : { ...content, userId: 'telegram:owner' }),
    );
  }
  db.close();
  await deliverSessionMessages(session);
  await deliverSessionMessages(session);
}

describe('owner-only agent changes, with no card', () => {
  it.each(['owner', 'admin'])("runs each once for the %s's request, also when delivery repeats", async (who) => {
    setTurnRequesterResolver(() => [who]);
    await askAllThreeTwice();
    expect(ran()).toEqual([1, 1, 1]);
    expect(card).not.toHaveBeenCalled();
  });

  it.each([
    ['a group member', ['member']],
    ['an unverified turn', []],
    ['a host that verifies nobody', null],
  ])('runs nothing for %s and tells the agent why', async (_who, ids) => {
    if (ids) setTurnRequesterResolver(() => ids);
    await askAllThreeTwice();
    expect(ran()).toEqual([0, 0, 0]);
    expect(card).not.toHaveBeenCalled();
    expect(notify.mock.calls.map((c) => c[1])).toEqual(
      ['install_packages', 'add_mcp_server', 'create_agent'].map((a) => `${a} denied: ${OWNER_ONLY}`),
    );
  });
});
