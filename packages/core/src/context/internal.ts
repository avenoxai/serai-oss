import { sha256 } from "../receipt.js";
import { knobNumber } from "../tuning/accessors.js";
import type { HubTuning } from "../tuning/types.js";
import { UnknownWorkspaceError } from "./scope.js";
import type {
  ContextBundle,
  ContextBundleInput,
  ContextCollectionCount,
  ContextCollectionName,
  ContextCollectionState,
  GoalContext,
  HubDataset,
  Project,
  RetrievalItem,
  SkillForgeCluster,
  Workspace
} from "../types.js";

export type AuthorityStatus = "current" | "superseded";
export type AuthorityAnnotated<T> = T & {
  authorityStatus?: AuthorityStatus;
  authorityLabel?: string;
};

type AuthorityRecord = {
  id: string;
  invalidAt?: string;
  confidence?: number;
  metadata?: Record<string, unknown>;
};

export function annotateAuthority<T extends AuthorityRecord>(
  record: T,
  retiredIds: ReadonlySet<string>,
  now: Date
): AuthorityAnnotated<T> {
  const invalidAt = record.invalidAt ? Date.parse(record.invalidAt) : Number.NaN;
  const superseded = retiredIds.has(record.id) ||
    (!Number.isNaN(invalidAt) && invalidAt <= now.getTime()) ||
    typeof record.metadata?.supersededBy === "string";
  const authorityLabel = typeof record.metadata?.authority === "string" && record.metadata.authority.length > 0
    ? record.metadata.authority
    : undefined;
  return {
    ...record,
    authorityStatus: superseded ? "superseded" : "current",
    ...(authorityLabel ? { authorityLabel } : {})
  };
}

export function appendAuthorityMarker<T extends AuthorityRecord>(
  text: string,
  record: AuthorityAnnotated<T>
): string {
  if (!record.authorityStatus && !record.authorityLabel) return text;
  const authority = record.authorityStatus === "superseded"
    ? "superseded"
    : record.authorityLabel ?? record.authorityStatus;
  const metadataConfidence = record.metadata?.confidence;
  const confidence = typeof record.confidence === "number"
    ? record.confidence
    : typeof metadataConfidence === "number"
      ? metadataConfidence
      : undefined;
  return `${text} [authority: ${authority}]${confidence !== undefined && confidence <= 0.5 ? ` (confidence ${confidence})` : ""}`;
}

export function findWorkspace(dataset: HubDataset, workspaceId: string): Workspace {
  const workspace = dataset.workspaces.find((item) => item.id === workspaceId);
  if (!workspace) {
    throw new UnknownWorkspaceError(
      workspaceId,
      dataset.workspaces.map((item) => item.id)
    );
  }
  return workspace;
}

export function findProject(dataset: HubDataset, workspaceId: string, projectId?: string): Project | undefined {
  if (!projectId) return undefined;
  const project = dataset.projects.find((item) => item.workspaceId === workspaceId && item.id === projectId);
  if (!project) {
    throw new Error(`Unknown project for workspace ${workspaceId}: ${projectId}`);
  }
  return project;
}

export const contextCollectionNames = [
  "contextSources",
  "documents",
  "memories",
  "memoryProviderConnections",
  "memoryOffloadCandidates",
  "goalProfiles",
  "facts",
  "skills",
  "skillForgeClusters",
  "skillImprovements",
  "soulProfiles",
  "soulEvents",
  "seatProfiles",
  "seatProfileEvents",
  "agentRegistrations",
  "mcpConnections",
  "latestVersions",
  "checkpoints",
  "tools",
  "approvals",
  "receipts"
] as const satisfies readonly ContextCollectionName[];

const maxCollectionLimit = 50;

export function clampCollectionLimit(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(maxCollectionLimit, Math.floor(value)));
}

export function resolveContextCollectionLimits(input: Pick<ContextBundleInput, "limit" | "collectionLimits">): Record<ContextCollectionName, number> {
  const defaultLimit = clampCollectionLimit(input.limit, 16);
  const requested = input.collectionLimits ?? {};
  return Object.fromEntries(
    contextCollectionNames.map((name) => [name, clampCollectionLimit(requested[name], defaultLimit)])
  ) as Record<ContextCollectionName, number>;
}

export function limitItems<T>(items: T[], limit: number): T[] {
  return items.slice(0, limit);
}

export interface RetrievalScoreIndex {
  bySourceId: Map<string, number>;
  byDocumentId: Map<string, number>;
  byCollectionName: Map<ContextCollectionName, number>;
}

function retrievalCollectionName(item: RetrievalItem): ContextCollectionName | undefined {
  const explicitName = item.metadata?.contextCollectionName;
  if (typeof explicitName === "string" && contextCollectionNames.includes(explicitName as ContextCollectionName)) {
    return explicitName as ContextCollectionName;
  }

  const resourceKind = item.metadata?.resourceKind;
  if (resourceKind === "context-source") return "contextSources";
  if (resourceKind === "document" || typeof item.metadata?.documentId === "string") return "documents";
  if (resourceKind === "memory") return "memories";
  if (resourceKind === "fact") return "facts";
  if (resourceKind === "receipt") return "receipts";
  if (resourceKind === "mcp-connection") return "mcpConnections";
  if (resourceKind === "tool") return "tools";

  if (item.sourceKind === "memories") return item.scopePath.startsWith("facts/") ? "facts" : "memories";
  if (item.sourceKind === "receipts") return "receipts";
  if (item.sourceKind === "skills") {
    return item.metadata?.kind === "skill-improvement" ? "skillImprovements" : "skills";
  }
  if (item.sourceKind === "tools") {
    return item.scopePath.startsWith("mcp/") ? "mcpConnections" : "tools";
  }
  if (item.scopePath.startsWith("context-sources/")) return "contextSources";
  return undefined;
}

// P1.A1: index the relevance scores the retrieval engine already computed so the
// bundle's bulk collections can be reordered by them before truncation. Scores exist
// only for budget-selected retrieval items; everything else defaults to 0 and keeps
// insertion order via the stable sort in rankByRetrievalScore. Document chunks map
// back to their owning document via metadata.documentId (max chunk score wins).
export function buildRetrievalScoreIndex(items: RetrievalItem[]): RetrievalScoreIndex {
  const bySourceId = new Map<string, number>();
  const byDocumentId = new Map<string, number>();
  const byCollectionName = new Map<ContextCollectionName, number>();
  for (const item of items) {
    if (item.score > (bySourceId.get(item.sourceId) ?? 0)) bySourceId.set(item.sourceId, item.score);
    const documentId = item.metadata?.documentId;
    if (typeof documentId === "string" && item.score > (byDocumentId.get(documentId) ?? 0)) {
      byDocumentId.set(documentId, item.score);
    }
    const collectionName = retrievalCollectionName(item);
    if (collectionName && Number.isFinite(item.score) && item.score > 0) {
      byCollectionName.set(collectionName, (byCollectionName.get(collectionName) ?? 0) + item.score);
    }
  }
  return { bySourceId, byDocumentId, byCollectionName };
}

function distributeIntegerBudget(
  allocations: Record<ContextCollectionName, number>,
  names: ContextCollectionName[],
  budget: number,
  weightOf: (name: ContextCollectionName) => number
): number {
  let remaining = budget;
  let candidates = names.filter((name) => allocations[name] < maxCollectionLimit);

  while (remaining > 0 && candidates.length > 0) {
    const weightTotal = candidates.reduce((sum, name) => sum + weightOf(name), 0);
    if (!(weightTotal > 0)) break;

    const saturated = candidates.filter((name) =>
      remaining * weightOf(name) / weightTotal >= maxCollectionLimit - allocations[name]
    );
    if (saturated.length > 0) {
      for (const name of saturated) {
        const capacity = maxCollectionLimit - allocations[name];
        allocations[name] += capacity;
        remaining -= capacity;
      }
      candidates = candidates.filter((name) => !saturated.includes(name));
      continue;
    }

    const shares = candidates.map((name) => {
      const exact = remaining * weightOf(name) / weightTotal;
      const whole = Math.floor(exact);
      return { name, whole, remainder: exact - whole };
    });
    for (const share of shares) allocations[share.name] += share.whole;
    let roundingUnits = remaining - shares.reduce((sum, share) => sum + share.whole, 0);
    shares.sort((left, right) => right.remainder - left.remainder || left.name.localeCompare(right.name));
    for (const share of shares) {
      if (roundingUnits === 0) break;
      allocations[share.name] += 1;
      roundingUnits -= 1;
    }
    remaining = 0;
  }

  return remaining;
}

/**
 * Allocates the flat collection-limit total using the retrieval mass available before
 * truncation. The bundle call-site should replace `resolveContextCollectionLimits(input)`
 * with `allocateCollectionLimits(input, retrievalScores, input.tuning)` after constructing
 * `retrievalScores`; no other bundle behavior needs to change.
 */
export function allocateCollectionLimits(
  input: Pick<ContextBundleInput, "limit" | "collectionLimits">,
  scoreIndex: RetrievalScoreIndex | undefined,
  tuning?: HubTuning
): Record<ContextCollectionName, number> {
  const flatLimits = resolveContextCollectionLimits(input);
  if (knobNumber("retrieval.collectionBudgetAllocatorEnabled", tuning) <= 0 || !scoreIndex) return flatLimits;

  const scoredNames = contextCollectionNames
    .filter((name) => (scoreIndex.byCollectionName.get(name) ?? 0) > 0)
    .slice()
    .sort((left, right) => left.localeCompare(right));
  if (scoredNames.length === 0) return flatLimits;

  const totalBudget = contextCollectionNames.reduce((sum, name) => sum + flatLimits[name], 0);
  const floorBudget = scoredNames.length * 4;
  // A caller can explicitly request fewer than four items per scored collection. In that
  // impossible constraint set, retain the established flat behavior rather than silently
  // violating either the total or the documented floor.
  if (floorBudget > totalBudget) return flatLimits;

  const allocations = Object.fromEntries(
    contextCollectionNames.map((name) => [name, scoredNames.includes(name) ? 4 : 0])
  ) as Record<ContextCollectionName, number>;
  let remaining = distributeIntegerBudget(
    allocations,
    scoredNames,
    totalBudget - floorBudget,
    (name) => scoreIndex.byCollectionName.get(name) ?? 0
  );

  // If every scored collection reaches the hard ceiling, conservation requires the residual
  // to return to zero-mass collections. Equal weights preserve neutrality; alphabetical order
  // breaks Hamilton-remainder ties deterministically.
  if (remaining > 0) {
    const zeroMassNames = contextCollectionNames
      .filter((name) => (scoreIndex.byCollectionName.get(name) ?? 0) <= 0)
      .slice()
      .sort((left, right) => left.localeCompare(right));
    remaining = distributeIntegerBudget(allocations, zeroMassNames, remaining, () => 1);
  }

  if (remaining !== 0) return flatLimits;
  return allocations;
}

// P1.A1: rank a collection by retrieval relevance before truncation, mirroring the
// skill useCount presort. Deterministic data sort — never an LLM relevance call.
// V8's stable sort preserves insertion order as the tie-break for unscored items.
export function rankByRetrievalScore<T>(items: T[], scoreOf: (item: T) => number): T[] {
  return items.slice().sort((a, b) => scoreOf(b) - scoreOf(a));
}

export function collectionCount<T>(items: T[], returned: T[]): ContextCollectionCount {
  return {
    returned: returned.length,
    total: items.length,
    truncated: returned.length < items.length
  };
}

export function publicGoalContext(goal: GoalContext): GoalContext {
  return {
    ...goal,
    resourceLinks: [],
    linkHash: undefined
  };
}

function collectionIds<T extends { id: string }>(items: T[]): string[] {
  return items.map((item) => item.id);
}

export function collectionState<T extends { id: string }>(
  name: ContextCollectionName,
  allItems: T[],
  returnedItems: T[],
  limit: number
): ContextCollectionState {
  const count = collectionCount(allItems, returnedItems);
  const ids = collectionIds(returnedItems);
  return {
    ids,
    head: sha256({ name, ids, allIds: collectionIds(allItems), count, limit }),
    count,
    limit
  };
}

function latestIso(values: Array<string | undefined>): string | undefined {
  const timestamps = values
    .filter((value): value is string => Boolean(value))
    .map((value) => ({ value, time: Date.parse(value) }))
    .filter((item) => Number.isFinite(item.time))
    .sort((left, right) => right.time - left.time);
  return timestamps[0]?.value;
}

export function freshnessEntry<T extends { id: string }>(
  asOf: string,
  items: T[],
  head: string,
  timestamp: (item: T) => string | undefined
) {
  const latestAt = latestIso(items.map(timestamp));
  const latestMs = latestAt ? Date.parse(latestAt) : undefined;
  const asOfMs = Date.parse(asOf);
  const ageSeconds =
    latestMs !== undefined && Number.isFinite(latestMs) && Number.isFinite(asOfMs)
      ? Math.max(0, Math.floor((asOfMs - latestMs) / 1000))
      : undefined;
  return {
    itemCount: items.length,
    sourceIds: collectionIds(items),
    latestAt,
    ageSeconds,
    head
  };
}

export function jsonBytes(value: unknown): number {
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? 0 : Buffer.byteLength(serialized);
  } catch {
    return 0;
  }
}

export function summarizeSkillForgeCluster(cluster: SkillForgeCluster): ContextBundle["skillForge"]["clusters"][number] {
  return {
    id: cluster.id,
    workflowFingerprint: cluster.workflowFingerprint,
    observationCount: cluster.observationCount,
    sessionCount: cluster.sessionCount,
    recommendedAction: cluster.recommendedAction,
    recommendedSkillId: cluster.recommendedSkillId,
    confidence: cluster.confidence,
    signalKinds: cluster.signalKinds,
    updatedAt: cluster.updatedAt
  };
}

export function uniqueStrings(values: Array<string | undefined>): string[] {
  return Array.from(new Set(values.filter((value): value is string => Boolean(value))));
}

export function composeOperatingBrief(input: {
  operator: import("../types.js").SeatProfileContext;
  soul: import("../types.js").SoulContext;
  actorLabel?: string;
}): string {
  const base =
    "You are operating through Serai as the connected external LLM agent driving this session. Serai does not run its own LLM; it supplies scoped context, mem0-backed memory custody, policy, tool routing, approvals, receipts, versions, and human inspection. Route changes through the hub, record durable outputs, and close meaningful sessions by proposing/updating a skill or recording no_skill_reason.";

  const operatorLine =
    input.operator.profile && input.operator.injection.enabled
      ? `Acting on behalf of crew member ${input.operator.profile.preferredName}${input.operator.profile.handle ? ` (@${input.operator.profile.handle})` : ""}${input.operator.profile.roleSummary ? ` — ${input.operator.profile.roleSummary}` : ""}. Adapt name, tone, and language preferences to operator.profile.`
      : undefined;

  const soulLine =
    input.soul.profile && input.soul.injection.enabled
      ? `Persona overlay: ${input.soul.profile.name} (soul, optional continuity layer).`
      : undefined;

  return [base, operatorLine, soulLine].filter(Boolean).join(" ");
}
