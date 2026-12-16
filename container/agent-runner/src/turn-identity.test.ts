import { afterEach, beforeEach, expect, it } from 'bun:test';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import {
  beforeProvider,
  bindIdentityTurn,
  extendIdentityTurn,
  followupStillBound,
  hasCommandReceipt,
  protectedContinuation,
} from './turn-identity.js';
import { runPollLoop, requestInterruptShutdown, _resetShutdownStateForTests } from './poll-loop.js';
import { initTestSessionDb, closeSessionDb, getInboundDb, getOutboundDb } from './mailbox/sqlite/connection.js';
import { getUndeliveredMessages } from './db/messages-out.js';
import type { AgentProvider } from './providers/types.js';

it('waits through a missing file but never retries or crosses a replaced dispatch', async () => {
  for (const mode of ['rename', 'lost', 'released', 'changed', 'other']) {
    let turnId: string | null = null;
    let request = '',
      sends = 0,
      waits = 0;
    const release = await bindIdentityTurn(['fixture'], {
      file: 'fixture',
      read: () => {
        if (!turnId || !request) return { turnId, protectDispatch: true, admissionId: 'initial' };
        if (mode === 'lost' || waits < 2) return null;
        return {
          turnId: mode === 'released' ? null : mode === 'other' ? 'other' : turnId,
          admissionId: mode === 'changed' ? 'replacement' : 'initial',
          dispatched: request,
          protectDispatch: true,
        };
      },
      send: async (action, id, _ids, ref) => {
        if (action === 'identity_turn_begin') turnId = id;
        if (action === 'identity_provider_start') {
          request = ref!;
          sends++;
        }
        if (action === 'identity_turn_end') turnId = null;
      },
      wait: async () => {
        waits++;
      },
    });
    const results = await Promise.allSettled([beforeProvider(), beforeProvider()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(mode === 'rename' ? 1 : 0);
    expect(sends).toBe(1);
    expect(waits).toBe(mode === 'lost' ? 600 : 2);
    await release();
  }
});
it('requires current dispatch correlation and reports disposition separately', async () => {
  let turnId: string | null = null,
    dispatched = 'stale',
    pending = '',
    outcome = '';
  const release = await bindIdentityTurn(['fixture'], {
    file: 'fixture',
    read: () => ({ turnId, protectDispatch: true, dispatched }),
    send: async (action, id, _ids, request, disposition) => {
      if (action === 'identity_turn_begin') turnId = id;
      if (action === 'identity_provider_start') pending = request!;
      if (action === 'identity_turn_end') {
        outcome = disposition!;
        turnId = null;
      }
    },
    wait: async () => {
      dispatched = pending;
    },
  });
  await beforeProvider();
  expect(dispatched).not.toBe('stale');
  expect(dispatched).toBeTruthy();
  await release('provider-error');
  expect(outcome).toBe('provider-error');
});
let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-turn-'));
  initTestSessionDb();
});
afterEach(() => {
  delete process.env.OPTIMUS_TURN_IDENTITY_FILE;
  closeSessionDb();
  fs.rmSync(root, { recursive: true, force: true });
});
it('requires a receipt for the exact current human row, actor, group and route', async () => {
  const row = {
    id: 'm1',
    trigger: 1,
    kind: 'chat' as const,
    content: 'synthetic',
    source_session_id: null,
    channel_type: 'test',
    platform_id: 'chat',
    thread_id: null,
  };
  const proof = {
    agentGroupId: 'group',
    messageId: 'm1',
    userId: 'test:owner',
    channelType: 'test',
    platformId: 'chat',
    threadId: null,
    contentHash: createHash('sha256').update(row.content).digest('hex'),
  };
  let turnId: string | null = null;
  let commandReceipts = [proof];
  process.env.OPTIMUS_TURN_IDENTITY_FILE = 'fixture';
  const run = () => hasCommandReceipt(row, 'test:owner', () => 'group');
  expect(run()).toBe(false);
  const end = await bindIdentityTurn(['m1'], {
    file: 'fixture',
    read: () => ({ turnId, admissionId: 'receipt', commandReceipts, continuationVersion: 2 }),
    send: async (action, id) => {
      turnId = action === 'identity_turn_begin' ? id : null;
    },
    wait: async () => {},
  });
  try {
    expect(run()).toBe(true);
    for (const delta of [
      { id: 'other' },
      { content: 'different' },
      { trigger: 0 },
      { platform_id: 'other' },
      { source_session_id: 'peer' },
      { thread_id: 'other' },
    ])
      expect(hasCommandReceipt({ ...row, ...delta }, 'test:owner', () => 'group')).toBe(false);
    expect(hasCommandReceipt(row, 'test:other', () => 'group')).toBe(false);
    expect(hasCommandReceipt(row, 'test:owner', () => 'other')).toBe(false);
    commandReceipts = [proof, proof];
    expect(run()).toBe(false);
    commandReceipts = [];
    expect(run()).toBe(false);
    commandReceipts = [proof];
    turnId = 'different';
    expect(run()).toBe(false);
  } finally {
    await end();
  }
  expect(run()).toBe(false);
});

it('does not start a turn without a host acknowledgement', async () => {
  let sent = false;
  await expect(
    bindIdentityTurn(['trigger'], {
      file: '/not-a-real-file',
      read: () => null,
      send: async () => {
        sent = true;
      },
      wait: async () => {},
    }),
  ).rejects.toThrow('refusing to start provider query');
  expect(sent).toBe(true);
});
it('waits for its own generation rather than accepting the previous turn', async () => {
  let binding: { turnId: string | null } = { turnId: 'old-turn' };
  let requested = '';
  let waits = 0;
  const release = await bindIdentityTurn(['trigger'], {
    file: 'fixture',
    read: () => binding,
    send: async (action, turnId) => {
      if (action === 'identity_turn_begin') requested = turnId;
      else binding = { turnId: null };
    },
    wait: async () => {
      waits++;
      binding = { turnId: requested };
    },
  });
  expect(waits).toBe(1);
  expect(requested).not.toBe('old-turn');
  await release();
});
it('exposes protected recovery context only inside the matching binding', async () => {
  let ack: { turnId: string | null; protectedContinuations: boolean; continuation: string } = {
    turnId: null,
    protectedContinuations: true,
    continuation: 'fixture',
  };
  const release = await bindIdentityTurn(['row'], {
    file: 'synthetic',
    read: () => ack,
    send: async (action, turnId) => {
      ack.turnId = action === 'identity_turn_begin' ? turnId : null;
    },
    wait: async () => {},
  });
  expect(protectedContinuation()).toBe('fixture');
  ack = { ...ack, turnId: 'other' };
  expect(protectedContinuation()).toBeUndefined();
  await release();
  expect(protectedContinuation()).toBeUndefined();
});
it('refuses incompatible host acknowledgement before query', async () => {
  process.env.OPTIMUS_TURN_IDENTITY_FILE = 'synthetic';
  let turnId = '';
  try {
    await expect(
      bindIdentityTurn(['retry'], {
        file: 'synthetic',
        read: () => ({ turnId }),
        send: async (_, id) => {
          turnId = id;
        },
        wait: async () => {},
      }),
    ).rejects.toThrow('Incompatible host');
  } finally {
    delete process.env.OPTIMUS_TURN_IDENTITY_FILE;
  }
});
for (const confirmed of [true, false])
  it('isolated retry requires an original-bound terminal answer: ' + confirmed, async () => {
    const file = path.join(root, 'retry.json');
    process.env.OPTIMUS_TURN_IDENTITY_FILE = file;
    const inbox = getInboundDb();
    for (const id of ['other', 'retry'])
      inbox
        .prepare("INSERT INTO messages_in(id,kind,timestamp,status,trigger,content) VALUES(?,'chat',?,'pending',1,?)")
        .run(id, new Date().toISOString(), JSON.stringify({ senderId: 'actor', text: id }));
    const controller = new AbortController();
    let queries = 0;
    const seen = new Set<string>();
    const host = setInterval(() => {
      for (const message of getUndeliveredMessages()) {
        if (message.kind !== 'system' || seen.has(message.id)) continue;
        seen.add(message.id);
        const r = JSON.parse(message.content);
        if (r.action === 'identity_turn_begin') {
          expect(r.triggerIds).toEqual(['retry']);
          expect(r.continuationVersion).toBe(2);
          fs.writeFileSync(
            file,
            JSON.stringify({
              turnId: r.turnId,
              continuationVersion: 2,
              protectedContinuations: true,
              protectedResult: confirmed,
              continuation: confirmed ? 'answer' : undefined,
            }),
          );
        }
        if (r.action === 'identity_turn_end') {
          controller.abort();
          fs.writeFileSync(file, JSON.stringify({ turnId: null }));
        }
      }
    }, 5);
    const provider: AgentProvider = {
      registerMemorySessionHook() {},
      isSessionInvalid: () => false,
      query: () => {
        queries++;
        controller.abort();
        throw Error('unexpected query');
      },
    };
    try {
      await runPollLoop({ provider, providerName: 'mock', cwd: root, signal: controller.signal });
      expect(queries).toBe(0);
      const row = getUndeliveredMessages().find((m) => m.id.startsWith('continuation-'));
      expect(getOutboundDb().prepare("SELECT status FROM processing_ack WHERE message_id='retry'").get()).toEqual({
        status: confirmed ? 'completed' : 'failed',
      });
      if (!confirmed) {
        expect(row).toBeUndefined();
        return;
      }
      expect(row?.in_reply_to).toBe('retry');
      expect(JSON.parse(row!.content).text).toBe('answer');
    } finally {
      clearInterval(host);
    }
  });
for (const mode of ['rename', 'cancel', 'uncertain', 'before-dispatch'])
  it('real cold poll loop: ' + mode, async () => {
    const file = path.join(root, 'sender-identity.json');
    fs.writeFileSync(file, JSON.stringify({ turnId: null }));
    process.env.OPTIMUS_TURN_IDENTITY_FILE = file;
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, trigger, content)
    VALUES ('trigger-one', 'chat', ?, 'pending', 1, ?)`,
      )
      .run(new Date().toISOString(), JSON.stringify({ senderId: 'alice', text: 'hello' }));
    const controller = new AbortController();
    let queries = 0;
    let began = false;
    let ended = false;
    const seen = new Set<string>();
    const host = setInterval(() => {
      for (const message of getUndeliveredMessages()) {
        if (message.kind !== 'system' || seen.has(message.id)) continue;
        seen.add(message.id);
        const request = JSON.parse(message.content);
        if (request.action === 'identity_turn_begin') {
          expect(queries).toBe(0);
          expect(request.triggerIds).toEqual(['trigger-one']);
          began = true;
          fs.writeFileSync(
            file,
            JSON.stringify({
              turnId: request.turnId,
              continuationVersion: 2,
              protectDispatch: true,
              admissionId: 'principal',
              interrupted:
                mode === 'before-dispatch' || mode === 'uncertain' ? [{ id: 'trigger-one', phase: mode }] : undefined,
            }),
          );
        }
        if (request.action === 'identity_provider_start') {
          expect(['rename', 'cancel']).toContain(mode);
          fs.unlinkSync(file);
          if (mode === 'cancel') controller.abort();
          setTimeout(
            () =>
              fs.writeFileSync(
                file,
                JSON.stringify({
                  turnId: request.turnId,
                  protectDispatch: true,
                  admissionId: 'principal',
                  dispatched: request.requestId,
                }),
              ),
            100,
          );
        }
        if (request.action === 'identity_turn_end') {
          ended = true;
          controller.abort();
          fs.writeFileSync(file, JSON.stringify({ turnId: null }));
        }
      }
    }, 5);
    const provider: AgentProvider = {
      registerMemorySessionHook() {},
      isSessionInvalid: () => false,
      query: () => {
        expect(began).toBe(true);
        expect(JSON.parse(fs.readFileSync(file, 'utf8')).turnId).toMatch(/^turn-/);
        queries++;
        controller.abort();
        return { events: (async function* () {})(), push() {}, end() {}, abort() {} };
      },
    };
    try {
      await runPollLoop({ provider, providerName: 'mock', cwd: root, signal: controller.signal });
      expect(queries).toBe(mode === 'rename' ? 1 : 0);
      if (mode === 'uncertain' || mode === 'before-dispatch')
        expect(
          getOutboundDb().prepare("SELECT status FROM processing_ack WHERE message_id='trigger-one'").get(),
        ).toEqual({ status: 'failed' });
      expect(ended).toBe(true);
      expect(JSON.parse(fs.readFileSync(file, 'utf8')).turnId).toBeNull();
    } finally {
      clearInterval(host);
    }
  });

for (const mode of ['accepted', 'refused', 'stop', 'cancel'])
  it('real warm poll loop ' + mode, async () => {
    const permit = mode !== 'refused';
    const inbox = getInboundDb();
    inbox.exec(
      "INSERT INTO destinations(name,display_name,type,channel_type,platform_id,agent_group_id) VALUES('channel','Fixture','channel','discord','channel',NULL)",
    );
    const framesSeen = new Set<string>();
    const now = new Date(Date.now() - 1000).toISOString();
    const initial = JSON.stringify({ text: 'hello', author: { userId: 'alice' } });
    inbox
      .prepare(
        "INSERT INTO messages_in(id,kind,content,channel_type,platform_id,timestamp,process_after) VALUES('warm-first','chat-sdk',?,'discord','channel',?,?)",
      )
      .run(initial, now, now);
    const file = path.join(root, 'warm-identity.json');
    process.env.OPTIMUS_TURN_IDENTITY_FILE = file;
    const controller = new AbortController();
    let accepted = false;
    let seen = false;
    let pushes = 0;
    let finish = () => {};
    const host = setInterval(() => {
      const row = getUndeliveredMessages().find((m) => m.kind === 'system' && !framesSeen.has(m.id));
      if (!row) return;
      framesSeen.add(row.id);
      const req = JSON.parse(row.content);
      if (req.action === 'identity_turn_begin')
        fs.writeFileSync(file, JSON.stringify({ turnId: req.turnId, continuationVersion: 2 }));
      if (req.action === 'identity_turn_followup' && !seen) {
        seen = true;
        expect(req.triggerIds).toEqual(['warm-second']);
        expect(pushes).toBe(0);
        setTimeout(() => {
          accepted = permit;
          if (mode === 'stop') requestInterruptShutdown();
          if (mode === 'cancel') controller.abort();
          fs.writeFileSync(
            file,
            JSON.stringify({ turnId: req.turnId, followupRequestId: req.requestId, followupAccepted: permit }),
          );
          if (!permit) setTimeout(() => finish(), 100);
        }, 30);
      }
      if (req.action === 'identity_turn_end') fs.writeFileSync(file, JSON.stringify({ turnId: null }));
    }, 5);
    const provider: AgentProvider = {
      registerMemorySessionHook() {},
      isSessionInvalid: () => false,
      query: () => ({
        events: (async function* () {
          yield { type: 'init' as const, continuation: 'warm' };
          const pending = new Promise<void>((resolve) => {
            finish = resolve;
          });
          inbox
            .prepare(
              "INSERT INTO messages_in(id,kind,content,channel_type,platform_id,timestamp,process_after) VALUES('warm-second','chat-sdk',?,'discord','channel',?,?)",
            )
            .run(JSON.stringify({ text: 'followup', author: { userId: 'alice' } }), now, now);
          await pending;
          yield { type: 'result' as const, text: '<message to="channel">done</message>' };
          controller.abort();
        })(),
        push() {
          expect(accepted).toBe(true);
          pushes++;
          finish();
        },
        end() {
          finish();
        },
        abort() {
          finish();
        },
      }),
    };
    try {
      await runPollLoop({ provider, providerName: 'mock', cwd: root, signal: controller.signal });
      expect(seen).toBe(true);
      expect(pushes).toBe(mode === 'accepted' ? 1 : 0);
    } finally {
      _resetShutdownStateForTests();
      controller.abort();
      clearInterval(host);
    }
  });

it('warm inputs wait for their own host ACK and cannot use a previous opaque reference', async () => {
  let snapshot: { turnId: string | null; followupRequestId?: string; followupAccepted?: boolean } = { turnId: null };
  let pending: { turnId: string; requestId: string } | null = null;
  let waits = 0;
  const release = await bindIdentityTurn(['first'], {
    file: 'fixture',
    read: () => snapshot,
    send: async (action, turnId, _ids, requestId) => {
      if (action === 'identity_turn_begin') snapshot = { turnId };
      else if (action === 'identity_turn_followup') {
        pending = { turnId, requestId: requestId! };
        snapshot = { turnId, followupRequestId: 'wrong-reference', followupAccepted: true };
      } else snapshot = { turnId: null };
    },
    wait: async () => {
      waits++;
      if (pending) snapshot = { turnId: pending.turnId, followupRequestId: pending.requestId, followupAccepted: true };
    },
  });
  expect(await extendIdentityTurn(['followup'])).toBe(true);
  expect(followupStillBound()).toBe(true);
  snapshot = { turnId: null };
  expect(followupStillBound()).toBe(false);
  expect(waits).toBe(1);
  await release();
});
it('a denied followup cannot run under an unchanged previous host principal', async () => {
  let snapshot: { turnId: string | null; followupRequestId?: string; followupAccepted?: boolean } = { turnId: null };
  const release = await bindIdentityTurn(['first'], {
    file: 'fixture',
    read: () => snapshot,
    send: async (action, turnId, _ids, requestId) => {
      snapshot =
        action === 'identity_turn_end'
          ? { turnId: null }
          : {
              turnId,
              ...(action === 'identity_turn_followup' ? { followupRequestId: requestId, followupAccepted: false } : {}),
            };
    },
    wait: async () => {},
  });
  expect(await extendIdentityTurn(['other-user'])).toBe(false);
  await release();
});
