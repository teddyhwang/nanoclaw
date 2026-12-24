/** Which tool calls a public-read continuation may repeat in a multi-person chat. */

/** Risk of one concrete tool call, as classified by the tool's definition. */
export type ToolRisk = 'read' | 'write' | 'external' | 'destructive';

export interface CallClassification {
  risk: ToolRisk;
  /** A read whose output carries personal data. */
  pii: boolean;
}

export interface PolicyContext {
  /** The call's classification; null/undefined ⇒ unclassified (strictest). */
  classification: CallClassification | null | undefined;
  /** messaging_group.is_group === 1 — a multi-person ("public") chat. */
  isPublicChannel: boolean;
}

export function evaluatePolicy(ctx: PolicyContext): 'allow' | 'deny' {
  const cls = ctx.classification;
  if (!cls || cls.risk !== 'read') return 'deny';
  if (cls.pii && ctx.isPublicChannel) return 'deny'; // private data stays out of group chats
  return 'allow';
}
