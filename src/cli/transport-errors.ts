import { getLaunchdLabel, getSystemdUnit } from '../install-slug.js';
import { escapeTerminalValue } from './terminal-text.js';

export function formatTransportError(e: unknown): string {
  const msg = escapeTerminalValue(e instanceof Error ? e.message : String(e));
  if (msg.includes('ENOENT') || msg.includes('ECONNREFUSED')) {
    // An embedding host owns the service, under its own name and tooling.
    const embeddedRoot = process.env.NANOCLAW_EMBEDDED_ROOT;
    if (embeddedRoot) {
      return [
        `ncl: cannot reach NanoClaw host (${msg}).`,
        `Is the host running? NanoClaw is embedded in ${escapeTerminalValue(embeddedRoot)}; start or restart it with that project's service tooling.`,
        ``,
      ].join('\n');
    }
    // `bin/ncl` cd's to the project root before exec'ing client.ts, so
    // process.cwd() is the install dir — install-slug helpers pick up
    // the right per-checkout suffix, and it is where the nohup launcher is.
    return [
      `ncl: cannot reach NanoClaw host (${msg}).`,
      `Is the host running? Start it with: pnpm run dev`,
      `Or, if installed as a service:`,
      `  macOS:  launchctl kickstart -k gui/$(id -u)/${escapeTerminalValue(getLaunchdLabel())}`,
      `  Linux:  systemctl --user restart ${escapeTerminalValue(getSystemdUnit())}`,
      `  Linux without systemd (e.g. WSL):  bash start-nanoclaw.sh (from ${escapeTerminalValue(process.cwd())})`,
      ``,
    ].join('\n');
  }
  return `ncl: transport error: ${msg}\n`;
}
