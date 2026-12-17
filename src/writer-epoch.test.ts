import { it, expect } from 'vitest';
import { openWriter, stoppedWriter, reserveWriter, inWriter, directWrite, revokeWriter } from './writer-epoch.js';
import { randomUUID } from 'node:crypto';
function start() {
  const session = randomUUID(),
    owner = {};
  openWriter(session, owner, false);
  const run = reserveWriter(session)!;
  run.bind();
  return { session, owner, run };
}
it('reserves a writing callback before async work; teardown does not seal it', async () => {
  const { session, owner } = start();
  let release!: () => void;
  const writing = directWrite(
    session,
    () =>
      new Promise<void>((r) => {
        release = r;
      }),
  );
  await stoppedWriter(session, owner, async () => true);
  release();
  await writing;
  openWriter(session, {}, false);
  const next = reserveWriter(session)!;
  expect(next.previous).toBeUndefined();
  expect(next.spend(() => true)).toBe(false);
});
it.each(['adopt', 'stop', 'pending', 'fork', 'second', 'failed', 'unobserved'])(
  'no custody from %s',
  async (reason) => {
    const { session, owner } = start();
    if (reason === 'stop') revokeWriter(session);
    if (reason === 'second') reserveWriter(session);
    if (reason !== 'unobserved')
      await stoppedWriter(session, reason === 'fork' ? {} : owner, async () => {
        if (reason === 'failed') throw Error('busy');
        return reason !== 'pending';
      });
    openWriter(session, {}, reason === 'adopt');
    expect(reserveWriter(session)?.previous).toBeUndefined();
  },
);
it('a callback of the spent originating run cannot re-enter after rollover; a new writer can', async () => {
  const { session, owner, run } = start();
  let release!: () => void;
  const waits = new Promise<void>((r) => {
    release = r;
  });
  const late = inWriter(session, async () => {
    await waits;
    return directWrite(session, async () => true);
  });
  await stoppedWriter(session, owner, async () => true);
  expect(run.current()).toBe(false);
  openWriter(session, {}, false);
  const next = reserveWriter(session)!;
  expect(next.previous).toBe(run.epoch);
  expect(next.spend(() => false)).toBe(false);
  expect(next.spend(() => true)).toBe(true);
  expect(next.spend(() => true)).toBe(false);
  release();
  await expect(late).rejects.toThrow('writer spent');
  expect(await inWriter(session, () => directWrite(session, async () => true))).toBe(true);
});
it('a direct call outside the previous turn scope wins during authorization', async () => {
  const { session, owner } = start();
  await stoppedWriter(session, owner, async () => true);
  openWriter(session, {}, false);
  const next = reserveWriter(session)!;
  await directWrite(session, async () => true);
  expect(next.spend(() => true)).toBe(false);
});
