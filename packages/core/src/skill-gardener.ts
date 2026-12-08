import { createReceipt, sha256 } from "./receipt.js";
import { compareIsoInstants } from "./iso-instant.js";
import { forgeClusterProposalName, hasUneditedSkillForgeScaffold, slugifySkillName } from "./skills.js";
import { delegateTaskOnStore, type DelegationStore } from "./delegation.js";
import { DEFAULT_CODEX_FLEET_PROVIDER_ADAPTER } from "./fleet-lanes.js";
import {
  aggregateSkillForgeObservations,
  emitCrossActorClusterRecommendationsOnStore,
  type CrossActorRecommendationRecord
} from "./skill-forge-aggregation.js";
import { createForgeActionEvent } from "./skill-forge/action-ledger.js";
import {
  applySkillLifecycleActionOnStore,
  createSkillUsageRecord,
  defaultSkillForgeEmbeddingProvider,
  guardedCosineSimilarity,
  planSkillCuration,
  skillForgeEmbeddingMetadata,
  validateSkillCandidatePackage,
  type SkillForgeEmbeddingProvider,
  type SkillLifecycleStore
} from "./skill-forge.js";
import { resolveSkillForgeDedupThresholds } from "./skill-forge/embeddings.js";
import {
  evaluateAutonomousSkillPromotion,
  isAutonomousPromotionOrigin,
  resolveSkillAutonomyMode,
  type SkillAutonomyMode,
  type SkillPromotionGateDecision
} from "./skill-promotion-policy.js";
import { getDatasetHydrationDiagnostics } from "./store/hydration.js";
import { analyzeSkillStaleness, type SkillStalenessFinding, type SkillStalenessFindingKind } from "./skill-doctor.js";
import {
  compareSkillAttentionRecency,
  deriveSkillAttention,
  projectSkillAttentionRecords,
  skillAttentionRank,
  type SkillAttention
} from "./skill-forge/usage.js";
import { knobNumber } from "./tuning/accessors.js";
import type { HubTuning } from "./tuning/types.js";
import type {
  ForgeActionEvent,
  AgentSurface,
  HubDataset,
  ResourceScope,
  SkillCandidate,
  SkillCurationAction,
  SkillCurationPlan,
  SkillEmbeddingMetadata,
  SkillForgeCluster,
  SkillImprovementRecommendation,
  SkillImprovementRecommendationSource,
  SkillImprovementRecommendationStatus,
  SkillImprovementVerdict,
  SkillUsageRecord,
  ToolCallReceipt,
  UUID
} from "./types.js";

export type GardenerConfig = {
  enabled: boolean;
  intervalHours: number;
  minIdleHours: number;
  maxRecommendationsPerPass: number;
  inProgressStaleHours: number;
  repairProviderAdapter: string;
  /**
   * PRLAND-0923-F3: days after which a dismissal lapses and the row is re-queued if any signal
   * still fires (`settings.gardener.dismissalExpiryDays`, default 90). `0` keeps a dismissal until a
   * finding it did not cover fires; a new finding reopens the row whatever this is set to.
   */
  dismissalExpiryDays: number;
  /**
   * Review fix (wave2-0924): the fewest ratings recorded after a repair before its outcome window
   * can confirm it (`settings.gardener.outcomeConfirmMinRatings`, a positive integer, default 3).
   * Fewer keeps the row in its pending window: no evidence is not evidence of a fix.
   */
  outcomeConfirmMinRatings: number;
  /**
   * The largest misled+stale share among those ratings that still confirms
   * (`settings.gardener.outcomeConfirmMaxFailureShare`, 0..1, default 0.25). From
   * `outcomeConfirmMinRatings` ratings on, a higher share reopens the row (round-2 R2-1); below it
   * the absolute two-misled-or-one-stale rule does.
   */
  outcomeConfirmMaxFailureShare: number;
};

export type SkillImprovementStore = {
  snapshot(): HubDataset;
  appendForgeActionEvent(event: ForgeActionEvent): ForgeActionEvent;
  appendSkillImprovement(recommendation: SkillImprovementRecommendation): SkillImprovementRecommendation;
  appendSkillForgeCluster(cluster: HubDataset["skillForgeClusters"][number]): HubDataset["skillForgeClusters"][number];
  appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt;
};

/** Stable identifiers for the deliberate refusals {@link resolveSkillImprovementOnStore} can raise. */
export type SkillImprovementRefusalCode =
  | "scope_required"
  | "improvement_not_found"
  | "dismissal_reason_required"
  | "cluster_requires_skill"
  | "skill_target_required"
  | "contribution_required"
  | "probe_context_required"
  | "source_signals_still_fire";

/**
 * A deliberate resolution refusal, distinct from a store or verification implementation failure.
 *
 * `message` keeps the full diagnostic text (improvement id, the source details that still fire)
 * for the CLI, MCP, receipts and logs. `publicMessage` is the hub-authored sentence a surface
 * answering an untrusted client may render: it names no id and quotes no stored source detail.
 * Such a surface classifies by `instanceof` and `code`, never by the wording of an exception.
 */
export class SkillImprovementRefusalError extends Error {
  constructor(
    readonly code: SkillImprovementRefusalCode,
    message: string,
    readonly publicMessage: string = message
  ) {
    super(message);
    this.name = "SkillImprovementRefusalError";
  }
}

/**
 * skill-usage-priority.v0: a queued recommendation carrying the DERIVED attention summary for
 * its skill. The field is additive and advisory — it orders the queue and rides the pass report;
 * it opens no recommendation of its own and changes no existing source kind's semantics.
 */
export type AttentionRankedRecommendation = SkillImprovementRecommendation & { attention?: SkillAttention };

/**
 * skill-usage-priority.v0: the durable shape of a recommendation. `attention` is recomputed every
 * pass and is never state, so every `appendSkillImprovement` from the gardener goes through here —
 * otherwise the JSONL journal (and the in-process dataset of every store) would carry a summary
 * that is stale by the next pass.
 */
function withoutAttention(recommendation: SkillImprovementRecommendation): SkillImprovementRecommendation {
  const { attention: _attention, ...durable } = recommendation as AttentionRankedRecommendation;
  return durable;
}

export type SkillImprovementWorkItemKind =
  | "merge-authoring"
  | "repair-authoring"
  | "redescribe"
  | "re-embed"
  | "archive"
  | "restore"
  | "eligibility-change"
  | "promote-review"
  | "ingest-bridge"
  | "diagnose-derank";

export type SkillImprovementWorkItemOwner = "hub-auto" | "delegate" | "human";

/**
 * Additive runtime fields carried by reconciler work items. They remain optional so
 * legacy gardener and Forge-inbox rows continue to hydrate without a backfill.
 */
export type SkillImprovementWorkItemRecommendation = SkillImprovementRecommendation & {
  kind?: SkillImprovementWorkItemKind;
  owner?: SkillImprovementWorkItemOwner;
  evidenceHash?: string;
  donePredicate?: Record<string, unknown>;
  ttlExpiresAt?: string;
  escalatedAt?: string;
  metadata?: Record<string, unknown>;
};

/**
 * Stable identity for a skill-targeted reconciler work item. Evidence deliberately
 * stays out of the seed so refreshing evidence upserts the same logical item.
 */
export function skillImprovementWorkItemId(skillId: UUID, kind: SkillImprovementWorkItemKind): UUID {
  return `skill_improve_${sha256({ skillId, kind }).slice(0, 24)}`;
}

// D3 autonomy actuation needs the lifecycle write primitives (candidate/usage/tombstone
// appends + resource versioning + checkpoints) so the gardener can promote and reversibly
// archive staged candidates under the SAME discipline as applySkillLifecycleActionOnStore.
// Every real store passed here (in-memory/jsonl/supabase) implements the full HubStore, so
// widening is type-safe at all call sites.
export type RunGardenerPassStore = SkillImprovementStore & DelegationStore & SkillLifecycleStore;

export interface BuildSkillImprovementQueueOptions {
  workspaceId?: UUID;
  projectId?: UUID;
  now?: string;
  doctorFindings?: SkillStalenessFinding[];
  curationPlans?: SkillCurationPlan[];
  /** Missing-tool coverage can be withheld when the governed catalog did not hydrate. */
  probedStalenessKinds?: ReadonlySet<SkillStalenessFindingKind>;
  // D5 candidate-pool near-duplicate detection uses this provider (defaults to the deterministic
  // lexical provider) to embed staged candidates that carry no cached vector.
  embeddingProvider?: SkillForgeEmbeddingProvider;
  tuning?: HubTuning;
  /** skill-usage-priority.v0 counting window in days; defaults to 30. */
  attentionWindowDays?: number;
}

export interface BuildSkillForgeImprovementQueueOptions {
  workspaceId: UUID;
  projectId?: UUID;
  now?: string;
  minObservationCount?: number;
  minSessionCount?: number;
  clusterIds?: readonly UUID[];
}

export interface SkillDoctorProbeOptions {
  fsProbe?: (path: string) => boolean;
  cliVerbs?: Iterable<string>;
  toolNames?: Iterable<string>;
}

export interface ResolveSkillImprovementInput {
  workspaceId?: UUID;
  projectId?: UUID;
  id: UUID;
  resolution: "resolved" | "dismissed";
  actorId: UUID;
  reason?: string;
  now?: string;
  doctorFindings?: SkillStalenessFinding[];
  curationPlans?: SkillCurationPlan[];
  tuning?: HubTuning;
  outcomeWindowDays?: number;
  idempotencyKey?: string;
}

export interface RunGardenerPassInput extends SkillDoctorProbeOptions {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  apply?: boolean;
  now?: string;
  repairProviderAdapter?: string;
  doctorFindings?: SkillStalenessFinding[];
  /** Coverage of caller-supplied findings; a finding list alone cannot prove a probe ran. */
  probedStalenessKinds?: ReadonlySet<SkillStalenessFindingKind>;
  curationPlans?: SkillCurationPlan[];
  tuning?: HubTuning;
  idempotencyKey?: string;
  /**
   * SEC-05A fail-closed seam for the gardener's own autonomous candidate→active promotion
   * (see `runAutonomousPromotionPass`). Shipped default is `false` and stays `false`: this is
   * an in-process option only, deliberately readable from NO env var and NO workspace knob, so
   * the closed release boundary cannot be flipped by configuration or by a hostile dataset.
   * Its only purpose is to let the promotion actuator be exercised under test; every production
   * caller passes nothing.
   *
   * Be precise about the surface: `index.ts` re-exports this module, so this is a PUBLIC optional
   * input on an exported `@serai/core` function, not a private flag — any in-process caller can
   * set it. What keeps SEC-05A closed is the default plus the in-repo source scan in
   * `test/skill-gardener.test.ts` that fails if any `src`/`scripts` file passes it `true` or
   * spreads an unvalidated record into `runGardenerPassOnStore`. W4 opens it deliberately.
   */
  packageBoundActivationAvailable?: boolean;
}

const DEFAULT_GARDENER_REPAIR_PROVIDER_ADAPTER = DEFAULT_CODEX_FLEET_PROVIDER_ADAPTER;
const DEFAULT_LOW_EFFECTIVENESS_OUTCOME_WINDOW_DAYS = 14;
const DEFAULT_IN_PROGRESS_STALE_HOURS = 48;
const DEFAULT_DISMISSAL_EXPIRY_DAYS = 90;
const DEFAULT_OUTCOME_CONFIRM_MIN_RATINGS = 3;
const DEFAULT_OUTCOME_CONFIRM_MAX_FAILURE_SHARE = 0.25;
/**
 * Round-2 review fix R2-1: the newest ratings judged on their own, so a regression after a long
 * healthy run is not diluted by it. At least `outcomeConfirmMinRatings` of them.
 */
const OUTCOME_RECENT_RATINGS = 20;
/**
 * Round-2 review fix R2-4: ratings are self-reported at every closeout, so one lane (the repairing
 * one included) could confirm a repair alone across a few Stop hooks. A confirmation needs ratings
 * from at least this many distinct sessions (capped at the minimum sample).
 */
const OUTCOME_CONFIRM_MIN_SESSIONS = 2;

const warnedGardenerSettings = new Set<string>();

/**
 * A gardener setting that is present but not the type it must be falls back to its default, and
 * says so once per distinct value (bounded: settings are operator-written, but a process can see
 * many workspaces). Silent coercion is what made `""`, `false` and `[]` mean "never expire".
 */
function gardenerSetting(
  config: Record<string, unknown>,
  key: string,
  fallback: number,
  accept: (value: number) => boolean,
  expected: string
): number {
  const value = config[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value === "number" && Number.isFinite(value) && accept(value)) return value;
  const warnKey = `${key}:${typeof value}:${String(value)}`;
  if (!warnedGardenerSettings.has(warnKey)) {
    if (warnedGardenerSettings.size >= 64) warnedGardenerSettings.clear();
    warnedGardenerSettings.add(warnKey);
    console.warn(`[serai] settings.gardener.${key} must be ${expected}; ignoring ${JSON.stringify(value) ?? String(value)} and using ${fallback}.`);
  }
  return fallback;
}

/**
 * The absolute low-effectiveness threshold: two `misled` or one `stale` rating. The queue applies it
 * to a usage row's lifetime counters to OPEN a row. After an intervention it is only the rule for a
 * sample below `outcomeConfirmMinRatings`; from there on the failure share decides
 * (`outcomeSampleFails`).
 */
function lowEffectivenessFires(outcomes: { misled?: number; stale?: number }): boolean {
  return (outcomes.misled ?? 0) >= 2 || (outcomes.stale ?? 0) >= 1;
}

/**
 * What a delegated lane may write into a skill body (the #34 capture policy).
 *
 * A signal explains what to fix, not what to record: only reusable procedure belongs in a skill,
 * which is procedural memory — not a log of what went wrong in one session, not a fact store, not
 * a receipt. Modelled on the Hermes agent's do-not-capture rules for its background skill review.
 * The in-session twin is `.agents/skills/serai-skill-forge/SKILL.md` ("Bad captures",
 * "Negative-Capture List"); keep the two in step.
 *
 * Every delegated lane that can author or rewrite a skill body carries these rules verbatim: the
 * gardener repair lane below (`GARDENER_REPAIR_CAPTURE_POLICY`) and the closeout skill-reflection
 * lane (`skill-reflection.ts`). PRLAND-0923-F4: the reflection lane used to author candidates with
 * none of them. It lives here, not in a module of its own, because both lanes are already on the
 * slim hook's eager import graph (`CORE_MODULE_CEILING` in `apps/cli/test/hook-import-graph.test.ts`).
 */
export const SKILL_BODY_CAPTURE_POLICY: readonly string[] = [
  "Capture policy: write only reusable procedure that a future session can act on without this session's context.",
  "Do not write environment or tooling failures (missing binaries, network, permissions, quotas) into a skill body.",
  "Do not write negative claims that a tool, command, or path does not work; record the working route instead.",
  "Do not write unresolved dead ends, partial investigations, or session-specific paths, identifiers, and timings.",
  "Never write secrets, tokens, credentials, or environment variable values, even redacted; naming the variable and the config step that sets it is fine."
];

// What a repair may write into a skill body: the shared `SKILL_BODY_CAPTURE_POLICY` above plus two
// rules that describe this module's own mechanics (stalled-delegation reactivation, one sticky row
// per skill, lifetime outcome counters, what a dismissal covers and when it lapses
// (`reopenDismissedRecommendations`), doctor finding kinds): change those two with it.
export const GARDENER_REPAIR_CAPTURE_POLICY: readonly string[] = [
  ...SKILL_BODY_CAPTURE_POLICY,
  "If the only lesson is an environment condition, do not edit the skill body, and do not leave the row untouched either: an in-progress row with no linked skill contribution is re-delegated as a stalled delegation after the stale window, and a misled/stale outcome signal never clears on its own because those counters only increase. Dismiss it with hub_resolve_skill_improvement (resolution dismissed, the environment cause as the reason), and only when the skill text is still correct: a dismissal covers only the findings the row carries when you dismiss it, so the gardener reopens the row for a later finding it did not cover (always for a new safety-rescan or doctor finding) and re-queues it once the dismissal expires if its signals still fire.",
  "A skill doctor finding (missing-path, dead-command, missing-tool) is treated as a defect in the skill text, not as an environment condition: repair the reference instead of dismissing the row."
];
const HOUR_MS = 60 * 60 * 1000;

function inScope(resource: { workspaceId: UUID; projectId?: UUID; scope?: ResourceScope }, input: { workspaceId: UUID; projectId?: UUID }): boolean {
  if (resource.workspaceId !== input.workspaceId) return false;
  if (resource.scope === "global" || !resource.projectId) return true;
  return Boolean(input.projectId && resource.projectId === input.projectId);
}

/** Hermes owns scheduling and local mutation for candidates stamped with this custody marker. */
export function hasHermesNativeLifecycleCustody(skill: SkillCandidate): boolean {
  return Boolean(
    skill.evidence &&
    typeof skill.evidence === "object" &&
    !Array.isArray(skill.evidence) &&
    (skill.evidence as Record<string, unknown>).lifecycleAuthority === "hermes-native"
  );
}

function sourceKey(source: SkillImprovementRecommendationSource): string {
  return `${source.kind}:${source.detail}:${source.evidence ?? ""}`;
}

function isSkillTargetedImprovement(
  recommendation: SkillImprovementRecommendation
): recommendation is SkillImprovementRecommendation & { skillId: UUID; clusterId?: undefined } {
  return Boolean(recommendation.skillId && !recommendation.clusterId);
}

function addDaysIso(now: string, days: number): string {
  const parsed = Date.parse(now);
  const base = Number.isFinite(parsed) ? parsed : Date.now();
  return new Date(base + Math.max(1, Math.floor(days)) * 24 * 60 * 60 * 1000).toISOString();
}

function parseIsoMillis(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function isAtLeastHoursOld(since: string, now: string, hours: number): boolean {
  const sinceMs = parseIsoMillis(since);
  const nowMs = parseIsoMillis(now);
  if (sinceMs === undefined || nowMs === undefined) return false;
  return nowMs - sinceMs >= Math.max(0, hours) * HOUR_MS;
}

function sourceSignal(source: SkillImprovementRecommendationSource) {
  return {
    kind: source.kind,
    detail: source.detail,
    evidence: source.evidence
  };
}

function mergeSources(
  existing: SkillImprovementRecommendationSource[],
  additions: SkillImprovementRecommendationSource[]
): SkillImprovementRecommendationSource[] {
  const sources = [...existing];
  for (const source of additions) {
    if (!sources.some((item) => sourceKey(item) === sourceKey(source))) sources.push(source);
  }
  return sources;
}

function remainingSourceSignals(
  source: SkillImprovementRecommendationSource,
  currentSources: SkillImprovementRecommendationSource[]
): SkillImprovementRecommendationSource[] {
  if (source.kind === "low-effectiveness") return [];
  // A size finding a row still carries under its earlier `safety-rescan` label is answered by the
  // rescan's `size-limit` source: without this the row would verify as repaired while the body is
  // still over budget, only because the label changed before a pass rewrote the row.
  if (isLegacySizeLimitSource(source)) return currentSources.filter((current) => current.kind === "size-limit");
  // `size-limit` like `safety-rescan`: its detail carries the measured size, so a body that is
  // shorter but still over budget is the same signal still firing, under a different key.
  if (source.kind === "safety-rescan" || source.kind === "near-duplicate" || source.kind === "size-limit") {
    return currentSources.filter((current) => current.kind === source.kind);
  }
  return currentSources.filter((current) => sourceKey(current) === sourceKey(source));
}

function verifiedResolutionSources(
  existing: SkillImprovementRecommendation,
  current: SkillImprovementRecommendation | undefined,
  input: ResolveSkillImprovementInput,
  now: string
): SkillImprovementRecommendationSource[] {
  const currentSources = current?.sources ?? [];
  const blocking: Array<{ source: SkillImprovementRecommendationSource; remaining: SkillImprovementRecommendationSource[] }> = [];
  const outcomeWindowDays = input.outcomeWindowDays ?? DEFAULT_LOW_EFFECTIVENESS_OUTCOME_WINDOW_DAYS;
  const sources = existing.sources.map((source) => {
    if (source.kind === "low-effectiveness") {
      return {
        ...source,
        verification: {
          checkedAt: now,
          result: "pending-outcome-window" as const,
          detail: "Low-effectiveness needs future outcome data after the repair before it can be confirmed.",
          pendingUntil: addDaysIso(now, outcomeWindowDays)
        }
      };
    }
    const remaining = remainingSourceSignals(source, currentSources);
    if (remaining.length > 0) {
      blocking.push({ source, remaining });
      return source;
    }
    return {
      ...source,
      verification: {
        checkedAt: now,
        result: "passed" as const,
        detail: "The source signal that opened this improvement no longer fires."
      }
    };
  });
  if (blocking.length > 0) {
    const summary = blocking
      .map(({ source, remaining }) =>
        `${source.kind} "${source.detail}" still fires as ${remaining.map((item) => `"${item.detail}"`).join(", ")}`
      )
      .join("; ");
    throw new SkillImprovementRefusalError(
      "source_signals_still_fire",
      `Skill improvement ${existing.id} is not verified: source signals still fire (${summary}).`,
      "Skill improvement is not verified: source signals still fire. Repair the source signals before resolving it."
    );
  }
  return sources;
}

function verificationResults(sources: SkillImprovementRecommendationSource[]): string[] {
  return sources.map((source) => `${source.kind}:${source.verification?.result ?? "not-checked"}`);
}

function appendSkillImprovementVerificationReceipt(
  store: SkillImprovementStore,
  existing: SkillImprovementRecommendation,
  input: ResolveSkillImprovementInput,
  now: string,
  status: "executed" | "failed",
  output: Record<string, unknown>
): ToolCallReceipt {
  return store.appendReceipt(createReceipt({
    workspaceId: existing.workspaceId,
    projectId: existing.projectId,
    actorId: input.actorId,
    toolName: "hub_verify_skill_improvement",
    riskLevel: "write",
    status,
    completedAt: now,
    idempotencyKey: input.idempotencyKey ? `${input.idempotencyKey}:hub_verify_skill_improvement` : undefined,
    input: {
      improvementId: existing.id,
      skillId: existing.skillId,
      resolution: input.resolution,
      sourceKinds: existing.sources.map((source) => source.kind),
      doctorFindingsProvided: input.doctorFindings !== undefined,
      curationPlansProvided: input.curationPlans !== undefined
    },
    outputHash: sha256(output),
    metadata: {
      improvementId: existing.id,
      skillId: existing.skillId,
      resolution: input.resolution,
      verificationStatus: status,
      resultSummary: output.results,
      error: output.error
    }
  }));
}

function assertStalenessVerificationHasProbeContext(
  existing: SkillImprovementRecommendation,
  input: ResolveSkillImprovementInput
): void {
  if (!existing.sources.some((source) => source.kind === "staleness")) return;
  if (input.doctorFindings !== undefined) return;
  throw new SkillImprovementRefusalError(
    "probe_context_required",
    "Resolving a staleness skill improvement requires caller-supplied doctor findings with probe context."
  );
}

function sourceFromCurationReason(reason: string): SkillImprovementRecommendationSource["kind"] {
  return reason.toLowerCase().includes("merge") ? "near-duplicate" : "curation";
}

// ctx-audit-v1 P4c: map an already-decided curation action to a verdict. Only the
// two DECISIVE curation outcomes carry a verdict — archive means the skill should be
// deprecated, merge-into-umbrella means it should be merged. `mark-stale`/`keep` are
// not decisions (they queue review), so they leave the verdict null. This reuses the
// curation plan's existing ruling; it never runs new decision logic. `split` exists in
// the verdict enum but the SPLIT operation is intentionally unbuilt, so it is never
// emitted here.
function verdictFromCurationAction(action: SkillCurationAction, now: string): SkillImprovementVerdict | undefined {
  const kind = action.type === "archive"
    ? "deprecate"
    : action.type === "merge-into-umbrella"
      ? "merge"
      : undefined;
  if (!kind) return undefined;
  return { kind, reason: `curation ${action.type}: ${action.reason}`, decidedAt: now };
}

function skillTrustLevel(skill: Pick<SkillCandidate, "origin">): "allowlisted" | "unknown" {
  return skill.origin === "human" || skill.origin === "hub-provided" ? "allowlisted" : "unknown";
}

/** The validator's advisory body-budget finding kind, and the source kind the rescan gives it. */
const SIZE_LIMIT_FINDING_KIND = "size-limit";

/**
 * A size finding as rows written before the `size-limit` source kind carry it: the rescan used to
 * tag every validation finding `safety-rescan`, with the finding's severity and kind leading the
 * detail. Read as a size finding wherever the two kinds are told apart, so such a row neither
 * keeps its place in the safety tier nor reopens once only because the label changed.
 */
function isLegacySizeLimitSource(source: SkillImprovementRecommendationSource): boolean {
  return source.kind === "safety-rescan" && typeof source.detail === "string" &&
    source.detail.startsWith(`warn: ${SIZE_LIMIT_FINDING_KIND}: `);
}

function safetyRescanSources(skill: SkillCandidate): SkillImprovementRecommendationSource[] {
  const validation = validateSkillCandidatePackage({
    name: skill.name,
    description: skill.description,
    triggerReason: skill.triggerReason,
    evidence: skill.evidence,
    draftManifest: skill.draftManifest,
    draftContent: skill.draftContent,
    trustLevel: skillTrustLevel(skill)
  });
  const sources: SkillImprovementRecommendationSource[] = [];
  const blockFindingErrors = new Set<string>();
  for (const finding of validation.findings ?? []) {
    if (finding.severity === "block") blockFindingErrors.add(`${finding.kind}: ${finding.detail}`);
    sources.push({
      // SKR-26. The body-budget finding is advisory (the validator only ever reports it as a
      // warning) and says nothing about what the body does, so it is not a safety finding: it
      // opens a row under its own kind, outside the safety tier. A blocking finding of that name
      // would not be advisory and stays where every other finding is.
      kind: finding.kind === SIZE_LIMIT_FINDING_KIND && finding.severity !== "block" ? "size-limit" : "safety-rescan",
      detail: `${finding.severity}: ${finding.kind}: ${finding.detail}`,
      evidence: `validation:${validation.normalizedName}`
    });
  }
  for (const error of validation.errors) {
    if (blockFindingErrors.has(error)) continue;
    sources.push({
      kind: "safety-rescan",
      detail: `error: ${error}`,
      evidence: `validation:${validation.normalizedName}`
    });
  }
  return sources;
}

function defaultToolNames(dataset: HubDataset): string[] | undefined {
  const diagnostics = getDatasetHydrationDiagnostics(dataset);
  if (diagnostics?.degradedFacets?.some((facet) => facet === "tools" || facet === "capabilities") ||
      diagnostics?.tables.some((table) =>
        (table.collection === "tools" || table.facet === "tools" || table.facet === "capabilities") &&
        (table.status === "absent" || table.status === "degraded"))) return undefined;
  const names = new Set<string>();
  for (const tool of dataset.tools ?? []) {
    names.add(tool.name);
    if (tool.providerToolSlug) names.add(tool.providerToolSlug);
  }
  return [...names];
}

export function buildSkillDoctorFindings(
  dataset: HubDataset,
  options: { workspaceId?: UUID; projectId?: UUID } & SkillDoctorProbeOptions = {}
): SkillStalenessFinding[] {
  const requestedScope = options.workspaceId ? { workspaceId: options.workspaceId, projectId: options.projectId } : undefined;
  const inRequestedScope = (resource: { workspaceId: UUID; projectId?: UUID; scope?: ResourceScope }) =>
    !requestedScope || inScope(resource, requestedScope);
  const catalogNames = defaultToolNames(dataset);
  const toolNames = options.toolNames ?? catalogNames;
  return dataset.skills
    .filter((skill) => skill.status === "active")
    .filter(inRequestedScope)
    .flatMap((skill) => analyzeSkillStaleness({
      skill,
      fsProbe: options.fsProbe,
      cliVerbs: options.cliVerbs,
      toolNames,
      missingToolProbeAvailable: catalogNames !== undefined
    }));
}

function upsertSource(
  bySkill: Map<UUID, SkillImprovementRecommendation>,
  skill: Pick<SkillCandidate, "id" | "workspaceId" | "projectId" | "scope" | "name">,
  source: SkillImprovementRecommendationSource,
  now: string
): void {
  const existing = bySkill.get(skill.id);
  if (!existing) {
    bySkill.set(skill.id, {
      id: `skill_improve_${sha256({ skillId: skill.id }).slice(0, 24)}`,
      workspaceId: skill.workspaceId,
      projectId: skill.projectId,
      scope: skill.scope,
      skillId: skill.id,
      skillName: skill.name,
      sources: [source],
      verdict: null,
      status: "open",
      createdAt: now,
      updatedAt: now
    });
    return;
  }
  if (!existing.sources.some((item) => sourceKey(item) === sourceKey(source))) existing.sources.push(source);
  existing.updatedAt = now;
}

export function isAutoCurationEligible(skill: Pick<SkillCandidate, "origin"> & { metadata?: Record<string, unknown> }, usage?: { pinned?: boolean }): boolean {
  if (usage?.pinned === true) return false;
  if (skill.metadata?.pinned === true) return false;
  return skill.origin === "background-review" || skill.origin === "gardener";
}

export function gardenerConfigFromWorkspace(workspace: { settings?: Record<string, unknown> } | undefined): GardenerConfig {
  const raw = workspace?.settings?.gardener;
  const config = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const intervalHours = Number(config.intervalHours ?? 168);
  const minIdleHours = Number(config.minIdleHours ?? 2);
  const maxRecommendationsPerPass = Number(config.maxRecommendationsPerPass ?? 25);
  const inProgressStaleHours = Number(config.inProgressStaleHours ?? config.staleInProgressHours ?? DEFAULT_IN_PROGRESS_STALE_HOURS);
  const repairProviderAdapter = typeof config.repairProviderAdapter === "string" && config.repairProviderAdapter.trim()
    ? config.repairProviderAdapter.trim()
    : DEFAULT_GARDENER_REPAIR_PROVIDER_ADAPTER;
  return {
    enabled: config.enabled === true,
    intervalHours: Number.isFinite(intervalHours) && intervalHours > 0 ? intervalHours : 168,
    minIdleHours: Number.isFinite(minIdleHours) && minIdleHours >= 0 ? minIdleHours : 2,
    maxRecommendationsPerPass: Number.isFinite(maxRecommendationsPerPass) && maxRecommendationsPerPass >= 0
      ? Math.floor(maxRecommendationsPerPass)
      : 25,
    inProgressStaleHours: Number.isFinite(inProgressStaleHours) && inProgressStaleHours >= 0
      ? inProgressStaleHours
      : DEFAULT_IN_PROGRESS_STALE_HOURS,
    repairProviderAdapter,
    // Review finding 8: only a non-negative integer. `Number()` used to turn "", false and [] into 0
    // (never expire), true into 1 day, and 0.01 into ~14 minutes.
    dismissalExpiryDays: gardenerSetting(
      config,
      "dismissalExpiryDays",
      DEFAULT_DISMISSAL_EXPIRY_DAYS,
      (value) => Number.isInteger(value) && value >= 0,
      "a non-negative integer"
    ),
    outcomeConfirmMinRatings: gardenerSetting(
      config,
      "outcomeConfirmMinRatings",
      DEFAULT_OUTCOME_CONFIRM_MIN_RATINGS,
      (value) => Number.isInteger(value) && value >= 1,
      "a positive integer"
    ),
    outcomeConfirmMaxFailureShare: gardenerSetting(
      config,
      "outcomeConfirmMaxFailureShare",
      DEFAULT_OUTCOME_CONFIRM_MAX_FAILURE_SHARE,
      (value) => value >= 0 && value <= 1,
      "a number from 0 to 1"
    )
  };
}

function resolveGardenerRepairProviderAdapter(input: RunGardenerPassInput, config: GardenerConfig): string {
  return typeof input.repairProviderAdapter === "string" && input.repairProviderAdapter.trim()
    ? input.repairProviderAdapter.trim()
    : config.repairProviderAdapter;
}

function candidateNearDupText(candidate: SkillCandidate): string {
  return [candidate.name, candidate.description, candidate.triggerReason].filter(Boolean).join(" ");
}

// skills.continuous-learning.v1 D5 — parallel near-duplicate STAGED candidates must surface as
// improvement rows instead of silently piling up. Detection is scoped to the lifecycle-owned,
// non-pinned, non-forked candidate pool (the pool that can actually accumulate dupes); custody-
// protected origins (human/imported/hub-provided) and intentional acknowledged forks (duplicateOf)
// are left untouched — the same custody rules the P3 hygiene/promotion paths honor. Each side of a
// near-dup pair gets a near-duplicate source keyed to its OWN candidate id (FK-safe: staged
// candidates are skill_candidates rows). The active-skill sources above are untouched.
function upsertStagedCandidateNearDuplicateSources(
  bySkill: Map<UUID, SkillImprovementRecommendation>,
  dataset: HubDataset,
  requestedScope: { workspaceId: UUID; projectId?: UUID } | undefined,
  provider: SkillForgeEmbeddingProvider,
  mergeCandidateThreshold: number,
  now: string
): void {
  const inRequestedScope = (resource: { workspaceId: UUID; projectId?: UUID; scope?: ResourceScope }) =>
    !requestedScope || inScope(resource, requestedScope);
  const candidates = dataset.skills.filter((skill) =>
    skill.status === "candidate" &&
    inRequestedScope(skill) &&
    !hasHermesNativeLifecycleCustody(skill) &&
    isAutonomousPromotionOrigin(skill.origin) &&
    skill.metadata?.pinned !== true &&
    !skill.duplicateOf
  );
  if (candidates.length < 2) return;
  const providerMetadata = skillForgeEmbeddingMetadata({
    provider: provider.name,
    model: provider.model,
    inputVersion: provider.inputVersion,
    dims: provider.dimensions
  });
  const vectors = new Map<UUID, { vector: number[]; metadata: SkillEmbeddingMetadata }>();
  const vectorFor = (candidate: SkillCandidate): { vector: number[]; metadata: SkillEmbeddingMetadata } => {
    const cached = vectors.get(candidate.id);
    if (cached) return cached;
    const entry = {
      vector: candidate.embedding ?? provider.embedText(candidateNearDupText(candidate)),
      metadata: candidate.embeddingMetadata ?? providerMetadata
    };
    vectors.set(candidate.id, entry);
    return entry;
  };
  const sorted = candidates.slice().sort((left, right) => left.id.localeCompare(right.id));
  for (let i = 0; i < sorted.length; i += 1) {
    for (let j = i + 1; j < sorted.length; j += 1) {
      const a = sorted[i]!;
      const b = sorted[j]!;
      const left = vectorFor(a);
      const right = vectorFor(b);
      const guarded = guardedCosineSimilarity({ left: left.vector, right: right.vector, leftMetadata: left.metadata, rightMetadata: right.metadata });
      if (!guarded.comparable || guarded.similarity < mergeCandidateThreshold) continue;
      const detailFor = (peer: SkillCandidate) =>
        `staged candidate near-duplicate of "${peer.name}" (similarity ${guarded.similarity.toFixed(2)}); review or merge before both are promoted.`;
      upsertSource(bySkill, a, { kind: "near-duplicate", detail: detailFor(b), evidence: `candidateId=${b.id}` }, now);
      upsertSource(bySkill, b, { kind: "near-duplicate", detail: detailFor(a), evidence: `candidateId=${a.id}` }, now);
    }
  }
}

/**
 * skill-usage-priority.v0: derive attention from the in-scope usage rows and outcome events. One
 * helper so the queue builder and the pass's recovered rows (reactivated / reopened, which never
 * go through the builder) read the same records with the same scope rule.
 */
/**
 * Repair-order tier: a row carrying any `safety-rescan` source sorts ahead of every other row, in
 * the queue builder and again across the pass's recovered + fresh candidates, before attention or
 * recovery precedence is considered. Lower sorts first. An advisory `size-limit` source does not
 * put a row in this tier (nor does the same finding under its earlier `safety-rescan` label).
 */
function safetyRescanTier(recommendation: SkillImprovementRecommendation): number {
  return recommendation.sources.some((source) => source.kind === "safety-rescan" && !isLegacySizeLimitSource(source)) ? 0 : 1;
}

function deriveInScopeSkillAttention(
  dataset: HubDataset,
  requestedScope: { workspaceId: UUID; projectId?: UUID } | undefined,
  now: string,
  windowDays?: number
): Map<UUID, SkillAttention> {
  const inRequestedScope = (resource: { workspaceId: UUID; projectId?: UUID; scope?: ResourceScope }) =>
    !requestedScope || inScope(resource, requestedScope);
  return deriveSkillAttention(
    projectSkillAttentionRecords({
      usage: (dataset.skillUsage ?? []).filter(inRequestedScope),
      outcomeEvents: (dataset.skillOutcomeEvents ?? []).filter(inRequestedScope),
      attributionEvents: (dataset.skillAttributionEvents ?? []).filter(inRequestedScope)
    }),
    { now, windowDays }
  );
}

export function buildSkillImprovementQueue(
  dataset: HubDataset,
  options: BuildSkillImprovementQueueOptions = {}
): AttentionRankedRecommendation[] {
  const now = options.now ?? new Date().toISOString();
  const bySkill = new Map<UUID, AttentionRankedRecommendation>();
  const requestedScope = options.workspaceId ? { workspaceId: options.workspaceId, projectId: options.projectId } : undefined;
  const inRequestedScope = (resource: { workspaceId: UUID; projectId?: UUID; scope?: ResourceScope }) =>
    !requestedScope || inScope(resource, requestedScope);
  const skills = new Map(
    dataset.skills
      .filter((skill) => skill.status === "active")
      .filter((skill) => !hasHermesNativeLifecycleCustody(skill))
      .filter(inRequestedScope)
      .map((skill) => [skill.id, skill])
  );

  for (const finding of options.doctorFindings ?? []) {
    if (finding.kind === "missing-tool" && options.probedStalenessKinds &&
        !options.probedStalenessKinds.has("missing-tool")) continue;
    const skill = skills.get(finding.skillId);
    if (!skill) continue;
    upsertSource(bySkill, skill, {
      kind: "staleness",
      detail: `${finding.kind}: ${finding.detail}`,
      evidence: finding.evidence
    }, now);
  }

  for (const usage of dataset.skillUsage ?? []) {
    if (!inRequestedScope(usage)) continue;
    const outcomes = usage.outcomes;
    if (!outcomes || !lowEffectivenessFires(outcomes)) continue;
    const skill = skills.get(usage.skillId);
    if (!skill) continue;
    upsertSource(bySkill, skill, {
      kind: "low-effectiveness",
      detail: `recorded outcomes indicate review is needed (misled ${outcomes.misled ?? 0}, stale ${outcomes.stale ?? 0})`
    }, now);
  }

  for (const plan of options.curationPlans ?? []) {
    if (!inRequestedScope(plan)) continue;
    for (const action of plan.actions) {
      if (action.type === "keep") continue;
      const skill = skills.get(action.skillId);
      if (!skill) continue;
      upsertSource(bySkill, skill, {
        kind: sourceFromCurationReason(action.reason),
        detail: `${action.type}: ${action.reason}`,
        evidence: action.targetSkillId ? `targetSkillId=${action.targetSkillId}` : undefined
      }, now);
      // Attach the curation verdict once decided (first decisive action wins,
      // deterministic by action order); a later staleness/safety source never clears it.
      const verdict = verdictFromCurationAction(action, now);
      if (verdict) {
        const recommendation = bySkill.get(skill.id);
        if (recommendation && !recommendation.verdict) recommendation.verdict = verdict;
      }
    }
  }

  // D6 dual-locality: a slug/canonicalKey collision surfaces as a skillSyncStates `conflict` row and
  // must feed the near-duplicate improvement source. Resolve the colliding skill across the FULL
  // in-scope catalog (active AND staged candidates) — a mirror collision commonly targets a staged
  // seat-private candidate, which the active-only `skills` map above cannot see, so the conflict would
  // otherwise be silently dropped. skill_improvements FK to skill_candidates rows, so a candidate
  // target is FK-safe. Active skills seed the map first so they win an id/slug tie (no regression).
  const conflictResolutionById = new Map<UUID, SkillCandidate>(skills);
  const conflictResolutionBySlug = new Map<string, SkillCandidate>();
  for (const candidate of dataset.skills) {
    if (!inRequestedScope(candidate)) continue;
    if (hasHermesNativeLifecycleCustody(candidate)) continue;
    if (!conflictResolutionById.has(candidate.id)) conflictResolutionById.set(candidate.id, candidate);
    const slug = slugifySkillName(candidate.name);
    if (!conflictResolutionBySlug.has(slug)) conflictResolutionBySlug.set(slug, candidate);
  }
  for (const sync of dataset.skillSyncStates ?? []) {
    if (!inRequestedScope(sync)) continue;
    if (sync.status !== "conflict") continue;
    // sync.slug is always slugified; compare the candidate's slugified name, not its raw display
    // name (e.g. "My Skill" vs "my-skill"), or conflict rows without a hubSkillId never resolve.
    const skill = (sync.hubSkillId ? conflictResolutionById.get(sync.hubSkillId) : undefined)
      ?? conflictResolutionBySlug.get(sync.slug);
    if (!skill) continue;
    upsertSource(bySkill, skill, {
      kind: "near-duplicate",
      detail: `skill sync conflict for ${sync.surface}:${sync.slug}`,
      evidence: sync.rootPath
    }, now);
  }

  for (const skill of skills.values()) {
    for (const source of safetyRescanSources(skill)) upsertSource(bySkill, skill, source, now);
  }

  // D5 candidate-pool near-duplicate source — surfaces parallel staged near-dupes that the
  // active-only sources above cannot see. Additive: it only opens near-duplicate sources on
  // candidate-keyed rows and never touches the active-skill sources or P3 promotion/hygiene.
  upsertStagedCandidateNearDuplicateSources(
    bySkill,
    dataset,
    requestedScope,
    options.embeddingProvider ?? defaultSkillForgeEmbeddingProvider,
    resolveSkillForgeDedupThresholds(options.tuning).mergeCandidate,
    now
  );

  // skill-usage-priority.v0: attach the DERIVED attention summary and let it order the queue.
  // The per-pass cap (`maxRecommendationsPerPass`) truncates this list, so a skill recently used
  // or deliberately read is repaired before one nobody has touched in a month (context-frame
  // exposure does not count, PRLAND-0923-F5; see the ADR). Attention never
  // OPENS a recommendation — a row with no source stays absent — and skills with identical
  // attention keep the previous name/id ordering, so existing expectations are unchanged.
  const attention = deriveInScopeSkillAttention(dataset, requestedScope, now, options.attentionWindowDays);
  for (const recommendation of bySkill.values()) {
    const summary = recommendation.skillId ? attention.get(recommendation.skillId) : undefined;
    if (summary) recommendation.attention = summary;
  }

  // A safety-rescan finding outranks attention: a dormant skill's secret or destructive-command
  // finding must not sort behind every busy skill's staleness and fall past the per-pass cap.
  return [...bySkill.values()].sort((left, right) =>
    safetyRescanTier(left) - safetyRescanTier(right) ||
    skillAttentionRank(left.attention) - skillAttentionRank(right.attention) ||
    compareSkillAttentionRecency(left.attention, right.attention) ||
    left.skillName.localeCompare(right.skillName) ||
    left.id.localeCompare(right.id));
}

function forgeClusterImprovementId(clusterId: UUID): UUID {
  return `skill_improve_forge_${sha256({ clusterId }).slice(0, 24)}`;
}

/**
 * The inbox name for a cluster: the resolved target skill's own name, never judged by shape
 * (review F1), else the cluster's usable proposal name. Undefined when neither exists; the old
 * `Discovered workflow <fingerprint>` fallback is gone, so a nameless cluster is never projected.
 */
function forgeClusterSkillName(
  dataset: HubDataset,
  cluster: HubDataset["skillForgeClusters"][number]
): string | undefined {
  const target = cluster.recommendedSkillId
    ? dataset.skills.find((skill) => skill.id === cluster.recommendedSkillId)
    : undefined;
  if (target) return target.name;
  return forgeClusterProposalName(cluster);
}

function forgeClusterSource(
  cluster: HubDataset["skillForgeClusters"][number]
): SkillImprovementRecommendationSource {
  const revision = cluster.revision ?? 0;
  return {
    kind: "forge-cluster",
    detail: `${cluster.recommendedAction}: ${cluster.observationCount} observations across ${cluster.sessionCount} sessions from ${cluster.actorIds.length} actors`,
    evidence: JSON.stringify({
      clusterId: cluster.id,
      revision,
      workflowFingerprint: cluster.workflowFingerprint,
      evidenceHash: sha256({
        observationIds: cluster.observationIds.slice().sort(),
        correctionHash: cluster.correctionHash,
        actorIds: cluster.actorIds.slice().sort(),
        signalKinds: cluster.signalKinds.slice().sort(),
        confidence: cluster.confidence
      }),
      actorIds: cluster.actorIds.slice().sort(),
      signalKinds: cluster.signalKinds.slice().sort()
    })
  };
}

/**
 * Projects durable, sufficiently supported Forge clusters into the operator inbox.
 * These rows are proposals, not repair tasks: no candidate or skill body is minted,
 * and runGardenerPassOnStore deliberately excludes them from automatic delegation.
 *
 * A cluster that neither targets an existing skill nor carries a usable proposal name
 * (`forgeClusterProposalName`: missing, or a hook event summary, tool name, prompt text or
 * identifier) is never projected. Aggregation no longer produces one, but a cluster persisted
 * before FORGE-NOISE-0925 or by an older runtime can still carry `create-umbrella-skill` under such
 * a name, or no name at all. A target skill's real name is never judged by shape.
 */
export function buildSkillForgeImprovementQueue(
  dataset: HubDataset,
  options: BuildSkillForgeImprovementQueueOptions
): SkillImprovementRecommendation[] {
  const now = options.now ?? new Date().toISOString();
  const minObservationCount = options.minObservationCount ?? 3;
  const minSessionCount = options.minSessionCount ?? 2;
  const existingByCluster = new Map(
    (dataset.skillImprovements ?? [])
      .filter((item) => item.clusterId)
      .map((item) => [item.clusterId!, item])
  );
  const requestedClusterIds = options.clusterIds ? new Set(options.clusterIds) : undefined;

  return (dataset.skillForgeClusters ?? [])
    .filter((cluster) => inScope(cluster, options))
    .filter((cluster) => !requestedClusterIds || requestedClusterIds.has(cluster.id))
    .filter((cluster) => cluster.recommendedAction !== "record-no-skill")
    .filter((cluster) => cluster.observationCount >= minObservationCount && cluster.sessionCount >= minSessionCount)
    .sort((left, right) => left.id.localeCompare(right.id))
    .flatMap((cluster) => {
      const stored = existingByCluster.get(cluster.id);
      // An operator or agent dismissal stays durable. A dismissal the gardener made on its own
      // (`autoDismissInvalidForgeImprovementsOnStore`) judged a state aggregation recomputes every
      // pass, so it is undone here once the cluster is projectable again.
      const reopening = Boolean(stored && stored.status === "dismissed" && readForgeAutoDismiss(stored));
      if (stored && stored.status !== "open" && !reopening) return [];
      const skillName = forgeClusterSkillName(dataset, cluster);
      if (!skillName) return [];
      const existing = stored && reopening ? reopenedFromForgeAutoDismiss(stored) : stored;
      const source = forgeClusterSource(cluster);
      const revision = cluster.revision ?? 0;
      const unchanged = Boolean(
        !reopening &&
        existing &&
        existing.skillId === cluster.recommendedSkillId &&
        existing.clusterRevision === revision &&
        existing.recommendedAction === cluster.recommendedAction &&
        existing.skillName === skillName &&
        existing.sources.length === 1 &&
        sourceKey(existing.sources[0]!) === sourceKey(source)
      );
      // Preserve the stored object as the unchanged marker. The materializer can then avoid
      // serializing the complete recommendation (including potentially large evidence payloads)
      // without weakening the field-by-field freshness check above. The serialized comparison
      // this replaces also saw a stored source's `verification`, which sourceKey does not: such
      // a row is still rewritten to the cluster's canonical source, under its stored updatedAt.
      if (unchanged && existing!.sources[0]!.verification === undefined) return [existing!];
      return [{
        ...(existing ?? {
          id: forgeClusterImprovementId(cluster.id),
          workspaceId: cluster.workspaceId,
          projectId: cluster.projectId,
          scope: cluster.scope,
          verdict: null,
          status: "open" as const,
          createdAt: now
        }),
        skillId: cluster.recommendedSkillId,
        clusterId: cluster.id,
        clusterRevision: revision,
        recommendedAction: cluster.recommendedAction,
        skillName,
        sources: [source],
        updatedAt: unchanged ? existing!.updatedAt : now
      }];
    });
}

function materializeSkillForgeImprovementsOnStore(
  store: SkillImprovementStore,
  options: BuildSkillForgeImprovementQueueOptions,
  maxWrites: number
): SkillImprovementRecommendation[] {
  const before = store.snapshot();
  const existingById = new Map((before.skillImprovements ?? []).map((item) => [item.id, item]));
  const written: SkillImprovementRecommendation[] = [];
  for (const recommendation of buildSkillForgeImprovementQueue(before, options)) {
    const existing = existingById.get(recommendation.id);
    if (existing === recommendation) continue;
    if (written.length >= Math.max(0, Math.floor(maxWrites))) break;
    written.push(store.appendSkillImprovement(recommendation));
  }
  return written;
}

const FORGE_AUTO_DISMISS_TOOL_NAME = "hub_skill_improvement_auto_dismiss";
const FORGE_AUTO_DISMISS_METADATA_KEY = "forgeAutoDismiss";

type ForgeAutoDismissCause = "record-no-skill" | "proposal-name-refused" | "proposal-name-missing";

const FORGE_AUTO_DISMISS_REASONS: Record<ForgeAutoDismissCause, string> = {
  "record-no-skill": "Forge cluster now recommends record-no-skill.",
  "proposal-name-refused": "Forge cluster proposal name was refused as hook telemetry, prompt text, a tool name, or an identifier.",
  "proposal-name-missing": "Forge cluster no longer carries a proposal name or a target skill."
};

/**
 * The marker a gardener-made dismissal stamps on the row's `metadata` (the same verbatim jsonb the
 * outcome baseline uses). It is what separates this dismissal from an operator's or an agent's:
 * only a row carrying it is reopened by `buildSkillForgeImprovementQueue`.
 */
function readForgeAutoDismiss(row: SkillImprovementRecommendation): { cause: ForgeAutoDismissCause } | undefined {
  const raw = (row as SkillImprovementWorkItemRecommendation).metadata?.[FORGE_AUTO_DISMISS_METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const cause = (raw as Record<string, unknown>).cause;
  return typeof cause === "string" && Object.hasOwn(FORGE_AUTO_DISMISS_REASONS, cause)
    ? { cause: cause as ForgeAutoDismissCause }
    : undefined;
}

function reopenedFromForgeAutoDismiss(row: SkillImprovementRecommendation): SkillImprovementRecommendation {
  const { [FORGE_AUTO_DISMISS_METADATA_KEY]: _marker, ...metadata } = (row as SkillImprovementWorkItemRecommendation).metadata ?? {};
  return {
    ...row,
    status: "open",
    resolvedBy: undefined,
    dismissReason: undefined,
    dismissedAt: undefined,
    decisionReceiptId: undefined,
    metadata
  } as SkillImprovementRecommendation;
}

/**
 * Why an open Forge row's cluster can no longer propose anything, or undefined when it still can.
 * A cluster that names a target skill this snapshot does not hold is left alone: a missing target
 * is not a refused name, and the projection already skips it without closing the row.
 */
function forgeAutoDismissCause(
  dataset: HubDataset,
  cluster: HubDataset["skillForgeClusters"][number]
): ForgeAutoDismissCause | undefined {
  if (cluster.recommendedAction === "record-no-skill") return "record-no-skill";
  if (cluster.recommendedSkillId) return undefined;
  if (forgeClusterSkillName(dataset, cluster) !== undefined) return undefined;
  const proposed = cluster.metadata?.candidateName ?? cluster.metadata?.candidateSlug;
  return typeof proposed === "string" && proposed.trim() ? "proposal-name-refused" : "proposal-name-missing";
}

/**
 * FORGE-NOISE-0925-FU3: closes open Forge inbox rows whose cluster can no longer propose a skill,
 * one receipt per row naming the reason. Only `open` rows in the pass's own scope are touched
 * (in-progress, resolved and already dismissed rows never are), at most `maxWrites` per pass in
 * row-id order, so a backlog of stale rows drains over several passes instead of in one burst.
 * No Forge `abandon` action event is written: that ledger records decisions, and this is not one.
 */
function autoDismissInvalidForgeImprovementsOnStore(
  store: SkillImprovementStore,
  options: { workspaceId: UUID; projectId?: UUID; actorId: UUID; now: string },
  maxWrites: number
): SkillImprovementRecommendation[] {
  const dataset = store.snapshot();
  const clusters = new Map(
    (dataset.skillForgeClusters ?? [])
      .filter((cluster) => inScope(cluster, options))
      .map((cluster) => [cluster.id, cluster])
  );
  const limit = Math.max(0, Math.floor(maxWrites));
  const dismissed: SkillImprovementRecommendation[] = [];
  const rows = (dataset.skillImprovements ?? [])
    .filter((row) => row.status === "open" && row.clusterId && inScope(row, options))
    .sort((left, right) => left.id.localeCompare(right.id));
  for (const row of rows) {
    if (dismissed.length >= limit) break;
    const cluster = clusters.get(row.clusterId!);
    if (!cluster) continue;
    const cause = forgeAutoDismissCause(dataset, cluster);
    if (!cause) continue;
    const reason = FORGE_AUTO_DISMISS_REASONS[cause];
    const receipt = store.appendReceipt(createReceipt({
      workspaceId: row.workspaceId,
      projectId: row.projectId,
      actorId: options.actorId,
      toolName: FORGE_AUTO_DISMISS_TOOL_NAME,
      riskLevel: "write",
      status: "executed",
      completedAt: options.now,
      input: { improvementId: row.id, clusterId: row.clusterId },
      outputHash: sha256({ improvementId: row.id, clusterId: row.clusterId, status: "dismissed", reason }),
      metadata: { improvementId: row.id, clusterId: row.clusterId, reason, cause, clusterRevision: cluster.revision ?? 0 }
    }));
    dismissed.push(store.appendSkillImprovement({
      ...row,
      status: "dismissed",
      resolvedBy: options.actorId,
      dismissReason: reason,
      dismissedAt: options.now,
      decisionReceiptId: receipt.id,
      updatedAt: options.now,
      metadata: {
        ...((row as SkillImprovementWorkItemRecommendation).metadata ?? {}),
        [FORGE_AUTO_DISMISS_METADATA_KEY]: { cause, clusterRevision: cluster.revision ?? 0, at: options.now }
      }
    } as SkillImprovementRecommendation));
  }
  return dismissed;
}

export function listSkillImprovements(
  dataset: HubDataset,
  input: { workspaceId: UUID; projectId?: UUID; status?: SkillImprovementRecommendationStatus; limit?: number }
): SkillImprovementRecommendation[] {
  const limit = input.limit === undefined ? undefined : Math.max(0, Math.floor(input.limit));
  const rows = (dataset.skillImprovements ?? [])
    .filter((item) => inScope(item, input))
    .filter((item) => input.status ? item.status === input.status : item.status === "open" || item.status === "in-progress")
    .sort((left, right) => compareIsoInstants(right.updatedAt, left.updatedAt) || left.skillName.localeCompare(right.skillName));
  return limit === undefined ? rows : rows.slice(0, limit);
}

export function resolveSkillImprovementOnStore(
  store: SkillImprovementStore,
  input: ResolveSkillImprovementInput
): SkillImprovementRecommendation {
  const dataset = store.snapshot();
  const actor = dataset.actors.find((item) => item.id === input.actorId);
  const scope = input.workspaceId
    ? { workspaceId: input.workspaceId, projectId: input.projectId }
    : actor
      ? { workspaceId: actor.workspaceId, projectId: input.projectId ?? actor.projectId }
      : undefined;
  if (!scope) {
    throw new SkillImprovementRefusalError(
      "scope_required",
      "Resolving a skill improvement requires workspace scope or a known acting actor."
    );
  }
  const existing = (dataset.skillImprovements ?? []).find((item) => item.id === input.id && inScope(item, scope));
  if (!existing) {
    throw new SkillImprovementRefusalError(
      "improvement_not_found",
      `Skill improvement ${input.id} not found.`,
      "Skill improvement was not found in this scope."
    );
  }
  const now = input.now ?? new Date().toISOString();
  if (input.resolution === "dismissed") {
    const reason = input.reason?.trim();
    if (!reason) throw new SkillImprovementRefusalError("dismissal_reason_required", "Dismissal requires a reason.");
    if (existing.clusterId) {
      store.appendForgeActionEvent(createForgeActionEvent({
        dataset,
        workspaceId: existing.workspaceId,
        projectId: existing.projectId,
        actionKind: "abandon",
        decisionIdentity: { improvementId: existing.id },
        recommendationId: existing.clusterId,
        targetSkillId: existing.skillId,
        actorId: input.actorId,
        reason,
        now
      }));
    }
    // Review finding 3: a skill-targeted dismissal stamps the counters it saw, so its expiry is
    // judged on the ratings recorded after it rather than on lifetime totals.
    const dismissed: SkillImprovementRecommendation = {
      ...existing,
      status: "dismissed",
      // ctx-audit-v1 P4c: dismissal is a decision to keep the skill as-is. Record it as a
      // `keep` verdict unless a decisive curation verdict (deprecate/merge/split) was already
      // set. F-SKILL-IMPROVEMENT-DISMISS-PRESERVES-REJECTED-VERDICT-001 — preserving the
      // existing decisive verdict through a dismissal is INTENTIONAL: the curation decision
      // (e.g. deprecate) stands even if the recommendation row is dismissed, and is never
      // silently downgraded to `keep`. Pinned by a dismiss-of-deprecate regression test.
      verdict: existing.clusterId
        ? existing.verdict
        : existing.verdict ?? { kind: "keep", reason: `dismissed: ${reason}`, decidedAt: now },
      resolvedBy: input.actorId,
      dismissReason: reason,
      dismissedAt: now,
      updatedAt: now
    };
    return store.appendSkillImprovement(isSkillTargetedImprovement(dismissed)
      ? withOutcomeBaseline(dismissed, outcomeBaselineAt(dataset, { workspaceId: existing.workspaceId, projectId: existing.projectId }, dismissed.skillId, now))
      : dismissed);
  }

  if (existing.clusterId) {
    throw new SkillImprovementRefusalError(
      "cluster_requires_skill",
      "Resolving a Forge cluster improvement requires an authored or linked skill; dismiss the proposal or create/update the skill through the reviewed Forge flow first."
    );
  }
  if (!existing.skillId) {
    throw new SkillImprovementRefusalError(
      "skill_target_required",
      "Resolving a skill improvement requires a concrete skill target."
    );
  }

  const hasContribution = (dataset.resourceContributors ?? []).some((contributor) =>
    contributor.workspaceId === existing.workspaceId &&
    contributor.resourceKind === "skill" &&
    contributor.resourceId === existing.skillId &&
    contributor.contributorActorId === input.actorId
  );
  if (!hasContribution) {
    throw new SkillImprovementRefusalError(
      "contribution_required",
      "Resolving a skill improvement requires a recorded skill contribution by the acting agent."
    );
  }
  let verifiedSources: SkillImprovementRecommendationSource[];
  try {
    assertStalenessVerificationHasProbeContext(existing, input);
    const current = buildSkillImprovementQueue(dataset, {
      workspaceId: existing.workspaceId,
      projectId: existing.projectId,
      now,
      doctorFindings: input.doctorFindings ?? buildSkillDoctorFindings(dataset, {
        workspaceId: existing.workspaceId,
        projectId: existing.projectId
      }),
      curationPlans: input.curationPlans ?? [planSkillCuration({
        dataset,
        workspaceId: existing.workspaceId,
        projectId: existing.projectId,
        tuning: input.tuning
      })],
      tuning: input.tuning
    }).find((item) => item.skillId === existing.skillId);
    verifiedSources = verifiedResolutionSources(existing, current, input, now);
  } catch (error) {
    appendSkillImprovementVerificationReceipt(store, existing, input, now, "failed", {
      error: error instanceof Error ? error.message : String(error)
    });
    throw error;
  }
  const receipt = appendSkillImprovementVerificationReceipt(store, existing, input, now, "executed", {
    results: verificationResults(verifiedSources)
  });
  // Review fix (wave2-0924): the counters as they stand at this resolution, so a later pass can
  // judge the ratings recorded after it (outcomeEvidenceSince) instead of lifetime totals.
  const resolved = store.appendSkillImprovement(withOutcomeBaseline({
    ...existing,
    sources: verifiedSources,
    status: "resolved",
    // ctx-audit-v1 P4c: a verified resolution means the skill was repaired and kept.
    // A decisive curation verdict (deprecate/merge) set earlier is preserved.
    verdict: existing.verdict ?? { kind: "keep", reason: "resolved: opening source signals no longer fire", decidedAt: now },
    resolvedBy: input.actorId,
    resolvedAt: now,
    decisionReceiptId: receipt.id,
    updatedAt: now
  }, outcomeBaselineAt(dataset, { workspaceId: existing.workspaceId, projectId: existing.projectId }, existing.skillId, now)));
  return resolved;
}

type SourcePruningPass = {
  updates: SkillImprovementRecommendation[];
  clearedRecommendationIds: UUID[];
  prunedSourceCount: number;
};

function stalenessSourceKind(source: SkillImprovementRecommendationSource): SkillStalenessFindingKind | undefined {
  if (source.kind !== "staleness" || typeof source.detail !== "string") return undefined;
  for (const kind of ["missing-tool", "missing-path", "dead-command"] as const) {
    if (source.detail.startsWith(`${kind}: `)) return kind;
  }
  return undefined;
}

function pruneStoppedSources(
  existing: SkillImprovementRecommendationSource[],
  current: SkillImprovementRecommendationSource[],
  probed: ReadonlySet<SkillStalenessFindingKind>
): { sources: SkillImprovementRecommendationSource[]; removed: SkillImprovementRecommendationSource[] } {
  const currentKeys = new Set(current.map(sourceKey));
  const removed = existing.filter((source) => {
    const kind = stalenessSourceKind(source);
    // `size-limit` is rescanned from the body on every pass exactly like `safety-rescan`, so one
    // that no longer fires (the body was trimmed, or its measured size changed) has stopped.
    return (source.kind === "safety-rescan" || source.kind === "size-limit" || (kind !== undefined && probed.has(kind))) &&
      !currentKeys.has(sourceKey(source));
  });
  const removedKeys = new Set(removed.map(sourceKey));
  return { sources: existing.filter((source) => !removedKeys.has(sourceKey(source))), removed };
}

function pruneRecommendationSources(
  dataset: HubDataset,
  existing: SkillImprovementRecommendation,
  current: SkillImprovementRecommendationSource[],
  probed: ReadonlySet<SkillStalenessFindingKind>,
  input: { workspaceId: UUID; projectId?: UUID; actorId: UUID },
  now: string,
  pruning: SourcePruningPass
): SkillImprovementRecommendation {
  // The queue rescans active skills. No fresh queue entry for an absent, inactive or native-owned
  // skill is not evidence that its findings stopped, even if this pass probed other skills.
  const skill = dataset.skills.find((skill) => skill.id === existing.skillId);
  if (!skill || !inScope(skill, input) || skill.status !== "active" || hasHermesNativeLifecycleCustody(skill)) return existing;
  const { sources, removed } = pruneStoppedSources(existing.sources, current, probed);
  if (removed.length === 0) return existing;
  const mergedSources = mergeSources(sources, current);
  const cleared = mergedSources.every((source) => source.kind === "curation");
  const kinds = [...new Set(removed.map((source) => stalenessSourceKind(source) ?? source.kind))].sort();
  const updated: SkillImprovementRecommendation = {
    ...withoutAttention(existing),
    sources: mergedSources,
    // updatedAt is also the delegation-age clock: pruning alone must not reset it past the cap.
    updatedAt: cleared || existing.status === "open" ? now : existing.updatedAt,
    ...(cleared ? {
      status: "dismissed" as const,
      dismissReason: `signals-cleared: ${kinds.join(", ")}`,
      resolvedBy: input.actorId,
      dismissedAt: now,
      resolvedAt: undefined,
      inProgressAt: undefined
    } : {})
  };
  pruning.prunedSourceCount += removed.length;
  if (cleared) pruning.clearedRecommendationIds.push(existing.id);
  const persisted = cleared && existing.skillId
    ? withOutcomeBaseline(updated, outcomeBaselineAt(dataset, {
        workspaceId: existing.workspaceId, projectId: existing.projectId
      }, existing.skillId, now))
    : updated;
  pruning.updates.push(persisted);
  return persisted;
}

function mergeWithExisting(
  dataset: HubDataset,
  recommendations: AttentionRankedRecommendation[],
  input: { workspaceId: UUID; projectId?: UUID; actorId: UUID },
  probed: ReadonlySet<SkillStalenessFindingKind>,
  now: string,
  pruning: SourcePruningPass
): AttentionRankedRecommendation[] {
  const merged: AttentionRankedRecommendation[] = [];
  const freshById = new Map(recommendations.map((item) => [item.id, item]));
  const existingById = new Map((dataset.skillImprovements ?? []).map((item) => [item.id, item]));
  let carriedAttention: Map<UUID, SkillAttention> | undefined;
  // Include open rows whose final finding vanished, since they have no entry in the fresh queue.
  const carried = (dataset.skillImprovements ?? []).filter((item) =>
    inScope(item, input) && isSkillTargetedImprovement(item) && item.status === "open" && !freshById.has(item.id));
  for (const recommendation of [...recommendations, ...carried]) {
    const existing = existingById.get(recommendation.id);
    if (existing && existing.status !== "open") continue;
    if (!existing) {
      merged.push(recommendation);
      continue;
    }
    const current = freshById.get(existing.id);
    const pruned = pruneRecommendationSources(dataset, existing, current?.sources ?? [], probed, input, now, pruning);
    if (pruned.status === "dismissed") continue;
    if (!current && (pruned === existing || pruned.sources.length === 0)) continue;
    const attention = current?.attention ?? (existing.skillId
      ? (carriedAttention ??= deriveInScopeSkillAttention(dataset, input, now)).get(existing.skillId)
      : undefined);
    merged.push({
      ...withoutAttention(pruned),
      skillName: current?.skillName ?? pruned.skillName,
      sources: mergeSources(pruned.sources, current?.sources ?? []),
      ...(attention ? { attention } : {}),
      verdict: current?.verdict ?? pruned.verdict,
      updatedAt: now
    });
  }
  return merged;
}

function hasLinkedContributionSince(
  dataset: HubDataset,
  recommendation: SkillImprovementRecommendation,
  since: string
): boolean {
  if (!recommendation.skillId) return false;
  const sinceMs = parseIsoMillis(since);
  if (sinceMs === undefined) return false;
  return (dataset.resourceContributors ?? []).some((contributor) => {
    if (contributor.workspaceId !== recommendation.workspaceId) return false;
    if (contributor.resourceKind !== "skill") return false;
    if (contributor.resourceId !== recommendation.skillId) return false;
    const contributedAt = parseIsoMillis(contributor.createdAt);
    return contributedAt !== undefined && contributedAt >= sinceMs;
  });
}

function staleDelegationSource(
  recommendation: SkillImprovementRecommendation,
  config: GardenerConfig
): SkillImprovementRecommendationSource {
  return {
    kind: "curation",
    detail: `stalled-delegation: in-progress exceeded ${config.inProgressStaleHours}h without linked contribution`,
    evidence: `delegatedAt=${recommendation.updatedAt}`
  };
}

function reactivateStaleInProgressRecommendations(
  dataset: HubDataset,
  input: { workspaceId: UUID; projectId?: UUID; actorId: UUID },
  config: GardenerConfig,
  currentBySkill: Map<UUID, SkillImprovementRecommendation>,
  now: string,
  probed: ReadonlySet<SkillStalenessFindingKind>,
  pruning: SourcePruningPass
): SkillImprovementRecommendation[] {
  return (dataset.skillImprovements ?? [])
    .filter((item) => inScope(item, input))
    .filter(isSkillTargetedImprovement)
    .filter((item) => item.status === "in-progress")
    .filter((item) => isAtLeastHoursOld(item.updatedAt, now, config.inProgressStaleHours))
    .filter((item) => !hasLinkedContributionSince(dataset, item, item.updatedAt))
    .flatMap((item) => {
      const current = currentBySkill.get(item.skillId)?.sources ?? [];
      const pruned = pruneRecommendationSources(dataset, item, current, probed, input, now, pruning);
      if (pruned.status === "dismissed") return [];
      return [{
        ...pruned,
        status: "open" as const,
        sources: mergeSources(pruned.sources, [...current, staleDelegationSource(item, config)]),
        resolvedBy: undefined,
        dismissReason: undefined,
        updatedAt: now
      }];
    });
}

/**
 * PRLAND-0923-F3: what a dismissal covers, per source. A dismissal is a judgment about the findings
 * the row carried when it was dismissed; a finding with an identity the row did not carry is one
 * that judgment never saw, so it reopens the row.
 *
 * - `safety-rescan` and `staleness` are findings about the skill TEXT and their keys are stable
 *   for a given body and probe, so each distinct finding is its own identity: a new secret or
 *   destructive-command finding, or a new dead reference, always reopens.
 * - The other kinds carry numbers that drift every pass (lifetime outcome counts, idle days, a
 *   similarity score, a measured body size), so their identity drops the number: without that a
 *   dismissed row would reopen on every pass. `size-limit` keys on the kind alone. `near-duplicate` keys on what it duplicates (its evidence), `curation`
 *   on its detail with every number masked (so an idle `mark-stale` and a low-effectiveness
 *   `mark-stale` stay distinct while "31 days" and "39 days" do not), and `low-effectiveness` on
 *   the kind alone.
 */
function dismissalCoverageIdentity(source: SkillImprovementRecommendationSource): string {
  // The measured size drifts with every edit, so "this body is long" is one identity however
  // long: a dismissed size finding does not reopen the row at the next token count. The finding
  // under its earlier `safety-rescan` label is the same judgment.
  if (isLegacySizeLimitSource(source)) return "size-limit";
  switch (source.kind) {
    case "size-limit":
      return "size-limit";
    case "safety-rescan":
    case "staleness":
    case "forge-cluster":
      return sourceKey(source);
    case "near-duplicate":
      return `near-duplicate:${source.evidence ?? source.detail}`;
    case "curation":
      return `curation:${source.detail.replace(/\d+(?:\.\d+)?/g, "#")}:${source.evidence ?? ""}`;
    case "low-effectiveness":
      return "low-effectiveness";
  }
}

function dismissalExpired(
  item: SkillImprovementRecommendation,
  config: GardenerConfig,
  now: string
): boolean {
  if (config.dismissalExpiryDays <= 0) return false;
  const dismissedMs = parseIsoMillis(item.dismissedAt) ?? parseIsoMillis(item.updatedAt);
  const nowMs = parseIsoMillis(now);
  if (dismissedMs === undefined || nowMs === undefined) return false;
  return nowMs - dismissedMs >= config.dismissalExpiryDays * 24 * HOUR_MS;
}

function reopenedDismissalSource(
  item: SkillImprovementRecommendation,
  trigger: "new-finding" | "expired",
  config: GardenerConfig
): SkillImprovementRecommendationSource {
  const cause = trigger === "new-finding"
    ? "a finding the dismissal did not cover fired after it"
    : `the dismissal expired after ${config.dismissalExpiryDays} days and its signals still fire`;
  return {
    kind: "curation",
    detail: `reopened-dismissal: ${cause}${item.dismissReason ? ` (dismissed as: ${item.dismissReason})` : ""}`,
    evidence: `dismissedAt=${item.dismissedAt ?? item.updatedAt}`
  };
}

/**
 * PRLAND-0923-F3: a dismissed row is no longer a permanent blind spot. It reopens when this pass's
 * queue carries a finding the dismissal did not cover (`dismissalCoverageIdentity`), and once the
 * dismissal has lapsed (`dismissalExpiryDays`) when any signal still fires. A still-firing finding
 * the dismissal did cover keeps it closed until then. Low-effectiveness "fires" only on the ratings
 * recorded since the dismissal (`outcomeEvidenceSince`), never on lifetime counters. Forge cluster rows are not touched: their
 * dismissal stays durable (`buildSkillForgeImprovementQueue`).
 */
function reopenDismissedRecommendations(
  dataset: HubDataset,
  input: { workspaceId: UUID; projectId?: UUID },
  config: GardenerConfig,
  currentBySkill: Map<UUID, SkillImprovementRecommendation>,
  now: string
): SkillImprovementRecommendation[] {
  const reopened: SkillImprovementRecommendation[] = [];
  for (const item of dataset.skillImprovements ?? []) {
    if (!inScope(item, input)) continue;
    if (!isSkillTargetedImprovement(item)) continue;
    if (item.status !== "dismissed") continue;
    const current = currentBySkill.get(item.skillId);
    if (!current || current.sources.length === 0) continue;
    // Review finding 3: low-effectiveness is judged on the ratings recorded since the dismissal
    // (the counters in the fresh queue are lifetime totals and never fall, so an environment-only
    // dismissal would come back at every expiry with no new evidence). The rest are state
    // findings: they fire now or they do not.
    const baseline = readOutcomeBaseline(item);
    const evidence = outcomeEvidenceSince(dataset, input, item.skillId, {
      since: baseline?.recordedAt ?? item.dismissedAt ?? item.updatedAt,
      baseline,
      label: "dismissal"
    }, config);
    const failingSinceDismissal = evidence.state === "fails" ? [evidence.source] : [];
    const firing = [
      ...current.sources.filter((source) => source.kind !== "low-effectiveness"),
      ...failingSinceDismissal
    ];
    if (firing.length === 0) continue;
    const covered = new Set(item.sources.map(dismissalCoverageIdentity));
    const uncovered = firing.filter((source) => !covered.has(dismissalCoverageIdentity(source)));
    const trigger = uncovered.length > 0
      ? "new-finding" as const
      : dismissalExpired(item, config, now) ? "expired" as const : undefined;
    if (!trigger) continue;
    reopened.push({
      ...item,
      status: "open",
      sources: mergeSources(item.sources, [...firing, reopenedDismissalSource(item, trigger, config)]),
      // A decisive curation verdict decided this pass lands; otherwise the row keeps its verdict,
      // the same rule an open row's merge follows.
      verdict: current.verdict ?? item.verdict,
      resolvedBy: undefined,
      resolvedAt: undefined,
      dismissReason: undefined,
      dismissedAt: undefined,
      inProgressAt: undefined,
      updatedAt: now
    });
  }
  return reopened;
}

function hasPendingLowEffectiveness(item: SkillImprovementRecommendation): boolean {
  return item.sources.some((source) =>
    source.kind === "low-effectiveness" && source.verification?.result === "pending-outcome-window");
}

/**
 * Review finding 2 (wave2-0924): a `resolved` row — repaired and verified, or confirmed after its
 * outcome window — used to be terminal: `mergeWithExisting` skips every row that is not open, so no
 * later signal about that skill ever surfaced again. It reopens when:
 * - any `safety-rescan` finding fires. Those are deterministic findings about the body, and a
 *   resolution requires every one of them to have stopped, so a firing one is new or a regression
 *   (a secret or destructive command written back in);
 * - a doctor (`staleness`) finding fires that the row does not carry. Doctor probes depend on the
 *   host that runs them, so a finding the row already carried and the resolver verified gone is
 *   not re-raised — that would reopen the row on every pass from a differently provisioned host;
 * - the ratings since the resolution (or the confirmation) cross the low-effectiveness threshold,
 *   judged with `outcomeEvidenceSince` against the baseline stamped then. A row still inside its
 *   pending outcome window is left to the deferred reconcile for this signal.
 * Curation and near-duplicate signals carry drifting numbers and stay out, as they do for a
 * resolution's own verification.
 */
function reopenResolvedRecommendations(
  dataset: HubDataset,
  input: { workspaceId: UUID; projectId?: UUID },
  config: GardenerConfig,
  currentBySkill: Map<UUID, SkillImprovementRecommendation>,
  now: string
): SkillImprovementRecommendation[] {
  const reopened: SkillImprovementRecommendation[] = [];
  for (const item of dataset.skillImprovements ?? []) {
    if (!inScope(item, input)) continue;
    if (!isSkillTargetedImprovement(item)) continue;
    if (item.status !== "resolved") continue;
    const carried = new Set(item.sources.map(dismissalCoverageIdentity));
    const triggers = (currentBySkill.get(item.skillId)?.sources ?? []).filter((source) =>
      source.kind === "safety-rescan" ||
      (source.kind === "staleness" && !carried.has(dismissalCoverageIdentity(source))));
    if (!hasPendingLowEffectiveness(item)) {
      const baseline = readOutcomeBaseline(item);
      const evidence = outcomeEvidenceSince(dataset, input, item.skillId, {
        since: baseline?.recordedAt ?? item.resolvedAt ?? item.updatedAt,
        baseline,
        label: "resolution"
      }, config);
      if (evidence.state === "fails") triggers.push(evidence.source);
    }
    if (triggers.length === 0) continue;
    reopened.push({
      ...item,
      status: "open",
      sources: mergeSources(item.sources, [
        ...triggers,
        {
          kind: "curation",
          detail: "reopened-resolution: a finding or failing ratings arrived after the row was resolved",
          evidence: `resolvedAt=${item.resolvedAt ?? item.updatedAt}`
        }
      ]),
      resolvedBy: undefined,
      resolvedAt: undefined,
      inProgressAt: undefined,
      updatedAt: now
    });
  }
  return reopened;
}

function elapsedPendingOutcomeWindow(
  source: SkillImprovementRecommendationSource,
  now: string
): boolean {
  if (source.kind !== "low-effectiveness") return false;
  if (source.verification?.result !== "pending-outcome-window") return false;
  const pendingUntil = parseIsoMillis(source.verification.pendingUntil);
  const nowMs = parseIsoMillis(now);
  return pendingUntil !== undefined && nowMs !== undefined && pendingUntil <= nowMs;
}

function deferredLowEffectivenessCurationSource(
  pendingUntil: string | undefined
): SkillImprovementRecommendationSource {
  return {
    kind: "curation",
    detail: "outcome-window: low-effectiveness still fires after pending window",
    evidence: pendingUntil ? `pendingUntil=${pendingUntil}` : undefined
  };
}

type SkillOutcomeCounts = { helped: number; neutral: number; misled: number; stale: number };

/**
 * Review fix (wave2-0924): the skill's lifetime outcome counters at an intervention (resolve,
 * dismiss, outcome confirmation), stamped on the improvement row's `metadata.outcomeBaseline`.
 * `skill_improvements.metadata` is an existing jsonb column that both the Supabase writer and
 * reader carry verbatim, so this needs no schema or mapper change.
 */
type SkillOutcomeBaseline = SkillOutcomeCounts & { recordedAt: string };

const OUTCOME_BASELINE_METADATA_KEY = "outcomeBaseline";
const OUTCOME_KEYS = ["helped", "neutral", "misled", "stale"] as const;

function zeroOutcomeCounts(): SkillOutcomeCounts {
  return { helped: 0, neutral: 0, misled: 0, stale: 0 };
}

function outcomeTotal(counts: SkillOutcomeCounts): number {
  return counts.helped + counts.neutral + counts.misled + counts.stale;
}

/** The skill's lifetime counters, summed over its in-scope usage rows (normally one). */
function skillOutcomeCounters(
  dataset: HubDataset,
  scope: { workspaceId: UUID; projectId?: UUID },
  skillId: UUID
): SkillOutcomeCounts {
  const counts = zeroOutcomeCounts();
  for (const usage of dataset.skillUsage ?? []) {
    if (usage.skillId !== skillId || !inScope(usage, scope)) continue;
    for (const key of OUTCOME_KEYS) counts[key] += Math.max(0, Number(usage.outcomes?.[key] ?? 0) || 0);
  }
  return counts;
}

function outcomeBaselineAt(
  dataset: HubDataset,
  scope: { workspaceId: UUID; projectId?: UUID },
  skillId: UUID,
  now: string
): SkillOutcomeBaseline {
  return { ...skillOutcomeCounters(dataset, scope, skillId), recordedAt: now };
}

function readOutcomeBaseline(row: SkillImprovementRecommendation): SkillOutcomeBaseline | undefined {
  const raw = (row as SkillImprovementWorkItemRecommendation).metadata?.[OUTCOME_BASELINE_METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (typeof record.recordedAt !== "string" || parseIsoMillis(record.recordedAt) === undefined) return undefined;
  const baseline: SkillOutcomeBaseline = { ...zeroOutcomeCounts(), recordedAt: record.recordedAt };
  for (const key of OUTCOME_KEYS) {
    const value = record[key];
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return undefined;
    baseline[key] = value;
  }
  return baseline;
}

function withOutcomeBaseline<T extends SkillImprovementRecommendation>(row: T, baseline: SkillOutcomeBaseline): T {
  const metadata = (row as SkillImprovementWorkItemRecommendation).metadata ?? {};
  return { ...row, metadata: { ...metadata, [OUTCOME_BASELINE_METADATA_KEY]: baseline } };
}

function outcomeEventsSince(
  dataset: HubDataset,
  scope: { workspaceId: UUID; projectId?: UUID },
  skillId: UUID,
  sinceMs: number,
  recentSize: number
): { counts: SkillOutcomeCounts; recent: SkillOutcomeCounts; sessions: number } {
  const counted = new Set<UUID>();
  // The rating's session, or its run when the session is absent. The event carries no actor, so a
  // rating with neither id cannot show it came from someone else and counts toward no session.
  const sessions = new Set<string>();
  const window: Array<{ outcome: keyof SkillOutcomeCounts; recordedMs: number }> = [];
  for (const event of dataset.skillOutcomeEvents ?? []) {
    if (event.skillId !== skillId || !inScope(event, scope) || counted.has(event.id)) continue;
    const recordedMs = parseIsoMillis(event.recordedAt) ?? parseIsoMillis(event.createdAt);
    if (recordedMs === undefined || recordedMs < sinceMs) continue;
    counted.add(event.id);
    if ((OUTCOME_KEYS as readonly string[]).includes(event.outcome)) {
      window.push({ outcome: event.outcome as keyof SkillOutcomeCounts, recordedMs });
      if (event.sessionId) sessions.add(`session:${event.sessionId}`);
      else if (event.runId) sessions.add(`run:${event.runId}`);
    }
  }
  const counts = zeroOutcomeCounts();
  for (const item of window) counts[item.outcome] += 1;
  const recent = zeroOutcomeCounts();
  for (const item of [...window].sort((left, right) => right.recordedMs - left.recordedMs).slice(0, recentSize)) {
    recent[item.outcome] += 1;
  }
  return { counts, recent, sessions: sessions.size };
}

/**
 * Round-2 review fix R2-1: whether a sample of ratings since an intervention fails. Below
 * `outcomeConfirmMinRatings` a small sample follows the absolute rule (two misled or one stale), so
 * one bad closeout right after a repair still reopens it. From the minimum on, the misled+stale
 * share decides: 2 misled among 60 helped is a 3% share, not a broken skill. A stale rating is as
 * self-reported as a misled one, so it joins the share rather than reopening a busy skill alone;
 * the doctor's staleness findings stay categorical.
 */
function outcomeSampleFails(
  counts: SkillOutcomeCounts,
  config: Pick<GardenerConfig, "outcomeConfirmMinRatings" | "outcomeConfirmMaxFailureShare">
): boolean {
  const total = outcomeTotal(counts);
  if (total === 0) return false;
  if (total < config.outcomeConfirmMinRatings) return lowEffectivenessFires(counts);
  return (counts.misled + counts.stale) / total > config.outcomeConfirmMaxFailureShare;
}

type OutcomeEvidence =
  | { state: "fails"; counts: SkillOutcomeCounts; source: SkillImprovementRecommendationSource }
  | { state: "confirmable"; counts: SkillOutcomeCounts }
  | { state: "awaiting"; counts: SkillOutcomeCounts; reason: string };

/**
 * Review fix (wave2-0924), replacing PRLAND-0923-F2's first cut, which confirmed a repair on ZERO
 * post-repair ratings and so failed open whenever the rating events were absent (a Supabase
 * runtime without `SERAI_SCHEMA_V2_WRITES` neither writes nor hydrates `skill_outcome_events`) or
 * truncated (the newest-2,000 hydration window).
 *
 * The ratings recorded since an intervention (`since`) are read two ways: the outcome events in
 * that window, and the lifetime counters' delta over the baseline stamped at the intervention.
 * Counters only rise and are always hydrated with the usage rows; events carry the time.
 *
 * - `fails` when the ratings since `since` fail `outcomeSampleFails` (the absolute rule below the
 *   minimum sample, the share from it on), each key taken as the larger of the two views so
 *   failures the counters saw reopen even when no event is visible; or when the newest
 *   `OUTCOME_RECENT_RATINGS` events alone fail the share, so a late regression is not diluted by a
 *   long healthy run before it (round-2 R2-1: the window has no end).
 * - `confirmable` only on positive, complete evidence: a baseline exists, the counters never went
 *   backwards, every rating the counters saw is visible as an event (so the misled/stale share is
 *   known, not guessed), at least `outcomeConfirmMinRatings` of them from at least
 *   `OUTCOME_CONFIRM_MIN_SESSIONS` distinct sessions (round-2 R2-4), and (not failing) a
 *   misled+stale share no higher than `outcomeConfirmMaxFailureShare`.
 * - `awaiting` otherwise — never confirmed: the caller keeps the row where it is.
 */
function outcomeEvidenceSince(
  dataset: HubDataset,
  scope: { workspaceId: UUID; projectId?: UUID },
  skillId: UUID,
  input: { since: string | undefined; baseline: SkillOutcomeBaseline | undefined; label: string },
  config: Pick<GardenerConfig, "outcomeConfirmMinRatings" | "outcomeConfirmMaxFailureShare">
): OutcomeEvidence {
  const sinceMs = parseIsoMillis(input.since);
  if (input.since === undefined || sinceMs === undefined) {
    return { state: "awaiting", counts: zeroOutcomeCounts(), reason: `no readable time for the ${input.label}` };
  }
  const recentSize = Math.max(OUTCOME_RECENT_RATINGS, config.outcomeConfirmMinRatings);
  const { counts: events, recent, sessions } = outcomeEventsSince(dataset, scope, skillId, sinceMs, recentSize);
  let delta: SkillOutcomeCounts | undefined;
  let deltaGap: string | undefined;
  if (input.baseline) {
    const current = skillOutcomeCounters(dataset, scope, skillId);
    const difference = zeroOutcomeCounts();
    for (const key of OUTCOME_KEYS) difference[key] = current[key] - input.baseline[key];
    if (OUTCOME_KEYS.some((key) => difference[key] < 0)) {
      deltaGap = `the outcome counters are below the baseline recorded at the ${input.label}`;
    } else {
      delta = difference;
    }
  } else {
    deltaGap = `no outcome baseline was recorded at the ${input.label}, so the ratings since it cannot be accounted for`;
  }
  const counts = zeroOutcomeCounts();
  for (const key of OUTCOME_KEYS) counts[key] = Math.max(events[key], delta?.[key] ?? 0);
  const windowFails = outcomeSampleFails(counts, config);
  // The newest ratings are judged on their own only when they are a strict subset of the window
  // (then there are `recentSize` of them, at least the minimum, so the share applies); otherwise
  // they are the window, and `counts` already covers them.
  const recentFails = !windowFails && outcomeTotal(events) > recentSize && outcomeSampleFails(recent, config);
  if (windowFails || recentFails) {
    return {
      state: "fails",
      counts,
      source: {
        kind: "low-effectiveness",
        detail: recentFails
          ? `the newest ${outcomeTotal(recent)} outcomes recorded since the ${input.label} indicate review is needed (misled ${recent.misled}, stale ${recent.stale})`
          : `outcomes recorded since the ${input.label} indicate review is needed (misled ${counts.misled}, stale ${counts.stale})`,
        evidence: `since=${input.since}`
      }
    };
  }
  if (!delta) return { state: "awaiting", counts, reason: deltaGap ?? "no outcome baseline" };
  const visible = outcomeTotal(events);
  const recorded = outcomeTotal(delta);
  if (visible < recorded) {
    return {
      state: "awaiting",
      counts,
      reason: `only ${visible} of the ${recorded} ratings recorded since the ${input.label} are visible as outcome events (not written, not loaded, or past the hydration window)`
    };
  }
  const total = outcomeTotal(counts);
  // Round-2 R2-2: the settings validator already keeps the minimum at one or more; the floor here
  // too means no configuration can confirm a repair on zero ratings.
  const needed = Math.max(1, config.outcomeConfirmMinRatings);
  if (total < needed) {
    return {
      state: "awaiting",
      counts,
      reason: `${total} of the ${needed} ratings needed since the ${input.label}`
    };
  }
  const sessionsNeeded = Math.min(OUTCOME_CONFIRM_MIN_SESSIONS, needed);
  if (sessions < sessionsNeeded) {
    return {
      state: "awaiting",
      counts,
      reason: `the ${total} ratings since the ${input.label} come from ${sessions} distinct session${sessions === 1 ? "" : "s"}; ${sessionsNeeded} needed`
    };
  }
  // From the minimum sample on, a share above the maximum already returned `fails` above.
  return { state: "confirmable", counts };
}

/** One pending row the pass could neither confirm nor reopen, and why. */
export interface AwaitingOutcomeEvidence {
  id: UUID;
  skillId: UUID;
  reason: string;
}

function reconcileDeferredLowEffectivenessRecommendations(
  dataset: HubDataset,
  input: { workspaceId: UUID; projectId?: UUID },
  config: GardenerConfig,
  currentBySkill: Map<UUID, SkillImprovementRecommendation>,
  now: string,
  alreadyReopened: ReadonlySet<UUID>
): {
  confirmed: SkillImprovementRecommendation[];
  reopened: SkillImprovementRecommendation[];
  awaiting: AwaitingOutcomeEvidence[];
} {
  const confirmed: SkillImprovementRecommendation[] = [];
  const reopened: SkillImprovementRecommendation[] = [];
  const awaiting: AwaitingOutcomeEvidence[] = [];
  for (const item of dataset.skillImprovements ?? []) {
    if (!inScope(item, input)) continue;
    if (!isSkillTargetedImprovement(item)) continue;
    if (item.status !== "resolved") continue;
    if (alreadyReopened.has(item.id)) continue;
    const elapsed = item.sources.find((source) => elapsedPendingOutcomeWindow(source, now));
    if (!elapsed) continue;

    // The window opens at the repair's resolution (the pending source's `checkedAt`, the same
    // instant the resolve stamped its outcome baseline). An unreadable start cannot place any
    // rating, so only the lifetime signal can speak — and it may only reopen, never confirm.
    const since = elapsed.verification?.checkedAt;
    const baseline = readOutcomeBaseline(item);
    const evidence: OutcomeEvidence = parseIsoMillis(since) === undefined
      ? (() => {
          const lifetime = (currentBySkill.get(item.skillId)?.sources ?? []).find((source) => source.kind === "low-effectiveness");
          return lifetime
            ? { state: "fails" as const, counts: zeroOutcomeCounts(), source: lifetime }
            : { state: "awaiting" as const, counts: zeroOutcomeCounts(), reason: "no readable time for the repair" };
        })()
      : outcomeEvidenceSince(dataset, input, item.skillId, {
          since,
          baseline: baseline && parseIsoMillis(baseline.recordedAt) === parseIsoMillis(since) ? baseline : undefined,
          label: "repair"
        }, config);

    if (evidence.state === "awaiting") {
      awaiting.push({ id: item.id, skillId: item.skillId, reason: evidence.reason });
      continue;
    }
    if (evidence.state === "confirmable") {
      const counts = evidence.counts;
      // Review finding 2: a fresh baseline at confirmation, so failures after it are measured
      // against the counters as they stand now (reopenResolvedRecommendations).
      confirmed.push(withOutcomeBaseline({
        ...item,
        sources: item.sources.map((source) =>
          elapsedPendingOutcomeWindow(source, now)
            ? {
                ...source,
                verification: {
                  checkedAt: now,
                  result: "passed" as const,
                  detail: `Outcome window elapsed and ${outcomeTotal(counts)} ratings since the repair confirm it (helped ${counts.helped}, neutral ${counts.neutral}, misled ${counts.misled}, stale ${counts.stale}).`
                }
              }
            : source
        ),
        updatedAt: now
      }, outcomeBaselineAt(dataset, input, item.skillId, now)));
      continue;
    }

    const currentLowEffectiveness = [evidence.source];
    const pendingUntil = elapsed.verification?.pendingUntil;
    reopened.push({
      ...item,
      status: "open",
      sources: mergeSources(
        item.sources.map((source) =>
          elapsedPendingOutcomeWindow(source, now)
            ? {
                ...source,
                verification: {
                  checkedAt: now,
                  result: "failed" as const,
                  detail: "Outcome window elapsed and low-effectiveness source still fires.",
                  remainingSources: currentLowEffectiveness.map(sourceSignal)
                }
              }
            : source
        ),
        [
          ...currentLowEffectiveness,
          deferredLowEffectivenessCurationSource(pendingUntil)
        ]
      ),
      resolvedBy: undefined,
      dismissReason: undefined,
      updatedAt: now
    });
  }
  return { confirmed, reopened, awaiting };
}

// ---- D3 autonomy actuation: promotion + candidate hygiene ------------------

export interface AutonomousPromotionRecord {
  skillId: UUID;
  skillName: string;
  origin: SkillCandidate["origin"];
  receiptId: UUID;
  distinctPositiveSessions: number;
  helped: number;
}

export interface CandidateHygieneArchiveRecord {
  skillId: UUID;
  skillName: string;
  origin: SkillCandidate["origin"];
  receiptId: UUID;
  tombstoneId: UUID;
  idleDays: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

// Mirrors assertCandidateHasAuthoredBody (skills.ts) as a non-throwing predicate: a staged
// candidate is promotable only if it carries an agent-authored body, never an unedited
// Skill Forge scaffold. Keeps `hubGeneratesSkillBody:false` intact — the hub never activates
// a body it might have scaffolded.
function candidateHasAuthoredBody(candidate: SkillCandidate): boolean {
  return Boolean(candidate.draftContent?.trim()) && !hasUneditedSkillForgeScaffold(candidate);
}

function skillLifecycleSnapshot(skill: SkillCandidate, usage: SkillUsageRecord): Record<string, unknown> {
  return {
    skillId: skill.id,
    name: skill.name,
    status: skill.status,
    origin: skill.origin,
    draftContent: skill.draftContent,
    evidence: skill.evidence,
    metadata: skill.metadata,
    usage: {
      lifecycleState: usage.lifecycleState,
      pinned: usage.pinned,
      agentCreated: usage.agentCreated,
      viewCount: usage.viewCount,
      useCount: usage.useCount,
      patchCount: usage.patchCount,
      outcomes: usage.outcomes,
      archivedAt: usage.archivedAt
    }
  };
}

function stagedPromotableCandidates(dataset: HubDataset, input: { workspaceId: UUID; projectId?: UUID }): SkillCandidate[] {
  return dataset.skills.filter((skill) =>
    skill.status === "candidate" &&
    inScope(skill, input) &&
    !hasHermesNativeLifecycleCustody(skill) &&
    isAutonomousPromotionOrigin(skill.origin) &&
    skill.metadata?.pinned !== true &&
    candidateHasAuthoredBody(skill)
  );
}

// Promote one staged candidate to active at seat-private using the lifecycle write discipline:
// before-version, receipt, after-version (mirroring applySkillLifecycleActionOnStore). Seat-
// private is the audience CAP — the skill is activated without any share/promotion grant, so
// it stays visible to its owning seat only. Deterministic; the evidence in `decision` (model-
// reported outcomes) is what authorized this.
function promoteStagedCandidateOnStore(
  store: RunGardenerPassStore,
  input: { workspaceId: UUID; projectId?: UUID; actorId: UUID },
  skill: SkillCandidate,
  decision: SkillPromotionGateDecision,
  now: string
): AutonomousPromotionRecord {
  const dataset = store.snapshot();
  const usage = dataset.skillUsage.find((item) => item.skillId === skill.id && inScope(item, input))
    ?? createSkillUsageRecord(skill, now);
  const beforeVersion = store.createResourceVersion({
    dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    resourceKind: "skill",
    resourceId: skill.id,
    resourceName: skill.name,
    operation: "update",
    snapshot: skillLifecycleSnapshot(skill, usage),
    changeSummary: `Pre-promotion snapshot for autonomous seat-private activation of "${skill.name}".`,
    sourceReceiptIds: []
  }).version;
  const receipt = store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_skill_autonomous_promotion",
    riskLevel: "write",
    status: "executed",
    completedAt: now,
    input: {
      skillId: skill.id,
      skillName: skill.name,
      origin: skill.origin,
      previousStatus: skill.status,
      nextStatus: "active",
      maxAudience: decision.maxAudience
    },
    outputHash: sha256({ skillId: skill.id, status: "active", audience: decision.maxAudience }),
    metadata: {
      modelAuthority: "hub-records-state-only",
      hubGeneratesSkillBody: false,
      audience: decision.maxAudience,
      autonomyMode: decision.mode,
      evidence: decision.evidence
    }
  }));
  const nextUsage: SkillUsageRecord = {
    ...usage,
    lifecycleState: "active",
    archivedAt: undefined,
    updatedAt: now
  };
  const nextSkill: SkillCandidate = {
    ...skill,
    status: "active",
    updatedAt: now,
    metadata: {
      ...(skill.metadata ?? {}),
      autonomousPromotion: {
        audience: decision.maxAudience,
        promotedAt: now,
        receiptId: receipt.id,
        distinctPositiveSessions: decision.evidence.distinctPositiveSessions,
        helped: decision.evidence.helped
      }
    }
  };
  store.appendSkillUsage(nextUsage);
  store.appendSkillCandidate(nextSkill);
  store.createResourceVersion({
    dataset: store.snapshot(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    resourceKind: "skill",
    resourceId: skill.id,
    resourceName: skill.name,
    operation: "update",
    snapshot: skillLifecycleSnapshot(nextSkill, nextUsage),
    changeSummary: `Autonomously promoted "${skill.name}" to active at ${decision.maxAudience} audience on bounded evidence.`,
    sourceReceiptIds: [receipt.id, beforeVersion.id]
  });
  return {
    skillId: skill.id,
    skillName: skill.name,
    origin: skill.origin,
    receiptId: receipt.id,
    distinctPositiveSessions: decision.evidence.distinctPositiveSessions,
    helped: decision.evidence.helped
  };
}

function runAutonomousPromotionPass(
  store: RunGardenerPassStore,
  input: { workspaceId: UUID; projectId?: UUID; actorId: UUID; packageBoundActivationAvailable?: boolean },
  dataset: HubDataset,
  mode: SkillAutonomyMode,
  now: string
): AutonomousPromotionRecord[] {
  // SEC-05A release boundary: candidates are never activatable until immutable package
  // persistence + explicit package activation land in SKL-01/02. Keep the prior evaluator and
  // actuator compiled behind this fail-closed seam so SEC-05B can re-enable only after binding
  // a reviewed current package head; do not infer authority from outcomes alone.
  // The boundary is now an addressable seam (`RunGardenerPassInput.packageBoundActivationAvailable`)
  // rather than a literal, so the evidence/body/scaffold/custody/mode gates below are reachable
  // from a test. The shipped value is unchanged — absent input means closed, and the option is
  // read from no env var and no knob, so nothing outside this process can open it.
  const packageBoundActivationAvailable = input.packageBoundActivationAvailable ?? false;
  if (!packageBoundActivationAvailable) return [];
  if (mode !== "auto_bounded") return [];
  const maxPromotions = Math.max(0, Math.floor(knobNumber("skillForge.autonomousPromotionMaxPerPass")));
  if (maxPromotions === 0) return [];
  const promoted: AutonomousPromotionRecord[] = [];
  for (const skill of stagedPromotableCandidates(dataset, input)) {
    if (promoted.length >= maxPromotions) break;
    const decision = evaluateAutonomousSkillPromotion({ dataset, candidate: skill, mode });
    if (!decision.allowed) continue;
    promoted.push(promoteStagedCandidateOnStore(store, input, skill, decision, now));
  }
  return promoted;
}

// Idle-unused staged candidates eligible for reversible hygiene archive. Custody rules are
// identical to curation: NEVER touch human/imported/hub-provided/pinned. A candidate that was
// ever used (view/use/patch or any recorded outcome) or matched by dedup (`duplicateOf`) is
// left alone — hygiene only reclaims truly-abandoned staged records.
function stagedHygieneCandidates(
  dataset: HubDataset,
  input: { workspaceId: UUID; projectId?: UUID },
  idleDays: number,
  now: string
): Array<{ skill: SkillCandidate; idleDays: number }> {
  const nowMs = parseIsoMillis(now);
  if (nowMs === undefined) return [];
  const eligible: Array<{ skill: SkillCandidate; idleDays: number }> = [];
  for (const skill of dataset.skills) {
    if (skill.status !== "candidate") continue;
    if (!inScope(skill, input)) continue;
    if (hasHermesNativeLifecycleCustody(skill)) continue;
    if (!isAutonomousPromotionOrigin(skill.origin)) continue; // never human/imported/hub-provided
    if (skill.metadata?.pinned === true) continue;
    if (skill.duplicateOf) continue; // dedup hit — belongs to update-over-create, not hygiene
    const usage = dataset.skillUsage.find((item) => item.skillId === skill.id && inScope(item, input));
    if (usage) {
      if (usage.pinned || usage.lifecycleState === "pinned") continue;
      const activity = usage.viewCount + usage.useCount + usage.patchCount;
      const outcomeCount = (usage.outcomes?.helped ?? 0) + (usage.outcomes?.neutral ?? 0)
        + (usage.outcomes?.misled ?? 0) + (usage.outcomes?.stale ?? 0);
      if (activity > 0 || outcomeCount > 0) continue; // has usage — not hygiene-eligible
    }
    const lastActivityMs = parseIsoMillis(usage?.updatedAt ?? skill.updatedAt) ?? parseIsoMillis(skill.createdAt);
    if (lastActivityMs === undefined) continue;
    const idle = (nowMs - lastActivityMs) / DAY_MS;
    if (idle <= idleDays) continue; // strictly older than the idle threshold
    eligible.push({ skill, idleDays: idle });
  }
  // Oldest first, tie-break by id, so the per-pass cap drains the stalest candidates first.
  return eligible.sort((left, right) => right.idleDays - left.idleDays || left.skill.id.localeCompare(right.skill.id));
}

function runCandidateHygienePass(
  store: RunGardenerPassStore,
  input: { workspaceId: UUID; projectId?: UUID; actorId: UUID },
  dataset: HubDataset,
  mode: SkillAutonomyMode,
  now: string
): CandidateHygieneArchiveRecord[] {
  if (mode !== "auto_bounded") return [];
  const idleDays = Math.max(0, knobNumber("skillForge.candidateHygieneIdleDays"));
  const maxArchives = Math.max(0, Math.floor(knobNumber("skillForge.candidateHygieneMaxArchivesPerPass")));
  if (maxArchives === 0) return [];
  const archived: CandidateHygieneArchiveRecord[] = [];
  for (const { skill, idleDays: idle } of stagedHygieneCandidates(dataset, input, idleDays, now)) {
    if (archived.length >= maxArchives) break;
    // Reuse the vetted lifecycle actuator: reversible archive (checkpoint + before/after
    // versions + tombstone), custody re-checked by isLifecycleOwned. requiresApproval:false —
    // the auto_bounded mode gate is the governance boundary for this zero-usage cleanup, the
    // same gate that authorizes promotion. tombstoneFor stamps cause "unused" for this reason.
    const result = applySkillLifecycleActionOnStore(store, {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      apply: true,
      now,
      action: {
        type: "archive",
        skillId: skill.id,
        skillName: skill.name,
        reason: `Idle staged candidate: no activity for ${Math.floor(idle)} days and no dedup match; reversible archive keeps the body.`,
        requiresApproval: false
      }
    });
    if (result.decision === "applied" && result.receipt && result.tombstone) {
      archived.push({
        skillId: skill.id,
        skillName: skill.name,
        origin: skill.origin,
        receiptId: result.receipt.id,
        tombstoneId: result.tombstone.id,
        idleDays: idle
      });
    }
  }
  return archived;
}

export function runGardenerPassOnStore(
  store: RunGardenerPassStore,
  input: RunGardenerPassInput
): {
  mode: "dry-run" | "apply";
  /** In-process projection context only; non-enumerable and never serialized. */
  projectionClusters?: readonly SkillForgeCluster[];
  config: GardenerConfig;
  /** Queued rows as reported by this pass; `attention` is the derived summary, never persisted. */
  recommendations: AttentionRankedRecommendation[];
  candidateRecommendationCount: number;
  clearedRecommendationIds: UUID[];
  prunedSourceCount: number;
  reactivatedRecommendationCount: number;
  confirmedDeferredOutcomeCount: number;
  reopenedDeferredOutcomeCount: number;
  /**
   * Review fix (wave2-0924): pending low-effectiveness rows whose window elapsed without evidence
   * that could confirm or reopen them. They stay pending (never confirmed) and are re-judged next pass.
   */
  awaitingOutcomeEvidenceCount: number;
  awaitingOutcomeEvidence: AwaitingOutcomeEvidence[];
  /** PRLAND-0923-F3: dismissed rows reopened by an uncovered finding or a lapsed dismissal. */
  reopenedDismissedCount: number;
  /** Review finding 2: resolved rows reopened by a new text finding or failing ratings after them. */
  reopenedResolvedCount: number;
  autonomyMode: SkillAutonomyMode;
  promotedCandidateCount: number;
  promotions: AutonomousPromotionRecord[];
  archivedCandidateCount: number;
  hygieneArchives: CandidateHygieneArchiveRecord[];
  crossActorRecommendationCount: number;
  crossActorRecommendations?: CrossActorRecommendationRecord[];
  forgeClusterInboxUpsertCount: number;
  forgeClusterInboxUpserts?: SkillImprovementRecommendation[];
  /**
   * Apply passes only; disabled and dry-run JSON stay byte-identical to their frozen contract.
   * A count, never the rows: `projectSkillEvidenceReportForViewer` projects the sections it knows
   * and passes every other field through, so rows here would reach a seat outside the cluster with
   * their raw evidence. The ids are on the pass receipt.
   */
  autoDismissedForgeImprovementCount?: number;
  capped: boolean;
  receipt?: ToolCallReceipt;
  delegation?: ReturnType<typeof delegateTaskOnStore>;
} {
  const dataset = store.snapshot();
  const workspace = dataset.workspaces.find((item) => item.id === input.workspaceId);
  const config = gardenerConfigFromWorkspace(workspace);
  const autonomyMode = resolveSkillAutonomyMode(dataset, input.workspaceId);
  const now = input.now ?? new Date().toISOString();

  if (!config.enabled) {
    return {
      mode: input.apply ? "apply" : "dry-run",
      config,
      recommendations: [],
      candidateRecommendationCount: 0,
      clearedRecommendationIds: [],
      prunedSourceCount: 0,
      reactivatedRecommendationCount: 0,
      confirmedDeferredOutcomeCount: 0,
      reopenedDeferredOutcomeCount: 0,
      awaitingOutcomeEvidenceCount: 0,
      awaitingOutcomeEvidence: [],
      reopenedDismissedCount: 0,
      reopenedResolvedCount: 0,
      autonomyMode,
      promotedCandidateCount: 0,
      promotions: [],
      archivedCandidateCount: 0,
      hygieneArchives: [],
      crossActorRecommendationCount: 0,
      forgeClusterInboxUpsertCount: 0,
      capped: false
    };
  }

  // D5 cross-actor actuation: aggregate observations, persist clusters, then emit durable
  // (idempotent, receipted) shared-skill recommendations for any newly cross-actor cluster.
  // The same freshly aggregated ids bound inbox materialization: hydrating an old cluster alone
  // cannot flood a gardener pass, while current evidence can deterministically refresh its row.
  const aggregatedClusters = aggregateSkillForgeObservations({
    dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    now,
    tuning: input.tuning
  });
  const aggregatedClusterIds = aggregatedClusters.map((cluster) => cluster.id);
  let crossActorRecommendations: CrossActorRecommendationRecord[] = [];
  if (input.apply) {
    for (const cluster of aggregatedClusters) {
      store.appendSkillForgeCluster(cluster);
    }
    crossActorRecommendations = emitCrossActorClusterRecommendationsOnStore(store, {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      now
    });
  }
  const autoDismissedForgeImprovements = input.apply
    ? autoDismissInvalidForgeImprovementsOnStore(store, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        now
      }, config.maxRecommendationsPerPass)
    : [];
  const forgeClusterInboxUpserts = input.apply
    ? materializeSkillForgeImprovementsOnStore(store, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        now,
        clusterIds: aggregatedClusterIds
      }, config.maxRecommendationsPerPass)
    : buildSkillForgeImprovementQueue({
        ...dataset,
        skillForgeClusters: [
          ...dataset.skillForgeClusters.filter((cluster) => !aggregatedClusterIds.includes(cluster.id)),
          ...aggregatedClusters
        ]
      }, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        now,
        clusterIds: aggregatedClusterIds
      }).slice(0, config.maxRecommendationsPerPass);
  const planningDataset = input.apply ? store.snapshot() : dataset;
  const doctorFindings = input.doctorFindings ?? buildSkillDoctorFindings(planningDataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    fsProbe: input.fsProbe,
    cliVerbs: input.cliVerbs,
    toolNames: input.toolNames
  });
  const curationPlans = input.curationPlans ?? [planSkillCuration({
    dataset: planningDataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    tuning: input.tuning
  })];
  const probedStalenessKinds = new Set<SkillStalenessFindingKind>(input.probedStalenessKinds ?? []);
  if (defaultToolNames(planningDataset) !== undefined) probedStalenessKinds.add("missing-tool");
  else probedStalenessKinds.delete("missing-tool");
  if (!input.doctorFindings) {
    if (input.fsProbe) probedStalenessKinds.add("missing-path");
    if (input.cliVerbs) probedStalenessKinds.add("dead-command");
  }
  const pruning: SourcePruningPass = { updates: [], clearedRecommendationIds: [], prunedSourceCount: 0 };
  const freshRecommendations = buildSkillImprovementQueue(planningDataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    now,
    doctorFindings,
    probedStalenessKinds,
    curationPlans,
    tuning: input.tuning
  });
  const currentBySkill = new Map<UUID, SkillImprovementRecommendation>(
    freshRecommendations
      .filter(isSkillTargetedImprovement)
      .map((recommendation) => [recommendation.skillId, recommendation])
  );
  const reactivatedRecommendations = reactivateStaleInProgressRecommendations(
    planningDataset,
    { workspaceId: input.workspaceId, projectId: input.projectId, actorId: input.actorId },
    config,
    currentBySkill,
    now,
    probedStalenessKinds,
    pruning
  );
  const reopenedResolutions = reopenResolvedRecommendations(
    planningDataset,
    { workspaceId: input.workspaceId, projectId: input.projectId },
    config,
    currentBySkill,
    now
  );
  const deferredOutcomes = reconcileDeferredLowEffectivenessRecommendations(
    planningDataset,
    { workspaceId: input.workspaceId, projectId: input.projectId },
    config,
    currentBySkill,
    now,
    new Set(reopenedResolutions.map((recommendation) => recommendation.id))
  );
  const reopenedDismissals = reopenDismissedRecommendations(
    planningDataset,
    { workspaceId: input.workspaceId, projectId: input.projectId },
    config,
    currentBySkill,
    now
  );
  const recoveredSkillIds = new Set([
    ...reactivatedRecommendations.map((recommendation) => recommendation.skillId),
    ...deferredOutcomes.reopened.map((recommendation) => recommendation.skillId),
    ...reopenedDismissals.map((recommendation) => recommendation.skillId),
    ...reopenedResolutions.map((recommendation) => recommendation.skillId)
  ]);
  // skill-usage-priority.v0: recovered rows are rebuilt from durable state, not by the queue
  // builder, so they arrive with no summary. Attach the same freshly derived one the builder uses,
  // so every row in the pass report carries this pass's attention and none carries a stale one.
  const passAttention = recoveredSkillIds.size > 0
    ? deriveInScopeSkillAttention(planningDataset, { workspaceId: input.workspaceId, projectId: input.projectId }, now)
    : new Map<UUID, SkillAttention>();
  const withPassAttention = (recommendation: SkillImprovementRecommendation): AttentionRankedRecommendation => {
    const durable = withoutAttention(recommendation);
    const attention = durable.skillId ? passAttention.get(durable.skillId) : undefined;
    return attention ? { ...durable, attention } : durable;
  };
  const candidateRecommendations: AttentionRankedRecommendation[] = [
    ...reactivatedRecommendations.map(withPassAttention),
    ...deferredOutcomes.reopened.map(withPassAttention),
    ...reopenedDismissals.map(withPassAttention),
    ...reopenedResolutions.map(withPassAttention),
    ...mergeWithExisting(
      planningDataset,
      freshRecommendations.filter(
        (recommendation) => recommendation.skillId && !recoveredSkillIds.has(recommendation.skillId)
      ),
      input,
      probedStalenessKinds,
      now,
      pruning
    )
  ];
  // Safety findings first across the whole candidate list: recovered rows are prepended ahead of
  // the fresh queue, so without this a pass full of reactivated rows could still push a fresh
  // safety-rescan row past the cap. Array sort is stable, so recovery precedence and the
  // attention order are preserved within each tier.
  candidateRecommendations.sort((left, right) => safetyRescanTier(left) - safetyRescanTier(right));
  const recommendations = candidateRecommendations.slice(0, config.maxRecommendationsPerPass);
  const capped = candidateRecommendations.length > recommendations.length;
  // ctx-audit-v1 P4c: surface the curation verdicts the queue carries so the pass
  // receipt/report records what was decided (deprecate/merge/keep), not just counts.
  const verdicts = recommendations
    .filter((recommendation): recommendation is SkillImprovementRecommendation & { verdict: SkillImprovementVerdict } => recommendation.verdict !== null)
    .map((recommendation) => ({ id: recommendation.id, skillId: recommendation.skillId, kind: recommendation.verdict.kind }));
  const repairProviderAdapter = resolveGardenerRepairProviderAdapter(input, config);
  if (!input.apply) {
    return Object.defineProperty({
      mode: "dry-run" as const,
      config,
      recommendations,
      candidateRecommendationCount: candidateRecommendations.length,
      clearedRecommendationIds: pruning.clearedRecommendationIds,
      prunedSourceCount: pruning.prunedSourceCount,
      reactivatedRecommendationCount: reactivatedRecommendations.length,
      confirmedDeferredOutcomeCount: deferredOutcomes.confirmed.length,
      reopenedDeferredOutcomeCount: deferredOutcomes.reopened.length,
      awaitingOutcomeEvidenceCount: deferredOutcomes.awaiting.length,
      awaitingOutcomeEvidence: deferredOutcomes.awaiting,
      reopenedDismissedCount: reopenedDismissals.length,
      reopenedResolvedCount: reopenedResolutions.length,
      autonomyMode,
      // Promotion + hygiene are apply-only mutations; a dry run reports zero and touches nothing.
      promotedCandidateCount: 0,
      promotions: [],
      archivedCandidateCount: 0,
      hygieneArchives: [],
      // Cross-actor recommendations are apply-only receipts; a dry run neither emits nor reports them.
      crossActorRecommendationCount: 0,
      forgeClusterInboxUpsertCount: forgeClusterInboxUpserts.length,
      forgeClusterInboxUpserts,
      capped
    }, "projectionClusters", { value: aggregatedClusters, enumerable: false });
  }

  // Pruning and clearing must persist even when the repair delegation cap excludes the row.
  for (const update of pruning.updates) {
    store.appendSkillImprovement(withoutAttention(update));
  }

  for (const confirmation of deferredOutcomes.confirmed) {
    store.appendSkillImprovement(withoutAttention(confirmation));
  }

  for (const recommendation of recommendations) {
    // skill-usage-priority.v0: `attention` is derived every pass and never durable state. Strip
    // it before the write so no journal event (or replayed dataset row) carries a stale summary;
    // the pass report keeps it on its own objects.
    store.appendSkillImprovement(withoutAttention(recommendation));
  }

  // D3 autonomy actuation: promote qualifying staged candidates, then reclaim idle-unused ones.
  // Both are no-ops unless settings.skillForge.autonomyMode === "auto_bounded" (default off).
  // Promotion runs first; a promoted candidate leaves "candidate" status and is thus excluded
  // from the hygiene sweep. Each reads a fresh snapshot so it sees the prior step's writes.
  const promotions = runAutonomousPromotionPass(store, input, store.snapshot(), autonomyMode, now);
  const hygieneArchives = runCandidateHygienePass(store, input, store.snapshot(), autonomyMode, now);

  const receipt = store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_gardener_run",
    riskLevel: "write",
    status: "executed",
    idempotencyKey: input.idempotencyKey ? `${input.idempotencyKey}:hub_gardener_run` : undefined,
    input: {
      recommendationCount: recommendations.length,
      candidateRecommendationCount: candidateRecommendations.length,
      reactivatedRecommendationCount: reactivatedRecommendations.length,
      confirmedDeferredOutcomeCount: deferredOutcomes.confirmed.length,
      reopenedDeferredOutcomeCount: deferredOutcomes.reopened.length,
      awaitingOutcomeEvidenceCount: deferredOutcomes.awaiting.length,
      reopenedDismissedCount: reopenedDismissals.length,
      reopenedResolvedCount: reopenedResolutions.length,
      verdictCount: verdicts.length,
      promotedCandidateCount: promotions.length,
      archivedCandidateCount: hygieneArchives.length,
      crossActorRecommendationCount: crossActorRecommendations.length,
      forgeClusterInboxUpsertCount: forgeClusterInboxUpserts.length,
      autoDismissedForgeImprovementCount: autoDismissedForgeImprovements.length,
      autonomyMode,
      maxRecommendationsPerPass: config.maxRecommendationsPerPass,
      apply: true,
      repairProviderAdapter
    },
    outputHash: sha256({
      recommendationIds: recommendations.map((item) => item.id),
      clearedRecommendationIds: pruning.clearedRecommendationIds,
      prunedSourceCount: pruning.prunedSourceCount,
      confirmedDeferredOutcomeIds: deferredOutcomes.confirmed.map((item) => item.id),
      verdicts,
      promotedSkillIds: promotions.map((item) => item.skillId),
      archivedSkillIds: hygieneArchives.map((item) => item.skillId),
      crossActorRecommendationClusterIds: crossActorRecommendations.map((item) => item.clusterId),
      forgeClusterInboxIds: forgeClusterInboxUpserts.map((item) => item.id),
      autoDismissedForgeImprovementIds: autoDismissedForgeImprovements.map((item) => item.id)
    }),
    metadata: {
      recommendationCount: recommendations.length,
      candidateRecommendationCount: candidateRecommendations.length,
      clearedRecommendationIds: pruning.clearedRecommendationIds,
      prunedSourceCount: pruning.prunedSourceCount,
      reactivatedRecommendationCount: reactivatedRecommendations.length,
      confirmedDeferredOutcomeCount: deferredOutcomes.confirmed.length,
      reopenedDeferredOutcomeCount: deferredOutcomes.reopened.length,
      awaitingOutcomeEvidenceCount: deferredOutcomes.awaiting.length,
      reopenedDismissedCount: reopenedDismissals.length,
      reopenedResolvedCount: reopenedResolutions.length,
      verdictCount: verdicts.length,
      verdicts,
      promotedCandidateCount: promotions.length,
      archivedCandidateCount: hygieneArchives.length,
      crossActorRecommendationCount: crossActorRecommendations.length,
      forgeClusterInboxUpsertCount: forgeClusterInboxUpserts.length,
      autoDismissedForgeImprovementCount: autoDismissedForgeImprovements.length,
      autoDismissedForgeImprovementIds: autoDismissedForgeImprovements.map((item) => item.id),
      autonomyMode,
      maxRecommendationsPerPass: config.maxRecommendationsPerPass,
      capped,
      enabled: config.enabled,
      repairProviderAdapter
    }
  }));

  const delegation = recommendations.length > 0
    ? delegateTaskOnStore(store, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: input.surface,
        instructions: [
          "Repair the queued skill improvement recommendations. Read each skill and evidence first.",
          "Use hub_get_skill, hub_list_skills, hub_record_skill_contribution, and hub_resolve_skill_improvement.",
          "After editing a skill, record the skill contribution before resolving the recommendation.",
          ...GARDENER_REPAIR_CAPTURE_POLICY,
          "Resolve only with verification evidence that the opening signal stopped firing; staleness rows need current doctor findings/probe context, and a resolved low-effectiveness row stays in a pending outcome window until a later gardener pass confirms or reopens it, judged only on the ratings recorded after the resolution: it is confirmed only once enough of them, from more than one session, are mostly helped or neutral, so your own closeout ratings cannot confirm your repair alone.",
          JSON.stringify(recommendations.map((item) => ({
            id: item.id,
            skillId: item.skillId,
            skillName: item.skillName,
            sources: item.sources
          })))
        ].join("\n"),
        providerAdapter: repairProviderAdapter,
        sourceReceiptIds: [receipt.id],
        idempotencyKey: input.idempotencyKey ? `${input.idempotencyKey}:gardener-delegation` : undefined,
        metadata: { kind: "gardener-pass", recommendationIds: recommendations.map((item) => item.id), repairProviderAdapter },
        now
      })
    : undefined;
  const appliedRecommendations: AttentionRankedRecommendation[] = delegation
    ? recommendations.map((recommendation) => {
        // The in-progress transition is a durable write too: strip the derived summary before
        // it, then hand the report a copy that carries it again (never the stored object).
        const written = store.appendSkillImprovement({
          ...withoutAttention(recommendation),
          status: "in-progress",
          inProgressAt: recommendation.inProgressAt ?? now,
          decisionReceiptId: receipt.id,
          updatedAt: now
        });
        const attention = (recommendation as AttentionRankedRecommendation).attention;
        return attention ? { ...written, attention } : written;
      })
    : recommendations;

  return {
    mode: "apply",
    config,
    recommendations: appliedRecommendations,
    candidateRecommendationCount: candidateRecommendations.length,
    clearedRecommendationIds: pruning.clearedRecommendationIds,
    prunedSourceCount: pruning.prunedSourceCount,
    reactivatedRecommendationCount: reactivatedRecommendations.length,
    confirmedDeferredOutcomeCount: deferredOutcomes.confirmed.length,
    reopenedDeferredOutcomeCount: deferredOutcomes.reopened.length,
    awaitingOutcomeEvidenceCount: deferredOutcomes.awaiting.length,
    awaitingOutcomeEvidence: deferredOutcomes.awaiting,
    reopenedDismissedCount: reopenedDismissals.length,
    reopenedResolvedCount: reopenedResolutions.length,
    autonomyMode,
    promotedCandidateCount: promotions.length,
    promotions,
    archivedCandidateCount: hygieneArchives.length,
    hygieneArchives,
    crossActorRecommendationCount: crossActorRecommendations.length,
    crossActorRecommendations,
    forgeClusterInboxUpsertCount: forgeClusterInboxUpserts.length,
    forgeClusterInboxUpserts,
    autoDismissedForgeImprovementCount: autoDismissedForgeImprovements.length,
    capped,
    receipt,
    delegation
  };
}
