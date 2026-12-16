import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { DATA_DIR } from './config.js';
import { closeDb, createAgentGroup, createMessagingGroup, initTestDb, runMigrations } from './db/index.js';
import { resolveSession, writeOutboundDirect, withExistingMailboxSession } from './session-manager.js';
import { deliverToSessions, setDeliveryAdapter, setDeliveryJournal, RetireOutbound } from './delivery.js';
vi.mock('./config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./config.js')>();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-origin-'));
  return { ...actual, DATA_DIR: root, GROUPS_DIR: path.join(root, 'groups') };
});
beforeEach(async () => {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  await runMigrations(await initTestDb());
  const created_at = new Date().toISOString();
  await createAgentGroup({ id: 'origin', name: 'Origin', folder: 'origin', agent_provider: null, created_at });
  await createMessagingGroup({
    id: 'private',
    channel_type: 'telegram',
    platform_id: 'telegram:123',
    name: 'Private',
    is_group: 0,
    unknown_sender_policy: 'public',
    created_at,
  });
});
afterEach(async () => {
  setDeliveryJournal();
  await closeDb();
  if (path.basename(DATA_DIR).startsWith('delivery-origin-')) fs.rmSync(DATA_DIR, { recursive: true, force: true });
});
async function fixture() {
  const { session } = await resolveSession('origin', 'private', null, 'per-thread');
  const sent: string[] = [];
  setDeliveryAdapter({
    deliver: async (_c, _p, _t, _k, content) => {
      sent.push(JSON.parse(content).text);
      return 'receipt';
    },
  });
  return {
    sent,
    enqueue: (id: string) =>
      writeOutboundDirect('origin', session.id, {
        id,
        kind: 'chat',
        platformId: 'telegram:123',
        channelType: 'telegram',
        threadId: null,
        content: JSON.stringify({ text: id }),
      }),
    drain: () => deliverToSessions([session]),
    pending: () =>
      withExistingMailboxSession('origin', session.id, (box) =>
        box.getDueMessages(box.getDeliveredIds(), { includeNotYetDue: true }).map((m) => m.id),
      ),
  };
}
it.each(['duplicate', 'withdrawn', 'unattributed'] as const)(
  'terminal %s cannot hold or retry ahead of unrelated rows',
  async (reason) => {
    const { sent, enqueue, drain, pending } = await fixture();
    const seen: string[] = [];
    setDeliveryJournal((event) => {
      if (event.phase !== 'submit') return;
      seen.push(event.messageId);
      if (event.messageId === 'continuation-first') throw new RetireOutbound(reason);
    });
    await enqueue('continuation-first');
    await enqueue('ordinary');
    await drain();
    expect(sent).toEqual(['ordinary']);
    expect(await pending()).toEqual([]);
    await drain();
    expect(seen).toEqual(['continuation-first', 'ordinary']);
  },
);
it('a real direct writer can race the host journal snapshot without an originating turn', async () => {
  const { sent, enqueue, drain, pending } = await fixture();
  const observed: string[] = [];
  function signal() {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    return { resolve, promise };
  }
  const started = signal();
  const release = signal();
  setDeliveryJournal(async (event) => {
    if (event.phase !== 'submit') return;
    observed.push(event.messageId);
    expect(event.replyTo).toBeNull();
    if (event.messageId === 'continuation-first') {
      started.resolve();
      await release.promise;
    }
  });
  await enqueue('continuation-first');
  const draining = drain();
  await started.promise;
  try {
    expect(await pending()).toEqual(['continuation-first']);
    await enqueue('late');
    expect(await pending()).toEqual(['continuation-first', 'late']);
  } finally {
    release.resolve();
    await draining;
  }
  await drain();
  expect(observed).toEqual(['continuation-first', 'late']);
  expect(sent).toEqual(observed);
});
