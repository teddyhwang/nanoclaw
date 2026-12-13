/**
 * `create_agent` delivery-action bodies.
 *
 * SECURITY: `create_agent` writes to the CENTRAL DB (agent_groups,
 * container_configs, agent_destinations) and scaffolds host filesystem state —
 * a privileged operation a confined container is otherwise architecturally
 * barred from. The container's MCP tool gate is inside the (untrusted)
 * container and is trivially bypassed by writing the outbound system row
 * directly, so authorization MUST be enforced host-side: the delivery
 * registry wraps this action with the guard, whose `agents.create` decision
 * (./guard.ts) is the old cli_scope branch verbatim — trusted global-scope
 * groups allow, everything else (including unknown config, fail-closed)
 * holds for admin approval. On approve the continuation re-enters the
 * wrapped action with the approval row as its grant and `createAgent` runs.
 * `performCreateAgent` is the module-private body for a plain create; a
 * request with a `template` ref is stamped from that template instead, under
 * the same authorization (the grant is bound to the ref, ./guard.ts).
 */
import { quoteForCard } from '../../card-text.js';
import { cardQuestionTooLong } from '../../channels/ask-question.js';
import { getDb } from '../../db/connection.js';
import { createAgentGroup, getAgentGroup } from '../../db/agent-groups.js';
import { getContainerConfig } from '../../db/container-configs.js';
import { getSession } from '../../db/sessions.js';
import { requestWake } from '../../request-wake.js';
import { assertValidGroupFolder, newGroupFolder } from '../../group-folder.js';
import { initGroupFilesystem } from '../../group-init.js';
import { log } from '../../log.js';
import { writeSessionMessage } from '../../session-manager.js';
import { createAgentFromTemplate, templateFolder } from '../../templates/create-agent.js';
import { isValidTemplateRef } from '../../templates/local-dir.js';
import { ensureTemplateLocal, hasLocalTemplate } from '../../templates/library.js';
import type { AgentGroup, Session } from '../../types.js';
import { requestApproval } from '../approvals/index.js';
import { createDestination, getDestinationByName, normalizeName } from './db/agent-destinations.js';
import { writeDestinations } from './write-destinations.js';

async function notifyAgent(session: Session, text: string): Promise<void> {
  await writeSessionMessage(session.agent_group_id, session.id, {
    id: `sys-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    kind: 'chat',
    timestamp: new Date().toISOString(),
    platformId: session.agent_group_id,
    channelType: 'agent',
    threadId: null,
    content: JSON.stringify({ text, sender: 'system', senderId: 'system' }),
  });
  const fresh = await getSession(session.id);
  if (fresh) await requestWake(fresh, 'agent-created');
}

function templateRef(content: Record<string, unknown>): string | undefined {
  return typeof content.template === 'string' && content.template ? content.template : undefined;
}

const MAX_NAME_BYTES = 128;
const MAX_INSTRUCTIONS_BYTES = 1024;
const MAX_REQUEST_BYTES = 4096;

// Count the entire delivery object, including unknown fields and JSON escaping,
// before projecting it onto the smaller approval payload.
function fitsRequest(content: Record<string, unknown>): boolean {
  try {
    return Buffer.byteLength(JSON.stringify(content)) <= MAX_REQUEST_BYTES;
  } catch (err) {
    if (err instanceof RangeError || err instanceof TypeError) return false;
    throw err;
  }
}

/** Guard precheck: malformed requests are answered without ever creating a hold. */
export async function validateCreateAgent(content: Record<string, unknown>, session: Session): Promise<boolean> {
  const name = typeof content.name === 'string' ? content.name : '';
  if (
    Buffer.byteLength(name) > MAX_NAME_BYTES ||
    (typeof content.instructions === 'string' && Buffer.byteLength(content.instructions) > MAX_INSTRUCTIONS_BYTES) ||
    !fitsRequest(content)
  ) {
    await notifyAgent(
      session,
      `create_agent failed: byte limits are ${MAX_NAME_BYTES} for name, ${MAX_INSTRUCTIONS_BYTES} for instructions and ${MAX_REQUEST_BYTES} for the request.`,
    );
    return false;
  }
  if (content.instructions != null && typeof content.instructions !== 'string') {
    await notifyAgent(session, 'create_agent failed: instructions must be text.');
    return false;
  }
  if (!name) {
    await notifyAgent(session, 'create_agent failed: name is required.');
    return false;
  }
  if (
    content.template !== undefined &&
    !(typeof content.template === 'string' && isValidTemplateRef(content.template))
  ) {
    await notifyAgent(
      session,
      `create_agent failed: "${String(content.template)}" is not a template ref. Refs look like "sales/sdr"; list them with \`ncl templates list\`.`,
    );
    return false;
  }
  if (!(await getAgentGroup(session.agent_group_id))) {
    await notifyAgent(session, 'create_agent failed: source agent group not found.');
    log.warn('create_agent failed: missing source group', { sessionAgentGroup: session.agent_group_id, name });
    return false;
  }
  const base = normalizeName(name);
  // A name the requester already has makes no folder: createAgent answers it as a collision, or a
  // wrapper resumes that agent (slack-agent-flow's parked app), so only a new name's folder is checked.
  if (await getDestinationByName(session.agent_group_id, base)) return true;
  // Only what the name alone decides, so no admin is carded for it. Whether another group holds the
  // folder is not a confined agent's to learn before approval; the create refuses a taken one.
  const notify = (text: string): Promise<void> => notifyAgent(session, text);
  return (
    (await folderFor(name, notify, () => {
      assertValidGroupFolder(base);
      return base;
    })) !== null
  );
}

/** The folder `pick` returns, or null once the requester is told why `name` can't have one. */
async function folderFor(
  name: string,
  notify: (text: string) => Promise<void>,
  pick: () => string | Promise<string>,
): Promise<string | null> {
  try {
    return await pick();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await notify(`Cannot create agent "${name}": ${msg}. Nothing was created.`);
    log.warn('create_agent refused: invalid folder', { name, err: msg });
    return null;
  }
}

/**
 * The payload every create_agent hold stores. The approved replay runs with it
 * as its content, so it must carry the template; a templated hold stores no
 * instructions because the template replaces them. Wrappers (slack-agent-flow)
 * add their own fields on top.
 */
export function createAgentHoldPayload(content: Record<string, unknown>) {
  const name = typeof content.name === 'string' ? content.name : '';
  const template = templateRef(content);
  if (template) return { name, instructions: null, template };
  // The persona reader trims both ends and treats blank text as absent.
  return { name, instructions: typeof content.instructions === 'string' ? content.instructions.trim() || null : null };
}

/** The approval card's template sentence: which template, and whether approving downloads it. */
export function templateApprovalNote(content: Record<string, unknown>): string {
  const template = templateRef(content);
  if (!template) return '';
  const source = hasLocalTemplate(template) ? 'already on this machine' : 'downloaded from the public template library';
  return ` It will be built from the template "${template}" (${source}).`;
}

const MAX_GROUP_HOLDS = 4;
const MAX_SESSION_HOLDS = 2;
// Match the create guard's live-grant window. Module holds identify the source
// via session_id, not pending_approvals.agent_group_id.
const HOLD_WINDOW_MS = 15 * 60_000;

// Reserve before reading pending rows. On the single host this closes the gap
// between checking pending rows and requestApproval persisting its row.
const sending = new Map<string, Map<string, string>>();

/** Guard hold: card the requesting group's admin chain. */
export async function requestCreateAgentHold(content: Record<string, unknown>, session: Session): Promise<void> {
  const sourceGroup = await getAgentGroup(session.agent_group_id);
  if (!sourceGroup) return;
  const payload = createAgentHoldPayload(content);
  const name = quoteForCard(payload.name);
  const detail =
    templateApprovalNote(payload) ||
    ` Instructions: ${payload.instructions ? quoteForCard(payload.instructions) : '(none)'}.`;
  const title = `Create agent: ${name}`;
  const question = `Agent ${quoteForCard(sourceGroup.name)} wants to create a new sub-agent ${name} (a new agent group with its own workspace and container).${detail} Approve?`;
  const tooLong = cardQuestionTooLong(title, question);
  if (tooLong) return notifyAgent(session, `create_agent failed: ${tooLong}.`);

  const key = JSON.stringify(payload);
  const active = sending.get(sourceGroup.id) ?? new Map<string, string>();
  const groupCount = active.size;
  const sessionCount = [...active.values()].filter((id) => id === session.id).length;
  const duplicate = () => notifyAgent(session, 'create_agent: this proposal is already awaiting approval.');
  const full = () => notifyAgent(session, 'create_agent: too many pending proposals. Try again later.');
  if (active.has(key)) return duplicate();
  if (groupCount >= MAX_GROUP_HOLDS || sessionCount >= MAX_SESSION_HOLDS) return full();
  active.set(key, session.id);
  sending.set(sourceGroup.id, active);
  try {
    const now = Date.now();
    const pending = await getDb().all<{ session_id: string; payload: string }>(
      `SELECT p.session_id, p.payload FROM pending_approvals p
       JOIN sessions s ON s.id = p.session_id
       WHERE s.agent_group_id = ? AND p.action = 'create_agent'
         AND p.status IN ('pending', 'awaiting_reason') AND p.created_at >= ?
         AND (p.expires_at IS NULL OR p.expires_at > ?) LIMIT ?`,
      sourceGroup.id,
      new Date(now - HOLD_WINDOW_MS).toISOString(),
      new Date(now).toISOString(),
      MAX_GROUP_HOLDS,
    );
    // Ignore delivery metadata when matching a retry against a stored hold.
    if (pending.some((row) => JSON.stringify(createAgentHoldPayload(JSON.parse(row.payload))) === key))
      return duplicate();
    if (
      pending.length + groupCount >= MAX_GROUP_HOLDS ||
      pending.filter((row) => row.session_id === session.id).length + sessionCount >= MAX_SESSION_HOLDS
    )
      return full();
    await requestApproval({ session, agentName: sourceGroup.name, action: 'create_agent', payload, title, question });
  } finally {
    active.delete(key);
    if (!active.size) sending.delete(sourceGroup.id);
  }
}

export interface CreateAgentOptions {
  /**
   * Suppress the terminal `Agent "<name>" created…` success notify. Error
   * notifies (collision, invalid folder) still fire. For wrappers whose own
   * completion text is the requester's only "done" signal — e.g.
   * slack-agent-flow, where Slack provisioning runs AFTER this returns and
   * relaying the upstream text would report "done" ~a minute early.
   */
  suppressCreatedNotify?: boolean;
}

/** Guard allow body: performs the creation (fresh global-scope call or approved replay). */
export async function createAgent(
  content: Record<string, unknown>,
  session: Session,
  options?: CreateAgentOptions,
): Promise<void> {
  const { name, instructions, template } = createAgentHoldPayload(content);
  const sourceGroup = await getAgentGroup(session.agent_group_id);
  if (!name || !sourceGroup) return; // precheck already answered the requester

  const notify = (text: string): Promise<void> => notifyAgent(session, text);
  const localName = normalizeName(name);
  // Collision in the creator's destination namespace
  if (await getDestinationByName(sourceGroup.id, localName)) {
    await notify(`Cannot create agent "${name}": you already have a destination named "${localName}".`);
    return;
  }

  // Subagent path: a child inherits its creator's EFFECTIVE provider, NOT the
  // instance-wide default — so a child is never spawned on a runtime the parent
  // can't reach (e.g. a codex-only install where claude isn't authenticated).
  // A NULL parent resolves to claude. The operator can still flip a child
  // later with `ncl groups config update --provider`.
  const parentProvider = (await getContainerConfig(sourceGroup.id))?.provider ?? 'claude';

  if (template) {
    await createFromTemplate(template, name, localName, parentProvider, session, sourceGroup, notify, options);
  } else {
    await performCreateAgent(name, localName, instructions, parentProvider, session, sourceGroup, notify, options);
  }
}

/**
 * Template branch: check the folder, fetch, then stamp. The fetch comes before
 * any DB write, so a failed download leaves nothing behind. Same authorization
 * caveat as performCreateAgent.
 */
async function createFromTemplate(
  template: string,
  name: string,
  localName: string,
  parentProvider: string,
  session: Session,
  sourceGroup: AgentGroup,
  notify: (text: string) => Promise<void>,
  options?: CreateAgentOptions,
): Promise<void> {
  // Occupancy is checked here, after authorization, and before the fetch; the stamp checks again.
  if (!(await folderFor(name, notify, () => templateFolder(name)))) return;

  let fetched: boolean;
  let commit: string | undefined;
  try {
    ({ fetched, commit } = await ensureTemplateLocal(template));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await notify(`Cannot create agent "${name}" from template "${template}": ${msg}. Nothing was created.`);
    log.warn('create_agent template fetch failed', { template, err });
    return;
  }

  let stamped: Awaited<ReturnType<typeof createAgentFromTemplate>>;
  try {
    stamped = await createAgentFromTemplate(template, { name, provider: parentProvider });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await notify(`Cannot create agent "${name}": template "${template}" could not be applied: ${msg}.`);
    log.error('create_agent template stamp failed', { template, err });
    return;
  }

  await wireNewAgent(sourceGroup.id, localName, stamped.group.id, session);

  if (!options?.suppressCreatedNotify) {
    const notices = stamped.report.length > 0 ? `\n${stamped.report.join('\n')}` : '';
    await notify(
      `Agent "${localName}" created from template "${template}". You can now message it with send_message({ to: "${localName}", ... }).${notices}`,
    );
  }
  log.info('Agent group created from template', {
    agentGroupId: stamped.group.id,
    name,
    localName,
    template,
    fetched,
    commit,
    parent: sourceGroup.id,
  });
}

/**
 * Core creation: writes the new agent group + bidirectional destinations and
 * scaffolds its filesystem, then reports via `notify`. Authorization is the
 * CALLER's responsibility (the guard's agents.create decision) — never call
 * this from an unauthorized path, as it performs privileged central-DB
 * writes a confined container is
 * otherwise barred from.
 */
async function performCreateAgent(
  name: string,
  localName: string,
  instructions: string | null,
  parentProvider: string,
  session: Session,
  sourceGroup: AgentGroup,
  notify: (text: string) => Promise<void>,
  options?: CreateAgentOptions,
): Promise<void> {
  // Occupancy is checked here, after authorization: the precheck only judged the name.
  const folder = await folderFor(name, notify, () => newGroupFolder(localName));
  if (!folder) return;

  const agentGroupId = `ag-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const now = new Date().toISOString();

  const newGroup: AgentGroup = {
    id: agentGroupId,
    name,
    folder,
    agent_provider: null,
    created_at: now,
  };
  await createAgentGroup(newGroup);
  // Passing the provider pins the child's scaffold and stamps its config row in one step.
  await initGroupFilesystem(newGroup, { instructions: instructions ?? undefined, provider: parentProvider });
  await wireNewAgent(sourceGroup.id, localName, agentGroupId, session);

  if (!options?.suppressCreatedNotify) {
    await notify(
      `Agent "${localName}" created. You can now message it with send_message({ to: "${localName}", ... }).`,
    );
  }
  log.info('Agent group created', { agentGroupId, name, localName, folder, parent: sourceGroup.id });
}

/** Wire a new child into its creator's messaging, for both kinds of create. */
async function wireNewAgent(
  sourceGroupId: string,
  localName: string,
  agentGroupId: string,
  session: Session,
): Promise<void> {
  const now = new Date().toISOString();
  // Insert bidirectional destination rows (= ACL grants).
  // Creator refers to child by the name it chose; child refers to creator as "parent".
  await createDestination({
    agent_group_id: sourceGroupId,
    local_name: localName,
    target_type: 'agent',
    target_id: agentGroupId,
    created_at: now,
  });
  // Handle the unlikely case where the child already has a "parent" destination
  // (shouldn't happen for a brand-new agent, but be safe).
  let parentName = 'parent';
  let parentSuffix = 2;
  while (await getDestinationByName(agentGroupId, parentName)) {
    parentName = `parent-${parentSuffix}`;
    parentSuffix++;
  }
  await createDestination({
    agent_group_id: agentGroupId,
    local_name: parentName,
    target_type: 'agent',
    target_id: sourceGroupId,
    created_at: now,
  });

  // REQUIRED: project the new destination into the running container's
  // inbound.db. See the top-of-file invariant in db/agent-destinations.ts
  // — forgetting this causes "dropped: unknown destination" when the parent
  // tries to send to the newly-created child.
  await writeDestinations(session.agent_group_id, session.id);
}
