import { randomUUID } from 'crypto';
import { CronExpressionParser } from 'cron-parser';

import { TIMEZONE } from '../../config.js';
import { parseZonedToUtc } from '../../timezone.js';
import { openScheduleDb, pauseSeries, upsertSeries } from './schedule-store.js';

export const MAX_DAILY_FIRES = 4;

const RECURRENCE_LIMIT_WARNING =
  'Warning: this task has not been scheduled. Frequent running tasks consume the ' +
  "user's subscription quota or unnecessarily use tokens and can cause the user's " +
  'account to be banned. Instead, use a pre-task run script that you write that can ' +
  'check some kind of external condition, usually via one or more API calls. The ' +
  'script returns a decision programmatically whether the task needs to be run now ' +
  'or not. For example, an API call to GitHub to check if there are open PRs, and ' +
  'only run when there are new open PRs.\n' +
  'Run `ncl tasks create --help` to get full directions on how to write a script and test it.\n\n' +
  'Note: if and only if you explicitly need to schedule a task more frequently and ' +
  "you've verified with the user that they understand and that this is what they " +
  'want and based on your judgment you agree that this is the right thing to do in ' +
  'this situation, you can override this with --dangerously-override-recurrence-limit';

export interface PreparedScheduledTask {
  name?: string;
  prompt: string;
  recurrence: string | null;
  script: string | null;
  processAfter: string;
}

export interface ScheduledTaskRow {
  row_id: string;
  series_id: string | null;
  status: string;
  process_after: string | null;
  recurrence: string | null;
  content: string;
  timestamp: string;
  tries: number;
  seq: number;
}

/**
 * The deterministic slug half of a task id. Exposed so template restamping can
 * find the live series a named task produced (`<slug>-<4hex>`).
 */
export function taskNameSlug(name: unknown): string {
  if (typeof name !== 'string') return '';
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
    .replace(/-+$/g, '');
}

/**
 * Short, readable, filesystem/thread-safe task id. With a name → `<slug>-<4hex>`;
 * without one → `t-<6hex>`. Always matches /^[a-z0-9-]+$/ so it is safe as a
 * thread suffix, filename, and copy-pasteable CLI argument.
 */
export function makeTaskId(name: unknown): string {
  const hex = (n: number): string => randomUUID().replace(/-/g, '').slice(0, n);
  const slug = taskNameSlug(name);
  return slug ? `${slug}-${hex(4)}` : `t-${hex(6)}`;
}

export function parseProcessAfter(value: unknown, tz: string = TIMEZONE): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error('--process-after is required');
  const date = parseZonedToUtc(value, tz);
  if (Number.isNaN(date.getTime())) throw new Error(`invalid --process-after: ${value}`);
  return date.toISOString();
}

export function validateRecurrence(value: string | null | undefined, tz: string = TIMEZONE): void {
  if (!value) return;
  try {
    CronExpressionParser.parse(value, { tz });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`invalid --recurrence: ${msg}`, { cause: err });
  }
}

/** Delivery actions cannot opt into the trusted script or CLI exceptions. */
export function validateActionRecurrence(value: unknown, tz: string): string {
  if (typeof value !== 'string' || value.length > 512) throw new Error('invalid recurrence');
  const expression = value.trim();
  // Require complete fields (or a parser-defined alias). Hashed times can
  // change when the scheduler parses the expression again.
  if (!/^@[a-z]+$/.test(expression) && (![5, 6].includes(expression.split(/\s+/).length) || /\bH/i.test(expression))) {
    throw new Error('invalid recurrence');
  }
  let fields: ReturnType<typeof CronExpressionParser.parse>['fields'];
  try {
    const cron = CronExpressionParser.parse(expression, { tz });
    cron.next(); // Also reject impossible dates before persisting the definition.
    fields = cron.fields;
  } catch (err) {
    throw new Error('invalid recurrence', { cause: err });
  }

  // Every matching calendar day uses the same clock grid. Counting that
  // grid catches sparse schedules even when today has no occurrences.
  const hours = fields.hour.values;
  const minutes = fields.minute.values;
  const seconds = fields.second.values;
  if (hours.length * minutes.length * seconds.length > MAX_DAILY_FIRES) {
    throw new Error(`recurrence exceeds ${MAX_DAILY_FIRES} fires per day`);
  }
  const times: number[] = [];
  for (const h of hours) {
    for (const m of minutes) {
      for (const s of seconds) times.push(h * 3600 + m * 60 + s);
    }
  }
  times.sort((a, b) => a - b);
  times.push(times[0] + 86400); // Include the gap across midnight.
  if (times.some((time, i) => i > 0 && time - times[i - 1] < 15 * 60)) {
    throw new Error('recurrence must be at least 15 minutes apart');
  }
  return expression;
}

export function enforceRecurrenceLimit(
  recurrence: string | null,
  override: boolean,
  hasScript: boolean,
  tz: string = TIMEZONE,
): void {
  // A gate script is the sanctioned mitigation: a skipped fire costs no agent
  // tokens, so scripted tasks may poll faster without the explicit override.
  if (!recurrence || override || hasScript) return;
  const horizon = Date.now() + 24 * 60 * 60 * 1000;
  const interval = CronExpressionParser.parse(recurrence, { tz });
  let fires = 0;
  while (fires <= MAX_DAILY_FIRES) {
    const next = interval.next();
    if (next.getTime() > horizon) break;
    fires++;
  }
  if (fires > MAX_DAILY_FIRES) throw new Error(RECURRENCE_LIMIT_WARNING);
}

/**
 * Validate task semantics and derive its first run without writing anything.
 * `timezone` grounds wall-clock interpretation (cron grid, naive
 * --process-after) — pass the owning group's effective timezone
 * (`resolveGroupTimezone`); it defaults to the install-global one.
 */
export function prepareScheduledTask(input: {
  name?: string;
  prompt: string;
  recurrence?: string | null;
  processAfter?: string;
  script?: string | null;
  dangerouslyOverrideRecurrenceLimit?: boolean;
  timezone?: string;
}): PreparedScheduledTask {
  if (!input.prompt) throw new Error('--prompt is required');
  const recurrence = input.recurrence ?? null;
  const script = input.script ?? null;
  const tz = input.timezone ?? TIMEZONE;
  validateRecurrence(recurrence, tz);
  enforceRecurrenceLimit(recurrence, input.dangerouslyOverrideRecurrenceLimit === true, script !== null, tz);

  let processAfter: string;
  if (input.processAfter === undefined && recurrence) {
    const next = CronExpressionParser.parse(recurrence, { tz }).next().toISOString();
    if (!next) throw new Error(`--recurrence has no upcoming run: ${recurrence}`);
    processAfter = next;
  } else {
    processAfter = parseProcessAfter(input.processAfter, tz);
  }

  return { name: input.name, prompt: input.prompt, recurrence, script, processAfter };
}

/** Persist a prepared task through the Optimus host-only schedule.db. */
export async function createScheduledTask(
  agentGroupId: string,
  task: PreparedScheduledTask,
  options?: { status?: 'pending' | 'paused'; originSessionId?: string | null },
): Promise<{ session: { id: string; agent_group_id: string }; row: ScheduledTaskRow }> {
  const id = makeTaskId(task.name);
  const content = JSON.stringify({
    prompt: task.prompt,
    script: task.script,
    originSessionId: options?.originSessionId ?? null,
    createdByUserId: null,
  });
  const db = openScheduleDb(agentGroupId);
  try {
    upsertSeries(db, {
      seriesId: id,
      agentGroupId,
      recurrence: task.recurrence,
      processAfter: task.processAfter,
      content,
      platformId: null,
      channelType: null,
      threadId: null,
    });
    if (options?.status === 'paused') pauseSeries(db, id);
  } finally {
    db.close();
  }

  const timestamp = new Date().toISOString();
  return {
    session: { id: `schedule:${agentGroupId}`, agent_group_id: agentGroupId },
    row: {
      row_id: id,
      series_id: id,
      status: options?.status ?? 'pending',
      process_after: task.processAfter,
      recurrence: task.recurrence,
      content,
      timestamp,
      tries: 0,
      seq: 0,
    },
  };
}
