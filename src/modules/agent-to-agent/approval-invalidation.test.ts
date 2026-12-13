import { afterEach, beforeEach, expect, it } from 'vitest';
import { createAgentGroup } from '../../db/agent-groups.js';
import { closeDb, initSqliteTestDb } from '../../db/connection.js';
import { runMigrations } from '../../db/migrations/index.js';
import { createPendingApproval, createSession, getPendingApproval } from '../../db/sessions.js';
import { guard } from '../../guard/index.js';
import { agentsCreate } from './guard.js';
import type { PendingApproval } from '../../types.js';
import { grantRole, revokeRole } from '../permissions/db/user-roles.js';
import { upsertUser } from '../permissions/db/users.js';
import { setMessagePolicy } from './db/agent-message-policies.js';

const stamp = new Date().toISOString();
const user = 'test:admin';
const globalAdmin = {
  user_id: user,
  role: 'admin' as const,
  granted_by: null,
  granted_at: stamp,
  agent_group_id: null,
};

beforeEach(async () => {
  const db = await initSqliteTestDb();
  await runMigrations(db);
  await upsertUser({ id: user, kind: 'test', display_name: 'Test', created_at: stamp });
  for (const id of ['a', 'b']) {
    await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: stamp });
    await createSession({
      id: `session-${id}`,
      agent_group_id: id,
      messaging_group_id: null,
      thread_id: null,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: stamp,
    });
  }
});

afterEach(closeDb);

async function hold(id: string, group: string, overrides: Partial<PendingApproval> = {}) {
  await createPendingApproval({
    approval_id: id,
    request_id: id,
    session_id: `session-${group}`,
    approver_user_id: user,
    action: 'create_agent',
    payload: '{}',
    title: 'Synthetic',
    options_json: '[]',
    created_at: stamp,
    ...overrides,
  });
}

async function status(id: string) {
  return (await getPendingApproval(id))?.status;
}

it('accepts only a fresh exact creation grant and never revives it after owner regrant', async () => {
  const owner = { ...globalAdmin, role: 'owner' as const };
  await grantRole(owner);
  const payload = { name: 'Synthetic', template: 'basic', instructions: 'original' };
  await hold('creation', 'a', { status: 'approved', payload: JSON.stringify(payload) });
  const grant = (await getPendingApproval('creation'))!;
  const actor = { kind: 'agent' as const, agentGroupId: 'a', sessionId: 'session-a' };
  const replay = (request = payload) => guard(agentsCreate, { actor, payload: request, grant });
  expect((await replay()).effect).toBe('allow');
  expect((await replay({ ...payload, instructions: 'changed' })).effect).toBe('deny');
  await revokeRole(user, 'owner', null);
  await grantRole(owner);
  expect((await replay()).effect).toBe('deny');
});

it('expires only creations that lost authority, even after regrant', async () => {
  await grantRole(globalAdmin);
  await grantRole({ ...globalAdmin, agent_group_id: 'a' });
  await hold('covered', 'a');
  await hold('pending', 'b');
  await hold('claimed', 'b', { status: 'approved' });
  await hold('other', 'b', { approver_user_id: 'test:other' });
  await hold('unrelated', 'b', { action: 'install_packages' });
  await hold('terminal', 'b', { status: 'rejected' });
  await hold('named', 'b', { action: 'a2a_message_gate' });
  await revokeRole(user, 'admin', null);
  expect(await status('pending')).toBe('expired');
  expect(await status('claimed')).toBe('expired');
  await grantRole(globalAdmin);
  expect(await status('claimed')).toBe('expired');
  expect(await status('terminal')).toBe('rejected');
  for (const id of ['covered', 'other', 'unrelated', 'named']) expect(await status(id)).toBe('pending');
});

it('scopes revocation and prevents a later role grant from authorizing old cards', async () => {
  await grantRole({ ...globalAdmin, agent_group_id: 'a' });
  await hold('scoped', 'a');
  await hold('prior', 'b');
  await revokeRole(user, 'admin', 'a');
  expect(await status('scoped')).toBe('expired');
  expect(await status('prior')).toBe('pending');
  await grantRole({ ...globalAdmin, role: 'owner' });
  expect(await status('prior')).toBe('expired');
});

it('expires only the renewed direction and leaves unrelated or malformed requests alone', async () => {
  await setMessagePolicy('a', 'b', user, stamp);
  const action = 'a2a_message_gate';
  await hold('forward', 'a', { action, payload: JSON.stringify({ sourceAgentGroupId: 'a', platform_id: 'b' }) });
  await hold('reverse', 'b', { action, payload: JSON.stringify({ sourceAgentGroupId: 'b', platform_id: 'a' }) });
  await hold('invalid', 'a', { action, payload: '{' });
  await setMessagePolicy('a', 'b', user, stamp);
  expect(await status('forward')).toBe('expired');
  expect(await status('reverse')).toBe('pending');
  expect(await status('invalid')).toBe('pending');
});
