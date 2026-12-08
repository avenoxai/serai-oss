import { skillHintDeliveryFromMetadata, type SkillHintDeliveryChannel } from "./skill-hint-delivery.js";
import { hashReceipt, isManualReceipt, sha256 } from "./receipt.js";
import { sessionAuthoringOnlySkillSlugs, type SessionSkillCloseoutFact, type SessionSkillCloseoutFacts } from "./skill-closeout-enforcement.js";
import {
  classifySkillPublicationStatus,
  isSkillLoadableByActor,
  skillAuthoredBodyDigest,
  slugifySkillName
} from "./skills.js";
import { DEFAULT_TESTING_STAGE_SESSIONLESS_LOOKBACK_MS } from "./testing-stage.js";
import type {
  HookEventRecord,
  HubDataset,
  ResourceScope,
  SkillAttributionEvent,
  SkillAttributionEventKind,
  SkillAttributionEvidenceClass,
  SkillAttributionPolarity,
  SkillAttributionSourceKind,
  SkillCandidate,
  ToolCallReceipt,
  UUID
} from "./types.js";

/**
 * Since DEC0924-C-NEW-2 (2026-09-24), `application` and `verified_outcome` each mean two things:
 * an agent's declaration or verdict, or a hub-observed closeout row (`metadata.evidenceKind:
 * "observed"`: co-occurrence of a load and later work, with no verdict). Any reader or ad-hoc SQL
 * that counts agent evidence must exclude observed rows with `isObservedSkillEvidence` /
 * `metadata->>'evidenceKind' = 'observed'`, the same way load counts must use the event kind.
 */
export const skillAttributionEventKinds = ["offer", "load", "application", "verified_outcome", "attribution"] as const satisfies readonly SkillAttributionEventKind[];
export const skillAttributionEvidenceClasses = [
  "self_report",
  "hook_observed_load",
  "environment_receipt",
  "user_acceptance",
  "approval_resolution",
  "counterfactual_eval",
  "delegated_verifier",
  "hint_offer"
] as const satisfies readonly SkillAttributionEvidenceClass[];
export const skillAttributionSourceKinds = [
  "context_frame",
  "hook_event",
  "skill_read",
  "hub_use_skill",
  "tool_receipt",
  "approval",
  "delegation",
  "self_report",
  "manual"
] as const satisfies readonly SkillAttributionSourceKind[];
export const skillAttributionPolarities = ["positive", "neutral", "negative"] as const satisfies readonly SkillAttributionPolarity[];

/**
 * autoskill-0912 D17 — evidence class is NOT a load instrument.
 *
 * `skill_attribution_events.evidence_class` is a durable Postgres enum
 * (`skill_attribution_evidence_class`, migration 20260708000100) which originally had no offer
 * class, so `createSkillOfferAttributionEvent` stamped offers with the closest legal value,
 * `hook_observed_load`. The consequence measured live on 2026-09-12: 30-day
 * `evidence_class = hook_observed_load` counted 2,681 while `event_kind = load` counted 162 — a
 * 16.5x overstatement for anyone grouping by evidence class, because 2,519 of those rows are
 * OFFERS. An offer is not an observed load.
 *
 * Migration `20260912000500_skill_attribution_evidence_hint_offer.sql` adds `hint_offer`, and the
 * writer stamps it on new offers. Rows written before that keep `hook_observed_load` (no backfill),
 * so the READ-side invariant remains: a load is `eventKind === "load"`, never an evidence class.
 * `isSkillLoadAttributionEvent` is the single predicate every aggregation uses.
 */
export const SKILL_OFFER_PROVISIONAL_EVIDENCE_CLASS: SkillAttributionEvidenceClass = "hook_observed_load";

/**
 * The evidence class offers SHOULD carry. It is now a member of `SkillAttributionEvidenceClass`
 * and of `skillAttributionEvidenceClasses`, because migration
 * `20260912000500_skill_attribution_evidence_hint_offer.sql` declares it and the enum↔union parity
 * pin requires both sides to agree.
 *
 * It is the class `createSkillOfferAttributionEvent` stamps. `docs/DB_PLAN.md` owns that
 * migration's apply state; there is no write-side fallback, so a database without it rejects the
 * literal (22P02).
 */
export const SKILL_OFFER_INTENDED_EVIDENCE_CLASS: SkillAttributionEvidenceClass = "hint_offer";

/** A load is an event KIND. Never infer one from `evidenceClass` (see the note above). */
export function isSkillLoadAttributionEvent(event: Pick<SkillAttributionEvent, "eventKind">): boolean {
  return event.eventKind === "load";
}

/** An offer is an event KIND, regardless of the evidence class the durable enum forced on it. */
export function isSkillOfferAttributionEvent(event: Pick<SkillAttributionEvent, "eventKind">): boolean {
  return event.eventKind === "offer";
}

/**
 * Tally an attribution slice by event kind — the honest shape of the funnel. Every kind is
 * present with an explicit zero so a missing family reads as 0 rather than as absent.
 */
export function countSkillAttributionEventKinds(
  events: readonly Pick<SkillAttributionEvent, "eventKind">[]
): Record<SkillAttributionEventKind, number> {
  const counts = { offer: 0, load: 0, application: 0, verified_outcome: 0, attribution: 0 };
  for (const event of events) {
    if (event.eventKind in counts) counts[event.eventKind] += 1;
  }
  return counts;
}

export const skillVerifiedOutcomeReceiptFamilies = [
  "approval",
  "delegated_verifier",
  "counterfactual_eval",
  "user_acceptance",
  "test",
  "build",
  "check",
  "command"
] as const;

export type SkillVerifiedOutcomeReceiptFamily = typeof skillVerifiedOutcomeReceiptFamilies[number];

export interface SkillVerifiedOutcomeReceiptClassification {
  family: SkillVerifiedOutcomeReceiptFamily;
  evidenceClass: SkillAttributionEvidenceClass;
  sourceKind: SkillAttributionSourceKind;
  polarity: SkillAttributionPolarity;
  confidence: number;
}

function normalizedReceiptFamily(value: unknown): SkillVerifiedOutcomeReceiptFamily | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase().replace(/[-\s]+/g, "_");
  return (skillVerifiedOutcomeReceiptFamilies as readonly string[]).includes(normalized)
    ? normalized as SkillVerifiedOutcomeReceiptFamily
    : undefined;
}

function commandTextFromToolInput(toolInput: unknown): string | undefined {
  if (!toolInput || typeof toolInput !== "object" || Array.isArray(toolInput)) return undefined;
  const record = toolInput as Record<string, unknown>;
  for (const key of ["command", "cmd", "script", "args", "input"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (Array.isArray(value)) {
      const joined = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).join(" ");
      if (joined.trim()) return joined.trim();
    }
  }
  return undefined;
}

function commandHeadFromText(text: string | undefined): string | undefined {
  const trimmed = text?.trim();
  if (!trimmed) return undefined;
  const head = trimmed.split(/\s+/, 1)[0];
  return head?.trim() || undefined;
}


function receiptFamilyFromText(text: string): SkillVerifiedOutcomeReceiptFamily | undefined {
  const normalized = text.toLowerCase();
  if (/\b(test|vitest|jest|playwright|pytest)\b/.test(normalized) || /\b(forge|cargo|go)\s+test\b/.test(normalized)) return "test";
  if (/\b(build|compile)\b/.test(normalized) || /\b(next|vite|cargo|go)\s+build\b/.test(normalized) || /\btsc\s+-b\b/.test(normalized)) return "build";
  if (/\b(check|typecheck|lint|eslint|biome|clippy)\b/.test(normalized) || /\btsc\s+--noemit\b/.test(normalized) || /\bcargo\s+check\b/.test(normalized)) return "check";
  if (/\b(bash|shell|command|execute|exec|run|pnpm|npm|yarn|bun|cargo|go|python|node)\b/.test(normalized)) return "command";
  return undefined;
}

function receiptFamily(receipt: ToolCallReceipt): SkillVerifiedOutcomeReceiptFamily | undefined {
  const metadata = receipt.metadata ?? {};
  const explicit = normalizedReceiptFamily(metadata.receiptFamily);
  if (explicit) return explicit;
  const toolName = receipt.toolName.toLowerCase();
  const metadataHaystack = [
    metadata.verificationKind,
    metadata.checkKind,
    metadata.commandKind,
    metadata.family,
    metadata.kind
  ]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .map((value) => value.trim().toLowerCase())
    .join(" ");
  const includesMetadata = (needles: readonly string[]) => needles.some((needle) => metadataHaystack.includes(needle));
  if (toolName.includes("approval") || includesMetadata(["approval"])) return "approval";
  if (toolName.includes("delegat") || metadata.delegatedVerifier === true || metadata.delegatedVerifier === "true" || includesMetadata(["delegated"])) return "delegated_verifier";
  if (metadata.counterfactualEval === true || metadata.counterfactualEval === "true" || includesMetadata(["counterfactual"])) return "counterfactual_eval";
  if (metadata.userAccepted === true || metadata.userAccepted === "true" || includesMetadata(["user_acceptance", "user-acceptance", "accepted"])) return "user_acceptance";
  const commandText = typeof metadata.command === "string" ? metadata.command : undefined;
  return receiptFamilyFromText([metadataHaystack, toolName, commandText].filter(Boolean).join(" "));
}

export function skillVerifiedOutcomeReceiptMetadata(input: {
  family: SkillVerifiedOutcomeReceiptFamily;
  command?: string;
  verifier?: string;
  metadata?: Record<string, unknown>;
}): Record<string, unknown> {
  const commandHead = commandHeadFromText(input.command);
  return {
    ...(input.metadata ?? {}),
    receiptFamily: input.family,
    verificationKind: input.family,
    ...(commandHead ? { commandHead } : {}),
    ...(input.verifier ? { verifier: input.verifier } : {})
  };
}

export function verifiedOutcomeReceiptMetadataFromToolCall(toolName: string | undefined, toolInput: unknown): Record<string, unknown> | undefined {
  const command = commandTextFromToolInput(toolInput);
  const family = receiptFamilyFromText([toolName ?? "", command ?? ""].join(" "));
  if (!family) return undefined;
  return skillVerifiedOutcomeReceiptMetadata({
    family,
    command,
    metadata: { toolName }
  });
}

function classificationForReceiptFamily(
  family: SkillVerifiedOutcomeReceiptFamily,
  receipt: ToolCallReceipt
): SkillVerifiedOutcomeReceiptClassification {
  const polarity: SkillAttributionPolarity =
    receipt.status === "executed" ? "positive" :
      receipt.status === "failed" || receipt.status === "blocked" ? "negative" :
        "neutral";
  const evidenceClass: SkillAttributionEvidenceClass =
    family === "approval" ? "approval_resolution" :
      family === "delegated_verifier" ? "delegated_verifier" :
        family === "counterfactual_eval" ? "counterfactual_eval" :
          family === "user_acceptance" ? "user_acceptance" :
            "environment_receipt";
  const sourceKind: SkillAttributionSourceKind =
    family === "approval" ? "approval" :
      family === "delegated_verifier" ? "delegation" :
        "tool_receipt";
  return {
    family,
    evidenceClass,
    sourceKind,
    polarity,
    confidence: receipt.status === "planned" ? 0.25 : 0.9
  };
}

export function classifySkillVerifiedOutcomeReceipt(receipt: ToolCallReceipt): SkillVerifiedOutcomeReceiptClassification | undefined {
  const family = receiptFamily(receipt);
  return family ? classificationForReceiptFamily(family, receipt) : undefined;
}

const PROMOTABLE_OUTCOME_EVIDENCE: Record<SkillAttributionEvidenceClass, true | undefined> = {
  self_report: undefined,
  hook_observed_load: undefined,
  environment_receipt: true,
  user_acceptance: true,
  approval_resolution: true,
  counterfactual_eval: true,
  delegated_verifier: true,
  // An offer is the weakest possible signal — it records that a skill was SHOWN. It can never
  // promote an outcome, for exactly the same reason `hook_observed_load` cannot.
  hint_offer: undefined
};

function inEventScope(event: Pick<SkillAttributionEvent, "workspaceId" | "scope" | "projectId">, workspaceId: UUID, projectId?: UUID): boolean {
  if (event.workspaceId !== workspaceId) return false;
  if (event.scope === "global") return true;
  return Boolean(projectId && event.projectId === projectId);
}

function clampConfidence(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 1;
  return Math.max(0, Math.min(1, Number(value.toFixed(4))));
}

function stringList(values: readonly UUID[] | undefined): UUID[] {
  return [...new Set((values ?? []).filter((value): value is UUID => typeof value === "string" && value.length > 0))].sort();
}

function sourceHash(input: {
  skillId: UUID;
  eventKind: SkillAttributionEventKind;
  evidenceClass: SkillAttributionEvidenceClass;
  sourceKind: SkillAttributionSourceKind;
  polarity: SkillAttributionPolarity;
  occurredAt: string;
  sessionId?: UUID;
  runId?: UUID;
  contextSnapshotId?: string;
  contextRenderId?: string;
  sourceEventId?: UUID;
  sourceIdentity?: string;
  receiptIds?: readonly UUID[];
}): string {
  return sha256({
    skillId: input.skillId,
    eventKind: input.eventKind,
    evidenceClass: input.evidenceClass,
    sourceKind: input.sourceKind,
    polarity: input.polarity,
    occurredAt: input.occurredAt,
    sessionId: input.sessionId,
    runId: input.runId,
    contextSnapshotId: input.contextSnapshotId,
    contextRenderId: input.contextRenderId,
    // Keep the historical hash slot stable while allowing a non-run-event identity to influence
    // replay identity without being persisted into SkillAttributionEvent.sourceEventId.
    sourceEventId: input.sourceEventId ?? input.sourceIdentity,
    receiptIds: stringList(input.receiptIds)
  });
}

export interface SkillAttributionEventInput {
  workspaceId: UUID;
  projectId?: UUID;
  scope?: ResourceScope;
  skillId: UUID;
  eventKind: SkillAttributionEventKind;
  evidenceClass: SkillAttributionEvidenceClass;
  sourceKind: SkillAttributionSourceKind;
  polarity: SkillAttributionPolarity;
  confidence?: number;
  receiptIds?: readonly UUID[];
  sessionId?: UUID;
  runId?: UUID;
  contextSnapshotId?: string;
  contextRenderId?: string;
  sourceEventId?: UUID;
  /** Stable identity input for sources that are not rows in run_events. Not persisted. */
  sourceIdentity?: string;
  occurredAt?: string;
  metadata?: Record<string, unknown>;
  id?: UUID;
}

export function createSkillAttributionEvent(input: SkillAttributionEventInput): SkillAttributionEvent {
  const occurredAt = input.occurredAt ?? new Date().toISOString();
  const scope = input.scope ?? (input.projectId ? "project" : "global");
  const receiptIds = stringList(input.receiptIds);
  const hash = sourceHash({ ...input, occurredAt, receiptIds });
  return {
    id: input.id ?? `skill_attr_${hash.slice(0, 32)}`,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope,
    skillId: input.skillId,
    eventKind: input.eventKind,
    evidenceClass: input.evidenceClass,
    sourceKind: input.sourceKind,
    polarity: input.polarity,
    confidence: clampConfidence(input.confidence),
    receiptIds,
    sessionId: input.sessionId,
    runId: input.runId,
    contextSnapshotId: input.contextSnapshotId,
    contextRenderId: input.contextRenderId,
    sourceEventId: input.sourceEventId,
    sourceHash: hash,
    metadata: input.metadata,
    occurredAt,
    createdAt: occurredAt
  };
}

export const SKILL_BODY_EVIDENCE_MODEL_V1 = "authored-skill-body.v1";

function bodyEvidence(skill: SkillCandidate): Record<string, unknown> {
  return { bodyEvidenceModel: SKILL_BODY_EVIDENCE_MODEL_V1, bodyDigest: skillAuthoredBodyDigest(skill) ?? null };
}

function bodySourceIdentity(skill: SkillCandidate): string {
  return `${SKILL_BODY_EVIDENCE_MODEL_V1}:${skillAuthoredBodyDigest(skill) ?? "unbound"}`;
}

function hasCurrentBodyEvidence(event: SkillAttributionEvent, skill: SkillCandidate): boolean {
  const digest = skillAuthoredBodyDigest(skill);
  return digest !== undefined && event.metadata?.bodyEvidenceModel === SKILL_BODY_EVIDENCE_MODEL_V1 && event.metadata?.bodyDigest === digest;
}

export function createSkillLoadAttributionEvent(input: {
  skill: SkillCandidate;
  sourceKind: Extract<SkillAttributionSourceKind, "skill_read" | "hub_use_skill" | "hook_event">;
  evidenceClass?: SkillAttributionEvidenceClass;
  actorId?: UUID;
  sessionId?: UUID;
  runId?: UUID;
  receiptId?: UUID;
  contextSnapshotId?: string;
  contextRenderId?: string;
  /**
   * Stable replay identity for an observation that is not a `run_events` row — the observing hook
   * event's id, for callers that pin `occurredAt` to that event. Feeds the sourceHash ONLY (see
   * `sourceHash`'s `sourceEventId ?? sourceIdentity` slot); it is never written into the durable
   * `sourceEventId` FK, so replaying the same hook returns the existing row instead of forking one.
   */
  sourceIdentity?: string;
  occurredAt?: string;
  metadata?: Record<string, unknown>;
}): SkillAttributionEvent {
  return createSkillAttributionEvent({
    workspaceId: input.skill.workspaceId,
    projectId: input.skill.projectId,
    scope: input.skill.scope,
    skillId: input.skill.id,
    eventKind: "load",
    evidenceClass: input.evidenceClass ?? "hook_observed_load",
    sourceKind: input.sourceKind,
    polarity: "neutral",
    confidence: 1,
    receiptIds: input.receiptId ? [input.receiptId] : undefined,
    sessionId: input.sessionId,
    runId: input.runId,
    contextSnapshotId: input.contextSnapshotId,
    contextRenderId: input.contextRenderId,
    ...(input.sourceIdentity ? { sourceIdentity: input.sourceIdentity } : {}),
    ...(!input.sourceIdentity ? { sourceIdentity: bodySourceIdentity(input.skill) } : {}),
    occurredAt: input.occurredAt,
    metadata: {
      ...(input.metadata ?? {}),
      ...(input.actorId ? { actorId: input.actorId } : {}),
      ...bodyEvidence(input.skill)
    }
  });
}

export const SKILL_SERVE_BOUNDARY_CHECKPOINT_MODEL_V1 = "serve-boundary-load.v1";
export const SKILL_SERVE_BOUNDARY_SESSIONLESS_LOOKBACK_MS = DEFAULT_TESTING_STAGE_SESSIONLESS_LOOKBACK_MS;

export type SkillServeBoundaryPath = "hub_get_skill" | "hub_use_skill" | "skill-get" | "skill-use";

export interface SkillServeBoundaryCheckpointInput {
  dataset: Pick<HubDataset, "hookEvents" | "skillAttributionEvents">;
  skill: SkillCandidate;
  actorId: UUID;
  sourceKind: Extract<SkillAttributionSourceKind, "skill_read" | "hub_use_skill">;
  servePath: SkillServeBoundaryPath;
  servingProjectId?: UUID;
  sessionId?: UUID;
  runId?: UUID;
  occurredAt?: string;
  metadata?: Record<string, unknown>;
  sessionlessLookbackMs?: number;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function serveEventTime(event: Pick<HookEventRecord | SkillAttributionEvent, "createdAt">): number {
  return Date.parse(event.createdAt);
}

function sessionlessServeEventInWindow(
  event: Pick<SkillAttributionEvent, "sessionId" | "createdAt">,
  actorId: UUID,
  eventActorId: unknown,
  nowMs: number,
  lookbackMs: number
): boolean {
  if (event.sessionId || eventActorId !== actorId) return false;
  const createdAtMs = serveEventTime(event);
  return Number.isFinite(createdAtMs) && createdAtMs >= nowMs - lookbackMs && createdAtMs <= nowMs;
}

function matchingServeBoundaryCheckpoint(input: {
  dataset: Pick<HubDataset, "skillAttributionEvents">;
  skill: SkillCandidate;
  actorId: UUID;
  sessionId?: UUID;
  nowMs: number;
  lookbackMs: number;
}): SkillAttributionEvent | undefined {
  return input.dataset.skillAttributionEvents.find((event) => {
    if (
      !inEventScope(event, input.skill.workspaceId, input.skill.projectId) ||
      event.skillId !== input.skill.id ||
      !isSkillLoadAttributionEvent(event) ||
      event.metadata?.applicationSource !== "serve-boundary" ||
      event.metadata?.evidenceModel !== SKILL_SERVE_BOUNDARY_CHECKPOINT_MODEL_V1 ||
      event.metadata?.actorId !== input.actorId ||
      event.metadata?.bodyEvidenceModel !== SKILL_BODY_EVIDENCE_MODEL_V1 ||
      event.metadata?.bodyDigest !== (skillAuthoredBodyDigest(input.skill) ?? null)
    ) return false;
    if (input.sessionId) return event.sessionId === input.sessionId;
    return sessionlessServeEventInWindow(
      event,
      input.actorId,
      event.metadata?.actorId,
      input.nowMs,
      input.lookbackMs
    );
  });
}

interface SkillServeHintTelemetry {
  event: HookEventRecord;
  metadata: Record<string, unknown>;
}

function serveHintTelemetry(input: {
  dataset: Pick<HubDataset, "hookEvents">;
  skill: SkillCandidate;
  servingProjectId?: UUID;
  actorId: UUID;
  sessionId?: UUID;
  nowMs: number;
  lookbackMs: number;
}): SkillServeHintTelemetry | undefined {
  return input.dataset.hookEvents
    .filter((event) => {
      if (
        event.workspaceId !== input.skill.workspaceId ||
        (event.projectId ?? undefined) !== (input.servingProjectId ?? input.skill.projectId ?? undefined) ||
        event.actorId !== input.actorId
      ) return false;
      if (input.sessionId) {
        if (event.sessionId !== input.sessionId) return false;
      } else {
        if (event.sessionId) return false;
        const createdAtMs = serveEventTime(event);
        if (!Number.isFinite(createdAtMs) || createdAtMs < input.nowMs - input.lookbackMs || createdAtMs > input.nowMs) {
          return false;
        }
      }
      return skillHintDeliveryFromMetadata(event.metadata?.skillHintDelivery)?.selectedSkillIds.includes(input.skill.id) === true;
    })
    .sort((left, right) => serveEventTime(right) - serveEventTime(left) || right.id.localeCompare(left.id))
    .map((event) => ({ event, metadata: skillServeHintMetadata(event, input.skill.id) }))
    [0];
}

function skillServeHintMetadata(event: HookEventRecord, skillId: UUID): Record<string, unknown> {
  const delivery = skillHintDeliveryFromMetadata(event.metadata?.skillHintDelivery);
  if (!delivery || !delivery.selectedSkillIds.includes(skillId)) return {};
  const rawHints = event.metadata?.skillHints;
  const hint = Array.isArray(rawHints)
    ? rawHints.find((candidate) =>
        candidate !== null &&
        typeof candidate === "object" &&
        !Array.isArray(candidate) &&
        (candidate as Record<string, unknown>).skillId === skillId
      ) as Record<string, unknown> | undefined
    : undefined;
  const rawPlan = event.metadata?.skillHintPlan;
  const plan = rawPlan !== null && typeof rawPlan === "object" && !Array.isArray(rawPlan)
    ? rawPlan as Record<string, unknown>
    : undefined;
  const rawAnnExecution = plan?.annExecution;
  const annExecution = rawAnnExecution !== null &&
    typeof rawAnnExecution === "object" &&
    !Array.isArray(rawAnnExecution)
    ? rawAnnExecution as Record<string, unknown>
    : undefined;
  const channel = (Object.entries(delivery.channels) as Array<[
    SkillHintDeliveryChannel,
    NonNullable<(typeof delivery.channels)[SkillHintDeliveryChannel]>
  ]>).find(([, observation]) =>
    observation.deliveredSkillIds.includes(skillId) || observation.droppedSkillIds.includes(skillId)
  );
  const selected = delivery.selectedSkillIds.includes(skillId);
  const delivered = delivery.deliveredSkillIds.includes(skillId);
  const selectionScore = finiteNumber(hint?.score);
  const selectionReason = nonEmptyString(hint?.why);
  const annStatus = nonEmptyString(annExecution?.status) ?? nonEmptyString(plan?.annStatus);
  const annLatencyMs = finiteNumber(annExecution?.elapsedMs);
  const provider = nonEmptyString(plan?.provider);
  const trimReason = channel?.[1].droppedSkillIds.includes(skillId)
    ? nonEmptyString(channel[1].dropReason) ?? nonEmptyString(plan?.droppedReason)
    : undefined;
  const framePurpose = nonEmptyString(event.metadata?.framePurpose);
  const taskLensHash = nonEmptyString(event.metadata?.skillHintTaskTokenHash);
  const retrievalReceiptId = nonEmptyString(event.metadata?.retrievalReceiptId);
  return {
    hintSelected: selected,
    hintDelivered: delivered,
    hintEventId: event.id,
    ...(selectionScore !== undefined ? { selectionScore } : {}),
    ...(selectionReason ? { selectionReason } : {}),
    ...(annStatus ? { annStatus } : {}),
    ...(annLatencyMs !== undefined ? { annLatencyMs } : {}),
    ...(provider ? { provider } : {}),
    ...(trimReason ? { trimReason } : {}),
    ...(channel ? { channel: channel[0] } : {}),
    ...(framePurpose ? { framePurpose } : {}),
    ...(taskLensHash ? { taskLensHash } : {}),
    ...(retrievalReceiptId ? { retrievalReceiptId } : {})
  };
}

/**
 * Plan the first durable body-serve checkpoint for one skill in one session. The row is a load:
 * body delivery proves that the skill reached the agent, never that the agent applied or rated it.
 * Sessionless hosts use the same bounded same-actor fallback as the G105 testing-stage family.
 */
export function createSkillServeBoundaryCheckpoint(
  input: SkillServeBoundaryCheckpointInput
): SkillAttributionEvent | undefined {
  const occurredAt = input.occurredAt ?? new Date().toISOString();
  const nowMs = Date.parse(occurredAt);
  if (!Number.isFinite(nowMs)) throw new Error("Skill serve boundary requires a valid occurredAt timestamp.");
  const requestedLookback = input.sessionlessLookbackMs ?? SKILL_SERVE_BOUNDARY_SESSIONLESS_LOOKBACK_MS;
  const lookbackMs = Number.isFinite(requestedLookback) ? Math.max(0, requestedLookback) : 0;
  const sessionId = nonEmptyString(input.sessionId);
  if (matchingServeBoundaryCheckpoint({
    dataset: input.dataset,
    skill: input.skill,
    actorId: input.actorId,
    sessionId,
    nowMs,
    lookbackMs
  })) return undefined;

  const hint = serveHintTelemetry({
    dataset: input.dataset,
    skill: input.skill,
    actorId: input.actorId,
    servingProjectId: input.servingProjectId,
    sessionId,
    nowMs,
    lookbackMs
  });
  const sessionIdentity = sessionId
    ? `session:${sessionId}`
    : `actor-window:${input.actorId}:${lookbackMs > 0 ? Math.floor(nowMs / lookbackMs) : nowMs}`;
  const checkpointIdentity = sha256({
    evidenceModel: SKILL_SERVE_BOUNDARY_CHECKPOINT_MODEL_V1,
    workspaceId: input.skill.workspaceId,
    projectId: input.skill.projectId,
    skillId: input.skill.id,
    sessionIdentity,
    actorId: input.actorId,
    bodyDigest: skillAuthoredBodyDigest(input.skill) ?? null
  });
  return createSkillAttributionEvent({
    id: `skill_attr_${checkpointIdentity.slice(0, 32)}`,
    workspaceId: input.skill.workspaceId,
    projectId: input.skill.projectId,
    scope: input.skill.scope,
    skillId: input.skill.id,
    eventKind: "load",
    evidenceClass: "hook_observed_load",
    sourceKind: input.sourceKind,
    polarity: "neutral",
    confidence: 1,
    sessionId,
    runId: input.runId ?? hint?.event.runId,
    contextSnapshotId: nonEmptyString(hint?.event.metadata?.contextSnapshotId),
    sourceIdentity: `serve-boundary:${checkpointIdentity}`,
    occurredAt,
    metadata: {
      ...(input.metadata ?? {}),
      ...(hint?.metadata ?? {}),
      actorId: input.actorId,
      applicationSource: "serve-boundary",
      evidenceModel: SKILL_SERVE_BOUNDARY_CHECKPOINT_MODEL_V1,
      checkpointKind: "serve-boundary",
      servePath: input.servePath,
      candidate: true,
      selected: true,
      delivered: true,
      loaded: true,
      applied: false,
      rated: false,
      sessionAttribution: sessionId ? "session-exact" : "actor-bounded",
      ...(!sessionId ? { sessionlessLookbackMs: lookbackMs } : {}),
      ...bodyEvidence(input.skill)
    }
  });
}

export function createSkillApplicationAttributionEvent(input: {
  skill: SkillCandidate;
  sourceKind: Extract<SkillAttributionSourceKind, "hub_use_skill" | "hook_event" | "manual" | "self_report" | "tool_receipt">;
  /**
   * Defaults to hook_observed_load. The closeout-declared checkpoint (evidence model
   * v2) passes self_report: the agent's own "I applied it" declaration, not an
   * observation. Application events never count as outcomes either way — they gate
   * hasPriorApplication only — so this override is about ledger honesty, not weight.
   */
  evidenceClass?: SkillAttributionEvidenceClass;
  actorId?: UUID;
  sessionId?: UUID;
  runId?: UUID;
  receiptId?: UUID;
  contextSnapshotId?: string;
  contextRenderId?: string;
  occurredAt?: string;
  intent?: string;
  metadata?: Record<string, unknown>;
}): SkillAttributionEvent {
  return createSkillAttributionEvent({
    workspaceId: input.skill.workspaceId,
    projectId: input.skill.projectId,
    scope: input.skill.scope,
    skillId: input.skill.id,
    eventKind: "application",
    evidenceClass: input.evidenceClass ?? "hook_observed_load",
    sourceKind: input.sourceKind,
    polarity: "neutral",
    confidence: 1,
    receiptIds: input.receiptId ? [input.receiptId] : undefined,
    sessionId: input.sessionId,
    runId: input.runId,
    contextSnapshotId: input.contextSnapshotId,
    contextRenderId: input.contextRenderId,
    occurredAt: input.occurredAt,
    sourceIdentity: bodySourceIdentity(input.skill),
    metadata: {
      ...(input.metadata ?? {}),
      ...(input.actorId ? { actorId: input.actorId } : {}),
      ...(input.intent ? { intent: input.intent } : {}),
      ...bodyEvidence(input.skill)
    }
  });
}

export const SKILL_APPLICATION_CHECKPOINT_MODEL_V1 = "receipt-linked-application.v1";

export interface ReceiptLinkedSkillApplicationCheckpoint {
  applicationEvent: SkillAttributionEvent;
  loadEvent: SkillAttributionEvent;
  workReceipt: ToolCallReceipt;
}

function receiptMatchesSkillScope(receipt: ToolCallReceipt, skill: SkillCandidate): boolean {
  if (receipt.workspaceId !== skill.workspaceId) return false;
  // A workspace-global skill can be applied inside any project in that workspace. Project skills
  // remain exact: a sibling project's receipt can never license their evidence.
  return skill.scope === "global" || (receipt.projectId ?? undefined) === (skill.projectId ?? undefined);
}

/**
 * The router records canonical wrappers, not provider tool names. Their target is
 * trusted only when both the final receipt and its prior admission receipt bind
 * the same exact envelope. A caller-authored metadata label is never enough.
 * Return the work admission receipt: wrapper finals are minted after execution,
 * so their startedAt cannot establish that a skill was loaded before dispatch.
 */
function skillWorkAdmissionReceipt(dataset: Pick<HubDataset, "receipts">, receipt: ToolCallReceipt): ToolCallReceipt | undefined {
  if (receipt.status !== "executed" || isManualReceipt(receipt) || receipt.metadata?.trustedExecution === false) return undefined;
  if (receipt.toolName !== "hub_invoke_tool") {
    // Preserve legacy direct work receipts, but a renamed router wrapper cannot
    // escape validation by making its display name look like a provider tool.
    return !/^hub[._]/.test(receipt.toolName) &&
      receipt.metadata?.toolInvocationAttemptId === undefined &&
      receipt.metadata?.finalizationStage === undefined ? receipt : undefined;
  }
  const final = receipt.metadata;
  if (!final || final.finalizationStage !== "final" || final.executorOutcome !== "executed") return undefined;
  const stringField = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
  if (!stringField(final.targetToolName) || /^hub[._]/.test(final.targetToolName) ||
      !stringField(final.targetToolId) || !stringField(final.targetProvider) ||
      !stringField(final.targetInputHash) || !stringField(final.executorBackend) ||
      !stringField(final.invocationId) || !stringField(final.surface) ||
      !stringField(final.toolInvocationAttemptId) || !stringField(final.toolInvocationAttemptHash)) return undefined;
  const attempt = dataset.receipts.find((item) => item.id === final.toolInvocationAttemptId);
  if (!attempt || attempt.id === receipt.id || attempt.toolName !== "hub_invoke_tool" || attempt.status !== "planned" ||
      isManualReceipt(attempt) || attempt.metadata?.trustedExecution === false ||
      attempt.workspaceId !== receipt.workspaceId || attempt.projectId !== receipt.projectId ||
      attempt.actorId !== receipt.actorId || attempt.sessionId !== receipt.sessionId) return undefined;
  const admitted = attempt.metadata;
  if (!admitted || admitted.attemptStage !== "before_execution" || admitted.attemptPurpose !== "pre_side_effect_audit") return undefined;
  for (const field of ["invocationId", "targetToolId", "targetToolName", "targetProvider", "targetInputHash", "executorBackend", "surface"]) {
    if (admitted[field] !== final[field]) return undefined;
  }
  const envelopeHash = sha256({ targetToolName: final.targetToolName, targetInputHash: final.targetInputHash, surface: final.surface });
  if (receipt.inputHash !== envelopeHash || attempt.inputHash !== envelopeHash ||
      !Number.isSafeInteger(attempt.sequence) || !Number.isSafeInteger(receipt.sequence) ||
      attempt.sequence! < 1 || receipt.sequence! < 1 || attempt.sequence! >= receipt.sequence! ||
      !Number.isFinite(Date.parse(attempt.startedAt)) || !Number.isFinite(Date.parse(receipt.startedAt)) ||
      Date.parse(attempt.startedAt) > Date.parse(receipt.startedAt)) return undefined;
  const { receiptHash: finalHash, ...finalUnsigned } = receipt;
  const { receiptHash: attemptHash, ...attemptUnsigned } = attempt;
  return finalHash && attemptHash && final.toolInvocationAttemptHash === attemptHash &&
    hashReceipt(finalUnsigned) === finalHash && hashReceipt(attemptUnsigned) === attemptHash ? attempt : undefined;
}

/**
 * Resolve only the application rows that satisfy the public receipt-linked checkpoint contract.
 * This is intentionally reusable by readouts and promotion: neither consumer may trust the event's
 * sourceKind/metadata label without joining the executed receipt and prior same-actor load.
 */
export function resolveReceiptLinkedSkillApplicationCheckpoint(input: {
  dataset: Pick<HubDataset, "receipts" | "skillAttributionEvents">;
  skill: SkillCandidate;
  applicationEvent: SkillAttributionEvent;
}): ReceiptLinkedSkillApplicationCheckpoint | undefined {
  return resolveApplicationCheckpoint(input, true);
}

function resolveApplicationCheckpoint(input: {
  dataset: Pick<HubDataset, "receipts" | "skillAttributionEvents">;
  skill: SkillCandidate;
  applicationEvent: SkillAttributionEvent;
}, requireCurrentBody: boolean): ReceiptLinkedSkillApplicationCheckpoint | undefined {
  const event = input.applicationEvent;
  if (requireCurrentBody && !hasCurrentBodyEvidence(event, input.skill)) return undefined;
  if (
    event.skillId !== input.skill.id ||
    event.eventKind !== "application" ||
    event.workspaceId !== input.skill.workspaceId ||
    (event.projectId ?? undefined) !== (input.skill.projectId ?? undefined) ||
    event.scope !== input.skill.scope ||
    event.sourceKind !== "tool_receipt" ||
    event.evidenceClass !== "self_report" ||
    event.metadata?.evidenceModel !== SKILL_APPLICATION_CHECKPOINT_MODEL_V1 ||
    event.metadata?.checkpointKind !== "receipt-linked" ||
    event.metadata?.causalClaim !== "actor-attested" ||
    !event.sessionId ||
    event.receiptIds.length !== 1
  ) return undefined;

  const actorId = typeof event.metadata?.actorId === "string" && event.metadata.actorId.trim()
    ? event.metadata.actorId.trim()
    : undefined;
  if (!actorId) return undefined;

  const workReceipt = input.dataset.receipts.find((receipt) => receipt.id === event.receiptIds[0]);
  const workAdmission = workReceipt ? skillWorkAdmissionReceipt(input.dataset, workReceipt) : undefined;
  if (
    !workReceipt ||
    workReceipt.status !== "executed" ||
    !workAdmission ||
    !receiptMatchesSkillScope(workReceipt, input.skill) ||
    workReceipt.actorId !== actorId ||
    workReceipt.sessionId !== event.sessionId
  ) return undefined;

  const workAt = Date.parse(workAdmission.startedAt);
  const appliedAt = eventTime(event);
  if (!Number.isFinite(workAt) || !Number.isFinite(appliedAt) || workAt !== appliedAt) return undefined;
  if (workReceipt.completedAt !== undefined) {
    const completedAt = Date.parse(workReceipt.completedAt);
    if (!Number.isFinite(completedAt) || completedAt < workAt) return undefined;
  }

  const loadEvent = input.dataset.skillAttributionEvents
    .filter((candidate) =>
      candidate.skillId === input.skill.id &&
      isSkillLoadAttributionEvent(candidate) &&
      (!requireCurrentBody || (candidate.id === event.metadata?.loadEventId && hasCurrentBodyEvidence(candidate, input.skill))) &&
      candidate.workspaceId === input.skill.workspaceId &&
      (candidate.projectId ?? undefined) === (input.skill.projectId ?? undefined) &&
      candidate.scope === input.skill.scope &&
      candidate.sessionId === event.sessionId &&
      candidate.metadata?.actorId === actorId &&
      Number.isFinite(eventTime(candidate)) &&
      eventTime(candidate) <= workAt
    )
    .sort((left, right) => eventTime(right) - eventTime(left))[0];
  if (!loadEvent) return undefined;

  return { applicationEvent: event, loadEvent, workReceipt };
}

/** WORM events are unrecoverable, so a clock-skewed future receipt must be rejected, not recorded. */
const RECEIPT_CLOCK_SKEW_ALLOWANCE_MS = 5 * 60_000;

/**
 * Record an explicit application checkpoint against real governed work.
 *
 * The receipt independently proves that work executed after the skill was loaded. It does not
 * prove the causal claim that the skill affected that work, so the event remains `self_report`
 * evidence while carrying a first-class `tool_receipt` source and exact load/work lineage.
 */
export function createReceiptLinkedSkillApplicationCheckpoint(input: {
  dataset: HubDataset;
  skill: SkillCandidate;
  actorId: UUID;
  sessionId: UUID;
  receiptId: UUID;
  runId?: UUID;
  intent?: string;
}): ReceiptLinkedSkillApplicationCheckpoint {
  const workReceipt = input.dataset.receipts.find((receipt) => receipt.id === input.receiptId);
  if (!workReceipt) throw new Error(`Unknown work receipt ${input.receiptId}.`);
  if (workReceipt.status !== "executed") {
    throw new Error(`Skill application requires an executed work receipt; ${workReceipt.id} is ${workReceipt.status}.`);
  }
  const workAdmission = skillWorkAdmissionReceipt(input.dataset, workReceipt);
  if (!workAdmission) {
    throw new Error(
      `Work receipt ${workReceipt.id} records hub bookkeeping or unverified execution (${workReceipt.toolName}), not governed work; it cannot anchor a skill application.`
    );
  }
  if (
    workReceipt.workspaceId !== input.skill.workspaceId ||
    (input.skill.scope !== "global" &&
      (workReceipt.projectId ?? undefined) !== (input.skill.projectId ?? undefined))
  ) {
    throw new Error(`Work receipt ${workReceipt.id} is outside skill ${input.skill.id}'s scope.`);
  }
  if (workReceipt.actorId !== input.actorId) {
    throw new Error(`Work receipt ${workReceipt.id} belongs to actor ${workReceipt.actorId}, not ${input.actorId}.`);
  }
  if (!workReceipt.sessionId || workReceipt.sessionId !== input.sessionId) {
    throw new Error(`Work receipt ${workReceipt.id} is not bound to session ${input.sessionId}.`);
  }
  if (!skillAuthoredBodyDigest(input.skill)) throw new Error("Skill application requires an authored skill body with exact UTF-8 bytes; empty or generated scaffolds cannot anchor procedural evidence.");
  const workAt = Date.parse(workAdmission.startedAt);
  if (!Number.isFinite(workAt)) throw new Error(`Work receipt ${workReceipt.id} has an invalid startedAt timestamp.`);
  if (workAt > Date.now() + RECEIPT_CLOCK_SKEW_ALLOWANCE_MS) {
    throw new Error(`Work receipt ${workReceipt.id} has a future startedAt; refusing to backdate an application checkpoint.`);
  }

  const loadEvent = input.dataset.skillAttributionEvents
    .filter((event) =>
      event.skillId === input.skill.id &&
      isSkillLoadAttributionEvent(event) &&
      hasCurrentBodyEvidence(event, input.skill) &&
      event.workspaceId === input.skill.workspaceId &&
      (event.projectId ?? undefined) === (input.skill.projectId ?? undefined) &&
      event.sessionId === input.sessionId &&
      event.metadata?.actorId === input.actorId &&
      Number.isFinite(eventTime(event)) &&
      eventTime(event) <= workAt
    )
    .sort((left, right) => eventTime(right) - eventTime(left))[0];
  if (!loadEvent) {
    throw new Error(
      `Skill ${input.skill.id} has no prior load for actor ${input.actorId} in session ${input.sessionId}.`
    );
  }

  return {
    loadEvent,
    workReceipt,
    applicationEvent: createSkillApplicationAttributionEvent({
      skill: input.skill,
      sourceKind: "tool_receipt",
      evidenceClass: "self_report",
      actorId: input.actorId,
      sessionId: input.sessionId,
      runId: input.runId,
      receiptId: workReceipt.id,
      // Bind replay identity and prior-use ordering to admission, not the wrapper
      // final minted after execution. Direct legacy receipts retain their timestamp.
      occurredAt: workAdmission.startedAt,
      intent: input.intent,
      metadata: {
        evidenceModel: SKILL_APPLICATION_CHECKPOINT_MODEL_V1,
        checkpointKind: "receipt-linked",
        causalClaim: "actor-attested",
        loadEventId: loadEvent.id,
        workReceiptId: workReceipt.id,
        workToolName: workReceipt.toolName,
        workReceiptStatus: workReceipt.status,
        workRiskLevel: workReceipt.riskLevel
      }
    })
  };
}

/**
 * Ledger mirror of a rendered skill offer (skills adoption run, 2026-07-11). Offers were
 * previously visible ONLY as `metadata.skillHints` on hook events — the attribution ledger
 * held loads/applications/outcomes but zero offer rows (live prod: 61 events, 0 offers), so
 * the adoption funnel's ledger arm could never anchor its top. One event per rendered hint,
 * idempotent via sourceHash (stable occurredAt = the hook event's createdAt + hookEventId as a
 * hash-only source identity, so replays dedupe without misusing the run_events foreign key).
 *
 * Offers are FUNNEL data, never promotion evidence: projectSkillAttribution only counts
 * verified_outcome events, so the descriptive evidence class here cannot leak into the
 * promotion gate.
 *
 * Identity is NOT moved by the class flip. `evidenceClass` feeds `sourceHash`, and the stores treat
 * the source hash as the canonical identity of an attribution row, so hashing the new class would
 * give every offer a different id from the row the ledger already holds for the same hook, and a
 * replay of that hook would append a second offer. The id and source hash therefore keep the
 * historical hash slot (`SKILL_OFFER_PROVISIONAL_EVIDENCE_CLASS`), exactly as `sourceIdentity`
 * keeps the historical `sourceEventId` slot; only the stamped class is `hint_offer`.
 */
export function createSkillOfferAttributionEvent(input: {
  skill: SkillCandidate;
  sourceKind: Extract<SkillAttributionSourceKind, "context_frame" | "hook_event">;
  actorId?: UUID;
  surface?: string;
  sessionId?: UUID;
  runId?: UUID;
  receiptId?: UUID;
  contextSnapshotId?: string;
  hookEventId?: UUID;
  occurredAt?: string;
  suggestionKey?: string;
  metadata?: Record<string, unknown>;
}): SkillAttributionEvent {
  const identity = createSkillAttributionEvent({
    workspaceId: input.skill.workspaceId,
    projectId: input.skill.projectId,
    scope: input.skill.scope,
    skillId: input.skill.id,
    eventKind: "offer",
    evidenceClass: SKILL_OFFER_PROVISIONAL_EVIDENCE_CLASS,
    sourceKind: input.sourceKind,
    polarity: "neutral",
    confidence: 1,
    receiptIds: input.receiptId ? [input.receiptId] : undefined,
    sessionId: input.sessionId,
    runId: input.runId,
    contextSnapshotId: input.contextSnapshotId,
    sourceIdentity: input.hookEventId,
    occurredAt: input.occurredAt,
    metadata: {
      ...(input.metadata ?? {}),
      ...(input.actorId ? { actorId: input.actorId } : {}),
      ...(input.surface ? { surface: input.surface } : {}),
      ...(input.suggestionKey ? { suggestionKey: input.suggestionKey } : {}),
      ...(input.hookEventId ? { hookEventId: input.hookEventId } : {})
    }
  });
  return { ...identity, evidenceClass: SKILL_OFFER_INTENDED_EVIDENCE_CLASS };
}

/**
 * HUBREV-P5: a self-report written by the current rating path is stamped with the v2 evidence
 * model, like every other outcome the post-2026-07-11 writers produce. Before this, all 1,578 live
 * self-reports carried no model at all and were indistinguishable from the quarantined legacy rows
 * the old PostToolUse path manufactured. The stamp is a ledger-honesty label, NOT a promotion
 * grant: `projectSkillAttribution` still requires a receipt-linked, promotable evidence class, so
 * a v2 self-report stays out of `helped` exactly as before (SEC-05A: self-reported outcomes never
 * carry promotion authority). Metadata is not part of the sourceHash, so the stamp does not move a
 * replayed row's identity.
 */
export function createSelfReportedSkillOutcomeAttributionEvent(input: {
  skill: SkillCandidate;
  outcome: "helped" | "neutral" | "misled" | "stale";
  sessionId?: UUID;
  runId?: UUID;
  receiptId?: UUID;
  occurredAt?: string;
  note?: string;
  /** Which agent channel carried the verdict. Defaults to the closeout payload (`self_reported`). */
  evidenceKind?: SkillVerdictEvidenceKind;
  /** Extra ledger breadcrumbs (e.g. upgradeSkippedReason when a cited receipt failed to resolve). */
  metadata?: Record<string, unknown>;
}): SkillAttributionEvent {
  const polarity: SkillAttributionPolarity = input.outcome === "helped" ? "positive" : input.outcome === "neutral" ? "neutral" : "negative";
  return createSkillAttributionEvent({
    workspaceId: input.skill.workspaceId,
    projectId: input.skill.projectId,
    scope: input.skill.scope,
    skillId: input.skill.id,
    eventKind: "verified_outcome",
    evidenceClass: "self_report",
    sourceKind: "self_report",
    polarity,
    confidence: 0.25,
    receiptIds: input.receiptId ? [input.receiptId] : undefined,
    sessionId: input.sessionId,
    runId: input.runId,
    occurredAt: input.occurredAt,
    metadata: {
      ...(input.metadata ?? {}),
      evidenceModel: SKILL_EVIDENCE_MODEL_V2,
      evidenceKind: input.evidenceKind ?? "self_reported",
      outcome: input.outcome,
      ...(input.note ? { note: input.note } : {}),
      ...bodyEvidence(input.skill)
    }
  });
}

/**
 * Cumulative session loaded-skill slugs — the ONE aggregator every closeout consumer
 * must use (F-SKILL-HINT-SESSION-SCOPE-CROSSTALK-001 matching: same workspace,
 * project, session, actor AND surface, so sessionless siblings from other actors
 * never cross-attribute). Seeds from the current (not-yet-appended) event's report,
 * then unions every prior session event's loadedSkillNames capture. `reported` =
 * at least one explicit load signal was seen (a present array, even empty) — the
 * license for negative/ignore scoring. The current transcript-union on Claude Code
 * makes the CURRENT report cumulative already; other surfaces only get cumulative
 * truth through this scan, so seeding from the current input alone is not a contract.
 *
 * LOADREG-F7: a slug the session authored and only ever read as a skill body is not loaded
 * (`sessionAuthoringOnlySkillSlugs`); `reported` is unaffected. `currentLoadedSources` is the
 * current event's `loadedSkillSources`, when the caller holds them.
 */
export function collectSessionLoadedSkillSlugs(input: {
  hookEvents: readonly HookEventRecord[];
  currentLoadedNames?: unknown;
  currentLoadedSources?: unknown;
  workspaceId: UUID;
  projectId?: UUID;
  sessionId?: UUID;
  actorId?: UUID;
  surface?: string;
}): { slugs: Set<string>; reported: boolean } {
  const slugs = new Set<string>();
  let reported = Array.isArray(input.currentLoadedNames);
  loadedSkillNameSlugsInto(input.currentLoadedNames, slugs);
  for (const prior of input.hookEvents) {
    if (prior.workspaceId !== input.workspaceId) continue;
    if ((prior.projectId ?? undefined) !== (input.projectId ?? undefined)) continue;
    if ((prior.sessionId ?? undefined) !== (input.sessionId ?? undefined)) continue;
    if (prior.actorId !== input.actorId) continue;
    if (prior.surface !== input.surface) continue;
    if (!Array.isArray(prior.metadata?.loadedSkillNames)) continue;
    reported = true;
    loadedSkillNameSlugsInto(prior.metadata?.loadedSkillNames, slugs);
  }
  if (slugs.size > 0) {
    for (const slug of sessionAuthoringOnlySkillSlugs({
      hookEvents: input.hookEvents,
      scope: input,
      currentLoadedNames: input.currentLoadedNames,
      currentLoadedSources: input.currentLoadedSources
    })) {
      slugs.delete(slug);
    }
  }
  return { slugs, reported };
}

export function loadedSkillNameSlugsInto(value: unknown, out: Set<string>): void {
  if (!Array.isArray(value)) return;
  for (const name of value) {
    if (typeof name !== "string") continue;
    const trimmed = name.trim();
    if (!trimmed) continue;
    out.add(slugifySkillName(trimmed));
  }
}

/**
 * Evidence-model version stamped on causally-honest outcome events. The promotable
 * gate requires it: every pre-v2 verified_outcome — including the receipt-minted
 * rows the old PostToolUse path manufactured for EVERY loaded skill on ANY tool
 * call — is quarantined out of autonomous promotion rather than migrated.
 */
export const SKILL_EVIDENCE_MODEL_V2 = "v2";

/**
 * Receipt-UPGRADED closeout outcome (evidence model v2). The agent's own
 * helped/misled declaration is the causal claim; the CITED receipt (the verdict's
 * receiptIds, resolved and validated by the caller) proves real governed work
 * happened in the same session. Deliberately flat evidence class: the old
 * receiptEvidenceClass inferred approval_resolution/delegated_verifier from
 * tool-name substrings and caller-set metadata booleans, which let a REJECTED
 * approval outrank a real environment receipt. Validated semantic classes can
 * return in v3 with real semantics; until then everything is environment_receipt.
 */
export function createReceiptUpgradedSkillOutcomeAttributionEvent(input: {
  skill: SkillCandidate;
  outcome: "helped" | "misled";
  receipt: ToolCallReceipt;
  sessionId?: UUID;
  runId?: UUID;
  occurredAt?: string;
  note?: string;
  /** The agent channel the upgraded verdict arrived on. Defaults to the closeout payload. */
  evidenceKind?: SkillVerdictEvidenceKind;
}): SkillAttributionEvent {
  return createSkillAttributionEvent({
    workspaceId: input.skill.workspaceId,
    projectId: input.skill.projectId,
    scope: input.skill.scope,
    skillId: input.skill.id,
    eventKind: "verified_outcome",
    evidenceClass: "environment_receipt",
    sourceKind: "tool_receipt",
    polarity: input.outcome === "helped" ? "positive" : "negative",
    confidence: 0.9,
    receiptIds: [input.receipt.id],
    sessionId: input.sessionId ?? input.receipt.sessionId,
    runId: input.runId,
    occurredAt: input.occurredAt,
    sourceIdentity: bodySourceIdentity(input.skill),
    metadata: {
      evidenceModel: SKILL_EVIDENCE_MODEL_V2,
      evidenceKind: input.evidenceKind ?? "self_reported",
      upgradedFrom: "self_report",
      outcome: input.outcome,
      toolName: input.receipt.toolName,
      receiptStatus: input.receipt.status,
      ...(input.note ? { note: input.note } : {}),
      ...bodyEvidence(input.skill)
    }
  });
}

/**
 * DEC0924-C-NEW-2 / HUBREV-P5 (wave-vq-0924) — WHO produced a closeout or rating evidence row.
 * Stamped as `metadata.evidenceKind` on every application and verified_outcome row the closeout
 * and rating paths write, so a reader can weight or ignore each kind without guessing:
 *
 *   - `observed`        — the HUB wrote it at a Stop/PreCompact closeout from what it saw: a load
 *                         boundary and the governed work after it. It carries NO verdict (no
 *                         `outcome` key, neutral polarity), never the v2 stamp, never a
 *                         `skill_outcome_events` row and never a usage-counter bump.
 *   - `self_reported`   — the agent's verdict, supplied in the closeout payload (`skillOutcomes`).
 *   - `explicit_rating` — the agent's verdict, supplied through `hub skill rate` / `hub_skill_rate`.
 *
 * Precedence per (session, skill): an agent verdict (either of the last two) always wins over an
 * observed row. The writer skips the observed row when a verdict already exists; a reader that
 * meets both counts the verdict only (see `observedCloseoutEvidence` in the adoption readout).
 */
export const SKILL_EVIDENCE_KINDS = ["observed", "self_reported", "explicit_rating"] as const;
export type SkillEvidenceKind = (typeof SKILL_EVIDENCE_KINDS)[number];
/** The two kinds that carry an agent's verdict. */
export type SkillVerdictEvidenceKind = Exclude<SkillEvidenceKind, "observed">;

/** Evidence model of hub-observed closeout rows. Deliberately NOT v2: v2 is the promotion ledger. */
export const SKILL_CLOSEOUT_OBSERVED_EVIDENCE_MODEL_V1 = "closeout-observed.v1";

/** Below a self-report's 0.25: the hub saw co-occurrence, not use, and makes no causal claim. */
export const SKILL_OBSERVED_EVIDENCE_CONFIDENCE = 0.1;

/** The row's evidence kind, or undefined for a row written before the label existed. */
export function skillEvidenceKindOf(event: { metadata?: Record<string, unknown> }): SkillEvidenceKind | undefined {
  const value = event.metadata?.evidenceKind;
  return typeof value === "string" && (SKILL_EVIDENCE_KINDS as readonly string[]).includes(value)
    ? value as SkillEvidenceKind
    : undefined;
}

/**
 * THE predicate every consumer uses to keep hub-observed rows out of agent-evidence counts
 * (ratings, applications, promotion). It matches either label, so a row that carries only one of
 * them is still recognised; the D17 lesson (`isSkillLoadAttributionEvent`) is that a rule enforced
 * one call site at a time gets re-broken one call site at a time.
 */
export function isObservedSkillEvidence(event: { metadata?: Record<string, unknown> }): boolean {
  return event.metadata?.evidenceKind === "observed" ||
    event.metadata?.evidenceModel === SKILL_CLOSEOUT_OBSERVED_EVIDENCE_MODEL_V1;
}

export interface ObservedCloseoutSkillEvidenceInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  sessionId: UUID;
  runId?: UUID;
  /** The closeout receipt whose `skillCloseout` metadata carries the facts these rows summarise. */
  closeoutReceiptId?: UUID;
  /** The read-time facts the Stop already computed (`resolveSessionSkillCloseoutFacts`). */
  facts: SessionSkillCloseoutFacts;
  /** Slugs this closeout's own payload rated: their verdict wins, so no observed row is written. */
  ratedSlugs?: ReadonlySet<string>;
}

type ObservedEvidenceEventKind = Extract<SkillAttributionEventKind, "application" | "verified_outcome">;

/**
 * The in-scope hub skill a closeout fact's slug names, resolved exactly as the native load ledger
 * resolves it (`persistNativeSkillLoads`): a project row outranks a same-named global row, and the
 * closing actor must be able to load it (audience + SEC-05A). A retired skill's evidence accrual is
 * over, so it is never named. Returns every same-slug candidate too, so the verdict-precedence check
 * matches a rating recorded against any of them.
 */
function observedEvidenceSkill(
  input: Pick<ObservedCloseoutSkillEvidenceInput, "dataset" | "workspaceId" | "projectId" | "actorId">,
  slug: string
): { skill?: SkillCandidate; sameSlugIds: Set<UUID> } {
  const candidates = input.dataset.skills.filter((skill) =>
    skill.workspaceId === input.workspaceId &&
    (!skill.projectId || skill.projectId === input.projectId) &&
    slugifySkillName(skill.name) === slug
  );
  const sameSlugIds = new Set(candidates.map((skill) => skill.id));
  const skill = [...candidates]
    .sort((left, right) => Number(Boolean(right.projectId)) - Number(Boolean(left.projectId)))
    .find((candidate) =>
      classifySkillPublicationStatus(candidate.status) !== "retired" &&
      isSkillLoadableByActor({
        dataset: input.dataset,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        skill: candidate
      })
    );
  return { skill, sameSlugIds };
}

/** Does this session already carry an AGENT verdict (either family) for any same-slug skill? */
function sessionHasAgentVerdict(
  dataset: Pick<HubDataset, "skillOutcomeEvents" | "skillAttributionEvents">,
  scope: { workspaceId: UUID; sessionId: UUID },
  skillIds: ReadonlySet<UUID>
): boolean {
  const rated = dataset.skillOutcomeEvents.some((event) =>
    event.workspaceId === scope.workspaceId &&
    (event.sessionId ?? undefined) === scope.sessionId &&
    skillIds.has(event.skillId)
  );
  if (rated) return true;
  // The attribution twin as well: a Supabase runtime without schema-v2 outcome hydration can hold
  // the verified_outcome row of a rating while its skill_outcome_events row is not in the snapshot.
  return dataset.skillAttributionEvents.some((event) =>
    event.eventKind === "verified_outcome" &&
    !isObservedSkillEvidence(event) &&
    event.workspaceId === scope.workspaceId &&
    (event.sessionId ?? undefined) === scope.sessionId &&
    skillIds.has(event.skillId)
  );
}

function hasObservedEvidenceRow(
  dataset: Pick<HubDataset, "skillAttributionEvents">,
  scope: { workspaceId: UUID; sessionId: UUID; actorId: UUID },
  skillId: UUID,
  eventKind: ObservedEvidenceEventKind
): boolean {
  return dataset.skillAttributionEvents.some((event) =>
    event.eventKind === eventKind &&
    isObservedSkillEvidence(event) &&
    event.skillId === skillId &&
    event.workspaceId === scope.workspaceId &&
    (event.sessionId ?? undefined) === scope.sessionId &&
    event.metadata?.actorId === scope.actorId
  );
}

/**
 * LOADREG-F9 — an observed row's id is its identity tuple (evidence model, kind, session, actor,
 * skill) and nothing else. The sourceHash still folds in the fact-derived `occurredAt`, so two Stops
 * whose facts disagree on the work boundary (a hydrated window that saw different receipts) hashed
 * to two rows; with the id fixed here the second one collapses onto the first by id in every store
 * (the Supabase upsert and the atomic closeout both ignore a conflicting id).
 */
function observedEvidenceRowId(input: { eventKind: ObservedEvidenceEventKind; sessionId: UUID; actorId: UUID; skillId: UUID }): string {
  return `skill_attr_${sha256({
    model: SKILL_CLOSEOUT_OBSERVED_EVIDENCE_MODEL_V1,
    eventKind: input.eventKind,
    sessionId: input.sessionId,
    actorId: input.actorId,
    skillId: input.skillId
  }).slice(0, 32)}`;
}

function observedEvidenceEvent(input: {
  skill: SkillCandidate;
  eventKind: ObservedEvidenceEventKind;
  actorId: UUID;
  sessionId: UUID;
  runId?: UUID;
  occurredAt: string;
  metadata: Record<string, unknown>;
}): SkillAttributionEvent {
  return createSkillAttributionEvent({
    id: observedEvidenceRowId({
      eventKind: input.eventKind,
      sessionId: input.sessionId,
      actorId: input.actorId,
      skillId: input.skill.id
    }),
    workspaceId: input.skill.workspaceId,
    projectId: input.skill.projectId,
    scope: input.skill.scope,
    skillId: input.skill.id,
    eventKind: input.eventKind,
    // The closest honest values the durable enums hold: the hub observed it through the hook
    // stream. Neither class nor source is promotable, and the outcome row's polarity is neutral
    // because no verdict exists to give it any other.
    evidenceClass: "hook_observed_load",
    sourceKind: "hook_event",
    polarity: "neutral",
    confidence: SKILL_OBSERVED_EVIDENCE_CONFIDENCE,
    sessionId: input.sessionId,
    runId: input.runId,
    // The id above is (skill, kind, session, actor); the sourceHash adds the fact-derived timestamp
    // below and stays as it was. The closeout receipt id is deliberately in neither (it changes
    // every Stop); it rides in metadata, so a hidden duplicate from a later Stop collapses onto the
    // same id even when its facts moved the timestamp.
    sourceIdentity: `${SKILL_CLOSEOUT_OBSERVED_EVIDENCE_MODEL_V1}:${input.eventKind}:${input.actorId}`,
    occurredAt: input.occurredAt,
    metadata: {
      ...input.metadata,
      evidenceKind: "observed",
      evidenceModel: SKILL_CLOSEOUT_OBSERVED_EVIDENCE_MODEL_V1,
      intent: "closeout-hub-observed",
      causalClaim: "none",
      actorId: input.actorId,
      ...bodyEvidence(input.skill)
    }
  });
}

function observedOutcomeObservation(fact: SessionSkillCloseoutFact): "linked-failure" | "work-followed" | "no-work" {
  if (fact.linkedFailure) return "linked-failure";
  return (fact.workAfterLoadCount ?? 0) > 0 ? "work-followed" : "no-work";
}

/**
 * DEC0924-C-NEW-2 — the evidence an observed Stop closeout owes the ledger, and nothing more.
 *
 * Since `8f50c576b` the observed closeout satisfied the session and wrote no row at all, so the
 * application / verified-outcome / rating families went dark in production on 2026-09-13. This
 * restores the honest half: for each loaded skill the hub OBSERVED (a real load boundary — never a
 * slug the payload merely declared) at an ELIGIBLE closeout, one pair per (session, actor, skill):
 *
 *   - an `application` row when governed work followed the load (`applicationBasis:
 *     "work-after-load"`, `causalClaim: "none"`): the skill was in context while work happened;
 *   - a `verified_outcome` row with NO verdict (`rated: false`, neutral polarity, `observation`
 *     ∈ work-followed | no-work | linked-failure).
 *
 * What it must never do (DESIGN §11 S4, the mechanism deleted on 2026-07-11): infer `helped` —
 * or any verdict — from a load, write a `skill_outcome_events` row, bump a usage counter, stamp v2,
 * or produce a promotable class. Every row is labeled `evidenceKind: "observed"` so the promotion
 * projection, the gardener and the adoption readout can keep it apart from agent verdicts.
 *
 * Agent verdicts win: a slug rated in this closeout's payload, or any same-slug skill already rated
 * in this session (either rating family), gets no observed row. Idempotent: a kind already written
 * for (session, actor, skill) is not written again, and the row id is that tuple alone (LOADREG-F9),
 * so a duplicate the hydrated window could not see collapses onto the same id whatever its facts.
 *
 * Pure: plans rows, appends nothing. The caller persists them with the closeout unit.
 */
export function planObservedCloseoutSkillEvidence(input: ObservedCloseoutSkillEvidenceInput): SkillAttributionEvent[] {
  if (!input.facts.eligible) return [];
  const scope = { workspaceId: input.workspaceId, sessionId: input.sessionId, actorId: input.actorId };
  const planned: SkillAttributionEvent[] = [];
  for (const fact of input.facts.facts) {
    // The hub observed nothing about a payload-only load (no boundary), and an unscanned session
    // (`workAfterLoadCount` absent) is an unknown, not a fact to record.
    if (fact.source !== "observed" || !fact.firstLoadAt || fact.workAfterLoadCount === undefined) continue;
    if (input.ratedSlugs?.has(fact.slug)) continue;
    const { skill, sameSlugIds } = observedEvidenceSkill(input, fact.slug);
    if (!skill) continue;
    if (sessionHasAgentVerdict(input.dataset, scope, sameSlugIds)) continue;

    const worked = fact.workAfterLoadCount > 0;
    const occurredAt = fact.firstWorkAfterLoadAt ?? fact.firstLoadAt;
    const facts: Record<string, unknown> = {
      loadSource: fact.source,
      loadedCount: fact.loadedCount,
      firstLoadAt: fact.firstLoadAt,
      workAfterLoadCount: fact.workAfterLoadCount,
      ...(fact.firstWorkAfterLoadAt ? { firstWorkAfterLoadAt: fact.firstWorkAfterLoadAt } : {}),
      ...(fact.workReceiptId ? { workReceiptId: fact.workReceiptId } : {}),
      ...(input.closeoutReceiptId ? { closeoutReceiptId: input.closeoutReceiptId } : {})
    };
    if (worked && !hasObservedEvidenceRow(input.dataset, scope, skill.id, "application")) {
      planned.push(observedEvidenceEvent({
        skill,
        eventKind: "application",
        actorId: input.actorId,
        sessionId: input.sessionId,
        runId: input.runId,
        occurredAt,
        metadata: { ...facts, applicationBasis: "work-after-load" }
      }));
    }
    if (!hasObservedEvidenceRow(input.dataset, scope, skill.id, "verified_outcome")) {
      planned.push(observedEvidenceEvent({
        skill,
        eventKind: "verified_outcome",
        actorId: input.actorId,
        sessionId: input.sessionId,
        runId: input.runId,
        occurredAt,
        metadata: {
          ...facts,
          rated: false,
          observation: observedOutcomeObservation(fact),
          ...(fact.linkedFailure
            ? { linkedFailure: { receiptId: fact.linkedFailure.receiptId, toolName: fact.linkedFailure.toolName, at: fact.linkedFailure.at } }
            : {})
        }
      }));
    }
  }
  return planned;
}

export interface SkillAttributionProjection {
  skillId: UUID;
  currentBodyDigest: string | null;
  positiveEvidenceScope: "current-authored-body";
  adverseEvidenceScope: "historical-validated-v2";
  distinctPositiveSessions: number;
  helped: number;
  neutral: number;
  misled: number;
  stale: number;
  outcomeCount: number;
  positiveConfidence: number;
  hasSucceededRunAttribution: boolean;
  promotablePositiveEventIds: UUID[];
  ignoredPositiveEventIds: UUID[];
}

function eventTime(event: Pick<SkillAttributionEvent, "occurredAt" | "createdAt">): number {
  return Date.parse(event.occurredAt || event.createdAt || "");
}

function isPromotableEvidence(evidenceClass: SkillAttributionEvidenceClass): boolean {
  return PROMOTABLE_OUTCOME_EVIDENCE[evidenceClass] === true;
}

interface ValidatedSkillOutcomeCheckpoint extends ReceiptLinkedSkillApplicationCheckpoint {
  /** The particular cited execution that passed the application → outcome interval check. */
  outcomeReceipt: ToolCallReceipt;
  /** Its already-validated work-admission receipt; never recompute the hash chain. */
  outcomeAdmission: ToolCallReceipt;
}

function validatedOutcomeApplication(input: {
  dataset: Pick<HubDataset, "receipts" | "skillAttributionEvents">;
  skill: SkillCandidate;
  outcome: SkillAttributionEvent;
}): ValidatedSkillOutcomeCheckpoint | undefined {
  const requireCurrentBody = input.outcome.polarity === "positive";
  if (requireCurrentBody && !hasCurrentBodyEvidence(input.outcome, input.skill)) return undefined;
  const outcomeAt = eventTime(input.outcome);
  if (!input.outcome.sessionId || !Number.isFinite(outcomeAt)) return undefined;

  const applications = input.dataset.skillAttributionEvents
    .filter((event) =>
      event.skillId === input.skill.id &&
      event.eventKind === "application" &&
      event.sessionId === input.outcome.sessionId &&
      Number.isFinite(eventTime(event)) &&
      eventTime(event) <= outcomeAt
    )
    .sort((left, right) => eventTime(right) - eventTime(left));
  for (const applicationEvent of applications) {
    const checkpoint = resolveApplicationCheckpoint({
      dataset: input.dataset,
      skill: input.skill,
      applicationEvent
    }, requireCurrentBody);
    if (!checkpoint) continue;
    const actorId = String(applicationEvent.metadata?.actorId ?? "");
    const applicationAt = eventTime(applicationEvent);
    for (const receipt of input.dataset.receipts) {
      if (!input.outcome.receiptIds.includes(receipt.id)) continue;
      const admission = skillWorkAdmissionReceipt(input.dataset, receipt);
      if (
        receipt.status !== "executed" ||
        !admission ||
        !receiptMatchesSkillScope(receipt, input.skill) ||
        receipt.actorId !== actorId ||
        receipt.sessionId !== input.outcome.sessionId
      ) continue;
      const startedAt = Date.parse(admission.startedAt);
      const completedAt = Date.parse(receipt.completedAt ?? receipt.startedAt);
      if (Number.isFinite(startedAt) && Number.isFinite(completedAt) &&
        startedAt >= applicationAt && completedAt >= startedAt && completedAt <= outcomeAt) {
        return { ...checkpoint, outcomeReceipt: receipt, outcomeAdmission: admission };
      }
    }
  }
  return undefined;
}

function validatedReceiptLinkedOutcome(input: {
  dataset: Pick<HubDataset, "receipts" | "skillAttributionEvents">;
  skill: SkillCandidate;
  event: SkillAttributionEvent;
}): ValidatedSkillOutcomeCheckpoint | undefined {
  // Evidence-model quarantine is not a causal-benefit claim. v2 corroborates a
  // declaration with execution; SEC-05A remains closed pending independent evaluation.
  if (
    input.event.eventKind !== "verified_outcome" ||
    input.event.metadata?.evidenceModel !== SKILL_EVIDENCE_MODEL_V2 ||
    !isPromotableEvidence(input.event.evidenceClass) ||
    input.event.sourceKind !== "tool_receipt" ||
    input.event.receiptIds.length === 0
  ) return undefined;
  const outcome = input.event.metadata?.outcome;
  if (outcome !== undefined && !(
    (outcome === "helped" && input.event.polarity === "positive") ||
    (outcome === "neutral" && input.event.polarity === "neutral") ||
    ((outcome === "misled" || outcome === "stale") && input.event.polarity === "negative")
  )) return undefined;
  return validatedOutcomeApplication({ dataset: input.dataset, skill: input.skill, outcome: input.event });
}

/**
 * Credit only a run named by an earlier checkpoint and bound to validated work.
 * A load and application pair that both lack runId can never credit a run.
 * A legacy succeeded run without finishedAt is credited without an upper duration
 * bound; this deliberate fail-open is accepted because promotion is hard-disabled
 * and an invisible refusal class is worse.
 */
function outcomeHasSucceededRun(input: {
  run: HubDataset["runs"][number] | undefined;
  event: SkillAttributionEvent;
  checkpoint: ValidatedSkillOutcomeCheckpoint;
}): boolean {
  const { run, event, checkpoint } = input;
  const receipt = checkpoint.outcomeReceipt;
  // A same-project success is not enough. Bind the persisted run to the actual
  // validated execution, including for global skills used inside a project.
  // Compare the actual project IDs; do not infer a run scope from the receipt.
  if (
    !run || run.status !== "succeeded" || !event.runId || !event.sessionId ||
    run.id !== event.runId ||
    run.workspaceId !== receipt.workspaceId ||
    (run.projectId ?? undefined) !== (receipt.projectId ?? undefined) ||
    checkpoint.workReceipt.workspaceId !== receipt.workspaceId ||
    (checkpoint.workReceipt.projectId ?? undefined) !== (receipt.projectId ?? undefined) ||
    run.actorId !== receipt.actorId ||
    run.sessionId !== event.sessionId || run.sessionId !== receipt.sessionId
  ) return false;
  // The outcome cannot invent a run association. At least one earlier checkpoint
  // must name this run, and any other named run must agree (even in one session).
  const linkedRunIds = [checkpoint.loadEvent.runId, checkpoint.applicationEvent.runId];
  if (!linkedRunIds.includes(run.id) || linkedRunIds.some((id) => id !== undefined && id !== run.id)) return false;
  const admission = checkpoint.outcomeAdmission;
  const startedAt = Date.parse(run.startedAt);
  const workStartedAt = Date.parse(admission.startedAt);
  const workCompletedAt = Date.parse(receipt.completedAt ?? receipt.startedAt);
  if (!Number.isFinite(startedAt) || startedAt > workStartedAt) return false;
  // An explicit finish must contain the execution interval and never occur after
  // the outcome; legacy succeeded runs may omit finishedAt.
  if (run.finishedAt !== undefined) {
    const finishedAt = Date.parse(run.finishedAt);
    if (!Number.isFinite(finishedAt) || finishedAt < workCompletedAt || finishedAt > eventTime(event)) return false;
  }
  return true;
}

export function projectSkillAttribution(input: {
  dataset: Pick<HubDataset, "skillAttributionEvents" | "receipts"> & Partial<Pick<HubDataset, "runs">>;
  skill: SkillCandidate;
}): SkillAttributionProjection {
  const events = input.dataset.skillAttributionEvents
    .filter((event) => event.skillId === input.skill.id && inEventScope(event, input.skill.workspaceId, input.skill.projectId))
    .sort((left, right) => eventTime(left) - eventTime(right) || left.id.localeCompare(right.id));
  // Keep the run index bounded to the hydrated dataset. Missing runs fail closed;
  // ownership and execution lineage are checked against each validated outcome below.
  const runsById = new Map((input.dataset.runs ?? []).map((run) => [run.id, run]));
  const projection: SkillAttributionProjection = {
    skillId: input.skill.id,
    currentBodyDigest: skillAuthoredBodyDigest(input.skill) ?? null,
    positiveEvidenceScope: "current-authored-body",
    adverseEvidenceScope: "historical-validated-v2",
    distinctPositiveSessions: 0,
    helped: 0,
    neutral: 0,
    misled: 0,
    stale: 0,
    outcomeCount: 0,
    positiveConfidence: 0,
    hasSucceededRunAttribution: false,
    promotablePositiveEventIds: [],
    ignoredPositiveEventIds: []
  };
  const positiveSessions = new Set<string>();
  for (const event of events) {
    if (event.eventKind !== "verified_outcome") continue;
    // A hub-observed closeout row carries no verdict and never promotes, whatever its labels claim.
    if (isObservedSkillEvidence(event)) continue;
    // The evidence-model quarantine is polarity-independent. Pre-v2 rows can look
    // like environment evidence regardless of whether they were stamped positive,
    // neutral, or negative, so none of them may affect the promotion numerator or
    // denominator. Keep the positive IDs for the existing operator diagnostics.
    if (event.metadata?.evidenceModel !== SKILL_EVIDENCE_MODEL_V2) {
      if (event.polarity === "positive") projection.ignoredPositiveEventIds.push(event.id);
      continue;
    }
    const validatedOutcome = validatedReceiptLinkedOutcome({ dataset: input.dataset, skill: input.skill, event });
    if (event.polarity === "positive") {
      if (!validatedOutcome) {
        projection.ignoredPositiveEventIds.push(event.id);
        continue;
      }
      projection.helped += 1;
      projection.promotablePositiveEventIds.push(event.id);
      if (outcomeHasSucceededRun({
        run: event.runId ? runsById.get(event.runId) : undefined,
        event,
        checkpoint: validatedOutcome
      })) projection.hasSucceededRunAttribution = true;
      if (event.sessionId) positiveSessions.add(event.sessionId);
      continue;
    }
    if (!validatedOutcome) continue;
    if (event.polarity === "neutral") projection.neutral += 1;
    if (event.polarity === "negative") {
      // Validated stale outcomes stay distinct from misled; both count as adverse evidence.
      if (event.metadata?.outcome === "stale") projection.stale += 1;
      else projection.misled += 1;
    }
  }
  projection.distinctPositiveSessions = positiveSessions.size;
  projection.outcomeCount = projection.helped + projection.neutral + projection.misled + projection.stale;
  projection.positiveConfidence = projection.outcomeCount > 0 ? Number((projection.helped / projection.outcomeCount).toFixed(4)) : 0;
  return projection;
}
