import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../gateway-providers/installed.js', () => ({}));
vi.mock('../../config.js', () => ({ TIMEZONE: 'UTC' }));
vi.mock('../../timezone.js', () => ({ parseZonedToUtc: vi.fn() }));
vi.mock('./schedule-store.js', () => ({}));

import { prepareScheduledTask, validateActionRecurrence } from './create.js';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-05T12:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
});

it.each(['', ' ', '0 12', '0 25 * * *', '0 9 31 2 *', 'H 9 * * *', false, 0, {}])(
  'rejects invalid recurrence %j',
  (value) => {
    expect(() => validateActionRecurrence(value, 'UTC')).toThrow('invalid recurrence');
  },
);

it.each(['0 1-5 * * SUN', '0,30 8,12,16 * * *', '* 0 12 * * *', '@hourly'])(
  'limits fires on matching days: %s',
  (value) => {
    expect(() => validateActionRecurrence(value, 'UTC')).toThrow('4 fires per day');
  },
);

it.each(['0,14 9 * * *', '0,30 0 9 * * *', '0,59 0,23 * * *'])('rejects short gaps: %s', (value) => {
  expect(() => validateActionRecurrence(value, 'UTC')).toThrow('15 minutes');
});

it.each(['0,15,30,45 9 * * *', '0 */6 * * *', '0 9 * * THU', '@daily'])('accepts spaced runs: %s', (value) => {
  expect(validateActionRecurrence(value, 'America/New_York')).toBe(value);
});

it('leaves trusted maintenance preparation unchanged', () => {
  const recurrence = '*/5 * * * *';
  expect(
    prepareScheduledTask({ prompt: 'maintenance', recurrence, dangerouslyOverrideRecurrenceLimit: true }).recurrence,
  ).toBe(recurrence);
});
