import { afterEach, beforeEach, expect, it } from 'vitest';

import type { InboundEvent } from './channels/adapter.js';
import { closeDb, getDb, initSqliteTestDb } from './db/connection.js';
import { createMessagingGroupIfAbsent } from './db/messaging-groups.js';
import { runMigrations } from './db/migrations/index.js';
import { routeAdapterInbound, routeInbound } from './router.js';

beforeEach(async () => {
  await runMigrations(await initSqliteTestDb());
});
afterEach(closeDb);

function inbound(platformId: string): InboundEvent {
  return {
    channelType: 'telegram',
    platformId,
    threadId: null,
    message: {
      id: platformId,
      kind: 'chat-sdk',
      content: JSON.stringify({ sender: '999', receivingBotUserId: '999' }),
      timestamp: '2026-01-01T00:00:00Z',
      isMention: true,
    },
  };
}

const origins = () => getDb().all('SELECT * FROM messaging_group_origins');
const groups = () => getDb().all<{ id: string; name: string | null }>('SELECT id, name FROM messaging_groups');

it('records only the first default Telegram receiver and leaves the group untouched', async () => {
  const receiver = '12345678901234567890';
  await routeAdapterInbound(inbound('room'), receiver);
  const before = await groups();
  await routeAdapterInbound(inbound('room'), '2');
  expect(await groups()).toEqual(before);
  expect(before).toEqual([{ id: expect.any(String), name: null }]);
  expect(await origins()).toEqual([
    {
      messaging_group_id: before[0].id,
      channel_type: 'telegram',
      instance: 'telegram',
      platform_id: 'room',
      receiving_bot_user_id: receiver,
    },
  ]);
});

it('never infers or later fills a missing or invalid receiver', async () => {
  const invalid = [undefined, '', '0', '01', '-1', ' 1', '1.2', '1e2', '1'.repeat(21), 123 as unknown as string];
  for (const [index, value] of invalid.entries()) {
    await routeAdapterInbound(inbound(String(index)), value);
    await routeAdapterInbound(inbound(String(index)), '1');
  }
  expect(await groups()).toHaveLength(invalid.length);
  expect(await origins()).toEqual([]);
});

it('keeps other channels and named Telegram instances unstamped, and skips backfill and bots', async () => {
  await routeAdapterInbound({ ...inbound('a'), channelType: 'discord' }, '1');
  await routeAdapterInbound({ ...inbound('b'), instance: 'other' }, '1');
  expect(await groups()).toHaveLength(2);
  for (const flag of ['isBackfill', 'isBotMessage'] as const) {
    const event = inbound(flag);
    event.message[flag] = true;
    await routeAdapterInbound(event, '1');
  }
  expect(await groups()).toHaveLength(2);
  expect(await origins()).toEqual([]);
});

it('ignores serialized receiver fields and callback arguments on the generic route', async () => {
  const event = inbound('generic');
  Object.assign(event.message, { receivingBotUserId: '123' });
  Object.assign(event, { receivingBotUserId: '123' });
  const callback: (event: InboundEvent, extra: string) => Promise<void> = routeInbound;
  await callback(JSON.parse(JSON.stringify(event)), '123');
  await routeAdapterInbound(inbound('omitted'));
  const plain = inbound('plain');
  plain.message.kind = 'chat';
  await routeAdapterInbound(plain, '123');
  expect(await groups()).toHaveLength(3);
  expect(await origins()).toEqual([]);
});

it('only the concurrent insert winner writes origin, never the conflict loser', async () => {
  const insert = (id: string) =>
    createMessagingGroupIfAbsent(
      {
        id,
        channel_type: 'telegram',
        platform_id: 'room',
        name: null,
        is_group: 1,
        unknown_sender_policy: 'request_approval',
        created_at: '2026-01-01T00:00:00Z',
      },
      id,
    );
  const results = await Promise.all([insert('1'), insert('2')]);
  expect(results.filter(Boolean)).toHaveLength(1);
  const winner = results[0] ? '1' : '2';
  expect(await groups()).toEqual([{ id: winner, name: null }]);
  expect(await origins()).toEqual([
    expect.objectContaining({ messaging_group_id: winner, receiving_bot_user_id: winner }),
  ]);
});

it('rolls back the group if its origin cannot be written', async () => {
  await getDb().exec(`CREATE TRIGGER reject_origin BEFORE INSERT ON messaging_group_origins
    BEGIN SELECT RAISE(ABORT, 'fixture failure'); END;`);
  await expect(routeAdapterInbound(inbound('room'), '1')).rejects.toThrow('fixture failure');
  expect(await groups()).toEqual([]);
});
