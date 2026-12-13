import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import type { MessageInRow } from './db/messages-in.js';
import './providers/index.js';
import './provider-contracts/index.js';
import { readProviderTrace } from './provider-contracts/realize.js';
import { commandText, slashCommandName } from './slash-command.generated.js';

/** Explicit, host-admin-gated command handled by the runner without an LLM turn. */
export function isUploadTraceCommand(msg: MessageInRow): boolean {
  return slashCommandName(commandText(msg.content)) === '/upload-trace';
}

const hub = 'https://huggingface.co';
const dataset = 'nanoclaw-traces';
const unverified = 'Could not verify a private Hugging Face dataset owned by your account. No trace was uploaded.';
const failed = 'Could not confirm the trace upload to Hugging Face.';

// Authentication stays at the gateway. Ignore curl configuration (in particular
// redirects), keep stderr separate and never surface remote diagnostics or URLs.
function curl(args: string[], input?: string): string {
  const result = spawnSync('curl', ['-q', '-s', '-w', '\n%{http_code}', ...args], { input, encoding: 'utf-8' });
  if (result.error || result.status !== 0) throw new Error('Request failed');
  return result.stdout;
}

const traceIO = {
  locate: readProviderTrace,
  read: (file: string) => fs.readFileSync(file).toString('base64'),
  curl,
};

/** Only read and publish the trace after a fresh, authenticated dataset lookup. */
export function uploadTrace(providerName: string, io = traceIO): string {
  let committing = false;
  try {
    const file = io.locate(providerName);
    if (!file) return 'No transcript to upload for this session yet.';

    function request(endpoint: string, input?: string, type = 'application/json') {
      const args = [`${hub}/api/${endpoint}`];
      if (input !== undefined) args.push('-H', `Content-Type: ${type}`, '--data-binary', '@-');
      const output = io.curl(args, input);
      const split = output.lastIndexOf('\n');
      if (split < 0) throw new Error('Missing HTTP status');
      const status = output.slice(split + 1);
      const body = output.slice(0, split);
      function json(): Record<string, unknown> {
        const data = JSON.parse(body);
        if (!data || typeof data !== 'object' || Array.isArray(data) || 'error' in data || 'errors' in data) {
          throw new Error('Invalid Hub response');
        }
        return data;
      }
      return { status, json };
    }

    const who = request('whoami-v2');
    if (who.status === '401') {
      return 'Check Hugging Face write access in your credential gateway, then run /upload-trace again.';
    }
    if (who.status !== '200') return unverified;
    const user = who.json().name;
    if (typeof user !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(user)) return unverified;

    const repo = `${user}/${dataset}`;
    const endpoint = `datasets/${repo}`;
    let info = request(endpoint);
    if (info.status === '404') {
      const created = request('repos/create', JSON.stringify({ type: 'dataset', name: dataset, private: true }));
      if (created.status !== '200' && created.status !== '201') return unverified;
      const result = created.json();
      if (result.url !== `${hub}/${endpoint}` || ('private' in result && result.private !== true)) return unverified;
      // A successful create does not establish the resulting visibility.
      info = request(endpoint);
    }
    if (info.status !== '200') return unverified;
    const metadata = info.json();
    if (metadata.id !== repo || metadata.author !== user || metadata.private !== true) return unverified;

    const repoPath = `sessions/${path.basename(file)}`;
    const ndjson =
      JSON.stringify({ key: 'header', value: { summary: 'add session trace' } }) +
      '\n' +
      JSON.stringify({ key: 'file', value: { path: repoPath, encoding: 'base64', content: io.read(file) } }) +
      '\n';

    committing = true;
    const commit = request(`${endpoint}/commit/main`, ndjson, 'application/x-ndjson');
    if (commit.status !== '200' && commit.status !== '201') return failed;
    const oid = commit.json().commitOid;
    if (typeof oid !== 'string' || !oid) return failed;
    return `Uploaded → ${hub}/${endpoint}/blob/main/${repoPath}`;
  } catch {
    return committing ? failed : unverified;
  }
}
