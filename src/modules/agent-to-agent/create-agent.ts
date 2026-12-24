/**
 * create_agent delivery-action bodies. The delivery registry wraps this action
 * with the guard (./guard.ts); it runs when the agent asks. Only plain agents
 * are created: a template ref is not an immutable manifest.
 */
import { quoteForCard } from '../../card-text.js';
import { createAgentGroup, getAgentGroup } from '../../db/agent-groups.js';
import { getContainerConfig } from '../../db/container-configs.js';
import { getSession } from '../../db/sessions.js';
import { requestWake } from '../../request-wake.js';
import { assertValidGroupFolder, newGroupFolder } from '../../group-folder.js';
import { initGroupFilesystem } from '../../group-init.js';
import { log } from '../../log.js';
import { writeSessionMessage } from '../../session-manager.js';
import type { AgentGroup, Session } from '../../types.js';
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

// The stamper reopens a mutable directory by ref, including plugin files
// outside the manifest. Neither a local existence check nor a caller-supplied
// digest pins those bytes. Refuse even old grants until the stamper can consume
// the very same validated, immutable snapshot that was previewed.
const TEMPLATE_REFUSAL = 'create_agent failed: cannot verify an immutable template version. Nothing was created.';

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

/** Guard precheck: malformed requests are answered before anything is written. */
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
  // UTF-8 staging would silently replace an unpaired surrogate .
  if (
    content.instructions != null &&
    (typeof content.instructions !== 'string' || /\p{Cs}/u.test(content.instructions))
  ) {
    await notifyAgent(session, 'create_agent failed: instructions must be valid Unicode text.');
    return false;
  }
  if (!name) {
    await notifyAgent(session, 'create_agent failed: name is required.');
    return false;
  }
  if (content.template !== undefined) {
    await notifyAgent(session, TEMPLATE_REFUSAL);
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
  // Only what the name alone decides, here. The create refuses a taken folder.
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
 * The guard compares both fields on replay. Never project a template onto a
 * plain create, even for wrappers that construct their own hold.
 */
export function createAgentHoldPayload(content: Record<string, unknown>) {
  const name = typeof content.name === 'string' ? content.name : '';
  if (content.template !== undefined) throw new Error(TEMPLATE_REFUSAL);
  // The persona reader trims both ends and treats blank text as absent.
  return Object.freeze({
    name,
    instructions: typeof content.instructions === 'string' ? content.instructions.trim() || null : null,
  });
}

/** Shared with wrapper cards: never abbreviate the standing instructions. */
export function templateApprovalNote(content: Record<string, unknown>): string {
  const { instructions } = createAgentHoldPayload(content);
  return ` Instructions: ${instructions ? quoteForCard(instructions) : '(none)'}.`;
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

/** Guard allow body: performs the creation. */
export async function createAgent(
  content: Record<string, unknown>,
  session: Session,
  options?: CreateAgentOptions,
): Promise<void> {
  if (content.template !== undefined) return notifyAgent(session, TEMPLATE_REFUSAL);
  const { name, instructions } = createAgentHoldPayload(content);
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

  await performCreateAgent(name, localName, instructions, parentProvider, session, sourceGroup, notify, options);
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

/** Wire a new child into its creator's messaging, after creation. */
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
