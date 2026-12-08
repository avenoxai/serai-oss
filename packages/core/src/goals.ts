import { randomUUID } from "node:crypto";
import { resolveActorAccess } from "./access.js";
import { createReceipt, sha256 } from "./receipt.js";
import { retainedReceiptSlice, type RetainedReceiptSlice } from "./receipt-slice.js";
import { isAudienceReadable, isShareableResourceKind, resolveResourceViewer, type AudienceReadableResource } from "./sharing.js";
import { buildSafeEnvelope } from "./war-room.js";
import type {
  ContextBundleInput,
  GoalContext,
  GoalMismatchHint,
  GoalProfile,
  GoalResourceLink,
  GoalResourceLinkSource,
  GoalResourceLinkStatus,
  GoalStatus,
  HubDataset,
  ResourceScope,
  RetrievalSourceKind,
  ShareableResourceKind,
  ScopedResource,
  ToolCallReceipt,
  UUID
} from "./types.js";

/**
 * A create_goal retry that collides with an existing goal used to throw a bare
 * `Goal already exists in this scope: <name>` — no id, no status, nothing to adopt — so the
 * caller had to re-inventory goals just to find the row it had just been told about. Carry the
 * existing goal's identity so the retry can adopt or update it in the same round trip.
 */
export class DuplicateGoalError extends Error {
  readonly code = "goal_already_exists";

  constructor(
    readonly goalId: UUID,
    readonly goalName: string,
    readonly goalStatus: GoalStatus,
    readonly goalUpdatedAt: string,
    readonly goalScope: ResourceScope
  ) {
    super(
      `Goal already exists in this scope: ${goalName} (id ${goalId}, status ${goalStatus}, scope ${goalScope}, updated ${goalUpdatedAt}). ` +
      "Adopt it, or update it with goal-update instead of creating a second one."
    );
    this.name = "DuplicateGoalError";
  }
}

export const goalStatuses: GoalStatus[] = ["draft", "active", "archived"];
export const goalResourceLinkStatuses: GoalResourceLinkStatus[] = ["active", "archived"];

// Automatic binding is deliberately conservative: an exact configured anchor or
// resource id is enough to clear the confidence floor, while a merely shared word is
// not. When two goals remain plausible, the winner must also clear this score margin.
export const AUTO_GOAL_MIN_CONFIDENCE_SCORE = 10;
export const AUTO_GOAL_MIN_SCORE_MARGIN = 4;

const retrievalSourceKinds: RetrievalSourceKind[] = ["docs", "chats", "receipts", "repo_code", "memories", "skills", "tools"];

function scoped(projectId?: UUID): { scope: ResourceScope; projectId?: UUID } {
  return projectId ? { scope: "project", projectId } : { scope: "global" };
}

function inScope(resource: ScopedResource, workspaceId: UUID, projectId?: UUID): boolean {
  if (resource.workspaceId !== workspaceId) return false;
  if (resource.scope === "global") return true;
  return Boolean(projectId && resource.projectId === projectId);
}

function newerFirst<T extends { updatedAt?: string; createdAt: string }>(left: T, right: T): number {
  return Date.parse(right.updatedAt ?? right.createdAt) - Date.parse(left.updatedAt ?? left.createdAt);
}

function normalizeLookup(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function cleanText(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function cleanList(values: string[] | undefined): string[] {
  return Array.from(new Set((values ?? []).map((value) => value.trim()).filter(Boolean)));
}

function normalizeGoalAnchor(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9/_#.-]+/g, " ").replace(/\s+/g, " ").trim();
}

function tokenizeGoalAnchor(value: string): string[] {
  return normalizeGoalAnchor(value)
    .split(/\s+/)
    .filter((token) => token.length >= 3 && /[a-z0-9]/.test(token));
}

function clampWeight(value: number | undefined, fallback = 1): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Number(Math.max(0.25, Math.min(3, parsed)).toFixed(3));
}

function clampBoost(value: number | undefined, fallback = 2): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Number(Math.max(0.25, Math.min(5, parsed)).toFixed(3));
}

function sanitizeWeightMap(input: Partial<Record<RetrievalSourceKind, number>> | undefined): Partial<Record<RetrievalSourceKind, number>> {
  const output: Partial<Record<RetrievalSourceKind, number>> = {};
  for (const kind of retrievalSourceKinds) {
    if (input?.[kind] !== undefined) output[kind] = clampWeight(input[kind]);
  }
  return output;
}

function sanitizeBoosts(input: Record<string, number> | undefined): Record<string, number> {
  const output: Record<string, number> = {};
  for (const [key, value] of Object.entries(input ?? {})) {
    const normalized = key.trim();
    if (normalized) output[normalized] = clampBoost(value, 1.25);
  }
  return output;
}

function goalVersion(dataset: HubDataset, profile: GoalProfile): number {
  const versions = dataset.resourceVersions
    .filter((version) => version.resourceKind === "goal-profile" && version.resourceId === profile.id)
    .sort((left, right) => right.version - left.version || Date.parse(right.createdAt) - Date.parse(left.createdAt));
  return versions[0]?.version ?? 1;
}

function goalLinkHash(links: GoalResourceLink[]): string {
  return sha256(links.map((link) => ({
    id: link.id,
    kind: link.resourceKind,
    resourceId: link.resourceId,
    boost: link.boost,
    status: link.status,
    updatedAt: link.updatedAt
  })));
}

export function listGoalProfilesForScope(dataset: HubDataset, workspaceId: UUID, projectId?: UUID): GoalProfile[] {
  return dataset.goalProfiles
    .filter((profile) => inScope(profile, workspaceId, projectId))
    .sort((left, right) => {
      const scopePriority = left.scope === right.scope ? 0 : left.scope === "project" ? -1 : 1;
      const statusPriority = Number(right.status === "active") - Number(left.status === "active");
      return scopePriority || statusPriority || newerFirst(left, right);
    });
}

export function listGoalResourceLinksForScope(dataset: HubDataset, workspaceId: UUID, projectId?: UUID): GoalResourceLink[] {
  const scopedGoalIds = new Set(listGoalProfilesForScope(dataset, workspaceId, projectId).map((goal) => goal.id));
  return dataset.goalResourceLinks
    .filter((link) => inScope(link, workspaceId, projectId) && scopedGoalIds.has(link.goalId))
    .sort(newerFirst);
}

function linkedResourceForAccess(
  dataset: HubDataset,
  kind: ShareableResourceKind,
  resourceId: UUID,
  receiptSlice?: RetainedReceiptSlice
): AudienceReadableResource | undefined {
  switch (kind) {
    case "memory":
      return dataset.memories.find((item) => item.id === resourceId);
    case "skill":
      return dataset.skills.find((item) => item.id === resourceId);
    case "tool":
      return dataset.tools.find((item) => item.id === resourceId);
    case "context-source":
      return dataset.contextSources.find((item) => item.id === resourceId);
    // "document" has always been a ShareableResourceKind, so it passed the guard below and then
    // fell off this switch — every live document-search result id came back as
    // `Cannot link unknown resource to goal: document/<id>`.
    case "document":
      return dataset.documents.find((item) => item.id === resourceId);
    case "fact":
      return dataset.facts.find((item) => item.id === resourceId);
    case "integration":
      return dataset.integrations.find((item) => item.id === resourceId);
    case "mcp-connection":
      return dataset.mcpConnections.find((item) => item.id === resourceId);
    case "receipt": {
      const receipt = (receiptSlice ?? retainedReceiptSlice(dataset)).receipts.find((item) => item.id === resourceId);
      return receipt ? {
        id: receipt.id,
        workspaceId: receipt.workspaceId,
        projectId: receipt.projectId,
        scope: receipt.projectId ? "project" : "global",
        // The receipt's creation instant: the marking-completeness backstop can prove an absent
        // marking only from it (an omitted value fails closed under a non-complete horizon).
        createdAt: receipt.startedAt
      } : undefined;
    }
  }
}

function assertReadableLinkTarget(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  resourceKind: string;
  resourceId: UUID;
}, goal: GoalProfile) {
  // A kind outside the shareable set has no reader (the goal read paths skip it), so linking it
  // would persist an inert row plus a version and a receipt. Refuse it with the sentence every other
  // unlinkable target gets.
  if (!isShareableResourceKind(input.resourceKind)) {
    throw new Error(`Cannot link unknown resource to goal: ${input.resourceKind}/${input.resourceId}`);
  }
  const receiptSlice = retainedReceiptSlice(input.dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId
  });
  const resource = linkedResourceForAccess(
    input.dataset,
    input.resourceKind,
    input.resourceId,
    receiptSlice
  );
  if (!resource && input.resourceKind === "receipt" && !receiptSlice.coverage.complete) {
    throw new Error(`Cannot verify receipt goal-link target from incomplete retained history: ${input.resourceId}`);
  }
  // One sentence for every target the caller may not learn about: an id that does not exist, a row
  // of another workspace, a row outside the goal's project or the call's scope, and a row the
  // caller's audience cannot read. Different sentences would tell a caller that an id it cannot
  // read exists, and where (no existence oracle inside a workspace either).
  const unknownResource = (): Error =>
    new Error(`Cannot link unknown resource to goal: ${input.resourceKind}/${input.resourceId}`);
  // Every goal, global ones included: the target must live in the goal's own workspace, checked
  // before the audience check can read anything about it.
  if (!resource || resource.workspaceId !== goal.workspaceId) throw unknownResource();
  // A project goal takes its own project's rows and workspace-global ones.
  if (goal.scope === "project" && !inScope(resource, goal.workspaceId, goal.projectId)) throw unknownResource();
  // Every goal, global ones included: the target must also be in the CALL's scope (a global row
  // from any call, a project row only from a call in that project). A global goal reached from
  // project A, or from a workspace-level call, therefore cannot be pointed at project B's row.
  if (!inScope(resource, input.workspaceId, input.projectId)) throw unknownResource();
  const viewer = resolveResourceViewer(input.dataset, input.workspaceId, input.actorId, { projectId: input.projectId });
  if (!isAudienceReadable({
    dataset: input.dataset,
    viewer,
    resource,
    resourceKind: input.resourceKind,
    resourceId: input.resourceId
  })) {
    throw unknownResource();
  }
}

function assertGoalWriteAccess(dataset: HubDataset, workspaceId: UUID, actorId: UUID): void {
  const access = resolveActorAccess(dataset, workspaceId, actorId);
  if (!access.permissions.includes("write")) {
    throw new Error("Goal mutations require an editor-capable agent identity.");
  }
}

export function listReadableGoalResourceLinksForScope(
  dataset: HubDataset,
  input: { workspaceId: UUID; projectId?: UUID; actorId?: UUID; goalId?: UUID }
): GoalResourceLink[] {
  const viewer = resolveResourceViewer(dataset, input.workspaceId, input.actorId, { projectId: input.projectId });
  const receiptSlice = retainedReceiptSlice(dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId
  });
  return listGoalResourceLinksForScope(dataset, input.workspaceId, input.projectId)
    .filter((link) => !input.goalId || link.goalId === input.goalId)
    .filter((link) => {
      if (!isShareableResourceKind(link.resourceKind)) return false;
      const resource = linkedResourceForAccess(dataset, link.resourceKind, link.resourceId, receiptSlice);
      return Boolean(resource && inScope(resource, input.workspaceId, input.projectId) && isAudienceReadable({
        dataset,
        viewer,
        resource,
        resourceKind: link.resourceKind,
        resourceId: link.resourceId
      }));
    });
}

export function resolveGoalProfile(
  dataset: HubDataset,
  input: { workspaceId: UUID; projectId?: UUID; goalId?: UUID | null }
): GoalProfile | undefined {
  if (!input.goalId) return undefined;
  const lookup = normalizeLookup(input.goalId);
  return listGoalProfilesForScope(dataset, input.workspaceId, input.projectId).find((goal) =>
    goal.id === input.goalId ||
    normalizeLookup(goal.name) === lookup ||
    normalizeLookup(String(goal.metadata?.slug ?? "")) === lookup
  );
}

export function mergeGoalSourceWeights(
  baseWeights: Record<RetrievalSourceKind, number>,
  goal: GoalContext
): Record<RetrievalSourceKind, number> {
  const overrides = goal.profile?.sourceWeightOverrides ?? {};
  return Object.fromEntries(retrievalSourceKinds.map((kind) => [
    kind,
    clampWeight((baseWeights[kind] ?? 1) * (overrides[kind] ?? 1), baseWeights[kind] ?? 1)
  ])) as Record<RetrievalSourceKind, number>;
}

export function buildGoalAwareQuery(query: string, goal: GoalContext): string {
  if (!goal.active || !goal.profile?.anchors.length) return query;
  return [query, ...goal.profile.anchors].filter(Boolean).join("\n");
}

const GOAL_TASK_AFFINITY_STOP_WORDS: Record<string, true> = {
  and: true,
  are: true,
  for: true,
  from: true,
  into: true,
  that: true,
  the: true,
  their: true,
  this: true,
  with: true
};

function goalTaskAffinityScore(profile: GoalProfile, taskText: string | undefined): number | undefined {
  const normalizedTask = normalizeGoalAnchor(taskText ?? "");
  if (!normalizedTask) return undefined;

  const taskTokens = new Set(
    tokenizeGoalAnchor(normalizedTask).filter((token) => !GOAL_TASK_AFFINITY_STOP_WORDS[token])
  );
  const overlappingTokens = new Set<string>();
  const exactPhrases = new Set<string>();
  for (const text of [profile.name, profile.description, ...profile.anchors]) {
    const normalized = normalizeGoalAnchor(text);
    const meaningfulTokens = tokenizeGoalAnchor(normalized)
      .filter((token) => !GOAL_TASK_AFFINITY_STOP_WORDS[token]);
    for (const token of meaningfulTokens) {
      if (taskTokens.has(token)) overlappingTokens.add(token);
    }
    // A one-word coding anchor such as "database" or "schema" is deliberately
    // not enough to establish that the stated task belongs to this goal.
    if (meaningfulTokens.length >= 2 && normalizedTask.includes(normalized)) exactPhrases.add(normalized);
  }

  return overlappingTokens.size + exactPhrases.size * 2;
}

export function detectGoalMismatch(
  goal: GoalContext,
  taskClassifierRule: string,
  taskText?: string
): GoalMismatchHint | undefined {
  if (!goal.active || !goal.profile) return undefined;
  const anchors = `${goal.profile.name} ${goal.profile.description} ${goal.profile.anchors.join(" ")}`.toLowerCase();
  const weights = goal.profile.sourceWeightOverrides;
  const docsMemoryDominant = Math.max(weights.docs ?? 1, weights.memories ?? 1) >= 1.2 && (weights.repo_code ?? 1) <= 0.85;
  const codingTask = ["repo-code", "tool", "skill"].includes(taskClassifierRule);
  const codingAnchor = /\b(agent|api|backend|bug|cli|code|compiler|component|connector|contract|database|debug|endpoint|flow|frontend|hook|implementation|integration|mcp|migration|package|pipeline|policy|runtime|schema|security|src|test|tool|workflow)\b/i.test(anchors);
  if (codingTask && docsMemoryDominant && !codingAnchor) {
    return {
      severity: "warn",
      taskClassifierRule,
      reason: `Task looks coding-heavy but the active goal is "${goal.profile.name}". Keep this goal only if intentional; pass goalId:null or a more specific goal to recenter.`
    };
  }

  const taskAffinity = goalTaskAffinityScore(goal.profile, taskText);
  if (codingTask && codingAnchor && taskAffinity !== undefined && taskAffinity <= 1) {
    return {
      severity: "warn",
      taskClassifierRule,
      reason: `Task classifier "${taskClassifierRule}" matched a broad coding anchor, but the stated task has near-zero affinity (score ${taskAffinity}) with the active goal "${goal.profile.name}". Keep this goal only if intentional; pass goalId:null or a more specific goal to recenter.`
    };
  }
  return undefined;
}

export function resolveGoalContext(
  dataset: HubDataset,
  input: Pick<ContextBundleInput, "workspaceId" | "projectId" | "goalId" | "task" | "taskHint" | "eventName">
): GoalContext {
  const receiptSlice = retainedReceiptSlice(dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId
  });
  if (input.goalId === null) {
    return {
      active: false,
      resourceLinks: [],
      anchorsPreview: [],
      sourceWeightSummary: {},
      receiptCoverage: receiptSlice.coverage
    };
  }

  const autoResolution = input.goalId ? undefined : resolveAutoGoalProfile(dataset, input, receiptSlice);
  const profile = input.goalId
    ? resolveGoalProfile(dataset, input)
    : autoResolution?.profile;
  if (!profile && !input.goalId) {
    return {
      active: false,
      resourceLinks: [],
      anchorsPreview: [],
      sourceWeightSummary: {},
      mismatch: autoResolution?.diagnostic,
      receiptCoverage: receiptSlice.coverage
    };
  }
  if (!profile || profile.status === "archived") {
    throw new Error(`Unknown active goal for workspace ${input.workspaceId}: ${input.goalId}`);
  }

  const resourceLinks = dataset.goalResourceLinks
    .filter((link) => link.goalId === profile.id && link.status === "active" && inScope(link, input.workspaceId, input.projectId))
    .sort(newerFirst);

  return {
    active: true,
    activeBy: input.goalId ? "argument" : "auto",
    autoBound: !input.goalId,
    profile,
    version: goalVersion(dataset, profile),
    resourceLinks,
    linkHash: goalLinkHash(resourceLinks),
    anchorsPreview: profile.anchors.slice(0, 6),
    sourceWeightSummary: sanitizeWeightMap(profile.sourceWeightOverrides),
    receiptCoverage: receiptSlice.coverage
  };
}

function taskAnchorTokens(input: Pick<ContextBundleInput, "task" | "taskHint" | "eventName">): Set<string> {
  return new Set(tokenizeGoalAnchor([input.taskHint, input.task, input.eventName].filter(Boolean).join(" ")));
}

function linkedResourceAnchorTexts(
  dataset: HubDataset,
  link: GoalResourceLink,
  receiptSlice: RetainedReceiptSlice
): string[] {
  switch (link.resourceKind) {
    case "memory": {
      const resource = dataset.memories.find((item) => item.id === link.resourceId);
      return resource ? [resource.namespace, resource.subject] : [];
    }
    case "skill": {
      const resource = dataset.skills.find((item) => item.id === link.resourceId);
      return resource ? [resource.name, resource.description, resource.triggerReason] : [];
    }
    case "tool": {
      const resource = dataset.tools.find((item) => item.id === link.resourceId);
      return resource ? [resource.name, resource.namespace, resource.providerToolSlug ?? "", resource.description] : [];
    }
    case "context-source": {
      const resource = dataset.contextSources.find((item) => item.id === link.resourceId);
      return resource ? [resource.name, resource.alias ?? "", resource.rootUri] : [];
    }
    case "fact": {
      const resource = dataset.facts.find((item) => item.id === link.resourceId);
      return resource ? [resource.entityType, resource.entityId, resource.predicate, resource.value] : [];
    }
    case "integration": {
      const resource = dataset.integrations.find((item) => item.id === link.resourceId);
      return resource ? [resource.appSlug, resource.displayName, resource.provider] : [];
    }
    case "mcp-connection": {
      const resource = dataset.mcpConnections.find((item) => item.id === link.resourceId);
      return resource ? [resource.name, resource.transport, resource.endpoint ?? ""] : [];
    }
    case "receipt": {
      const resource = receiptSlice.receipts.find((item) => item.id === link.resourceId);
      return resource ? [resource.toolName, resource.safeSummary?.decision ?? "", resource.safeSummary?.argDigest ?? "", resource.safeSummary?.resultDigest ?? ""] : [];
    }
    default:
      return [];
  }
}

function addOverlappingTokens(matches: Set<string>, taskTokens: Set<string>, candidate: string): void {
  for (const token of tokenizeGoalAnchor(candidate)) {
    if (taskTokens.has(token)) matches.add(token);
  }
}

function autoGoalScore(
  dataset: HubDataset,
  profile: GoalProfile,
  links: GoalResourceLink[],
  taskTokens: Set<string>,
  taskText: string,
  scope: Pick<ContextBundleInput, "workspaceId" | "projectId">,
  receiptSlice: RetainedReceiptSlice
): number {
  if (taskTokens.size === 0) return 0;

  const exactProfileAnchors = new Set<string>();
  const profileTokenMatches = new Set<string>();
  for (const anchor of [profile.name, profile.description, ...profile.anchors]) {
    const normalized = normalizeGoalAnchor(anchor);
    if (normalized && taskText.includes(normalized)) exactProfileAnchors.add(normalized);
    addOverlappingTokens(profileTokenMatches, taskTokens, anchor);
  }

  const exactLinkedAnchors = new Set<string>();
  const linkedTokenMatches = new Set<string>();
  const matchedResourceIds = new Set<string>();
  const matchedResourceKinds = new Set<string>();
  for (const link of links) {
    if (!isShareableResourceKind(link.resourceKind)) continue;
    const resource = linkedResourceForAccess(dataset, link.resourceKind, link.resourceId, receiptSlice);
    if (!resource || !inScope(resource, scope.workspaceId, scope.projectId)) continue;
    if (taskTokens.has(link.resourceId.toLowerCase())) matchedResourceIds.add(link.resourceId);
    if (taskTokens.has(link.resourceKind)) matchedResourceKinds.add(link.resourceKind);
    for (const text of linkedResourceAnchorTexts(dataset, link, receiptSlice)) {
      const normalized = normalizeGoalAnchor(text);
      if (normalized && taskText.includes(normalized)) exactLinkedAnchors.add(normalized);
      addOverlappingTokens(linkedTokenMatches, taskTokens, text);
    }
  }

  // A token repeated throughout one profile is one piece of evidence, not several.
  // Linked-resource token matches only add evidence that the profile itself did not.
  for (const token of profileTokenMatches) linkedTokenMatches.delete(token);
  return (
    exactProfileAnchors.size * 6 +
    profileTokenMatches.size * 4 +
    exactLinkedAnchors.size * 8 +
    linkedTokenMatches.size * 2 +
    matchedResourceIds.size * 10 +
    matchedResourceKinds.size * 2
  );
}

type AutoGoalCandidate = { profile: GoalProfile; score: number };
type AutoGoalResolution = { profile?: GoalProfile; diagnostic?: GoalMismatchHint };

function compareAutoGoalCandidates(left: AutoGoalCandidate, right: AutoGoalCandidate): number {
  const score = right.score - left.score;
  if (score !== 0) return score;
  const scopePriority = left.profile.scope === right.profile.scope ? 0 : left.profile.scope === "project" ? -1 : 1;
  if (scopePriority !== 0) return scopePriority;
  const updated = (right.profile.updatedAt ?? right.profile.createdAt).localeCompare(left.profile.updatedAt ?? left.profile.createdAt);
  if (updated !== 0) return updated;
  return left.profile.id.localeCompare(right.profile.id);
}

function autoGoalDiagnostic(reason: string): GoalMismatchHint {
  return {
    severity: "warn",
    taskClassifierRule: "goal-auto-bind",
    reason
  };
}

function resolveAutoGoalProfile(
  dataset: HubDataset,
  input: Pick<ContextBundleInput, "workspaceId" | "projectId" | "goalId" | "task" | "taskHint" | "eventName">,
  receiptSlice: RetainedReceiptSlice
): AutoGoalResolution {
  const tokens = taskAnchorTokens(input);
  if (tokens.size === 0) return {};
  const taskText = normalizeGoalAnchor([input.taskHint, input.task, input.eventName].filter(Boolean).join(" "));
  const links = listGoalResourceLinksForScope(dataset, input.workspaceId, input.projectId)
    .filter((link) => link.status === "active");
  const candidates = listGoalProfilesForScope(dataset, input.workspaceId, input.projectId)
    .filter((profile) => profile.status === "active")
    .map((profile) => ({
      profile,
      score: autoGoalScore(
        dataset,
        profile,
        links.filter((link) => link.goalId === profile.id),
        tokens,
        taskText,
        input,
        receiptSlice
      )
    }))
    .filter((candidate) => candidate.score > 0)
    .sort(compareAutoGoalCandidates);
  const best = candidates[0];
  if (!best) return {};
  if (best.score < AUTO_GOAL_MIN_CONFIDENCE_SCORE) {
    return {
      diagnostic: autoGoalDiagnostic(
        `Automatic goal binding skipped: best candidate "${best.profile.name}" (${best.profile.id}) scored ${best.score}, below the minimum confidence score ${AUTO_GOAL_MIN_CONFIDENCE_SCORE}. Pass goalId explicitly to bind it.`
      )
    };
  }

  const runnerUp = candidates[1];
  if (runnerUp) {
    const margin = best.score - runnerUp.score;
    if (margin < AUTO_GOAL_MIN_SCORE_MARGIN) {
      return {
        diagnostic: autoGoalDiagnostic(
          `Automatic goal binding skipped as ambiguous: "${best.profile.name}" (${best.profile.id}) scored ${best.score} and "${runnerUp.profile.name}" (${runnerUp.profile.id}) scored ${runnerUp.score}; margin ${margin} is below the required ${AUTO_GOAL_MIN_SCORE_MARGIN}. Pass goalId explicitly to choose one.`
        )
      };
    }
  }
  return { profile: best.profile };
}

export function goalLinkBoostForRecord(
  goal: GoalContext,
  record: {
    sourceKind: RetrievalSourceKind;
    sourceId: UUID;
    resourceKind?: string;
    resourceId?: UUID;
    metadata?: Record<string, unknown>;
  }
): number {
  if (!goal.active || !goal.resourceLinks.length) return 1;
  const metadataKind = typeof record.metadata?.resourceKind === "string" ? record.metadata.resourceKind : undefined;
  const matches = goal.resourceLinks.filter((link) => {
    if (record.resourceKind === link.resourceKind && (record.resourceId ?? record.sourceId) === link.resourceId) return true;
    if (metadataKind === link.resourceKind && (record.resourceId ?? record.sourceId) === link.resourceId) return true;
    return record.sourceKind === link.resourceKind && record.sourceId === link.resourceId;
  });
  return matches.length ? Math.max(...matches.map((link) => link.boost)) : 1;
}

export function createGoalProfile(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  name: string;
  description?: string;
  anchors?: string[];
  sourceWeightOverrides?: Partial<Record<RetrievalSourceKind, number>>;
  toolBoosts?: Record<string, number>;
  skillBoosts?: Record<string, number>;
  status?: GoalStatus;
  sourceReceiptIds?: UUID[];
  metadata?: Record<string, unknown>;
}): { profile: GoalProfile; receipt: ToolCallReceipt } {
  assertGoalWriteAccess(input.dataset, input.workspaceId, input.actorId);
  const name = cleanText(input.name);
  if (!name) throw new Error("Goal name is required.");
  const existing = input.dataset.goalProfiles.find((goal) =>
    goal.workspaceId === input.workspaceId
    && goal.status !== "archived"
    && normalizeLookup(goal.name) === normalizeLookup(name)
    && (input.projectId
      ? goal.scope === "project" && goal.projectId === input.projectId
      : goal.scope === "global")
  );
  if (existing) {
    throw new DuplicateGoalError(existing.id, existing.name, existing.status, existing.updatedAt, existing.scope);
  }
  const now = new Date().toISOString();
  const actor = input.dataset.actors.find((item) => item.workspaceId === input.workspaceId && item.id === input.actorId);
  const workspace = input.dataset.workspaces.find((item) => item.id === input.workspaceId);
  const profile: GoalProfile = {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    ...scoped(input.projectId),
    ownerId: actor?.ownerId ?? workspace?.ownerId ?? input.actorId,
    name,
    description: input.description ?? "",
    anchors: cleanList(input.anchors),
    sourceWeightOverrides: sanitizeWeightMap(input.sourceWeightOverrides),
    toolBoosts: sanitizeBoosts(input.toolBoosts),
    skillBoosts: sanitizeBoosts(input.skillBoosts),
    status: input.status ?? "draft",
    sourceReceiptIds: input.sourceReceiptIds ?? [],
    metadata: input.metadata ? buildSafeEnvelope(input.metadata) : undefined,
    createdAt: now,
    updatedAt: now
  };

  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_create_goal",
    riskLevel: "write",
    status: "planned",
    outputHash: sha256(profile),
    input: {
      name: profile.name,
      status: profile.status,
      anchors: profile.anchors,
      sourceWeightOverrides: profile.sourceWeightOverrides
    }
  });

  return { profile, receipt };
}

export function updateGoalProfile(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  goalId: UUID;
  name?: string;
  description?: string;
  anchors?: string[];
  mergeAnchors?: boolean;
  /** Replace all template-controlled lens maps instead of merging into prior state. */
  replaceConfiguration?: boolean;
  sourceWeightOverrides?: Partial<Record<RetrievalSourceKind, number>>;
  toolBoosts?: Record<string, number>;
  skillBoosts?: Record<string, number>;
  status?: GoalStatus;
  metadata?: Record<string, unknown>;
}): { profile: GoalProfile; receipt: ToolCallReceipt } {
  assertGoalWriteAccess(input.dataset, input.workspaceId, input.actorId);
  const current = resolveGoalProfile(input.dataset, input);
  if (!current) throw new Error(`Unknown goal: ${input.goalId}`);
  const now = new Date().toISOString();
  const nextAnchors = input.anchors === undefined
    ? current.anchors
    : input.mergeAnchors === false
      ? cleanList(input.anchors)
      : cleanList([...current.anchors, ...input.anchors]);
  const profile: GoalProfile = {
    ...current,
    name: cleanText(input.name) ?? current.name,
    description: input.description ?? current.description,
    anchors: nextAnchors,
    sourceWeightOverrides: input.replaceConfiguration
      ? sanitizeWeightMap(input.sourceWeightOverrides)
      : input.sourceWeightOverrides === undefined
      ? current.sourceWeightOverrides
      : sanitizeWeightMap({ ...current.sourceWeightOverrides, ...input.sourceWeightOverrides }),
    toolBoosts: input.replaceConfiguration
      ? sanitizeBoosts(input.toolBoosts)
      : input.toolBoosts === undefined ? current.toolBoosts : sanitizeBoosts({ ...current.toolBoosts, ...input.toolBoosts }),
    skillBoosts: input.replaceConfiguration
      ? sanitizeBoosts(input.skillBoosts)
      : input.skillBoosts === undefined ? current.skillBoosts : sanitizeBoosts({ ...current.skillBoosts, ...input.skillBoosts }),
    status: input.status ?? current.status,
    metadata: input.metadata === undefined ? current.metadata : { ...(current.metadata ?? {}), ...buildSafeEnvelope(input.metadata) },
    updatedAt: now
  };

  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_update_goal",
    riskLevel: "write",
    status: "planned",
    outputHash: sha256(profile),
    input: {
      goalId: current.id,
      name: profile.name,
      status: profile.status,
      anchors: profile.anchors,
      sourceWeightOverrides: profile.sourceWeightOverrides
    }
  });

  return { profile, receipt };
}

export function linkResourceToGoal(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  goalId: UUID;
  resourceKind: string;
  resourceId: UUID;
  boost?: number;
  source?: GoalResourceLinkSource;
  sourceReceiptIds?: UUID[];
  metadata?: Record<string, unknown>;
}): { link: GoalResourceLink; receipt: ToolCallReceipt } {
  assertGoalWriteAccess(input.dataset, input.workspaceId, input.actorId);
  const goal = resolveGoalProfile(input.dataset, input);
  if (!goal) throw new Error(`Unknown goal: ${input.goalId}`);
  assertReadableLinkTarget(input, goal);
  const now = new Date().toISOString();
  const existing = input.dataset.goalResourceLinks.find((link) =>
    link.goalId === goal.id &&
    link.resourceKind === input.resourceKind &&
    link.resourceId === input.resourceId &&
    inScope(link, input.workspaceId, input.projectId)
  );
  const link: GoalResourceLink = {
    id: existing?.id ?? randomUUID(),
    workspaceId: input.workspaceId,
    ...scoped(input.projectId),
    goalId: goal.id,
    resourceKind: input.resourceKind,
    resourceId: input.resourceId,
    boost: clampBoost(input.boost),
    status: "active",
    source: input.source ?? "agent",
    createdBy: input.actorId,
    sourceReceiptIds: input.sourceReceiptIds ?? existing?.sourceReceiptIds ?? [],
    metadata: input.metadata ? buildSafeEnvelope(input.metadata) : existing?.metadata,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now
  };
  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_link_resource_to_goal",
    riskLevel: "write",
    status: "planned",
    outputHash: sha256(link),
    input: {
      goalId: goal.id,
      resourceKind: link.resourceKind,
      resourceId: link.resourceId,
      boost: link.boost
    }
  });
  return { link, receipt };
}

export function unlinkResourceFromGoal(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  goalId: UUID;
  resourceKind: string;
  resourceId: UUID;
}): { link: GoalResourceLink; receipt: ToolCallReceipt } {
  assertGoalWriteAccess(input.dataset, input.workspaceId, input.actorId);
  const goal = resolveGoalProfile(input.dataset, input);
  if (!goal) throw new Error(`Unknown goal: ${input.goalId}`);
  const existing = input.dataset.goalResourceLinks.find((link) =>
    link.goalId === goal.id &&
    link.resourceKind === input.resourceKind &&
    link.resourceId === input.resourceId &&
    link.status === "active" &&
    inScope(link, input.workspaceId, input.projectId)
  );
  if (!existing) throw new Error(`Resource is not linked to goal ${goal.name}: ${input.resourceKind}/${input.resourceId}`);
  const link: GoalResourceLink = {
    ...existing,
    status: "archived",
    updatedAt: new Date().toISOString()
  };
  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_unlink_resource_from_goal",
    riskLevel: "write",
    status: "planned",
    outputHash: sha256(link),
    input: {
      goalId: goal.id,
      resourceKind: link.resourceKind,
      resourceId: link.resourceId
    }
  });
  return { link, receipt };
}
