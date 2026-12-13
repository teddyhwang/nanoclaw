import type { ConfirmationGrant, PendingApproval, PendingQuestion, Session } from '../types.js';
import { getDb, hasTable } from './connection.js';

// ── Sessions ──

export const TASKS_SYSTEM_THREAD_ID = 'system:tasks';

export async function createSession(session: Session): Promise<void> {
  await getDb().run(
    `INSERT INTO sessions (id, agent_group_id, messaging_group_id, thread_id, session_mode, agent_provider, status, container_status, last_active, created_at)
       VALUES (@id, @agent_group_id, @messaging_group_id, @thread_id, @session_mode, @agent_provider, @status, @container_status, @last_active, @created_at)`,
    { ...session, session_mode: session.session_mode ?? null },
  );
}

export async function getSession(id: string): Promise<Session | undefined> {
  return getDb().get<Session>('SELECT * FROM sessions WHERE id = ?', id);
}

type SessionMode = NonNullable<Session['session_mode']>;

function findChatSession(
  agentGroupId: string | undefined,
  messagingGroupId: string,
  threadId: string | null,
  mode: SessionMode,
  status: 'active' | 'closed',
): Promise<Session | undefined> {
  return getDb().get<Session>(
    `SELECT * FROM sessions WHERE messaging_group_id = ? AND session_mode = ? AND status = ?
       ${agentGroupId === undefined ? '' : 'AND agent_group_id = ?'}
       AND thread_id ${threadId === null ? 'IS NULL' : '= ?'}
       ORDER BY created_at DESC LIMIT 1`,
    messagingGroupId,
    mode,
    status,
    ...(agentGroupId === undefined ? [] : [agentGroupId]),
    ...(threadId === null ? [] : [threadId]),
  );
}

export async function findSession(
  messagingGroupId: string,
  threadId: string | null,
  mode: SessionMode = threadId === null ? 'shared' : 'per-thread',
): Promise<Session | undefined> {
  return findChatSession(undefined, messagingGroupId, threadId, mode, 'active');
}

/**
 * Session lookup scoped to a specific agent group. Needed when multiple
 * agents are wired to the same messaging group + thread (fan-out) — the
 * plain `findSession` would return whichever agent's session happened to
 * be first and route to the wrong container.
 */
export async function findSessionForAgent(
  agentGroupId: string,
  messagingGroupId: string,
  threadId: string | null,
  mode: SessionMode = threadId === null ? 'shared' : 'per-thread',
): Promise<Session | undefined> {
  return findChatSession(agentGroupId, messagingGroupId, threadId, mode, 'active');
}

/**
 * Find the most recently closed session for an agent group + messaging group
 * + thread, ordered by `created_at DESC`. Used by `isReplyToOurBot` when no
 * active session exists — a user can quote-reply to a bot message from a
 * previously-closed session (after operator clear-session, or after an idle
 * teardown that closed the row), and the reply still counts as engagement
 * for `mention`/`mention-sticky` wirings. The closed session's `inbound.db`
 * stays on disk (audit-preserved, S330), so `wasDeliveredByBot` can still
 * answer the question.
 */
export async function findMostRecentClosedSessionForAgent(
  agentGroupId: string,
  messagingGroupId: string,
  threadId: string | null,
  mode: SessionMode = threadId === null ? 'shared' : 'per-thread',
): Promise<Session | undefined> {
  return findChatSession(agentGroupId, messagingGroupId, threadId, mode, 'closed');
}

/** Find an active session scoped to an agent group (ignoring messaging group). */
export async function findSessionByAgentGroup(agentGroupId: string): Promise<Session | undefined> {
  return getDb().get<Session>(
    `SELECT * FROM sessions
       WHERE agent_group_id = ?
         AND status = 'active'
         AND session_mode = 'agent-shared' AND thread_id IS NULL
       ORDER BY created_at DESC
       LIMIT 1`,
    agentGroupId,
  );
}

export async function getSessionsByAgentGroup(agentGroupId: string): Promise<Session[]> {
  return getDb().all<Session>('SELECT * FROM sessions WHERE agent_group_id = ?', agentGroupId);
}

/**
 * A conversation's most recently active per-thread sessions: active rows of one agent
 * group × messaging group whose `last_active` is at or after `activeSinceIso`
 * (ISO-8601 UTC), newest first, at most `limit`. Bounded on purpose: callers
 * on the message path must never need the whole session list of a busy
 * channel. Sessions that never received a message (`last_active` NULL) are
 * excluded.
 */
export async function getRecentConversationSessions(
  agentGroupId: string,
  messagingGroupId: string,
  activeSinceIso: string,
  limit: number,
): Promise<Session[]> {
  return getDb().all<Session>(
    `SELECT * FROM sessions
       WHERE agent_group_id = ? AND messaging_group_id = ? AND status = 'active'
         AND session_mode = 'per-thread'
         AND last_active IS NOT NULL AND last_active >= ?
       ORDER BY last_active DESC
       LIMIT ?`,
    agentGroupId,
    messagingGroupId,
    activeSinceIso,
    limit,
  );
}

export async function findSystemSession(agentGroupId: string, threadId: string): Promise<Session | undefined> {
  return getDb().get<Session>(
    `SELECT * FROM sessions
       WHERE agent_group_id = ?
         AND messaging_group_id IS NULL
         AND thread_id = ?
         AND status = 'active'
       ORDER BY created_at DESC
       LIMIT 1`,
    agentGroupId,
    threadId,
  );
}

/** Per-task session thread id for a scheduled task series. */
export function taskThreadId(seriesId: string): string {
  return `${TASKS_SYSTEM_THREAD_ID}:${seriesId}`;
}

/** True for any task session thread — a per-series one or the legacy shared one. */
export function isTaskThread(threadId: string | null): boolean {
  return threadId === TASKS_SYSTEM_THREAD_ID || (threadId?.startsWith(`${TASKS_SYSTEM_THREAD_ID}:`) ?? false);
}

/** Task sessions for a group — active by default, optionally including closed history. */
export async function findTaskSessions(agentGroupId: string, includeClosed = false): Promise<Session[]> {
  return getDb().all<Session>(
    `SELECT * FROM sessions
      WHERE agent_group_id = ?
        AND messaging_group_id IS NULL
        ${includeClosed ? '' : "AND status = 'active'"}
         AND (thread_id = ? OR thread_id LIKE ?)
       ORDER BY created_at DESC`,
    agentGroupId,
    TASKS_SYSTEM_THREAD_ID,
    `${TASKS_SYSTEM_THREAD_ID}:%`,
  );
}

export async function getActiveSessions(): Promise<Session[]> {
  return getDb().all<Session>("SELECT * FROM sessions WHERE status = 'active'");
}

export async function getRunningSessions(): Promise<Session[]> {
  return getDb().all<Session>("SELECT * FROM sessions WHERE container_status IN ('running', 'idle')");
}

export async function updateSession(
  id: string,
  updates: Partial<Pick<Session, 'status' | 'container_status' | 'last_active' | 'agent_provider'>>,
): Promise<void> {
  const fields: string[] = [];
  const values: Record<string, unknown> = { id };

  for (const [key, value] of Object.entries(updates)) {
    if (value !== undefined) {
      fields.push(`${key} = @${key}`);
      values[key] = value;
    }
  }
  if (fields.length === 0) return;

  await getDb().run(`UPDATE sessions SET ${fields.join(', ')} WHERE id = @id`, values);
}

/** Give a session with no chat a chat; false when it already has one. */
export async function bindUnboundSession(id: string, messagingGroupId: string): Promise<boolean> {
  const result = await getDb().run(
    `UPDATE sessions SET messaging_group_id = ? WHERE id = ? AND messaging_group_id IS NULL
       AND session_mode = 'agent-shared' AND status = 'active' AND thread_id IS NULL`,
    messagingGroupId,
    id,
  );
  return result.changes > 0;
}

/** Undo bindUnboundSession, only while the session still has that chat. */
export async function unbindSession(id: string, messagingGroupId: string): Promise<void> {
  await getDb().run(
    `UPDATE sessions SET messaging_group_id = NULL WHERE id = ? AND messaging_group_id = ? AND session_mode = 'agent-shared'`,
    id,
    messagingGroupId,
  );
}

export async function deleteSession(id: string): Promise<void> {
  // The grant FK has no ON DELETE CASCADE. Delete grants first so a session
  // id reused later cannot inherit another actor's sensitive-action grant.
  const db = getDb();
  const hasGrants = await hasTable(db, 'confirmation_grants');
  await db.transaction(async () => {
    if (hasGrants) await db.run('DELETE FROM confirmation_grants WHERE session_id = ?', id);
    await db.run('DELETE FROM sessions WHERE id = ?', id);
  });
}

// ── Pending Questions ──

/**
 * Insert a pending question row. Idempotent: when delivery fails and retries,
 * the second attempt calls this with the same question_id — without `OR
 * IGNORE` that would throw UNIQUE and prevent the retry from reaching the
 * actual send step. Returns true if a new row was inserted.
 */
export async function createPendingQuestion(pq: PendingQuestion): Promise<boolean> {
  const result = await getDb().run(
    `INSERT INTO pending_questions (question_id, session_id, message_out_id, platform_id, channel_type, thread_id, title, question, options_json, created_at)
       VALUES (@question_id, @session_id, @message_out_id, @platform_id, @channel_type, @thread_id, @title, @question, @options_json, @created_at)
       ON CONFLICT (question_id) DO NOTHING`,
    {
      question_id: pq.question_id,
      session_id: pq.session_id,
      message_out_id: pq.message_out_id,
      platform_id: pq.platform_id,
      channel_type: pq.channel_type,
      thread_id: pq.thread_id,
      title: pq.title,
      question: pq.question ?? '',
      options_json: JSON.stringify(pq.options),
      created_at: pq.created_at,
    },
  );
  return result.changes > 0;
}

export async function getPendingQuestion(questionId: string): Promise<PendingQuestion | undefined> {
  const row = await getDb().get<Omit<PendingQuestion, 'options'> & { options_json: string }>(
    'SELECT * FROM pending_questions WHERE question_id = ?',
    questionId,
  );
  if (!row) return undefined;
  const { options_json, ...rest } = row;
  return { ...rest, options: JSON.parse(options_json) };
}

export async function deletePendingQuestion(questionId: string): Promise<void> {
  await getDb().run('DELETE FROM pending_questions WHERE question_id = ?', questionId);
}

// ── Pending Approvals ──

/**
 * Insert a pending approval row. Idempotent for the same reason as
 * createPendingQuestion: delivery retries with the same approval_id must not
 * fail on UNIQUE before the send step gets a chance to succeed.
 */
export async function createPendingApproval(
  pa: Partial<PendingApproval> &
    Pick<
      PendingApproval,
      'approval_id' | 'request_id' | 'action' | 'payload' | 'created_at' | 'title' | 'options_json'
    >,
): Promise<boolean> {
  const result = await getDb().run(
    `INSERT INTO pending_approvals
         (approval_id, session_id, request_id, action, payload, created_at,
          agent_group_id, channel_type, platform_id, instance, platform_message_id, expires_at, status,
          title, question, options_json, approver_user_id)
       VALUES
         (@approval_id, @session_id, @request_id, @action, @payload, @created_at,
          @agent_group_id, @channel_type, @platform_id, @instance, @platform_message_id, @expires_at, @status,
          @title, @question, @options_json, @approver_user_id)
       ON CONFLICT (approval_id) DO NOTHING`,
    {
      session_id: null,
      agent_group_id: null,
      channel_type: null,
      platform_id: null,
      instance: null,
      platform_message_id: null,
      expires_at: null,
      status: 'pending',
      question: '',
      approver_user_id: null,
      ...pa,
    },
  );
  return result.changes > 0;
}

export async function getPendingApproval(approvalId: string): Promise<PendingApproval | undefined> {
  return getDb().get<PendingApproval>('SELECT * FROM pending_approvals WHERE approval_id = ?', approvalId);
}

/** Atomically claim one approval state transition. */
export async function transitionPendingApprovalStatus(
  approvalId: string,
  expected: PendingApproval['status'],
  status: PendingApproval['status'],
): Promise<boolean> {
  const result = await getDb().run(
    'UPDATE pending_approvals SET status = ? WHERE approval_id = ? AND status = ?',
    status,
    approvalId,
    expected,
  );
  return result.changes > 0;
}

/**
 * Park an approval in the "rejected, awaiting reason" hold: the admin clicked
 * "Reject with reason…" and we're waiting for their one-line reply. `expiresAt`
 * is the deadline after which the host sweep finalizes a plain reject (so a
 * ghosted hold never strands the requesting agent). Reuses the otherwise-unused
 * `expires_at` column on module-initiated rows.
 */
export async function markApprovalAwaitingReason(approvalId: string, expiresAt: string): Promise<boolean> {
  const result = await getDb().run(
    "UPDATE pending_approvals SET status = 'awaiting_reason', expires_at = ? WHERE approval_id = ? AND status = 'pending'",
    expiresAt,
    approvalId,
  );
  return result.changes > 0;
}

/** Awaiting-reason approvals whose reply window has elapsed — the sweep's ghost set. */
export async function getExpiredAwaitingReasonApprovals(nowIso: string): Promise<PendingApproval[]> {
  return getDb().all<PendingApproval>(
    "SELECT * FROM pending_approvals WHERE status = 'awaiting_reason' AND expires_at IS NOT NULL AND expires_at <= ?",
    nowIso,
  );
}

export async function deletePendingApproval(approvalId: string): Promise<void> {
  await getDb().run('DELETE FROM pending_approvals WHERE approval_id = ?', approvalId);
}

export async function getPendingApprovalsByAction(action: string): Promise<PendingApproval[]> {
  return getDb().all<PendingApproval>('SELECT * FROM pending_approvals WHERE action = ?', action);
}

// ── Confirmation grants (sensitive-action gate, Phase 1) ──
//
// Keyed (session_id, actor_id). See the `confirmation-grants` migration
// for the rationale (not session alone — cross-user leak in shared
// sessions). All four accessors no-op safely when the table is absent
// (the approvals module migration may not have run in a minimal install),
// guarded by hasTable so a host without the gate doesn't crash.

/** Create or fully refresh a grant (called on a successful Confirm click). */
export async function upsertConfirmationGrant(sessionId: string, actorId: string, now: string): Promise<void> {
  const db = getDb();
  if (!(await hasTable(db, 'confirmation_grants'))) return;
  await db.run(
    `INSERT INTO confirmation_grants (session_id, actor_id, granted_at, last_used_at)
     VALUES (@session_id, @actor_id, @now, @now)
     ON CONFLICT(session_id, actor_id)
     DO UPDATE SET granted_at = @now, last_used_at = @now`,
    { session_id: sessionId, actor_id: actorId, now },
  );
}

/** Fetch a grant, or undefined if none / table absent. */
export async function getConfirmationGrant(sessionId: string, actorId: string): Promise<ConfirmationGrant | undefined> {
  const db = getDb();
  if (!(await hasTable(db, 'confirmation_grants'))) return undefined;
  return db.get<ConfirmationGrant>(
    'SELECT * FROM confirmation_grants WHERE session_id = ? AND actor_id = ?',
    sessionId,
    actorId,
  );
}

/** Bump last_used_at on a silent live-grant allow (does NOT extend the hard cap). */
export async function touchConfirmationGrant(sessionId: string, actorId: string, now: string): Promise<void> {
  const db = getDb();
  if (!(await hasTable(db, 'confirmation_grants'))) return;
  await db.run(
    'UPDATE confirmation_grants SET last_used_at = ? WHERE session_id = ? AND actor_id = ?',
    now,
    sessionId,
    actorId,
  );
}

/** Drop all grants for a session — engine-authoritative cascade on session clear/reset. */
export async function deleteConfirmationGrantsForSession(sessionId: string): Promise<void> {
  const db = getDb();
  if (!(await hasTable(db, 'confirmation_grants'))) return;
  await db.run('DELETE FROM confirmation_grants WHERE session_id = ?', sessionId);
}

/**
 * Resolve ask_question render metadata for any card. Every row type includes
 * the original question body (empty on rows older than its migration) so the
 * bridge can retain it when the card resolves.
 */
export async function getAskQuestionRender(id: string): Promise<
  | {
      title: string;
      question?: string;
      fromAgent?: boolean;
      options: import('../channels/ask-question.js').NormalizedOption[];
      deferResolution?: boolean;
      platformId?: string;
    }
  | undefined
> {
  const q = await getPendingQuestion(id);
  // Only agent-asked questions land in pending_questions (delivery.ts).
  if (q)
    return { title: q.title, ...(q.question ? { question: q.question, fromAgent: true } : {}), options: q.options };
  const a = await getDb().get<{
    title: string;
    question: string;
    options_json: string;
    action: string;
    platform_id: string | null;
  }>('SELECT title, question, options_json, action, platform_id FROM pending_approvals WHERE approval_id = ?', id);
  if (a?.title)
    return {
      title: a.title,
      question: a.question,
      options: JSON.parse(a.options_json),
      ...(a.action === 'gateway_request' ? { deferResolution: true } : {}),
      ...(a.platform_id ? { platformId: a.platform_id } : {}),
    };

  // Channel-registration + unknown-sender approvals persist the same render
  // metadata as pending_approvals — just SELECT and return.
  if (await hasTable(getDb(), 'pending_channel_approvals')) {
    const c = await getDb().get<{ title: string; question: string; options_json: string }>(
      'SELECT title, question, options_json FROM pending_channel_approvals WHERE messaging_group_id = ?',
      id,
    );
    if (c?.title) return { title: c.title, question: c.question, options: JSON.parse(c.options_json) };
  }

  if (await hasTable(getDb(), 'pending_sender_approvals')) {
    const s = await getDb().get<{ title: string; question: string; options_json: string }>(
      'SELECT title, question, options_json FROM pending_sender_approvals WHERE id = ?',
      id,
    );
    if (s?.title) return { title: s.title, question: s.question, options: JSON.parse(s.options_json) };
  }

  return undefined;
}

/** Bind the delivered platform card after its approval row is durable. */
export async function bindPendingApprovalMessage(approvalId: string, messageId: string): Promise<void> {
  await getDb().run(
    'UPDATE pending_approvals SET platform_message_id = ? WHERE approval_id = ?',
    messageId,
    approvalId,
  );
}
