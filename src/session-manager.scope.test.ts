import fs from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const testDir = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  return mkdtempSync(`${tmpdir()}/session-scope-`);
});
vi.mock('./config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./config.js')>()),
  DATA_DIR: testDir,
}));

import { closeDb, initSqliteTestDb } from './db/connection.js';
import { migrations, runMigrations } from './db/migrations/index.js';
import * as sessions from './db/sessions.js';
import { resolveSession, resolveTaskSession, withMailboxSession, writeSessionMessage } from './session-manager.js';
import type { Session } from './types.js';

const now = new Date().toISOString();
beforeEach(async () => {
  const db = await initSqliteTestDb();
  await runMigrations(db, migrations);
  await db.run("INSERT INTO agent_groups (id, name, folder, created_at) VALUES ('a','a','a',?)", now);
  for (const chat of ['m', 'other']) {
    await db.run(
      "INSERT INTO messaging_groups (id, channel_type, platform_id, instance, created_at) VALUES (?, 'test', ?, 'test', ?)",
      chat,
      chat,
      now,
    );
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  await closeDb();
  fs.rmSync(testDir, { recursive: true, force: true });
});

const resolve = (mode: NonNullable<Session['session_mode']>) => resolveSession('a', 'm', null, mode);
const legacy: Session = {
  id: 'legacy',
  agent_group_id: 'a',
  messaging_group_id: 'm',
  thread_id: null,
  session_mode: null,
  agent_provider: null,
  status: 'active',
  container_status: 'stopped',
  last_active: null,
  created_at: now,
};

it.each(['shared', 'agent-shared'] as const)(
  'keeps all three top-level scopes separate when %s is first',
  async (first) => {
    await sessions.createSession(legacy);
    await sessions.createSession({ ...legacy, id: 'unbound', messaging_group_id: null });
    const second = first === 'shared' ? 'agent-shared' : 'shared';
    const ids = new Set<string>();
    for (const mode of [first, second, 'per-thread'] as const) {
      const { session, created } = await resolve(mode);
      expect(created).toBe(true);
      expect(session.session_mode).toBe(mode);
      ids.add(session.id);
      expect(await resolve(mode)).toEqual({ session, created: false });
    }
    expect(ids.size).toBe(3);
    const shared = await resolve('agent-shared');
    expect(await resolveSession('a', 'other', 'ignored', 'agent-shared')).toEqual(shared);
    expect(await resolveSession('a', null, null, 'agent-shared')).toEqual(shared);
    expect(await sessions.getSession('legacy')).toEqual(legacy);
    expect(await sessions.getSession('unbound')).toMatchObject({
      messaging_group_id: null,
      session_mode: null,
      status: 'active',
    });
    const thread = await resolveSession('a', 'm', 't', 'per-thread');
    expect(thread.created).toBe(true);
    expect((await resolveSession('a', 'm', 't', 'per-thread')).session.id).toBe(thread.session.id);
    const task = await resolveTaskSession('a', 'daily');
    expect(task.created).toBe(true);
    expect((await resolveTaskSession('a', 'daily')).session.id).toBe(task.session.id);
    expect(await resolve('agent-shared')).toEqual(shared);
  },
);

it.each(['shared', 'per-thread', 'agent-shared'] as const)(
  'recovers only the %s winner after a concurrent insert',
  async (mode) => {
    await sessions.createSession(legacy);
    await resolve(mode === 'shared' ? 'agent-shared' : 'shared');
    const insert = sessions.createSession;
    vi.spyOn(sessions, 'createSession').mockImplementationOnce(async (row) => {
      await insert({ ...row, id: 'winner', messaging_group_id: mode === 'agent-shared' ? null : 'm' });
      await insert(row);
    });
    expect(await resolve(mode)).toMatchObject({
      created: false,
      session: { id: 'winner', session_mode: mode, messaging_group_id: 'm' },
    });
  },
);

it('carries pending chats only from a closed session with matching provenance', async () => {
  const pending = (id: string) =>
    withMailboxSession('a', id, (mailbox) =>
      mailbox.getRecentPendingTriggeringChats(new Date(0).toISOString()).map((row) => row.id),
    );
  for (const [index, mode] of (['shared', 'per-thread', 'agent-shared', null] as const).entries()) {
    const id = `old-${mode}`;
    await sessions.createSession({
      ...legacy,
      id,
      status: 'closed',
      session_mode: mode,
      created_at: new Date(index).toISOString(),
    });
    await writeSessionMessage('a', id, {
      id,
      kind: 'chat',
      timestamp: now,
      channelType: 'test',
      platformId: 'm',
      content: '{}',
    });
  }
  for (const mode of ['shared', 'per-thread', 'agent-shared'] as const) {
    expect(await pending((await resolve(mode)).session.id)).toEqual([`old-${mode}`]);
    expect(await pending(`old-${mode}`)).toEqual([]);
  }
  expect(await pending('old-null')).toEqual(['old-null']);
});
