// Per message in either direction. Keep the existing 100 MiB upload ceiling
// and allow a full-size file alongside smaller companions.
export const ATTACHMENT_LIMITS = {
  count: 16,
  fileBytes: 100 * 1024 * 1024,
  totalBytes: 128 * 1024 * 1024,
};

/** Bound inline data before decoding, media processing or inbox I/O. */
export function limitInboundAttachments(attachments: Record<string, unknown>[]): boolean {
  let changed = false;
  if (attachments.length > ATTACHMENT_LIMITS.count) {
    attachments.length = ATTACHMENT_LIMITS.count;
    changed = true;
  }
  for (let i = attachments.length - 1; i >= 0; i--) {
    const att = attachments[i];
    if (!att || typeof att !== 'object' || Array.isArray(att)) {
      attachments.splice(i, 1);
      changed = true;
    }
  }
  let remaining = ATTACHMENT_LIMITS.totalBytes;
  for (const att of attachments) {
    if (att.data === undefined) continue;
    // Node estimates from encoded length and trailing padding without
    // allocating a buffer. Ignored whitespace can only increase the estimate.
    const bytes = typeof att.data === 'string' ? Buffer.byteLength(att.data, 'base64') : Infinity;
    if (bytes > Math.min(ATTACHMENT_LIMITS.fileBytes, remaining)) {
      delete att.data;
      changed = true;
      continue;
    }
    remaining -= bytes;
  }
  return changed;
}
