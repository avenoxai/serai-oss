import { isSkillLoadableByActor, skillAuthoredBodyDigest, skillStatusReadRank, slugifySkillName } from "../skills.js";
import {
  createReceiptUpgradedSkillOutcomeAttributionEvent,
  createSelfReportedSkillOutcomeAttributionEvent,
  createSkillApplicationAttributionEvent,
  createSkillLoadAttributionEvent,
  isObservedSkillEvidence,
  SKILL_BODY_EVIDENCE_MODEL_V1,
  SKILL_EVIDENCE_MODEL_V2,
  type SkillVerdictEvidenceKind
} from "../skill-attribution.js";
import { inScope, skillScopePrecedence } from "./internal.js";
import {
  SKILL_REPAIR_CONFIRMATION_ASK_HISTORY_LIMIT,
  SKILL_REPAIR_CONFIRMATION_ASKS_USAGE_KEY,
  skillRepairAskHistory,
  type SkillRepairAskHistory
} from "../skill-closeout-enforcement.js";
import { sha256 } from "../receipt.js";
import { createSkillForgeObservation } from "./evaluate.js";
import { knobNumber } from "../tuning/accessors.js";
import type {
  AgentSurface,
  HubDataset,
  SkillAttributionEvent,
  SkillCandidate,
  SkillForgeObservation,
  SkillOutcomeEvent,
  SkillUsageRecord,
  UUID
} from "../types.js";
import type { HubTuning } from "../tuning/types.js";

export type SkillOutcome = "helped" | "neutral" | "misled" | "stale";
export const skillOutcomeValues = ["helped", "neutral", "misled", "stale"] as const satisfies readonly SkillOutcome[];
const skillOutcomeEvidenceKey = "skillOutcomeEvidence";
const maxSkillOutcomeEvidenceEntries = 25;
// skills.continuous-learning.v1 D5: per-actor/session read markers. Rides the SAME jsonb
// `metadata` bounded-array pattern as skillOutcomeEvidence (no new table). The forced-read
// gate reads these to prove an actor actually saw a skill before forking a near-duplicate.
const skillViewEvidenceKey = "skillViewEvidence";
const maxSkillViewEvidenceEntries = 25;

export interface SkillOutcomeEvidence {
  outcome: SkillOutcome;
  recordedAt: string;
  sessionId?: UUID;
  runId?: UUID;
  receiptId?: UUID;
  runSucceeded?: boolean;
  note?: string;
}

export interface SkillViewEvidence {
  actorId: UUID;
  viewedAt: string;
  sessionId?: UUID;
  receiptId?: UUID;
  /**
   * Set only on a marker a skill merge carried over from a source row: the skill the read
   * actually happened on. The marker still counts toward attention, so read history survives a
   * merge, but it never proves the actor read THIS skill's body, so the D5 forced-read gate
   * (`hasRecentSkillReadEvidence`) skips it.
   */
  inheritedFromSkillId?: UUID;
}

export interface SkillUsageViewEvidenceInput {
  actorId: UUID;
  sessionId?: UUID;
  receiptId?: UUID;
}

export interface SkillOutcomeVerdictInput {
  slug: string;
  outcome: SkillOutcome;
  note?: string;
  /**
   * Receipt CITATIONS (evidence model v2): ids of receipts the agent claims
   * demonstrate this skill's application. A helped/misled verdict citing a receipt
   * that resolves to an executed same-session receipt is upgraded to promotable
   * evidence; without a resolvable citation it stays a 0.25-confidence self-report.
   */
  receiptIds?: string[];
}

export interface SkillOutcomeApplicationSummary {
  applied: Array<{
    slug: string;
    skillId: UUID;
    skillName: string;
    outcome: SkillOutcome;
    note?: string;
  }>;
  ignored: Array<{
    slug: string;
    note: string;
  }>;
  records: SkillUsageRecord[];
  events: SkillOutcomeEvent[];
  attributionEvents: SkillAttributionEvent[];
  /**
   * autoskill-0912 W3-A (DESIGN §13 N15) — correction observations minted for `misled`/`stale`
   * verdicts, in verdict order. Callers must append each row exactly once through
   * `HubStore.appendSkillForgeObservation`; this pure planner does not claim database admission or
   * mutate the observation corpus before the store answers. `helped`/`neutral` contribute nothing:
   * they are not corrections, and a correction row the model did not assert is a fabricated one.
   */
  observations: SkillForgeObservation[];
}

export interface SkillUsageIncrementInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  skillIds?: UUID[];
  skillNames?: string[];
  counter: "view" | "use" | "patch";
  now?: string;
  /**
   * D5 forced-read gate: when the counter is "view", stamp a per-actor/session read marker
   * on the usage record so a later create-new-despite-match can prove the actor read the
   * skill. Ignored for "use"/"patch" counters.
   */
  viewEvidence?: SkillUsageViewEvidenceInput;
}

export interface SkillEffectivenessOptions {
  now?: string | Date;
}

export function emptySkillOutcomes(): NonNullable<SkillUsageRecord["outcomes"]> {
  return { helped: 0, neutral: 0, misled: 0, stale: 0 };
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function outcomeOrUndefined(value: unknown): SkillOutcome | undefined {
  return typeof value === "string" && skillOutcomeValues.includes(value as SkillOutcome) ? value as SkillOutcome : undefined;
}

function evidenceRecord(value: unknown): SkillOutcomeEvidence | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const outcome = outcomeOrUndefined(record.outcome);
  const recordedAt = stringOrUndefined(record.recordedAt);
  if (!outcome || !recordedAt) return undefined;
  const evidence: SkillOutcomeEvidence = {
    outcome,
    recordedAt,
    sessionId: stringOrUndefined(record.sessionId),
    runId: stringOrUndefined(record.runId),
    receiptId: stringOrUndefined(record.receiptId),
    runSucceeded: typeof record.runSucceeded === "boolean" ? record.runSucceeded : undefined,
    note: stringOrUndefined(record.note)
  };
  return evidence;
}

export function skillOutcomeEvidence(record: SkillUsageRecord): SkillOutcomeEvidence[] {
  const raw = record.metadata?.[skillOutcomeEvidenceKey];
  if (!Array.isArray(raw)) return [];
  return raw.map(evidenceRecord).filter((item): item is SkillOutcomeEvidence => Boolean(item));
}

function viewEvidenceRecord(value: unknown): SkillViewEvidence | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const actorId = stringOrUndefined(record.actorId);
  const viewedAt = stringOrUndefined(record.viewedAt);
  if (!actorId || !viewedAt) return undefined;
  const inheritedFromSkillId = stringOrUndefined(record.inheritedFromSkillId);
  return {
    actorId,
    viewedAt,
    sessionId: stringOrUndefined(record.sessionId),
    receiptId: stringOrUndefined(record.receiptId),
    ...(inheritedFromSkillId ? { inheritedFromSkillId } : {})
  };
}

export function skillViewEvidence(record: SkillUsageRecord): SkillViewEvidence[] {
  const raw = record.metadata?.[skillViewEvidenceKey];
  if (!Array.isArray(raw)) return [];
  return raw.map(viewEvidenceRecord).filter((item): item is SkillViewEvidence => Boolean(item));
}

function recordSkillViewEvidence(
  record: SkillUsageRecord,
  now: string,
  evidence: SkillUsageViewEvidenceInput
): Record<string, unknown> {
  const entry: SkillViewEvidence = {
    actorId: evidence.actorId,
    viewedAt: now,
    sessionId: evidence.sessionId,
    receiptId: evidence.receiptId
  };
  return {
    ...(record.metadata ?? {}),
    [skillViewEvidenceKey]: [...skillViewEvidence(record), entry].slice(-maxSkillViewEvidenceEntries)
  };
}

function recordSkillOutcomeEvidence(
  record: SkillUsageRecord,
  outcome: SkillOutcome,
  now: string,
  evidence?: Omit<SkillOutcomeEvidence, "outcome" | "recordedAt">
): Record<string, unknown> | undefined {
  if (!evidence) return record.metadata;
  const entry: SkillOutcomeEvidence = {
    outcome,
    recordedAt: now,
    sessionId: evidence.sessionId,
    runId: evidence.runId,
    receiptId: evidence.receiptId,
    runSucceeded: evidence.runSucceeded,
    note: evidence.note
  };
  if (!entry.sessionId && !entry.runId && !entry.receiptId && entry.runSucceeded === undefined && !entry.note) return record.metadata;
  return {
    ...(record.metadata ?? {}),
    [skillOutcomeEvidenceKey]: [...skillOutcomeEvidence(record), entry].slice(-maxSkillOutcomeEvidenceEntries)
  };
}

export function recordSkillOutcomeOnRecord(
  record: SkillUsageRecord,
  outcome: SkillOutcome,
  now: string,
  evidence?: Omit<SkillOutcomeEvidence, "outcome" | "recordedAt">
): SkillUsageRecord {
  const outcomes = { ...emptySkillOutcomes(), ...(record.outcomes ?? {}) };
  outcomes[outcome] += 1;
  return {
    ...record,
    outcomes,
    lastOutcomeAt: now,
    updatedAt: now,
    metadata: recordSkillOutcomeEvidence(record, outcome, now, evidence)
  };
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function parseTime(value: string | Date | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function maxIso(values: Array<string | undefined>): string | undefined {
  return values.filter(Boolean).sort((left, right) => Date.parse(right!) - Date.parse(left!))[0];
}

function positiveOutcomeDecayFactor(record: SkillUsageRecord, tuning?: HubTuning, now?: string | Date): number {
  const nowMs = parseTime(now);
  const outcomeMs = parseTime(record.lastOutcomeAt);
  if (nowMs === undefined || outcomeMs === undefined || outcomeMs >= nowMs) return 1;
  const halfLifeDays = Math.max(1, knobNumber("skillForge.positiveOutcomeHalfLifeDays", tuning));
  return Math.pow(0.5, (nowMs - outcomeMs) / MS_PER_DAY / halfLifeDays);
}

export function effectivenessScore(record: SkillUsageRecord, tuning?: HubTuning, options: SkillEffectivenessOptions = {}): number {
  const outcomes = { ...emptySkillOutcomes(), ...(record.outcomes ?? {}) };
  const priorWeight = knobNumber("skillForge.outcomePriorWeight", tuning);
  const prior = knobNumber("skillForge.defaultEffectiveness", tuning);
  const helped = outcomes.helped * positiveOutcomeDecayFactor(record, tuning, options.now);
  const denominator = helped + outcomes.neutral + outcomes.misled + outcomes.stale + priorWeight;
  return (helped + prior * priorWeight) / denominator;
}

function findUsageRecord(dataset: HubDataset, skill: SkillCandidate): SkillUsageRecord | undefined {
  return dataset.skillUsage.find((item) => item.workspaceId === skill.workspaceId && item.skillId === skill.id);
}

export function createSkillUsageRecord(skill: SkillCandidate, now: string): SkillUsageRecord {
  return {
    id: `usage_${skill.id}`,
    workspaceId: skill.workspaceId,
    projectId: skill.projectId,
    scope: skill.scope,
    skillId: skill.id,
    name: skill.name,
    origin: skill.origin,
    lifecycleState: skill.status === "archived" ? "archived" : "active",
    agentCreated: skill.origin === "agent" || skill.origin === "background-review" || skill.origin === "gardener",
    pinned: skill.origin === "human" || skill.origin === "hub-provided",
    viewCount: 0,
    useCount: 0,
    patchCount: 0,
    outcomes: emptySkillOutcomes(),
    createdAt: now,
    updatedAt: now
  };
}

function cloneSkillUsageRecord(record: SkillUsageRecord): SkillUsageRecord {
  return {
    ...record,
    outcomes: record.outcomes ? { ...record.outcomes } : undefined,
    metadata: record.metadata ? { ...record.metadata } : undefined
  };
}

function incrementSkillUsageRecord(
  record: SkillUsageRecord,
  counter: SkillUsageIncrementInput["counter"],
  now: string,
  viewEvidence?: SkillUsageViewEvidenceInput
): SkillUsageRecord {
  if (counter === "view") {
    record.viewCount += 1;
    record.lastViewedAt = now;
    if (viewEvidence?.actorId) record.metadata = recordSkillViewEvidence(record, now, viewEvidence);
  } else if (counter === "use") {
    record.useCount += 1;
    record.lastUsedAt = now;
  } else {
    record.patchCount += 1;
    record.lastPatchedAt = now;
  }
  record.updatedAt = now;
  return record;
}

// Read history survives a merge so the merged skill keeps its attention bucket. Each carried marker
// names the skill the read actually happened on (`inheritedFromSkillId`; the original source keeps
// that name through a chained merge), so the forced-read gate never takes a read of a source body
// for a read of the merged one. A marker reached twice through overlapping lineage (A+B -> M1, then
// A+M1 -> M2) is kept once. Markers sort by parsed time, not string order, so mixed ISO precision
// cannot misorder them; ties break on actorId; the newest maxSkillViewEvidenceEntries survive.
function mergedSkillViewEvidence(records: SkillUsageRecord[]): SkillViewEvidence[] {
  const byIdentity = new Map<string, SkillViewEvidence>();
  for (const record of records) {
    for (const entry of skillViewEvidence(record)) {
      const carried: SkillViewEvidence = { ...entry, inheritedFromSkillId: entry.inheritedFromSkillId ?? record.skillId };
      const identity = JSON.stringify([
        carried.actorId,
        carried.viewedAt,
        carried.sessionId ?? null,
        carried.receiptId ?? null,
        carried.inheritedFromSkillId
      ]);
      if (!byIdentity.has(identity)) byIdentity.set(identity, carried);
    }
  }
  const timeOf = (entry: SkillViewEvidence) => parseTime(entry.viewedAt) ?? Number.NEGATIVE_INFINITY;
  return [...byIdentity.values()]
    // Two unparseable stamps subtract to NaN, which is falsy, so they fall through to the tie-break.
    .sort((left, right) =>
      timeOf(left) - timeOf(right) ||
      (left.actorId < right.actorId ? -1 : left.actorId > right.actorId ? 1 : 0)
    )
    .slice(-maxSkillViewEvidenceEntries);
}

type SkillUsageCounterSource = { skillId: UUID; viewCount: number; useCount: number };
const skillUsageCounterSourcesKey = "skillUsageCounterSources";

function storedCounterSources(record: SkillUsageRecord): SkillUsageCounterSource[] {
  const raw = record.metadata?.[skillUsageCounterSourcesKey];
  if (!Array.isArray(raw)) return [];
  return raw.filter((entry): entry is SkillUsageCounterSource =>
    entry && typeof entry === "object" && typeof entry.skillId === "string" &&
    Number.isSafeInteger(entry.viewCount) && entry.viewCount >= 0 &&
    Number.isSafeInteger(entry.useCount) && entry.useCount >= 0
  );
}

function counterSources(record: SkillUsageRecord, records: SkillUsageRecord[]): SkillUsageCounterSource[] {
  let sources = storedCounterSources(record);
  // Older merge rows have ids but no counter snapshots. Recover the represented sources
  // available in this merge so re-merging a deprecated source remains idempotent.
  if (!sources.length && Array.isArray(record.metadata?.mergedFrom)) {
    sources = records.filter((source) => source.skillId !== record.skillId &&
      (record.metadata!.mergedFrom as unknown[]).includes(source.skillId)
    ).flatMap((source) => counterSources(source, []));
  }
  const carriedViews = sources.reduce((sum, source) => sum + source.viewCount, 0);
  const carriedUses = sources.reduce((sum, source) => sum + source.useCount, 0);
  // Malformed/stale metadata cannot erase the row's own counters.
  if (carriedViews > record.viewCount || carriedUses > record.useCount) sources = [];
  const own = {
    skillId: record.skillId,
    viewCount: record.viewCount - sources.reduce((sum, source) => sum + source.viewCount, 0),
    useCount: record.useCount - sources.reduce((sum, source) => sum + source.useCount, 0)
  };
  return [...sources, own];
}

// Carry cumulative snapshots per original skill, independently of the bounded read markers.
// A shared ancestor contributes once; later increments on that ancestor or the merged body
// still contribute. Counter maxima are per source because view/use counts are cumulative.
function mergeUsageCounterSources(records: SkillUsageRecord[]): SkillUsageCounterSource[] {
  const bySkill = new Map<UUID, SkillUsageCounterSource>();
  for (const record of records) {
    for (const source of counterSources(record, records)) {
      const previous = bySkill.get(source.skillId);
      bySkill.set(source.skillId, {
        skillId: source.skillId,
        viewCount: Math.max(previous?.viewCount ?? 0, source.viewCount),
        useCount: Math.max(previous?.useCount ?? 0, source.useCount)
      });
    }
  }
  return [...bySkill.values()].sort((left, right) => left.skillId < right.skillId ? -1 : left.skillId > right.skillId ? 1 : 0);
}

export function mergeSkillUsageRecordsForCandidate(
  candidate: SkillCandidate,
  records: SkillUsageRecord[],
  now: string,
  metadata: Record<string, unknown> = {}
): SkillUsageRecord {
  const outcomes = emptySkillOutcomes();
  const merged = createSkillUsageRecord(candidate, now);
  for (const record of records) {
    merged.patchCount += record.patchCount;
    outcomes.helped += record.outcomes?.helped ?? 0;
    outcomes.neutral += record.outcomes?.neutral ?? 0;
    outcomes.misled += record.outcomes?.misled ?? 0;
    outcomes.stale += record.outcomes?.stale ?? 0;
  }
  const counterSources = mergeUsageCounterSources(records);
  merged.viewCount = counterSources.reduce((sum, source) => sum + source.viewCount, 0);
  merged.useCount = counterSources.reduce((sum, source) => sum + source.useCount, 0);
  const evidence = records.flatMap(skillOutcomeEvidence).slice(-maxSkillOutcomeEvidenceEntries);
  const viewEvidence = mergedSkillViewEvidence(records);
  return {
    ...merged,
    outcomes,
    lastViewedAt: maxIso(records.map((record) => record.lastViewedAt)),
    lastUsedAt: maxIso(records.map((record) => record.lastUsedAt)),
    lastPatchedAt: maxIso(records.map((record) => record.lastPatchedAt)),
    lastOutcomeAt: maxIso(records.map((record) => record.lastOutcomeAt)),
    metadata: {
      ...metadata,
      [skillUsageCounterSourcesKey]: counterSources,
      ...(evidence.length ? { [skillOutcomeEvidenceKey]: evidence } : {}),
      ...(viewEvidence.length ? { [skillViewEvidenceKey]: viewEvidence } : {})
    },
    updatedAt: now
  };
}

export function incrementSkillUsage(input: SkillUsageIncrementInput): SkillUsageRecord[] {
  const planned = planSkillUsageIncrement(input);
  const updated: SkillUsageRecord[] = [];
  for (const record of planned) {
    const index = input.dataset.skillUsage.findIndex((item) =>
      item.workspaceId === record.workspaceId && item.skillId === record.skillId
    );
    if (index >= 0) {
      Object.assign(input.dataset.skillUsage[index]!, record);
      updated.push(input.dataset.skillUsage[index]!);
    } else {
      input.dataset.skillUsage.push(record);
      updated.push(record);
    }
  }
  return updated;
}

export function planSkillUsageIncrement(input: SkillUsageIncrementInput): SkillUsageRecord[] {
  const now = input.now ?? new Date().toISOString();
  const names = new Set((input.skillNames ?? []).map(slugifySkillName));
  const ids = new Set(input.skillIds ?? []);
  const skills = input.dataset.skills.filter((skill) => {
    if (!inScope(skill, input.workspaceId, input.projectId)) return false;
    return ids.has(skill.id) || names.has(slugifySkillName(skill.name));
  });

  const updated: SkillUsageRecord[] = [];
  for (const skill of skills) {
    const usage = findUsageRecord(input.dataset, skill);
    updated.push(incrementSkillUsageRecord(
      usage ? cloneSkillUsageRecord(usage) : createSkillUsageRecord(skill, now),
      input.counter,
      now,
      input.viewEvidence
    ));
  }
  return updated;
}

export interface RecentSkillReadEvidenceInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  skillId: UUID;
  actorId: UUID;
  sessionId?: UUID;
  /** Recency window in ms. A read older than this (and not same-session) no longer counts. */
  windowMs: number;
  now?: string;
}

/**
 * D5 forced-read gate — did `actorId` demonstrably read `skillId` recently? A same-session read
 * always qualifies (this session preferred); otherwise the read must fall inside `windowMs`.
 * Pure/clock-injectable so the gate is deterministic under fake timers.
 */
export function hasRecentSkillReadEvidence(input: RecentSkillReadEvidenceInput): boolean {
  const record = input.dataset.skillUsage.find(
    (item) => item.skillId === input.skillId && inScope(item, input.workspaceId, input.projectId)
  );
  if (!record) return false;
  const nowMs = parseTime(input.now ?? new Date().toISOString());
  const windowMs = Math.max(0, input.windowMs);
  return skillViewEvidence(record).some((entry) => {
    if (entry.actorId !== input.actorId) return false;
    // A marker a merge carried over records a read of a SOURCE skill, not of this one.
    if (entry.inheritedFromSkillId && entry.inheritedFromSkillId !== input.skillId) return false;
    if (input.sessionId && entry.sessionId && entry.sessionId === input.sessionId) return true;
    const viewedMs = parseTime(entry.viewedAt);
    if (viewedMs === undefined || nowMs === undefined) return false;
    return nowMs - viewedMs <= windowMs;
  });
}

// ctx-audit-v1 P4b: hinted-but-unused as negative signal. A skill that keeps getting
// offered in prompt hints and keeps being ignored (offered, not loaded) accrues an
// ignore ratio the ranker derates on. These ride the usage record's existing jsonb
// `metadata` (no schema change) alongside skillOutcomeEvidence — offers = accepts +
// ignores, so the ratio ignored/offers is well-defined.
const hintOfferCountKey = "hintOfferCount";
const hintIgnoredCountKey = "hintIgnoredCount";

function nonNegativeMetaCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

export interface SkillHintOfferStats {
  offers: number;
  ignored: number;
}

export function skillHintOfferStats(record: SkillUsageRecord | undefined): SkillHintOfferStats {
  return {
    offers: nonNegativeMetaCount(record?.metadata?.[hintOfferCountKey]),
    ignored: nonNegativeMetaCount(record?.metadata?.[hintIgnoredCountKey])
  };
}

export interface SkillHintOfferOutcomeInput {
  skillId: UUID;
  /** true = offered in the prompt hints but not loaded (negative signal). */
  ignored: boolean;
}

export interface SkillHintOfferPlanInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  outcomes: SkillHintOfferOutcomeInput[];
  now?: string;
}

/**
 * Plan the usage-record metadata bumps for a batch of hint offers. Every offer bumps
 * `hintOfferCount`; an ignored offer additionally bumps `hintIgnoredCount`. Returns the
 * updated records (not yet appended); the caller persists them. A skillId with no
 * in-scope skill is dropped. Pure/clock-injectable for deterministic tests.
 */
export function planSkillHintOfferOutcomes(input: SkillHintOfferPlanInput): SkillUsageRecord[] {
  const now = input.now ?? new Date().toISOString();
  const perSkill = new Map<UUID, { offers: number; ignored: number }>();
  for (const outcome of input.outcomes) {
    const entry = perSkill.get(outcome.skillId) ?? { offers: 0, ignored: 0 };
    entry.offers += 1;
    if (outcome.ignored) entry.ignored += 1;
    perSkill.set(outcome.skillId, entry);
  }

  const updated: SkillUsageRecord[] = [];
  for (const [skillId, counts] of perSkill) {
    const skill = input.dataset.skills.find(
      (candidate) => candidate.id === skillId && inScope(candidate, input.workspaceId, input.projectId)
    );
    if (!skill) continue;
    const existing = findUsageRecord(input.dataset, skill);
    const record = existing ? cloneSkillUsageRecord(existing) : createSkillUsageRecord(skill, now);
    const stats = skillHintOfferStats(record);
    record.metadata = {
      ...(record.metadata ?? {}),
      [hintOfferCountKey]: stats.offers + counts.offers,
      [hintIgnoredCountKey]: stats.ignored + counts.ignored
    };
    record.updatedAt = now;
    updated.push(record);
  }
  return updated;
}

export interface SkillRepairAskUsagePlanInput {
  dataset: Pick<HubDataset, "skillUsage">;
  skill: SkillCandidate;
  actorId: UUID;
  sessionId: UUID;
  /** `skillRepairConfirmationKey` of the gardener row the ask was about. */
  repairKey: string;
  now?: string;
  /** A record this closeout already updated for the skill; defaults to the dataset's record. */
  base?: SkillUsageRecord;
}

/**
 * B-SKILLEV-ASK-CAP — the skill's usage record with one delivered repair-confirmation ask appended to
 * the actor's history (`repairConfirmationAsks`, read back by `skillRepairAskHistory`). A different
 * repair key replaces the actor's history (a new repair starts a fresh count), the session is
 * recorded at most once (a replayed Stop adds nothing), only the newest
 * {@link SKILL_REPAIR_CONFIRMATION_ASK_HISTORY_LIMIT} asks are kept, and other actors' entries and
 * every other metadata key are carried over untouched. Returns a clone; the caller persists it with
 * the Stop's closeout unit. Pure and clock-injectable.
 */
export function planSkillRepairAskUsage(input: SkillRepairAskUsagePlanInput): SkillUsageRecord {
  const now = input.now ?? new Date().toISOString();
  const existing = input.base ?? input.dataset.skillUsage.find(
    (item) => item.workspaceId === input.skill.workspaceId && item.skillId === input.skill.id
  );
  const record = existing ? cloneSkillUsageRecord(existing) : createSkillUsageRecord(input.skill, now);
  const prior = skillRepairAskHistory(record, input.actorId);
  const asks = prior?.repairKey === input.repairKey ? prior.asks : [];
  const next: SkillRepairAskHistory = {
    repairKey: input.repairKey,
    asks: asks.some((ask) => ask.sessionId === input.sessionId)
      ? asks
      : [...asks, { sessionId: input.sessionId, askedAt: now }].slice(-SKILL_REPAIR_CONFIRMATION_ASK_HISTORY_LIMIT)
  };
  const raw = record.metadata?.[SKILL_REPAIR_CONFIRMATION_ASKS_USAGE_KEY];
  const others = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  record.metadata = {
    ...(record.metadata ?? {}),
    [SKILL_REPAIR_CONFIRMATION_ASKS_USAGE_KEY]: { ...others, [input.actorId]: next }
  };
  record.updatedAt = now;
  return record;
}

export function validateSkillOutcomes(value: unknown, label = "skillOutcomes"): SkillOutcomeVerdictInput[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new Error(`${label} must be an array.`);
  return value.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`${label}[${index}] must be an object.`);
    }
    const record = item as Record<string, unknown>;
    if (typeof record.slug !== "string" || record.slug.trim().length === 0) {
      throw new Error(`${label}[${index}].slug must be a non-empty string.`);
    }
    if (typeof record.outcome !== "string" || !skillOutcomeValues.includes(record.outcome as SkillOutcome)) {
      throw new Error(
        `Invalid ${label}[${index}].outcome "${String(record.outcome)}". Expected one of: ${skillOutcomeValues.join(", ")}.`
      );
    }
    if (record.note !== undefined && typeof record.note !== "string") {
      throw new Error(`${label}[${index}].note must be a string when present.`);
    }
    if (typeof record.note === "string" && record.note.length > 500) {
      throw new Error(`${label}[${index}].note must be 500 characters or fewer.`);
    }
    let receiptIds: string[] | undefined;
    if (record.receiptIds !== undefined) {
      if (!Array.isArray(record.receiptIds)) {
        throw new Error(`${label}[${index}].receiptIds must be an array of receipt ids when present.`);
      }
      if (record.receiptIds.length > 5) {
        throw new Error(`${label}[${index}].receiptIds must cite at most 5 receipts.`);
      }
      receiptIds = record.receiptIds.map((id, receiptIndex) => {
        if (typeof id !== "string" || id.trim().length === 0 || id.length > 128) {
          throw new Error(`${label}[${index}].receiptIds[${receiptIndex}] must be a non-empty receipt id string.`);
        }
        return id.trim();
      });
    }
    return {
      slug: record.slug,
      outcome: record.outcome as SkillOutcome,
      note: typeof record.note === "string" ? record.note : undefined,
      ...(receiptIds && receiptIds.length > 0 ? { receiptIds } : {})
    };
  });
}

/**
 * The surface a rating was recorded on, when the caller did not say.
 *
 * Never invented: every path that can produce an outcome for a session has already written hook
 * events for that session (CLI `skill rate` resolves its session id FROM that ledger), so the
 * session's own newest event is the surface. `cli` is the last-resort floor for a sessionless or
 * event-less call; a `surface` passed by the caller always wins.
 */
function surfaceForSkillOutcome(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  sessionId?: UUID;
  surface?: AgentSurface;
}): AgentSurface {
  if (input.surface) return input.surface;
  if (!input.sessionId) return "cli";
  let newest: { surface: AgentSurface; createdAt: string } | undefined;
  for (const event of input.dataset.hookEvents) {
    if (event.workspaceId !== input.workspaceId) continue;
    if (event.sessionId !== input.sessionId) continue;
    if (event.actorId !== input.actorId) continue;
    if (input.projectId && event.projectId && event.projectId !== input.projectId) continue;
    if (!newest || event.createdAt > newest.createdAt) {
      newest = { surface: event.surface, createdAt: event.createdAt };
    }
  }
  return newest?.surface ?? "cli";
}

/**
 * autoskill-0912 W3-A (DESIGN §13 N15) — the rating detector.
 *
 * An explicit `misled`/`stale` verdict is the highest-signal, lowest-cost correction the hub can
 * observe: the model asserted it, so there is no inference and no false-positive class. It mints ONE
 * observation carrying `correction`, which is the ONLY way `correction_hash` becomes non-NULL on a
 * rating path. It lives here rather than in `handlers/skills.ts` so CLI `skill rate`, MCP
 * `hub_skill_rate`, the web action route and the Stop-closeout `skillOutcomes` path all inherit it
 * from one writer.
 *
 * `helped`/`neutral` mint NOTHING. A correction row is a claim that the procedure was wrong; the
 * two affirming verdicts are not evidence of that, and minting on them would flood the corpus that
 * OD3's caps exist to bound.
 *
 * Failure is non-fatal on purpose. `createSkillForgeObservation` runs the secret scan over the note,
 * and a rating whose free-text note trips it must still RECORD THE RATING — the same degradation
 * `belowBarMemoryCandidate` uses for a below-bar closeout. The observation is evidence; the outcome
 * is the governed write.
 */
function mintSkillOutcomeCorrectionObservation(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  sessionId?: UUID;
  surface?: AgentSurface;
  sourceReceiptId?: UUID;
  sourceOutcomeEventId: UUID;
  now: string;
  slug: string;
  outcome: SkillOutcome;
  note?: string;
}): SkillForgeObservation | undefined {
  if (input.outcome !== "misled" && input.outcome !== "stale") return undefined;
  const correction = input.note?.trim() || `${input.outcome}:${input.slug}`;
  try {
    const observation = createSkillForgeObservation({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      sessionId: input.sessionId,
      surface: surfaceForSkillOutcome(input),
      eventName: "Stop",
      // Slug-distinct so two different skills rated in one session keep distinct workflow
      // fingerprints; free of the note text so the fingerprint stays stable across rewordings
      // of the same complaint (the note rides in `correction`, which is hashed separately).
      summary: `Skill rated ${input.outcome} for ${input.slug}`,
      signalKinds: ["workflow-correction"],
      sourceReceiptIds: input.sourceReceiptId ? [input.sourceReceiptId] : [],
      correction,
      metadata: { correctionSource: "skill-outcome-rating", ratedSlug: input.slug, outcome: input.outcome }
    });
    const sourceObservationId = `skill_outcome_observation_${sha256(input.sourceOutcomeEventId).slice(0, 32)}`;
    // A rating replay must deliver the same source row to DB02's ingest contract. The generic
    // observation factory is random/time-based, so bind this detector's identity and clock to the
    // already deterministic append-only outcome event.
    const deterministicObservation = {
      ...observation,
      id: sourceObservationId,
      sourceObservationId,
      createdAt: input.now
    };
    return deterministicObservation;
  } catch {
    return undefined;
  }
}

export function applySkillOutcomesToDataset(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  skillOutcomes?: unknown;
  sessionId?: UUID;
  /**
   * The surface the rating was recorded on. Optional: absent, the session's newest hook event
   * supplies it (see {@link surfaceForSkillOutcome}) so no caller has to be edited for the
   * correction observation to carry an honest surface.
   */
  surface?: AgentSurface;
  runId?: UUID;
  sourceReceiptId?: UUID;
  runSucceeded?: boolean;
  /**
   * Cumulative session loaded-skill slugs (collectSessionLoadedSkillSlugs). Gates the
   * evidence-model-v2 emissions: a helped/misled verdict for a skill that was actually
   * loaded this session is an explicit "I applied it" declaration (application event),
   * and only such verdicts are eligible for citation upgrade. Absent (legacy callers) →
   * no application/upgrade events, self-reports only — fail closed, never open.
   */
  loadedSkillSlugs?: ReadonlySet<string>;
  /**
   * DEC0924-C-NEW-2: which agent channel carried these verdicts, stamped on every attribution row
   * written here. The closeout payload is `self_reported` (the default); `hub skill rate` and
   * `hub_skill_rate` pass `explicit_rating`. Both are agent verdicts and both win over a
   * hub-observed closeout row for the same session and skill.
   */
  evidenceKind?: SkillVerdictEvidenceKind;
  now?: string;
}): SkillOutcomeApplicationSummary | undefined {
  const verdicts = validateSkillOutcomes(input.skillOutcomes);
  const evidenceKind: SkillVerdictEvidenceKind = input.evidenceKind ?? "self_reported";
  if (!verdicts || verdicts.length === 0) return undefined;
  const now = input.now ?? new Date().toISOString();
  const candidatesBySlug = new Map<string, SkillCandidate[]>();
  for (const skill of input.dataset.skills) {
    if (!inScope(skill, input.workspaceId, input.projectId)) continue;
    const slug = slugifySkillName(skill.name);
    const existing = candidatesBySlug.get(slug);
    if (existing) existing.push(skill);
    else candidatesBySlug.set(slug, [skill]);
  }
  // A verdict names a slug, and one slug can name several in-scope rows (a project skill beside a
  // global namesake, or a retired row beside its live successor). The verdict belongs to the row
  // the agent can actually have used, resolved the way the load path resolves it and never by
  // storage order: a row this actor may load first, then the caller's project before the
  // workspace, then a live row before a retired one, then the smallest id. Unlike lifecycle reuse
  // there is no skill id to ask the caller for, so a tie is ordered instead of refused.
  const resolvedBySlug = new Map<string, SkillCandidate>();
  const resolveSkill = (slug: string): SkillCandidate | undefined => {
    const candidates = candidatesBySlug.get(slug);
    if (!candidates || candidates.length === 1) return candidates?.[0];
    const resolved = resolvedBySlug.get(slug);
    if (resolved) return resolved;
    const ranked = candidates
      .map((skill) => ({
        skill,
        hidden: isSkillLoadableByActor({
          dataset: input.dataset,
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          skill
        }) ? 0 : 1,
        scope: skillScopePrecedence(skill, input.projectId),
        status: skillStatusReadRank(skill.status)
      }))
      .sort((left, right) =>
        left.hidden - right.hidden ||
        left.scope - right.scope ||
        left.status - right.status ||
        (left.skill.id < right.skill.id ? -1 : left.skill.id > right.skill.id ? 1 : 0)
      );
    const winner = ranked[0]?.skill;
    if (winner) resolvedBySlug.set(slug, winner);
    return winner;
  };
  const summary: SkillOutcomeApplicationSummary = { applied: [], ignored: [], records: [], events: [], attributionEvents: [], observations: [] };
  const updatedBySkillId = new Map<UUID, SkillUsageRecord>();
  // Each skill's outcome evidence as it stood before this call, and how many times this call has
  // met each verdict, for the replay check below.
  const priorEvidenceBySkillId = new Map<UUID, SkillOutcomeEvidence[]>();
  const verdictOccurrences = new Map<string, number>();
  // W2-A#6: the outcome-event id is the row's whole identity in an append-only table. Include the
  // complete causal rating identity below: actor/session alone still collides when one caller sends
  // two distinct ratings at the same injected timestamp. A replay of the same call remains byte
  // identical, while a changed outcome/note/receipt cannot alias the old row. The digest keeps raw
  // ids out of the bounded opaque id; old rows are never rewritten.
  for (const verdict of verdicts) {
    const slug = slugifySkillName(verdict.slug);
    const skill = resolveSkill(slug);
    if (!skill) {
      summary.ignored.push({ slug, note: `Unknown skill slug "${slug}" ignored.` });
      continue;
    }
    const outcomeKey = sha256({
      actorId: input.actorId,
      sessionId: input.sessionId ?? null,
      runId: input.runId ?? null,
      sourceReceiptId: input.sourceReceiptId ?? null,
      outcome: verdict.outcome,
      note: verdict.note ?? null
    }).slice(0, 12);
    const outcomeEventId = `skill_outcome_${skill.id}_${outcomeKey}_${now}_${summary.events.length}`;
    let usage = findUsageRecord(input.dataset, skill);
    if (!usage) {
      usage = createSkillUsageRecord(skill, now);
      input.dataset.skillUsage.push(usage);
    }
    // CD-32 replay: a retried closeout re-derives this rating under the receipt and the clock of its
    // first attempt, so the rating is already counted when that attempt got as far as the usage
    // row (it carries this exact evidence entry) or the outcome event (written after it). Counting
    // it again would double the counter; every other row is still re-derived, byte-identical, for
    // the host to write only where it is missing. Only a receipt-bound rating can be recognised:
    // without a receipt nothing tells a replay from a second rating.
    if (!priorEvidenceBySkillId.has(skill.id)) priorEvidenceBySkillId.set(skill.id, skillOutcomeEvidence(usage));
    const verdictIdentity = `${verdict.outcome}\u0000${verdict.note ?? ""}`;
    const occurrence = verdictOccurrences.get(`${skill.id}\u0000${verdictIdentity}`) ?? 0;
    verdictOccurrences.set(`${skill.id}\u0000${verdictIdentity}`, occurrence + 1);
    const alreadyApplied = input.sourceReceiptId !== undefined && (
      input.dataset.skillOutcomeEvents.some((event) => event.id === outcomeEventId) ||
      priorEvidenceBySkillId.get(skill.id)!.filter((entry) =>
        entry.receiptId === input.sourceReceiptId &&
        entry.recordedAt === now &&
        entry.outcome === verdict.outcome &&
        (entry.note ?? "") === (verdict.note ?? "") &&
        entry.sessionId === input.sessionId &&
        entry.runId === input.runId
      ).length > occurrence
    );
    if (!alreadyApplied) {
      const updated = recordSkillOutcomeOnRecord(usage, verdict.outcome, now, {
        sessionId: input.sessionId,
        runId: input.runId,
        receiptId: input.sourceReceiptId,
        runSucceeded: input.runSucceeded,
        note: verdict.note
      });
      Object.assign(usage, updated);
      updatedBySkillId.set(skill.id, usage);
    }
    summary.applied.push({
      slug,
      skillId: skill.id,
      skillName: skill.name,
      outcome: verdict.outcome,
      note: verdict.note
    });
    const outcomeEvent: SkillOutcomeEvent = {
      id: outcomeEventId,
      workspaceId: skill.workspaceId,
      projectId: skill.projectId,
      scope: skill.scope,
      skillId: skill.id,
      outcome: verdict.outcome,
      recordedAt: now,
      sessionId: input.sessionId,
      runId: input.runId,
      receiptId: input.sourceReceiptId,
      inferred: false,
      note: verdict.note,
      createdAt: now
    };
    summary.events.push(outcomeEvent);
    // N15 rating detector: the one place a `misled`/`stale` verdict becomes a correction ROW.
    const correctionObservation = mintSkillOutcomeCorrectionObservation({
      dataset: input.dataset,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      sessionId: input.sessionId,
      surface: input.surface,
      sourceReceiptId: input.sourceReceiptId,
      sourceOutcomeEventId: outcomeEvent.id,
      now,
      slug,
      outcome: verdict.outcome,
      note: verdict.note
    });
    if (correctionObservation) summary.observations.push(correctionObservation);

    // Evidence model v2: a helped/misled verdict for an actually-loaded skill closes one
    // causal checkpoint: observed load -> explicit application declaration -> outcome.
    // The session aggregator already proved the load on a current/prior hook event, so
    // materialize that proof here at the SAME timestamp as the declaration and outcome.
    // Waiting for host hint persistence is not sufficient: unhinted loads have no hint
    // row, and an accepted-hint load can be stamped later if the clock advances between
    // evaluation and persistence. Neutral ("loaded, didn't matter") and stale ("content
    // outdated" — a read judgment) deliberately emit neither causal event.
    const declaredApplied =
      (verdict.outcome === "helped" || verdict.outcome === "misled") &&
      input.loadedSkillSlugs?.has(slug) === true;
    if (declaredApplied) {
      summary.attributionEvents.push(createSkillLoadAttributionEvent({
        skill,
        sourceKind: "hook_event",
        actorId: input.actorId,
        sessionId: input.sessionId,
        runId: input.runId,
        occurredAt: now,
        metadata: {
          evidenceModel: SKILL_EVIDENCE_MODEL_V2,
          evidenceKind,
          intent: "closeout-observed",
          outcome: verdict.outcome
        }
      }));
      summary.attributionEvents.push(createSkillApplicationAttributionEvent({
        skill,
        sourceKind: "self_report",
        evidenceClass: "self_report",
        actorId: input.actorId,
        sessionId: input.sessionId,
        runId: input.runId,
        occurredAt: now,
        intent: "closeout-declared",
        metadata: { evidenceModel: SKILL_EVIDENCE_MODEL_V2, evidenceKind, outcome: verdict.outcome }
      }));
    }

    // Citation upgrade: the verdict's receiptIds are the agent's claim of which governed
    // work demonstrates the application. A citation only upgrades when a non-closeout
    // application already exists for this skill/session/actor/project and it resolves to an
    // EXECUTED receipt started after the latest application and completed before closeout
    // (the closeout receipt itself never qualifies).
    // Unresolvable citations leave a durable breadcrumb instead
    // of failing silently — on the mirror hook path a legitimate peer receipt can be
    // absent from the snapshot, and hidden evidence starvation must stay diagnosable.
    const priorApplication = declaredApplied && latestPriorSkillApplication(input.dataset, {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      sessionId: input.sessionId,
      skillId: skill.id,
      ...(verdict.outcome === "helped" ? { requiredBodyDigest: skillAuthoredBodyDigest(skill) ?? null } : {}),
      before: now
    });
    const citedResolution = priorApplication && verdict.receiptIds?.length
      ? resolveCitedReceipt(input.dataset, verdict.receiptIds, {
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          sessionId: input.sessionId,
          excludeReceiptId: input.sourceReceiptId,
          after: priorApplication.occurredAt,
          before: now
        })
      : {};
    const citedReceipt = citedResolution.receipt;
    if (citedReceipt && (verdict.outcome === "helped" || verdict.outcome === "misled")) {
      summary.attributionEvents.push(createReceiptUpgradedSkillOutcomeAttributionEvent({
        skill,
        outcome: verdict.outcome,
        receipt: citedReceipt,
        sessionId: input.sessionId,
        runId: input.runId,
        occurredAt: now,
        note: verdict.note,
        evidenceKind
      }));
    } else {
      summary.attributionEvents.push(createSelfReportedSkillOutcomeAttributionEvent({
        skill,
        outcome: verdict.outcome,
        sessionId: input.sessionId,
        runId: input.runId,
        receiptId: input.sourceReceiptId,
        occurredAt: now,
        note: verdict.note,
        evidenceKind,
        metadata: verdict.receiptIds?.length
          ? {
              upgradeSkippedReason: !declaredApplied
                ? "skill-not-loaded-in-session"
                : !priorApplication
                  ? "application-not-prior"
                  : citedResolution.skippedReason ?? "cited-receipts-unresolved",
              citedReceiptIds: verdict.receiptIds
            }
          : undefined
      }));
    }
  }

  summary.records = Array.from(updatedBySkillId.values());
  return summary;
}

function latestPriorSkillApplication(
  dataset: HubDataset,
  scope: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    sessionId?: UUID;
    skillId: UUID;
    requiredBodyDigest?: string | null;
    before: string;
  }
): SkillAttributionEvent | undefined {
  if (!scope.sessionId) return undefined;
  const before = Date.parse(scope.before);
  if (!Number.isFinite(before)) return undefined;
  let latest: SkillAttributionEvent | undefined;
  let latestAt = Number.NEGATIVE_INFINITY;
  for (const event of dataset.skillAttributionEvents) {
    if (event.eventKind !== "application") continue;
    if (event.skillId !== scope.skillId) continue;
    if (scope.requiredBodyDigest !== undefined && (scope.requiredBodyDigest === null || event.metadata?.bodyEvidenceModel !== SKILL_BODY_EVIDENCE_MODEL_V1 || event.metadata?.bodyDigest !== scope.requiredBodyDigest)) continue;
    if (event.workspaceId !== scope.workspaceId) continue;
    if ((event.projectId ?? undefined) !== (scope.projectId ?? undefined)) continue;
    if ((event.sessionId ?? undefined) !== scope.sessionId) continue;
    if (event.metadata?.actorId !== scope.actorId) continue;
    if (event.sourceKind === "self_report" && event.metadata?.intent === "closeout-declared") continue;
    // DEC0924-C-NEW-2: a hub-observed application ("work followed the load") is not an actor's
    // application checkpoint, so it can never license a receipt-cited upgrade of a later verdict.
    if (isObservedSkillEvidence(event)) continue;
    const occurredAt = Date.parse(event.occurredAt);
    // The closeout instant is the EXCLUSIVE upper bound: an application stamped at the same
    // millisecond as the rating did not precede it. (The lower bound against the cited work
    // receipt is inclusive — see resolveCitedReceipt.)
    if (!Number.isFinite(occurredAt) || occurredAt >= before || occurredAt < latestAt) continue;
    latest = event;
    latestAt = occurredAt;
  }
  return latest;
}

/**
 * Resolve a verdict's cited receipt ids to the single best qualifying receipt:
 * same workspace, project, actor, and session (a citation without a session identity
 * never upgrades), status executed, execution inside the latest-application-to-closeout
 * window, and not the closeout receipt that carries the rating itself. Most recent
 * qualifying citation wins. Evidence class stays flat environment_receipt at the factory.
 */
function resolveCitedReceipt(
  dataset: HubDataset,
  citedIds: readonly string[],
  scope: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    sessionId?: UUID;
    excludeReceiptId?: UUID;
    after: string;
    before: string;
  }
): {
  receipt?: HubDataset["receipts"][number];
  skippedReason?: "receipt-before-application" | "receipt-outside-application-window";
} {
  if (!scope.sessionId) return {};
  const after = Date.parse(scope.after);
  const before = Date.parse(scope.before);
  if (!Number.isFinite(after) || !Number.isFinite(before) || after > before) {
    return { skippedReason: "receipt-outside-application-window" };
  }
  const cited = new Set(citedIds);
  let best: HubDataset["receipts"][number] | undefined;
  let bestAt = -Infinity;
  let sawBeforeApplication = false;
  let sawOutsideWindow = false;
  for (const receipt of dataset.receipts) {
    if (!cited.has(receipt.id)) continue;
    if (receipt.id === scope.excludeReceiptId) continue;
    if (receipt.workspaceId !== scope.workspaceId) continue;
    if ((receipt.projectId ?? undefined) !== (scope.projectId ?? undefined)) continue;
    if (receipt.actorId !== scope.actorId) continue;
    if ((receipt.sessionId ?? undefined) !== scope.sessionId) continue;
    if (receipt.status !== "executed") continue;
    const startedAt = Date.parse(receipt.startedAt ?? "");
    if (!Number.isFinite(startedAt) || startedAt > before) {
      sawOutsideWindow = true;
      continue;
    }
    // INCLUSIVE lower bound (>=, never >). createReceiptLinkedSkillApplicationCheckpoint stamps
    // the application's occurredAt AT the work receipt's startedAt, so the very receipt the
    // checkpoint is anchored to lands exactly on `after`. A strict comparison here would reject
    // it and take the whole explicit-checkpoint path dark. Only a receipt that started STRICTLY
    // before the application is "work that predates the application".
    if (startedAt < after) {
      sawBeforeApplication = true;
      continue;
    }
    const completedAt = receipt.completedAt === undefined ? startedAt : Date.parse(receipt.completedAt);
    if (!Number.isFinite(completedAt) || completedAt < startedAt || completedAt > before) {
      sawOutsideWindow = true;
      continue;
    }
    const comparable = completedAt;
    if (comparable >= bestAt) {
      best = receipt;
      bestAt = comparable;
    }
  }
  if (best) return { receipt: best };
  if (sawBeforeApplication) return { skippedReason: "receipt-before-application" };
  if (sawOutsideWindow) return { skippedReason: "receipt-outside-application-window" };
  return {};
}

/**
 * skill-usage-priority.v0 — attention is DERIVED, never a new write path.
 *
 * A skill's `SkillUsageRecord` already carries cumulative `useCount`/`viewCount` and the
 * `lastUsedAt`/`lastViewedAt` marks, but a cumulative counter cannot answer "was this skill
 * touched THIS month?". This module projects the timestamped records the hub already keeps
 * (`skill_outcome_events` for uses, the usage row's bounded `skillViewEvidence` markers and
 * native hook-observed load attribution rows for views) into a windowed counter plus an
 * `attention` bucket. No new table, no new counter increment, no new store method.
 *
 * What the inputs measure: `lastViewedAt` is refreshed for every skill a context frame serves
 * (`context/bundle.ts`, `planSkillUsageIncrement({ counter: "view" })`), so it records EXPOSURE,
 * not a read, and attention does not read it (PRLAND-0923-F5). Only `skillViewEvidence`, stamped
 * by the CLI/MCP skill-read verbs, marks a deliberate read. Native host loads are represented by
 * `load` attribution rows from `hook_event` with `metadata.nativeLoad === true`; unlike verb loads,
 * those rows stamp no marker and are therefore counted directly as views. See
 * docs/architecture/adr-skill-usage-priority-v0.md.
 */

export const DEFAULT_SKILL_ATTENTION_WINDOW_DAYS = 30;
export const SKILL_ATTENTION_QUIET_DAYS = 14;
export const SKILL_ATTENTION_DORMANT_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

export type SkillAttentionSignalKind = "use" | "view";

/**
 * `active` — touched inside the quiet threshold; `quiet` — untouched for >= 14 days;
 * `dormant` — untouched for >= 30 days, or never touched at all.
 */
export type SkillAttentionBucket = "active" | "quiet" | "dormant";

export interface SkillAttentionRecord {
  skillId: UUID;
  kind: SkillAttentionSignalKind;
  /** ISO instant the signal happened. Unparseable values are ignored. */
  at: string;
  /**
   * `false` for a RECENCY-ONLY marker projected from a cumulative row (e.g. `lastUsedAt`),
   * which proves when a skill was last touched but carries no per-event identity and so must
   * never inflate a windowed count. Defaults to `true`.
   */
  counts?: boolean;
}

export interface SkillAttentionOptions {
  now?: string;
  /** Counting window in days; defaults to 30. Zero or negative collapses to the default. */
  windowDays?: number;
}

export interface SkillAttention {
  skillId: UUID;
  windowDays: number;
  /** Uses recorded inside the window. */
  useCount: number;
  /** Views recorded inside the window. */
  viewCount: number;
  /** Last use, window-independent (a recency mark may predate the window). */
  lastUsedAt?: string;
  /**
   * Newest deliberate-read marker (`skillViewEvidence`); never the usage row's exposure-driven
   * `lastViewedAt` (PRLAND-0923-F5).
   */
  lastViewedAt?: string;
  /** The more recent of `lastUsedAt` / `lastViewedAt`. */
  lastTouchedAt?: string;
  /** Days since `lastTouchedAt`; absent when the skill was never touched. */
  idleDays?: number;
  bucket: SkillAttentionBucket;
}

function parseIsoMillis(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * The later of two timestamps, compared as instants. String order is only instant order for
 * same-offset, same-precision ISO strings; the Supabase backend hydrates timestamptz columns as
 * `+00:00` while app-written markers use `Z`, and a non-UTC offset would invert a string compare.
 * An unparseable value never wins over a parseable one.
 */
function laterIso(left: string | undefined, right: string | undefined): string | undefined {
  const leftMs = parseIsoMillis(left);
  const rightMs = parseIsoMillis(right);
  if (leftMs === undefined) return rightMs === undefined ? left ?? right : right;
  if (rightMs === undefined) return left;
  return leftMs >= rightMs ? left : right;
}

/**
 * Sort comparator: the more recently touched summary first; never-touched (or unparseable) last.
 * Compares instants, not strings, for the reason `laterIso` gives.
 */
export function compareSkillAttentionRecency(left: SkillAttention | undefined, right: SkillAttention | undefined): number {
  const leftMs = parseIsoMillis(left?.lastTouchedAt) ?? Number.NEGATIVE_INFINITY;
  const rightMs = parseIsoMillis(right?.lastTouchedAt) ?? Number.NEGATIVE_INFINITY;
  if (leftMs === rightMs) return 0;
  return rightMs > leftMs ? 1 : -1;
}

function bucketFor(idleDays: number | undefined): SkillAttentionBucket {
  if (idleDays === undefined) return "dormant";
  if (idleDays >= SKILL_ATTENTION_DORMANT_DAYS) return "dormant";
  if (idleDays >= SKILL_ATTENTION_QUIET_DAYS) return "quiet";
  return "active";
}

/**
 * Pure: fold timestamped use/view signals into a per-skill windowed attention summary.
 * Deterministic for a given (records, now, windowDays), with no store read. It reads the wall
 * clock only when `now` is omitted or unparseable; the gardener always passes `now`.
 */
export function deriveSkillAttention(
  records: readonly SkillAttentionRecord[],
  options: SkillAttentionOptions = {}
): Map<UUID, SkillAttention> {
  const now = options.now ?? new Date().toISOString();
  const nowMs = parseIsoMillis(now) ?? Date.now();
  const windowDays = options.windowDays !== undefined && options.windowDays > 0
    ? options.windowDays
    : DEFAULT_SKILL_ATTENTION_WINDOW_DAYS;
  const windowStartMs = nowMs - windowDays * DAY_MS;

  const attention = new Map<UUID, SkillAttention>();
  for (const record of records) {
    if (!record.skillId) continue;
    const atMs = parseIsoMillis(record.at);
    if (atMs === undefined) continue;
    const current = attention.get(record.skillId) ?? {
      skillId: record.skillId,
      windowDays,
      useCount: 0,
      viewCount: 0,
      bucket: "dormant" as SkillAttentionBucket
    };
    // A signal from the future (clock skew) still counts as recent; only the window floor gates.
    if (record.counts !== false && atMs >= windowStartMs) {
      if (record.kind === "use") current.useCount += 1;
      else current.viewCount += 1;
    }
    if (record.kind === "use") current.lastUsedAt = laterIso(current.lastUsedAt, record.at);
    else current.lastViewedAt = laterIso(current.lastViewedAt, record.at);
    attention.set(record.skillId, current);
  }

  for (const entry of attention.values()) {
    entry.lastTouchedAt = laterIso(entry.lastUsedAt, entry.lastViewedAt);
    const touchedMs = parseIsoMillis(entry.lastTouchedAt);
    entry.idleDays = touchedMs === undefined ? undefined : Math.max(0, (nowMs - touchedMs) / DAY_MS);
    entry.bucket = bucketFor(entry.idleDays);
  }
  return attention;
}

/**
 * Attention for a skill with no signal at all: dormant, zero counts. Keeps callers from
 * branching on `undefined` when a skill has never been read or used.
 */
export function emptySkillAttention(skillId: UUID, windowDays = DEFAULT_SKILL_ATTENTION_WINDOW_DAYS): SkillAttention {
  return { skillId, windowDays, useCount: 0, viewCount: 0, bucket: "dormant" };
}

export interface SkillAttentionSource {
  /** Usage rows: `skillViewEvidence` view markers + the `lastUsedAt` recency mark. */
  usage?: readonly SkillUsageRecord[];
  /** Outcome events: each recorded outcome is a rating given after a session, treated as a use. */
  outcomeEvents?: readonly SkillOutcomeEvent[];
  /** Attribution rows: only native hook-observed loads count as views. */
  attributionEvents?: readonly SkillAttributionEvent[];
}

/**
 * Project the hub's EXISTING skill records into attention signals. Uses come from
 * `skill_outcome_events` (one timestamped row per recorded outcome). Counted views come from the
 * bounded `skillViewEvidence` markers, which only the CLI/MCP skill-read verbs stamp
 * (`hub_get_skill` / `hub skill-get` and the skill load path). The usage row's `lastUsedAt` rides
 * along as a recency-only marker (`counts: false`) so a skill whose outcome events have aged out
 * still reports its recency without double-counting.
 *
 * `lastViewedAt` is deliberately NOT projected (PRLAND-0923-F5): context-frame assembly refreshes
 * it for every skill a frame serves, so it marks exposure, not a read, and it used to decide most
 * buckets. A deliberate read keeps its own recency, because the markers keep the newest entries.
 *
 * Native loads observed by the host hook (`eventKind: "load"`, `sourceKind: "hook_event"`, and
 * `metadata.nativeLoad === true`) stamp no marker, so their attribution rows count as views here.
 * CLI/MCP verb load rows stay excluded because those paths already stamp view markers.
 */
export function projectSkillAttentionRecords(source: SkillAttentionSource): SkillAttentionRecord[] {
  const records: SkillAttentionRecord[] = [];
  for (const event of source.outcomeEvents ?? []) {
    records.push({ skillId: event.skillId, kind: "use", at: event.recordedAt });
  }
  for (const event of source.attributionEvents ?? []) {
    if (event.eventKind === "load" && event.sourceKind === "hook_event" && event.metadata?.nativeLoad === true) {
      records.push({ skillId: event.skillId, kind: "view", at: event.occurredAt });
    }
  }
  for (const usage of source.usage ?? []) {
    for (const view of skillViewEvidence(usage)) {
      records.push({ skillId: usage.skillId, kind: "view", at: view.viewedAt });
    }
    if (usage.lastUsedAt) records.push({ skillId: usage.skillId, kind: "use", at: usage.lastUsedAt, counts: false });
  }
  return records;
}

/**
 * Repair-order rank: lower sorts first. Recently touched skills are repaired before quiet ones,
 * and quiet before dormant, so a truncating per-pass cap spends its budget on skills that were
 * recently used or deliberately read. Deterministic; callers tie-break on recency, then name/id.
 */
export function skillAttentionRank(attention: SkillAttention | undefined): number {
  switch (attention?.bucket) {
    case "active": return 0;
    case "quiet": return 1;
    default: return 2;
  }
}
