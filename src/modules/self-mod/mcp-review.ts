import { escapeInvisibles } from '../../card-text.js';
import { parseMcpServerConfig, validateMcpServerName } from '../../container-config.js';

// Also exported by request.ts for the template/plugin stamp path.
export const SECRET_ENV_KEY_RE = /(TOKEN|SECRET|PASSW(OR)?D|API_?KEY|APIKEY|CREDENTIAL|PRIVATE_?KEY|AUTH)/i;
export const SECRET_VALUE_RE = /^(sk-|ghp_|github_pat_|xox[a-z]-|AKIA|-----BEGIN )/;

const sensitive = 'Sensitive MCP settings are not supported. Omit credentials and use a public configuration.';
const invalid = 'Invalid MCP configuration.';

function sensitiveKey(key: string): boolean {
  const compact = key.normalize('NFKC').replace(/[^a-z0-9]/gi, '');
  return (
    SECRET_ENV_KEY_RE.test(compact) ||
    /cookie|bearer|passphrase|accesskey|signingkey|sessionid|sessionkey|clientkey|subscriptionkey|connectionstring/i.test(
      compact,
    ) ||
    /(?:^|[-_.])(?:key|sig|signature|session|pwd|pass|jwt|dsn)$/i.test(key)
  );
}

// Check embedded values as well as whole values (e.g. option assignments,
// header lines, and URLs supplied as stdio arguments). Never resolve a reference.
function sensitiveText(text: string): boolean {
  const value = text.normalize('NFKC').replace(/\p{Cf}/gu, '');
  if (
    SECRET_VALUE_RE.test(value) ||
    /(?:^|[^a-z0-9])(?:sk-|gh[pousr]_|github_pat_|xox[a-z]-|AKIA|-----BEGIN |eyJ[\w-]+\.|(?:basic|bearer)\s+)|:\/\/[^/\s?#]*@/i.test(
      value,
    )
  ) {
    return true;
  }
  for (const match of value.matchAll(/[\w.-]+/g)) {
    const word = match[0];
    if (!sensitiveKey(word)) continue;
    const rest = value.slice(match.index + word.length);
    if (word.startsWith('-') || /^["']?\s*[:=]/.test(rest)) return true;
  }
  return false;
}

function unsafeText(text: string, path = false): boolean {
  if (sensitiveText(text)) return true;
  if (!path && !/%[\da-f]{2}/i.test(text)) return false;
  try {
    const decoded = decodeURIComponent(text);
    // A labeled path parameter can carry a literal with no recognizable prefix.
    if (path && decoded.split('/').slice(0, -1).some(sensitiveKey)) return true;
    return /%[\da-f]{2}/i.test(decoded) || sensitiveText(decoded);
    // eslint-disable-next-line no-catch-all/no-catch-all -- malformed encoding cannot be reviewed reliably
  } catch {
    return true;
  }
}

function unsafeUrl(url: string): boolean {
  const parsed = new URL(url);
  if (parsed.username || parsed.password || parsed.hash || unsafeText(parsed.pathname, true)) return true;
  for (const [key, value] of parsed.searchParams) {
    if (sensitiveKey(key) || unsafeText(key) || unsafeText(value)) return true;
  }
  return false;
}

function unsafeSettings(settings: Record<string, string>): boolean {
  return Object.entries(settings).some(([key, value]) => sensitiveKey(key) || unsafeText(key) || unsafeText(value));
}

/** Precheck and hold must agree: only build a card from the exact accepted payload. */
export function reviewMcpServer(content: Record<string, unknown>) {
  const name = content.name;
  if (typeof name !== 'string' || !name) return { error: 'name is required.' };
  let config;
  try {
    validateMcpServerName(name);
    config = parseMcpServerConfig(content);
    // eslint-disable-next-line no-catch-all/no-catch-all -- parser messages may contain untrusted input
  } catch {
    return { error: invalid };
  }
  const payload = { name, ...config };
  if (Buffer.byteLength(JSON.stringify(payload)) > 16384) return { error: 'payload exceeds 16384 bytes.' };
  if (unsafeText(name) || unsafeText(config.instructions ?? '')) return { error: sensitive };

  let fields: Record<string, unknown>;
  if (config.type === 'http') {
    if (unsafeUrl(config.url) || unsafeSettings(config.headers ?? {})) return { error: sensitive };
    fields = { name, type: config.type, url: config.url, headers: config.headers };
  } else {
    if (config.cwd !== undefined) return { error: 'cwd is only supported for plugin-shipped servers.' };
    const args = config.args ?? [];
    const env = config.env ?? {};
    if (args.length > 32) return { error: 'max 32 args per server.' };
    if (Object.keys(env).length > 32) return { error: 'max 32 env vars per server.' };
    const unsafeArgs = args.some(
      (arg, index) =>
        unsafeText(arg) ||
        (index + 1 < args.length && /^(?:basic|bearer|token|password|api[-_]?key|authorization)$/i.test(arg.trim())),
    );
    if (unsafeText(config.command) || unsafeArgs || unsafeSettings(env)) return { error: sensitive };
    fields = { name, command: config.command, args, env };
  }
  fields.instructions = config.instructions;
  const lines = Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}: ${escapeInvisibles(JSON.stringify(value))}`);
  return { payload, lines };
}
