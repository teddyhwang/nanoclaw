import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Session } from '../../types.js';

vi.mock('../../gateway-providers/installed.js', () => ({}));
vi.mock('../../config.js', () => ({ TIMEZONE: 'UTC' }));
vi.mock('../../timezone.js', () => ({ parseZonedToUtc: vi.fn() }));
vi.mock('../../container-config.js', () => ({ resolveGroupTimezone: vi.fn(async () => 'America/New_York') }));
vi.mock('../../container-runner.js', () => ({ wakeContainer: vi.fn() }));
vi.mock('../../db/sessions.js', () => ({ getSession: vi.fn() }));
vi.mock('../../session-manager.js', () => ({ writeSessionMessage: vi.fn() }));
vi.mock('../../engine/events.js', () => ({ emitEngineEvent: vi.fn() }));
vi.mock('../../log.js', () => ({ log: { info: vi.fn() } }));
vi.mock('../../log-id.js', () => ({ logId: vi.fn() }));
vi.mock('./schedule-store.js', () => ({
  openScheduleDb: vi.fn(() => ({ close: vi.fn(), prepare: () => ({ get: () => ({ content: 'stored' }) }) })),
  upsertSeries: vi.fn(),
  updateSeries: vi.fn(() => 1),
}));

import { resolveGroupTimezone } from '../../container-config.js';
import { emitEngineEvent } from '../../engine/events.js';
import { handleScheduleTask, handleUpdateTask } from './actions.js';
import { openScheduleDb, updateSeries, upsertSeries } from './schedule-store.js';

const session = { id: 'session', agent_group_id: 'group' } as Session;
const task = { taskId: 'task', prompt: 'test', processAfter: '2026-01-06T14:00:00.000Z' };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-05T12:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

it.each(['bad cron', 123, '0 * * * *', '0,1 9 * * *'])(
  'rejects %j before either action opens storage',
  async (recurrence) => {
    const input = { ...task, recurrence, script: 'gate', dangerouslyOverrideRecurrenceLimit: true };
    await expect(handleScheduleTask(input, session)).rejects.toThrow(/recurrence/);
    await expect(handleUpdateTask(input, session)).rejects.toThrow(/recurrence/);
    expect(openScheduleDb).not.toHaveBeenCalled();
    expect(emitEngineEvent).not.toHaveBeenCalled();
  },
);

it('preserves the creator and first run for an allowed schedule', async () => {
  const recurrence = '0 */6 * * *';
  await handleScheduleTask({ ...task, recurrence, createdByUserId: 'creator' }, session);
  expect(resolveGroupTimezone).toHaveBeenCalledWith('group');
  expect(upsertSeries).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ recurrence, processAfter: task.processAfter }),
  );
  expect(emitEngineEvent).toHaveBeenCalledWith(
    'task.scheduled',
    expect.objectContaining({ seriesId: 'task', taskContent: expect.stringContaining('"createdByUserId":"creator"') }),
  );
});

it('preserves one-shots, omitted updates and explicit clears', async () => {
  await handleScheduleTask(task, session);
  expect(upsertSeries).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ recurrence: null }));
  await handleUpdateTask({ taskId: 'task', prompt: 'changed' }, session);
  expect(updateSeries).toHaveBeenLastCalledWith(expect.anything(), 'task', { prompt: 'changed' });
  await handleUpdateTask({ taskId: 'task', recurrence: null }, session);
  expect(updateSeries).toHaveBeenLastCalledWith(expect.anything(), 'task', { recurrence: null });
  expect(resolveGroupTimezone).not.toHaveBeenCalled();
});

it('updates only the cron and reports the stored definition', async () => {
  const recurrence = '0 9 * * MON';
  await handleUpdateTask({ taskId: 'task', recurrence }, session);
  expect(resolveGroupTimezone).toHaveBeenCalledWith('group');
  expect(updateSeries).toHaveBeenCalledWith(expect.anything(), 'task', { recurrence });
  expect(emitEngineEvent).toHaveBeenCalledWith(
    'task.scheduled',
    expect.objectContaining({ seriesId: 'task', taskContent: 'stored' }),
  );
});
