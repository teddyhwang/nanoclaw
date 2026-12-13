/**
 * Host file I/O inside directories an agent container can write.
 *
 * The session folder, the group folder and provider state volumes are mounted
 * read-write, so the container owns every name below each mount point and can
 * turn any of them into a symlink at any moment, including between a host
 * check and the host's next syscall. A path string is resolved again by every
 * syscall, so no lstat or realpath check on it holds: the host must not
 * address these trees by path.
 *
 * An AnchoredDir pins one directory by descriptor. Each operation resolves a
 * single name inside it and never follows a symlink there, so the host only
 * touches entries of the directories it opened, whatever the container renames.
 *
 * Node has no openat(2), so the descriptor is reached through a kernel alias:
 *   - Linux: /proc/self/fd/<fd>
 *   - macOS: /.vol/<dev>/<ino>, which only APFS and HFS+ volumes serve; on any
 *     other volume opening throws and the caller skips the operation.
 * Other platforms throw.
 */
import fs from 'fs';

import { isSafeAttachmentName } from './attachment-safety.js';

const { O_APPEND, O_CREAT, O_DIRECTORY, O_EXCL, O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_WRONLY } = fs.constants;

// Bound pinned descriptors, names buffered per directory and total reads
// (including EOF and names that disappear) across one removal.
const MAX_REMOVE_DEPTH = 64;
const MAX_REMOVE_ENTRIES = 4096;
const MAX_REMOVE_WORK = 16384;
const DOT = Buffer.from('.');
const DOT_DOT = Buffer.from('..');

interface RemovalFrame {
  path: Buffer;
  dir: AnchoredDir;
  prefix: Buffer;
  entries: Buffer[];
}

function unlessMissing<T>(operation: () => T): T | undefined {
  try {
    return operation();
  } catch (err) {
    if (errno(err) !== 'ENOENT') throw err;
  }
}

function errno(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

/**
 * Largest file `AnchoredDir.readFile` returns when the caller names no limit.
 * Every file it reads is container-writable, so the host never lets the file
 * pick how much memory a read takes.
 */
export const DEFAULT_ANCHORED_READ_MAX_BYTES = 8 * 1024 * 1024;

/**
 * `readFile` refused a file larger than its limit. Nothing of the file is
 * returned. `size` is what fstat reported at open, or, when the file grew past
 * the limit during the read, the bytes seen before the read stopped.
 */
export class AnchoredFileTooLargeError extends Error {
  readonly code = 'EFBIG';

  constructor(
    readonly fileName: string,
    readonly maxBytes: number,
    readonly size: number,
  ) {
    super(`refusing '${fileName}': larger than the ${maxBytes}-byte read limit`);
    this.name = 'AnchoredFileTooLargeError';
  }
}

/**
 * Read at most `maxBytes` from the start of the open file `fd` (the caller
 * owns and closes it). Throws AnchoredFileTooLargeError (code EFBIG), with no
 * partial result, when the file is larger than the limit: the size is checked
 * on the descriptor and the read stops one byte past the limit, so a file that
 * grows after the check is refused too rather than read without bound.
 * `fileName` only labels the error.
 */
export function readFdBounded(fd: number, fileName: string, maxBytes: number): Buffer {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError(`readFile maxBytes must be a non-negative integer, got ${maxBytes}`);
  }
  const size = fs.fstatSync(fd).size;
  if (size > maxBytes) throw new AnchoredFileTooLargeError(fileName, maxBytes, size);
  // Size the buffer from fstat, but never let the read run past the limit:
  // one spare byte is enough to tell that the file grew beyond it.
  let buf = Buffer.allocUnsafe(Math.min(size, maxBytes) + 1);
  let total = 0;
  for (;;) {
    if (total === buf.length) {
      if (total > maxBytes) throw new AnchoredFileTooLargeError(fileName, maxBytes, total);
      const grown = Buffer.allocUnsafe(Math.min(buf.length * 2, maxBytes + 1));
      buf.copy(grown, 0, 0, total);
      buf = grown;
    }
    const n = fs.readSync(fd, buf, total, buf.length - total, total);
    if (n === 0) break;
    total += n;
  }
  return buf.subarray(0, total);
}

export interface AnchoredReadOptions {
  /** Largest accepted size in bytes; defaults to DEFAULT_ANCHORED_READ_MAX_BYTES. */
  maxBytes?: number;
}

export class AnchoredDir {
  private constructor(
    private readonly fd: number,
    private readonly alias: string,
  ) {}

  /**
   * Open `root/segments...`. The root is host-owned, so an operator's symlink
   * there is followed; each segment below it is opened through its parent and
   * must be a real directory. With `create`, missing segments (and the root)
   * are created. Returns null when something is missing; throws when a
   * segment is a symlink or not a directory.
   */
  static open(root: string, segments: readonly string[], create = false): AnchoredDir | null {
    if (create) fs.mkdirSync(root, { recursive: true });
    let fd: number;
    try {
      fd = fs.openSync(root, O_RDONLY | O_DIRECTORY);
    } catch (err) {
      if (errno(err) === 'ENOENT') return null;
      throw err;
    }
    let dir: AnchoredDir | null = AnchoredDir.fromFd(fd);
    for (const segment of segments) {
      const parent: AnchoredDir = dir;
      try {
        dir = parent.openDir(segment, create);
      } finally {
        parent.close();
      }
      if (!dir) return null;
    }
    return dir;
  }

  private static fromFd(fd: number): AnchoredDir {
    try {
      return new AnchoredDir(fd, descriptorAlias(fd));
    } catch (err) {
      fs.closeSync(fd);
      throw err;
    }
  }

  /** Open `name`, optionally creating it. Exclusive creation refuses any existing entry. Null if missing. */
  openDir(name: string, create: boolean | 'exclusive' = false): AnchoredDir | null {
    const entry = this.entryPath(name);
    if (create) {
      try {
        fs.mkdirSync(entry);
      } catch (err) {
        if (create === 'exclusive' || errno(err) !== 'EEXIST') throw err;
      }
    }
    let fd: number;
    try {
      fd = fs.openSync(entry, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    } catch (err) {
      const code = errno(err);
      if (code === 'ENOENT') return null;
      if (code === 'ELOOP' || code === 'ENOTDIR') {
        throw new Error(`refusing '${name}': not a real directory`, { cause: err });
      }
      throw err;
    }
    return AnchoredDir.fromFd(fd);
  }

  /** Open the regular file `name` for reading. Throws if missing, a symlink, or not a file. */
  openReadFd(name: string): number {
    // O_NONBLOCK: opening a FIFO planted under this name must not stall the host.
    const fd = fs.openSync(this.entryPath(name), O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      if (!fs.fstatSync(fd).isFile()) throw new Error(`refusing '${name}': not a regular file`);
    } catch (err) {
      fs.closeSync(fd);
      throw err;
    }
    return fd;
  }

  /** Create `name` for writing. EEXIST if anything, a symlink included, holds the name. */
  openNewFd(name: string): number {
    return fs.openSync(this.entryPath(name), O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o666);
  }

  /**
   * Read the regular file `name`, at most `maxBytes` of it. Throws if it is
   * missing, a symlink or anything else, and throws AnchoredFileTooLargeError
   * (code EFBIG) with no partial result when it is larger than the limit.
   * The size is checked on the opened descriptor, and the read itself stops
   * one byte past the limit, so a file that grows after the check is refused
   * too rather than read without bound.
   */
  readFile(name: string, options: AnchoredReadOptions = {}): Buffer {
    const maxBytes = options.maxBytes ?? DEFAULT_ANCHORED_READ_MAX_BYTES;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
      throw new RangeError(`readFile maxBytes must be a non-negative integer, got ${maxBytes}`);
    }
    const fd = this.openReadFd(name);
    try {
      return readFdBounded(fd, name, maxBytes);
    } finally {
      fs.closeSync(fd);
    }
  }

  /** Create `name` and write `data`. EEXIST if anything, a symlink included, holds the name. */
  writeNewFile(name: string, data: Uint8Array): void {
    const fd = this.openNewFd(name);
    try {
      fs.writeFileSync(fd, data);
    } finally {
      fs.closeSync(fd);
    }
  }

  /** Append `data` to `name`, creating it if absent. Refuses a symlink or non-regular leaf. */
  appendFile(name: string, data: string | Uint8Array): void {
    // O_NONBLOCK + the isFile check: O_NOFOLLOW rejects a symlink but not a FIFO,
    // and a blocking open of a reader-less FIFO would stall the host. Unlike the
    // create helpers, append has no O_EXCL, so it can open an existing leaf.
    const fd = fs.openSync(this.entryPath(name), O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o666);
    try {
      if (!fs.fstatSync(fd).isFile()) throw new Error(`refusing '${name}': not a regular file`);
      fs.writeFileSync(fd, data);
    } finally {
      fs.closeSync(fd);
    }
  }

  /**
   * Replace `name` with `data` through a temporary file and a rename inside
   * this directory, so readers never see a partial file and a symlink planted
   * under `name` is replaced, never followed.
   */
  replaceFile(name: string, data: string | Uint8Array): void {
    const tmp = `${name}.tmp-${process.pid}-${Date.now()}`;
    let fd: number | undefined = this.openNewFd(tmp);
    let renamed = false;
    try {
      fs.writeFileSync(fd, data);
      // close(2) releases the descriptor even when it reports an error, so it is
      // forgotten before the call: a second close could hit a reused number.
      const written = fd;
      fd = undefined;
      fs.closeSync(written);
      fs.renameSync(this.entryPath(tmp), this.entryPath(name));
      renamed = true;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      // Only our own temp entry is removed: a name we failed to create is not ours.
      if (!renamed) {
        try {
          fs.unlinkSync(this.entryPath(tmp));
        } catch {
          /* nothing to remove */
        }
      }
    }
  }

  entries(): string[] {
    return fs.readdirSync(this.alias);
  }

  lstat(name: string): fs.Stats {
    return fs.lstatSync(this.entryPath(name));
  }

  /** lstat with exact (bigint) dev/ino; null when the name is absent. */
  lstatExact(name: string): fs.BigIntStats | null {
    return fs.lstatSync(this.entryPath(name), { bigint: true, throwIfNoEntry: false }) ?? null;
  }

  /**
   * The descriptor-anchored path of `name`, for an API that must open the
   * leaf itself (SQLite). Only the final component is looked up, but the
   * caller must open it without following a symlink there, or verify that it
   * did not, and keep this directory open for as long as the path is in use.
   */
  pathOf(name: string): string {
    return this.entryPath(name);
  }

  /** Rename `from` to `to` inside this directory; neither name is followed. */
  rename(from: string, to: string): void {
    fs.renameSync(this.entryPath(from), this.entryPath(to));
  }

  /**
   * Remove `name` and, when it is a real directory, everything below it. A
   * symlink anywhere in the tree is unlinked itself, never followed. Absent is
   * not an error.
   */
  removeTree(name: string): void {
    this.remove(name, true);
  }

  /** The target of the symlink `name`, without following it. */
  readlink(name: string): string {
    return fs.readlinkSync(this.entryPath(name));
  }

  /** Removes a symlink itself, never its target. */
  unlink(name: string): void {
    fs.unlinkSync(this.entryPath(name));
  }

  rmdir(name: string): void {
    fs.rmdirSync(this.entryPath(name));
  }

  /** Pin each directory before descending so removal never follows a symlink. Missing entries are ignored. */
  remove(name: string, recursive = false): void {
    const root = Buffer.from(this.entryPath(name));
    if (!recursive) {
      unlessMissing(() => fs.unlinkSync(root));
      return;
    }

    const stack: RemovalFrame[] = [];
    let remaining = MAX_REMOVE_WORK;
    const visit = (path: Buffer): void => {
      const stat = unlessMissing(() => fs.lstatSync(path));
      if (!stat) return;
      if (!stat.isDirectory()) {
        unlessMissing(() => fs.unlinkSync(path));
        return;
      }
      if (stack.length >= MAX_REMOVE_DEPTH) throw new Error('directory tree too deep to remove safely');
      const fd = unlessMissing(() => fs.openSync(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW));
      if (fd === undefined) return;
      const dir = AnchoredDir.fromFd(fd);
      const entries: Buffer[] = [];
      stack.push({ path, dir, prefix: Buffer.from(`${dir.alias}/`), entries });

      // Finish a bounded listing before mutating it. Never decode a child name
      // or fall back to the original path if the descriptor alias fails.
      // Node accepts 'buffer' for raw names; the Node 22 declarations only
      // list text encodings. Verify Buffer at runtime before consuming a name.
      const listing = fs.opendirSync(dir.alias, { encoding: 'buffer' as BufferEncoding, bufferSize: 1 });
      try {
        for (;;) {
          if (remaining-- === 0) throw new Error('directory removal work limit exceeded');
          const entry = listing.readSync();
          if (!entry) break;
          if (entries.length >= MAX_REMOVE_ENTRIES) throw new Error('too many entries to remove safely');
          const raw: unknown = entry.name;
          if (
            !Buffer.isBuffer(raw) ||
            !raw.length ||
            raw.includes(0) ||
            raw.includes('/') ||
            raw.equals(DOT) ||
            raw.equals(DOT_DOT)
          ) {
            throw new Error('refusing unsafe directory entry');
          }
          entries.push(raw);
        }
      } finally {
        listing.closeSync();
      }
    };

    try {
      visit(root);
      while (stack.length) {
        const frame = stack[stack.length - 1];
        const child = frame.entries.pop();
        if (child) {
          visit(Buffer.concat([frame.prefix, child]));
        } else {
          stack.pop();
          frame.dir.close();
          unlessMissing(() => fs.rmdirSync(frame.path));
        }
      }
    } catch (error) {
      // Release every remaining anchor even if a close itself fails.
      const failures = [error];
      while (stack.length) {
        try {
          stack.pop()!.dir.close();
        } catch (closeError) {
          failures.push(closeError);
        }
      }
      if (failures.length > 1) {
        throw new AggregateError(failures, 'directory removal and close failed', { cause: error });
      }
      throw error;
    }
  }

  /**
   * Copy only the validated relative file names supplied by the caller.
   * Pinned parents contain writes; exclusive creation prevents reuse of existing entries.
   */
  copyFiles(src: AnchoredDir, name: string, files: readonly string[]): void {
    const dest = this.openDir(name, 'exclusive');
    if (!dest) throw new Error(`copy destination '${name}' disappeared`);
    try {
      const subdirs = new Map<string, string[]>();
      for (const file of files) {
        const slash = file.indexOf('/');
        if (slash === -1) {
          copyRegularFile(src, file, dest, file);
        } else {
          const sub = file.slice(0, slash);
          const children = subdirs.get(sub) ?? [];
          children.push(file.slice(slash + 1));
          subdirs.set(sub, children);
        }
      }
      for (const [sub, children] of subdirs) {
        const source = src.openDir(sub);
        if (!source) throw new Error(`copy source '${sub}' disappeared`);
        try {
          dest.copyFiles(source, sub, children);
        } finally {
          source.close();
        }
      }
    } finally {
      dest.close();
    }
  }

  symlink(target: string, name: string): void {
    fs.symlinkSync(target, this.entryPath(name));
  }

  close(): void {
    fs.closeSync(this.fd);
  }

  // The kernel resolves only `name` by lookup; every caller above either
  // passes O_NOFOLLOW or uses a call that never follows the final component.
  private entryPath(name: string): string {
    if (!isSafeAttachmentName(name)) throw new Error(`refusing unsafe entry name ${JSON.stringify(name)}`);
    return `${this.alias}/${name}`;
  }
}

/**
 * Stream-copy the regular file `srcName` in `src` to a freshly created
 * `dstName` in `dst`, both pinned by descriptor. Streams in chunks, so it
 * neither buffers the whole file in host memory nor hits the ~2 GiB
 * read-into-Buffer ceiling. Throws EEXIST if `dstName` is already taken.
 */
export function copyRegularFile(src: AnchoredDir, srcName: string, dst: AnchoredDir, dstName: string): void {
  const srcFd = src.openReadFd(srcName);
  try {
    const mode = fs.fstatSync(srcFd).mode & 0o777;
    // Partial output on a mid-copy failure matches the old copyFileSync; the
    // caller only surfaces an attachment it wrote in full.
    const dstFd = dst.openNewFd(dstName);
    try {
      const buffer = Buffer.allocUnsafe(64 * 1024);
      let read: number;
      while ((read = fs.readSync(srcFd, buffer, 0, buffer.length, null)) > 0) {
        // writeSync may return a short count; drain the chunk before the next read.
        for (let written = 0; written < read;) {
          written += fs.writeSync(dstFd, buffer, written, read - written);
        }
      }
      // Preserve the source mode (e.g. an executable script) as copyFileSync did.
      fs.fchmodSync(dstFd, mode);
    } finally {
      fs.closeSync(dstFd);
    }
  } finally {
    fs.closeSync(srcFd);
  }
}

function descriptorAlias(fd: number): string {
  if (process.platform === 'linux') return `/proc/self/fd/${fd}`;
  if (process.platform === 'darwin') {
    const st = fs.fstatSync(fd, { bigint: true });
    const alias = `/.vol/${st.dev}/${st.ino}`;
    const seen = fs.statSync(alias, { bigint: true, throwIfNoEntry: false });
    if (!seen || seen.dev !== st.dev || seen.ino !== st.ino) {
      throw new Error('this volume has no /.vol inode paths; refusing to fall back to a path');
    }
    return alias;
  }
  throw new Error(`anchored directory I/O is not supported on ${process.platform}`);
}
