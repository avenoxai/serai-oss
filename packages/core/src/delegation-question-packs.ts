import { rankAttentionItems } from "./attention-order.js";
import { createHash } from "node:crypto";
import { effectiveStatus, inScope } from "./delegation-messages-internal.js";
import { resolveActorAccess } from "./access.js";
import type { DelegationMessage, HubDataset, UUID, WorkflowTask } from "./types.js";

/** A real visible task version, never a prose-derived decision or an approval grant. */
export interface DecisionRootRef {
  workspaceId: UUID;
  projectId?: UUID;
  kind: "workflow-task";
  id: UUID;
  version: number;
}
export interface QuestionPackCoverage {
  messages: "complete" | "unknown";
  dependencies: "complete" | "unknown";
}
export interface QuestionPack {
  /** Display identity only. Answers always address an original messageId. */
  id: string;
  decisionRoot?: DecisionRootRef;
  messageIds: UUID[];
  unresolvedMessageIds: UUID[];
  expiredMessageIds: UUID[];
  oldestOpenAt: string;
  body: string;
  options: string[];
  proposedDefault?: string;
  expiresAt?: string;
  blocking: boolean;
  directlyBlockedTaskIds: UUID[];
  downstreamTaskIds: UUID[];
  conflicts: Array<"semantics" | "default" | "expiry">;
  coverage: QuestionPackCoverage;
}
export interface BuildQuestionPacksInput {
  workspaceId: UUID;
  projectId?: UUID;
  now: string;
  /** Caller must apply participant/audience checks before supplying messages and tasks. */
  messages: readonly DelegationMessage[];
  visibleTasks: readonly WorkflowTask[];
  /** Explicit scoped prerequisite edges only; omitted graph means unknown impact. */
  dependencies?: readonly { taskId: UUID; dependsOn: readonly UUID[] }[];
  coverage?: QuestionPackCoverage;
}

export function parseDecisionRootRef(value: unknown): DecisionRootRef | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  if (Object.keys(row).some((key) => !["workspaceId", "projectId", "kind", "id", "version"].includes(key))) return undefined;
  const bounded = (part: unknown): part is string => typeof part === "string" && part.length > 0 && part.length <= 256 && part.trim() === part;
  if (!bounded(row.workspaceId) || !bounded(row.id) || row.kind !== "workflow-task"
    || (row.projectId !== undefined && !bounded(row.projectId))
    || !Number.isSafeInteger(row.version) || (row.version as number) < 1) return undefined;
  return { workspaceId: row.workspaceId, ...(row.projectId === undefined ? {} : { projectId: row.projectId as string }),
    kind: "workflow-task", id: row.id, version: row.version as number };
}

// Closed JSON identity with bounded depth. Malformed/cyclic metadata never earns grouping.
function canonical(value: unknown, depth = 0): unknown {
  if (depth > 12) throw new Error("Question metadata is too deep.");
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map((part) => canonical(part, depth + 1));
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => compare(a, b))
      .map(([key, part]) => [key, canonical(part, depth + 1)]));
  }
  throw new Error("Question metadata must be JSON.");
}
function compare(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }
function digest(value: unknown): string { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }

/** Exact read-only packs inspired by Orvant operator/soru_kuyrugu.py:122–163.
 * No fuzzy roots, inherited answers, permission grants, or persistence. */
export function buildQuestionPacks(input: BuildQuestionPacksInput): QuestionPack[] {
  const nowMs = Date.parse(input.now);
  if (!Number.isFinite(nowMs)) throw new Error("Question packs now must be an ISO timestamp.");
  if (!input.workspaceId) throw new Error("Question packs workspaceId is required.");
  const visibleTasks = input.visibleTasks.filter((task) => inScope(task, input));
  const tasks = new Map(visibleTasks.map((task) => [task.id, task]));
  const groups = new Map<string, QuestionPack>();
  const rootPacks = new Map<string, QuestionPack[]>();
  const openedAt = (message: DelegationMessage): number => {
    const time = Date.parse(message.createdAt);
    return Number.isFinite(time) ? time : Number.POSITIVE_INFINITY;
  };
  for (const message of [...input.messages].sort((a, b) => openedAt(a) - openedAt(b) || compare(a.id, b.id))) {
    if (!inScope(message, input) || !tasks.has(message.taskId) || message.kind !== "question") continue;
    const status = effectiveStatus(message, nowMs);
    if (status !== "pending" && status !== "expired") continue;
    let root = parseDecisionRootRef(message.metadata?.decisionRoot);
    const rootTask = root ? tasks.get(root.id) : undefined;
    if (!rootTask || root?.workspaceId !== message.workspaceId || root.projectId !== message.projectId
      || rootTask.workspaceId !== root.workspaceId || rootTask.projectId !== root.projectId || rootTask.version !== root.version) root = undefined;
    const createdMs = Date.parse(message.createdAt);
    const ttlMs = message.expiresAt ? Date.parse(message.expiresAt) - createdMs : null;
    let semanticKey: string | undefined;
    try {
      if (!Number.isFinite(createdMs) || (ttlMs !== null && (!Number.isFinite(ttlMs) || ttlMs <= 0))) throw new Error("Malformed question times.");
      // Unknown permission metadata remains part of the exact identity. Only replay identity
      // and the separately validated root are excluded.
      const metadata = Object.fromEntries(Object.entries(message.metadata ?? {})
        .filter(([key]) => key !== "decisionRoot" && key !== "idempotencyKey"));
      semanticKey = digest(canonical([message.body, message.options, message.proposedDefault ?? null,
        message.blocking === true, ttlMs, message.expiresAt ?? null, status, metadata]));
    } catch { /* fail closed to a singleton */ }
    const rootKey = root ? digest(root) : undefined;
    const key = rootKey && semanticKey ? `decision:${rootKey}:${semanticKey}` : `message:${message.id}`;
    let pack = groups.get(key);
    if (!pack) {
      pack = { id: key, ...(root ? { decisionRoot: root } : {}), messageIds: [], unresolvedMessageIds: [], expiredMessageIds: [],
        oldestOpenAt: message.createdAt, body: message.body, options: [...message.options], proposedDefault: message.proposedDefault,
        expiresAt: message.expiresAt, blocking: message.blocking === true, directlyBlockedTaskIds: [], downstreamTaskIds: [], conflicts: [],
        coverage: { messages: input.coverage?.messages ?? "unknown", dependencies: input.dependencies ? input.coverage?.dependencies ?? "unknown" : "unknown" } };
      groups.set(key, pack);
      if (rootKey) rootPacks.set(rootKey, [...(rootPacks.get(rootKey) ?? []), pack]);
    }
    if (!pack.messageIds.includes(message.id)) pack.messageIds.push(message.id);
    const ids = status === "pending" ? pack.unresolvedMessageIds : pack.expiredMessageIds;
    if (!ids.includes(message.id)) ids.push(message.id);
    // Expired questions retain their default projection, but no longer block their task.
    if (status === "pending" && message.blocking === true && tasks.has(message.taskId)
      && !["succeeded", "failed", "cancelled"].includes(tasks.get(message.taskId)!.status)) {
      if (!pack.directlyBlockedTaskIds.includes(message.taskId)) pack.directlyBlockedTaskIds.push(message.taskId);
    }
  }
  for (const peers of rootPacks.values()) {
    if (peers.length <= 1) continue;
    for (const pack of peers) {
      pack.conflicts.push("semantics");
      if (peers.some((peer) => peer.proposedDefault !== pack.proposedDefault)) pack.conflicts.push("default");
      if (peers.some((peer) => peer.expiresAt !== pack.expiresAt)) pack.conflicts.push("expiry");
    }
  }
  const dependents = new Map<string, Set<string>>();
  let dependencyCoverage = input.dependencies ? input.coverage?.dependencies ?? "unknown" : "unknown";
  for (const node of input.dependencies ?? []) {
    if (!tasks.has(node.taskId)) { dependencyCoverage = "unknown"; continue; }
    for (const prerequisite of node.dependsOn) {
      if (!tasks.has(prerequisite)) { dependencyCoverage = "unknown"; continue; }
      const siblings = dependents.get(prerequisite) ?? new Set<string>();
      siblings.add(node.taskId); dependents.set(prerequisite, siblings);
    }
  }
  for (const pack of groups.values()) {
    pack.coverage.dependencies = dependencyCoverage;
    const seen = new Set(pack.directlyBlockedTaskIds);
    const queue = [...seen];
    for (let index = 0; index < queue.length; index++) {
      for (const id of dependents.get(queue[index]!) ?? []) {
        if (seen.has(id) || ["succeeded", "failed", "cancelled"].includes(tasks.get(id)!.status)) continue;
        seen.add(id); queue.push(id);
      }
    }
    pack.messageIds.sort(compare); pack.unresolvedMessageIds.sort(compare); pack.expiredMessageIds.sort(compare);
    // Fresh original messages cannot reuse a closed pack's display identity (A → B → A).
    pack.id = `${pack.id}:${digest(pack.messageIds)}`;
    pack.directlyBlockedTaskIds.sort(compare);
    pack.downstreamTaskIds = [...seen].filter((id) => !pack.directlyBlockedTaskIds.includes(id)).sort(compare);
  }
  return rankAttentionItems([...groups.values()].map((pack) => ({ id: pack.id, kind: "question", at: pack.oldestOpenAt,
    blocking: pack.blocking && pack.unresolvedMessageIds.length > 0, pack })), input.now).map((entry) => entry.pack);
}

/** Surface adapter: participant checks precede roots, grouping, and impact joins. */
export function buildQuestionPacksForActor(dataset: HubDataset, input: {
  workspaceId: UUID; projectId?: UUID; actorId?: UUID; now: string; messages?: readonly DelegationMessage[];
}): QuestionPack[] {
  const access = resolveActorAccess(dataset, input.workspaceId, input.actorId);
  const visibleTasks = dataset.workflowTasks.filter((task) => inScope(task, input)
    && ((input.actorId !== undefined && (task.actorId === input.actorId || task.assignedActorId === input.actorId))
      || access.role === "owner" || access.role === "admin"));
  const ids = new Set(visibleTasks.map((task) => task.id));
  return buildQuestionPacks({ ...input, visibleTasks,
    messages: (input.messages ?? dataset.delegationMessages).filter((message) => ids.has(message.taskId)) });
}
