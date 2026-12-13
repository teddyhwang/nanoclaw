import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AnchoredDir,
  AnchoredFileTooLargeError,
  DEFAULT_ANCHORED_READ_MAX_BYTES,
  copyRegularFile,
} from './anchored-dir.js';

let root: string;
let outside: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'anchored-root-'));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), 'anchored-outside-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

function openOrThrow(segments: string[], create = false): AnchoredDir {
  const dir = AnchoredDir.open(root, segments, create);
  if (!dir) throw new Error('expected a directory');
  return dir;
}

/** Make `root/name` hold `levels` nested directories with a file in the innermost. */
function nestDirs(name: string, levels: number): void {
  let dir = path.join(root, name);
  fs.mkdirSync(dir);
  for (let level = 1; level < levels; level++) {
    dir = path.join(dir, 'd');
    fs.mkdirSync(dir);
  }
  fs.writeFileSync(path.join(dir, 'file'), 'deep');
}

/** Record every descriptor fs.openSync hands out and drop it again on fs.closeSync. */
function trackDescriptors(): { open: Set<number>; opened: () => number } {
  const open = new Set<number>();
  let opened = 0;
  const openSync = fs.openSync;
  const closeSync = fs.closeSync;
  vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
    const fd = openSync(file, flags, mode);
    open.add(fd);
    opened++;
    return fd;
  });
  vi.spyOn(fs, 'closeSync').mockImplementation((fd) => {
    open.delete(fd);
    closeSync(fd);
  });
  return { open, opened: () => opened };
}

describe('AnchoredDir.open', () => {
  it('creates missing segments when asked, returns null otherwise', () => {
    expect(AnchoredDir.open(root, ['a', 'b'])).toBeNull();
    openOrThrow(['a', 'b'], true).close();
    expect(fs.statSync(path.join(root, 'a', 'b')).isDirectory()).toBe(true);
  });

  it('refuses a symlink at any segment, even when creating', () => {
    fs.mkdirSync(path.join(root, 'a'));
    fs.symlinkSync(outside, path.join(root, 'a', 'b'));
    expect(() => AnchoredDir.open(root, ['a', 'b'])).toThrow(/not a real directory/);
    expect(() => AnchoredDir.open(root, ['a', 'b', 'c'], true)).toThrow(/not a real directory/);
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it('follows a symlink in the host-owned root itself', () => {
    const link = path.join(outside, 'root-link');
    fs.symlinkSync(root, link);
    const dir = AnchoredDir.open(link, ['x'], true);
    dir?.close();
    expect(fs.existsSync(path.join(root, 'x'))).toBe(true);
  });

  it('rejects names that are not a single path segment', () => {
    const dir = openOrThrow([]);
    try {
      for (const name of ['..', '.', '', 'a/b', 'a\0b']) expect(() => dir.openDir(name)).toThrow(/unsafe entry name/);
    } finally {
      dir.close();
    }
  });
});

describe('AnchoredDir.readFile size limit', () => {
  function withFile(bytes: number | Buffer, run: (dir: AnchoredDir) => void): void {
    const file = path.join(root, 'f.bin');
    if (typeof bytes === 'number') {
      // Sparse: the size is what matters, not the content.
      fs.writeFileSync(file, '');
      fs.truncateSync(file, bytes);
    } else {
      fs.writeFileSync(file, bytes);
    }
    const dir = openOrThrow([]);
    try {
      run(dir);
    } finally {
      dir.close();
    }
  }

  it('reads a file under the limit in full', () => {
    withFile(Buffer.from('hello'), (dir) => {
      expect(dir.readFile('f.bin', { maxBytes: 6 }).toString()).toBe('hello');
    });
  });

  it('reads a file exactly at the limit, including an empty file at zero', () => {
    withFile(Buffer.from('hello'), (dir) => {
      expect(dir.readFile('f.bin', { maxBytes: 5 }).toString()).toBe('hello');
    });
    withFile(Buffer.alloc(0), (dir) => {
      expect(dir.readFile('f.bin', { maxBytes: 0 }).length).toBe(0);
    });
  });

  it('refuses a file over the limit with a typed EFBIG error and reads nothing', () => {
    withFile(Buffer.from('hello!'), (dir) => {
      const readSync = vi.spyOn(fs, 'readSync');
      expect(() => dir.readFile('f.bin', { maxBytes: 5 })).toThrow(AnchoredFileTooLargeError);
      expect(() => dir.readFile('f.bin', { maxBytes: 5 })).toThrow(
        expect.objectContaining({ code: 'EFBIG', fileName: 'f.bin', maxBytes: 5, size: 6 }),
      );
      // Checked on the opened descriptor before any byte is read.
      expect(readSync).not.toHaveBeenCalled();
    });
  });

  it('applies the default limit when the caller names none, and a per-caller override', () => {
    withFile(DEFAULT_ANCHORED_READ_MAX_BYTES + 1, (dir) => {
      expect(() => dir.readFile('f.bin')).toThrow(AnchoredFileTooLargeError);
      expect(dir.readFile('f.bin', { maxBytes: DEFAULT_ANCHORED_READ_MAX_BYTES + 1 }).length).toBe(
        DEFAULT_ANCHORED_READ_MAX_BYTES + 1,
      );
    });
    withFile(Buffer.from('0123456789'), (dir) => {
      expect(dir.readFile('f.bin').toString()).toBe('0123456789');
      expect(() => dir.readFile('f.bin', { maxBytes: 4 })).toThrow(/larger than the 4-byte read limit/);
    });
  });

  it('rejects an invalid limit', () => {
    withFile(Buffer.from('x'), (dir) => {
      for (const maxBytes of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(() => dir.readFile('f.bin', { maxBytes })).toThrow(RangeError);
      }
    });
  });

  it('stops at the limit when the file grows past it after the size check', () => {
    withFile(Buffer.from('small'), (dir) => {
      const realRead = fs.readSync;
      let grown = false;
      const readSync = vi.spyOn(fs, 'readSync').mockImplementation(((...args: Parameters<typeof fs.readSync>) => {
        if (!grown) {
          grown = true;
          fs.appendFileSync(path.join(root, 'f.bin'), Buffer.alloc(10_000, 1));
        }
        return realRead(...args);
      }) as never);
      expect(() => dir.readFile('f.bin', { maxBytes: 100 })).toThrow(AnchoredFileTooLargeError);
      // Never more than limit + 1 bytes requested in total.
      const requested = readSync.mock.calls.reduce((sum, call) => sum + ((call as unknown[])[3] as number), 0);
      expect(requested).toBeLessThanOrEqual(101);
    });
  });

  it('reads a file that grows after the size check but stays within the limit', () => {
    withFile(Buffer.from('ab'), (dir) => {
      const realRead = fs.readSync;
      let grown = false;
      vi.spyOn(fs, 'readSync').mockImplementation(((...args: Parameters<typeof fs.readSync>) => {
        if (!grown) {
          grown = true;
          fs.appendFileSync(path.join(root, 'f.bin'), 'cdefgh');
        }
        return realRead(...args);
      }) as never);
      expect(dir.readFile('f.bin', { maxBytes: 8 }).toString()).toBe('abcdefgh');
    });
  });
});

describe('operations stay on the opened directory', () => {
  it('keep working on the original after the path is swapped for a symlink', () => {
    const dir = openOrThrow(['inbox', 'msg'], true);
    try {
      fs.renameSync(path.join(root, 'inbox'), path.join(root, 'inbox-moved'));
      fs.symlinkSync(outside, path.join(root, 'inbox'));

      dir.writeNewFile('a.txt', Buffer.from('a'));
      expect(dir.readFile('a.txt').toString()).toBe('a');
      expect(dir.entries()).toEqual(['a.txt']);
      dir.unlink('a.txt');
    } finally {
      dir.close();
    }
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(fs.readdirSync(path.join(root, 'inbox-moved', 'msg'))).toEqual([]);
  });

  it('writeNewFile refuses an existing entry, a symlink included', () => {
    const target = path.join(outside, 'target.txt');
    fs.writeFileSync(target, 'keep');
    const dir = openOrThrow([]);
    try {
      fs.symlinkSync(target, path.join(root, 'link.txt'));
      expect(() => dir.writeNewFile('link.txt', Buffer.from('x'))).toThrow(/EEXIST/);
      dir.writeNewFile('new.txt', Buffer.from('x'));
      expect(() => dir.writeNewFile('new.txt', Buffer.from('y'))).toThrow(/EEXIST/);
    } finally {
      dir.close();
    }
    expect(fs.readFileSync(target, 'utf-8')).toBe('keep');
  });

  it('readFile refuses a symlink, a directory and a FIFO without blocking', () => {
    const target = path.join(outside, 'secret.txt');
    fs.writeFileSync(target, 'secret');
    fs.symlinkSync(target, path.join(root, 'link.txt'));
    fs.mkdirSync(path.join(root, 'sub'));
    execFileSync('mkfifo', [path.join(root, 'pipe')]);
    const dir = openOrThrow([]);
    try {
      expect(() => dir.readFile('link.txt')).toThrow();
      expect(() => dir.readFile('sub')).toThrow(/not a regular file/);
      expect(() => dir.readFile('pipe')).toThrow(/not a regular file/);
      expect(() => dir.readFile('missing')).toThrow(/ENOENT/);
    } finally {
      dir.close();
    }
  });

  it('replaceFile swaps a symlinked leaf for the new content and leaves the target alone', () => {
    const target = path.join(outside, 'host.json');
    fs.writeFileSync(target, 'host');
    fs.symlinkSync(target, path.join(root, 'settings.json'));
    const dir = openOrThrow([]);
    try {
      dir.replaceFile('settings.json', 'new');
    } finally {
      dir.close();
    }
    expect(fs.readFileSync(target, 'utf-8')).toBe('host');
    expect(fs.lstatSync(path.join(root, 'settings.json')).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(root, 'settings.json'), 'utf-8')).toBe('new');
    expect(fs.readdirSync(root)).toEqual(['settings.json']);
  });

  it('replaceFile writes into the opened directory after its path is swapped for a symlink', () => {
    fs.mkdirSync(path.join(root, 'state'));
    fs.writeFileSync(path.join(root, 'state', 'settings.json'), 'old');
    const dir = openOrThrow(['state']);
    try {
      fs.renameSync(path.join(root, 'state'), path.join(root, 'moved'));
      fs.symlinkSync(outside, path.join(root, 'state'));
      dir.replaceFile('settings.json', 'new');
    } finally {
      dir.close();
    }
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(fs.readFileSync(path.join(root, 'moved', 'settings.json'), 'utf-8')).toBe('new');
    expect(fs.readdirSync(path.join(root, 'moved'))).toEqual(['settings.json']);
  });

  it('replaceFile leaves a pre-existing entry under the temp name alone', () => {
    const dir = openOrThrow([]);
    const now = Date.now();
    const spy = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      fs.writeFileSync(path.join(root, `a.txt.tmp-${process.pid}-${now}`), 'theirs');
      expect(() => dir.replaceFile('a.txt', 'mine')).toThrow(/EEXIST/);
    } finally {
      spy.mockRestore();
      dir.close();
    }
    expect(fs.readFileSync(path.join(root, `a.txt.tmp-${process.pid}-${now}`), 'utf-8')).toBe('theirs');
    expect(fs.existsSync(path.join(root, 'a.txt'))).toBe(false);
  });

  it('copyRegularFile streams multi-chunk content intact and preserves mode', () => {
    const src = openOrThrow(['src'], true);
    const dst = openOrThrow(['dst'], true);
    try {
      // Larger than the 64 KiB copy buffer, so the streaming loop runs several times.
      const payload = Buffer.alloc(200 * 1024, 0x61);
      src.writeNewFile('run.sh', payload);
      fs.chmodSync(path.join(root, 'src', 'run.sh'), 0o755);

      copyRegularFile(src, 'run.sh', dst, 'run.sh');

      const copied = path.join(root, 'dst', 'run.sh');
      expect(fs.readFileSync(copied).equals(payload)).toBe(true);
      expect(fs.statSync(copied).mode & 0o777).toBe(0o755);
      // Exclusive create: a second copy onto the same name is refused.
      expect(() => copyRegularFile(src, 'run.sh', dst, 'run.sh')).toThrow(/EEXIST/);
    } finally {
      src.close();
      dst.close();
    }
  });

  it('copyRegularFile refuses a symlinked source, writing nothing', () => {
    const outsideFile = path.join(outside, 'secret');
    fs.writeFileSync(outsideFile, 'secret');
    const src = openOrThrow(['src'], true);
    const dst = openOrThrow(['dst'], true);
    try {
      fs.symlinkSync(outsideFile, path.join(root, 'src', 'link'));
      expect(() => copyRegularFile(src, 'link', dst, 'out')).toThrow();
      expect(fs.existsSync(path.join(root, 'dst', 'out'))).toBe(false);
    } finally {
      src.close();
      dst.close();
    }
  });

  it('unlink removes a symlink, never its target', () => {
    const target = path.join(outside, 'target.txt');
    fs.writeFileSync(target, 'keep');
    fs.symlinkSync(target, path.join(root, 'link.txt'));
    const dir = openOrThrow([]);
    try {
      expect(dir.lstat('link.txt').isSymbolicLink()).toBe(true);
      dir.unlink('link.txt');
      dir.symlink('/app/skills/x', 'x');
    } finally {
      dir.close();
    }
    expect(fs.readFileSync(target, 'utf-8')).toBe('keep');
    expect(fs.readlinkSync(path.join(root, 'x'))).toBe('/app/skills/x');
  });

  it('recursive removal stays in the pinned directory and removes links without touching their targets', () => {
    fs.mkdirSync(path.join(root, 'parent', 'tree', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(root, 'parent', 'tree', 'nested', 'file'), 'remove');
    fs.writeFileSync(path.join(outside, 'keep'), 'keep');
    fs.symlinkSync(outside, path.join(root, 'parent', 'tree', 'link'));
    fs.symlinkSync(outside, path.join(root, 'parent', 'link'));
    const dir = openOrThrow(['parent']);
    try {
      fs.renameSync(path.join(root, 'parent'), path.join(root, 'moved'));
      fs.symlinkSync(outside, path.join(root, 'parent'));
      dir.remove('tree', true);
      dir.remove('link', true);
      dir.remove('missing', true);
      expect(dir.entries()).toEqual([]);
    } finally {
      dir.close();
    }
    expect(fs.readdirSync(path.join(root, 'moved'))).toEqual([]);
    expect(fs.readdirSync(outside)).toEqual(['keep']);
    expect(fs.readFileSync(path.join(outside, 'keep'), 'utf-8')).toBe('keep');
  });

  it('keeps nonrecursive removal leaf-only and validates both recursive entry points', () => {
    nestDirs('tree', 1);
    const dir = openOrThrow([]);
    try {
      expect(() => dir.remove('tree')).toThrow();
      expect(() => dir.removeTree('../tree')).toThrow(/unsafe entry name/);
      expect(() => dir.remove('.', true)).toThrow(/unsafe entry name/);
      expect(fs.existsSync(path.join(root, 'tree', 'file'))).toBe(true);
      dir.remove('missing');
      dir.removeTree('tree');
      dir.removeTree('tree');
      expect(dir.entries()).toEqual([]);
    } finally {
      dir.close();
    }
  });

  it.each(['remove', 'removeTree'] as const)('%s preserves odd and non-UTF8 child names', (method) => {
    // Filenames are raw bytes on Unix; the recursive walk must delete each one
    // by its real name, not abort partway and strand the rest.
    fs.mkdirSync(path.join(root, 'skill'));
    fs.writeFileSync(path.join(root, 'skill', 'SKILL.md'), 'skill');
    fs.writeFileSync(path.join(root, 'skill', 'report\\2026.md'), 'odd');
    // A raw 0xff byte is a valid Linux filename but rejected on UTF-8-only
    // filesystems (APFS) — exercise it where the platform allows, skip where not.
    try {
      fs.writeFileSync(Buffer.concat([Buffer.from(path.join(root, 'skill') + '/'), Buffer.from([0xff])]), 'raw');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EINVAL' && code !== 'EILSEQ') throw error;
    }
    const dir = openOrThrow([]);
    try {
      if (method === 'removeTree') dir.removeTree('skill');
      else dir.remove('skill', true);
      expect(dir.entries()).toEqual([]);
    } finally {
      dir.close();
    }
  });

  it('removes a tree of 64 nested directories', () => {
    nestDirs('tree', 64);
    const dir = openOrThrow([]);
    try {
      dir.remove('tree', true);
      expect(dir.entries()).toEqual([]);
    } finally {
      dir.close();
    }
  });

  it('refuses a deeper tree before opening another level and closes every directory it pinned', () => {
    nestDirs('tree', 65);
    const fds = trackDescriptors();
    const dir = openOrThrow([]);
    try {
      expect(() => dir.remove('tree', true)).toThrow(/too deep to remove safely/);
      expect(dir.entries()).toEqual(['tree']);
    } finally {
      dir.close();
    }
    // The anchor plus the 64 allowed levels; the 65th is never opened.
    expect(fds.opened()).toBe(1 + 64);
    expect(fds.open.size).toBe(0);
  });

  it('stops a walk that a concurrent rename keeps sending back to the same two directories', () => {
    // Before each listing after the first, the container swaps parent and child,
    // so every level reopens one of the same two inodes and only the bound ends
    // it. The swaps stop after 100 so an unbounded walk fails instead of hanging.
    fs.mkdirSync(path.join(root, 'tree', 'c'), { recursive: true });
    let outer = 'tree';
    let inner = 'c';
    let listings = 0;
    const opendirSync = fs.opendirSync;
    vi.spyOn(fs, 'opendirSync').mockImplementation((dirPath, options) => {
      if (listings++ > 0 && listings <= 100) {
        fs.renameSync(path.join(root, outer, inner), path.join(root, inner));
        fs.renameSync(path.join(root, outer), path.join(root, inner, outer));
        [outer, inner] = [inner, outer];
      }
      return opendirSync(dirPath, options);
    });
    const fds = trackDescriptors();
    const dir = openOrThrow([]);
    try {
      expect(() => dir.remove('tree', true)).toThrow(/too deep to remove safely/);
    } finally {
      dir.close();
    }
    expect(listings).toBe(64);
    expect(fds.open.size).toBe(0);
  });

  it.each([
    { width: 4097, reads: 4097, levels: 1, error: /too many entries/ },
    { width: 4096, reads: 16384, levels: 4, error: /work limit/ },
  ])('bounds listings across $levels levels and releases streams and pins', ({ width, reads, levels, error }) => {
    nestDirs('tree', levels);
    const dir = openOrThrow([]);
    const fds = trackDescriptors();
    const opendir = fs.opendirSync;
    let count = 0;
    let closed = 0;
    // Repeat the single real dirent to exercise the ceilings without creating
    // thousands of files. Each completed listing descends into its last name.
    vi.spyOn(fs, 'opendirSync').mockImplementation((alias, options) => {
      const listing = opendir(alias, options);
      const entry = listing.readSync();
      let emitted = 0;
      const close = listing.closeSync.bind(listing);
      vi.spyOn(listing, 'readSync').mockImplementation(() => {
        count++;
        return emitted++ < width ? entry : null;
      });
      vi.spyOn(listing, 'closeSync').mockImplementation(() => {
        close();
        closed++;
      });
      return listing;
    });
    try {
      expect(() => dir.removeTree('tree')).toThrow(error);
      expect(count).toBe(reads);
      expect(closed).toBe(levels);
      expect(fds.open.size).toBe(0);
      expect(dir.entries()).toEqual(['tree']);
    } finally {
      dir.close();
    }
  });

  it('copies only the supplied file tree into the pinned directory and preserves executable permissions', () => {
    fs.mkdirSync(path.join(root, 'src', 'scripts', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'SKILL.md'), 'skill');
    fs.writeFileSync(path.join(root, 'src', 'scripts', 'run.sh'), '#!/bin/sh\n', { mode: 0o755 });
    fs.writeFileSync(path.join(root, 'src', 'scripts', 'nested', 'data'), 'data');
    fs.writeFileSync(path.join(root, 'src', 'unlisted'), 'not selected');
    const src = openOrThrow(['src']);
    const dst = openOrThrow(['dst'], true);
    try {
      fs.renameSync(path.join(root, 'dst'), path.join(root, 'moved'));
      fs.symlinkSync(outside, path.join(root, 'dst'));
      dst.copyFiles(src, 'skill', ['SKILL.md', 'scripts/run.sh', 'scripts/nested/data']);
    } finally {
      src.close();
      dst.close();
    }
    const copied = path.join(root, 'moved', 'skill');
    expect(fs.readdirSync(copied)).toEqual(['SKILL.md', 'scripts']);
    expect(fs.readFileSync(path.join(copied, 'SKILL.md'), 'utf-8')).toBe('skill');
    expect(fs.readFileSync(path.join(copied, 'scripts', 'run.sh'), 'utf-8')).toBe('#!/bin/sh\n');
    expect(fs.statSync(path.join(copied, 'scripts', 'run.sh')).mode & 0o777).toBe(0o755);
    expect(fs.readFileSync(path.join(copied, 'scripts', 'nested', 'data'), 'utf-8')).toBe('data');
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it.each(['file', 'directory', 'symlink'])('refuses a copy destination occupied by a %s', (kind) => {
    const src = openOrThrow(['src'], true);
    const dst = openOrThrow(['dst'], true);
    const taken = path.join(root, 'dst', 'taken');
    fs.writeFileSync(path.join(outside, 'keep'), 'keep');
    if (kind === 'file') fs.writeFileSync(taken, 'keep');
    if (kind === 'directory') fs.mkdirSync(taken);
    if (kind === 'symlink') fs.symlinkSync(outside, taken);
    try {
      src.writeNewFile('file', Buffer.from('new'));
      expect(() => dst.copyFiles(src, 'taken', ['file'])).toThrow(/EEXIST/);
      if (kind === 'file') expect(fs.readFileSync(taken, 'utf-8')).toBe('keep');
      if (kind === 'directory') expect(fs.readdirSync(taken)).toEqual([]);
      if (kind === 'symlink') expect(fs.readlinkSync(taken)).toBe(outside);
    } finally {
      src.close();
      dst.close();
    }
    expect(fs.readdirSync(outside)).toEqual(['keep']);
    expect(fs.readFileSync(path.join(outside, 'keep'), 'utf-8')).toBe('keep');
  });

  it.each(['file', 'directory'])('refuses a %s name occupied while copying a tree', (kind) => {
    fs.mkdirSync(path.join(root, 'src', 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'scripts', 'run.sh'), 'new');
    fs.writeFileSync(path.join(root, 'src', 'SKILL.md'), 'new');
    const src = openOrThrow(['src']);
    const dst = openOrThrow(['dst'], true);
    const openDir = AnchoredDir.prototype.openDir;
    vi.spyOn(AnchoredDir.prototype, 'openDir').mockImplementation(function (this: AnchoredDir, name, create) {
      const dir = openDir.call(this, name, create);
      if (name === 'copy' && dir) {
        if (kind === 'file') dir.writeNewFile('SKILL.md', Buffer.from('keep'));
        else dir.openDir('scripts', true)!.close();
      }
      return dir;
    });
    try {
      expect(() => dst.copyFiles(src, 'copy', ['SKILL.md', 'scripts/run.sh'])).toThrow(/EEXIST/);
    } finally {
      src.close();
      dst.close();
    }
    const copied = path.join(root, 'dst', 'copy');
    if (kind === 'file') expect(fs.readFileSync(path.join(copied, 'SKILL.md'), 'utf-8')).toBe('keep');
    else expect(fs.readdirSync(path.join(copied, 'scripts'))).toEqual([]);
  });
});
