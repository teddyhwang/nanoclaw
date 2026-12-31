/**
 * The launcher as a shell command, for messages that tell a person what to run.
 * A full path works from any folder without `ncl` being on PATH.
 */
import { fileURLToPath } from 'url';

const launcher = fileURLToPath(new URL('../../bin/ncl', import.meta.url));

export const NCL_COMMAND = /^[\w./-]+$/.test(launcher) ? launcher : `'${launcher.replaceAll("'", `'\\''`)}'`;
