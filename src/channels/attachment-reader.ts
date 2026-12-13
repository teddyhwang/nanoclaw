import type { Attachment } from 'chat';

const DOWNLOAD_TIMEOUT_MS = 30_000;

// A timeout ends the caller's wait, not the SDK operation. The admission
// owner must keep its slot until this rejection-safe promise settles.
export interface PendingDownload {
  settled: Promise<void>;
}

// Only prefer a public stream over an adapter's authenticated method for
// known Discord attachment links. A generic SDK URL may just be a permalink.
function isDiscordMedia(url: string): boolean {
  const parsed = URL.parse(url);
  return (
    !!parsed &&
    parsed.protocol === 'https:' &&
    !parsed.username &&
    !parsed.password &&
    !parsed.port &&
    (parsed.hostname === 'cdn.discordapp.com' || parsed.hostname === 'media.discordapp.net') &&
    parsed.pathname.startsWith('/attachments/')
  );
}

export async function readAttachment(
  att: Attachment,
  limit: number,
  account: (size: number) => boolean,
): Promise<Buffer | null | PendingDownload> {
  const url = att.url;
  if (att.fetchData && !(url && isDiscordMedia(url))) {
    const size = att.size;
    if (size === undefined || !Number.isSafeInteger(size) || size <= 0 || size > limit) return null;
    // Telegram and other authenticated adapters expose only a complete
    // allocation. Never retry via URL, even on rejection or invalid bytes.
    const operation: Promise<Buffer | ArrayBuffer | Uint8Array> = att.fetchData();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const expired = Symbol('expired');
      const timeout = new Promise<typeof expired>((resolve) => {
        timer = setTimeout(() => resolve(expired), DOWNLOAD_TIMEOUT_MS);
      });
      const data = await Promise.race([operation, timeout]);
      if (data === expired) {
        return {
          settled: operation.then(
            () => undefined,
            () => undefined,
          ),
        };
      }
      if (!(data instanceof Uint8Array || data instanceof ArrayBuffer)) return null;
      if (!account(data.byteLength)) return null;
      return data instanceof Uint8Array
        ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
        : Buffer.from(data);
    } finally {
      clearTimeout(timer);
    }
  }
  if (!url) return null;

  const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS), redirect: 'error' });
  if (!res.body) return null;
  const reader = res.body.getReader();
  try {
    const length = res.headers.get('content-length');
    if (!res.ok) return null;
    if (length !== null) {
      if (!/^\d+$/.test(length) || Number(length) > limit) return null;
      account(Number(length));
    }
    // Grow a single bounded buffer rather than retaining a record per chunk.
    let buffer = Buffer.alloc(0);
    let bytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) return buffer.subarray(0, bytes);
      const next = bytes + value.byteLength;
      if (!account(next)) return null;
      if (next > buffer.length) {
        const larger = Buffer.alloc(Math.min(limit, Math.max(next, 65536, 2 * buffer.length)));
        buffer.copy(larger);
        buffer = larger;
      }
      buffer.set(value, bytes);
      bytes = next;
    }
  } finally {
    await reader.cancel();
  }
}
