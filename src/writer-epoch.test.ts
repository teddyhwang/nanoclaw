import { it, expect, afterEach, beforeEach } from 'vitest';
import { reserveWriter } from './writer-epoch.js';
import { startClaimedRuntime, claimSessionRun, killContainer } from './container-runner.js';
import { closeDb, initTestDb, runMigrations, createAgentGroup, createSession } from './db/index.js';
import { randomUUID } from 'node:crypto';
const sessionId = randomUUID(),
  agentGroupId = 'isolated',
  now = new Date().toISOString();
beforeEach(async () => {
  await runMigrations(await initTestDb());
  await createAgentGroup({ id: agentGroupId, name: 'Test', folder: 'test', agent_provider: null, created_at: now });
  await createSession({
    id: sessionId,
    agent_group_id: agentGroupId,
    messaging_group_id: null,
    thread_id: null,
    agent_provider: null,
    status: 'active',
    container_status: 'running',
    last_active: now,
    created_at: now,
  });
});
afterEach(async () => {
  await closeDb();
});
it.each(['early', 'duplicate', 'replacement', 'idle', 'interrupt'])('supervised generation: %s', async (mode) => {
  const name = randomUUID(),
    claim = await claimSessionRun(sessionId, name);
  let terminal!: () => void;
  const handle = {
    name,
    key: { sessionId, agentGroupId },
    onTerminal: (cb: () => void) => {
      terminal = cb;
    },
    start: async () => {
      if (mode === 'early') expect(reserveWriter(sessionId)).toBeUndefined();
    },
    stop: async () => terminal(),
  };
  const run = await startClaimedRuntime(
    handle as never,
    {
      controller: new AbortController(),
      lease: {
        contribution: {
          networkAccess: { endpoint: 'http://proxy:8080', target: { kind: 'runtime', identity: 'fixture' } },
        },
      },
    },
    claim!,
    () => {},
    () => {},
  );
  try {
    const reservation = reserveWriter(sessionId);
    if (mode === 'early') {
      expect(reservation).toBeUndefined();
      return;
    }
    expect(await reservation!.verified()).toBe(true);
    if (mode === 'duplicate') {
      expect(reserveWriter(sessionId)).toBeUndefined();
      expect(reservation!.current()).toBe(false);
    }
    if (mode === 'replacement') {
      await claimSessionRun(sessionId, 'other');
      expect(await reservation!.verified()).toBe(false);
    }
    expect(reservation!.spend(() => true)).toBe(false);
  } finally {
    killContainer(sessionId, mode === 'interrupt' ? 'user-stop' : 'idle-timeout');
    await run.finished;
    expect(reserveWriter(sessionId)).toBeUndefined();
  }
});
