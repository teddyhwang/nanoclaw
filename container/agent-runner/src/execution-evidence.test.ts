import { afterEach, it, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { closeSessionDb, initTestSessionDb } from './mailbox/sqlite/connection.js';
import { getPendingMessages, markProcessing } from './db/messages-in.js';
import { runPollLoop } from './poll-loop.js';
import { runScript } from './scheduling/task-script.js';
import type { ProviderEvent } from './providers/types.js';
afterEach(() => closeSessionDb());
function fixture() {
  const { inbound, outbound } = initTestSessionDb();
  const ts = new Date().toISOString();
  inbound
    .prepare(
      "INSERT INTO messages_in(id,seq,kind,timestamp,status,[trigger],channel_type,platform_id,content) VALUES('fixture',2,'chat',?,'pending',1,'slack','fixture-channel',?)",
    )
    .run(ts, JSON.stringify({ senderId: 'fixture-sender', text: 'synthetic' }));
  inbound.exec('CREATE TABLE evidence_admission_v1(binding TEXT PRIMARY KEY,occurrence TEXT,revision TEXT)');
  inbound.prepare('INSERT INTO evidence_admission_v1 VALUES(?,?,NULL)').run(
    createHash('sha256')
      .update(JSON.stringify(['fixture', 'chat', ts, 2]))
      .digest('hex'),
    'a'.repeat(64),
  );
  return outbound;
}
it('claim alone produces no evidence; real child spawn and close are separate from provider and delivery', async () => {
  const db = fixture();
  getPendingMessages();
  markProcessing(['fixture']);
  expect(db.prepare("SELECT name FROM sqlite_master WHERE name='evidence_execution_v1'").all()).toHaveLength(0);
  await runScript("echo '{}'", 'fixture');
  expect(db.prepare('select stage,outcome from evidence_execution_v1').all()).toEqual([
    { stage: 'script', outcome: 'returned' },
  ]);
});
it('provider dispatch precedes its result and stop does not synthesize another result', async () => {
  const db = fixture();
  const ac = new AbortController();
  const states: unknown[] = [];
  async function* events(): AsyncGenerator<ProviderEvent> {
    states.push(db.prepare('select stage,outcome from evidence_execution_v1').get());
    yield { type: 'result', text: '' };
    ac.abort();
  }
  await runPollLoop({
    provider: {
      registerMemorySessionHook: () => {},
      isSessionInvalid: () => false,
      query: () => ({ events: events(), push: () => {}, end: () => {}, abort: () => {} }),
    },
    providerContract: { textDelivery: 'mid-turn-complete', commands: { formatting: 'xml' } },
    providerName: 'mock',
    cwd: '/workspace/agent',
    signal: ac.signal,
  });
  expect(states).toEqual([{ stage: 'provider', outcome: null }]);
  expect(db.prepare('select stage,outcome from evidence_execution_v1').all()).toEqual([
    { stage: 'provider', outcome: 'returned' },
  ]);
});
