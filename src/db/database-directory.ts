import fs from 'fs';
import path from 'path';

/** Validate each component before creating anything beneath it. Never change
 * an existing directory: even an engine dataDir can point at a shared tree. */
export function prepareDatabaseDirectory(dir: string, uid: number, readonly: boolean): boolean {
  const root = path.parse(dir).root;
  if (!root || dir === root) throw new Error(`Unsafe central SQLite directory: ${dir}`);
  let current = root;
  for (const component of dir.slice(root.length).split(path.sep)) {
    current = path.join(current, component);
    let stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) {
      if (readonly) return false;
      fs.mkdirSync(current, { mode: 0o700 });
      stat = fs.lstatSync(current);
    }
    if (current === dir) {
      if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o777) !== 0o700) {
        throw new Error(`Unsafe central SQLite directory: ${dir} (requires owner-only 0700)`);
      }
      continue;
    }
    // macOS temp paths commonly start with one of these system aliases.
    if (
      process.platform === 'darwin' &&
      (current === '/var' || current === '/tmp') &&
      stat.isSymbolicLink() &&
      stat.uid === 0 &&
      fs.realpathSync(current) === `/private${current}`
    ) {
      stat = fs.statSync(current);
    }
    // A sticky temp root protects entries owned by this user. Its children
    // still undergo the same checks, including ownership of the final dir.
    if (
      !stat.isDirectory() ||
      (stat.uid !== 0 && stat.uid !== uid) ||
      ((stat.mode & 0o022) !== 0 && !(stat.mode & 0o1000))
    ) {
      throw new Error(`Unsafe central SQLite directory: ${current}`);
    }
  }
  return true;
}
