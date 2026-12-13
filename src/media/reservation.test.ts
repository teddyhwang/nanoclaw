import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MEDIA_LIMITS, reserveMedia } from './reservation.js';

let root: string;
const work = {
  agentGroupId: 'group-one',
  sessionId: 'session-one',
  messageId: 'private-message',
  channelType: 'fixture',
  senderId: 'private-sender',
  units: 1,
};
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'media-ledger-'));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

it('reopens with durable session/message claims independent of sender and expiry', () => {
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now);
  expect(reserveMedia(root, work)).toBe(true);
  vi.mocked(Date.now).mockReturnValue(now + MEDIA_LIMITS.windowMs);
  expect(reserveMedia(root, { ...work, senderId: 'another' })).toBe(false);
  expect(reserveMedia(root, { ...work, sessionId: 'other' })).toBe(true);
  const bytes = fs.readFileSync(path.join(root, 'media-reservations', 'claims.sqlite'));
  for (const value of [work.senderId, work.messageId, work.sessionId]) expect(bytes.includes(value)).toBe(false);
});

it('charges each attachment across sessions and senders, with no partial debit on denial', () => {
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const batch = { ...work, units: MEDIA_LIMITS.sender };
  expect(reserveMedia(root, batch)).toBe(true);
  expect(reserveMedia(root, { ...work, sessionId: 'different' })).toBe(false);
  expect(reserveMedia(root, { ...batch, messageId: 'two', senderId: 'two' })).toBe(true);
  const third = { ...work, messageId: 'three', senderId: 'three' };
  expect(reserveMedia(root, third)).toBe(false);
  expect(reserveMedia(root, { ...third, sessionId: 'different', units: MEDIA_LIMITS.sender })).toBe(true);
  vi.mocked(Date.now).mockReturnValue(now + MEDIA_LIMITS.windowMs);
  expect(reserveMedia(root, third)).toBe(true);
});

it('fails closed on missing identity, invalid costs or unavailable storage', () => {
  expect(reserveMedia(root, { ...work, senderId: ' ' })).toBe(false);
  for (const units of [0, -1, 1.5, NaN, MEDIA_LIMITS.sender + 1])
    expect(reserveMedia(root, { ...work, units })).toBe(false);
  fs.writeFileSync(path.join(root, 'media-reservations'), 'blocked');
  expect(reserveMedia(root, work)).toBe(false);
});
