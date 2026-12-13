import { expect, it, vi } from 'vitest';
import { observedRoute } from './observed-route.js';
const lookup = vi.hoisted(() => vi.fn());
vi.mock('../db/messaging-groups.js', () => ({ getMessagingGroupByPlatform: lookup }));

const group = { id: 'mg-1', channel_type: 'test', platform_id: 'chat', instance: 'one' };
it('keeps the exact dispatch owner even after later changes', async () => {
  const first = { ...group };
  lookup.mockResolvedValueOnce(first);
  const route = await observedRoute('test', 'chat', 'one');
  expect(lookup).toHaveBeenCalledWith('test', 'chat', 'one');
  first.id = 'later';
  expect(route).toEqual({ instance: 'one', messagingGroupId: 'mg-1' });
});
it.each([
  { id: '' },
  { channel_type: 'other' },
  { instance: 'other' },
  { platform_id: 'other' },
  { denied_at: 'now' },
  { detached_at: 'now' },
])('omits authority for a mismatched or unavailable group %j', async (change) => {
  lookup.mockResolvedValueOnce({ ...group, ...change });
  expect(await observedRoute('test', 'chat', 'one')).toEqual({ instance: 'one' });
});
it('does not turn an observation lookup failure into a delivery retry', async () => {
  lookup.mockRejectedValueOnce(new Error('fixture'));
  expect(await observedRoute('test', 'chat', 'one')).toEqual({ instance: 'one' });
});
