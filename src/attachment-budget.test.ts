import { describe, expect, it } from 'vitest';
import { ATTACHMENT_LIMITS, limitInboundAttachments } from './attachment-budget.js';

describe('inline attachment preflight', () => {
  it('leaves valid small attachments and existing paths unchanged', () => {
    const attachments = [{ data: 'YQ==', size: Number.MAX_SAFE_INTEGER }, { localPath: 'inbox/msg/doc' }];
    expect(limitInboundAttachments(attachments)).toBe(false);
    expect(attachments[0].data).toBe('YQ==');
  });

  it('counts declarations before discarding malformed entries and strips non-string payloads', () => {
    const attachments = JSON.parse(JSON.stringify([null, { data: [1] }, ...Array(ATTACHMENT_LIMITS.count).fill({})]));
    expect(limitInboundAttachments(attachments)).toBe(true);
    expect(attachments).toHaveLength(ATTACHMENT_LIMITS.count - 1);
    expect(attachments[0]).toEqual({});
    expect(limitInboundAttachments(attachments)).toBe(false);
  });
});
