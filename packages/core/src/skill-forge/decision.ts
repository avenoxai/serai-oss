import { redactSecretsForEmbedding } from "../encryption.js";
import { isSkillLoadableByActor, slugifySkillName } from "../skills.js";
import {
  defaultSkillForgeEmbeddingProvider,
  guardedCosineSimilarity,
  SKILL_FORGE_CLUSTER_EVIDENCE_FLOOR,
  skillForgeDuplicateSimilarityThreshold,
  skillForgeEmbeddingMetadata,
  skillForgeMergeCandidateThreshold,
  type SkillForgeEmbeddingProvider
} from "./embeddings.js";
import { defaultSkillForgeSignalWeights, resolveSkillForgeTuning } from "./tuning.js";
import { narrowSkillCandidatePool } from "./retrieval.js";
import { inScope, unique } from "./internal.js";
import { knobNumber } from "../tuning/accessors.js";
import { effectivenessScore, emptySkillOutcomes } from "./usage.js";
import { isoInstantToEpochNanos } from "../iso-instant.js";
import type { PreparedSkillForgeEmbedding } from "./prepare-embeddings.js";
import type {
  AgentSurface,
  HubDataset,
  SkillEmbeddingMetadata,
  SkillCandidate,
  SkillForgeAction,
  SkillForgeDecision,
  SkillForgeDedupBand,
  SkillForgeSignal,
  SkillSupportFileDraft,
  UUID
} from "../types.js";
import type { HubTuning } from "../tuning/types.js";

const signalWeights = defaultSkillForgeSignalWeights;
const recentReceiptScopeLimit = 25;
const evidenceReceiptIdLimit = 10;
const firstMintTriggerCandidateCap = 2;
const firstMintTokenStopwords = new Set([
  "agent",
  "skill",
  "workflow",
  "procedure",
  "process",
  "task",
  "tasks",
  "work",
  "serai",
  "hub",
  "with",
  "from",
  "that",
  "this",
  "when",
  "then",
  "into",
  "using",
  "update",
  "create",
  "candidate"
]);

export interface SkillForgeInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  sessionId?: UUID;
  task?: string;
  loadedSkillNames?: string[];
  usedCitationIds?: UUID[];
  toolCallCount?: number;
  sourceReceiptIds?: UUID[];
  observations?: string[];
  workflowSummary?: string;
  correction?: string;
  errorRecovery?: string;
  integrationPattern?: string;
  repoConvention?: string;
  explicitHumanRequest?: boolean;
  /**
   * The caller DECLARED this closeout as "no reusable skill", in their own words. Set only from an
   * explicit `--noSkillReason` / `noSkillReason` argument, never inferred. When present the
   * evaluation records this text verbatim instead of the reason the evaluator would have derived
   * (hub-records-state-only: the agent owns the judgement, the hub owns the audit trail).
   */
  declaredNoSkillReason?: string;
  /**
   * The caller could not rate skills at all — a governed `SkillCloseoutUnavailableCode`, never free
   * text and never inferred. When present it outranks `declaredNoSkillReason`: the closeout is
   * classified as `closeout-unavailable` (no verdict, no forge-action ledger row) rather than as a
   * no-skill decision. skr-p0-0905 SKR-2.
   */
  declaredCloseoutUnavailable?: string;
  /**
   * CD-32: identity of the closeout this evaluation records — the hook event id of a Stop/PreCompact
   * closeout, or a fresh per-call id from a direct forge call that has no real session (the native
   * handler's `session_skeleton` fallback is shared by every sessionless caller). It scopes the
   * declared-verdict receipt idempotency key; see `declaredVerdictIdempotency` in evaluate.ts.
   */
  closeoutEventId?: string;
  /**
   * True only when the HOST supplied `closeoutEventId` (a retry of the same closeout names the same
   * id). The hook evaluator mints a fresh id for every other closeout and a direct call mints a
   * per-call one; neither is reproducible, so an evaluator-derived closeout is keyed only under
   * this flag. A declared verdict is keyed either way, as before.
   */
  closeoutEventHostStable?: boolean;
  allowNewSkillCandidate?: boolean;
  includeArchivedSkills?: boolean;
  /** Internal authoring guard: inspect withheld candidates without projecting them to the caller. */
  candidateAudience?: "readable" | "unreadable";
  preparedQueryEmbedding?: PreparedSkillForgeEmbedding;
  preparedSkillEmbeddings?: Map<UUID, PreparedSkillForgeEmbedding>;
  preparedEmbeddingsLowConfidence?: boolean;
  // D2 (skills.continuous-learning.v1): store-side ANN top-K shortlist. When provided (a caller
  // holding the store resolved it via searchSkillsByEmbedding), it is merged into the dedup
  // candidate set — surfacing similar skills the local dataset may not have hydrated at scale.
  // Absent → the candidate set is unchanged and small-catalog behavior stays byte-stable.
  annCandidates?: SkillCandidate[];
  embeddingProvider?: SkillForgeEmbeddingProvider;
  tuning?: HubTuning;
}

export interface BestExistingSkillMatch {
  skill: SkillCandidate;
  similarity: number;
  band: SkillForgeDedupBand;
  embeddingMetadata?: SkillEmbeddingMetadata;
  lowConfidence?: boolean;
}

interface ScopedReceiptSelection {
  ids: UUID[];
  scope: {
    mode: "session" | "explicit-source-ids" | "recent-scope-sweep";
    capped: boolean;
    total: number;
    limit?: number;
    selected: number;
  };
  countsAsSessionVolume: boolean;
}

interface OutcomeAwareness {
  effectiveness: number;
  helped: number;
  neutral: number;
  misled: number;
  stale: number;
  deRate: number;
  requiresReview: boolean;
}

export interface FirstMintBackpressure {
  blocked: boolean;
  candidateIds: UUID[];
  candidateCount: number;
  maxCandidatesPerTrigger: number;
  sharedTokens: string[];
  reason: string;
}

function receiptInScope(receipt: { workspaceId: UUID; projectId?: UUID }, workspaceId: UUID, projectId?: UUID): boolean {
  if (receipt.workspaceId !== workspaceId) return false;
  if (projectId) return !receipt.projectId || receipt.projectId === projectId;
  return !receipt.projectId;
}

function triggerTokens(...parts: Array<string | string[] | undefined>): Set<string> {
  const text = parts
    .flatMap((part) => Array.isArray(part) ? part : [part])
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .join(" ");
  return new Set(
    slugifySkillName(text)
      .split("-")
      .filter((token) => token.length >= 4 && !firstMintTokenStopwords.has(token))
  );
}

function overlappingTokens(left: Set<string>, right: Set<string>): string[] {
  return [...left].filter((token) => right.has(token)).sort();
}

export function evaluateFirstMintBackpressure(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  name?: string;
  description?: string;
  triggerReason?: string;
  task?: string;
  workflowSummary?: string;
  correction?: string;
  errorRecovery?: string;
  integrationPattern?: string;
  repoConvention?: string;
  observations?: string[];
  maxCandidatesPerTrigger?: number;
}): FirstMintBackpressure {
  const configuredCap = input.maxCandidatesPerTrigger;
  const maxCandidatesPerTrigger = configuredCap === undefined || !Number.isFinite(configuredCap)
    ? firstMintTriggerCandidateCap
    : Math.max(1, Math.floor(configuredCap));
  const proposedTokens = triggerTokens(
    input.name,
    input.description,
    input.triggerReason,
    input.task,
    input.workflowSummary,
    input.correction,
    input.errorRecovery,
    input.integrationPattern,
    input.repoConvention,
    input.observations
  );
  if (proposedTokens.size === 0) {
    return {
      blocked: false,
      candidateIds: [],
      candidateCount: 0,
      maxCandidatesPerTrigger,
      sharedTokens: [],
      reason: "No stable trigger tokens were available for first-mint back-pressure."
    };
  }

  const matches = input.dataset.skills
    .filter((skill) => inScope(skill, input.workspaceId, input.projectId))
    .filter((skill) => skill.status === "candidate")
    .filter((skill) => !skill.duplicateOf)
    .map((skill) => ({
      skill,
      sharedTokens: overlappingTokens(proposedTokens, triggerTokens(skill.name, skill.description, skill.triggerReason))
    }))
    .filter((item) => item.sharedTokens.length > 0)
    .sort((left, right) => {
      // Keep presentation stable across host locales, preserving name-first ordering.
      if (left.skill.name !== right.skill.name) return left.skill.name < right.skill.name ? -1 : 1;
      return left.skill.id < right.skill.id ? -1 : left.skill.id > right.skill.id ? 1 : 0;
    });
  const sharedTokens = [...new Set(matches.flatMap((item) => item.sharedTokens))].sort();
  const blocked = matches.length >= maxCandidatesPerTrigger;
  return {
    blocked,
    candidateIds: matches.map((item) => item.skill.id),
    candidateCount: matches.length,
    maxCandidatesPerTrigger,
    sharedTokens,
    reason: blocked
      ? `First-mint trigger neighborhood already has ${matches.length} staged candidate(s); review or merge before minting another variant.`
      : `First-mint trigger neighborhood has ${matches.length}/${maxCandidatesPerTrigger} staged candidate(s).`
  };
}

function autonomousFirstMintBackpressure(input: SkillForgeInput, proposedAction: SkillForgeAction): FirstMintBackpressure | undefined {
  if (proposedAction !== "create-umbrella-skill") return undefined;
  if (input.explicitHumanRequest) return undefined;
  const backpressure = evaluateFirstMintBackpressure({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    task: input.task,
    workflowSummary: input.workflowSummary,
    correction: input.correction,
    errorRecovery: input.errorRecovery,
    integrationPattern: input.integrationPattern,
    repoConvention: input.repoConvention,
    observations: input.observations
  });
  return backpressure.blocked ? backpressure : undefined;
}

function dedupBand(similarity: number, mergeThreshold: number, tuning?: HubTuning): SkillForgeDedupBand {
  if (similarity >= skillForgeDuplicateSimilarityThreshold(tuning)) return "duplicate";
  if (similarity >= mergeThreshold) return "merge-candidate";
  return "new";
}

function scopedReceipts(input: SkillForgeInput): ScopedReceiptSelection {
  const inScopeReceipts = input.dataset.receipts.filter((receipt) => receiptInScope(receipt, input.workspaceId, input.projectId));
  if (input.sessionId) {
    const ids = unique(inScopeReceipts.filter((receipt) => receipt.sessionId === input.sessionId).map((receipt) => receipt.id));
    return {
      ids,
      scope: {
        mode: "session",
        capped: false,
        total: ids.length,
        selected: ids.length
      },
      countsAsSessionVolume: true
    };
  }

  if (input.sourceReceiptIds?.length) {
    const receiptsById = new Map(input.dataset.receipts.map((receipt) => [receipt.id, receipt]));
    const ids = unique(input.sourceReceiptIds).filter((id) => {
      const receipt = receiptsById.get(id);
      return !receipt || receiptInScope(receipt, input.workspaceId, input.projectId);
    });
    return {
      ids,
      scope: {
        mode: "explicit-source-ids",
        capped: false,
        total: ids.length,
        selected: ids.length
      },
      countsAsSessionVolume: true
    };
  }

  const sortedReceipts = inScopeReceipts
    .slice()
    .sort((left, right) => {
      const leftTime = isoInstantToEpochNanos(left.startedAt);
      const rightTime = isoInstantToEpochNanos(right.startedAt);
      if (leftTime !== null && rightTime !== null && leftTime !== rightTime) return leftTime > rightTime ? -1 : 1;
      if ((leftTime === null) !== (rightTime === null)) return leftTime === null ? 1 : -1;
      const leftSequence = Number.isSafeInteger(left.sequence) ? left.sequence : undefined;
      const rightSequence = Number.isSafeInteger(right.sequence) ? right.sequence : undefined;
      if (leftSequence !== rightSequence) {
        if (leftSequence === undefined) return 1;
        if (rightSequence === undefined) return -1;
        return leftSequence > rightSequence ? -1 : 1;
      }
      return right.id < left.id ? -1 : right.id > left.id ? 1 : 0;
    });
  const ids = unique(sortedReceipts.slice(0, recentReceiptScopeLimit).map((receipt) => receipt.id));
  return {
    ids,
    scope: {
      mode: "recent-scope-sweep",
      capped: sortedReceipts.length > recentReceiptScopeLimit,
      total: sortedReceipts.length,
      limit: recentReceiptScopeLimit,
      selected: ids.length
    },
    countsAsSessionVolume: false
  };
}

function signal(
  kind: SkillForgeSignal["kind"],
  description: string,
  sourceReceiptIds: UUID[],
  weights: Record<SkillForgeSignal["kind"], number> = signalWeights,
  metadata?: Record<string, unknown>
): SkillForgeSignal {
  return {
    kind,
    weight: weights[kind],
    description,
    sourceReceiptIds,
    metadata
  };
}

function evidenceReceiptIds(receiptIds: UUID[]): UUID[] {
  return receiptIds.slice(0, evidenceReceiptIdLimit);
}

function buildSignals(input: SkillForgeInput, receipts: ScopedReceiptSelection, threshold: number, weights: Record<SkillForgeSignal["kind"], number>): SkillForgeSignal[] {
  const signals: SkillForgeSignal[] = [];
  const receiptIds = evidenceReceiptIds(receipts.ids);
  // A recent workspace/project sweep is context for evidence, not proof that this
  // closeout produced many receipts. Only session receipts, explicit source IDs,
  // or an explicit toolCallCount may fire volume-derived signals.
  const toolCallCount = input.toolCallCount ?? (receipts.countsAsSessionVolume ? receipts.ids.length : 0);

  if (input.explicitHumanRequest) {
    signals.push(signal("explicit-human-request", "Human explicitly requested durable skill generation or a Skill Forge upgrade.", receiptIds, weights));
  }
  if (receipts.countsAsSessionVolume && receipts.ids.length >= threshold) {
    signals.push(signal("receipt-threshold", `Receipt count ${receipts.ids.length} met the harness threshold ${threshold}.`, receiptIds, weights, { threshold }));
  }
  if (toolCallCount >= Math.max(3, threshold)) {
    signals.push(signal("tool-sequence", `Observed ${toolCallCount} tool calls, enough to preserve a reusable sequence.`, receiptIds, weights, { toolCallCount }));
  }
  if (input.loadedSkillNames?.length) {
    signals.push(signal("loaded-skill-used", `Loaded skills participated: ${input.loadedSkillNames.join(", ")}.`, receiptIds, weights, { loadedSkillNames: input.loadedSkillNames }));
  }
  if (input.correction) {
    signals.push(signal("user-correction", input.correction, receiptIds, weights));
  }
  if (input.workflowSummary) {
    signals.push(signal("workflow-correction", input.workflowSummary, receiptIds, weights));
  }
  if (input.errorRecovery) {
    signals.push(signal("error-recovery", input.errorRecovery, receiptIds, weights));
  }
  if (input.integrationPattern) {
    signals.push(signal("integration-pattern", input.integrationPattern, receiptIds, weights));
  }
  if (input.repoConvention) {
    signals.push(signal("repo-convention", input.repoConvention, receiptIds, weights));
  }

  return signals;
}

function textTokens(value: string): Set<string> {
  return new Set(
    value
      .toLowerCase()
      .split(/[^a-z0-9]+/g)
      .filter((token) => token.length >= 4)
  );
}

function scoreSkill(skill: SkillCandidate, query: string, loadedSkillNames: string[]): number {
  let score = 0;
  if (loadedSkillNames.some((name) => slugifySkillName(name) === slugifySkillName(skill.name))) score += 5;

  const queryTokens = textTokens(query);
  const nameTokens = textTokens(skill.name);
  const skillTokens = textTokens(`${skill.description} ${skill.triggerReason}`);
  for (const token of queryTokens) {
    if (nameTokens.has(token)) score += 2.25;
    if (skillTokens.has(token)) score += 1;
  }
  if (skill.status === "active" || skill.status === "approved") score += 0.5;
    if (skill.origin === "human" || skill.origin === "hub-provided") score += 0.25;
  return score;
}

function skillSearchText(skill: SkillCandidate): string {
  return [skill.name, skill.description, skill.triggerReason, JSON.stringify(skill.draftManifest ?? {}), JSON.stringify(skill.evidence ?? {})]
    .filter(Boolean)
    .join(" ");
}

export function skillForgeDecisionQueryText(input: Pick<SkillForgeInput, "task" | "workflowSummary" | "correction" | "errorRecovery" | "integrationPattern" | "repoConvention" | "observations">): string {
  return [input.task, input.workflowSummary, input.correction, input.errorRecovery, input.integrationPattern, input.repoConvention, input.observations?.join(" ")]
    .filter(Boolean)
    .join(" ");
}

export function findBestExistingSkill(
  input: SkillForgeInput,
  mergeThreshold: number = skillForgeMergeCandidateThreshold(input.tuning)
): BestExistingSkillMatch | undefined {
  const query = [input.task, input.workflowSummary, input.correction, input.errorRecovery, input.integrationPattern, input.repoConvention].filter(Boolean).join(" ");
  const inDedupScope = (skill: SkillCandidate): boolean => {
    const readable = isSkillLoadableByActor({
      dataset: input.dataset,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      skill
    });
    return inScope(skill, input.workspaceId, input.projectId) &&
      (input.includeArchivedSkills || skill.status !== "archived") &&
      (input.candidateAudience === "unreadable" ? !readable : input.candidateAudience === "readable" ? readable : true);
  };
  const scopedCandidates = input.dataset.skills.filter(inDedupScope);
  const loadedSkillNames = input.loadedSkillNames ?? [];
  // D2: source the dedup candidate set as union(lexical prefilter, ANN top-K, loaded), capped, so
  // dedup scales past a fully-hydrated catalog. Injected ANN candidates are re-filtered through the
  // same scope/status gate so they can never bypass the dedup invariant. Identity for small
  // in-scope catalogs with no ANN arm → the band logic below runs over the identical set (byte-stable).
  const candidates = narrowSkillCandidatePool(scopedCandidates, {
    cap: knobNumber("skillForge.annCandidateLimit", input.tuning),
    annCandidates: input.annCandidates?.filter(inDedupScope),
    keepSlugs: loadedSkillNames,
    lexicalScore: (skill) => scoreSkill(skill, query, loadedSkillNames)
  });
  const provider = input.embeddingProvider ?? defaultSkillForgeEmbeddingProvider;
  const providerMetadata = skillForgeEmbeddingMetadata({
    provider: provider.name,
    model: provider.model,
    inputVersion: provider.inputVersion,
    dims: provider.dimensions
  });
  const semanticQuery = redactSecretsForEmbedding(skillForgeDecisionQueryText(input)).text;
  const queryEmbedding = input.preparedQueryEmbedding?.vector ?? (semanticQuery ? provider.embedText(semanticQuery) : undefined);
  const queryMetadata = input.preparedQueryEmbedding?.metadata ?? (queryEmbedding?.length ? providerMetadata : undefined);
  const semanticMatches = candidates
    .map((skill) => {
      const prepared = input.preparedSkillEmbeddings?.get(skill.id);
      const skillEmbeddingInput = redactSecretsForEmbedding(skillSearchText(skill)).text;
      const skillEmbedding = prepared?.vector ?? skill.embedding ?? provider.embedText(skillEmbeddingInput);
      const skillMetadata = prepared?.metadata ?? skill.embeddingMetadata ?? providerMetadata;
      const guarded = guardedCosineSimilarity({
        left: queryEmbedding,
        right: skillEmbedding,
        leftMetadata: queryMetadata,
        rightMetadata: skillMetadata
      });
      const similarity = guarded.comparable ? guarded.similarity : 0;
      return {
        skill,
        similarity,
        band: dedupBand(similarity, mergeThreshold, input.tuning),
        embeddingMetadata: queryMetadata,
        lowConfidence: Boolean(input.preparedEmbeddingsLowConfidence || input.preparedQueryEmbedding?.lowConfidence || prepared?.lowConfidence)
      };
    })
    .filter((item) => item.band !== "new")
    .sort((left, right) => right.similarity - left.similarity || (left.skill.id < right.skill.id ? -1 : left.skill.id > right.skill.id ? 1 : 0));
  const loadedMatch = semanticMatches.find((item) => loadedSkillNames.some((name) => slugifySkillName(name) === slugifySkillName(item.skill.name)));
  if (loadedMatch) return loadedMatch;
  const semanticMatch = semanticMatches[0];
  if (semanticMatch) return semanticMatch;

  const lexicalMatch = candidates
    .map((skill) => ({ skill, score: scoreSkill(skill, query, loadedSkillNames), similarity: 0, band: "new" as SkillForgeDedupBand }))
    .filter((item) => item.score > 0)
    .sort((left, right) => right.score - left.score || (left.skill.id < right.skill.id ? -1 : left.skill.id > right.skill.id ? 1 : 0))[0];
  return lexicalMatch;
}

function maybeSupportFile(action: SkillForgeAction, targetSkillName: string | undefined, input: SkillForgeInput, receiptIds: UUID[]): SkillSupportFileDraft[] {
  if (action !== "add-support-file") return [];
  const target = slugifySkillName(targetSkillName ?? "agent-skill");
  return [
    {
      path: `references/${target}-workflow-notes.md`,
      kind: "reference",
      purpose: "Preserve detailed workflow evidence outside the compact skill trigger and procedure.",
      content: [
        `# ${targetSkillName ?? "Skill"} Workflow Notes`,
        "",
        input.workflowSummary ?? input.errorRecovery ?? input.correction ?? "Detailed workflow evidence should be added here after human review."
      ].join("\n"),
      sourceReceiptIds: evidenceReceiptIds(receiptIds)
    }
  ];
}

function isLoadedSkillMatch(skill: SkillCandidate | undefined, loadedSkillNames: string[] | undefined): boolean {
  return Boolean(skill && loadedSkillNames?.some((name) => slugifySkillName(name) === slugifySkillName(skill.name)));
}

/**
 * Content that only SOMETIMES needs to be in front of the agent. Hermes's rung-three test, and the
 * one thing that separates "patch the umbrella" from "add a file beside it": always-on guidance
 * belongs in SKILL.md whole, depth this long does not.
 */
const SOMETIMES_DEPTH_SUMMARY_CHARS = 220;

function isSometimesDepthLesson(input: SkillForgeInput): boolean {
  return (input.workflowSummary?.length ?? 0) > SOMETIMES_DEPTH_SUMMARY_CHARS;
}

/**
 * autoskill-0912 §13 N24 — the ladder, in {@link SKILL_ACTION_LADDER} order.
 *
 * The rungs are walked top-down and the FIRST whose guard holds wins:
 *
 *   1 update-loaded-skill    the best match is already loaded this session — patch where the agent read it
 *   2 update-existing-skill  a target exists and the lesson is always-on — patch the umbrella in place
 *   3 add-support-file       a target exists and the lesson is sometimes-depth — SKILL.md keeps the
 *                            trigger, the depth moves beside it
 *   4 create-umbrella-skill  no target at all
 *
 * WAS: rung 3 was TESTED before rung 2, so the ladder read "support file, unless the summary is
 * short" — the inverse of patch-over-create. The guards are mutually exclusive on
 * {@link isSometimesDepthLesson}, so reordering them states the precedence without moving the
 * boundary: rung 3 is the fall-through, not the fast path, and it stays reachable.
 *
 * `record-no-skill` is not a rung. It is the no-signal outcome here, and (for a gated umbrella) the
 * deferral applied by the caller — both unchanged.
 */
function chooseAction(input: SkillForgeInput, signals: SkillForgeSignal[], bestSkill: SkillCandidate | undefined): SkillForgeAction {
  if (!signals.length) return "record-no-skill";
  if (isLoadedSkillMatch(bestSkill, input.loadedSkillNames)) return "update-loaded-skill";
  if (bestSkill && !isSometimesDepthLesson(input)) return "update-existing-skill";
  if (bestSkill) return "add-support-file";
  return "create-umbrella-skill";
}

function outcomeAwareness(input: SkillForgeInput, skill: SkillCandidate | undefined): OutcomeAwareness | undefined {
  if (!skill) return undefined;
  const usage = input.dataset.skillUsage.find((item) => item.workspaceId === skill.workspaceId && item.skillId === skill.id);
  if (!usage) return undefined;
  const outcomes = { ...emptySkillOutcomes(), ...(usage.outcomes ?? {}) };
  const effectiveness = effectivenessScore(usage, input.tuning);
  const negative = outcomes.misled + outcomes.stale;
  const requiresReview = negative >= 2 || (negative > 0 && effectiveness < 0.5);
  return {
    effectiveness: Number(effectiveness.toFixed(4)),
    helped: outcomes.helped,
    neutral: outcomes.neutral,
    misled: outcomes.misled,
    stale: outcomes.stale,
    deRate: requiresReview ? 0.75 : 1,
    requiresReview
  };
}

function confidenceFor(signals: SkillForgeSignal[], awareness?: OutcomeAwareness): number {
  const volumeSignals = signals.filter((item) => item.kind === "receipt-threshold" || item.kind === "tool-sequence");
  const volumeWeight = volumeSignals.length ? Math.max(...volumeSignals.map((item) => item.weight)) : 0;
  const independentScore = signals
    .filter((item) => item.kind !== "receipt-threshold" && item.kind !== "tool-sequence")
    .reduce((sum, item) => sum + item.weight, 0);
  const score = independentScore + volumeWeight;
  const adjusted = score * (awareness?.deRate ?? 1);
  return Math.min(0.98, Number(adjusted.toFixed(2)));
}

function candidateNameFor(action: SkillForgeAction, bestSkill: SkillCandidate | undefined, input: SkillForgeInput): string | undefined {
  if (action === "record-no-skill") return undefined;
  if (bestSkill && action !== "create-umbrella-skill") return `${bestSkill.name} update`;
  const base = input.integrationPattern ? "integration workflow operations" : input.repoConvention ? "repo workflow operations" : "agent workflow operations";
  return base;
}

function descriptionFor(action: SkillForgeAction, bestSkill: SkillCandidate | undefined, input: SkillForgeInput): string | undefined {
  if (action === "record-no-skill") return undefined;
  if (action === "update-loaded-skill" || action === "update-existing-skill") {
    return `Update ${bestSkill?.name ?? "an existing skill"} with the durable workflow lesson from this session.`;
  }
  if (action === "add-support-file") {
    return `Add detailed support material to ${bestSkill?.name ?? "an existing skill"} while keeping the skill itself compact.`;
  }
  return `Create an umbrella skill for repeatable ${input.surface} work that requires context, hub hooks, receipts, and verification.`;
}

function triggerFor(action: SkillForgeAction, signals: SkillForgeSignal[], input: SkillForgeInput): string | undefined {
  if (action === "record-no-skill") return undefined;
  const top = signals
    .slice()
    .sort((left, right) => right.weight - left.weight)
    .slice(0, 2)
    .map((item) => item.description)
    .join(" ");
  return top || input.task || "The agent completed a repeatable workflow that should persist across sessions.";
}

function buildDraftScaffold(
  decision: Omit<SkillForgeDecision, "draftScaffold">,
  input: SkillForgeInput
): NonNullable<SkillForgeDecision["draftScaffold"]> | undefined {
  if (!decision.shouldCreateCandidate) return undefined;
  return {
    kind: "connected-agent-draft-scaffold",
    action: decision.action,
    name: decision.candidateName,
    description: decision.description,
    triggerReason: decision.triggerReason,
    targetSkillId: decision.targetSkillId,
    targetSkillName: decision.targetSkillName,
    evidenceReceiptIds: evidenceReceiptIds(decision.sourceReceiptIds),
    evidence: {
      ...decision.evidence,
      task: input.task,
      observations: input.observations ?? [],
      signals: decision.signals.map((item) => ({ kind: item.kind, weight: item.weight, description: item.description })),
      dedup: decision.dedup
    },
    supportFiles: decision.supportFiles,
    instructions: [
      "The connected agent authors the final skill body with its own tokens.",
      "The hub may provide evidence, support-file suggestions, and validation only.",
      "Do not include secrets, raw credentials, raw customer data, or copied .mcp.json content.",
      "Run validateSkillPackage() before persisting or asking a human to approve the skill."
    ],
    policy: {
      hubMayCallGenerativeModel: false,
      connectedAgentMustAuthorBody: true,
      validationRequired: true
    }
  };
}

export function renderSkillForgeDraft(decision: SkillForgeDecision, input: Pick<SkillForgeInput, "workspaceId" | "projectId" | "surface" | "task">): string {
  const receipts = decision.sourceReceiptIds.length ? decision.sourceReceiptIds.map((id) => `- ${id}`).join("\n") : "- receipts_missing: skeleton/demo run did not persist session receipts yet";
  const supportFiles = decision.supportFiles.length
    ? decision.supportFiles.map((file) => `- ${file.path}: ${file.purpose}`).join("\n")
    : "- none";
  const signals = decision.signals.length
    ? decision.signals.map((item) => `- ${item.kind}: ${item.description}`).join("\n")
    : "- none";

  return `# ${decision.candidateName ?? "Serai Skill"}

## Trigger

${decision.triggerReason ?? "Use when this repeatable Serai-governed workflow appears again."}

## Scope

- Workspace: ${input.workspaceId}
- Project: ${input.projectId ?? "global"}
- Surface: ${input.surface}
- Task: ${input.task ?? "not recorded"}

## Required Context

- Fetch a fresh Serai context bundle before acting.
- Read active memories, facts, context sources, tools, approvals, receipts, and version checkpoints.
- Prefer project-scoped state first, then workspace-global state.

## Procedure

1. Identify the agent and surface through Serai.
2. Run the session or prompt hook before meaningful work.
3. For every meaningful tool call, run pre-tool policy, then execute only if allowed, then record a post-tool receipt.
4. Keep credentials behind hub routes and vault references.
5. When the workflow changes durable behavior, record a version snapshot before or after the change.
6. At closeout, run Skill Forge again. Prefer updating the loaded or closest umbrella skill, add support files for detail-heavy lessons, and create a new umbrella only when no existing skill fits.

## Policy

- Authored skills land staged by default; bounded private auto-promotion requires explicit owner configuration and evidence.
- Secrets, raw customer data, OAuth tokens, API keys, and copied .mcp.json contents are forbidden.
- Receipts are evidence. Memories are facts. Workflow state is progress. Skills are procedures.
- Rollbacks create restore versions; they do not delete newer history.

## Verification

- Confirm source receipts exist or explicitly state why they are missing.
- Confirm no raw secret was written into the skill or support files.
- Confirm the generated skill is class-level enough to be reused by Codex, Claude Code, Hermes, OpenClaw, and MCP clients.
- Confirm final response names the skill action and candidate id/path.

## Forge Signals

${signals}

## Support Files

${supportFiles}

## Evidence Receipts

${receipts}
`;
}

export function buildSkillForgeDecision(input: SkillForgeInput): SkillForgeDecision {
  const profile = input.dataset.harnessProfiles.find(
    (item) => item.enabled && inScope(item, input.workspaceId, input.projectId) && (item.surface === "all" || item.surface === input.surface)
  );
  const threshold = profile?.rules.skillEveryNToolCalls ?? 8;
  const scoped = scopedReceipts(input);
  const receiptIds = scoped.ids;
  const compactReceiptIds = evidenceReceiptIds(receiptIds);
  const tuning = resolveSkillForgeTuning(input.dataset, input.workspaceId, input.projectId, input.tuning);
  const signals = buildSignals(input, scoped, threshold, tuning.weights);
  const bestSkillMatch = findBestExistingSkill(input, tuning.mergeThreshold);
  const loadedSkillMatch = isLoadedSkillMatch(bestSkillMatch?.skill, input.loadedSkillNames);
  const bestSkill = bestSkillMatch?.band === "new" && !loadedSkillMatch ? undefined : bestSkillMatch?.skill;
  if (!bestSkill && signals.length && !input.explicitHumanRequest) {
    signals.push(signal("existing-skill-gap", "No existing active skill clearly covers this workflow.", receiptIds, tuning.weights));
  }
  const proposedAction = bestSkillMatch?.band === "duplicate" && bestSkill && signals.length
    ? input.loadedSkillNames?.some((name) => slugifySkillName(name) === slugifySkillName(bestSkillMatch.skill.name))
      ? "update-loaded-skill"
      : "update-existing-skill"
    : chooseAction(input, signals, bestSkill);
  const firstMintBackpressure = autonomousFirstMintBackpressure(input, proposedAction);
  const newSkillDeferred = proposedAction === "create-umbrella-skill" && (input.allowNewSkillCandidate === false || firstMintBackpressure?.blocked === true);
  const action = newSkillDeferred ? "record-no-skill" : proposedAction;
  const awareness = outcomeAwareness(input, bestSkill);
  const confidence = confidenceFor(signals, awareness);
  const supportFiles = maybeSupportFile(action, bestSkill?.name, input, receiptIds);
  const candidateName = candidateNameFor(action, bestSkill, input);
  const description = descriptionFor(action, bestSkill, input);
  const triggerReason = triggerFor(action, signals, input);
  const shouldCreateCandidate = action !== "record-no-skill";
  const dedup = bestSkillMatch && (bestSkillMatch.band !== "new" || loadedSkillMatch)
    ? {
        skillId: bestSkillMatch.skill.id,
        skillName: bestSkillMatch.skill.name,
        similarity: Number(bestSkillMatch.similarity.toFixed(4)),
        thresholdBand: bestSkillMatch.band,
        recommendedAction:
          bestSkillMatch.band === "duplicate" && !awareness?.requiresReview ? "force-update" : bestSkillMatch.band === "new" ? "create-new" : "review-merge",
        embeddingProvider: bestSkillMatch.embeddingMetadata?.provider,
        embeddingModel: bestSkillMatch.embeddingMetadata?.model,
        embeddingInputVersion: bestSkillMatch.embeddingMetadata?.inputVersion,
        lowConfidence: bestSkillMatch.lowConfidence || undefined
      } satisfies NonNullable<SkillForgeDecision["dedup"]>
    : undefined;

  const decision: Omit<SkillForgeDecision, "draftScaffold"> = {
    shouldCreateCandidate,
    action,
    targetSkillId: bestSkill?.id,
    targetSkillName: bestSkill?.name,
    candidateName,
    description,
    triggerReason,
    confidence,
    rationale: shouldCreateCandidate
      ? "Durable procedural knowledge was detected. The connected agent should preserve it as an authored skill/update; default activation is staged unless the owner selected bounded private auto-promotion."
      : newSkillDeferred
        ? "A live closeout recorded durable procedural evidence, but brand-new skills require repeated Skill Forge cluster evidence before candidate creation."
      : "No durable procedural signal was strong enough to create or update a skill.",
    sourceReceiptIds: receiptIds,
    signals,
    supportFiles,
    dedup,
    evidence: {
      surface: input.surface,
      task: input.task,
      loadedSkillNames: input.loadedSkillNames ?? [],
      receiptScope: scoped.scope,
      sourceReceiptIds: compactReceiptIds,
      targetSkillId: bestSkill?.id,
      targetSkillName: bestSkill?.name,
      dedup,
      deferredNewSkillCandidate: newSkillDeferred
        ? {
            proposedAction,
            reason: firstMintBackpressure?.blocked ? "first-mint-backpressure" : "cluster-evidence-required",
            requiredEvidence: SKILL_FORGE_CLUSTER_EVIDENCE_FLOOR,
            firstMintBackpressure
          }
        : undefined,
      firstMintBackpressure,
      skillForgeTuning: {
        mergeThreshold: tuning.mergeThreshold,
        promptExemplars: tuning.promptExemplars,
        feedbackCount: tuning.feedbackCount,
        updatedAt: tuning.updatedAt
      },
      outcomeAwareness: awareness,
      observations: input.observations ?? []
    },
    noSkillReason: shouldCreateCandidate
      ? undefined
      : newSkillDeferred
        ? firstMintBackpressure?.blocked
          ? "New skill creation is capped for this trigger neighborhood until staged variants are reviewed or merged."
          : `New skill creation requires repeated cluster evidence (at least ${SKILL_FORGE_CLUSTER_EVIDENCE_FLOOR.minObservationCount} observations across ${SKILL_FORGE_CLUSTER_EVIDENCE_FLOOR.minSessionCount} sessions); this live closeout only recorded an observation.`
        : "No repeatable workflow, correction, error recovery, integration pattern, or receipt threshold was detected."
  };
  return {
    ...decision,
    draftScaffold: buildDraftScaffold(decision, input)
  };
}
