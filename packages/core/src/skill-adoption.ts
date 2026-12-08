import { effectivenessScore, skillHintOfferStats, type SkillHintOfferStats } from "./skill-forge/usage.js";
import {
  skillHintDeliveryFromMetadata,
  type SkillHintDeliveryChannel
} from "./skill-hint-delivery.js";
import {
  isObservedSkillEvidence,
  isSkillLoadAttributionEvent,
  isSkillOfferAttributionEvent,
  resolveReceiptLinkedSkillApplicationCheckpoint
} from "./skill-attribution.js";
import { isAwaitingRepairConfirmation, repairOpenedAt, sessionAuthoringOnlySkillSlugs } from "./skill-closeout-enforcement.js";
import {
  excludeBenchSkills,
  isBenchSkillRecord,
  type BenchSkillRecordShape
} from "./skill-telemetry-scope.js";
import { getDatasetHydrationDiagnostics } from "./store/hydration.js";
// Pure `process.env` integer reads over the documented defaults — no table, no connection, no
// Supabase graph (the same module `context-stats.ts` reads the effective event cap from).
import { refreshEventWindow, refreshRowWindow } from "./store/refresh-window.js";
import { slugifySkillName } from "./skills.js";
import type { SkillRatingDroughtCountRead } from "./contracts/sdk-capabilities.js";
import type { HubTuning } from "./tuning/types.js";
import type {
  ForgeActionEvent,
  ForgeActionEventKind,
  HubDataset,
  ResourceContributor,
  ResourceVersionRecord,
  SkillAttributionEvent,
  SkillCandidate,
  SkillForgeAction,
  SkillImprovementRecommendation,
  SkillOutcomeEvent,
  SkillUsageRecord,
  ToolCallReceipt,
  UUID
} from "./types.js";

/**
 * skills.continuous-learning.v1 D9 — the skill ADOPTION readout.
 *
 * "You can't manage what you can't see": this is the computed-on-read projection that turns the
 * evidence the flywheel already records (hint offers on SessionStart/UserPromptSubmit events,
 * loads on PostToolUse metadata, outcome events, forge receipts, candidates) into the
 * offered → loaded → applied → rated lifecycle, closeout compliance, update-vs-create ratio, and per-skill
 * leaderboards. Mirrors hub-health's philosophy: deterministic, writes nothing, honest
 * `insufficient-data` statuses (never a fabricated neutral), and explicit truncation reporting.
 *
 * ONE definition, TWO feeders: `computeSkillAdoption` takes narrow row arrays so the web DAO can
 * feed Supabase-mapped rows without hydrating a dataset; `computeSkillAdoptionFromDataset` is the
 * thin store-snapshot wrapper the CLI verb uses. Definitions live only here, so the surfaces
 * cannot drift — only their evidence windows differ, which `windowCoverage` makes legible.
 */

export const SKILL_ADOPTION_VERSION = "skill-adoption-v1";
export const SKILL_ADOPTION_DEFAULT_WINDOW_DAYS = 14;
export const SKILL_ADOPTION_DEFAULT_TOP_N = 5;
/** Leaderboard noise guard: a skill needs at least this many windowed offers to be "most ignored". */
export const SKILL_ADOPTION_MIN_OFFERS_FOR_LEADERBOARD = 2;
/** Funnel rows shipped per readout (payload safety); overflow is counted, never silent. */
export const SKILL_ADOPTION_FUNNEL_ROW_CAP = 50;
/** DEFAULT store-snapshot hydration windows. Attribution uses the generic row window while the
 * other event families use the event window; reporting one shared cap silently overstated coverage.
 *
 * These MIRROR `store/refresh-window`'s REFRESH_EVENT_WINDOW (2000) and REFRESH_ROW_WINDOW (1000),
 * and `skill-adoption.test.ts` pins the mirror so a change on either side is caught. They are the
 * defaults, NOT the ceiling: both windows are env-overridable
 * (`SERAI_REFRESH_EVENT_WINDOW`, `SERAI_REFRESH_ROW_WINDOW`), so on a narrowed host the snapshot
 * really does stop at a smaller number of rows. Reporting the literal there told the operator that
 * a saturated feeder was untruncated — `considered (500) >= cap (2000)` is false — which silently
 * suppressed the caveat and reprinted the dishonest full-width headline this readout exists to
 * kill. `computeSkillAdoptionFromDataset` therefore resolves the RESOLVED window per feeder (see
 * the wrapper) and passes it in through `caps`.
 *
 * The projection itself stays a DETERMINISTIC computed-on-read function: `computeSkillAdoption`
 * never reads `process.env` — the caps arrive as inputs, and the web DAO keeps supplying its own. */
export const SKILL_ADOPTION_SNAPSHOT_EVENT_CAP = 2000;
export const SKILL_ADOPTION_SNAPSHOT_ATTRIBUTION_CAP = 1000;

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const LEDGER_FALLBACK_SURFACE = "ledger";

export interface SkillAdoptionScope {
  workspaceId: UUID;
  projectId?: UUID;
}

export interface SkillAdoptionOptions {
  windowDays?: number;
  now?: string | Date;
  topN?: number;
  tuning?: HubTuning;
  /**
   * SKR-5: count the `bench-*` golden-corpus fixtures as production adoption.
   * Default false — bench rows are quarantined out of every count, rate and
   * leaderboard so the readout describes real skills. Bench tooling and
   * bench-corpus tests opt back in explicitly.
   */
  includeBench?: boolean;
}

/** Narrow hook-event row: the web DAO maps Supabase rows to this; HookEventRecord satisfies it. */
export interface AdoptionHookEventRow {
  /** Durable row identity. Used to quarantine sessionless events instead of joining them together. */
  id?: UUID;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: string;
  sessionId?: UUID;
  eventName: string;
  createdAt: string;
  metadata?: Record<string, unknown>;
}

/** One forge action from the feeder's best action log (web: skill_forge_reviews; CLI wrapper:
 * candidate evidence). `action` is validated inside; unknown values are dropped, not guessed. */
export interface AdoptionForgeActionRow {
  action: string;
  createdAt: string;
}

/** An explicit no-skill closeout (hub_evaluate_skill_forge receipt with metadata.noSkillReason).
 * Session identity is required for compliance attribution; legacy sessionless rows are reported
 * but quarantined rather than being spread across every in-window session for the same actor. */
export interface AdoptionNoSkillCloseoutRow {
  actorId: UUID;
  sessionId?: UUID;
  createdAt: string;
}

export type AdoptionSource = "store-snapshot" | "dao";
export type AdoptionForgeBasis = "forge-review-log" | "candidate-evidence";

/** Feeder-reported hub hydration health. A readout computed off a degraded snapshot is a floor,
 * never a measurement, and must say so instead of printing a clean number. */
export interface AdoptionHydrationStatus {
  degraded: boolean;
  reason?: string;
  tables?: string[];
  facets?: string[];
}

export interface AdoptionCaps {
  hookEvents: number;
  skillOutcomeEvents: number;
  /** Optional while DAO callers roll forward; dataset wrapper supplies the snapshot cap. */
  skillAttributionEvents?: number;
  receipts: number;
}

export interface SkillAdoptionInput {
  hookEvents: AdoptionHookEventRow[];
  /** Append-only skill attribution ledger. Primary source when populated; hooks/outcomes remain fallback/cache. */
  skillAttributionEvents?: SkillAttributionEvent[];
  /** Receipts cited by application rows. Required to score the receipt-linked checkpoint metric. */
  applicationReceipts?: ToolCallReceipt[];
  usageRecords: SkillUsageRecord[];
  outcomeEvents: SkillOutcomeEvent[];
  candidates: SkillCandidate[];
  /** Content-change evidence. Optional for rolling DAO callers; absent evidence yields null, never false. */
  resourceContributors?: ResourceContributor[];
  resourceVersions?: ResourceVersionRecord[];
  forgeActions: AdoptionForgeActionRow[];
  noSkillCloseouts: AdoptionNoSkillCloseoutRow[];
  source: AdoptionSource;
  forgeBasis: AdoptionForgeBasis;
  caps: AdoptionCaps;
  /** Optional while DAO callers roll forward; the dataset wrapper reads it off the snapshot. */
  hydration?: AdoptionHydrationStatus;
}

export type AdoptionStatus = "scored" | "insufficient-data";

export interface AdoptionMissingSignal {
  section: string;
  signal: string;
  reason: string;
}

export interface AdoptionFunnelRow {
  actorId: UUID | "total";
  surface: string;
  offered: number;
  loaded: number;
  ignored: number;
  undecided: number;
  acceptanceRate: number | null;
}

export interface AdoptionSurfaceCoverage {
  surface: string;
  loadedSkillCount: number;
  ratedSkillCount: number;
  coverageRate: number | null;
}

export interface AdoptionDeliveryChannelRow {
  channel: SkillHintDeliveryChannel;
  selected: number;
  delivered: number;
  dropped: number;
  survivalRate: number | null;
}

export interface AdoptionLifecycleCoverage {
  status: AdoptionStatus;
  /** Distinct sessionId + skillId checkpoints. Sessionless evidence is excluded from conversions. */
  loadedCheckpoints: number;
  appliedCheckpoints: number;
  appliedAfterLoadCheckpoints: number;
  independentAppliedCheckpoints: number;
  /** Application checkpoints linked to an executed work receipt (strongest current work evidence). */
  receiptLinkedAppliedCheckpoints: number;
  closeoutOnlyAppliedCheckpoints: number;
  ratedCheckpoints: number;
  ratedAfterApplicationCheckpoints: number;
  verifiedRatedCheckpoints: number;
  loadedToAppliedRate: number | null;
  appliedToRatedRate: number | null;
  applicationWithoutLoad: number;
  ratingWithoutApplication: number;
  /** Evidence rows that cannot participate in exact lifecycle joins because sessionId is absent. */
  sessionless: {
    loadEvents: number;
    /** Which family `loadEvents` was counted from — the two are never summed (see the gate). */
    loadSource: "ledger" | "hook-fallback";
    applicationEvents: number;
    ratingEvents: number;
  };
}

export interface AdoptionObservedCloseoutEvidence {
  status: AdoptionStatus;
  /** Checkpoints where governed work followed an observed load (hub co-occurrence, no causal claim). */
  applicationCheckpoints: number;
  /** Of those, the ones no agent application (declared or receipt-linked) also covers. */
  observedOnlyApplicationCheckpoints: number;
  /** Checkpoints with an observed, verdict-free closeout outcome. */
  outcomeCheckpoints: number;
  /** Observed outcomes no agent verdict covers: the "closed out, never rated" denominator. */
  unratedCheckpoints: number;
  /** Observed outcomes an agent verdict (self-reported or explicit) superseded. */
  supersededCheckpoints: number;
}

export interface AdoptionOutcomeMix {
  helped: number;
  neutral: number;
  misled: number;
  stale: number;
}

export interface AdoptionCloseoutCompliance {
  status: AdoptionStatus;
  eligibleSessions: number;
  compliantSessions: number;
  compliantViaOutcome: number;
  compliantViaNoSkill: number;
  complianceRate: number | null;
  /** Stop-with-loads evidence carrying no sessionId. Quarantined OUT of the denominator (a
   * sessionless row can never be cleared by the session-exact outcome arm, and per-row identity
   * fragmentation would otherwise drive complianceRate toward 0 in proportion to how much
   * sessionless evidence exists), but reported so the exclusion is visible. */
  sessionlessEligible: number;
  /** Explicit no-skill receipts carrying no sessionId. They cannot safely clear any session. */
  sessionlessNoSkillCloseouts: number;
  attribution: { outcome: "session-exact"; noSkill: "session-exact" };
}

export interface AdoptionForgeActivity {
  status: AdoptionStatus;
  basis: AdoptionForgeBasis;
  actionBreakdown: Record<SkillForgeAction, number>;
  /** In-window candidates that are genuine creates (no update-* evidence action). */
  newCandidateCount: number;
  updateActions: number;
  createActions: number;
  updateVsCreateRatio: number | null;
  recordNoSkillCount: number;
}

export type ForgeActionShadowCounts = Record<ForgeActionEventKind, number>;

export interface ForgeActionShadowComparison {
  classification: "agreement" | "divergence";
  ledgerCounts: ForgeActionShadowCounts;
  candidateProjectionCounts: ForgeActionShadowCounts;
  delta: ForgeActionShadowCounts;
  comparedLedgerEvents: number;
  comparedProjectedCandidates: number;
}

export interface AdoptionIgnoredEntry {
  skillId?: UUID;
  slug: string;
  name: string;
  offered: number;
  loaded: number;
  ignored: number;
  undecided: number;
  /** Ignored / offered. Undecided offers stay in the denominator but never masquerade as ignores. */
  ignoreRate: number;
  /** All-time offer/ignore counters from the usage record (corroborating, NOT windowed). */
  cumulative: SkillHintOfferStats;
}

export interface AdoptionHelpedEntry {
  skillId: UUID;
  name: string;
  effectivenessScore: number;
  outcomes: AdoptionOutcomeMix;
  lastOutcomeAt?: string;
}

export interface AdoptionReuseAfterChangeEntry {
  skillId: UUID;
  name: string;
  latestChangeAt: string | null;
  reuseAfterChange: boolean | null;
  loadEventsAfterChange: number | null;
  applicationEventsAfterChange: number | null;
}

/** Ranks a reuse row for the capped leaderboard: unreused change > reused change > no evidence. */
function reuseAfterChangeRank(row: { reuseAfterChange: boolean | null }): number {
  if (row.reuseAfterChange === false) return 0;
  if (row.reuseAfterChange === true) return 1;
  return 2;
}

export interface AdoptionReuseAfterChange {
  status: AdoptionStatus;
  changedSkills: number;
  reusedSkills: number;
  reuseRate: number | null;
  bySkill: AdoptionReuseAfterChangeEntry[];
}

export interface AdoptionFamilyCoverage {
  considered: number;
  cap: number;
  truncated: boolean;
  oldestConsideredAt?: string;
  newestConsideredAt?: string;
}

/**
 * autoskill-0912 D17 — "the effective window is the headline."
 *
 * A readout whose dominant input hit a row cap covers days, not weeks: on 2026-09-12 the live
 * 14-day acceptance rate was computed over 2.2 days of `hook_events` because that feeder
 * saturated at 2,000 rows. `windowCoverage` already carried the evidence, but the headline was
 * printed as if the window were the requested one. A caveat is the counterpart: every input that
 * is capped or degraded produces one entry, and no surface may print the numbers without printing
 * these first.
 */
export type AdoptionCaveatKind = "input-capped" | "hydration-degraded";

export interface AdoptionCaveat {
  kind: AdoptionCaveatKind;
  /** The capped table for `input-capped`; the degradation reason for `hydration-degraded`. */
  subject: string;
  /** One operator-readable line. Surfaces print this verbatim, above the numbers. */
  message: string;
  /** `input-capped` only: the row cap the family hit. */
  cap?: number;
  /** `input-capped` only: where that family's evidence actually starts, and how wide that is. */
  effectiveWindowStart?: string;
  effectiveWindowDays?: number;
}

export interface AdoptionWindowCoverage {
  source: AdoptionSource;
  forgeBasis: AdoptionForgeBasis;
  truncated: boolean;
  hookEvents: AdoptionFamilyCoverage;
  skillAttributionEvents: AdoptionFamilyCoverage;
  skillOutcomeEvents: AdoptionFamilyCoverage;
  receipts: AdoptionFamilyCoverage;
  note?: string;
}

export interface SkillAdoptionReadout {
  version: string;
  scope: SkillAdoptionScope;
  computedAt: string;
  /** The window that was ASKED for. `effectiveWindowDays` is the one the numbers actually cover. */
  windowDays: number;
  windowStart: string;
  /** Explicit alias of `windowDays`, so a consumer reading `effectiveWindowDays` next to it cannot
   * mistake which is which. */
  requestedWindowDays: number;
  /** The start of the widest window every funnel input can actually support: the requested start,
   * or the newest cap-shortened start among the funnel feeders, whichever is later. */
  effectiveWindowStart: string;
  effectiveWindowDays: number;
  /** Everything that makes the numbers below narrower or less certain than they look. Ordered:
   * hydration degradation first, then each capped input. Empty when nothing is compromised. */
  caveats: AdoptionCaveat[];
  source: AdoptionSource;
  funnel: {
    status: AdoptionStatus;
    total: AdoptionFunnelRow;
    byActorSurface: AdoptionFunnelRow[];
    truncatedRows: number;
    /** Offer evidence with no sessionId. Visible, but excluded from session conversion math.
     * Reported PER SOURCE because the two families overlap once the ledger mirrors hook offers:
     * summing them would double-count a mirrored offer, and a single number cannot say which
     * feeder produced it. `ledger` counts sessionless offer rows in skill_attribution_events;
     * `hookFallback` counts offered hints on sessionless hook events. */
    sessionlessOffers: { ledger: number; hookFallback: number };
  };
  deliverySurvival: {
    status: AdoptionStatus;
    selected: number;
    delivered: number;
    dropped: number;
    survivalRate: number | null;
    observedEvents: number;
    /** Old events with offered hints but no channel-aware delivery record remain unclassified. */
    unknownLegacyOfferEvents: number;
    byChannel: AdoptionDeliveryChannelRow[];
  };
  lifecycleCoverage: AdoptionLifecycleCoverage;
  /**
   * DEC0924-C-NEW-2 — evidence the HUB wrote at observed Stop closeouts (`evidenceKind:
   * "observed"`). Kept out of every agent count above on purpose; A135 reads it here to weight or
   * ignore it. Counts are distinct (sessionId, skillId) checkpoints; sessionless rows are skipped.
   */
  observedCloseoutEvidence: AdoptionObservedCloseoutEvidence;
  outcomeCoverage: {
    status: AdoptionStatus;
    bySurface: AdoptionSurfaceCoverage[];
    total: AdoptionSurfaceCoverage;
    outcomeMix: AdoptionOutcomeMix;
    unattributedOutcomeEvents: number;
    unresolvedLoadedSlugs: number;
    /** Rows collapsed by the (sessionId, skillId, occurredAt) rating dedupe, per family. A raw
     * rating is discarded when the receipt-verified ledger row for the same checkpoint already
     * carries the verdict (skill-forge writes both); a ledger row is discarded only when another
     * ledger row already occupies the same checkpoint. Reported so the union is auditable. */
    discardedRawOutcomeEvents: number;
    discardedLedgerOutcomeEvents: number;
  };
  closeoutCompliance: AdoptionCloseoutCompliance;
  forgeActivity: AdoptionForgeActivity;
  reuseAfterChange: AdoptionReuseAfterChange;
  leaderboards: {
    mostIgnored: AdoptionIgnoredEntry[];
    bestHelped: AdoptionHelpedEntry[];
  };
  windowCoverage: AdoptionWindowCoverage;
  missingSignals: AdoptionMissingSignal[];
}

// --- small local helpers (deliberately replicated from hub-health's file-private ones) ---------

function parseMs(value: string | Date | undefined): number | null {
  if (!value) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** In-window iff the timestamp parses and is at/after the window start; undated rows age out. */
function withinWindow(value: string | undefined, windowStartMs: number): boolean {
  const ms = parseMs(value);
  return ms !== null && ms >= windowStartMs;
}

function inScope<T extends { workspaceId: UUID; projectId?: UUID }>(rows: readonly T[] | undefined, scope: SkillAdoptionScope): T[] {
  return (rows ?? []).filter(
    (row) => row.workspaceId === scope.workspaceId && (scope.projectId === undefined || row.projectId === undefined || row.projectId === scope.projectId)
  );
}

function round4(value: number): number {
  return Number(value.toFixed(4));
}

/** Window widths are read by humans, not joined on: one decimal is the honest precision. */
function round1(value: number): number {
  return Number(value.toFixed(1));
}

function rate(numerator: number, denominator: number): number | null {
  return denominator > 0 ? round4(numerator / denominator) : null;
}

const FORGE_ACTIONS: readonly SkillForgeAction[] = [
  "update-loaded-skill",
  "update-existing-skill",
  "add-support-file",
  "create-umbrella-skill",
  "record-no-skill"
];
const UPDATE_ACTIONS: ReadonlySet<string> = new Set(["update-loaded-skill", "update-existing-skill", "add-support-file"]);

function coerceForgeAction(value: unknown): SkillForgeAction | undefined {
  return typeof value === "string" && (FORGE_ACTIONS as readonly string[]).includes(value)
    ? (value as SkillForgeAction)
    : undefined;
}

function candidateEvidenceAction(candidate: SkillCandidate): SkillForgeAction | undefined {
  const raw = candidate.evidence?.skillForge;
  const record = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
  return coerceForgeAction(record?.action);
}

export function compareForgeActionLedgerToCandidateProjection(input: {
  ledgerEvents: readonly ForgeActionEvent[];
  candidates: readonly SkillCandidate[];
}): ForgeActionShadowComparison {
  const ledgerCounts: ForgeActionShadowCounts = {
    create: 0,
    update: 0,
    merge: 0,
    abandon: 0,
    "no-skill": 0
  };
  const candidateProjectionCounts: ForgeActionShadowCounts = {
    create: 0,
    update: 0,
    merge: 0,
    abandon: 0,
    "no-skill": 0
  };
  for (const event of input.ledgerEvents) ledgerCounts[event.actionKind] += 1;
  let comparedProjectedCandidates = 0;
  for (const candidate of input.candidates) {
    const action = candidateEvidenceAction(candidate);
    if (!action) continue;
    comparedProjectedCandidates += 1;
    if (action === "create-umbrella-skill") candidateProjectionCounts.create += 1;
    else if (action === "record-no-skill") candidateProjectionCounts["no-skill"] += 1;
    else candidateProjectionCounts.update += 1;
  }
  const delta: ForgeActionShadowCounts = {
    create: ledgerCounts.create - candidateProjectionCounts.create,
    update: ledgerCounts.update - candidateProjectionCounts.update,
    merge: ledgerCounts.merge - candidateProjectionCounts.merge,
    abandon: ledgerCounts.abandon - candidateProjectionCounts.abandon,
    "no-skill": ledgerCounts["no-skill"] - candidateProjectionCounts["no-skill"]
  };
  const classification = Object.values(delta).every((difference) => difference === 0)
    ? "agreement"
    : "divergence";
  return {
    classification,
    ledgerCounts,
    candidateProjectionCounts,
    delta,
    comparedLedgerEvents: input.ledgerEvents.length,
    comparedProjectedCandidates
  };
}

interface PersistedHint {
  key: string;
  slug: string;
  name: string;
  skillId?: UUID;
}

/** Read offered hints from event metadata (shape mirror of host-integration.persistedSkillHints:
 * name + slug required; suggestionKey preferred as identity, slug as fallback). */
function hintsFromMetadata(metadata: Record<string, unknown> | undefined): PersistedHint[] {
  const raw = metadata?.skillHints;
  if (!Array.isArray(raw)) return [];
  const hints: PersistedHint[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const slugSource = typeof record.slug === "string" && record.slug.trim()
      ? record.slug
      : typeof record.name === "string" && record.name.trim() ? record.name : undefined;
    if (!slugSource) continue;
    const slug = slugifySkillName(slugSource);
    const name = typeof record.name === "string" && record.name.trim() ? record.name : slug;
    const key = typeof record.suggestionKey === "string" && record.suggestionKey.trim() ? record.suggestionKey : slug;
    const skillId = typeof record.skillId === "string" && record.skillId.trim() ? record.skillId : undefined;
    hints.push({ key, slug, name, skillId });
  }
  return hints;
}

/**
 * SKR-18 — provenance of a skill load that arrived as a NAME rather than as an id.
 *
 * Three golden-corpus fixtures reuse the exact names of real repo skills (`serai-memory`,
 * `serai-documents`, `serai-skill-forge` — see `skill-telemetry-scope.ts`), so a slug on its own
 * cannot say which row reported the load. Without the provenance the bench battery's loads land on
 * the real skill's id, which is precisely the attribution `excludeBenchSkills` exists to prevent.
 */
type SkillNameProvenance = "bench" | "production";

interface ReportedSkillName {
  slug: string;
  provenance: SkillNameProvenance;
}

function skillNameProvenance(record: BenchSkillRecordShape | null | undefined): SkillNameProvenance {
  return isBenchSkillRecord(record) ? "bench" : "production";
}

/** Name index key. Workspace-scoped and provenance-scoped, never slug alone. */
function skillNameIndexKey(workspaceId: UUID, slug: string, provenance: SkillNameProvenance): string {
  return `${workspaceId}\0${provenance}\0${slug}`;
}

function loadedSkillReportsFromMetadata(metadata: Record<string, unknown> | undefined): ReportedSkillName[] {
  const reports = new Map<string, ReportedSkillName>();
  const remember = (slugSource: string, record: BenchSkillRecordShape): void => {
    const slug = slugifySkillName(slugSource);
    if (!slug) return;
    const provenance = skillNameProvenance(record);
    const existing = reports.get(slug);
    // A production report is the stronger claim — it is the only one that may credit a real skill —
    // so it wins when one event reports the same slug under both provenances.
    if (!existing || (existing.provenance === "bench" && provenance === "production")) {
      reports.set(slug, { slug, provenance });
    }
  };
  const rawNames = metadata?.loadedSkillNames;
  if (Array.isArray(rawNames)) {
    for (const name of rawNames) {
      // A bare name carries no stamp: only the machine-minted `bench-` prefix can mark it.
      if (typeof name === "string" && name.trim().length > 0) remember(name, { name });
    }
  }
  const rawSources = metadata?.loadedSkillSources;
  if (Array.isArray(rawSources)) {
    for (const source of rawSources) {
      if (!source || typeof source !== "object" || Array.isArray(source)) continue;
      const record = source as Record<string, unknown>;
      const slugSource = typeof record.slug === "string" && record.slug.trim()
        ? record.slug
        : typeof record.name === "string" && record.name.trim() ? record.name : undefined;
      if (!slugSource) continue;
      // `SkillLoadSource` carries name + slug + metadata, which is exactly the shape the bench
      // discriminator classifies — so a stamped source row is recognised even without a prefix.
      remember(slugSource, {
        name: typeof record.name === "string" ? record.name : undefined,
        slug: typeof record.slug === "string" ? record.slug : undefined,
        metadata: record.metadata
      });
    }
  }
  return [...reports.values()];
}

function metadataString(metadata: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return undefined;
  for (const key of keys) {
    const value = metadata[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function attributionTimestamp(event: SkillAttributionEvent): string {
  return event.occurredAt || event.createdAt;
}

function attributionIdentity(event: SkillAttributionEvent): string {
  const sourceHash = event.sourceHash?.trim();
  return sourceHash
    ? `${event.workspaceId}\0${event.eventKind}\0${event.skillId}\0hash:${sourceHash}`
    : `${event.workspaceId}\0${event.eventKind}\0${event.skillId}\0id:${event.id}`;
}

function dedupeAttributionEvents(events: readonly SkillAttributionEvent[]): SkillAttributionEvent[] {
  const seen = new Set<string>();
  const out: SkillAttributionEvent[] = [];
  for (const event of events) {
    const key = attributionIdentity(event);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(event);
  }
  return out;
}

function attributionActorId(event: SkillAttributionEvent): UUID | undefined {
  const actorId = metadataString(event.metadata, ["actorId", "seatId", "agentId"]);
  return actorId as UUID | undefined;
}

function attributionSurface(event: SkillAttributionEvent): string | undefined {
  const surface = metadataString(event.metadata, ["surface", "agentSurface", "hookSurface", "sourceSurface"]);
  return surface;
}

const ADOPTION_OUTCOME_KEYS = ["helped", "neutral", "misled", "stale"] as const satisfies readonly (keyof AdoptionOutcomeMix)[];

function adoptionOutcomeFromAttribution(event: SkillAttributionEvent): keyof AdoptionOutcomeMix {
  const explicit = metadataString(event.metadata, ["outcome", "verifiedOutcome", "outcomeClass", "classification"]);
  if (explicit && (ADOPTION_OUTCOME_KEYS as readonly string[]).includes(explicit)) return explicit as keyof AdoptionOutcomeMix;
  if (event.polarity === "positive") return "helped";
  if (event.polarity === "neutral") return "neutral";
  return "misled";
}

function skillPathSlug(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const match = value.match(/(?:^|\/)skills\/([^/]+)(?:\/SKILL\.md)?$/);
  return match?.[1];
}

function hintFromAttributionEvent(
  event: SkillAttributionEvent,
  skillById: ReadonlyMap<UUID, { skillId: UUID; name: string }>
): PersistedHint {
  const resolved = skillById.get(event.skillId);
  const slugSource = metadataString(event.metadata, ["slug", "skillSlug", "hintSlug"]) ??
    metadataString(event.metadata, ["name", "skillName", "hintName"]) ??
    resolved?.name ??
    event.skillId;
  const slug = slugifySkillName(slugSource);
  const name = metadataString(event.metadata, ["name", "skillName", "hintName"]) ?? resolved?.name ?? slug;
  const key = metadataString(event.metadata, ["suggestionKey", "hintSuggestionKey", "offerKey"]) ??
    (event.sourceHash?.trim() ? `hash:${event.sourceHash}` : event.id);
  return { key, slug, name, skillId: event.skillId };
}

function slugsFromAttributionEvent(
  event: SkillAttributionEvent,
  skillById: ReadonlyMap<UUID, { skillId: UUID; name: string }>
): string[] {
  const raw = [
    metadataString(event.metadata, ["slug", "skillSlug", "hintSlug"]),
    metadataString(event.metadata, ["name", "skillName", "hintName"]),
    skillPathSlug(metadataString(event.metadata, ["loadPath", "path"])),
    skillById.get(event.skillId)?.name
  ].filter((value): value is string => Boolean(value));
  return [...new Set(raw.map(slugifySkillName))];
}

function familyCoverage(considered: number, cap: number, timestamps: Array<string | undefined>): AdoptionFamilyCoverage {
  const parsed = timestamps
    .map((value) => ({ value, ms: parseMs(value) }))
    .filter((item): item is { value: string; ms: number } => item.ms !== null);
  parsed.sort((left, right) => left.ms - right.ms);
  return {
    considered,
    cap,
    truncated: cap > 0 && considered >= cap,
    oldestConsideredAt: parsed[0]?.value,
    newestConsideredAt: parsed[parsed.length - 1]?.value
  };
}

interface OutcomeObservation {
  family: "raw" | "ledger";
  skillId: UUID;
  sessionId?: UUID;
  occurredAt: string;
  outcome: keyof AdoptionOutcomeMix;
  ledgerEvent?: SkillAttributionEvent;
}

function unionOutcomeObservations(input: {
  ledgerEvents: SkillAttributionEvent[];
  rawOutcomes: SkillOutcomeEvent[];
  benchSkillIds: ReadonlySet<UUID>;
}): {
  outcomeObservations: OutcomeObservation[];
  discardedLedgerOutcomeEvents: number;
  discardedRawOutcomeEvents: number;
  sessionlessUnionRatings: number;
} {
  // Both feeders carry ratings. Receipt-verified ledger rows win same-session/skill/time
  // conflicts; count every eclipsed row before quarantining bench evidence.
  const outcomeUnionKey = (sessionId: UUID | undefined, skillId: UUID, occurredAt: string): string =>
    `${sessionId ?? ""}\0${skillId}\0${occurredAt}`;
  const outcomeUnion = new Map<string, OutcomeObservation>();
  let discardedLedgerOutcomeEvents = 0;
  let discardedRawOutcomeEvents = 0;
  for (const event of input.ledgerEvents) {
    const occurredAt = attributionTimestamp(event);
    const key = outcomeUnionKey(event.sessionId, event.skillId, occurredAt);
    if (outcomeUnion.has(key)) {
      discardedLedgerOutcomeEvents += 1;
      continue;
    }
    outcomeUnion.set(key, {
      family: "ledger", skillId: event.skillId, sessionId: event.sessionId, occurredAt,
      outcome: adoptionOutcomeFromAttribution(event), ledgerEvent: event
    });
  }
  for (const event of input.rawOutcomes) {
    const key = outcomeUnionKey(event.sessionId, event.skillId, event.recordedAt);
    if (outcomeUnion.has(key)) {
      discardedRawOutcomeEvents += 1;
      continue;
    }
    outcomeUnion.set(key, {
      family: "raw", skillId: event.skillId, sessionId: event.sessionId,
      occurredAt: event.recordedAt, outcome: event.outcome
    });
  }
  const outcomeObservations = [...outcomeUnion.values()]
    .filter((observation) => !input.benchSkillIds.has(observation.skillId));
  return {
    outcomeObservations,
    discardedLedgerOutcomeEvents,
    discardedRawOutcomeEvents,
    sessionlessUnionRatings: outcomeObservations.filter((observation) => !observation.sessionId).length
  };
}

function computeDeliverySurvival(windowHookEvents: AdoptionHookEventRow[]): {
  deliverySurvival: SkillAdoptionReadout["deliverySurvival"];
  missingSignals: AdoptionMissingSignal[];
} {
  // Event-level renderer evidence is separate from the session-deduped funnel.
  // A legacy offer cannot prove that its hint survived a renderer cap.
  const deliveryTotals = { selected: 0, delivered: 0, dropped: 0, observedEvents: 0 };
  const deliveryByChannel = new Map<SkillHintDeliveryChannel, Omit<AdoptionDeliveryChannelRow, "channel" | "survivalRate">>();
  let unknownLegacyOfferEvents = 0;
  for (const event of windowHookEvents) {
    if (event.eventName !== "SessionStart" && event.eventName !== "UserPromptSubmit") continue;
    const delivery = skillHintDeliveryFromMetadata(event.metadata?.skillHintDelivery);
    if (!delivery) {
      if (hintsFromMetadata(event.metadata).length > 0) unknownLegacyOfferEvents += 1;
      continue;
    }
    deliveryTotals.selected += delivery.selectedSkillIds.length;
    deliveryTotals.delivered += delivery.deliveredSkillIds.length;
    deliveryTotals.dropped += delivery.droppedSkillIds.length;
    deliveryTotals.observedEvents += 1;
    for (const [channel, channelDelivery] of Object.entries(delivery.channels) as Array<[
      SkillHintDeliveryChannel,
      NonNullable<(typeof delivery.channels)[SkillHintDeliveryChannel]>
    ]>) {
      const totals = deliveryByChannel.get(channel) ?? { selected: 0, delivered: 0, dropped: 0 };
      totals.selected += channelDelivery.deliveredSkillIds.length + channelDelivery.droppedSkillIds.length;
      totals.delivered += channelDelivery.deliveredSkillIds.length;
      totals.dropped += channelDelivery.droppedSkillIds.length;
      deliveryByChannel.set(channel, totals);
    }
  }
  const status: AdoptionStatus = deliveryTotals.observedEvents > 0 ? "scored" : "insufficient-data";
  const deliverySurvival: SkillAdoptionReadout["deliverySurvival"] = {
    status, ...deliveryTotals,
    survivalRate: rate(deliveryTotals.delivered, deliveryTotals.selected),
    unknownLegacyOfferEvents,
    byChannel: [...deliveryByChannel.entries()].map(([channel, totals]) => ({
      channel, ...totals, survivalRate: rate(totals.delivered, totals.selected)
    })).sort((left, right) => left.channel.localeCompare(right.channel))
  };
  return {
    deliverySurvival,
    missingSignals: status === "insufficient-data" ? [{
      section: "deliverySurvival",
      signal: "hook_events.metadata.skillHintDelivery",
      reason: "no channel-aware skill hint delivery records were observed inside the window"
    }] : []
  };
}

function buildSkillIdentityIndex(input: {
  rawScopedCandidates: SkillCandidate[];
  rawScopedUsage: SkillUsageRecord[];
  scopedCandidates: SkillCandidate[];
  scopedUsage: SkillUsageRecord[];
  benchSkillIds: ReadonlySet<UUID>;
  includeBench: boolean;
  workspaceId: UUID;
}): {
  skillById: Map<UUID, { skillId: UUID; name: string }>;
  resolveReportedSkillName: (report: ReportedSkillName) => { skillId: UUID; name: string } | undefined;
  usageBySkillId: Map<UUID, SkillUsageRecord>;
} {
  // Index raw names by workspace, slug and provenance so a bench namesake cannot steal
  // a production identity. The ID index only contains the already-filtered catalog.
  const slugToSkill = new Map<string, { skillId: UUID; name: string; provenance: SkillNameProvenance }>();
  const skillById = new Map<UUID, { skillId: UUID; name: string }>();
  const indexSkillName = (row: { workspaceId: UUID; skillId: UUID; name: string }, record: BenchSkillRecordShape): void => {
    const provenance: SkillNameProvenance = isBenchSkillRecord(record) || input.benchSkillIds.has(row.skillId)
      ? "bench" : "production";
    slugToSkill.set(skillNameIndexKey(row.workspaceId, slugifySkillName(row.name), provenance), {
      skillId: row.skillId, name: row.name, provenance
    });
  };
  // Candidates first, usage second: usage still wins same-provenance collisions.
  for (const candidate of input.rawScopedCandidates) {
    indexSkillName({ workspaceId: candidate.workspaceId, skillId: candidate.id, name: candidate.name }, candidate);
  }
  for (const usage of input.rawScopedUsage) {
    indexSkillName({ workspaceId: usage.workspaceId, skillId: usage.skillId, name: usage.name }, usage);
  }
  for (const candidate of input.scopedCandidates) skillById.set(candidate.id, { skillId: candidate.id, name: candidate.name });
  for (const usage of input.scopedUsage) skillById.set(usage.skillId, { skillId: usage.skillId, name: usage.name });
  const resolveReportedSkillName = (report: ReportedSkillName): { skillId: UUID; name: string } | undefined => {
    const exact = slugToSkill.get(skillNameIndexKey(input.workspaceId, report.slug, report.provenance));
    if (exact) return exact.provenance === "bench" && !input.includeBench
      ? undefined : { skillId: exact.skillId, name: exact.name };
    // Bare production-shaped reports may reach a fixture only under explicit bench opt-in.
    if (report.provenance === "production" && input.includeBench) {
      const fixture = slugToSkill.get(skillNameIndexKey(input.workspaceId, report.slug, "bench"));
      if (fixture) return { skillId: fixture.skillId, name: fixture.name };
    }
    return undefined;
  };
  return {
    skillById,
    resolveReportedSkillName,
    usageBySkillId: new Map(input.scopedUsage.map((usage) => [usage.skillId, usage]))
  };
}

function computeReuseAfterChange(input: {
  skillById: ReadonlyMap<UUID, { skillId: UUID; name: string }>;
  attributionEvents: SkillAttributionEvent[];
  resourceVersions: ResourceVersionRecord[];
  resourceContributors: ResourceContributor[];
  scope: SkillAdoptionScope;
  windowStartMs: number;
  topN: number;
}): { reuseAfterChange: AdoptionReuseAfterChange; missingSignals: AdoptionMissingSignal[] } {
  // Content changes require explicit version/contribution evidence, never updatedAt.
  // Reuse must be strictly after the latest change, excluding equal timestamps.
  const latestChangeAtBySkill = new Map<UUID, string>();
  const rememberChange = (skillId: UUID, changedAt: string): void => {
    if (!withinWindow(changedAt, input.windowStartMs) || !input.skillById.has(skillId)) return;
    const previous = latestChangeAtBySkill.get(skillId);
    if (!previous || (parseMs(changedAt) ?? -1) > (parseMs(previous) ?? -1)) latestChangeAtBySkill.set(skillId, changedAt);
  };
  for (const version of inScope(input.resourceVersions, input.scope)) {
    if (version.resourceKind === "skill") rememberChange(version.resourceId, version.createdAt);
  }
  for (const contribution of input.resourceContributors) {
    if (contribution.workspaceId !== input.scope.workspaceId || contribution.resourceKind !== "skill") continue;
    rememberChange(contribution.resourceId, contribution.createdAt);
  }
  const rows: AdoptionReuseAfterChangeEntry[] = [...input.skillById.values()].map((skill) => {
    const latestChangeAt = latestChangeAtBySkill.get(skill.skillId);
    if (!latestChangeAt) return { ...skill, latestChangeAt: null, reuseAfterChange: null, loadEventsAfterChange: null, applicationEventsAfterChange: null };
    const latestChangeMs = parseMs(latestChangeAt)!;
    const afterChange = input.attributionEvents.filter((event) => event.skillId === skill.skillId
      && (event.eventKind === "load" || event.eventKind === "application")
      && (parseMs(attributionTimestamp(event)) ?? -1) > latestChangeMs);
    return {
      ...skill, latestChangeAt, reuseAfterChange: afterChange.length > 0,
      loadEventsAfterChange: afterChange.filter(isSkillLoadAttributionEvent).length,
      applicationEventsAfterChange: afterChange.filter((event) => event.eventKind === "application").length
    };
  // Keep changed-but-unreused skills ahead of reused skills and unknowns before capping.
  }).sort((left, right) => reuseAfterChangeRank(left) - reuseAfterChangeRank(right)
    || (right.latestChangeAt ?? "").localeCompare(left.latestChangeAt ?? "")
    || left.name.localeCompare(right.name) || left.skillId.localeCompare(right.skillId));
  // Counts and rates describe the full corpus, independent of the display cap.
  const changedSkills = rows.filter((row) => row.reuseAfterChange !== null).length;
  const reusedSkills = rows.filter((row) => row.reuseAfterChange === true).length;
  const reuseAfterChange: AdoptionReuseAfterChange = {
    status: changedSkills > 0 ? "scored" : "insufficient-data", changedSkills, reusedSkills,
    reuseRate: rate(reusedSkills, changedSkills), bySkill: rows.slice(0, input.topN)
  };
  return {
    reuseAfterChange,
    missingSignals: reuseAfterChange.status === "insufficient-data" ? [{
      section: "reuseAfterChange", signal: "resource_contributors/resource_versions",
      reason: "no skill content-change events were observed inside the window"
    }] : []
  };
}

// --- the projection ----------------------------------------------------------------------------

export function computeSkillAdoption(
  input: SkillAdoptionInput,
  scope: SkillAdoptionScope,
  options: SkillAdoptionOptions = {}
): SkillAdoptionReadout {
  if (!scope?.workspaceId) throw new Error("computeSkillAdoption: scope.workspaceId is required");
  const nowMs = parseMs(options.now ?? new Date());
  if (nowMs === null) throw new Error(`computeSkillAdoption: unparseable now: ${String(options.now)}`);
  const windowDays = options.windowDays !== undefined && Number.isFinite(options.windowDays) && options.windowDays > 0
    ? Math.floor(options.windowDays)
    : SKILL_ADOPTION_DEFAULT_WINDOW_DAYS;
  const topN = options.topN !== undefined && Number.isFinite(options.topN) && options.topN > 0
    ? Math.floor(options.topN)
    : SKILL_ADOPTION_DEFAULT_TOP_N;
  const windowStartMs = nowMs - windowDays * MS_PER_DAY;
  const windowStart = new Date(windowStartMs).toISOString();
  const missingSignals: AdoptionMissingSignal[] = [];

  // Coverage is measured on the rows AS FED (pre-scope-filter): that is what hit the feeder's cap.
  const rawAttributionEvents = input.skillAttributionEvents ?? [];
  const hookCoverage = familyCoverage(input.hookEvents.length, input.caps.hookEvents, input.hookEvents.map((row) => row.createdAt));
  const attributionCoverage = familyCoverage(
    rawAttributionEvents.length,
    // The ledger feeder is windowed by the ROW window, not the event window. Falling back to the
    // event constant mis-capped it by 2x for any caller that omits the value.
    input.caps.skillAttributionEvents ?? SKILL_ADOPTION_SNAPSHOT_ATTRIBUTION_CAP,
    rawAttributionEvents.map(attributionTimestamp)
  );
  const outcomeCoverage_ = familyCoverage(
    input.outcomeEvents.length,
    input.caps.skillOutcomeEvents,
    input.outcomeEvents.map((row) => row.recordedAt)
  );
  const receiptCoverage = familyCoverage(
    input.noSkillCloseouts.length,
    input.caps.receipts,
    input.noSkillCloseouts.map((row) => row.createdAt)
  );

  const scopedHookEvents = inScope(input.hookEvents, scope);
  const scopedAttributionEvents = inScope(rawAttributionEvents, scope);
  const scopedOutcomes = inScope(input.outcomeEvents, scope);
  // SKR-5 — bench quarantine. The golden corpus seeds `bench-*` skills into a real workspace and
  // every battery load mints a real usage row, so on 2026-09-05 half of the live skill telemetry
  // was fixture. Bench rows are identified from the UNFILTERED scoped rows first (their ids are the
  // only way to recognise a bench load/rating that arrives through the attribution ledger, which
  // carries a skillId and no name), then dropped from every count, rate and leaderboard below.
  const includeBench = options.includeBench === true;
  const rawScopedUsage = inScope(input.usageRecords, scope);
  const rawScopedCandidates = inScope(input.candidates, scope);
  const benchSkillIds = new Set<UUID>();
  if (!includeBench) {
    for (const candidate of rawScopedCandidates) {
      if (isBenchSkillRecord(candidate)) benchSkillIds.add(candidate.id);
    }
    for (const usage of rawScopedUsage) {
      if (isBenchSkillRecord(usage)) benchSkillIds.add(usage.skillId);
    }
  }
  // Usage rows do not necessarily copy the candidate's bench stamp (legacy fixtures can also
  // share a real skill name), so the known id is authoritative in addition to row-local metadata.
  const scopedUsage = excludeBenchSkills(rawScopedUsage, { includeBench })
    .filter((usage) => !benchSkillIds.has(usage.skillId));
  const scopedCandidates = excludeBenchSkills(rawScopedCandidates, { includeBench });
  const windowHookEvents = scopedHookEvents.filter((event) => withinWindow(event.createdAt, windowStartMs));
  // Raw family coverage above still describes every hydrated row. Business checkpoints use
  // only production skills, consistently with the distinct-skill outcome coverage below.
  const windowAttributionRows = dedupeAttributionEvents(scopedAttributionEvents)
    .filter((event) => !benchSkillIds.has(event.skillId))
    .filter((event) => withinWindow(attributionTimestamp(event), windowStartMs));
  // DEC0924-C-NEW-2: hub-observed closeout rows carry no agent verdict and no agent application.
  // They are split off HERE, before any funnel/outcome/reuse count reads the window, and reported
  // only in their own `observedCloseoutEvidence` section — a neutral observed outcome would
  // otherwise read as a "neutral" rating and an observed application as independent evidence.
  const windowObservedEvidence = windowAttributionRows.filter(isObservedSkillEvidence);
  const windowAttributionEvents = windowAttributionRows.filter((event) => !isObservedSkillEvidence(event));
  const windowOutcomes = [...new Map(
    scopedOutcomes
      .filter((event) => !benchSkillIds.has(event.skillId))
      .filter((event) => withinWindow(event.recordedAt, windowStartMs))
      .map((event) => [event.id, event] as const)
  ).values()];
  const windowLedgerFunnelEvents = windowAttributionEvents
    .filter((event) => event.eventKind === "offer" || event.eventKind === "load" || event.eventKind === "application");
  const windowLedgerOutcomeEvents = windowAttributionEvents
    .filter((event) => event.eventKind === "verified_outcome" && event.evidenceClass !== "self_report");
  const hasLedgerAttributionInput = rawAttributionEvents.length > 0;

  // ---- Rating union: ONE outcome family, deduped -------------------------------------------------
  const { outcomeObservations, discardedLedgerOutcomeEvents, discardedRawOutcomeEvents, sessionlessUnionRatings } =
    unionOutcomeObservations({ ledgerEvents: windowLedgerOutcomeEvents, rawOutcomes: windowOutcomes, benchSkillIds });

  // Renderer survival remains event-level evidence, separate from the session-deduped funnel.
  const deliveryPhase = computeDeliverySurvival(windowHookEvents);
  const deliverySurvival = deliveryPhase.deliverySurvival;
  missingSignals.push(...deliveryPhase.missingSignals);

  // Slug/ID → skill identity maps (usage records + candidates).
  const { skillById, resolveReportedSkillName, usageBySkillId } = buildSkillIdentityIndex({
    rawScopedCandidates, rawScopedUsage, scopedCandidates, scopedUsage, benchSkillIds,
    includeBench, workspaceId: scope.workspaceId
  });

  // ---- Reuse after content change ---------------------------------------------------------------
  const reusePhase = computeReuseAfterChange({
    skillById, attributionEvents: windowAttributionEvents,
    resourceVersions: input.resourceVersions ?? [],
    resourceContributors: input.resourceContributors ?? [],
    scope, windowStartMs, topN
  });
  const reuseAfterChange = reusePhase.reuseAfterChange;
  missingSignals.push(...reusePhase.missingSignals);

  // ---- 1. Funnel (per session, aggregated to actor+surface) ------------------------------------
  interface SessionState {
    actorId: UUID;
    surface: string;
    sessionId?: UUID;
    hints: Map<string, PersistedHint>;
    /** SKR-18: slug -> the provenance that reported it, never the slug alone. */
    loadedSlugs: Map<string, SkillNameProvenance>;
    loadedSkillIds: Set<UUID>;
    reportedLoads: boolean;
    hasCloseout: boolean;
    hasStop: boolean;
  }
  interface EventPrincipal {
    actorId: UUID;
    surface: string;
  }
  const newSession = (principal: EventPrincipal, sessionId?: UUID): SessionState => ({
    actorId: principal.actorId,
    surface: principal.surface,
    sessionId,
    hints: new Map(),
    loadedSlugs: new Map(),
    loadedSkillIds: new Set(),
    reportedLoads: false,
    hasCloseout: false,
    hasStop: false
  });
  /**
   * Record a name-reported load on a session. A production report upgrades a bench one for the
   * same slug and never the other way round: within one session the stronger claim is the one
   * that may credit a real skill.
   */
  const rememberLoadedSlug = (session: SessionState, report: ReportedSkillName): void => {
    if (session.loadedSlugs.get(report.slug) === "production") return;
    session.loadedSlugs.set(report.slug, report.provenance);
  };
  const sessionKeyOfParts = (
    actorId: UUID,
    surface: string,
    sessionId?: UUID,
    sessionlessIdentity?: string
  ): string => `${actorId}\0${surface}\0${sessionId ?? `∅:${sessionlessIdentity ?? "unknown"}`}`;
  const sessionKeyOf = (event: AdoptionHookEventRow, ordinal: number): string =>
    sessionKeyOfParts(
      event.actorId,
      event.surface,
      event.sessionId,
      `hook:${event.id ?? `${event.eventName}:${event.createdAt}:${ordinal}`}`
    );
  const sessionPrincipals = new Map<UUID, Map<string, EventPrincipal>>();
  const rememberSessionPrincipal = (sessionId: UUID | undefined, principal: EventPrincipal): void => {
    if (sessionId === undefined) return;
    const byKey = sessionPrincipals.get(sessionId) ?? new Map<string, EventPrincipal>();
    byKey.set(`${principal.actorId}\0${principal.surface}`, principal);
    sessionPrincipals.set(sessionId, byKey);
  };
  for (const event of scopedHookEvents) {
    rememberSessionPrincipal(event.sessionId, { actorId: event.actorId, surface: event.surface });
  }
  const principalsForAttributionEvent = (event: SkillAttributionEvent): EventPrincipal[] => {
    const actorId = attributionActorId(event);
    const surface = attributionSurface(event);
    if (actorId) return [{ actorId, surface: surface ?? LEDGER_FALLBACK_SURFACE }];
    const fromSession = event.sessionId !== undefined ? [...(sessionPrincipals.get(event.sessionId)?.values() ?? [])] : [];
    const filled = fromSession
      .map((principal) => ({ actorId: principal.actorId, surface: surface ?? principal.surface }))
      .filter((principal) => !surface || principal.surface === surface);
    const out = new Map<string, EventPrincipal>();
    for (const principal of filled) out.set(`${principal.actorId}\0${principal.surface}`, principal);
    return [...out.values()];
  };
  for (const event of [...windowLedgerFunnelEvents, ...windowLedgerOutcomeEvents]) {
    for (const principal of principalsForAttributionEvent(event)) rememberSessionPrincipal(event.sessionId, principal);
  }

  // Use all available scoped session history: an out-of-window edit can explain an in-window
  // body read. Sessionless rows never borrow another row's authoring provenance.
  const authoringSessionKey = (event: AdoptionHookEventRow): string => JSON.stringify([
    event.workspaceId, event.projectId ?? null, event.actorId, event.surface, event.sessionId
  ]);
  const authoringHistories = new Map<string, AdoptionHookEventRow[]>();
  for (const event of scopedHookEvents) {
    if (!event.sessionId) continue;
    const key = authoringSessionKey(event);
    const history = authoringHistories.get(key) ?? [];
    history.push(event);
    authoringHistories.set(key, history);
  }
  const authoringOnlyBySession = new Map<string, Set<string>>();
  for (const [key, history] of authoringHistories) {
    const event = history[0]!;
    authoringOnlyBySession.set(key, sessionAuthoringOnlySkillSlugs({ hookEvents: history, scope: event }));
  }

  const hookSessions = new Map<string, SessionState>();
  for (const [ordinal, event] of windowHookEvents.entries()) {
    const key = sessionKeyOf(event, ordinal);
    let session = hookSessions.get(key);
    if (!session) {
      session = newSession({ actorId: event.actorId, surface: event.surface }, event.sessionId);
      hookSessions.set(key, session);
    }
    if (event.eventName === "SessionStart" || event.eventName === "UserPromptSubmit") {
      for (const hint of hintsFromMetadata(event.metadata)) {
        if (!session.hints.has(hint.key)) session.hints.set(hint.key, hint);
      }
    }
    if (Array.isArray(event.metadata?.loadedSkillNames) || Array.isArray(event.metadata?.loadedSkillSources)) session.reportedLoads = true;
    const authoringOnly = event.sessionId ? authoringOnlyBySession.get(authoringSessionKey(event)) : undefined;
    for (const report of loadedSkillReportsFromMetadata(event.metadata)) {
      if (authoringOnly?.has(report.slug)) continue;
      rememberLoadedSlug(session, report);
      const resolved = resolveReportedSkillName(report);
      if (resolved) session.loadedSkillIds.add(resolved.skillId);
    }
    if (event.eventName === "Stop" || event.eventName === "PreCompact") session.hasCloseout = true;
    if (event.eventName === "Stop") session.hasStop = true;
  }

  const ledgerSessions = new Map<string, SessionState>();
  for (const event of windowLedgerFunnelEvents) {
    const principals = principalsForAttributionEvent(event);
    for (const principal of principals) {
      rememberSessionPrincipal(event.sessionId, principal);
      const key = sessionKeyOfParts(principal.actorId, principal.surface, event.sessionId, `ledger:${event.id}`);
      let session = ledgerSessions.get(key);
      if (!session) {
        session = newSession(principal, event.sessionId);
        ledgerSessions.set(key, session);
      }
      // Offer vs not-offer is decided on the event KIND. `evidenceClass` cannot be used here:
      // offer rows written before the `hint_offer` flip are stamped `hook_observed_load`
      // (see SKILL_OFFER_PROVISIONAL_EVIDENCE_CLASS, no backfill) and grouping by it would count
      // those offers as loads.
      if (isSkillOfferAttributionEvent(event)) {
        const hint = hintFromAttributionEvent(event, skillById);
        if (!session.hints.has(hint.key)) session.hints.set(hint.key, hint);
      } else {
        session.reportedLoads = true;
        session.loadedSkillIds.add(event.skillId);
        // The ledger carries an id, and bench ids are already dropped upstream; the slugs it
        // derives are classified from the name alone, the quarantine's documented last fallback.
        for (const slug of slugsFromAttributionEvent(event, skillById)) {
          rememberLoadedSlug(session, { slug, provenance: skillNameProvenance({ slug }) });
        }
      }
    }
  }
  const mergeHookFallbackIntoLedger = (ledger: SessionState, hook: SessionState): void => {
    if (ledger.hints.size === 0) {
      for (const [key, hint] of hook.hints) ledger.hints.set(key, hint);
    }
    for (const [slug, provenance] of hook.loadedSlugs) rememberLoadedSlug(ledger, { slug, provenance });
    for (const skillId of hook.loadedSkillIds) ledger.loadedSkillIds.add(skillId);
    ledger.reportedLoads = ledger.reportedLoads || hook.reportedLoads;
    ledger.hasCloseout = ledger.hasCloseout || hook.hasCloseout;
    ledger.hasStop = ledger.hasStop || hook.hasStop;
  };
  for (const [key, ledger] of ledgerSessions) {
    const hook = hookSessions.get(key);
    if (hook) mergeHookFallbackIntoLedger(ledger, hook);
  }

  const sessions = new Map<string, SessionState>();
  if (ledgerSessions.size > 0) {
    for (const [key, session] of ledgerSessions) sessions.set(key, session);
    for (const [key, session] of hookSessions) {
      if (!sessions.has(key)) sessions.set(key, session);
    }
  } else {
    for (const [key, session] of hookSessions) sessions.set(key, session);
  }

  // ---- 2. Session-exact loaded → applied → rated lifecycle ------------------------------------
  // The legacy outcomeCoverage below is a distinct-skill health proxy. This lifecycle projection
  // is the causal conversion view: only a durable sessionId + skillId may enter a checkpoint join.
  const checkpointKey = (sessionId: UUID, skillId: UUID): string => `${sessionId}\0${skillId}`;
  const loadedCheckpoints = new Set<string>();
  for (const session of hookSessions.values()) {
    if (!session.sessionId) continue;
    for (const skillId of session.loadedSkillIds) loadedCheckpoints.add(checkpointKey(session.sessionId, skillId));
  }
  for (const event of windowLedgerFunnelEvents) {
    if (isSkillLoadAttributionEvent(event) && event.sessionId) {
      loadedCheckpoints.add(checkpointKey(event.sessionId, event.skillId));
    }
  }

  const candidateById = new Map(scopedCandidates.map((candidate) => [candidate.id, candidate]));
  const applicationKinds = new Map<string, { independent: boolean; receiptLinked: boolean; closeoutDeclared: boolean }>();
  for (const event of windowLedgerFunnelEvents) {
    if (event.eventKind !== "application" || !event.sessionId) continue;
    const key = checkpointKey(event.sessionId, event.skillId);
    const kinds = applicationKinds.get(key) ?? { independent: false, receiptLinked: false, closeoutDeclared: false };
    const closeoutDeclared = event.sourceKind === "self_report" && event.metadata?.intent === "closeout-declared";
    const skill = candidateById.get(event.skillId);
    const receiptLinked = Boolean(skill && resolveReceiptLinkedSkillApplicationCheckpoint({
      dataset: {
        receipts: input.applicationReceipts ?? [],
        // Include the hydrated pre-window prefix so a checkpoint near the window boundary can
        // still prove its load. A clipped feeder fails closed and is exposed by windowCoverage.
        skillAttributionEvents: scopedAttributionEvents
      },
      skill,
      applicationEvent: event
    }));
    kinds.closeoutDeclared = kinds.closeoutDeclared || closeoutDeclared;
    kinds.independent = kinds.independent || !closeoutDeclared;
    kinds.receiptLinked = kinds.receiptLinked || receiptLinked;
    applicationKinds.set(key, kinds);
  }
  const appliedCheckpoints = new Set(applicationKinds.keys());
  const ratedCheckpoints = new Set<string>();
  for (const event of windowOutcomes) {
    if (event.sessionId) ratedCheckpoints.add(checkpointKey(event.sessionId, event.skillId));
  }
  const verifiedRatedCheckpoints = new Set<string>();
  for (const event of windowLedgerOutcomeEvents) {
    if (!event.sessionId) continue;
    const key = checkpointKey(event.sessionId, event.skillId);
    ratedCheckpoints.add(key);
    verifiedRatedCheckpoints.add(key);
  }

  const appliedAfterLoad = new Set([...appliedCheckpoints].filter((key) => loadedCheckpoints.has(key)));
  // DEC0924-C-NEW-2 — the observed closeout rows, counted per (session, skill) checkpoint. An agent
  // verdict for the same checkpoint SUPERSEDES the observed outcome: the verdict is the one piece of
  // evidence counted for it, so nothing is counted twice.
  const observedApplicationKeys = new Set<string>();
  const observedOutcomeKeys = new Set<string>();
  for (const event of windowObservedEvidence) {
    if (!event.sessionId) continue;
    const key = checkpointKey(event.sessionId, event.skillId);
    if (event.eventKind === "application") observedApplicationKeys.add(key);
    if (event.eventKind === "verified_outcome") observedOutcomeKeys.add(key);
  }
  const supersededObservedOutcomes = [...observedOutcomeKeys].filter((key) => ratedCheckpoints.has(key)).length;
  const observedCloseoutEvidence: AdoptionObservedCloseoutEvidence = {
    status: observedApplicationKeys.size + observedOutcomeKeys.size > 0 ? "scored" : "insufficient-data",
    applicationCheckpoints: observedApplicationKeys.size,
    observedOnlyApplicationCheckpoints: [...observedApplicationKeys].filter((key) => !appliedCheckpoints.has(key)).length,
    outcomeCheckpoints: observedOutcomeKeys.size,
    unratedCheckpoints: observedOutcomeKeys.size - supersededObservedOutcomes,
    supersededCheckpoints: supersededObservedOutcomes
  };
  const ratedAfterApplication = new Set([...ratedCheckpoints].filter((key) => appliedCheckpoints.has(key)));
  const hasWindowLedgerLoadRows = windowLedgerFunnelEvents.some(isSkillLoadAttributionEvent);
  const sessionlessLedgerLoads = windowLedgerFunnelEvents
    .filter((event) => isSkillLoadAttributionEvent(event) && !event.sessionId).length;
  const sessionlessHookLoads = windowHookEvents
    .filter((event) => !event.sessionId && loadedSkillReportsFromMetadata(event.metadata).length > 0).length;
  const lifecycleCoverage: AdoptionLifecycleCoverage = {
    status: loadedCheckpoints.size + appliedCheckpoints.size + ratedCheckpoints.size > 0 ? "scored" : "insufficient-data",
    loadedCheckpoints: loadedCheckpoints.size,
    appliedCheckpoints: appliedCheckpoints.size,
    appliedAfterLoadCheckpoints: appliedAfterLoad.size,
    independentAppliedCheckpoints: [...applicationKinds.values()].filter((kind) => kind.independent).length,
    receiptLinkedAppliedCheckpoints: [...applicationKinds.values()].filter((kind) => kind.receiptLinked).length,
    closeoutOnlyAppliedCheckpoints: [...applicationKinds.values()].filter((kind) => kind.closeoutDeclared && !kind.independent).length,
    ratedCheckpoints: ratedCheckpoints.size,
    ratedAfterApplicationCheckpoints: ratedAfterApplication.size,
    verifiedRatedCheckpoints: verifiedRatedCheckpoints.size,
    loadedToAppliedRate: rate(appliedAfterLoad.size, loadedCheckpoints.size),
    appliedToRatedRate: rate(ratedAfterApplication.size, appliedCheckpoints.size),
    applicationWithoutLoad: [...appliedCheckpoints].filter((key) => !loadedCheckpoints.has(key)).length,
    ratingWithoutApplication: [...ratedCheckpoints].filter((key) => !appliedCheckpoints.has(key)).length,
    sessionless: {
      // The ledger is the normalized source when its load FAMILY is present; hook metadata is the
      // compatibility fallback for feeds with no ledger loads at all. Summing both would count the
      // same load twice after attribution backfill. Gating on the sessionless SUBSET being
      // non-empty was wrong: a healthy backfilled ledger whose loads all carry sessionIds reports
      // zero sessionless ledger loads, which must read as 0 — not silently revert to hook counting.
      loadEvents: hasWindowLedgerLoadRows ? sessionlessLedgerLoads : sessionlessHookLoads,
      loadSource: hasWindowLedgerLoadRows ? "ledger" : "hook-fallback",
      applicationEvents: windowLedgerFunnelEvents.filter((event) => event.eventKind === "application" && !event.sessionId).length,
      // Raw and ledger ratings are unioned (deduped by session+skill+timestamp) rather than
      // eclipsing one another, so this counts sessionless rows from BOTH families exactly once.
      ratingEvents: sessionlessUnionRatings
    }
  };
  if (lifecycleCoverage.status === "insufficient-data") {
    missingSignals.push({
      section: "lifecycleCoverage",
      signal: "session-scoped load/application/outcome evidence",
      reason: "no session-exact skill lifecycle checkpoints were observed inside the window"
    });
  }

  // ---- 3. Offer funnel -------------------------------------------------------------------------
  const ledgerOfferEvents = windowLedgerFunnelEvents.filter(isSkillOfferAttributionEvent);
  // Both feeders are counted, never gated against each other: a global "the ledger has at least
  // one offer row" switch destroyed every sessionless HOOK offer the moment the ledger carried a
  // single mirrored row — which it has since the 2026-07-11 offer-mirroring change. Overlap is
  // handled by naming the source rather than by summing.
  const sessionlessOffers = {
    ledger: ledgerOfferEvents.filter((event) => !event.sessionId).length,
    hookFallback: windowHookEvents
      .filter((event) => !event.sessionId && (event.eventName === "SessionStart" || event.eventName === "UserPromptSubmit"))
      .reduce((total, event) => total + hintsFromMetadata(event.metadata).length, 0)
  };
  const sessionlessOfferEvidence = sessionlessOffers.ledger + sessionlessOffers.hookFallback;
  const funnelByPair = new Map<string, AdoptionFunnelRow>();
  const skillOffered = new Map<string, { hint: PersistedHint; offered: number; loaded: number; ignored: number; undecided: number }>();
  for (const session of sessions.values()) {
    if (!session.sessionId) continue;
    const pairKey = `${session.actorId}\0${session.surface}`;
    let row = funnelByPair.get(pairKey);
    if (!row) {
      row = { actorId: session.actorId, surface: session.surface, offered: 0, loaded: 0, ignored: 0, undecided: 0, acceptanceRate: null };
      funnelByPair.set(pairKey, row);
    }
    for (const hint of session.hints.values()) {
      row.offered += 1;
      const tally = skillOffered.get(hint.slug) ?? { hint, offered: 0, loaded: 0, ignored: 0, undecided: 0 };
      tally.offered += 1;
      // SKR-18: the slug branch exists for hints that carry no skillId, and it must not let a
      // bench-reported load answer a production offer (or the reverse). Provenance has to agree.
      const hintProvenance = skillNameProvenance({ name: hint.name, slug: hint.slug });
      const slugLoaded = (slug: string) => session.loadedSlugs.get(slug) === hintProvenance;
      const isLoaded = (hint.skillId !== undefined && session.loadedSkillIds.has(hint.skillId)) ||
        slugLoaded(hint.slug) ||
        slugLoaded(slugifySkillName(hint.name));
      if (isLoaded) {
        row.loaded += 1;
        tally.loaded += 1;
      } else if (session.hasCloseout && session.reportedLoads) {
        // Only a closed-out session that REPORTED loads may score an ignore (mirrors
        // host-integration.persistSkillHintOutcomes) — otherwise the offer is still undecided.
        row.ignored += 1;
        tally.ignored += 1;
      } else {
        row.undecided += 1;
        tally.undecided += 1;
      }
      skillOffered.set(hint.slug, tally);
    }
  }
  const funnelRows = [...funnelByPair.values()]
    .map((row) => ({ ...row, acceptanceRate: rate(row.loaded, row.offered) }))
    .sort((left, right) => right.offered - left.offered || String(left.actorId).localeCompare(String(right.actorId)) || left.surface.localeCompare(right.surface));
  const funnelTotal: AdoptionFunnelRow = funnelRows.reduce(
    (total, row) => ({
      ...total,
      offered: total.offered + row.offered,
      loaded: total.loaded + row.loaded,
      ignored: total.ignored + row.ignored,
      undecided: total.undecided + row.undecided
    }),
    { actorId: "total", surface: "all", offered: 0, loaded: 0, ignored: 0, undecided: 0, acceptanceRate: null } as AdoptionFunnelRow
  );
  funnelTotal.acceptanceRate = rate(funnelTotal.loaded, funnelTotal.offered);
  const funnelStatus: AdoptionStatus = funnelTotal.offered > 0 ? "scored" : "insufficient-data";
  if (funnelStatus === "insufficient-data") {
    missingSignals.push({
      section: "funnel",
      signal: "skill_attribution_events.offer or hook_events.metadata.skillHints",
      reason: sessionlessOfferEvidence > 0
        ? `${sessionlessOffers.ledger} ledger and ${sessionlessOffers.hookFallback} hook offer checkpoint(s) were observed without sessionId and excluded from conversion math`
        : hasLedgerAttributionInput
          ? "no session-scoped ledger offer events or fallback skill hints were observed inside the window"
          : "no ledger offer events were provided and no session-scoped fallback skill hints were observed inside the window"
    });
  }

  // ---- 4. Outcome coverage per surface ----------------------------------------------------------
  const loadedBySurface = new Map<string, Set<UUID>>();
  const unresolvedSlugs = new Set<string>();
  const addLoadedSkill = (surface: string, skillId: UUID): void => {
    // SKR-5: a bench-fixture load reaches here by skillId through the attribution ledger, where no
    // name is carried; the id set built above is the only discriminator that catches it.
    if (benchSkillIds.has(skillId)) return;
    const set = loadedBySurface.get(surface) ?? new Set<UUID>();
    set.add(skillId);
    loadedBySurface.set(surface, set);
  };
  for (const session of sessions.values()) {
    for (const skillId of session.loadedSkillIds) addLoadedSkill(session.surface, skillId);
    for (const [slug, provenance] of session.loadedSlugs) {
      const resolved = resolveReportedSkillName({ slug, provenance });
      if (!resolved) {
        unresolvedSlugs.add(slug);
        continue;
      }
      addLoadedSkill(session.surface, resolved.skillId);
    }
  }
  // Session → surfaces from ALL in-scope events (attribution may reach outside the rating window).
  const sessionSurfaces = new Map<UUID, Set<string>>();
  for (const [sessionId, principals] of sessionPrincipals) {
    const set = sessionSurfaces.get(sessionId) ?? new Set<string>();
    for (const principal of principals.values()) set.add(principal.surface);
    sessionSurfaces.set(sessionId, set);
  }
  const surfacesForLedgerOutcome = (event: SkillAttributionEvent): Set<string> => {
    const direct = attributionSurface(event);
    if (direct) return new Set([direct]);
    return event.sessionId !== undefined ? (sessionSurfaces.get(event.sessionId) ?? new Set<string>()) : new Set<string>();
  };
  const ratedBySurface = new Map<string, Set<UUID>>();
  const addRatedSkill = (surface: string, skillId: UUID): void => {
    if (benchSkillIds.has(skillId)) return;
    const set = ratedBySurface.get(surface) ?? new Set<UUID>();
    set.add(skillId);
    ratedBySurface.set(surface, set);
  };
  const outcomeMix: AdoptionOutcomeMix = { helped: 0, neutral: 0, misled: 0, stale: 0 };
  const outcomeSessions = new Set<UUID>();
  const ratingOutcomeTallies = new Map<UUID, { outcomes: AdoptionOutcomeMix; lastOutcomeAt?: string }>();
  let unattributedOutcomeEvents = 0;
  // ONE pass over the deduped union above — neither family eclipses the other, so a legacy
  // standalone verified_outcome and an unrelated raw rating both reach the mix. Surface
  // resolution stays family-specific: a ledger row may name its surface directly, a raw row can
  // only be placed through its session.
  for (const observation of outcomeObservations) {
    outcomeMix[observation.outcome] += 1;
    if (observation.sessionId !== undefined) outcomeSessions.add(observation.sessionId);
    const tally = ratingOutcomeTallies.get(observation.skillId) ?? { outcomes: { helped: 0, neutral: 0, misled: 0, stale: 0 } };
    tally.outcomes[observation.outcome] += 1;
    if (!tally.lastOutcomeAt || Date.parse(observation.occurredAt) >= Date.parse(tally.lastOutcomeAt)) {
      tally.lastOutcomeAt = observation.occurredAt;
    }
    ratingOutcomeTallies.set(observation.skillId, tally);
    const surfaces = observation.ledgerEvent
      ? surfacesForLedgerOutcome(observation.ledgerEvent)
      : (observation.sessionId !== undefined ? sessionSurfaces.get(observation.sessionId) : undefined);
    if (!surfaces || surfaces.size === 0) {
      unattributedOutcomeEvents += 1;
      continue;
    }
    for (const surface of surfaces) addRatedSkill(surface, observation.skillId);
  }
  const coverageRows: AdoptionSurfaceCoverage[] = [...loadedBySurface.entries()]
    .map(([surface, loadedSet]) => {
      const ratedSet = ratedBySurface.get(surface) ?? new Set<UUID>();
      const ratedLoaded = [...loadedSet].filter((skillId) => ratedSet.has(skillId)).length;
      return { surface, loadedSkillCount: loadedSet.size, ratedSkillCount: ratedLoaded, coverageRate: rate(ratedLoaded, loadedSet.size) };
    })
    .sort((left, right) => right.loadedSkillCount - left.loadedSkillCount || left.surface.localeCompare(right.surface));
  const allLoaded = new Set<UUID>([...loadedBySurface.values()].flatMap((set) => [...set]));
  const allRated = new Set<UUID>([...ratedBySurface.values()].flatMap((set) => [...set]));
  const totalRatedLoaded = [...allLoaded].filter((skillId) => allRated.has(skillId)).length;
  const coverageTotal: AdoptionSurfaceCoverage = {
    surface: "total",
    loadedSkillCount: allLoaded.size,
    ratedSkillCount: totalRatedLoaded,
    coverageRate: rate(totalRatedLoaded, allLoaded.size)
  };
  const coverageStatus: AdoptionStatus = allLoaded.size > 0 ? "scored" : "insufficient-data";
  if (coverageStatus === "insufficient-data") {
    missingSignals.push({
      section: "outcomeCoverage",
      signal: "skill_attribution_events.load/application or hook_events.metadata.loadedSkillNames|loadedSkillSources",
      reason: hasLedgerAttributionInput
        ? "no resolvable ledger load/application events or fallback loaded skill metadata inside the window"
        : "no resolvable skill loads inside the window"
    });
  }
  // ---- 3. Closeout compliance -------------------------------------------------------------------
  const windowNoSkill = input.noSkillCloseouts.filter((row) => withinWindow(row.createdAt, windowStartMs));
  const noSkillSessionKey = (actorId: UUID, sessionId: UUID): string => `${actorId}\0${sessionId}`;
  const noSkillSessions = new Set(
    windowNoSkill.flatMap((row) => row.sessionId
      ? [noSkillSessionKey(row.actorId, row.sessionId)]
      : [])
  );
  const sessionlessNoSkillCloseouts = windowNoSkill.filter((row) => !row.sessionId).length;
  let eligibleSessions = 0;
  let compliantViaOutcome = 0;
  let compliantViaNoSkill = 0;
  let compliantSessions = 0;
  let sessionlessEligible = 0;
  for (const session of sessions.values()) {
    if (!session.hasStop || (session.loadedSlugs.size === 0 && session.loadedSkillIds.size === 0)) continue;
    if (!session.sessionId) {
      // Same quarantine the funnel and the lifecycle apply: sessionless evidence is counted and
      // reported, never admitted to a conversion denominator it structurally cannot clear.
      sessionlessEligible += 1;
      continue;
    }
    eligibleSessions += 1;
    const viaOutcome = outcomeSessions.has(session.sessionId);
    const viaNoSkill = noSkillSessions.has(noSkillSessionKey(session.actorId, session.sessionId));
    if (viaOutcome) compliantViaOutcome += 1;
    if (viaNoSkill) compliantViaNoSkill += 1;
    if (viaOutcome || viaNoSkill) compliantSessions += 1;
  }
  const closeoutCompliance: AdoptionCloseoutCompliance = {
    status: eligibleSessions > 0 ? "scored" : "insufficient-data",
    eligibleSessions,
    compliantSessions,
    compliantViaOutcome,
    compliantViaNoSkill,
    complianceRate: rate(compliantSessions, eligibleSessions),
    sessionlessEligible,
    sessionlessNoSkillCloseouts,
    attribution: { outcome: "session-exact", noSkill: "session-exact" }
  };
  if (sessionlessNoSkillCloseouts > 0) {
    missingSignals.push({
      section: "closeoutCompliance",
      signal: "hub_evaluate_skill_forge receipt.session_id",
      reason: `${sessionlessNoSkillCloseouts} explicit no-skill closeout(s) carried no sessionId and were excluded from compliance math`
    });
  }
  if (closeoutCompliance.status === "insufficient-data") {
    missingSignals.push({
      section: "closeoutCompliance",
      signal: "Stop hook events with loaded skills",
      reason: sessionlessEligible > 0
        ? `${sessionlessEligible} closed-out session(s) with loaded skills carried no sessionId and were excluded from compliance math`
        : "no sessions ended with loaded skills inside the window"
    });
  }

  // ---- 4. Forge activity: update vs create -------------------------------------------------------
  const actionBreakdown = Object.fromEntries(FORGE_ACTIONS.map((action) => [action, 0])) as Record<SkillForgeAction, number>;
  for (const row of input.forgeActions) {
    if (!withinWindow(row.createdAt, windowStartMs)) continue;
    const action = coerceForgeAction(row.action);
    if (action) actionBreakdown[action] += 1;
  }
  // Creates are counted from the candidates table (durable on both surfaces); update proposals may
  // also land as candidate rows, so only candidates WITHOUT update-* evidence count as creates.
  const newCandidateCount = scopedCandidates.filter((candidate) => {
    if (!withinWindow(candidate.createdAt, windowStartMs)) return false;
    const action = candidateEvidenceAction(candidate);
    return action === undefined || (!UPDATE_ACTIONS.has(action) && action !== "record-no-skill");
  }).length;
  const updateActions = actionBreakdown["update-loaded-skill"] + actionBreakdown["update-existing-skill"] + actionBreakdown["add-support-file"];
  const createActions = newCandidateCount;
  const forgeActivity: AdoptionForgeActivity = {
    status: updateActions + createActions > 0 ? "scored" : "insufficient-data",
    basis: input.forgeBasis,
    actionBreakdown,
    newCandidateCount,
    updateActions,
    createActions,
    updateVsCreateRatio: rate(updateActions, updateActions + createActions),
    recordNoSkillCount: actionBreakdown["record-no-skill"]
  };
  if (forgeActivity.status === "insufficient-data") {
    missingSignals.push({
      section: "forgeActivity",
      signal: "forge actions or new candidates",
      reason: "no forge activity inside the window"
    });
  }

  // ---- 5. Leaderboards ----------------------------------------------------------------------------
  const mostIgnored: AdoptionIgnoredEntry[] = [...skillOffered.values()]
    .filter((tally) => tally.offered >= SKILL_ADOPTION_MIN_OFFERS_FOR_LEADERBOARD)
    // SKR-5: a hint carries name+slug but no metadata, so both discriminators are needed — the id
    // set for a hint that resolved to a known bench skill, the prefix for one that did not.
    .filter((tally) =>
      includeBench ||
      !(
        isBenchSkillRecord({ name: tally.hint.name, slug: tally.hint.slug }) ||
        (tally.hint.skillId !== undefined && benchSkillIds.has(tally.hint.skillId))
      )
    )
    .map((tally) => {
      const resolved = tally.hint.skillId ?? resolveReportedSkillName({
        slug: tally.hint.slug,
        provenance: skillNameProvenance({ name: tally.hint.name, slug: tally.hint.slug })
      })?.skillId;
      return {
        skillId: resolved,
        slug: tally.hint.slug,
        name: tally.hint.name,
        offered: tally.offered,
        loaded: tally.loaded,
        ignored: tally.ignored,
        undecided: tally.undecided,
        ignoreRate: round4(tally.ignored / tally.offered),
        cumulative: skillHintOfferStats(resolved !== undefined ? usageBySkillId.get(resolved) : undefined)
      };
    })
    .filter((entry) => entry.ignoreRate > 0)
    .sort((left, right) => right.ignoreRate - left.ignoreRate || right.offered - left.offered || left.name.localeCompare(right.name))
    .slice(0, topN);

  const nowIso = new Date(nowMs).toISOString();
  const bestHelped: AdoptionHelpedEntry[] = ratingOutcomeTallies.size > 0
    ? [...ratingOutcomeTallies.entries()]
        .filter(([, tally]) => tally.outcomes.helped + tally.outcomes.neutral + tally.outcomes.misled + tally.outcomes.stale > 0)
        .map(([skillId, tally]) => {
          const usage = usageBySkillId.get(skillId);
          const resolved = skillById.get(skillId) ?? (usage ? { skillId, name: usage.name } : undefined);
          const scoreRecord = { ...(usage ?? {}), outcomes: tally.outcomes, lastOutcomeAt: tally.lastOutcomeAt } as SkillUsageRecord;
          return {
            skillId,
            name: resolved?.name ?? skillId,
            effectivenessScore: round4(effectivenessScore(scoreRecord, options.tuning, { now: nowIso })),
            outcomes: tally.outcomes,
            lastOutcomeAt: tally.lastOutcomeAt
          };
        })
        .sort((left, right) => right.effectivenessScore - left.effectivenessScore || left.name.localeCompare(right.name))
        .slice(0, topN)
    : scopedUsage
        .filter((usage) => {
          const outcomes = usage.outcomes ?? { helped: 0, neutral: 0, misled: 0, stale: 0 };
          const outcomeTotal = outcomes.helped + outcomes.neutral + outcomes.misled + outcomes.stale;
          if (outcomeTotal === 0) return false;
          // Windowed activity: rated or used inside the window — a dusty high score is not "adoption".
          return withinWindow(usage.lastOutcomeAt, windowStartMs) || withinWindow(usage.lastUsedAt, windowStartMs);
        })
        .map((usage) => ({
          skillId: usage.skillId,
          name: usage.name,
          effectivenessScore: round4(effectivenessScore(usage, options.tuning, { now: nowIso })),
          outcomes: { helped: 0, neutral: 0, misled: 0, stale: 0, ...(usage.outcomes ?? {}) },
          lastOutcomeAt: usage.lastOutcomeAt
        }))
        .sort((left, right) => right.effectivenessScore - left.effectivenessScore || left.name.localeCompare(right.name))
        .slice(0, topN);

  // ---- 6. Window coverage --------------------------------------------------------------------------
  const oldestHookMs = parseMs(hookCoverage.oldestConsideredAt);
  const oldestAttributionMs = parseMs(attributionCoverage.oldestConsideredAt);
  const coverageNotes: string[] = [];
  if (attributionCoverage.truncated && oldestAttributionMs !== null && oldestAttributionMs > windowStartMs) {
    coverageNotes.push(`skill_attribution_events hit the ${attributionCoverage.cap}-row cap; the effective window starts ${attributionCoverage.oldestConsideredAt}, not ${windowStart} — older in-window ledger activity is not counted`);
  }
  if (hookCoverage.truncated && oldestHookMs !== null && oldestHookMs > windowStartMs) {
    coverageNotes.push(`hook_events hit the ${hookCoverage.cap}-row cap; the effective window starts ${hookCoverage.oldestConsideredAt}, not ${windowStart} — older in-window fallback activity is not counted`);
  }
  const windowCoverage: AdoptionWindowCoverage = {
    source: input.source,
    forgeBasis: input.forgeBasis,
    truncated: attributionCoverage.truncated || hookCoverage.truncated || outcomeCoverage_.truncated || receiptCoverage.truncated,
    hookEvents: hookCoverage,
    skillAttributionEvents: attributionCoverage,
    skillOutcomeEvents: outcomeCoverage_,
    receipts: receiptCoverage,
    note: coverageNotes.length > 0 ? coverageNotes.join("; ") : undefined
  };

  // ---- 6b. Caveats and the EFFECTIVE window ----------------------------------------------------
  // `feedsFunnel` is the discriminator that keeps this honest in both directions: only the two
  // families the offered→loaded funnel is computed from may shorten the headline window, but EVERY
  // capped family still produces a caveat, so a capped outcome or receipt feeder is visible without
  // silently narrowing a rate it does not feed.
  const coverageFamilies: Array<{ table: string; coverage: AdoptionFamilyCoverage; feedsFunnel: boolean }> = [
    { table: "hook_events", coverage: hookCoverage, feedsFunnel: true },
    { table: "skill_attribution_events", coverage: attributionCoverage, feedsFunnel: true },
    { table: "skill_outcome_events", coverage: outcomeCoverage_, feedsFunnel: false },
    { table: "tool_call_receipts", coverage: receiptCoverage, feedsFunnel: false }
  ];
  const caveats: AdoptionCaveat[] = [];
  let effectiveWindowStartMs = windowStartMs;
  for (const family of coverageFamilies) {
    const oldestMs = parseMs(family.coverage.oldestConsideredAt);
    if (!family.coverage.truncated || oldestMs === null || oldestMs <= windowStartMs) continue;
    const familyWindowDays = round1((nowMs - oldestMs) / MS_PER_DAY);
    if (family.feedsFunnel) effectiveWindowStartMs = Math.max(effectiveWindowStartMs, oldestMs);
    caveats.push({
      kind: "input-capped",
      subject: family.table,
      cap: family.coverage.cap,
      effectiveWindowStart: family.coverage.oldestConsideredAt,
      effectiveWindowDays: familyWindowDays,
      message: `${family.table} hit the ${family.coverage.cap}-row cap: its evidence starts ${family.coverage.oldestConsideredAt} — ${familyWindowDays} d, not the requested ${windowDays} d`
    });
  }
  const effectiveWindowStart = new Date(effectiveWindowStartMs).toISOString();
  const effectiveWindowDays = round1((nowMs - effectiveWindowStartMs) / MS_PER_DAY);
  if (input.hydration?.degraded) {
    const reason = input.hydration.reason ?? "refresh_degraded";
    const tables = [...new Set(input.hydration.tables ?? [])].sort();
    // Unshifted, not pushed: a degraded snapshot invalidates the numbers more broadly than any
    // single cap, so it is the first thing a surface prints.
    caveats.unshift({
      kind: "hydration-degraded",
      subject: reason,
      message: `hub hydration is degraded (${reason})${tables.length > 0 ? `: ${tables.join(", ")}` : ""} — every count below is a floor, not a measurement`
    });
  }

  return {
    version: SKILL_ADOPTION_VERSION,
    scope,
    computedAt: nowIso,
    windowDays,
    windowStart,
    requestedWindowDays: windowDays,
    effectiveWindowStart,
    effectiveWindowDays,
    caveats,
    source: input.source,
    funnel: {
      status: funnelStatus,
      total: funnelTotal,
      byActorSurface: funnelRows.slice(0, SKILL_ADOPTION_FUNNEL_ROW_CAP),
      truncatedRows: Math.max(0, funnelRows.length - SKILL_ADOPTION_FUNNEL_ROW_CAP),
      sessionlessOffers
    },
    deliverySurvival,
    lifecycleCoverage,
    observedCloseoutEvidence,
    outcomeCoverage: {
      status: coverageStatus,
      bySurface: coverageRows,
      total: coverageTotal,
      outcomeMix,
      unattributedOutcomeEvents,
      unresolvedLoadedSlugs: unresolvedSlugs.size,
      discardedRawOutcomeEvents,
      discardedLedgerOutcomeEvents
    },
    closeoutCompliance,
    forgeActivity,
    reuseAfterChange,
    leaderboards: { mostIgnored, bestHelped },
    windowCoverage,
    missingSignals
  };
}

/** Store-snapshot wrapper (the CLI verb's feeder). Throws on unknown workspace/project, mirroring
 * computeHubHealth's requireScope. Forge basis is candidate-evidence: candidate rows carry the
 * evidence action; explicit no-skill closeouts come from hub_evaluate_skill_forge receipts. */
export function computeSkillAdoptionFromDataset(
  dataset: HubDataset,
  scope: SkillAdoptionScope,
  options: SkillAdoptionOptions = {}
): SkillAdoptionReadout {
  if (!dataset) throw new Error("computeSkillAdoption: dataset is required");
  if (!scope.workspaceId) throw new Error("computeSkillAdoption: scope.workspaceId is required");
  const workspace = dataset.workspaces.find((item) => item.id === scope.workspaceId);
  if (!workspace) throw new Error(`computeSkillAdoption: workspace not found: ${scope.workspaceId}`);
  if (scope.projectId) {
    const project = dataset.projects.find((item) => item.id === scope.projectId && item.workspaceId === scope.workspaceId);
    if (!project) throw new Error(`computeSkillAdoption: project not found in workspace: ${scope.projectId}`);
  }
  const scopedCandidates = inScope(dataset.skills, scope);
  const forgeActions: AdoptionForgeActionRow[] = [];
  for (const candidate of scopedCandidates) {
    const action = candidateEvidenceAction(candidate);
    if (action) forgeActions.push({ action, createdAt: candidate.createdAt });
  }
  const noSkillCloseouts: AdoptionNoSkillCloseoutRow[] = inScope(dataset.receipts, scope)
    .filter((receipt) => receipt.toolName === "hub_evaluate_skill_forge" && Boolean(receipt.metadata?.noSkillReason))
    .map((receipt) => ({ actorId: receipt.actorId, sessionId: receipt.sessionId, createdAt: receipt.startedAt }));
  // The RESOLVED hydration ceilings, not the defaults: `hook_events`, `skill_outcome_events` and
  // `tool_call_receipts` are hydrated through `selectRecentEventRows` (supabase-store.ts, limit
  // `refreshEventWindow()`), `skill_attribution_events` through `selectWindowedRowsIfTableExists`
  // with `limit: refreshRowWindow()` (supabase/refresh.ts). Both are env-overridable, and a cap
  // larger than the rows the snapshot could possibly hold makes `considered >= cap` unreachable —
  // i.e. a genuinely truncated feeder reports untruncated and the caveat never fires.
  const snapshotEventCap = refreshEventWindow();
  const snapshotAttributionCap = refreshRowWindow();
  // Hydration health travels with the dataset itself (a WeakMap the store stamps), so the readout
  // can say "these rows arrived degraded" without any caller remembering to pass it in — which is
  // how a live `refresh_degraded` snapshot came to be rendered as a clean number.
  const diagnostics = getDatasetHydrationDiagnostics(dataset);
  const hydration: AdoptionHydrationStatus | undefined = diagnostics?.degraded
    ? {
        degraded: true,
        ...(diagnostics.reason ? { reason: diagnostics.reason } : {}),
        tables: diagnostics.tables.filter((table) => table.status === "degraded").map((table) => table.table),
        ...(diagnostics.degradedFacets?.length ? { facets: [...diagnostics.degradedFacets] } : {})
      }
    : undefined;
  return computeSkillAdoption(
    {
      hookEvents: dataset.hookEvents,
      skillAttributionEvents: dataset.skillAttributionEvents ?? [],
      applicationReceipts: dataset.receipts,
      usageRecords: dataset.skillUsage,
      outcomeEvents: dataset.skillOutcomeEvents,
      candidates: dataset.skills,
      resourceContributors: dataset.resourceContributors,
      resourceVersions: dataset.resourceVersions,
      forgeActions,
      noSkillCloseouts,
      source: "store-snapshot",
      forgeBasis: "candidate-evidence",
      caps: {
        hookEvents: snapshotEventCap,
        skillAttributionEvents: snapshotAttributionCap,
        skillOutcomeEvents: snapshotEventCap,
        receipts: snapshotEventCap
      },
      ...(hydration ? { hydration } : {})
    },
    scope,
    options
  );
}

/**
 * Starved-repair alarm window (wave-vq-0924, review D1/D2): a repair the gardener is waiting to
 * confirm that has gone this many days without a single rating for its skill. Seven is half the
 * gardener's 14-day outcome window, so the warning shows while the repair's window is still open.
 */
export const SKILL_RATING_DROUGHT_WINDOW_DAYS = 7;

/**
 * - `idle` — no repair awaits confirmation, so no rating is wanted and silence is healthy.
 * - `ok` — every awaiting repair older than the window got a rating for its skill in it.
 * - `drought` — at least one did not.
 * - `unknown` — the snapshot cannot answer: it arrived degraded, this runtime does not load
 *   `skill_outcome_events`, or the hydrated ratings do not reach back to the window start.
 */
export type SkillRatingDroughtStatus = "idle" | "ok" | "drought" | "unknown";

export interface SkillRatingDroughtRepair {
  skillId: UUID;
  skillName: string;
  /** When the repair's outcome window opened (the pending source's `checkedAt`). */
  repairedAt: string;
  /** The newest rating for this skill in the snapshot, of any age. */
  lastRatingAt?: string;
}

export interface SkillRatingDroughtAssessment {
  status: SkillRatingDroughtStatus;
  windowDays: number;
  since: string;
  /** In-scope repairs the gardener is waiting to confirm. */
  awaitingRepairs: number;
  /** Awaiting repairs at least `windowDays` old with no rating for their skill since `since`. */
  starvedRepairs: SkillRatingDroughtRepair[];
  /** Agent verdicts in scope since `since`: information, never a warning on its own. */
  ratingsInWindow: number;
  lastRatingAt?: string;
  coverage: {
    /** False when the runtime hydrates no outcome events (Supabase without `SERAI_SCHEMA_V2_WRITES`). */
    outcomeEventsHydrated: boolean;
    /** True when the hydrated ratings provably reach back to `since`. */
    complete: boolean;
    hydratedRatings: number;
    cap: number;
    oldestHydratedRatingAt?: string;
    /** True when bounded server counts prove the awaiting skills despite an incomplete window. */
    serverCounted?: boolean;
  };
  /** One operator-facing sentence for `drought` and `unknown`; absent otherwise. */
  message?: string;
}

function droughtScopeMatches(
  row: { workspaceId: UUID; projectId?: UUID; scope?: string },
  scope: SkillAdoptionScope
): boolean {
  if (row.workspaceId !== scope.workspaceId) return false;
  return row.scope === "global" || row.projectId === undefined || scope.projectId === undefined || row.projectId === scope.projectId;
}

function parsedMs(value: string | undefined): number | undefined {
  const at = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(at) ? at : undefined;
}

/**
 * The starved-repair alarm behind `hub skill doctor` (review D1/D2, orchestrator decision). It
 * warns only where a rating is actually wanted: a repair the gardener is waiting to confirm
 * ({@link isAwaitingRepairConfirmation}) that is at least {@link SKILL_RATING_DROUGHT_WINDOW_DAYS}
 * old and got no rating for its skill in that window. Without an awaiting repair, zero ratings is
 * the healthy state of a hub whose agents owe no ratings call, so it reports `idle`.
 *
 * It reads only rows the snapshot provably covers. `skill_improvements` hydrates in full. Ratings
 * hydrate newest-first up to a cap, so the window is covered when fewer than `cap` ratings came
 * back (all of them did) or the oldest one reaches back to `since`; otherwise it reports `unknown`
 * rather than guess. It reads no receipt or attribution window: those cover hours and days, not the
 * window. Ratings on any in-workspace candidate with the same slug count for the repaired skill.
 * Bounded server counts can prove the awaiting skills when the snapshot window is incomplete.
 * A degraded snapshot or a runtime that loads no outcome events is `unknown` too.
 */
export function assessSkillRatingDrought(input: {
  dataset: HubDataset;
  scope: SkillAdoptionScope;
  now: string;
  /** False when the runtime does not hydrate `skill_outcome_events`. */
  outcomeEventsHydrated: boolean;
  windowDays?: number;
  /** The hydration cap on `skill_outcome_events`; defaults to the resolved event window. */
  outcomeEventCap?: number;
  serverRatingCounts?: ReadonlyMap<UUID, number>;
  /**
   * The reader's skill readership. When given, a repair on a skill the reader cannot load is left
   * out entirely (not counted, not named), the same as the doctor's findings for that skill.
   */
  isSkillReadable?: (skillId: UUID) => boolean;
}): SkillRatingDroughtAssessment {
  const windowDays = input.windowDays ?? SKILL_RATING_DROUGHT_WINDOW_DAYS;
  const nowMs = parsedMs(input.now);
  if (nowMs === undefined) throw new Error(`assessSkillRatingDrought: now is not a timestamp: ${input.now}`);
  const sinceMs = nowMs - windowDays * MS_PER_DAY;
  const since = new Date(sinceMs).toISOString();
  const cap = input.outcomeEventCap ?? refreshEventWindow();

  const hydrated = input.dataset.skillOutcomeEvents;
  const hydratedTimes = hydrated
    .map((event) => parsedMs(event.recordedAt))
    .filter((at): at is number => at !== undefined);
  const oldestMs = hydratedTimes.length > 0 ? Math.min(...hydratedTimes) : undefined;
  const complete = input.outcomeEventsHydrated && (hydrated.length < cap || (oldestMs !== undefined && oldestMs <= sinceMs));
  const coverage = {
    outcomeEventsHydrated: input.outcomeEventsHydrated,
    complete,
    hydratedRatings: hydrated.length,
    cap,
    ...(oldestMs !== undefined ? { oldestHydratedRatingAt: new Date(oldestMs).toISOString() } : {})
  };

  const ratings = hydrated.filter((event) => droughtScopeMatches(event, input.scope));
  const inWindow = (event: SkillOutcomeEvent) => {
    const at = parsedMs(event.recordedAt);
    return at !== undefined && at >= sinceMs && at <= nowMs;
  };
  const newest = (events: readonly SkillOutcomeEvent[]) => {
    const times = events.map((event) => parsedMs(event.recordedAt)).filter((at): at is number => at !== undefined && at <= nowMs);
    return times.length > 0 ? new Date(Math.max(...times)).toISOString() : undefined;
  };
  const lastRatingAt = newest(ratings);
  const awaiting = awaitingRepairsFor(input);
  const siblingIds = new Map(awaiting.map((row) => [row.skillId!, skillRatingDroughtSiblingIds(input.dataset, row)]));
  const serverCounted = !complete && input.outcomeEventsHydrated && awaiting.length > 0 &&
    [...siblingIds.values()].every((ids) => ids.every((id) => {
      const count = input.serverRatingCounts?.get(id);
      return count !== undefined && Number.isSafeInteger(count) && count >= 0;
    }));
  const base = {
    windowDays,
    since,
    awaitingRepairs: awaiting.length,
    ratingsInWindow: ratings.filter(inWindow).length,
    ...(lastRatingAt ? { lastRatingAt } : {}),
    coverage: { ...coverage, ...(serverCounted ? { serverCounted: true } : {}) }
  };

  if (getDatasetHydrationDiagnostics(input.dataset)?.degraded) {
    return { status: "unknown", ...base, starvedRepairs: [], message: "skill ratings: unknown — the snapshot arrived degraded" };
  }
  if (awaiting.length === 0) return { status: "idle", ...base, starvedRepairs: [] };
  if (!input.outcomeEventsHydrated) {
    return {
      status: "unknown",
      ...base,
      starvedRepairs: [],
      message: `skill ratings: unknown — ${awaiting.length} repair(s) await confirmation, but this runtime does not load skill_outcome_events (SERAI_SCHEMA_V2_WRITES is off)`
    };
  }
  if (!complete && !serverCounted) {
    return {
      status: "unknown",
      ...base,
      starvedRepairs: [],
      message: `skill ratings: unknown — ${awaiting.length} repair(s) await confirmation, but the snapshot holds only the newest ${hydrated.length} ratings, back to ${coverage.oldestHydratedRatingAt ?? "an unreadable time"}, which does not reach the ${windowDays}-day window`
    };
  }

  const starvedRepairs: SkillRatingDroughtRepair[] = [];
  for (const row of awaiting) {
    const repairedAt = repairOpenedAt(row);
    const repairedMs = parsedMs(repairedAt);
    // A repair younger than the window has not had the window to collect ratings yet.
    if (repairedMs === undefined || repairedMs > sinceMs) continue;
    const ids = siblingIds.get(row.skillId!)!;
    const forSkill = ratings.filter((event) => ids.includes(event.skillId));
    if (serverCounted
      ? ids.some((id) => input.serverRatingCounts!.get(id)! > 0)
      : forSkill.some(inWindow)) continue;
    const skillLast = newest(forSkill);
    starvedRepairs.push({ skillId: row.skillId!, skillName: row.skillName, repairedAt, ...(skillLast ? { lastRatingAt: skillLast } : {}) });
  }
  starvedRepairs.sort((left, right) => left.repairedAt.localeCompare(right.repairedAt) || left.skillId.localeCompare(right.skillId));
  if (starvedRepairs.length === 0) return { status: "ok", ...base, starvedRepairs };
  const named = starvedRepairs.slice(0, 3).map((repair) => `${repair.skillName} (repaired ${repair.repairedAt.slice(0, 10)})`).join(", ");
  const more = starvedRepairs.length > 3 ? ` and ${starvedRepairs.length - 3} more` : "";
  return {
    status: "drought",
    ...base,
    starvedRepairs,
    message: `skill ratings: ${starvedRepairs.length} repaired skill(s) await confirmation with no rating in ${windowDays} days — ${named}${more}; the gardener cannot confirm or reopen them without ratings`
  };
}


/** In-scope repairs awaiting confirmation on skills the reader may load. */
function awaitingRepairsFor(input: {
  dataset: HubDataset;
  scope: SkillAdoptionScope;
  isSkillReadable?: (skillId: UUID) => boolean;
}): SkillImprovementRecommendation[] {
  return (input.dataset.skillImprovements ?? [])
    .filter((row) => isAwaitingRepairConfirmation(row) && droughtScopeMatches(row, input.scope))
    .filter((row) => !input.isSkillReadable || input.isSkillReadable(row.skillId!));
}

/** Only workspace siblings share the repaired skill's slug identity; never borrow a foreign row. */
function skillRatingDroughtSiblingIds(dataset: HubDataset, row: SkillImprovementRecommendation): UUID[] {
  const skill = dataset.skills.find((candidate) => candidate.id === row.skillId && candidate.workspaceId === row.workspaceId);
  const slug = slugifySkillName(skill?.name ?? row.skillName);
  return [...new Set([row.skillId!, ...dataset.skills
    .filter((candidate) => candidate.workspaceId === row.workspaceId && slugifySkillName(candidate.name) === slug)
    .map((candidate) => candidate.id)])];
}

/** The receipt attests to the verdict rather than the moving window-start clock. */
export function skillRatingDroughtDigest(assessment: SkillRatingDroughtAssessment) {
  return {
    status: assessment.status,
    awaitingRepairs: assessment.awaitingRepairs,
    starvedRepairs: assessment.starvedRepairs.map((repair) => repair.skillId),
    ratingsInWindow: assessment.ratingsInWindow,
    lastRatingAt: assessment.lastRatingAt ?? null
  };
}

/** Optional server counts are needed only for an otherwise healthy, truncated rating window. */
export async function assessSkillRatingDroughtWithStoreCounts(
  input: Parameters<typeof assessSkillRatingDrought>[0] & { store: SkillRatingDroughtCountRead }
): Promise<SkillRatingDroughtAssessment> {
  const assessment = assessSkillRatingDrought(input);
  if (assessment.status !== "unknown" || !assessment.coverage.outcomeEventsHydrated ||
      assessment.coverage.complete || getDatasetHydrationDiagnostics(input.dataset)?.degraded ||
      !input.store.countSkillRatingsSince) return assessment;
  const skillIds = [...new Set(awaitingRepairsFor(input)
    .flatMap((row) => skillRatingDroughtSiblingIds(input.dataset, row)))];
  if (skillIds.length > 20) return assessment;
  try {
    const serverRatingCounts = await input.store.countSkillRatingsSince({
      workspaceId: input.scope.workspaceId, skillIds, since: assessment.since
    });
    return assessSkillRatingDrought({ ...input, serverRatingCounts });
  } catch {
    // An unavailable read preserves unknown; it is never evidence of zero ratings.
    return assessment;
  }
}
