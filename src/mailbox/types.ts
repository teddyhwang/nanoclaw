import type {
  ContainerRecord,
  DestinationRecord,
  DirectOutboundWrite,
  InboundWrite,
  OutboundDelivery,
  ProcessingAckRecord,
  SessionRoutingRecord,
  TaskOccurrenceWrite,
  TaskRecord as CanonicalTaskRecord,
  TaskSeriesSnapshotRecord,
  TaskWrite,
} from './model.js';

export type {
  ContainerRecord,
  DeliveryRecord,
  DestinationRecord,
  DirectOutboundWrite,
  InboundRecord,
  InboundStatus,
  InboundWrite,
  IsoTimestamp,
  OutboundDelivery,
  OutboundRecord,
  OutboundWrite,
  ProcessingAckRecord,
  ProcessingStatus,
  SessionRoutingRecord,
  StateRecord,
  TaskOccurrenceWrite,
  TaskSeriesSnapshotRecord,
  TaskStatus,
  TaskWrite,
} from './model.js';

export interface MailboxSessionKey {
  agentGroupId: string;
  sessionId: string;
}

export type ProcessingAck = ProcessingAckRecord;
export type Destination = DestinationRecord;
export type SessionRouting = SessionRoutingRecord;
export type InboundMessage = InboundWrite;
export type DirectOutboundMessage = DirectOutboundWrite;

export interface MessageRetry {
  id: string;
  tries: number;
  processAfter: string | null;
}

export interface LatestTriggeringChatRouting {
  channelType: string;
  platformId: string;
}

export interface DueTask {
  id: string;
  seriesId: string | null;
  content: string;
}

export interface RecoverableMessage extends MessageRetry {
  status: 'pending' | 'processing';
}

export interface FailedMessageNotifyInfo {
  kind: string;
  trigger: boolean;
  channelType: string | null;
  platformId: string | null;
  threadId: string | null;
}

export interface ProcessingClaim {
  messageId: string;
  statusChanged: string;
}

export interface TriggeringInboundSummary {
  kind: string;
  content: string;
}

export type ContainerState = Omit<ContainerRecord, 'updatedAt'>;
export type OutboundMessage = OutboundDelivery;
export type Task = TaskWrite;

export interface TaskUpdate {
  prompt?: string;
  script?: string | null;
  recurrence?: string | null;
  processAfter?: string;
}

export type TaskRecord = CanonicalTaskRecord;

export interface TaskStats {
  runs: number;
  lastRun: string | null;
  failedRuns: number;
}

export interface RecurringMessage {
  id: string;
  content: string;
  recurrence: string;
  seriesId: string;
}

export interface MailboxHistoryMessage {
  timestamp: string;
  kind: string;
  content: string;
  /** Outbound only: the platform's id for the delivered message, when known. */
  platformMessageId?: string;
}

export interface MailboxTimelineMessage {
  timestamp: string;
  content: string;
  /** The platform's id for the message, when known. Lets a read of the platform's history skip it. */
  platformMessageId?: string;
}

/** Host-visible inbound mailbox behavior. Storage layout and lifecycle are implementation-private. */
export type WakeEvidence = 'woken' | 'chatter' | 'none';

/** Host-only emission identity, separate from the runner's message model. */
export interface PeerReceiptInput {
  key: string;
  digest: string;
}

export interface PeerReceipt {
  messageId: string;
  digest: string;
  sourceSessionId: string;
  sourceGroupId: string;
}

export interface InboundMailbox {
  setRouting(routing: SessionRouting): void;
  replaceDestinations(entries: Destination[]): void;
  /** False for duplicate ids, or with a receipt, only for a matching emission. Conflicts reject. */
  insertMessage(message: InboundMessage, receipt?: PeerReceiptInput): Promise<boolean>;
  getPeerReceipt(key: string): PeerReceipt | undefined;
  countDueMessages(): number;
  getDueTasks(): DueTask[];
  getRecentPendingTriggeringChats(since: string): InboundMessage[];
  markMessagesCompleted(messageIds: readonly string[]): void;
  getLatestTriggeringChatRouting(): LatestTriggeringChatRouting | undefined;
  getLatestTriggeringInbound(): TriggeringInboundSummary | undefined;
  hasUserConversationMessages(messageIds: readonly string[]): boolean;
  getLatestHumanInboundMs(): number;
  getRecoverableMessage(messageId: string): RecoverableMessage | undefined;
  /** Exact retained trigger, for host-bound identity validation. */
  getTriggerIdentitySource(messageId: string): TriggeringInboundSummary | undefined;
  getFailedMessageNotifyInfo(messageId: string): FailedMessageNotifyInfo | undefined;
  gcStaleSystemRows(now?: number): number;
  wasDeliveredByBot(platformMessageId: string): boolean;
  markMessageFailed(messageId: string): void;
  retryWithBackoff(messageId: string, backoffSec: number): void;
  /** @deprecated Use getRecoverableMessage for claim recovery. */
  getMessageForRetry(messageId: string, status: 'pending' | 'processing'): MessageRetry | undefined;
  applyProcessingAcks(acks: ProcessingAck[]): void;
  getDeliveredIds(): Set<string>;
  /** Outbound ids actually delivered (status 'delivered') at or after `since` (ISO). */
  getDeliveredSince(since: string): Array<{ messageOutId: string; deliveredAt: string }>;
  markDelivered(messageOutId: string, platformMessageId: string | null): void;
  markDeliveryFailed(messageOutId: string): void;
  getInboundSourceSessionId(messageId: string): string | null;
  /** The id names a host-synthesized/non-platform inbound row (never a native reply target). */
  isSyntheticInboundMessage(messageId: string): boolean;
  getMostRecentPeerSourceSessionId(peerAgentGroupId: string): string | null;
  /** True once another agent has messaged this session, answered or not. */
  hasMessagesFromOtherAgents(selfAgentGroupId: string): boolean;
  /** Whether anything woke this session, or it holds only silent chat (echoes ignored). */
  wakeEvidence(): WakeEvidence;
  insertTask(task: Task): Promise<void>;
  hasLiveTaskOccurrence(seriesId: string): boolean;
  materializeTaskOccurrence(occurrence: TaskOccurrenceWrite): Promise<void>;
  replaceTaskSeriesSnapshot(series: readonly TaskSeriesSnapshotRecord[]): void;
  // cancel/pause/resume/delete/updateTask and clearRecurrence: no host
  // caller writes a user's task change through these. Task mutations go to
  // the host-only schedule.db (modules/scheduling/schedule-store.ts), which
  // no container can lock; the session sees them via replaceTaskSeriesSnapshot.
  cancelTask(taskId?: string): number;
  pauseTask(taskId: string): number;
  resumeTask(taskId: string): number;
  deleteTask(taskId: string): number;
  updateTask(taskId: string, update: TaskUpdate): number;
  listLiveTasks(status?: 'pending' | 'paused'): TaskRecord[];
  getTask(taskId: string): TaskRecord | undefined;
  getTaskStats(seriesId: string): TaskStats;
  getCompletedRecurring(): RecurringMessage[];
  trailingFailedRuns(seriesId: string): number;
  clearRecurrence(messageId: string): void;
  /**
   * Atomically insert a series' next occurrence and clear the recurrence on
   * the completed original — one durable step. Split writes tear on a crash:
   * an inserted next occurrence with the original's recurrence intact
   * re-clones the series on the following tick (duplicate runs), while the
   * reverse order silently kills the series. The same step drops the content
   * of the series' older finished occurrences, so a series keeps one copy of
   * its payload instead of one per run. Durable when the promise resolves,
   * like insertTask.
   */
  armNextTask(originalId: string, task: Task): Promise<void>;
  countLiveTasks(): number;
  prunePendingMessages(channelType: string, before: string, keep: number): number;
  getInboundHistory(limit: number): MailboxHistoryMessage[];
  getConversationRoot(): MailboxTimelineMessage | undefined;
  findTaskBySeriesSlug(slug: string): TaskRecord | undefined;
}

/** Outcome telemetry without assistant text or raw provider diagnostics. */
export interface TaskFireOutcome {
  taskId: string;
  firedAt: string;
  status: string;
  hasOutput: boolean;
  /** Runner-recorded error text (bounded). Embedders must sanitize before display. */
  errorMessage?: string;
}

/** Host-visible outbound mailbox behavior. Storage layout and lifecycle are implementation-private. */
export interface OutboundMailbox {
  getLatestTaskFire(seriesId: string): TaskFireOutcome | undefined;
  getTerminalProcessingAcks(): ProcessingAck[];
  getProcessingClaims(): ProcessingClaim[];
  deleteOrphanProcessingClaims(): number;
  /** Delete only these ids' `processing` claims (the runtime that held them is gone). */
  deleteProcessingClaims(messageIds: readonly string[]): number;
  getContainerState(): ContainerState | null;
  /**
   * The oldest due rows not in `excludeIds`, at most `limit` (default: the
   * implementation's page size); `includeNotYetDue` also returns rows whose
   * deliver_after is in the future. Bounded because the runner writes this
   * queue: page with `after`, the id of the previous page's last row, in
   * queue order (see readUndelivered). `ids` returns only those rows (limit
   * defaults to their count); `destinationless` only rows with no
   * per-destination hold (system, task_log, or no channel/platform).
   */
  getDueMessages(
    excludeIds?: ReadonlySet<string>,
    options?: {
      includeNotYetDue?: boolean;
      limit?: number;
      ids?: ReadonlySet<string>;
      destinationless?: boolean;
      after?: string;
    },
  ): OutboundMessage[];
  hasOrdinaryRows?(): boolean;
  writeDirect(message: DirectOutboundMessage): Promise<void>;
  getOutboundHistory(limit: number): MailboxHistoryMessage[];
  getTopLevelOutbound(limit: number): MailboxTimelineMessage[];
  /** True once this session has messaged another agent, which routes its replies back here. */
  hasMessagesToOtherAgents(selfAgentGroupId: string): boolean;
}

export interface MailboxSession extends InboundMailbox, OutboundMailbox {}

export interface AgentMailbox {
  /** True only when this implementation already owns storage for the key. Must not provision it. */
  exists(key: MailboxSessionKey): Promise<boolean>;
  /** Authorize/provision this implementation's storage for a later session(). */
  prepare(key: MailboxSessionKey): void;
  destroy(key: MailboxSessionKey): Promise<void>;
  /**
   * Host directories the runner must see read-only (nested over its RW session
   * mount). The spawn path calls prepare() before mounting them.
   */
  readonlyMounts?(key: MailboxSessionKey): Array<{ hostPath: string; containerPath: string }>;
  /** True when a runner already running for the key uses an older storage layout and must not be adopted. */
  needsLayoutUpgrade?(key: MailboxSessionKey): boolean;
  /** Move every stored session to the current layout (boot, after adoption, before inbound routing). */
  upgradeStoredLayouts?(): void;
  runnerContext(key: MailboxSessionKey): Promise<unknown>;
  /** Non-secret runner configuration only; never credentials, authorization material, or identity. */
  runnerEnvironment(key: MailboxSessionKey): Promise<Record<string, string>>;
  /**
   * Run one logical operation against a session's mailbox.
   *
   * Contract, both directions:
   * - session() never provisions storage by itself. Callers that intend to
   *   create/write call prepare() first; read-only callers check exists().
   * - Implementations may serialize session() per key while loading and
   *   committing their session state. Callers must therefore NEVER open a
   *   nested session() for the same key from inside an action —
   *   withMailboxSession enforces this. Sessions for other keys, or
   *   sequential sessions, are fine.
   * - The sync MailboxSession methods operate on implementation-managed
   *   session state; their effects need only be durable once session()
   *   resolves. The async writes (insertMessage, insertTask, writeDirect)
   *   must be durable when their own promise resolves — callers wake
   *   containers on the strength of them.
   */
  session<T>(key: MailboxSessionKey, action: (mailbox: MailboxSession) => T | Promise<T>): Promise<T>;
}

export type AgentMailboxFactory = () => AgentMailbox;
