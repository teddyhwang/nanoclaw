/**
 * Tests for session-manager's direct outbound write path.
 *
 * Drives the real `writeOutboundDirect` entry against a real session folder
 * on disk. A previous implementation opened the outbound DB through
 * `openOutboundDb` (readonly: true), so every INSERT threw SQLITE_READONLY
 * and the command-gate denial path silently never delivered. Goes red if the
 * open call reverts to the readonly form.
 */
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./config.js', async () => {
  const actual = await vi.importActual<typeof import('./config.js')>('./config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-write-outbound' };
});

import {
  destroySessionMailbox,
  initSessionFolder,
  sessionContextPath,
  sessionDir,
  withMailboxSession,
  writeOutboundDirect,
  writeSessionContext,
  writeSessionMessage,
  writeSessionMessageOnce,
} from './session-manager.js';
import { inboundDbPath, outboundDbPath } from './mailbox/sqlite/paths.js';
import { initTestDb, closeDb, runMigrations, createAgentGroup } from './db/index.js';
import { createSession } from './db/sessions.js';
import type { Session } from './types.js';

const TEST_DIR = '/tmp/nanoclaw-test-write-outbound';
const AG = 'ag-test';
const SESS = 'sess-test';

describe('open folder handles', () => {
  // Regression: every message left the session and mailbox folders open, and a
  // long history import ran the host out of descriptors.
  it('stay flat across thousands of written messages', async () => {
    await runMigrations(await initTestDb());
    await createAgentGroup({
      id: AG,
      name: 'A',
      folder: 'a',
      agent_provider: null,
      created_at: new Date().toISOString(),
    });
    await createSession({
      id: SESS,
      agent_group_id: AG,
      messaging_group_id: null,
      session_mode: 'agent-shared',
      thread_id: null,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: new Date().toISOString(),
    } as Session);
    initSessionFolder(AG, SESS);
    const write = (i: number) =>
      writeSessionMessage(AG, SESS, {
        id: `m-${i}`,
        kind: 'chat',
        timestamp: new Date().toISOString(),
        content: '{}',
        trigger: false,
      });
    await write(0);
    const before = fs.readdirSync('/dev/fd').length;
    for (let i = 1; i <= 3000; i++) await write(i);
    expect(fs.readdirSync('/dev/fd').length - before).toBeLessThan(10);
  }, 120_000);
});

function readMessagesOut(): Array<{ id: string; seq: number; kind: string; content: string }> {
  const db = new Database(outboundDbPath(AG, SESS), { readonly: true });
  try {
    return db.prepare('SELECT id, seq, kind, content FROM messages_out ORDER BY seq').all() as Array<{
      id: string;
      seq: number;
      kind: string;
      content: string;
    }>;
  } finally {
    db.close();
  }
}

beforeEach(() => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  initSessionFolder(AG, SESS);
});

afterEach(() => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

describe('withMailboxSession', () => {
  it('rejects same-key nesting and allows different keys', async () => {
    await expect(withMailboxSession(AG, SESS, () => withMailboxSession(AG, SESS, () => undefined))).rejects.toThrow(
      `Nested mailbox session for ${AG}/${SESS}`,
    );

    await expect(
      withMailboxSession(AG, SESS, () => withMailboxSession(AG, `${SESS}-other`, () => undefined)),
    ).resolves.toBeUndefined();
  });

  it('destroys only mailbox-owned files', async () => {
    const workspaceFile = path.join(sessionDir(AG, SESS), 'workspace.txt');
    fs.writeFileSync(workspaceFile, 'keep');

    await destroySessionMailbox(AG, SESS);

    expect(fs.existsSync(inboundDbPath(AG, SESS))).toBe(false);
    expect(fs.existsSync(outboundDbPath(AG, SESS))).toBe(false);
    expect(fs.readFileSync(workspaceFile, 'utf8')).toBe('keep');
  });
});

describe('writeSessionContext', () => {
  it('writes from a host-owned path even if the agent plants the old session path', () => {
    const plantedPath = path.join(sessionDir(AG, SESS), '.nanoclaw-session.json');
    const victimPath = path.join(TEST_DIR, 'victim.json');
    fs.writeFileSync(victimPath, 'unchanged');
    fs.symlinkSync(victimPath, plantedPath);

    writeSessionContext(AG, SESS, { implementation: 'test' });

    const contextPath = sessionContextPath(AG, SESS);
    expect(contextPath.startsWith(`${sessionDir(AG, SESS)}${path.sep}`)).toBe(false);
    expect(fs.readFileSync(victimPath, 'utf8')).toBe('unchanged');
    expect(fs.lstatSync(plantedPath).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(contextPath, 'utf8'))).toEqual({
      agentGroupId: AG,
      sessionId: SESS,
      mailbox: { implementation: 'test' },
    });
    expect(fs.statSync(contextPath).mode & 0o777).toBe(0o600);
  });
});

describe('writeOutboundDirect', () => {
  it('inserts into messages_out with an even host-side seq (requires a writable outbound.db)', async () => {
    // With a readonly open this very call throws SQLITE_READONLY.
    await writeOutboundDirect(AG, SESS, {
      id: 'denial-1',
      kind: 'chat',
      platformId: 'slack:C1',
      channelType: 'slack',
      threadId: null,
      content: JSON.stringify({ text: 'Admin commands are restricted.' }),
    });

    const rows = readMessagesOut();
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe('denial-1');
    expect(rows[0].seq).toBe(2);
    expect(rows[0].seq % 2).toBe(0); // host uses even seq numbers
    expect(JSON.parse(rows[0].content).text).toBe('Admin commands are restricted.');
  });

  it('keeps host seq numbers even across multiple writes and ignores duplicate ids', async () => {
    await writeOutboundDirect(AG, SESS, {
      id: 'denial-1',
      kind: 'chat',
      platformId: null,
      channelType: null,
      threadId: null,
      content: '{"text":"first"}',
    });
    await writeOutboundDirect(AG, SESS, {
      id: 'denial-2',
      kind: 'chat',
      platformId: null,
      channelType: null,
      threadId: null,
      content: '{"text":"second"}',
    });
    // INSERT OR IGNORE — a delivery retry with the same id must not throw or duplicate.
    await writeOutboundDirect(AG, SESS, {
      id: 'denial-1',
      kind: 'chat',
      platformId: null,
      channelType: null,
      threadId: null,
      content: '{"text":"retry"}',
    });

    const rows = readMessagesOut();
    expect(rows.map((r) => r.id)).toEqual(['denial-1', 'denial-2']);
    expect(rows.map((r) => r.seq)).toEqual([2, 4]);
  });

  it('allocates even sequences per file — inbound writes never read outbound.db', async () => {
    // Sequences are per-file (matching v1): host inbound seqs scan only
    // messages_in, direct outbound seqs scan only messages_out. A shared
    // cross-file space would make every router insert read the
    // container-owned outbound.db across the mount — the lock coupling the
    // two-DB split exists to prevent. Parity (host even / runner odd) is the
    // only cross-file invariant.
    const insert = (id: string) =>
      withMailboxSession(AG, SESS, (mailbox) =>
        mailbox.insertMessage({
          id,
          kind: 'chat',
          timestamp: new Date().toISOString(),
          platformId: null,
          channelType: null,
          threadId: null,
          content: '{}',
          processAfter: null,
          recurrence: null,
        }),
      );
    await insert('in-1');
    await writeOutboundDirect(AG, SESS, {
      id: 'out-1',
      kind: 'chat',
      platformId: null,
      channelType: null,
      threadId: null,
      content: '{}',
    });
    await insert('in-2');

    const inbound = new Database(inboundDbPath(AG, SESS), { readonly: true });
    const inboundSeq = inbound.prepare('SELECT seq FROM messages_in ORDER BY seq').all() as Array<{ seq: number }>;
    inbound.close();
    expect(inboundSeq.map(({ seq }) => seq)).toEqual([2, 4]);
    expect(readMessagesOut().map(({ seq }) => seq)).toEqual([2]);
  });
});

/**
 * The `/debug` skill tells operators to `rm -rf` a session folder to reset a
 * stuck session. The sessions row survives, so the next message takes the
 * existing-session path and lands in `writeSessionMessage` with a missing
 * inbound.db. Without re-provisioning, better-sqlite3 throws on open and the
 * message is logged-and-dropped forever — the reset silently kills the chat.
 */
describe('writeSessionMessage re-provisions a deleted session folder', () => {
  beforeEach(async () => {
    const db = await initTestDb();
    await runMigrations(db);
    await createAgentGroup({
      id: AG,
      name: 'Reset',
      folder: 'reset',
      agent_provider: null,
      created_at: new Date().toISOString(),
    });
    const sess: Session = {
      id: SESS,
      agent_group_id: AG,
      messaging_group_id: null,
      session_mode: 'agent-shared',
      thread_id: null,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: new Date().toISOString(),
    };
    await createSession(sess);
  });

  afterEach(async () => {
    await closeDb();
  });

  const message = (id: string) => ({
    id,
    kind: 'system' as const,
    timestamp: new Date().toISOString(),
    content: JSON.stringify({ type: 'question_response', questionId: 'q-1' }),
  });

  // Fork: ids are idempotent, so a repeat is reported, not refused with a unique violation.
  it('does not write a second message with the same id', async () => {
    expect((await writeSessionMessageOnce(AG, SESS, message('qr-q-1'))).inserted).toBe(true);
    expect((await writeSessionMessageOnce(AG, SESS, message('qr-q-1'))).inserted).toBe(false);
  });

  it('re-creates the folder + inbound.db and does not throw when the row still exists', async () => {
    // Operator resets a stuck session by deleting its folder; the row survives.
    fs.rmSync(sessionDir(AG, SESS), { recursive: true, force: true });
    expect(fs.existsSync(inboundDbPath(AG, SESS))).toBe(false);

    await expect(
      writeSessionMessage(AG, SESS, {
        id: 'after-reset-1',
        kind: 'chat',
        timestamp: new Date().toISOString(),
        platformId: 'slack:C1',
        channelType: 'slack',
        threadId: null,
        content: JSON.stringify({ text: 'still here?' }),
      }),
    ).resolves.toBe(JSON.stringify({ text: 'still here?' }));

    // The folder + inbound.db are back and the message landed.
    expect(fs.existsSync(inboundDbPath(AG, SESS))).toBe(true);
    const db = new Database(inboundDbPath(AG, SESS), { readonly: true });
    try {
      const row = db.prepare('SELECT id, content FROM messages_in WHERE id = ?').get('after-reset-1') as
        { id: string; content: string } | undefined;
      expect(row?.id).toBe('after-reset-1');
      expect(JSON.parse(row!.content).text).toBe('still here?');
    } finally {
      db.close();
    }
  });

  it('onWritten runs once the row is durable, before the write yields to any host callback (S3)', async () => {
    // A runner's claim reaches the host only via a timer/I/O callback, so
    // onWritten must run inside the mailbox session, right after the insert,
    // and not after the write's later awaits (session bookkeeping).
    const seen: Array<{ inserted: boolean; rowPresent: boolean; settled: boolean }> = [];
    let settled = false;
    const id = 'chief-nudge:hook-1';
    const readRow = () => {
      const db = new Database(inboundDbPath(AG, SESS), { readonly: true });
      try {
        return !!db.prepare('SELECT 1 FROM messages_in WHERE id = ?').get(id);
      } finally {
        db.close();
      }
    };
    const write = (text: string) =>
      writeSessionMessageOnce(
        AG,
        SESS,
        { id, kind: 'chat', timestamp: new Date().toISOString(), content: JSON.stringify({ text }) },
        {
          onWritten: ({ inserted }) => {
            seen.push({ inserted, rowPresent: readRow(), settled });
          },
        },
      ).then((result) => {
        settled = true;
        return result;
      });
    const result = await write('first');
    expect(result.inserted).toBe(true);
    expect(seen).toEqual([{ inserted: true, rowPresent: true, settled: false }]);
    settled = false;
    await write('retry');
    expect(seen).toHaveLength(2);
    expect(seen[1]).toEqual({ inserted: false, rowPresent: true, settled: false });
  });

  it('a throwing onWritten does not undo the write and is rethrown after it', async () => {
    const id = 'chief-nudge:hook-2';
    await expect(
      writeSessionMessageOnce(
        AG,
        SESS,
        { id, kind: 'chat', timestamp: new Date().toISOString(), content: '{}' },
        {
          onWritten: () => {
            throw new Error('capture refused');
          },
        },
      ),
    ).rejects.toThrow('capture refused');
    const db = new Database(inboundDbPath(AG, SESS), { readonly: true });
    try {
      expect(db.prepare('SELECT id FROM messages_in WHERE id = ?').pluck().get(id)).toBe(id);
    } finally {
      db.close();
    }
  });

  it('writeSessionMessageOnce reports a retried id as not inserted and keeps the first row', async () => {
    const message = (text: string) => ({
      id: 'chief-nudge:retry-1',
      kind: 'chat' as const,
      timestamp: new Date().toISOString(),
      content: JSON.stringify({ text }),
    });
    await expect(writeSessionMessageOnce(AG, SESS, message('first'))).resolves.toEqual({
      content: JSON.stringify({ text: 'first' }),
      inserted: true,
    });
    await expect(writeSessionMessageOnce(AG, SESS, message('retry'))).resolves.toMatchObject({ inserted: false });
    const db = new Database(inboundDbPath(AG, SESS), { readonly: true });
    try {
      expect(db.prepare('SELECT content FROM messages_in WHERE id = ?').all('chief-nudge:retry-1')).toEqual([
        { content: JSON.stringify({ text: 'first' }) },
      ]);
    } finally {
      db.close();
    }
  });
});
