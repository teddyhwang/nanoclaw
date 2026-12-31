/**
 * The launcher as a shell command, for messages that tell a person what to run.
 * A full path works from any folder without `ncl` being on PATH.
 *
 * Found from the project root, not from this file: a host may run the engine
 * from a packed copy, while the launcher to run is the one in its checkout.
 */
import fs from 'fs';
import path from 'path';

import { getEnginePaths } from '../engine/paths.js';

export function nclCommand(projectRoot: string = getEnginePaths().projectRoot): string {
  const embedded = path.join(projectRoot, 'packages/nanoclaw/bin/ncl');
  const launcher = fs.existsSync(embedded) ? embedded : path.join(projectRoot, 'bin/ncl');
  return /^[\w./-]+$/.test(launcher) ? launcher : `'${launcher.replaceAll("'", `'\\''`)}'`;
}
