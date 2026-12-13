import fs from 'node:fs';
import path from 'node:path';
import { inboxFolderName, isSafeAttachmentName } from './attachment-safety.generated.js';

/** Only canonical, message-specific paths are candidates for display or I/O.
 * Callers without an id can format a marker but may not read bytes. */
export function inboxPath(raw: unknown, messageId?: string): string | null {
  if (typeof raw !== 'string') return null;
  const parts = raw.split('/');
  if (parts.length !== 3 || parts[0] !== 'inbox') return null;
  const [, folder, file] = parts;
  if (
    !isSafeAttachmentName(folder) ||
    !isSafeAttachmentName(file) ||
    Buffer.byteLength(file) > 255 ||
    Buffer.byteLength(folder) > 255
  )
    return null;
  if (messageId !== undefined && folder !== inboxFolderName(messageId)) return null;
  return '/workspace/' + raw;
}

/** Linux runner: walk relative to pinned directory descriptors, never
 * reopen the checked name. Missing descriptor support fails closed. */
export function readInboxFile(
  messageId: string,
  relativePath: string,
  maxBytes: number,
  root = '/workspace',
): Buffer | null {
  if (!messageId || !inboxPath(relativePath, messageId) || !Number.isSafeInteger(maxBytes) || maxBytes <= 0)
    return null;
  const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const dirs: number[] = [];
  const directory = O_RDONLY | O_DIRECTORY | O_NOFOLLOW;
  try {
    const rootFd = fs.openSync(root, directory);
    dirs.push(rootFd);
    const canonicalRoot = fs.realpathSync(root);
    const parts = relativePath.split('/');
    for (const segment of parts.slice(0, -1)) {
      dirs.push(fs.openSync(`/proc/self/fd/${dirs.at(-1)}/${segment}`, directory));
    }
    const fd = fs.openSync(`/proc/self/fd/${dirs.at(-1)}/${parts[2]}`, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    dirs.push(fd);
    const stat = fs.fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size <= 0 ||
      stat.size > maxBytes ||
      fs.realpathSync('/proc/self/fd/' + fd) !== path.join(canonicalRoot, relativePath)
    )
      return null;
    const buffer = Buffer.alloc(stat.size);
    for (let offset = 0; offset < buffer.length;) {
      const count = fs.readSync(fd, buffer, offset, buffer.length - offset, null);
      if (!count) return null;
      offset += count;
    }
    return fs.fstatSync(fd).size === buffer.length ? buffer : null;
  } catch {
    return null;
  } finally {
    for (const fd of dirs.reverse()) fs.closeSync(fd);
  }
}
