import { resolveActorAccess } from "../access.js";
import { buildAgentFirstContract } from "../agent-first.js";
import { workspaceJevScorerEnabled } from "../modes.js";
import { isRetiredActor } from "../actors.js";
import { buildAgentConnectionContract, buildAgentDirectory, hydrateActorIdentity } from "../agent-connectivity.js";
import { actorSupportsSurface } from "../agent-enrollment.js";
import { buildCoachSuggestions } from "../coach.js";
import {
  applyContextExposurePatch,
  markRendered,
  recordContextExposures,
  type ContextExposureRepository
} from "./exposure.js";
import { listGoalProfilesForScope, resolveGoalContext } from "../goals.js";
import { resolveSessionIntent } from "../session-intent.js";
import {
  buildContextStack,
  listSeatProfileEventsForProfile,
  listSeatProfilesForScope,
  listAgentRegistrationsForScope,
  resolveSeatProfileContext
} from "../crew.js";
import { resolveMemoryProviderContext } from "../mem0.js";
import { resolveActiveMode, SERAI_MODES } from "../modes.js";
import { resolveTestingStage } from "../testing-stage.js";
import { approvalRequiredByDefault } from "../policy.js";
import { retrieveForContext, resolveRetrievalBudget, type RetrievalResult } from "../retrieval.js";
import { collectLiveSupersededIds, isMemoryVersionTemporallySearchable, isTemporallySearchable, resolveAuthorityGates } from "../retrieval/records.js";
import { listRunsFromDataset, listRunEventsFromDataset } from "../run-events.js";
import { sha256 } from "../receipt.js";
import { retainedReceiptSlice } from "../receipt-slice.js";
import { buildContextHydrationDiagnostics } from "../store/hydration.js";
import { knobNumber } from "../tuning/accessors.js";
import {
  findEffectiveResourceMarking,
  isAudienceReadable,
  isShareableResourceKind,
  receiptVisibilityTier,
  redactReceiptForTier,
  resolveResourceViewer
} from "../sharing.js";
import { allowedSkillSupportDirectories } from "../skill-forge/validation.js";
import { planSkillUsageIncrement } from "../skill-forge/usage.js";
import { compareSkillRankingSignals, skillRankingSignals } from "../skill-ranking.js";
import { resolveSkillActivationPolicy } from "../skill-activation-policy.js";
import { resolveSkillAutonomyMode } from "../skill-promotion-policy.js";
import { isResourceVersionReadableByActor, isSkillPrePublicationReadable } from "../skills.js";
import {
  projectSkillForgeClusterForViewer,
  projectSkillImprovementForViewer
} from "../skill-evidence-projection.js";
import { listSoulEventsForProfile, listSoulProfilesForScope, resolveSoulContext } from "../soul.js";
import { buildVersionLedger, latestResourceVersions, listCheckpoints, listResourceVersions } from "../versioning.js";
import { buildWorklogDigest, listWorklogEntries } from "../worklog.js";
import { currentLatencyTracer } from "../latency/index.js";
import { isResourceInScope } from "./scope.js";
import { skillIntentRelevanceScore } from "./skill-hints.js";
import { CORE_TOOL_HINT_REFS, isCoreToolHintRef, listToolsForContext } from "./tools.js";
import { normalizeContextFramePurpose, retrievalSkippedByPurpose, type ContextFramePurpose } from "./purpose.js";
import {
  buildRetrievalScoreIndex,
  clampCollectionLimit,
  collectionCount,
  collectionState,
  composeOperatingBrief,
  findProject,
  findWorkspace,
  freshnessEntry,
  jsonBytes,
  allocateCollectionLimits,
  annotateAuthority,
  limitItems,
  publicGoalContext,
  rankByRetrievalScore,
  resolveContextCollectionLimits,
  summarizeSkillForgeCluster
} from "./internal.js";
import type { BenchTraceCollector } from "../bench-trace/index.js";
import type {
  ActiveRunsSummaryEntry,
  ContextActiveMode,
  ContextActorAccess,
  ContextAgentGuide,
  ContextBundle,
  ContextBundleInput,
  ContextCollectionName,
  ContextDeltaDigest,
  ContextFrameV1,
  ContextFreshnessMap,
  ContextPolicySummary,
  ContextSkillForgePolicy,
  FactRecord,
  GoalContext,
  HubDataset,
  MemoryRecord,
  OpenHandoffSummaryEntry,
  PendingWorkAgeBucket,
  PendingWorkSection,
  ResourceScope,
  RetrievalReceipt,
  RetrievalItem,
  RunStatus,
  ToolCatalogEntry,
  ToolCallReceipt,
  WorkflowTaskStatus
} from "../types.js";

export type SkillUsagePersistence = {
  appendSkillUsage?: (record: HubDataset["skillUsage"][number]) => unknown;
};

export type ContextArtifactPersistence = SkillUsagePersistence & {
  appendRetrievalReceipt?: (record: RetrievalReceipt) => unknown;
  appendContextExposures?: ContextExposureRepository["appendContextExposures"];
  patchContextExposures?: ContextExposureRepository["patchContextExposures"];
};

export type ContextArtifacts = Pick<ContextBundle, "skillUsage" | "retrievalReceipt"> & {
  items?: readonly RetrievalItem[];
};

type ContextBundleInputWithPurpose = ContextBundleInput & {
  framePurpose?: ContextFramePurpose;
};
export const CONTEXT_ACTOR_ACCESS_REQUIRED_MESSAGE =
  "Context bundle requires exactly one authenticated actor with active workspace access.";

/**
 * Project the raw resolveActiveMode view into the compact push-only summary the context surfaces
 * carry. Returns undefined when no mode is set (so callers omit the field entirely and keep
 * mode-less output byte-identical). `expiresAt` is the soonest still-live time-boxed preset expiry
 * — ISO strings sort chronologically, so the lexicographic min is the earliest lapse.
 */
function activeModeSummary(view: ReturnType<typeof resolveActiveMode>): ContextActiveMode | undefined {
  if (!view.mode) return undefined;
  const soonestLiveExpiry = view.presets
    .filter((preset) => !preset.expired && preset.expiresAt)
    .map((preset) => preset.expiresAt as string)
    .sort()[0];
  return {
    name: view.mode,
    scope: view.scope,
    // The context contract is operational guidance, so publish the posture the hook will
    // actually enforce. A lapsed yolo mode remains named for audit/debugging and carries
    // expiredOut=true, but must not still advertise its nominal advisory posture after the
    // gate has reverted to binding defaults.
    enforcement: view.hookEnforcement ?? view.enforcement ?? SERAI_MODES[view.mode].enforcement,
    ...(soonestLiveExpiry ? { expiresAt: soonestLiveExpiry } : {}),
    expiredOut: view.expiredOut
  };
}

type BuildContextBundleOptions = {
  retrieval?: RetrievalResult;
  onRetrieval?: () => void;
  /** Host-owned named resource selection, applied after scoped audience admission. */
  skillResourceId?: string;
};

function retrievalIntentSummary(intent: ReturnType<typeof resolveSessionIntent>): RetrievalResult["summary"]["intent"] {
  if (!intent.active || !intent.hash || !intent.text) return undefined;
  return {
    hash: intent.hash,
    text: intent.text,
    tokensPreview: intent.tokensPreview,
    activeBy: intent.activeBy ?? "argument",
    redacted: intent.redacted
  };
}

function emptyRetrievalForPurpose(
  input: ContextBundleInput,
  purpose: ContextFramePurpose,
  intent: ReturnType<typeof resolveSessionIntent>,
  goal: GoalContext,
  receiptCoverage: ContextBundle["receiptCoverage"],
  now: Date
): RetrievalResult {
  const budget = resolveRetrievalBudget(input);
  const execution = { arm: "in_memory_token_overlap" as const, degraded: false };
  const goalSummary = goal.active && goal.profile ? {
    id: goal.profile.id,
    name: goal.profile.name,
    version: goal.version ?? 1,
    activeBy: goal.activeBy ?? "argument",
    autoBound: goal.autoBound,
    anchorsPreview: goal.anchorsPreview,
    sourceWeightSummary: goal.sourceWeightSummary,
    appliedResourceLinkCount: 0,
    mismatch: goal.mismatch
  } : undefined;
  const receipt: RetrievalReceipt = {
    id: `retrieval_${sha256({ purpose, budget, now: now.toISOString(), itemIds: [] }).slice(0, 24)}`,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope: input.projectId ? "project" : "global",
    actorId: input.actorId,
    surface: input.surface,
    task: input.task,
    taskHint: input.taskHint,
    eventName: input.eventName,
    query: "",
    budget,
    itemIds: [],
    citationIds: [],
    truncated: false,
    cacheStatus: "bypass",
    sourceCounts: {},
    createdAt: now.toISOString(),
    metadata: {
      receiptCoverage,
      execution: execution.arm,
      retrievalExecution: execution,
      degraded: false,
      classifierRule: "frame-purpose-skip",
      exactMatch: false,
      pureSemantic: false,
      droppedRelevantCount: 0,
      framePurpose: purpose
    }
  };

  return {
    items: [],
    citations: [],
    receipt,
    summary: {
      budget,
      classifierRule: "frame-purpose-skip",
      exactMatch: false,
      pureSemantic: false,
      truncated: false,
      droppedRelevantCount: 0,
      execution,
      cacheStatus: "bypass",
      sourceCounts: {},
      receiptCoverage,
      goal: goalSummary,
      intent: retrievalIntentSummary(intent),
      policy: {
        mem0MemoryOnly: true,
        skillsAndToolsStructuredPrimary: true,
        rrfK: knobNumber("retrieval.rrfK", input.tuning),
        cacheTtlSeconds: Math.floor(knobNumber("retrieval.cacheTtlMs", input.tuning) / 1000)
      }
    }
  };
}

const DELTA_DIGEST_LIST_LIMIT = 3;
const ISO_TIMESTAMP_PATTERN = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})?\b/g;
const UUID_LIKE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ACTIVE_DIGEST_RUN_STATUSES: RunStatus[] = ["running", "waiting_approval", "blocked"];

function inDigestScope(item: { workspaceId: string; projectId?: string }, input: Pick<ContextBundleInput, "workspaceId" | "projectId">): boolean {
  if (item.workspaceId !== input.workspaceId) return false;
  if (input.projectId) return !item.projectId || item.projectId === input.projectId;
  return !item.projectId;
}

function timeMs(value: string | undefined): number {
  const parsed = Date.parse(value ?? "");
  return Number.isNaN(parsed) ? 0 : parsed;
}

function newestPinnedLast<T extends { id: string }>(items: T[], timestamp: (item: T) => string | undefined): T[] {
  return items
    .slice()
    .sort((left, right) => timeMs(timestamp(right)) - timeMs(timestamp(left)) || right.id.localeCompare(left.id))
    .slice(0, DELTA_DIGEST_LIST_LIMIT)
    .sort((left, right) => timeMs(timestamp(left)) - timeMs(timestamp(right)) || left.id.localeCompare(right.id));
}

function selectToolsForContextWindow(
  tools: ToolCatalogEntry[],
  limit: number,
  options: {
    scoreOf?: (tool: ToolCatalogEntry) => number;
    reserveCoreToolHints?: boolean;
  } = {}
): ToolCatalogEntry[] {
  const { scoreOf } = options;
  const ranked = scoreOf ? rankByRetrievalScore(tools, scoreOf) : tools;
  const selected = limitItems(ranked, limit);
  if (!scoreOf || !options.reserveCoreToolHints || selected.length >= tools.length || selected.length === 0) return selected;

  const selectedIds = new Set(selected.map((tool) => tool.id));
  const missingCoreTools = CORE_TOOL_HINT_REFS
    .map((ref) => tools.find((tool) => tool.name === ref))
    .filter((tool): tool is ToolCatalogEntry => Boolean(tool && !selectedIds.has(tool.id)));
  if (missingCoreTools.length === 0) return selected;

  const replaceableSlots = selected
    .map((tool, index) => ({ tool, index, score: scoreOf(tool) }))
    .filter(({ tool, score }) => score <= 0 && !isCoreToolHintRef(tool.name))
    .sort((left, right) => right.index - left.index);

  for (const coreTool of missingCoreTools) {
    const slot = replaceableSlots.shift();
    if (!slot) break;
    selected[slot.index] = coreTool;
    selectedIds.add(coreTool.id);
  }

  return selected;
}

function stableDigestString(value: unknown): string {
  // safeBody accepts arbitrarily nested records. Keep the legacy digest bytes and
  // active-path cycle semantics without tying supported depth to the JS call stack.
  // Emit chunks once rather than repeatedly copying every descendant's string.
  type Container = {
    value: object;
    keys: string[] | undefined;
    length: number;
    index: number;
  };
  const activePath = new WeakSet<object>();
  const stack: Container[] = [];
  const chunks: string[] = [];
  let current = value;
  while (true) {
    if (typeof current === "string") chunks.push(current);
    else if (typeof current === "number" || typeof current === "boolean") chunks.push(String(current));
    else if (current !== null && typeof current === "object") {
      if (activePath.has(current)) chunks.push("[Circular]");
      else {
        activePath.add(current);
        const keys = Array.isArray(current) ? undefined : Object.keys(current).sort();
        stack.push({ value: current, keys, length: keys?.length ?? (current as unknown[]).length, index: 0 });
        chunks.push(keys ? "{" : "[");
      }
    }

    // Resume the parent only after the child is complete, preserving getter order
    // and allowing a shared (non-cyclic) object to appear again on another branch.
    let next = false;
    while (stack.length > 0) {
      const parent = stack[stack.length - 1]!;
      if (parent.index === parent.length) {
        chunks.push(parent.keys ? "}" : "]");
        activePath.delete(parent.value);
        stack.pop();
        continue;
      }
      const index = parent.index++;
      if (index > 0) chunks.push(", ");
      if (parent.keys) {
        const key = parent.keys[index]!;
        chunks.push(`${key}: `);
        current = (parent.value as Record<string, unknown>)[key];
      } else {
        // Array.map skips holes; its join still emits their separators.
        current = index in parent.value ? (parent.value as unknown[])[index] : undefined;
      }
      next = true;
      break;
    }
    if (!next) return chunks.join("");
  }
}

function digestPreview(value: unknown, fallback = ""): string {
  const cleaned = stableDigestString(value || fallback)
    .replace(ISO_TIMESTAMP_PATTERN, "[time]")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > 160 ? `${cleaned.slice(0, 157).trimEnd()}...` : cleaned;
}

function compactProjectRetrievalContext(project: { id?: string; name?: string; slug?: string; about?: string } | undefined): string | undefined {
  if (!project) return undefined;
  const slug = project.slug?.trim();
  const retrievableSlug = slug && slug !== project.id && !UUID_LIKE_PATTERN.test(slug) ? slug : undefined;
  const text = [project.name, retrievableSlug, project.about]
    .filter((item): item is string => Boolean(item?.trim()))
    .join(" ");
  const preview = digestPreview(text);
  return preview || undefined;
}

function taskLooksLikeGenericLifecycle(value: string | undefined): boolean {
  const normalized = digestPreview(value).toLowerCase();
  if (!normalized) return false;
  return (
    normalized === "context" ||
    normalized === "workspace context" ||
    /\b(?:hub-bench|bench-l2|context[-\s]?frame|lifecycle|session[-\s]?start)\b/.test(normalized)
  );
}

export function contextInputWithProjectRelevance(input: ContextBundleInput, project: { id?: string; name?: string; slug?: string; about?: string } | undefined): ContextBundleInput {
  if (!taskLooksLikeGenericLifecycle(input.taskHint ?? input.task)) return input;
  const projectContext = compactProjectRetrievalContext(project);
  if (!projectContext) return input;
  const taskHint = [input.taskHint, input.task, projectContext]
    .filter((item): item is string => Boolean(item?.trim()))
    .join("\n");
  return taskHint ? { ...input, taskHint } : input;
}

function receiptDigestPreview(receipt: ToolCallReceipt): string {
  const summary = receipt.safeSummary;
  const parts = [summary?.decision, summary?.argDigest, summary?.resultDigest].filter((item): item is string => Boolean(item));
  return digestPreview(parts.join(" | "), receipt.status);
}

function contractStableProject(project: ContextBundle["project"]): ContextBundle["project"] {
  if (!project) return undefined;
  return {
    id: project.id,
    workspaceId: project.workspaceId,
    ownerId: project.ownerId,
    slug: project.slug,
    name: project.name,
    createdAt: project.createdAt
  };
}

/**
 * A pending question on a task that already settled is unanswerable: nothing downstream of a
 * succeeded/failed/cancelled task consumes the answer, so re-hydrating it into every frame is
 * pure noise (dogfood G049). `blocked` is deliberately NOT here — a task is often blocked
 * *because* its question is still open, and dropping that one would hide live work.
 */
const SETTLED_QUESTION_TASK_STATUSES = new Set<WorkflowTaskStatus>(["succeeded", "failed", "cancelled"]);

function questionAgeBucket(createdAt: string, stopMs: number): ContextDeltaDigest["sinceStop"]["openQuestions"][number]["ageBucket"] {
  const created = timeMs(createdAt);
  if (created >= stopMs) return "earlier this session";
  return stopMs - created <= 7 * 24 * 60 * 60 * 1000 ? "last session" : "older";
}

function buildDeltaDigest(input: {
  dataset: HubDataset;
  contextInput: ContextBundleInput;
  actorId?: string;
  receipts: ToolCallReceipt[];
  memories: MemoryRecord[];
  facts: FactRecord[];
}): ContextDeltaDigest | undefined {
  if (!input.actorId) return undefined;
  const stops = input.dataset.hookEvents
    .filter((event) =>
      event.eventName === "Stop" &&
      event.actorId === input.actorId &&
      event.surface === input.contextInput.surface &&
      inDigestScope(event, input.contextInput)
    )
    .sort((left, right) => timeMs(right.createdAt) - timeMs(left.createdAt) || right.id.localeCompare(left.id));
  const stop = stops[0];
  if (!stop) return undefined;
  const stopMs = timeMs(stop.createdAt);
  const afterStop = (value: string | undefined) => timeMs(value) > stopMs;
  const receiptCandidates = input.receipts.filter((receipt) =>
    receipt.actorId === input.actorId &&
    inDigestScope(receipt, input.contextInput) &&
    afterStop(receipt.completedAt ?? receipt.startedAt)
  );
  const runCandidates = input.dataset.runs.filter((run) =>
    run.actorId === input.actorId &&
    inDigestScope(run, input.contextInput) &&
    (afterStop(run.updatedAt ?? run.startedAt) || ACTIVE_DIGEST_RUN_STATUSES.includes(run.status))
  );
  const runById = new Map(input.dataset.runs.map((run) => [run.id, run]));
  const taskById = new Map((input.dataset.workflowTasks ?? []).map((task) => [task.id, task]));
  const openQuestionCandidates = (input.dataset.delegationMessages ?? []).filter((message) => {
    const run = runById.get(message.runId);
    // Fail open on an unknown task: a task row missing from this dataset slice is not
    // evidence the work settled, so the question still surfaces.
    const task = taskById.get(message.taskId);
    return message.kind === "question" &&
      message.status === "pending" &&
      !(task && SETTLED_QUESTION_TASK_STATUSES.has(task.status)) &&
      inDigestScope(message, input.contextInput) &&
      (message.authorActorId === input.actorId || run?.actorId === input.actorId);
  });

  return {
    sinceStop: {
      receiptCount: receiptCandidates.length,
      headlineReceipts: newestPinnedLast(receiptCandidates, (receipt) => receipt.completedAt ?? receipt.startedAt).map((receipt) => ({
        toolName: receipt.toolName,
        status: receipt.status,
        safeSummaryPreview: receiptDigestPreview(receipt)
      })),
      runs: newestPinnedLast(runCandidates, (run) => run.updatedAt ?? run.startedAt).map((run) => ({
        runId: run.id,
        title: digestPreview(run.title ?? run.task ?? ""),
        status: run.status
      })),
      openQuestions: newestPinnedLast(openQuestionCandidates, (message) => message.createdAt).map((message) => ({
        // The resolvable handle: `hub task messages` needs the message id, and a taskId alone
        // left the agent with nothing to answer (dogfood G049).
        messageId: message.id,
        taskId: message.taskId,
        preview: digestPreview(message.safeBody?.body ?? message.safeBody),
        ageBucket: questionAgeBucket(message.createdAt, stopMs)
      })),
      memoryCount: input.memories.filter((memory) => afterStop(memory.createdAt)).length,
      factCount: input.facts.filter((fact) => afterStop(fact.createdAt)).length
    }
  };
}

type BundleActorResolution = {
  workspace: ReturnType<typeof findWorkspace>;
  project: ReturnType<typeof findProject>;
  hydratedActor: ReturnType<typeof hydrateActorIdentity>;
  actorAccess: ReturnType<typeof resolveActorAccess>;
};

function resolveBundleActor(dataset: HubDataset, input: ContextBundleInput): BundleActorResolution {
  const workspace = findWorkspace(dataset, input.workspaceId);
  const project = findProject(dataset, input.workspaceId, input.projectId);
  const surfaceActors = dataset.actors.filter(
    (item) =>
      item.workspaceId === input.workspaceId &&
      !isRetiredActor(item) &&
      // Match the actor's FULL registered surface set (metadata.surfaces), not just the scalar
      // primary, so session-start --surface claude-code resolves a codex-primary multi-surface
      // actor instead of returning an empty actorId with zero permissions (dogfood F1a).
      actorSupportsSurface(item, input.surface) &&
      (!input.projectId || !item.projectId || item.projectId === input.projectId)
  );
  const actor = input.actorId
    ? dataset.actors.find((item) => item.workspaceId === input.workspaceId && item.id === input.actorId)
    : surfaceActors.length === 1
      ? surfaceActors[0]
      : undefined;
  if (!actor) throw new Error(CONTEXT_ACTOR_ACCESS_REQUIRED_MESSAGE);
  const hydratedActor = hydrateActorIdentity(actor);
  const actorAccess = resolveActorAccess(dataset, input.workspaceId, hydratedActor.id);
  if (!actorAccess.role) throw new Error(CONTEXT_ACTOR_ACCESS_REQUIRED_MESSAGE);
  return { workspace, project, hydratedActor, actorAccess };
}

type BundleAudienceReadable = (
  item: { id: string; workspaceId: string; scope: ResourceScope; projectId?: string },
  kind: Parameters<typeof isAudienceReadable>[0]["resourceKind"],
  resourceId?: string
) => boolean;

function gatherScopedBundleCollections(
  dataset: HubDataset,
  input: ContextBundleInput,
  contextNow: Date,
  audienceReadable: BundleAudienceReadable,
  viewerOwnerId: string | undefined
) {
  const readableInScope = <T extends { id: string; workspaceId: string; scope: ResourceScope; projectId?: string }>(
    item: T,
    kind: Parameters<BundleAudienceReadable>[1]
  ): boolean => isResourceInScope(item, input.workspaceId, input.projectId) && audienceReadable(item, kind);
  const mcpConnections = dataset.mcpConnections.filter((item) => item.enabled && readableInScope(item, "mcp-connection"));
  const contextSources = dataset.contextSources.filter((item) => item.enabled && readableInScope(item, "context-source"));
  const documents = dataset.documents.filter((item) => item.status === "active" && readableInScope(item, "document"));
  const memories = dataset.memories.filter((item) => readableInScope(item, "memory") && isTemporallySearchable(item, contextNow));
  const facts = dataset.facts.filter(
    (item) => readableInScope(item, "fact") && isTemporallySearchable(item, contextNow) && (item.provenance ?? "confirmed") !== "inferred"
  );
  const readableSkills = dataset.skills.filter((item) =>
    readableInScope(item, "skill") &&
    isSkillPrePublicationReadable({ dataset, workspaceId: input.workspaceId, viewerOwnerId, skill: item })
  );
  return { mcpConnections, contextSources, documents, memories, facts, readableSkills };
}

function rankBundleSkills(
  dataset: HubDataset,
  input: ContextBundleInput,
  skills: HubDataset["skills"],
  retrievalScores: ReturnType<typeof buildRetrievalScoreIndex> | undefined,
  intent: ReturnType<typeof resolveSessionIntent>,
  hasRetrievalQueryBasis: boolean,
  asOf: string
): HubDataset["skills"] {
  const skillUsageById = new Map(
    dataset.skillUsage
      .filter((usage) => usage.workspaceId === input.workspaceId)
      .map((usage) => [usage.skillId, usage])
  );
  const rawSkillRelevance = new Map<string, number>();
  let maxSkillRelevance = 0;
  for (const skill of skills) {
    const score = hasRetrievalQueryBasis
      ? Math.max(
          retrievalScores?.bySourceId.get(skill.id) ?? 0,
          intent.active ? skillIntentRelevanceScore(skill, intent.tokens, input.tuning) : 0
        )
      : 1;
    rawSkillRelevance.set(skill.id, score);
    maxSkillRelevance = Math.max(maxSkillRelevance, score);
  }
  const signalsById = new Map(
    skills.map((skill) => {
      const relevanceScore = maxSkillRelevance > 0 ? (rawSkillRelevance.get(skill.id) ?? 0) / maxSkillRelevance : 0;
      return [skill.id, skillRankingSignals({
        skill,
        usage: skillUsageById.get(skill.id),
        relevanceScore,
        tuning: input.tuning,
        now: asOf
      })] as const;
    })
  );
  return skills.slice().sort((left, right) =>
    compareSkillRankingSignals(signalsById.get(left.id)!, signalsById.get(right.id)!)
  );
}

type BundleCollections = Pick<HubDataset,
  | "contextSources"
  | "documents"
  | "memories"
  | "memoryProviderConnections"
  | "memoryOffloadCandidates"
  | "goalProfiles"
  | "facts"
  | "skills"
  | "skillForgeClusters"
  | "skillImprovements"
  | "soulProfiles"
  | "soulEvents"
  | "seatProfiles"
  | "seatProfileEvents"
  | "agentRegistrations"
  | "mcpConnections"
  | "approvals"
  | "receipts"
> & {
  latestVersions: HubDataset["resourceVersions"];
  checkpoints: ReturnType<typeof listCheckpoints>;
  scopedTools: ToolCatalogEntry[];
};

type BundleTruncationInput = {
  dataset: HubDataset;
  input: ContextBundleInput;
  contextNow: Date;
  asOf: string;
  framePurpose: ContextFramePurpose | undefined;
  retrievalScores: ReturnType<typeof buildRetrievalScoreIndex> | undefined;
  supersededMemorySourceIds: ReadonlySet<string>;
  intent: ReturnType<typeof resolveSessionIntent>;
  hasRetrievalQueryBasis: boolean;
  viewer: ReturnType<typeof resolveResourceViewer>;
  scoped: BundleCollections;
};

type BundleTruncation = {
  collectionLimits: ContextBundle["diagnostics"]["collectionLimits"];
  retiredIds: Set<string> | undefined;
  stateDocuments: BundleCollections["documents"];
  returnedContextSources: BundleCollections["contextSources"];
  returnedDocuments: BundleCollections["documents"];
  returnedMemories: BundleCollections["memories"];
  returnedMemoryProviderConnections: BundleCollections["memoryProviderConnections"];
  returnedMemoryOffloadCandidates: BundleCollections["memoryOffloadCandidates"];
  returnedGoalProfiles: BundleCollections["goalProfiles"];
  returnedFacts: BundleCollections["facts"];
  returnedSkills: BundleCollections["skills"];
  returnedSkillForgeClusters: BundleCollections["skillForgeClusters"];
  returnedSkillImprovements: BundleCollections["skillImprovements"];
  returnedSoulProfiles: BundleCollections["soulProfiles"];
  returnedSoulEvents: BundleCollections["soulEvents"];
  returnedSeatProfiles: BundleCollections["seatProfiles"];
  returnedSeatProfileEvents: BundleCollections["seatProfileEvents"];
  returnedAgentRegistrations: BundleCollections["agentRegistrations"];
  returnedMcpConnections: BundleCollections["mcpConnections"];
  returnedApprovals: BundleCollections["approvals"];
  returnedReceipts: BundleCollections["receipts"];
  returnedTools: BundleCollections["scopedTools"];
  projectedSkillForgeClusters: ReturnType<typeof projectSkillForgeClusterForViewer>[];
  projectedSkillImprovements: ReturnType<typeof projectSkillImprovementForViewer>[];
  returnedSkillUsage: ContextBundle["skillUsage"];
  versionLedger: ContextBundle["versionLedger"];
};

/** Reuse the scoped retrieval admission decision; an unreadable superseder cannot retire a row. */
function supersededMemorySourceIds(retrieval: RetrievalResult, input: ContextBundleInput): Set<string> {
  const ids = new Set<string>();
  if (knobNumber("retrieval.explicitSupersessionDropEnabled", input.tuning) <= 0) return ids;
  const selection = retrieval.receipt.metadata?.admissionSelection;
  if (!selection || typeof selection !== "object" || !("explicitSupersessionDrop" in selection) ||
      selection.explicitSupersessionDrop !== true || !("drops" in selection) || !Array.isArray(selection.drops)) return ids;
  for (const drop of selection.drops) {
    if (drop && typeof drop === "object" && drop.sourceKind === "memories" &&
        drop.dropReason === "explicitly-superseded" && typeof drop.sourceId === "string") ids.add(drop.sourceId);
  }
  return ids;
}

/** Rank, cap, and project scoped collections without changing the dataset. */
function truncateBundleCollections(phase: BundleTruncationInput): BundleTruncation {
  const { dataset, input, contextNow, asOf, framePurpose, retrievalScores, intent, hasRetrievalQueryBasis, viewer } = phase;
  const {
    contextSources, documents, memories, memoryProviderConnections,
    memoryOffloadCandidates, goalProfiles, facts, skills,
    skillForgeClusters, skillImprovements, soulProfiles, soulEvents,
    seatProfiles, seatProfileEvents, agentRegistrations, mcpConnections,
    latestVersions, checkpoints, scopedTools, approvals,
    receipts,
  } = phase.scoped;
  // Truncation-phase limits: identical to `fetchLimits` while the allocator knob
  // is off (allocateCollectionLimits returns the flat limits), mass-weighted
  // per-collection budgets when it is on.
  const collectionLimits = allocateCollectionLimits(input, retrievalScores, input.tuning);
  const authorityAnnotationEnabled = resolveAuthorityGates(input.tuning).annotation;
  const retiredIds = authorityAnnotationEnabled ? collectLiveSupersededIds(dataset, contextNow) : undefined;
  const withAuthority = <T extends { id: string; invalidAt?: string; confidence?: number; metadata?: Record<string, unknown> }>(item: T) =>
    retiredIds ? annotateAuthority(item, retiredIds, contextNow) : item;
  const bySourceRelevance = <T extends { id: string }>(items: T[]): T[] =>
    retrievalScores ? rankByRetrievalScore(items, (item) => retrievalScores.bySourceId.get(item.id) ?? 0) : items;
  const byDocumentRelevance = <T extends { id: string; path: string }>(items: T[]): T[] =>
    retrievalScores
      ? items.slice().sort((left, right) =>
          (retrievalScores.byDocumentId.get(right.id) ?? 0) - (retrievalScores.byDocumentId.get(left.id) ?? 0) ||
          left.path.localeCompare(right.path) ||
          left.id.localeCompare(right.id)
        )
      : items;

  const returnedContextSources = limitItems(bySourceRelevance(contextSources), collectionLimits.contextSources);
  const stateDocuments = byDocumentRelevance(documents);
  const returnedDocuments = limitItems(
    stateDocuments,
    collectionLimits.documents
  ).map(withAuthority);
  // A second projection must not resurrect evidence the same compile explicitly retired.
  // Filter BEFORE the cap so retired rows cannot consume the current collection's slots.
  // Zero-evidence and budget exclusions do not apply here: include[] remains an explicit read.
  const returnedMemories = limitItems(bySourceRelevance(memories.filter((item) =>
    !phase.supersededMemorySourceIds.has(item.id))), collectionLimits.memories).map(withAuthority);
  const returnedMemoryProviderConnections = limitItems(memoryProviderConnections, collectionLimits.memoryProviderConnections);
  const returnedMemoryOffloadCandidates = limitItems(memoryOffloadCandidates, collectionLimits.memoryOffloadCandidates);
  const returnedGoalProfiles = limitItems(goalProfiles, collectionLimits.goalProfiles);
  const returnedFacts = limitItems(bySourceRelevance(facts.filter((item) =>
    !phase.supersededMemorySourceIds.has(item.id))), collectionLimits.facts).map(withAuthority);
  // R-1: rank skills before truncation with a single deterministic scorer. The
  // retrieval score is folded here, not as a second bySourceRelevance pass, so
  // effectiveness remains a multiplicative gate and importance cannot lift a
  // hard-deranked skill.
  const rankedSkills = rankBundleSkills(
    dataset,
    input,
    skills,
    retrievalScores,
    intent,
    hasRetrievalQueryBasis,
    asOf
  );
  const returnedSkills = limitItems(rankedSkills, collectionLimits.skills);
  const returnedSkillForgeClusters = limitItems(skillForgeClusters, collectionLimits.skillForgeClusters);
  const returnedSkillImprovements = limitItems(skillImprovements, collectionLimits.skillImprovements);
  const skillEvidenceViewer = {
    role: viewer.role,
    actorIds: viewer.ownerId
      ? dataset.actors
          .filter((candidate) => candidate.workspaceId === input.workspaceId && candidate.ownerId === viewer.ownerId)
          .map((candidate) => candidate.id)
      : []
  };
  const projectedSkillForgeClusters = returnedSkillForgeClusters.map((cluster) =>
    projectSkillForgeClusterForViewer(cluster, skillEvidenceViewer)
  );
  const skillForgeClusterById = new Map(returnedSkillForgeClusters.map((cluster) => [cluster.id, cluster]));
  const projectedSkillImprovements = returnedSkillImprovements.map((improvement) =>
    projectSkillImprovementForViewer(
      improvement,
      skillEvidenceViewer,
      improvement.clusterId ? skillForgeClusterById.get(improvement.clusterId) : undefined
    )
  );
  const returnedSkillUsage = planSkillUsageIncrement({
    dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    skillIds: returnedSkills.map((skill) => skill.id),
    counter: "view",
    now: asOf
  });
  const returnedSoulProfiles = limitItems(soulProfiles, collectionLimits.soulProfiles);
  const returnedSoulEvents = limitItems(soulEvents, collectionLimits.soulEvents);
  const returnedSeatProfiles = limitItems(seatProfiles, collectionLimits.seatProfiles);
  const returnedSeatProfileEvents = limitItems(seatProfileEvents, collectionLimits.seatProfileEvents);
  const returnedAgentRegistrations = limitItems(agentRegistrations, collectionLimits.agentRegistrations);
  const returnedMcpConnections = limitItems(bySourceRelevance(mcpConnections), collectionLimits.mcpConnections);
  const returnedTools = selectToolsForContextWindow(
    scopedTools,
    collectionLimits.tools,
    {
      scoreOf: retrievalScores ? (tool) => retrievalScores.bySourceId.get(tool.id) ?? 0 : undefined,
      reserveCoreToolHints: framePurpose === undefined || framePurpose === "boot"
    }
  );
  const returnedApprovals = limitItems(approvals, collectionLimits.approvals);
  const returnedReceipts = limitItems(bySourceRelevance(receipts), collectionLimits.receipts).map((receipt) => {
    // Receipts are never auto-marked, so unmarked receipts keep full visibility
    // (legacy behavior). An explicit seat-scoped marking applies the 3-tier model:
    // same seat → raw-io, shared → summary, otherwise → envelope. "Unmarked" must be
    // provable: when the snapshot's markings cannot rule out a missing one, the owner-only
    // UNKNOWN marking applies instead of full visibility.
    const marking = findEffectiveResourceMarking(
      dataset,
      { workspaceId: receipt.workspaceId, projectId: receipt.projectId, createdAt: receipt.startedAt },
      "receipt",
      receipt.id
    );
    if (!marking) return receipt;
    const tier = receiptVisibilityTier({ marking, viewer, grants: dataset.resourceShareGrants });
    return tier === "raw-io" ? receipt : (redactReceiptForTier(receipt, tier) as ToolCallReceipt);
  });
  const versionLedgerBase = buildVersionLedger(
    dataset,
    input.workspaceId,
    input.projectId,
    Math.max(collectionLimits.latestVersions, collectionLimits.checkpoints)
  );
  const versionLedger = {
    ...versionLedgerBase,
    latestVersions: limitItems(bySourceRelevance(latestVersions), collectionLimits.latestVersions),
    checkpoints: limitItems(checkpoints, collectionLimits.checkpoints),
    policy: {
      ...versionLedgerBase.policy,
      maxContextVersions: Math.max(collectionLimits.latestVersions, collectionLimits.checkpoints)
    }
  };
  return {
    collectionLimits, retiredIds, stateDocuments, returnedContextSources,
    returnedDocuments, returnedMemories, returnedMemoryProviderConnections, returnedMemoryOffloadCandidates,
    returnedGoalProfiles, returnedFacts, returnedSkills, returnedSkillForgeClusters,
    returnedSkillImprovements, returnedSoulProfiles, returnedSoulEvents, returnedSeatProfiles,
    returnedSeatProfileEvents, returnedAgentRegistrations, returnedMcpConnections, returnedApprovals,
    returnedReceipts, returnedTools, projectedSkillForgeClusters, projectedSkillImprovements,
    returnedSkillUsage, versionLedger,
  };
}

type BundleFreshness = {
  counts: ContextBundle["diagnostics"]["counts"];
  hydration: ContextBundle["diagnostics"]["hydration"];
  receiptLedgerHead: ContextBundle["receiptLedgerHead"];
  resourceVersionHeads: ContextBundle["resourceVersionHeads"];
  collections: ContextBundle["state"]["collections"];
  freshness: ContextFreshnessMap;
};

type BundleFreshnessInput = {
  dataset: HubDataset;
  scoped: BundleCollections;
  truncated: BundleTruncation;
  asOf: string;
  retrieval: RetrievalResult;
};

/** Derive counts, heads, freshness, and hydration diagnostics without changing the dataset. */
function buildBundleFreshnessAndHydration(phase: BundleFreshnessInput): BundleFreshness {
  const { dataset, asOf, retrieval } = phase;
  const {
    contextSources, documents, memories, memoryProviderConnections,
    memoryOffloadCandidates, goalProfiles, facts, skills,
    skillForgeClusters, skillImprovements, soulProfiles, soulEvents,
    seatProfiles, seatProfileEvents, agentRegistrations, mcpConnections,
    latestVersions, checkpoints, scopedTools, approvals,
    receipts,
  } = phase.scoped;
  const {
    collectionLimits, stateDocuments, returnedContextSources, returnedDocuments,
    returnedMemories, returnedMemoryProviderConnections, returnedMemoryOffloadCandidates, returnedGoalProfiles,
    returnedFacts, returnedSkills, returnedSkillForgeClusters, returnedSkillImprovements,
    returnedSoulProfiles, returnedSoulEvents, returnedSeatProfiles, returnedSeatProfileEvents,
    returnedAgentRegistrations, returnedMcpConnections, returnedApprovals, returnedReceipts,
    returnedTools, versionLedger,
  } = phase.truncated;
  const counts = {
    contextSources: collectionCount(contextSources, returnedContextSources),
    documents: collectionCount(documents, returnedDocuments),
    memories: collectionCount(memories, returnedMemories),
    memoryProviderConnections: collectionCount(memoryProviderConnections, returnedMemoryProviderConnections),
    memoryOffloadCandidates: collectionCount(memoryOffloadCandidates, returnedMemoryOffloadCandidates),
    goalProfiles: collectionCount(goalProfiles, returnedGoalProfiles),
    facts: collectionCount(facts, returnedFacts),
    skills: collectionCount(skills, returnedSkills),
    skillForgeClusters: collectionCount(skillForgeClusters, returnedSkillForgeClusters),
    skillImprovements: collectionCount(skillImprovements, returnedSkillImprovements),
    soulProfiles: collectionCount(soulProfiles, returnedSoulProfiles),
    soulEvents: collectionCount(soulEvents, returnedSoulEvents),
    seatProfiles: collectionCount(seatProfiles, returnedSeatProfiles),
    seatProfileEvents: collectionCount(seatProfileEvents, returnedSeatProfileEvents),
    agentRegistrations: collectionCount(agentRegistrations, returnedAgentRegistrations),
    mcpConnections: collectionCount(mcpConnections, returnedMcpConnections),
    latestVersions: collectionCount(latestVersions, versionLedger.latestVersions),
    checkpoints: collectionCount(checkpoints, versionLedger.checkpoints),
    tools: collectionCount(scopedTools, returnedTools),
    approvals: collectionCount(approvals, returnedApprovals),
    receipts: collectionCount(receipts, returnedReceipts)
  };
  const hydration = buildContextHydrationDiagnostics(dataset, counts, asOf);
  const receiptLedgerHead = receipts
    .slice()
    .reverse()
    .find((receipt) => receipt.receiptHash)?.receiptHash;
  const resourceVersionHeads = Object.fromEntries(
    latestVersions.map((version) => [`${version.resourceKind}:${version.resourceId}`, version.contentHash])
  );
  const collections = {
    contextSources: collectionState("contextSources", contextSources, returnedContextSources, collectionLimits.contextSources),
    documents: collectionState("documents", stateDocuments, returnedDocuments, collectionLimits.documents),
    memories: collectionState("memories", memories, returnedMemories, collectionLimits.memories),
    memoryProviderConnections: collectionState(
      "memoryProviderConnections",
      memoryProviderConnections,
      returnedMemoryProviderConnections,
      collectionLimits.memoryProviderConnections
    ),
    memoryOffloadCandidates: collectionState(
      "memoryOffloadCandidates",
      memoryOffloadCandidates,
      returnedMemoryOffloadCandidates,
      collectionLimits.memoryOffloadCandidates
    ),
    goalProfiles: collectionState("goalProfiles", goalProfiles, returnedGoalProfiles, collectionLimits.goalProfiles),
    facts: collectionState("facts", facts, returnedFacts, collectionLimits.facts),
    skills: collectionState("skills", skills, returnedSkills, collectionLimits.skills),
    skillForgeClusters: collectionState("skillForgeClusters", skillForgeClusters, returnedSkillForgeClusters, collectionLimits.skillForgeClusters),
    skillImprovements: collectionState("skillImprovements", skillImprovements, returnedSkillImprovements, collectionLimits.skillImprovements),
    soulProfiles: collectionState("soulProfiles", soulProfiles, returnedSoulProfiles, collectionLimits.soulProfiles),
    soulEvents: collectionState("soulEvents", soulEvents, returnedSoulEvents, collectionLimits.soulEvents),
    seatProfiles: collectionState("seatProfiles", seatProfiles, returnedSeatProfiles, collectionLimits.seatProfiles),
    seatProfileEvents: collectionState("seatProfileEvents", seatProfileEvents, returnedSeatProfileEvents, collectionLimits.seatProfileEvents),
    agentRegistrations: collectionState("agentRegistrations", agentRegistrations, returnedAgentRegistrations, collectionLimits.agentRegistrations),
    mcpConnections: collectionState("mcpConnections", mcpConnections, returnedMcpConnections, collectionLimits.mcpConnections),
    latestVersions: collectionState("latestVersions", latestVersions, versionLedger.latestVersions, collectionLimits.latestVersions),
    checkpoints: collectionState("checkpoints", checkpoints, versionLedger.checkpoints, collectionLimits.checkpoints),
    tools: collectionState("tools", scopedTools, returnedTools, collectionLimits.tools),
    approvals: collectionState("approvals", approvals, returnedApprovals, collectionLimits.approvals),
    receipts: collectionState("receipts", receipts, returnedReceipts, collectionLimits.receipts)
  };
  const freshness: ContextFreshnessMap = {
    contextSources: freshnessEntry(asOf, contextSources, collections.contextSources.head, (item) => item.lastIndexedAt),
    documents: freshnessEntry(asOf, stateDocuments, collections.documents.head, (item) => item.lastIndexedAt ?? item.updatedAt ?? item.createdAt),
    memories: freshnessEntry(asOf, memories, collections.memories.head, (item) => item.validAt ?? item.createdAt),
    memoryProviderConnections: freshnessEntry(
      asOf,
      memoryProviderConnections,
      collections.memoryProviderConnections.head,
      (item) => item.lastSyncedAt ?? item.updatedAt ?? item.createdAt
    ),
    memoryOffloadCandidates: freshnessEntry(
      asOf,
      memoryOffloadCandidates,
      collections.memoryOffloadCandidates.head,
      (item) => item.createdAt
    ),
    goalProfiles: freshnessEntry(asOf, goalProfiles, collections.goalProfiles.head, (item) => item.updatedAt ?? item.createdAt),
    facts: freshnessEntry(asOf, facts, collections.facts.head, (item) => item.validAt ?? item.createdAt),
    skills: freshnessEntry(asOf, skills, collections.skills.head, (item) => item.updatedAt ?? item.createdAt),
    skillForgeClusters: freshnessEntry(asOf, skillForgeClusters, collections.skillForgeClusters.head, (item) => item.updatedAt),
    skillImprovements: freshnessEntry(asOf, skillImprovements, collections.skillImprovements.head, (item) => item.updatedAt),
    soulProfiles: freshnessEntry(asOf, soulProfiles, collections.soulProfiles.head, (item) => item.updatedAt ?? item.createdAt),
    soulEvents: freshnessEntry(asOf, soulEvents, collections.soulEvents.head, (item) => item.createdAt),
    seatProfiles: freshnessEntry(asOf, seatProfiles, collections.seatProfiles.head, (item) => item.updatedAt ?? item.createdAt),
    seatProfileEvents: freshnessEntry(asOf, seatProfileEvents, collections.seatProfileEvents.head, (item) => item.createdAt),
    agentRegistrations: freshnessEntry(asOf, agentRegistrations, collections.agentRegistrations.head, (item) => item.boundAt),
    mcpConnections: freshnessEntry(asOf, mcpConnections, collections.mcpConnections.head, (item) => item.createdAt),
    latestVersions: freshnessEntry(asOf, latestVersions, collections.latestVersions.head, (item) => item.createdAt),
    checkpoints: freshnessEntry(asOf, checkpoints, collections.checkpoints.head, (item) => item.createdAt),
    tools: freshnessEntry(asOf, scopedTools, collections.tools.head, () => undefined),
    approvals: freshnessEntry(asOf, approvals, collections.approvals.head, (item) => item.consumedAt ?? item.decidedAt ?? item.requestedAt),
    receipts: freshnessEntry(
      asOf,
      receipts,
      collections.receipts.head,
      (item) => {
        const r = item as ToolCallReceipt & { completedAt?: string; createdAt?: string };
        return r.completedAt ?? r.createdAt ?? r.startedAt;
      }
    ),
    retrieval: freshnessEntry(
      asOf,
      retrieval.items,
      sha256({ itemIds: retrieval.items.map((item) => item.id), citationIds: retrieval.citations.map((item) => item.id), budget: retrieval.summary.budget }),
      () => retrieval.receipt.createdAt
    )
  };
  return { counts, hydration, receiptLedgerHead, resourceVersionHeads, collections, freshness };
}

type BundleContractInput = BundleActorResolution & {
  dataset: HubDataset;
  input: ContextBundleInput;
  limit: number;
  asOf: string;
  activeModeView: ReturnType<typeof resolveActiveMode>;
  agentFirst: ContextBundle["agentFirst"];
  goal: ContextBundle["goal"];
  intent: ContextBundle["intent"];
  retrieval: RetrievalResult;
  receiptSlice: ReturnType<typeof retainedReceiptSlice>;
  deltaDigest: ContextBundle["deltaDigest"];
  worklogEntries: ReturnType<typeof listWorklogEntries>;
  coachSuggestions: ContextBundle["coachSuggestions"];
  memoryProvider: ContextBundle["memoryProvider"];
  soul: ContextBundle["soul"];
  operator: ContextBundle["operator"];
  contextStack: ContextBundle["contextStack"];
  scoped: BundleCollections;
  truncated: BundleTruncation;
  freshnessPhase: BundleFreshness;
};

type BundleContract = Pick<ContextBundle,
  | "agentGuide" | "policy" | "skillForge" | "agentDirectory" | "connectionContract"
  | "operatingBrief" | "contractHash" | "contract" | "stateHash" | "livenessHash"
  | "state" | "contextSnapshotId" | "contextRenderId"
> & {
  actorAccessSummary: ContextActorAccess;
  testingStage: ContextBundle["testingStage"];
  payloadBytes: ContextBundle["diagnostics"]["payloadBytes"];
};

/** Assemble the contract, stable hashes, state, and byte diagnostics from resolved phases. */
function buildBundleContract(phase: BundleContractInput): BundleContract {
  const {
    dataset, input, limit, asOf,
    activeModeView, workspace, project, hydratedActor,
    actorAccess, agentFirst, goal, intent,
    retrieval, receiptSlice, deltaDigest, worklogEntries,
    coachSuggestions, memoryProvider, soul, operator,
    contextStack,
  } = phase;
  const {
    contextSources, memories, goalProfiles,
    facts, skills, skillImprovements, soulProfiles,
    seatProfiles, mcpConnections, scopedTools, approvals,
  } = phase.scoped;
  const {
    collectionLimits, stateDocuments, returnedContextSources, returnedDocuments,
    returnedMemories, returnedGoalProfiles, returnedFacts, returnedSkills,
    returnedMcpConnections, returnedApprovals, returnedReceipts, returnedTools,
    projectedSkillForgeClusters, projectedSkillImprovements, versionLedger,
  } = phase.truncated;
  const { receiptLedgerHead, resourceVersionHeads, collections, freshness } = phase.freshnessPhase;
  const actorAccessSummary: ContextActorAccess = {
    userId: actorAccess.userId,
    role: actorAccess.role,
    permissions: actorAccess.permissions,
    canRegisterMcp: actorAccess.canRegisterMcp,
    canEnableConnectors: actorAccess.canEnableConnectors,
    canAddSkills: actorAccess.canAddSkills,
    note: actorAccess.note
  };
  const agentGuide: ContextAgentGuide = {
    firstActions: [
      "Treat yourself, the connected external LLM agent, as the driver; Serai is the state, policy, tool, receipt, and memory control plane.",
      "Read contract.summary before deciding how to mutate hub resources; it is the execution boundary for every surface.",
      "Read context.contract first; refresh context.state when receipts, approvals, versions, or retrieval freshness matter.",
      "Ensure memoryProvider.provider is bootstrapped; if mem0 status is missing, run the agent bootstrap command and store the API key only as a hub credential reference.",
      "Before normal task work, scan the current repo/vault/system context for durable safe memories; hydrate memory-provider context before offloading candidates.",
      "Apply Soul persona context only when soul.injection.enabled is true; it shapes style and continuity, not facts or permissions.",
      "Read operator.profile when present: this names the crew member you are operating for. Adapt name, tone, and language; never let it override system, safety, approval, factual memory, or skill rules.",
      "Inspect contextStack to debug why your tone or scope landed where it did; it lists the active layers from workspace down to the current task.",
      "Run a pre-tool hook before meaningful tool calls.",
      "Record post-tool receipts for useful outputs.",
      "Close with a stop hook and a skill candidate/update or no_skill_reason."
    ],
    toolNameRule: "Prefer canonical tool names from tools[].name. The hub also accepts common aliases such as MCP snake_case names and provider slugs.",
    contextLimitRule: `Collections default to ${limit} items and can be capped independently; check diagnostics.collectionLimits and diagnostics.counts before assuming a resource does not exist.`
  };
  const activeMode = activeModeSummary(activeModeView);
  // Internal-testing stage rides the SAME governing harness profile resolveActiveMode already
  // resolved — no second dataset traversal — so every session-start surface renders one briefing
  // from one decision. Off resolves to undefined and the field drops out of the bundle entirely.
  const testingStageConfig = resolveTestingStage({
    profile: activeModeView.harnessProfile,
    // A context frame has no authoritative session activity projection. Boot at zero
    // pressure; hook-scoped renderers recompute from the live session snapshot.
    activity: { governedToolCallCount: 0, writeRiskReceiptCount: 0 }
  });
  const testingStage = testingStageConfig.enabled ? testingStageConfig : undefined;
  const policy: ContextPolicySummary = {
    defaultApprovalRisks: Object.entries(approvalRequiredByDefault)
      .filter(([, gated]) => gated)
      .map(([risk]) => risk as ContextPolicySummary["defaultApprovalRisks"][number]),
    seatModel: ["owner", "admin", "editor", "operator", "viewer"],
    memoryRule: "Memory stores durable facts and preferences. MVP recall is delegated to mem0 through a hub-owned credential reference. Workflow state, pending approvals, and receipts stay separate.",
    soulRule:
      "Soul profiles are optional user-controlled persona continuity. They can transfer tone and working style across agents, but never override system instructions, factual memory, skills, approvals, or safety policy.",
    crewRule:
      "Seat profiles describe the human you are operating for via an AgentRegistration binding. Adapt name, tone, and language preferences from operator.profile. They inherit seat-role permissions and never override system, safety, approval, factual memory, or skill instructions.",
    receiptRule: "Every meaningful tool call should have a receipt before it becomes trusted shared context. Session closeout must include a skill candidate/update or no_skill_reason.",
    ...(activeMode ? { activeMode } : {})
  };
  const skillActivationPolicy = resolveSkillActivationPolicy(dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface
  });
  const skillAutonomyMode = resolveSkillAutonomyMode(dataset, input.workspaceId);
  const skillForgePolicy: ContextSkillForgePolicy = {
    closeoutRequired: true,
    preferLoadedSkillUpdate: true,
    preferUmbrellaSkills: true,
    supportFileDirectories: [...allowedSkillSupportDirectories],
    activationMode: skillActivationPolicy.mode,
    agentAutonomousActivation: skillAutonomyMode === "auto_bounded",
    humanApprovalRequired: skillAutonomyMode !== "auto_bounded",
    noSkillReasonRequired: true,
    activationPolicyReason: skillActivationPolicy.reason
  };
  const skillForge = {
    ...skillForgePolicy,
    clusters: projectedSkillForgeClusters.map(summarizeSkillForgeCluster)
  };
  const agentDirectory = buildAgentDirectory(dataset, input.workspaceId, input.projectId);
  const connectionContract = buildAgentConnectionContract({ actor: hydratedActor, surface: input.surface });
  const operatingBrief = composeOperatingBrief({ operator, soul, actorLabel: hydratedActor?.label });
  const contractCore = {
    version: "context-contract.v1" as const,
    scope: {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: hydratedActor?.id ?? input.actorId,
      surface: input.surface,
      lifecycle: input.lifecycle
    },
    workspace,
    project: contractStableProject(project),
    actor: hydratedActor,
    agentDirectory,
    connectionContract,
    agentFirst,
    surface: input.surface,
    operatingBrief,
    actorAccess: actorAccessSummary,
    agentGuide,
    policy,
    skillForge: skillForgePolicy,
    lazyHydration: {
      // P2.R5: point modern agents at the lean frame (consistent with routeRules.context).
      primary: "hub_get_context_frame" as const,
      routes: {
        agentFirst: "hub_get_agent_first_contract",
        connection: "hub_identify_agent",
        soul: "hub_get_soul_context",
        operator: "hub_resolve_crew_context",
        tools: "hub_list_tools",
        memoryProvider: "hub_get_memory_provider",
        versions: "hub_list_versions",
        documents: "hub_search_documents"
      }
    }
  };
  const contractHash = sha256(contractCore);
  const contract = {
    ...contractCore,
    contractHash,
    etag: `"${contractHash}"`,
    cache: {
      cacheable: true as const,
      vary: ["workspaceId", "projectId", "actorId", "surface", "lifecycle"],
      invalidatesOn: ["agent identity", "surface defaults", "seat profile", "Soul profile", "policy prose", "guide prose", "skill-forge policy"]
    }
  };
  const stateHashInput = {
    version: "context-state.v1" as const,
    scope: {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: hydratedActor?.id ?? input.actorId,
      surface: input.surface,
      goalId: goal.profile?.id,
      // D4: normalized intent hash lives on STATE scope (never the contract), mirroring goalId.
      // This object is reused as the surfaced state.scope below, so one edit feeds hash + scope.
      intentHash: intent.hash,
      task: input.task
    },
    receiptLedgerHead,
    receiptCoverage: receiptSlice.coverage,
    resourceVersionHeads,
    collectionLimits,
    collections,
    retrieval: {
      itemIds: retrieval.items.map((item) => item.id),
      citationIds: retrieval.citations.map((item) => item.id),
      budget: retrieval.summary.budget,
      sourceCounts: retrieval.summary.sourceCounts,
      goal: retrieval.summary.goal,
      intent: retrieval.summary.intent,
      truncated: retrieval.summary.truncated
    },
    deltaDigest,
    worklogEntryIds: worklogEntries.map((entry) => entry.id),
    coachSuggestionKeys: coachSuggestions.map((suggestion) => suggestion.suggestionKey)
  };
  const stateHash = sha256(stateHashInput);
  // Loop 5 / ctx·A5: durable liveness hash — the stable spine that flips ONLY on a real
  // durable-head change (versioned resources + full collection membership + durable scope),
  // never on retrieval ranking, collection limits, task, intent, delta, or coach churn.
  // UserPromptSubmit compares THIS (not stateHash) so the re-anchor advisory fires only when
  // the underlying hub state actually changed.
  const durableIds = (items: Array<{ id: string }>): string[] => items.map((item) => item.id).sort();
  const livenessHash = sha256({
    version: "context-liveness.v1" as const,
    scope: {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: hydratedActor?.id ?? input.actorId,
      surface: input.surface
    },
    resourceVersionHeads,
    durableHeads: {
      contextSources: durableIds(contextSources),
      documents: durableIds(stateDocuments),
      memories: durableIds(memories),
      facts: durableIds(facts),
      skills: durableIds(skills),
      goalProfiles: durableIds(goalProfiles),
      skillImprovements: durableIds(skillImprovements),
      soulProfiles: durableIds(soulProfiles),
      seatProfiles: durableIds(seatProfiles),
      mcpConnections: durableIds(mcpConnections),
      tools: durableIds(scopedTools),
      approvals: durableIds(approvals),
      worklogEntries: durableIds(worklogEntries)
    }
  });
  const state = {
    version: "context-state.v1" as const,
    stateHash,
    asOf,
    scope: stateHashInput.scope,
    receiptLedgerHead,
    receiptCoverage: receiptSlice.coverage,
    resourceVersionHeads,
    retrievalReceiptId: retrieval.receipt.id,
    collectionLimits: {
      defaultLimit: clampCollectionLimit(limit, 16),
      collections: collectionLimits
    },
    collections,
    freshness,
    retrieval: retrieval.summary
  };
  const contextSnapshotId = sha256({ contractHash, stateHash });
  const contextRenderId = sha256({ contextSnapshotId, asOf, retrievalReceiptId: retrieval.receipt.id });
  const payloadBytes = {
    contract: jsonBytes(contract),
    state: jsonBytes(state),
    legacy: jsonBytes({
      contextSources: returnedContextSources,
      documents: returnedDocuments,
      memories: returnedMemories,
      memoryProvider,
      goal,
      goals: returnedGoalProfiles,
      facts: returnedFacts,
      skills: returnedSkills,
      skillImprovements: projectedSkillImprovements,
      soul,
      operator,
      registration: operator.registration,
      contextStack,
      items: retrieval.items,
      citations: retrieval.citations,
      retrieval: retrieval.summary,
      mcpConnections: returnedMcpConnections,
      versionLedger,
      tools: returnedTools,
      approvals: returnedApprovals,
      receipts: returnedReceipts,
      receiptCoverage: receiptSlice.coverage
    })
  };
  return {
    actorAccessSummary, agentGuide, policy, testingStage,
    skillForge, agentDirectory, connectionContract, operatingBrief,
    contractHash, contract, stateHash, livenessHash,
    state, contextSnapshotId, contextRenderId, payloadBytes,
  };
}

type BundleScopedState = BundleCollections & {
  memoryProvider: ReturnType<typeof resolveMemoryProviderContext>;
  soul: ReturnType<typeof resolveSoulContext>;
  operator: ReturnType<typeof resolveSeatProfileContext>;
  contextStack: ReturnType<typeof buildContextStack>;
  receiptSlice: ReturnType<typeof retainedReceiptSlice>;
};

/**
 * Gather every scoped, audience-filtered collection plus the persona and receipt context that
 * decides its fetch caps. Reads the dataset only; statement order matches the pre-extraction body.
 */
function gatherBundleScopedState(
  dataset: HubDataset,
  input: ContextBundleInput,
  actorPhase: BundleActorResolution,
  effectiveActorId: string | undefined,
  viewer: ReturnType<typeof resolveResourceViewer>,
  contextNow: Date,
  fetchLimits: ReturnType<typeof resolveContextCollectionLimits>
): BundleScopedState {
  const { workspace, project, hydratedActor } = actorPhase;
  const audienceReadable = (item: { id: string; workspaceId: string; scope: ResourceScope; projectId?: string }, kind: Parameters<typeof isAudienceReadable>[0]["resourceKind"], resourceId?: string): boolean =>
    isAudienceReadable({ dataset, viewer, resource: item, resourceKind: kind, resourceId });

  const scopedTools = listToolsForContext(dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: hydratedActor?.id ?? input.actorId,
    surface: input.surface
  });
  const { mcpConnections, contextSources, documents, memories, facts, readableSkills } =
    gatherScopedBundleCollections(dataset, input, contextNow, audienceReadable, hydratedActor.ownerId);
  const goalProfiles = listGoalProfilesForScope(dataset, input.workspaceId, input.projectId);
  const memoryProvider = resolveMemoryProviderContext(dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: hydratedActor?.id ?? input.actorId,
    surface: input.surface,
    limit: Math.max(fetchLimits.memoryProviderConnections, fetchLimits.memoryOffloadCandidates),
    memoryMode: input.memoryMode
  });
  const activeReadableSkillIds = new Set(readableSkills.filter((item) => item.status === "active").map((item) => item.id));
  const skills = readableSkills.filter((item) =>
    !(item.status === "active" && item.duplicateOf && activeReadableSkillIds.has(item.duplicateOf))
  );
  const skillForgeClusters = dataset.skillForgeClusters
    .filter((item) => isResourceInScope(item, input.workspaceId, input.projectId))
    .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
  const skillImprovements = (dataset.skillImprovements ?? [])
    .filter((item) =>
      (item.status === "open" || item.status === "in-progress") &&
      isResourceInScope(item, input.workspaceId, input.projectId)
    )
    .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
  const soulProfiles = listSoulProfilesForScope(dataset, input.workspaceId, input.projectId);
  const soul = resolveSoulContext(dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    surface: input.surface,
    lifecycle: input.lifecycle,
    limit: Math.max(fetchLimits.soulProfiles, fetchLimits.soulEvents)
  });
  const soulEvents = soul.profile ? listSoulEventsForProfile(dataset, soul.profile.id, fetchLimits.soulEvents) : [];
  const seatProfiles = listSeatProfilesForScope(dataset, input.workspaceId, input.projectId);
  const operator = resolveSeatProfileContext(dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: hydratedActor?.id ?? input.actorId,
    surface: input.surface,
    lifecycle: input.lifecycle,
    limit: Math.max(fetchLimits.seatProfiles, fetchLimits.seatProfileEvents, fetchLimits.agentRegistrations)
  });
  const seatProfileEvents = operator.profile ? listSeatProfileEventsForProfile(dataset, operator.profile.id, fetchLimits.seatProfileEvents) : [];
  const agentRegistrations = listAgentRegistrationsForScope(dataset, input.workspaceId, input.projectId, "all");
  const contextStack = buildContextStack({
    workspace,
    project: contractStableProject(project),
    actor: hydratedActor,
    surface: input.surface,
    task: input.task,
    operator,
    soul
  });
  const approvals = dataset.approvals.filter((item) => item.workspaceId === input.workspaceId && (!item.projectId || item.projectId === input.projectId));
  const receiptSlice = retainedReceiptSlice(dataset, { workspaceId: input.workspaceId, projectId: input.projectId });
  const receipts = receiptSlice.receipts;
  const memoryProviderConnections = dataset.memoryProviderConnections.filter((item) => isResourceInScope(item, input.workspaceId, input.projectId));
  const memoryOffloadCandidates = dataset.memoryOffloadCandidates.filter((item) => isResourceInScope(item, input.workspaceId, input.projectId));
  const memoryById = new Map(dataset.memories.map(memory => [memory.id, memory]));
  const latestVersions = latestResourceVersions(listResourceVersions(dataset, input.workspaceId, input.projectId)).filter((version) =>
    isMemoryVersionTemporallySearchable(version, contextNow, memoryById.get(version.resourceId)) &&
    (isShareableResourceKind(version.resourceKind)
      ? audienceReadable({
        id: version.resourceId,
        workspaceId: version.workspaceId,
        projectId: version.projectId,
        scope: version.scope
      }, version.resourceKind, version.resourceId)
      : Boolean(version.actorId && version.actorId === effectiveActorId)) &&
    // A skill version carries the skill's body: it must also pass the skill LOAD predicate
    // (audience plus SEC-05A pre-publication isolation), not only the audience marking — an
    // unpublished candidate's body is its author seat's alone (adr-skill-body-ledger-v0).
    isResourceVersionReadableByActor(dataset, { workspaceId: input.workspaceId, projectId: input.projectId, actorId: effectiveActorId }, version)
  );
  const checkpoints = listCheckpoints(dataset, input.workspaceId, input.projectId);
  return {
    contextSources, documents, memories, memoryProviderConnections,
    memoryOffloadCandidates, goalProfiles, facts, skills,
    skillForgeClusters, skillImprovements, soulProfiles, soulEvents,
    seatProfiles, seatProfileEvents, agentRegistrations, mcpConnections,
    latestVersions, checkpoints, scopedTools, approvals,
    receipts, memoryProvider, soul, operator,
    contextStack, receiptSlice,
  };
}

type BundleRetrievalInput = {
  dataset: HubDataset;
  input: ContextBundleInput;
  relevanceInput: ContextBundleInput;
  options: BuildContextBundleOptions;
  collector: BenchTraceCollector | undefined;
  framePurpose: ContextFramePurpose | undefined;
  hydratedActor: BundleActorResolution["hydratedActor"];
  intent: ReturnType<typeof resolveSessionIntent>;
  requestedGoal: GoalContext;
  receiptSlice: ReturnType<typeof retainedReceiptSlice>;
  asOf: string;
};

/**
 * Use the caller-supplied retrieval, skip it for a purpose that never reads it, or run it once
 * (announcing through onRetrieval first); then fold receipt coverage into a copy.
 */
function resolveBundleRetrieval(phase: BundleRetrievalInput): RetrievalResult {
  const {
    dataset, input, relevanceInput, options,
    collector, framePurpose, hydratedActor, intent,
    requestedGoal, receiptSlice, asOf,
  } = phase;
  const retrievalBase = options.retrieval ?? (
    retrievalSkippedByPurpose(framePurpose, input.knownStateHash)
      ? emptyRetrievalForPurpose(
          { ...relevanceInput, actorId: hydratedActor?.id ?? input.actorId },
          framePurpose!,
          intent,
          requestedGoal,
          receiptSlice.coverage,
          new Date(asOf)
        )
      : (options.onRetrieval?.(), retrieveForContext(dataset, {
        ...relevanceInput,
        actorId: hydratedActor?.id ?? input.actorId
      }, new Date(asOf), collector))
  );
  const retrieval: RetrievalResult = {
    ...retrievalBase,
    receipt: {
      ...retrievalBase.receipt,
      metadata: {
        ...(retrievalBase.receipt.metadata ?? {}),
        receiptCoverage: receiptSlice.coverage
      }
    },
    summary: {
      ...retrievalBase.summary,
      receiptCoverage: receiptSlice.coverage
    }
  };
  return retrieval;
}

/** Publish the requested goal, carrying the retrieval's weight summary and mismatch when it scored one. */
function publicBundleGoal(requestedGoal: GoalContext, retrieval: RetrievalResult): GoalContext {
  const internalGoal: GoalContext = retrieval.summary.goal && requestedGoal.profile ? {
    ...requestedGoal,
    sourceWeightSummary: retrieval.summary.goal.sourceWeightSummary,
    mismatch: retrieval.summary.goal.mismatch
  } : requestedGoal;
  return publicGoalContext(internalGoal);
}

/** Pick the governing harness profile for the scope and surface, then build the single frame-level coach nudge. */
function buildBundleCoachSuggestions(
  dataset: HubDataset,
  input: ContextBundleInput,
  effectiveActorId: string | undefined,
  asOf: string
): ReturnType<typeof buildCoachSuggestions> {
  const coachProfile = dataset.harnessProfiles
    .filter((profile) =>
      profile.enabled &&
      isResourceInScope(profile, input.workspaceId, input.projectId) &&
      (profile.surface === "all" || profile.surface === input.surface)
    )
    .sort((left, right) => {
      const scopeRank = (profile: typeof left) => (profile.scope === "project" ? 0 : 1);
      const surfaceRank = (profile: typeof left) => (profile.surface === "all" ? 1 : 0);
      return (
        scopeRank(left) - scopeRank(right) ||
        surfaceRank(left) - surfaceRank(right) ||
        Date.parse(right.updatedAt) - Date.parse(left.updatedAt) ||
        left.id.localeCompare(right.id)
      );
    })[0];
  return buildCoachSuggestions({
    dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    seatId: effectiveActorId,
    laneRole: input.laneRole,
    now: asOf,
    // Context-frame hydration only needs the checkpoint-safety nudge. Skill/forge
    // suggestions have first-class Coach surfaces and should not crowd generic hints.
    options: { ...coachProfile?.rules.coach, minClusterConfidence: Number.POSITIVE_INFINITY, maxSuggestions: 1 }
  });
}

export function buildContextBundle(
  dataset: HubDataset,
  input: ContextBundleInput,
  options: BuildContextBundleOptions = {},
  collector?: BenchTraceCollector
): ContextBundle {
  const latencySpan = currentLatencyTracer()?.startSpan({
    unitKind: "subsystem",
    unitName: "context.bundle",
    metadata: { lifecycle: input.lifecycle, surface: input.surface, hasProject: Boolean(input.projectId) }
  });
  try {
  const framePurpose = normalizeContextFramePurpose((input as ContextBundleInputWithPurpose).framePurpose);
  const actorPhase = resolveBundleActor(dataset, input);
  const { workspace, project, hydratedActor, actorAccess } = actorPhase;
  const relevanceInput = contextInputWithProjectRelevance(input, project);
  const limit = clampCollectionLimit(input.limit, 16);
  // Flat limits serve the pre-retrieval fetch caps below; the truncation-phase
  // `collectionLimits` is allocated after `retrievalScores` exists so the
  // budget allocator (knob retrieval.collectionBudgetAllocatorEnabled) can
  // weight collections by retrieval mass.
  const fetchLimits = resolveContextCollectionLimits(input);
  const contextNow = new Date();
  const asOf = contextNow.toISOString();

  const viewer = resolveResourceViewer(dataset, input.workspaceId, hydratedActor?.id ?? input.actorId, { projectId: input.projectId });
  const effectiveActorId = hydratedActor?.id ?? input.actorId;
  const scoped = gatherBundleScopedState(dataset, input, actorPhase, effectiveActorId, viewer, contextNow, fetchLimits);
  // A named read must not depend on the presentation window or the initial rank order.
  // Keep the compiler's scope, publication and audience admission before this selection.
  if (options.skillResourceId !== undefined) {
    scoped.skills = scoped.skills.filter(skill => skill.id === options.skillResourceId);
  }
  const { memories, facts, receipts, memoryProvider, soul, operator, contextStack, receiptSlice } = scoped;
  const agentFirst = buildAgentFirstContract({
    surface: hydratedActor?.surface ?? input.surface,
    actorId: hydratedActor?.id ?? input.actorId,
    projectId: input.projectId,
    typedScorerEnabled: workspaceJevScorerEnabled(dataset, input.workspaceId)
  });
  const requestedGoal = resolveGoalContext(dataset, input);
  // M1: resolve + surface the session intent. M2 wires it into retrieval/budget/cache/tool-hints.
  const intent = resolveSessionIntent(input);
  const retrieval = resolveBundleRetrieval({
    dataset, input, relevanceInput, options,
    collector, framePurpose, hydratedActor, intent,
    requestedGoal, receiptSlice, asOf,
  });
  const goal = publicBundleGoal(requestedGoal, retrieval);

  // P1.A1: when the call carries a query basis (task/taskHint/eventName/intent), reorder the
  // bulk collections by the relevance scores the retrieval engine already computed for the
  // same records, so high-relevance items are not silently dropped by an insertion-order
  // slice. With no query basis the collections keep insertion order (SessionStart-style
  // bootstrap calls stay byte-stable). Mirrors the skill useCount presort below.
  const hasRetrievalQueryBasis = Boolean(relevanceInput.taskHint ?? relevanceInput.task ?? input.eventName) || intent.active;
  const retrievalScores = hasRetrievalQueryBasis ? buildRetrievalScoreIndex(retrieval.items) : undefined;
  const truncated = truncateBundleCollections({
    dataset, input, contextNow, asOf,
    framePurpose, retrievalScores, intent, hasRetrievalQueryBasis,
    supersededMemorySourceIds: supersededMemorySourceIds(retrieval, input),
    viewer, scoped,
  });
  const {
    collectionLimits, retiredIds, returnedContextSources, returnedDocuments,
    returnedMemories, returnedGoalProfiles, returnedFacts, returnedSkills,
    projectedSkillImprovements, returnedSkillUsage, returnedMcpConnections, versionLedger,
    returnedTools, returnedApprovals, returnedReceipts,
  } = truncated;
  const coachSuggestions = buildBundleCoachSuggestions(dataset, input, effectiveActorId, asOf);

  const deltaDigest = (framePurpose === undefined || framePurpose === "boot")
    ? buildDeltaDigest({
      dataset,
      contextInput: { ...input, actorId: effectiveActorId },
      actorId: effectiveActorId,
      receipts,
      memories,
      facts
    })
    : undefined;
  const worklogEntries = listWorklogEntries(dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    limit: 5
  });
  const worklogDigest = buildWorklogDigest(dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    now: asOf
  });
  const freshnessPhase = buildBundleFreshnessAndHydration({ dataset, scoped, truncated, asOf, retrieval });
  const { counts, hydration, receiptLedgerHead, resourceVersionHeads, freshness } = freshnessPhase;

  // Push the active operating mode into the context so agents learn their posture from what they
  // already read, instead of pull-only `hub mode`. Single resolution point: this flows to CLI
  // session-start, MCP hub_session_start, and every context-frame fetch via policy.activeMode.
  const activeModeView = resolveActiveMode(dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    surface: input.surface
  });
  const {
    actorAccessSummary, agentGuide, policy, testingStage,
    skillForge, agentDirectory, connectionContract, operatingBrief,
    contractHash, contract, stateHash, livenessHash,
    state, contextSnapshotId, contextRenderId, payloadBytes,
  } = buildBundleContract({
    dataset, input, limit, asOf,
    activeModeView, workspace, project, hydratedActor,
    actorAccess, agentFirst, goal, intent,
    retrieval, receiptSlice, deltaDigest, worklogEntries,
    coachSuggestions, memoryProvider, soul, operator,
    contextStack, scoped, truncated, freshnessPhase,
  });

  return {
    generatedAt: asOf,
    asOf,
    contextRenderId,
    contextSnapshotId,
    contractHash,
    stateHash,
    livenessHash,
    contract,
    state,
    receiptLedgerHead,
    receiptCoverage: receiptSlice.coverage,
    resourceVersionHeads,
    workspace,
    project,
    actor: hydratedActor,
    agentDirectory,
    connectionContract,
    agentFirst,
    surface: input.surface,
    task: input.task,
    relevanceTask: relevanceInput.taskHint ?? relevanceInput.task ?? input.task,
    operatingBrief,
    actorAccess: actorAccessSummary,
    agentGuide,
    policy,
    ...(testingStage ? { testingStage } : {}),
    skillForge,
    contextSources: returnedContextSources,
    documents: returnedDocuments,
    memories: returnedMemories,
    memoryProvider,
    goal,
    intent,
    goals: returnedGoalProfiles,
    facts: returnedFacts,
    skills: returnedSkills,
    skillUsage: returnedSkillUsage,
    skillImprovements: projectedSkillImprovements,
    soul,
    operator,
    registration: operator.registration,
    contextStack,
    items: retrieval.items,
    citations: retrieval.citations,
    ...(retiredIds ? { retiredSourceIds: [...retiredIds].sort() } : {}),
    retrievalReceiptId: retrieval.receipt.id,
    retrievalReceipt: retrieval.receipt,
    retrieval: retrieval.summary,
    mcpConnections: returnedMcpConnections,
    versionLedger,
    tools: returnedTools,
    approvals: returnedApprovals,
    receipts: returnedReceipts,
    coachSuggestions,
    diagnostics: {
      limit,
      collectionLimits,
      counts,
      freshness,
      payloadBytes,
      truncatedCollections: Object.entries(counts)
        .filter(([, count]) => count.truncated)
        .map(([name]) => name as ContextCollectionName),
      hydration
    },
    // P5.R5: precomputed where the dataset is in hand; surfaced on the frame for one-call resume.
    worklogDigest,
    activeRunsSummary: buildActiveRunsSummary(dataset, { ...input, actorId: effectiveActorId }, contractHash, stateHash),
    openHandoffsSummary: buildOpenHandoffsSummary(dataset, { ...input, actorId: effectiveActorId }),
    // Operations-layer v1 (ADR §3.2): assigned waiting_agent tasks (+ operation cycles later).
    pendingWork: buildPendingWork(dataset, { ...input, actorId: effectiveActorId }, contextNow.getTime()),
    deltaDigest
  };
  } catch (error) {
    latencySpan?.end("error", { error: error instanceof Error ? error.message : String(error) });
    throw error;
  } finally {
    latencySpan?.end();
  }
}

// P5.R5: the non-terminal run statuses a returning agent still owns.
const ACTIVE_RUN_STATUSES: RunStatus[] = ["running", "waiting_approval", "blocked"];

/**
 * P5.R5 — one-call resume. A PURE summary of this actor's in-flight runs, each with a drift flag
 * when the run's stored hash differs from the freshly compiled bundle. latestEventTitle is drawn
 * from RunEventRecord.title ONLY (never safePayload), so no sensitive content leaks.
 */
function buildActiveRunsSummary(
  dataset: HubDataset,
  input: ContextBundleInput,
  contractHash: string,
  stateHash: string
): ActiveRunsSummaryEntry[] {
  if (!input.actorId) return [];
  const runs = listRunsFromDataset(dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    status: ACTIVE_RUN_STATUSES
  });
  return runs.map((run) => {
    const events = listRunEventsFromDataset(dataset, {
      workspaceId: run.workspaceId,
      projectId: run.projectId,
      runId: run.id
    });
    const latest = events[events.length - 1];
    return {
      runId: run.id,
      title: run.title,
      status: run.status,
      lastSequence: run.lastSequence,
      latestEventTitle: latest?.title,
      staleContractHash: run.contractHash !== undefined && run.contractHash !== contractHash,
      staleStateHash: run.stateHash !== undefined && run.stateHash !== stateHash
    };
  });
}

function buildOpenHandoffsSummary(dataset: HubDataset, input: ContextBundleInput): OpenHandoffSummaryEntry[] {
  if (!input.actorId) return [];
  return (dataset.handoffs ?? [])
    .filter((handoff) => isResourceInScope(handoff, input.workspaceId, input.projectId) && handoff.targetActorId === input.actorId && handoff.status === "open")
    .map((handoff) => ({
      handoffId: handoff.id,
      task: handoff.task,
      sourceActorId: handoff.sourceActorId,
      createdAt: handoff.createdAt
    }));
}

// ADR adr-operations-layer-v1 §3.2. Cap chosen to keep the boot section compact: an idle agent
// wants a glance at what's waiting, not the full backlog (the full queue lives behind
// hub_list_workflow_tasks). Overflow past the cap sets tasksTruncated (honest-truncation).
const PENDING_WORK_TASK_CAP = 8;
// Open operation cycles are rarer, heavier work units than tasks (one live cycle per operation by
// invariant), so the cycle half is capped tighter. Same honest-truncation discipline.
const PENDING_WORK_CYCLE_CAP = 4;

function pendingWorkAgeBucket(createdAt: string, nowMs: number): PendingWorkAgeBucket {
  const ageMs = nowMs - timeMs(createdAt);
  if (ageMs <= 60 * 60 * 1000) return "under an hour";
  if (ageMs <= 24 * 60 * 60 * 1000) return "today";
  if (ageMs <= 7 * 24 * 60 * 60 * 1000) return "this week";
  return "older";
}

/**
 * ADR §3.2 — the compact pending-work queue surfaced at session-start. Two halves under the same
 * cap discipline (oldest-first, capped, honest truncation flag, true pre-cap count semantics):
 *
 * - tasks: `waiting_agent` workflow tasks whose `assignedActorId` is this actor, in scope,
 *   oldest-first by createdAt, capped at PENDING_WORK_TASK_CAP with tasksTruncated.
 * - cycles: `open` operation cycles in scope whose cycle actor is this actor (the cycle's
 *   `actorId` is the assigned actor — set from `assignedActorId ?? actorId` at open), oldest-first
 *   by openedAt, capped at PENDING_WORK_CYCLE_CAP with cyclesTruncated. Entry title is
 *   "<operation name> · cycle N" so the agent can jump by name; operationId/cycleNumber carry the
 *   structural refs and ageBucket coarsens openedAt (byte-stable under prompt caching).
 *
 * Returns undefined when the actor has no assigned pending work in either half (matching the
 * omit-when-empty spine-block convention of activeRunsSummary/openHandoffsSummary), so a present
 * section always means real work.
 */
function buildPendingWork(dataset: HubDataset, input: ContextBundleInput, nowMs: number): PendingWorkSection | undefined {
  if (!input.actorId) return undefined;
  const assigned = (dataset.workflowTasks ?? [])
    .filter(
      (task) =>
        isResourceInScope(task, input.workspaceId, input.projectId) &&
        task.assignedActorId === input.actorId &&
        task.status === "waiting_agent"
    )
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id));
  const operationById = new Map((dataset.operations ?? []).map((operation) => [operation.id, operation]));
  const openCycles = (dataset.operationCycles ?? [])
    .filter(
      (cycle) =>
        isResourceInScope(cycle, input.workspaceId, input.projectId) &&
        cycle.actorId === input.actorId &&
        cycle.status === "open"
    )
    .sort((left, right) => left.openedAt.localeCompare(right.openedAt) || left.id.localeCompare(right.id));
  if (assigned.length === 0 && openCycles.length === 0) return undefined;
  return {
    tasks: assigned.slice(0, PENDING_WORK_TASK_CAP).map((task) => ({
      id: task.id,
      title: task.title,
      kind: task.kind,
      ageBucket: pendingWorkAgeBucket(task.createdAt, nowMs)
    })),
    tasksTruncated: assigned.length > PENDING_WORK_TASK_CAP,
    taskCount: assigned.length,
    cycles: openCycles.slice(0, PENDING_WORK_CYCLE_CAP).map((cycle) => ({
      id: cycle.id,
      title: `${operationById.get(cycle.operationId)?.name ?? cycle.operationId} · cycle ${cycle.cycleNumber}`,
      operationId: cycle.operationId,
      cycleNumber: cycle.cycleNumber,
      ageBucket: pendingWorkAgeBucket(cycle.openedAt, nowMs)
    })),
    cyclesTruncated: openCycles.length > PENDING_WORK_CYCLE_CAP
  };
}

export function persistContextSkillUsage(store: SkillUsagePersistence, bundle: Pick<ContextBundle, "skillUsage">): void {
  if (!store.appendSkillUsage) return;
  for (const usage of bundle.skillUsage) store.appendSkillUsage(usage);
}

function persistServedContextExposures(store: ContextArtifactPersistence, bundle: ContextArtifacts): void {
  if (store.appendContextExposures && bundle.items?.length) {
    // This live producer records the post-budget slate as the served population. Every row is
    // selected=true by construction; pre-budget rejection telemetry remains a separate future
    // population and must not be inferred from this deliberately bounded write path.
    const seen = new Set<string>();
    const candidates = bundle.items.flatMap((item, index) => {
      const key = JSON.stringify([item.sourceKind, item.sourceId]);
      if (seen.has(key)) return [];
      seen.add(key);
      return [{
        itemRef: { sourceKind: item.sourceKind, sourceId: item.sourceId },
        rank: index + 1,
        score: item.score,
        selected: true
      }];
    });
    recordContextExposures(store as ContextExposureRepository, {
      workspaceId: bundle.retrievalReceipt.workspaceId,
      ...(bundle.retrievalReceipt.projectId ? { projectId: bundle.retrievalReceipt.projectId } : {}),
      retrievalReceipt: bundle.retrievalReceipt,
      candidates
    });
  }
}

export function persistContextArtifacts(store: ContextArtifactPersistence, bundle: ContextArtifacts): void {
  store.appendRetrievalReceipt?.(bundle.retrievalReceipt);
  persistServedContextExposures(store, bundle);
  persistContextSkillUsage(store, bundle);
}

/** Persist the exact subset that survived final frame compilation/token trimming. */
export function persistRenderedContextArtifacts(
  store: ContextArtifactPersistence,
  bundle: ContextArtifacts,
  frame: Pick<ContextFrameV1, "retrieval">
): void {
  if (!store.patchContextExposures || frame.retrieval.items.length === 0) return;
  applyContextExposurePatch(
    store as ContextExposureRepository,
    markRendered(
      bundle.retrievalReceipt.id,
      [...new Map(frame.retrieval.items.map((item) => [
        JSON.stringify([item.sourceKind, item.sourceId]),
        { sourceKind: item.sourceKind, sourceId: item.sourceId }
      ])).values()]
    )
  );
}
