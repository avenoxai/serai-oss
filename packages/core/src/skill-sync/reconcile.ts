import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { resolveActorAccess } from "../access.js";
import { redactSecretsForEmbedding } from "../encryption.js";
import { createReceipt, sha256 } from "../receipt.js";
import { agentSkillProposalEmbeddingText } from "../self-service.js";
import { ensureSkillBodyBaselineVersion, skillBodyVersionsFromDataset } from "../skill-body-versions.js";
import { skillImprovementWorkItemId, type SkillImprovementWorkItemRecommendation } from "../skill-gardener.js";
import { evaluateSkillTrust, type SkillTrustDecision, type SkillTrustSourceTier } from "../skill-trust.js";
import { reservedSkillSlugRefusal } from "../skills-merge.js";
import { renderSkillMarkdown, slugifySkillName } from "../skills.js";
import { skillContentDigest } from "./content-digest.js";
import type { ImportedSkillCandidate } from "../import-normalize.js";
import type { HubStore } from "../store.js";
import type { AppendResourceVersionOptions } from "../contracts/kernel-ledgers.js";
import type { StoreSchemaCompatibilityReport } from "../contracts/backend-capabilities.js";
import type {
  HubDataset,
  SkillCandidate,
  SkillDraftManifest,
  SkillDraftManifestLineage,
  SkillPackageValidationFinding,
  SkillStatus,
  SkillSyncState,
  ToolCallReceipt,
  UUID
} from "../types.js";

/**
 * THE reconciler (autoskill-0912 W1, DESIGN §3.3 + §12 N1-N6/N10).
 *
 * Two planners shipped before this one and disagreed: `planSkillSync` (push side, six verdicts)
 * and `planSkillPull` (pull side, four verdicts). Neither carried a per-install base, a trust gate
 * on the hub write, a no-op suppression, or an escalation that is a work item instead of a wedge.
 * This module is the single decision table both sides are meant to converge on; the two legacy
 * planners stay exported and green for one release (their ~4,900 lines of pinned tests are a
 * contract) and are marked `@deprecated` in `skill-sync.ts` / `skill-pull.ts`.
 *
 * What is only here, and deliberately not back-ported into the legacy planners:
 *  - the per-install ledger key (`reconcileLedgerId`) — N6/A1;
 *  - the trust gate + secret preflight on every hub write, refusal ⇒ `escalate` — N10/A2;
 *  - the `resource_versions` row appended for every accepted body — N1;
 *  - no-op suppression and same-actor coalescing above both writers — S8;
 *  - the per-root escalation ceiling — S8.
 *
 * Purity: `planReconcile` reads a `HubDataset` and returns a plan; it performs no writes and no
 * IO. `applyReconcile` is the only half that touches the store or the filesystem seam.
 */

/**
 * Lifecycle states whose skills may be written to a local agent root. Identical to the set
 * `skill-pull.ts` has enforced since it shipped; that module now imports it from here so the
 * "may this body reach a disk" rule has exactly one definition.
 */
export const MATERIALIZABLE_SKILL_STATUSES: readonly SkillStatus[] = ["active", "approved"];

/** Open escalations per root before `converge-hub` is suspended for that root (S8). */
export const RECONCILE_ESCALATION_CEILING = 5;

/** Window in which a second `converge-hub` by the same actor coalesces into the first (S8). */
export const RECONCILE_COALESCE_WINDOW_MS = 60_000;

/**
 * Line ceiling for the `wouldMerge` probe. Above it the probe reports `false` ("cannot prove a
 * clean merge") rather than running an O(n*m) table over an arbitrarily large body. This is a
 * counter for the escalation record, never a merge — nothing downstream writes its result.
 */
export const RECONCILE_MERGE_PROBE_MAX_LINES = 1200;

export type ReconcileVerdict =
  | "noop"
  | "converge-local"
  | "converge-hub"
  | "escalate"
  | "materialize"
  | "deleted-locally"
  | "import-proposal";

/** Which slugs this root opted into planting. Default `"none"`: never plant unless asked. */
export type ReconcileMaterializeScope = "none" | "all" | { slugs: readonly string[] };

/**
 * Whether local bytes may be pushed back to the hub at all.
 *  - `"self-originated"` (default): only when the hub row records this exact (surface, root) as
 *    the source it last synced from — the existing anti-oscillation rule;
 *  - `"all"`: any root may contribute;
 *  - `"none"`: never; the verdict still reads `converge-hub` but `autoApply` is false and the item
 *    lands in `queued`, so a dry run states the direction honestly.
 */
export type ReconcileAcceptLocal = "self-originated" | "all" | "none";

export interface ReconcilePlanItem {
  verdict: ReconcileVerdict;
  slug: string;
  name: string;
  surface: string;
  /** The skill's own directory (the ledger row's `root_path`), not the surface root. */
  rootPath: string;
  sourcePath: string;
  /**
   * The digest this pass settles the ledger on: the digest of the body actually written
   * (`converge-local`/`materialize`) or accepted (`converge-hub`), computed ONCE from those exact
   * bytes. The `refresh-local` ledger-sha defect (docs/AUDIT_FINDINGS_2026-06-27.md M2) cannot
   * recur here because no branch may set this from a body it did not settle on.
   */
  baseSha: string;
  localSha?: string;
  hubSha?: string;
  hubSkillId?: UUID;
  hubRevision?: number;
  ledger?: SkillSyncState;
  /** The row id this verdict will write (existing row id, else the per-install key). */
  ledgerId: UUID;
  /** The install whose base this is; `undefined` degrades the key to today's tuple (N6). */
  installId?: string;
  autoApply: boolean;
  reason: string;
  localBody?: string;
  hubBody?: string;
  candidate?: ImportedSkillCandidate;
  findings: SkillPackageValidationFinding[];
  trust?: SkillTrustDecision;
  secretFinding?: SkillPackageValidationFinding;
  /**
   * `escalate` only: would a line-level three-way merge of (base, local, hub) apply cleanly?
   * `null` means UNKNOWN — the base body could not be resolved, so the question was never asked.
   * A hard `false` there would have been a lie the first reviewer caught: it reads as "this
   * conflict needs a human" when the truth is "nobody looked".
   */
  wouldMerge?: boolean | null;
  /** `converge-local` only: the approved revision whose body is the write target (N3). */
  approvedVersionId?: UUID;
}

export interface ReconcileEscalationState {
  /** Open (`status: "conflict"`) ledger rows under this root before the pass. */
  count: number;
  oldestAt?: string;
  ceiling: number;
  /** True once `count >= ceiling`: `converge-hub` is suspended for this root. */
  suspended: boolean;
}

export interface ReconcilePlan {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: string;
  /** The surface root the pass was scoped to (e.g. `~/.agents/skills`). */
  rootPath: string;
  installId?: string;
  now: string;
  items: ReconcilePlanItem[];
  escalated: ReconcileEscalationState;
  summary: {
    total: number;
    noop: number;
    convergeLocal: number;
    convergeHub: number;
    escalate: number;
    materialize: number;
    deletedLocally: number;
    importProposal: number;
    autoApply: number;
  };
}

export interface ReconcileWrite {
  slug: string;
  surface: string;
  sourcePath: string;
  rootPath: string;
  body: string;
  contentSha: string;
  verdict: "converge-local" | "materialize";
}

export interface ReconcileIo {
  /**
   * Filesystem seam. Absent ⇒ the writes are returned as instructions only (the CLI owns the
   * atomic tmp+rename writer), exactly as `applySkillSyncPlan` returns `refreshLocal`.
   */
  writeSkillFile?: (write: ReconcileWrite) => void;
}

export interface ReconcileResult {
  ledger: SkillSyncState[];
  writes: ReconcileWrite[];
  convergedHub: Array<{
    slug: string;
    hubSkillId: UUID;
    hubRevision: number;
    contentSha: string;
    coalesced: boolean;
    versionId?: UUID;
  }>;
  escalations: Array<{
    slug: string;
    hubSkillId?: UUID;
    workItemId?: UUID;
    localSha?: string;
    hubRevision?: number;
    wouldMerge: boolean | null;
    reason: string;
  }>;
  imports: Array<{ slug: string; decision: string; reason: string; candidate?: SkillCandidate }>;
  retired: Array<{ slug: string; surface: string; rootPath: string }>;
  receipts: ToolCallReceipt[];
  queued: ReconcilePlanItem[];
  noop: ReconcilePlanItem[];
}

/**
 * The ledger row identity: one row per (workspace, project, surface, rootPath, slug).
 *
 * Exported because `skill-save.ts` writes ledger rows for an authored save and MUST land on the
 * same row the reconciler later reads — a second copy of the formula is a silent divergence
 * waiting to happen, not a duplicate constant.
 */
export function skillSyncLedgerId(input: {
  workspaceId: UUID;
  projectId?: UUID;
  surface: string;
  rootPath: string;
  slug: string;
}): UUID {
  return `sync_${sha256(`${input.workspaceId}:${input.projectId ?? "global"}:${input.surface}:${input.rootPath}:${input.slug}`).slice(0, 24)}`;
}

/**
 * The per-install ledger key (A1/N6).
 *
 * With an `installId` the row is keyed to this machine's enrollment, so two installs syncing the
 * same slug from the same path no longer overwrite one another's base. WITHOUT one the key
 * degrades to `skillSyncLedgerId` — byte-for-byte today's tuple, so no previously-synced skill is
 * orphaned — and two anonymous installs keep sharing a row. That shared row is the A1 bug and it
 * is deliberately NOT papered over with a placeholder install id, which would merge two installs
 * under one fake identity instead of leaving the gap visible.
 *
 * Note the id is only minted for rows this pass CREATES. An existing row keeps its own id, so a
 * ledger written by the legacy planners keeps working; separating two installs that already share
 * a row needs the `enrollment_id` column and index (W1-B), not a new id here.
 */
export function reconcileLedgerId(input: {
  workspaceId: UUID;
  projectId?: UUID;
  installId?: string;
  surface: string;
  rootPath: string;
  slug: string;
}): UUID {
  if (!input.installId) return skillSyncLedgerId(input);
  return `sync_${sha256(`${input.workspaceId}:${input.projectId ?? "global"}:${input.installId}:${input.surface}:${input.rootPath}:${input.slug}`).slice(0, 24)}`;
}

/**
 * Finding-only secret preflight — the pure twin of the CLI's `secretFinding`
 * (`apps/cli/src/sync-skills.ts`). The CLI copy stays where it is (it is part of the preflight
 * that runs before remote embedding); this one exists because the trust gate on `converge-hub`
 * runs inside core, where the CLI helper is unreachable. It never mutates and never vaults:
 * a hit means "do not push these bytes", which the reconciler turns into `escalate`.
 */
export function skillSecretPreflightFinding(input: {
  name: string;
  description?: string;
  triggerReason?: string;
  body: string;
  metadata?: Record<string, unknown>;
}): SkillPackageValidationFinding | undefined {
  const redacted = redactSecretsForEmbedding(agentSkillProposalEmbeddingText({
    name: input.name,
    description: input.description ?? "",
    triggerReason: input.triggerReason ?? "",
    draftContent: input.body,
    evidence: input.metadata
  }));
  if (!redacted.redacted) return undefined;
  return {
    kind: "secret",
    severity: "block",
    detail: `matched secret-looking material (${redacted.types.sort().join(", ")})`
  };
}

/**
 * Reconcile only requests CAS when the store reports verified enforcement. Object presence and
 * the historical ad-hoc supportsExpectedParentVersion flag are insufficient. Current Supabase
 * probes leave enforcement unknown; local writers report not-enforced. Reconcile therefore
 * makes no CAS guarantee on those backends, and this helper invents no local implementation.
 * The returned options travel through createResourceVersion's typed second argument.
 */
export function reconcileExpectedParentVersion(
  store: unknown,
  parentVersion: number | undefined
): AppendResourceVersionOptions {
  if (parentVersion === undefined) return {};
  if (!Number.isSafeInteger(parentVersion) || parentVersion < 0) {
    throw new RangeError("Reconcile parent version must be a non-negative integer.");
  }
  const probe = store as { getSchemaCompatibility?: () => StoreSchemaCompatibilityReport } | null | undefined;
  if (typeof probe?.getSchemaCompatibility !== "function") return {};
  const compatibility = probe.getSchemaCompatibility().resourceVersionCas;
  return compatibility.presence === "present" && compatibility.enforcement === "enforced"
    ? { expectedParentVersion: parentVersion, requireEnforcementProof: true }
    : {};
}

// ---------------------------------------------------------------------------------------------
// wouldMerge: a counter, not a merge
// ---------------------------------------------------------------------------------------------

interface LineRange {
  start: number;
  end: number;
  text: string;
}

function lcsPairs(left: string[], right: string[]): Array<[number, number]> {
  const rows = left.length;
  const cols = right.length;
  const width = cols + 1;
  const dp = new Int32Array((rows + 1) * width);
  const at = (i: number, j: number): number => dp[i * width + j] ?? 0;
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = cols - 1; j >= 0; j -= 1) {
      dp[i * width + j] = left[i] === right[j]
        ? at(i + 1, j + 1) + 1
        : Math.max(at(i + 1, j), at(i, j + 1));
    }
  }
  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < rows && j < cols) {
    if (left[i] === right[j]) {
      pairs.push([i, j]);
      i += 1;
      j += 1;
    } else if (at(i + 1, j) >= at(i, j + 1)) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return pairs;
}

/** Regions of `base` (half-open, in base line coordinates) that `other` rewrites. */
function changedRanges(base: string[], other: string[]): LineRange[] {
  const ranges: LineRange[] = [];
  let baseCursor = 0;
  let otherCursor = 0;
  for (const [baseIndex, otherIndex] of lcsPairs(base, other)) {
    if (baseIndex > baseCursor || otherIndex > otherCursor) {
      ranges.push({ start: baseCursor, end: baseIndex, text: other.slice(otherCursor, otherIndex).join("\n") });
    }
    baseCursor = baseIndex + 1;
    otherCursor = otherIndex + 1;
  }
  if (baseCursor < base.length || otherCursor < other.length) {
    ranges.push({ start: baseCursor, end: base.length, text: other.slice(otherCursor).join("\n") });
  }
  return ranges;
}

function rangesConflict(left: LineRange, right: LineRange): boolean {
  const leftInsert = left.start === left.end;
  const rightInsert = right.start === right.end;
  // Two pure insertions only conflict when they land at the same point with different content.
  if (leftInsert && rightInsert) return left.start === right.start && left.text !== right.text;
  return left.start < right.end && right.start < left.end;
}

/**
 * Would a line-level three-way merge of (base, local, hub) apply cleanly?
 *
 * Used ONLY as evidence on an escalation record ("this conflict is mechanically resolvable"), so
 * the answer is deliberately conservative: unknown, oversized, or overlapping ⇒ `false`. Nothing
 * in the reconciler writes a merged body — DESIGN §3.3's `merge` verdict is not in W1's scope.
 */
export function wouldThreeWayMergeCleanly(input: {
  base?: string;
  local: string;
  hub: string;
}): boolean {
  if (input.base === undefined) return false;
  if (input.local === input.hub) return true;
  if (input.local === input.base || input.hub === input.base) return true;
  const base = input.base.split("\n");
  const local = input.local.split("\n");
  const hub = input.hub.split("\n");
  if (
    base.length > RECONCILE_MERGE_PROBE_MAX_LINES ||
    local.length > RECONCILE_MERGE_PROBE_MAX_LINES ||
    hub.length > RECONCILE_MERGE_PROBE_MAX_LINES
  ) {
    return false;
  }
  const localRanges = changedRanges(base, local);
  const hubRanges = changedRanges(base, hub);
  for (const leftRange of localRanges) {
    for (const rightRange of hubRanges) {
      if (rangesConflict(leftRange, rightRange)) return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------------------------
// planReconcile
// ---------------------------------------------------------------------------------------------

function inScope(skill: SkillCandidate, workspaceId: UUID, projectId?: UUID): boolean {
  return skill.workspaceId === workspaceId && (skill.scope === "global" || skill.projectId === projectId);
}

function isLiveHubSkill(skill: SkillCandidate): boolean {
  return skill.status !== "archived" && skill.status !== "deprecated";
}

function hubRevisionOf(skill: SkillCandidate | undefined): number | undefined {
  const version = skill?.draftManifest?.version;
  if (typeof version === "number" && Number.isFinite(version)) return version;
  const parsed = typeof version === "string" ? Number.parseInt(version, 10) : NaN;
  return Number.isFinite(parsed) ? parsed : skill ? 0 : undefined;
}

/**
 * `draftManifest.lineage.approvedVersionId` (N3), read defensively out of the untyped blob.
 * `SkillDraftManifest` / `SkillDraftManifestLineage` are the documented shape of that blob; the
 * runtime guards stay because the field is free-form on every backend and a hostile or legacy row
 * can carry anything at those keys.
 */
export function skillApprovedVersionId(skill: SkillCandidate | undefined): UUID | undefined {
  const manifest = skill?.draftManifest as SkillDraftManifest | undefined;
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return undefined;
  const lineage = manifest.lineage as SkillDraftManifestLineage | undefined;
  if (!lineage || typeof lineage !== "object" || Array.isArray(lineage)) return undefined;
  const id = lineage.approvedVersionId;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

function approvedBody(dataset: HubDataset, skill: SkillCandidate): { body: string; versionId: UUID } | undefined {
  const versionId = skillApprovedVersionId(skill);
  if (!versionId) return undefined;
  const version = dataset.resourceVersions.find((record) =>
    record.id === versionId &&
    record.resourceKind === "skill" &&
    record.resourceId === skill.id
  );
  if (!version) return undefined;
  const body = (version.snapshot as Record<string, unknown> | undefined)?.draftContent;
  return typeof body === "string" && body.length > 0 ? { body, versionId } : undefined;
}

function isInsideRoot(candidate: string, root: string): boolean {
  if (candidate === root) return true;
  const normalized = root.endsWith("/") ? root : `${root}/`;
  return candidate.startsWith(normalized);
}

function materializeAllows(scope: ReconcileMaterializeScope | undefined, slug: string): boolean {
  if (scope === undefined || scope === "none") return false;
  if (scope === "all") return true;
  return scope.slugs.includes(slug);
}

/**
 * The ledger statuses that are TERMINAL for automation: an unresolved escalation (`conflict`) and
 * a retirement (`retired-local`, supported by the migrated skill_sync_state schema).
 *
 * Terminal means the reconciler may not decide anything for that row on its own. The first review
 * found the cell this closes: `escalate` parks the row at `conflict` with the LOCAL sha, and a
 * planner that reads only `contentSha` then computes `localChanged=false, hubChanged=true` and
 * "converges" the hub body OVER the operator's edit one pass later — silently clearing the very
 * conflict it had just raised, including after a secret or trust refusal. A conflict row is
 * cleared by a human (its status leaves this set) or by the local body coming to match the hub
 * (the equal-digest suppression above the table), never by another automated pass.
 */
function isTerminalLedgerStatus(ledger: SkillSyncState | undefined): boolean {
  if (!ledger) return false;
  return ledger.status === "conflict" || (ledger.status as string) === "retired-local";
}

/**
 * Returns `retired-local` status for a locally deleted skill state (autoskill-0912 §12 N5).
 */
export function reconcileRetiredLocalStatus(_store?: unknown): SkillSyncState["status"] {
  return "retired-local";
}

/**
 * The `resource_versions.version` of the row a fresh append for this skill would parent onto, i.e.
 * the number the server's own `coalesce(predecessor.version, 0) + 1` reads — `undefined` when the
 * skill has no version row yet.
 *
 * This exists because the hub REVISION (`draftManifest.version`, what the sync ledger compares) and
 * the VERSION-LEDGER sequence are two different counters, and this module's own coalescing rule
 * guarantees they diverge: a coalesced push holds the hub revision while still appending a version
 * row. Passing the hub revision as `expectedParentVersion` therefore CAS-fails (or, worse, matches
 * an unrelated row) the moment W1-B's `p_expected_parent_version` migration is applied. Scoping and
 * tie-breaking mirror `latestResourceVersions(listResourceVersions(...))[0]` in `versioning.ts`,
 * which is what actually picks the predecessor.
 */
export function reconcileParentVersionNumber(
  dataset: HubDataset,
  input: { workspaceId: UUID; projectId?: UUID; resourceId: UUID }
): number | undefined {
  let latest: number | undefined;
  for (const record of dataset.resourceVersions) {
    if (record.resourceKind !== "skill" || record.resourceId !== input.resourceId) continue;
    if (record.workspaceId !== input.workspaceId) continue;
    if (record.scope !== "global" && !(input.projectId && record.projectId === input.projectId)) continue;
    if (!Number.isFinite(record.version)) continue;
    if (latest === undefined || record.version > latest) latest = record.version;
  }
  return latest;
}

/**
 * The body the ledger's base sha refers to, resolved out of the version ledger so the `wouldMerge`
 * probe has a real three-way base (N1/N2: the hub row plus its version snapshot ARE the base).
 * Content identity first — the digest is what the ledger stores — then the revision integer for
 * rows written before the digest was snapshotted.
 */
function baseBodyForLedger(
  dataset: HubDataset,
  hub: SkillCandidate,
  ledger: SkillSyncState | undefined
): string | undefined {
  if (!ledger) return undefined;
  const candidates = dataset.resourceVersions.filter((record) =>
    record.resourceKind === "skill" && record.resourceId === hub.id
  );
  const bodyOf = (record: (typeof candidates)[number]): string | undefined => {
    const body = (record.snapshot as Record<string, unknown> | undefined)?.draftContent;
    return typeof body === "string" && body.length > 0 ? body : undefined;
  };
  for (const record of candidates) {
    const body = bodyOf(record);
    if (body !== undefined && skillContentDigest(body) === ledger.contentSha) return body;
  }
  if (ledger.hubRevision === undefined) return undefined;
  for (const record of candidates) {
    const snapshot = record.snapshot as Record<string, unknown> | undefined;
    if (snapshot?.hubRevision !== ledger.hubRevision) continue;
    const body = bodyOf(record);
    if (body !== undefined) return body;
  }
  return undefined;
}

function isSelfOriginated(hub: SkillCandidate | undefined, surface: string, rootPath: string): boolean {
  const evidence = hub?.evidence?.sync;
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) return false;
  const record = evidence as Record<string, unknown>;
  return record.surface === surface && record.rootPath === rootPath;
}

export function planReconcile(input: {
  scanned: ImportedSkillCandidate[];
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: string;
  /** The surface root this pass is scoped to; rows outside it are not this pass's business. */
  rootPath: string;
  installId?: string;
  now: string;
  trust: { sourceTier: SkillTrustSourceTier };
  options?: {
    materializeScope?: ReconcileMaterializeScope;
    acceptLocal?: ReconcileAcceptLocal;
  };
}): ReconcilePlan {
  const acceptLocal: ReconcileAcceptLocal = input.options?.acceptLocal ?? "self-originated";
  const states = input.dataset.skillSyncStates.filter((state) =>
    state.workspaceId === input.workspaceId &&
    (state.scope === "global" || state.projectId === input.projectId) &&
    state.surface === input.surface &&
    isInsideRoot(state.rootPath, input.rootPath)
  );

  // One (surface, root) per pass: a scan carrying another surface's roots is a caller error, not
  // rows this ledger key can describe. Run the reconciler once per root instead.
  const local = input.scanned.filter((skill) =>
    skill.surface === input.surface && isInsideRoot(dirname(skill.sourcePath), input.rootPath)
  );
  const localBySlug = new Map<string, ImportedSkillCandidate>();
  for (const skill of local) localBySlug.set(skill.slug, skill);

  // The escalation ceiling reads the LEDGER, not the work items (N4): the ledger row is the state
  // of record for an open conflict, and a human clearing one is what lowers the count.
  //
  // A RETIREMENT uses `retired-local`, not `conflict`. Legacy conflict rows for missing local
  // files are excluded too: a row whose slug has no local file cannot be converged in either
  // direction, so it cannot be what the escalation ceiling is protecting against.
  const openConflicts = states.filter((state) =>
    state.status === "conflict" && localBySlug.has(state.slug)
  );
  const oldestAt = openConflicts
    .map((state) => state.lastSyncedAt)
    .sort((left, right) => left.localeCompare(right))[0];
  const escalated: ReconcileEscalationState = {
    count: openConflicts.length,
    oldestAt,
    ceiling: RECONCILE_ESCALATION_CEILING,
    suspended: openConflicts.length >= RECONCILE_ESCALATION_CEILING
  };

  const hubBySlug = new Map<string, SkillCandidate>();
  for (const skill of input.dataset.skills) {
    if (!inScope(skill, input.workspaceId, input.projectId) || !isLiveHubSkill(skill)) continue;
    const slug = slugifySkillName(skill.name);
    if (!hubBySlug.has(slug)) hubBySlug.set(slug, skill);
  }

  const findLedger = (rootPath: string, slug: string): SkillSyncState | undefined =>
    states.find((state) => state.rootPath === rootPath && state.slug === slug);

  const items: ReconcilePlanItem[] = [];

  for (const skill of local) {
    const rootPath = dirname(skill.sourcePath);
    const ledger = findLedger(rootPath, skill.slug);
    const ledgerHub = ledger?.hubSkillId
      ? input.dataset.skills.find((candidate) =>
          candidate.id === ledger.hubSkillId &&
          inScope(candidate, input.workspaceId, input.projectId) &&
          isLiveHubSkill(candidate))
      : undefined;
    const hub = ledgerHub ?? hubBySlug.get(skill.slug);
    const ledgerId = ledger?.id ?? reconcileLedgerId({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      installId: input.installId,
      surface: input.surface,
      rootPath,
      slug: skill.slug
    });
    const base = {
      slug: skill.slug,
      name: skill.name,
      surface: input.surface,
      rootPath,
      sourcePath: skill.sourcePath,
      ledger,
      ledgerId,
      installId: input.installId,
      localSha: skill.contentSha,
      localBody: skill.rawBody,
      candidate: skill,
      findings: skill.findings,
      hubSkillId: hub?.id,
      hubRevision: hubRevisionOf(hub)
    };

    if (!hub) {
      // Today's E2 path, verbatim: a local skill the hub has never seen is a proposal, never a
      // contribution. The allowlist decides whether it lands without a human.
      const blocked = skill.findings.some((finding) => finding.severity === "block");
      const allowlisted = input.trust.sourceTier !== "untrusted";
      // A local skill named after a `hub skill` sub-verb is never imported: the apply step refuses
      // it, so the plan queues it with the shared reserved sentence instead of promising an import
      // (the same rung `planSkillSync` runs). Queued, so a plan run mints no receipt for it.
      const reservedSlug = reservedSkillSlugRefusal(skill.name);
      items.push({
        ...base,
        verdict: "import-proposal",
        baseSha: skill.contentSha,
        autoApply: allowlisted && !blocked && !reservedSlug,
        reason: blocked
          ? "blocked by trust findings"
          : reservedSlug
            ? reservedSlug.reason
            : allowlisted
              ? "allowlisted local root"
              : "queued for non-allowlisted root"
      });
      continue;
    }

    const approved = approvedBody(input.dataset, hub);
    // The hub HEAD is what "the hub" means for change detection. N3 makes the approved revision
    // the `converge-local` WRITE TARGET, not the change detector: conflating the two (the first
    // round did) means an unapproved hub edit reads as "hub unchanged", so a local edit pushes
    // straight over it and the head revision survives in no version row at all.
    const headBody = renderSkillMarkdown(hub);
    const headSha = skillContentDigest(headBody);
    // The body a `converge-local` would write, and therefore the digest its ledger settles on.
    const hubBody = approved?.body ?? headBody;
    const hubSha = skillContentDigest(hubBody);
    // True when the head has moved on past the revision a human approved. Harmless while the two
    // agree; with a local edit it is the §3.3 `≠ / ≠` cell and must escalate, never push.
    const headAheadOfApproved = Boolean(approved) && headSha !== hubSha;
    const localSha = skill.contentSha;

    // S8 no-op suppression, ABOVE the four-way table: equal canonical bodies are converged no
    // matter what the ledger says. Without this a stale base reads as "both sides changed" and
    // manufactures an escalation out of two identical files.
    if (localSha === hubSha) {
      items.push({
        ...base,
        verdict: "noop",
        baseSha: hubSha,
        hubSha,
        hubBody,
        approvedVersionId: approved?.versionId,
        autoApply: false,
        reason: ledger && ledger.contentSha === hubSha && ledger.status === "synced"
          ? "already synced"
          : "already converged; ledger refreshed"
      });
      continue;
    }

    if (!ledger) {
      // No base at all and the bodies differ: nothing here can prove who moved. Escalate rather
      // than pick a winner — the invariant is "never overwrite a local edit". With no base there
      // is no three-way merge to probe either, so the counter is UNKNOWN, not "would conflict".
      items.push({
        ...base,
        verdict: "escalate",
        baseSha: localSha,
        hubSha,
        hubBody,
        approvedVersionId: approved?.versionId,
        autoApply: true,
        reason: "local skill exists without a sync base",
        wouldMerge: null
      });
      continue;
    }

    // A three-way base, resolved from the version ledger, so `wouldMerge` answers a real question.
    const baseBody = baseBodyForLedger(input.dataset, hub, ledger);
    const mergeProbe = (): boolean | null => baseBody === undefined
      ? null
      : wouldThreeWayMergeCleanly({ base: baseBody, local: skill.rawBody, hub: headBody });

    // A conflict (or a retirement) is TERMINAL for automation: re-state it and change nothing.
    // Idempotent by construction — `applyReconcile` writes no receipt and re-opens no work item
    // when the row it would write is the row that is already there.
    if (isTerminalLedgerStatus(ledger)) {
      items.push({
        ...base,
        verdict: "escalate",
        baseSha: localSha,
        hubSha,
        hubBody,
        approvedVersionId: approved?.versionId,
        autoApply: true,
        reason: "unresolved-conflict",
        wouldMerge: mergeProbe()
      });
      continue;
    }

    const localChanged = ledger.contentSha !== localSha;
    const hubChanged = ledger.contentSha !== hubSha;

    if (!localChanged && hubChanged) {
      items.push({
        ...base,
        verdict: "converge-local",
        baseSha: hubSha,
        hubSha,
        hubBody,
        approvedVersionId: approved?.versionId,
        autoApply: true,
        reason: approved ? "hub approved revision advanced" : "hub content changed"
      });
      continue;
    }

    if (localChanged && !hubChanged && headAheadOfApproved) {
      // Local moved and the hub head moved past the approved revision: §3.3's `≠ / ≠` cell. A
      // `converge-hub` here would append the local body on top of an unapproved hub revision that
      // no version row records — data loss dressed as convergence.
      items.push({
        ...base,
        verdict: "escalate",
        baseSha: localSha,
        hubSha,
        hubBody,
        approvedVersionId: approved?.versionId,
        autoApply: true,
        reason: "hub head advanced past the approved revision",
        wouldMerge: mergeProbe()
      });
      continue;
    }

    if (localChanged && !hubChanged) {
      const trust = evaluateSkillTrust({
        name: skill.name,
        description: skill.description,
        content: skill.rawBody,
        findings: skill.findings,
        sourceTier: input.trust.sourceTier,
        mutationSite: "sync"
      });
      const secretFinding = skillSecretPreflightFinding({
        name: skill.name,
        description: skill.description,
        triggerReason: skill.triggerReason,
        body: skill.rawBody,
        metadata: skill.metadata
      });
      // N10: `evaluateSkillTrust` can never return `block` for mutationSite "sync", so the gate
      // here is `action !== "allow"` OR any secret finding. Both keep the local bytes and leave
      // the hub untouched; the refusal becomes a work item, not a wedge.
      if (trust.action !== "allow" || secretFinding) {
        items.push({
          ...base,
          verdict: "escalate",
          baseSha: localSha,
          hubSha,
          hubBody,
          trust,
          secretFinding,
          approvedVersionId: approved?.versionId,
          autoApply: true,
          reason: secretFinding ? "secret-preflight" : `trust-${trust.action}`,
          wouldMerge: mergeProbe()
        });
        continue;
      }
      if (escalated.suspended) {
        items.push({
          ...base,
          verdict: "escalate",
          baseSha: localSha,
          hubSha,
          hubBody,
          trust,
          approvedVersionId: approved?.versionId,
          autoApply: true,
          reason: "ceiling",
          wouldMerge: mergeProbe()
        });
        continue;
      }
      const selfOriginated = isSelfOriginated(hub, input.surface, rootPath);
      const accepted = acceptLocal === "all" || (acceptLocal === "self-originated" && selfOriginated);
      items.push({
        ...base,
        verdict: "converge-hub",
        baseSha: localSha,
        hubSha,
        hubBody,
        trust,
        approvedVersionId: approved?.versionId,
        autoApply: accepted,
        reason: accepted
          ? "local content changed"
          : acceptLocal === "none"
            ? "local contributions disabled for this pass"
            : "non-originating root; local contribution needs review"
      });
      continue;
    }

    if (localChanged && hubChanged) {
      items.push({
        ...base,
        verdict: "escalate",
        baseSha: localSha,
        hubSha,
        hubBody,
        approvedVersionId: approved?.versionId,
        autoApply: true,
        reason: "both local and hub changed",
        wouldMerge: mergeProbe()
      });
      continue;
    }

    items.push({
      ...base,
      verdict: "noop",
      baseSha: ledger.contentSha,
      hubSha,
      hubBody,
      approvedVersionId: approved?.versionId,
      autoApply: false,
      reason: "already synced"
    });
  }

  // Hub-side rows: a slug with no local file under this root is either a plant or a deletion.
  for (const [slug, hub] of [...hubBySlug.entries()].sort((left, right) => left[0].localeCompare(right[0]))) {
    if (localBySlug.has(slug)) continue;
    const ledger = states.find((state) => state.slug === slug);
    const rootPath = ledger?.rootPath ?? join(input.rootPath, slug);
    const approved = approvedBody(input.dataset, hub);
    // Same rule as the local loop: the approved revision is the body a plant WRITES.
    const hubBody = approved?.body ?? renderSkillMarkdown(hub);
    const hubSha = skillContentDigest(hubBody);
    const ledgerId = ledger?.id ?? reconcileLedgerId({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      installId: input.installId,
      surface: input.surface,
      rootPath,
      slug
    });
    const base = {
      slug,
      name: hub.name,
      surface: input.surface,
      rootPath,
      sourcePath: join(rootPath, "SKILL.md"),
      ledger,
      ledgerId,
      installId: input.installId,
      hubSha,
      hubBody,
      hubSkillId: hub.id,
      hubRevision: hubRevisionOf(hub),
      approvedVersionId: approved?.versionId,
      findings: [] as SkillPackageValidationFinding[]
    };

    if (ledger) {
      // Hermes rule: a local delete is a decision, never something to resurrect. ANY ledger row
      // for a slug with no local file lands here, which is a stronger guard than checking the row
      // status — there is no path from "a row exists" to `materialize`.
      items.push({
        ...base,
        verdict: "deleted-locally",
        baseSha: ledger.contentSha,
        autoApply: true,
        reason: "ledger row present, local file absent"
      });
      continue;
    }
    if (!MATERIALIZABLE_SKILL_STATUSES.includes(hub.status)) continue;
    if (!materializeAllows(input.options?.materializeScope, slug)) continue;
    items.push({
      ...base,
      verdict: "materialize",
      baseSha: hubSha,
      autoApply: true,
      reason: "hub skill opted into this root"
    });
  }

  return {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    rootPath: input.rootPath,
    installId: input.installId,
    now: input.now,
    items,
    escalated,
    summary: {
      total: items.length,
      noop: items.filter((item) => item.verdict === "noop").length,
      convergeLocal: items.filter((item) => item.verdict === "converge-local").length,
      convergeHub: items.filter((item) => item.verdict === "converge-hub").length,
      escalate: items.filter((item) => item.verdict === "escalate").length,
      materialize: items.filter((item) => item.verdict === "materialize").length,
      deletedLocally: items.filter((item) => item.verdict === "deleted-locally").length,
      importProposal: items.filter((item) => item.verdict === "import-proposal").length,
      autoApply: items.filter((item) => item.autoApply).length
    }
  };
}

// ---------------------------------------------------------------------------------------------
// applyReconcile
// ---------------------------------------------------------------------------------------------

function ledgerRowFor(plan: ReconcilePlan, item: ReconcilePlanItem, input: {
  contentSha: string;
  status: SkillSyncState["status"];
  hubSkillId?: UUID;
  hubRevision?: number;
  now: string;
}): SkillSyncState {
  return {
    id: item.ledgerId,
    workspaceId: plan.workspaceId,
    projectId: plan.projectId,
    scope: plan.projectId ? "project" : "global",
    surface: item.surface,
    rootPath: item.rootPath,
    slug: item.slug,
    contentSha: input.contentSha,
    hubSkillId: input.hubSkillId ?? item.hubSkillId,
    hubRevision: input.hubRevision ?? item.hubRevision,
    lastSyncedAt: input.now,
    status: input.status,
    createdAt: item.ledger?.createdAt ?? input.now,
    updatedAt: input.now
  };
}

/** True when the ledger row already states exactly what this pass would write. */
function ledgerIsCurrent(item: ReconcilePlanItem, next: SkillSyncState): boolean {
  const current = item.ledger;
  return Boolean(
    current &&
    current.contentSha === next.contentSha &&
    current.status === next.status &&
    current.hubSkillId === next.hubSkillId &&
    current.hubRevision === next.hubRevision &&
    current.rootPath === next.rootPath
  );
}

function coalescesWithPrevious(hub: SkillCandidate, input: {
  actorId: UUID;
  surface: string;
  rootPath: string;
  now: string;
}): boolean {
  const evidence = hub.evidence?.latestAcceptedLocalContribution;
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) return false;
  const record = evidence as Record<string, unknown>;
  if (record.actorId !== input.actorId || record.surface !== input.surface || record.rootPath !== input.rootPath) {
    return false;
  }
  const acceptedAt = typeof record.acceptedAt === "string" ? Date.parse(record.acceptedAt) : NaN;
  const nowMs = Date.parse(input.now);
  if (!Number.isFinite(acceptedAt) || !Number.isFinite(nowMs)) return false;
  const elapsed = nowMs - acceptedAt;
  return elapsed >= 0 && elapsed < RECONCILE_COALESCE_WINDOW_MS;
}

export function applyReconcile(plan: ReconcilePlan, store: HubStore, io: ReconcileIo = {}): ReconcileResult {
  const now = plan.now;
  const result: ReconcileResult = {
    ledger: [],
    writes: [],
    convergedHub: [],
    escalations: [],
    imports: [],
    retired: [],
    receipts: [],
    queued: [],
    noop: []
  };

  const upsert = (item: ReconcilePlanItem, row: SkillSyncState) => {
    if (ledgerIsCurrent(item, row)) return;
    result.ledger.push(store.upsertSkillSyncState(row));
  };

  for (const item of plan.items) {
    if (item.verdict === "noop") {
      // S8: a converged pair writes NOTHING — no candidate, no version, no receipt — and the
      // ledger only when the row itself is stale.
      upsert(item, ledgerRowFor(plan, item, { contentSha: item.baseSha, status: "synced", now }));
      result.noop.push(item);
      continue;
    }

    if (!item.autoApply) {
      upsert(item, ledgerRowFor(plan, item, {
        contentSha: item.ledger?.contentSha ?? item.baseSha,
        status: item.verdict === "converge-hub" ? "local-changed" : "queued",
        now
      }));
      result.queued.push(item);
      continue;
    }

    if (item.verdict === "converge-local" || item.verdict === "materialize") {
      const body = item.hubBody;
      if (!body) {
        result.queued.push(item);
        continue;
      }
      const write: ReconcileWrite = {
        slug: item.slug,
        surface: item.surface,
        sourcePath: item.sourcePath,
        rootPath: item.rootPath,
        body,
        // The digest of the bytes actually written — computed once, from this body.
        contentSha: item.baseSha,
        verdict: item.verdict
      };
      io.writeSkillFile?.(write);
      result.writes.push(write);
      result.receipts.push(store.appendReceipt(createReceipt({
        id: randomUUID(),
        workspaceId: plan.workspaceId,
        projectId: plan.projectId,
        actorId: plan.actorId,
        toolName: item.verdict === "materialize" ? "hub_skill_materialize" : "hub_skill_converge_local",
        riskLevel: "write",
        status: "executed",
        completedAt: now,
        input: {
          slug: item.slug,
          skillId: item.hubSkillId,
          surface: item.surface,
          rootPath: item.rootPath,
          sourcePath: item.sourcePath,
          contentSha: item.baseSha,
          hubRevision: item.hubRevision,
          approvedVersionId: item.approvedVersionId,
          installId: item.installId
        },
        outputHash: sha256({
          skillId: item.hubSkillId,
          contentSha: item.baseSha,
          hubRevision: item.hubRevision
        })
      })));
      upsert(item, ledgerRowFor(plan, item, { contentSha: item.baseSha, status: "synced", now }));
      continue;
    }

    if (item.verdict === "deleted-locally") {
      // N5: a locally deleted skill records `retired-local` status so it is never re-planted.
      result.retired.push({ slug: item.slug, surface: item.surface, rootPath: item.rootPath });
      const row = ledgerRowFor(plan, item, {
        contentSha: item.baseSha,
        status: reconcileRetiredLocalStatus(store),
        now
      });
      // A pass that changes nothing writes nothing. Re-running the reconciler over a root with a
      // deleted skill used to mint one `hub_skill_retire_local` receipt per pass, forever — the
      // 2026-07-11 outbox-flood shape. The receipt is gated on the same predicate the ledger uses.
      if (!ledgerIsCurrent(item, row)) {
        result.receipts.push(store.appendReceipt(createReceipt({
          id: randomUUID(),
          workspaceId: plan.workspaceId,
          projectId: plan.projectId,
          actorId: plan.actorId,
          toolName: "hub_skill_retire_local",
          riskLevel: "write",
          status: "executed",
          completedAt: now,
          input: {
            slug: item.slug,
            skillId: item.hubSkillId,
            surface: item.surface,
            rootPath: item.rootPath,
            installId: item.installId
          },
          outputHash: sha256({ skillId: item.hubSkillId, slug: item.slug, retiredAt: now })
        })));
      }
      upsert(item, row);
      continue;
    }

    if (item.verdict === "escalate") {
      const wouldMerge = item.wouldMerge ?? null;
      // The row this escalation wants recorded. When it is already the row on file, this pass
      // observed the SAME unresolved conflict it observed last time: no receipt, no work-item
      // re-append, no ledger write. Brief §5's "one receipt per escalation" means per escalation,
      // not per pass over one.
      const row = ledgerRowFor(plan, item, {
        contentSha: item.localSha ?? item.baseSha,
        status: "conflict",
        now
      });
      if (ledgerIsCurrent(item, row)) {
        // Re-stating an unresolved conflict writes nothing, so it must not CLAIM a work item it
        // did not open: report the id only when the row is actually there (a read, not a write —
        // minting one here would reintroduce the per-pass churn this branch exists to stop).
        const existingWorkItemId = item.hubSkillId
          ? skillImprovementWorkItemId(item.hubSkillId, "repair-authoring")
          : undefined;
        const workItemExists = existingWorkItemId !== undefined &&
          store.snapshot().skillImprovements.some((candidate) => candidate.id === existingWorkItemId);
        result.escalations.push({
          slug: item.slug,
          hubSkillId: item.hubSkillId,
          workItemId: workItemExists ? existingWorkItemId : undefined,
          localSha: item.localSha,
          hubRevision: item.hubRevision,
          wouldMerge,
          reason: item.reason
        });
        continue;
      }
      const receipt = store.appendReceipt(createReceipt({
        id: randomUUID(),
        workspaceId: plan.workspaceId,
        projectId: plan.projectId,
        actorId: plan.actorId,
        toolName: "hub_skill_escalate",
        riskLevel: "write",
        status: "executed",
        completedAt: now,
        input: {
          slug: item.slug,
          skillId: item.hubSkillId,
          surface: item.surface,
          rootPath: item.rootPath,
          sourcePath: item.sourcePath,
          reason: item.reason,
          localSha: item.localSha,
          hubRevision: item.hubRevision,
          wouldMerge,
          installId: item.installId
        },
        outputHash: sha256({
          skillId: item.hubSkillId,
          localSha: item.localSha,
          hubRevision: item.hubRevision,
          reason: item.reason
        })
      }));
      result.receipts.push(receipt);

      // N4: the work item is additional evidence, not the state of record, and it needs a skill
      // id (the DB subject CHECK). An escalation on a slug the hub has never seen carries the
      // ledger row alone. `repair-authoring` + `metadata.reason` avoids a sixth migration; the
      // dedicated `sync-conflict` kind is W3's when it builds the inbox.
      let workItemId: UUID | undefined;
      if (item.hubSkillId) {
        workItemId = skillImprovementWorkItemId(item.hubSkillId, "repair-authoring");
        const existing = store.snapshot().skillImprovements
          .find((row) => row.id === workItemId) as SkillImprovementWorkItemRecommendation | undefined;
        const recommendation: SkillImprovementWorkItemRecommendation = {
          id: workItemId,
          workspaceId: plan.workspaceId,
          projectId: plan.projectId,
          scope: plan.projectId ? "project" : "global",
          skillId: item.hubSkillId,
          skillName: item.name,
          sources: [{
            kind: item.secretFinding || item.trust ? "safety-rescan" : "curation",
            detail: `sync-conflict: ${item.reason}`,
            evidence: item.localSha
          }],
          verdict: null,
          status: existing?.status === "in-progress" ? "in-progress" : "open",
          kind: "repair-authoring",
          owner: "human",
          escalatedAt: existing?.escalatedAt ?? now,
          evidenceHash: sha256({ slug: item.slug, localSha: item.localSha, hubRevision: item.hubRevision }),
          metadata: {
            reason: "sync-conflict",
            detail: item.reason,
            slug: item.slug,
            rootPath: item.rootPath,
            surface: item.surface,
            installId: item.installId,
            localSha: item.localSha,
            hubRevision: item.hubRevision,
            wouldMerge
          },
          createdAt: existing?.createdAt ?? now,
          updatedAt: now
        } as SkillImprovementWorkItemRecommendation;
        store.appendSkillImprovement(recommendation);
      }
      result.escalations.push({
        slug: item.slug,
        hubSkillId: item.hubSkillId,
        workItemId,
        localSha: item.localSha,
        hubRevision: item.hubRevision,
        wouldMerge,
        reason: item.reason
      });
      // The ledger carries the LOCAL sha and the hub revision seen — the escalation's own state.
      upsert(item, row);
      continue;
    }

    if (item.verdict === "import-proposal") {
      const candidate = item.candidate;
      if (!candidate) {
        result.queued.push(item);
        continue;
      }
      // An import that was already attempted with these exact bytes and produced no skill left a
      // `queued` row with no hub id. Re-attempting it changes nothing and mints a fresh
      // `hub_add_skill` refusal receipt every pass; the deterministic inputs make the outcome
      // deterministic too. Re-attempt only once the local bytes change (or a human clears the row).
      if (
        item.ledger &&
        item.ledger.status === "queued" &&
        item.ledger.contentSha === item.baseSha &&
        !item.ledger.hubSkillId
      ) {
        result.queued.push(item);
        continue;
      }
      // The reserved-slug rung every other skill-row door runs. The plan already withholds
      // `autoApply` for such a name; a plan is caller input, so the apply refuses on its own. Same
      // condition as the other doors: a seat without `write` is answered by `addAgentSkill` itself.
      const reservedSlug = resolveActorAccess(store.snapshot(), plan.workspaceId, plan.actorId).permissions.includes("write")
        ? reservedSkillSlugRefusal(candidate.name)
        : undefined;
      if (reservedSlug) {
        // The blocked receipt the other add doors write for this refusal
        // (`appendAddSkillRefusalReceipt`): name, slug, refusal code and finding kinds only, never
        // the body. The ledger row is the one any blocked import leaves (queued, no hub skill), so
        // the unchanged-bytes guard above keeps a later pass from minting the receipt again.
        const receipt = store.appendReceipt(createReceipt({
          workspaceId: plan.workspaceId,
          projectId: plan.projectId,
          actorId: plan.actorId,
          toolName: "hub_add_skill",
          riskLevel: "write",
          status: "blocked",
          input: { name: candidate.name, slug: reservedSlug.slug },
          metadata: { refusal: reservedSlug.code, kinds: reservedSlug.kinds }
        }));
        result.receipts.push(receipt);
        result.imports.push({ slug: item.slug, decision: "block", reason: reservedSlug.reason, candidate: undefined });
        upsert(item, ledgerRowFor(plan, item, { contentSha: item.baseSha, status: "queued", now }));
        result.queued.push(item);
        continue;
      }
      const imported = store.addAgentSkill({
        dataset: store.snapshot(),
        workspaceId: plan.workspaceId,
        projectId: plan.projectId,
        actorId: plan.actorId,
        surface: item.surface as Parameters<HubStore["addAgentSkill"]>[0]["surface"],
        name: candidate.name,
        description: candidate.description,
        triggerReason: candidate.triggerReason,
        draftContent: candidate.rawBody,
        origin: "imported",
        // Passive boundary: the file already exists on disk. The body budget reaches the plan as
        // a warn finding instead of refusing an import of bytes that are already there.
        allowOversizedBundle: true,
        evidence: {
          importedBy: "hub skill reconcile",
          ...candidate.metadata,
          sync: {
            surface: item.surface,
            rootPath: item.rootPath,
            sourcePath: item.sourcePath,
            contentSha: item.baseSha,
            installId: item.installId,
            findings: item.findings
          }
        }
      });
      result.receipts.push(imported.receipt);
      result.imports.push({
        slug: item.slug,
        decision: imported.decision,
        reason: imported.reason,
        candidate: imported.resource
      });
      upsert(item, ledgerRowFor(plan, item, {
        contentSha: item.baseSha,
        status: imported.resource ? "synced" : "queued",
        hubSkillId: imported.resource?.id,
        hubRevision: imported.resource ? hubRevisionOf(imported.resource) : undefined,
        now
      }));
      if (!imported.resource) result.queued.push(item);
      continue;
    }

    // converge-hub — the only branch that writes a skill body to the hub.
    const hub = store.snapshot().skills.find((skill) => skill.id === item.hubSkillId);
    const body = item.localBody;
    if (!hub || !body) {
      result.queued.push(item);
      continue;
    }
    const headSha = skillContentDigest(renderSkillMarkdown(hub));
    if (headSha === item.baseSha) {
      // S8, second gate: the head already carries these bytes (a concurrent pass landed them).
      // No candidate, no version, no receipt — only the ledger, and only if it is stale.
      upsert(item, ledgerRowFor(plan, item, {
        contentSha: item.baseSha,
        status: "synced",
        hubRevision: hubRevisionOf(hub),
        now
      }));
      result.noop.push({ ...item, verdict: "noop", reason: "hub head already carries these bytes" });
      continue;
    }
    const previousRevision = hubRevisionOf(hub) ?? item.hubRevision ?? 0;
    const coalesced = coalescesWithPrevious(hub, {
      actorId: plan.actorId,
      surface: item.surface,
      rootPath: item.rootPath,
      now
    });
    // Same-actor coalescing (S8): a second push within the window updates the candidate body the
    // first one appended instead of minting a second revision (and a second version row) for what
    // is one editing session.
    const nextRevision = coalesced ? previousRevision : previousRevision + 1;
    const draftManifest = hub.draftManifest && typeof hub.draftManifest === "object" && !Array.isArray(hub.draftManifest)
      ? hub.draftManifest
      : {};
    const updated = store.appendSkillCandidate({
      ...hub,
      draftContent: body,
      draftManifest: { ...draftManifest, version: nextRevision },
      evidence: {
        ...hub.evidence,
        latestAcceptedLocalContribution: {
          acceptedAt: now,
          actorId: plan.actorId,
          surface: item.surface,
          rootPath: item.rootPath,
          sourcePath: item.sourcePath,
          contentSha: item.baseSha,
          installId: item.installId,
          // The gate that let these bytes in, recorded beside them: a later audit can tell an
          // allowed push from one that was never scanned without re-deriving the decision.
          trust: item.trust
            ? {
                catalogVersion: item.trust.catalogVersion,
                sourceTier: item.trust.sourceTier,
                mutationSite: item.trust.mutationSite,
                scanVerdict: item.trust.scanVerdict,
                action: item.trust.action
              }
            : undefined
        }
      },
      updatedAt: now
    });
    const receipt = store.appendReceipt(createReceipt({
      id: randomUUID(),
      workspaceId: plan.workspaceId,
      projectId: plan.projectId,
      actorId: plan.actorId,
      toolName: "hub_skill_converge_hub",
      riskLevel: "write",
      status: "executed",
      completedAt: now,
      input: {
        slug: item.slug,
        skillId: updated.id,
        surface: item.surface,
        rootPath: item.rootPath,
        sourcePath: item.sourcePath,
        previousContentSha: item.ledger?.contentSha,
        acceptedContentSha: item.baseSha,
        previousHubRevision: previousRevision,
        hubRevision: nextRevision,
        coalesced,
        installId: item.installId,
        trust: item.trust
          ? {
              catalogVersion: item.trust.catalogVersion,
              sourceTier: item.trust.sourceTier,
              mutationSite: item.trust.mutationSite,
              scanVerdict: item.trust.scanVerdict,
              action: item.trust.action
            }
          : undefined
      },
      outputHash: sha256({ skillId: updated.id, contentSha: item.baseSha, hubRevision: nextRevision })
    }));
    result.receipts.push(receipt);

    // PRLAND-0923-F7 / adr-skill-body-ledger-v0: record the state this write overwrote when the
    // ledger's head does not already carry it (a skill minted or last written by a path that did
    // not version, or an unversioned metadata edit), through the same recorder `hub skill save` and
    // accept-local use. Without it the row below is the only recorded state, and a single-step
    // rollback restores the version before it — silently skipping the state this write replaced.
    // It cites this write's receipt and lands BEFORE the row below, so the CAS parent read next
    // already sees it.
    ensureSkillBodyBaselineVersion(store, {
      workspaceId: plan.workspaceId,
      projectId: plan.projectId,
      actorId: plan.actorId,
      prior: hub,
      history: skillBodyVersionsFromDataset(store.snapshot(), {
        workspaceId: plan.workspaceId,
        projectId: plan.projectId,
        skillId: hub.id
      }),
      sourceReceiptIds: [receipt.id]
    });

    // N1 / §3.2: EVERY accepted body appends a `resource_versions` row. Coalescing suppresses the
    // `draftManifest.version` bump (the integer the sync ledger compares), never the version row:
    // skipping it left the row snapshotting the superseded body at the live revision, so a
    // rollback would have restored bytes the head never carried. `resource_versions.version` is
    // its own parent+1 sequence and is deliberately not tied to the hub revision integer.
    let versionId: UUID | undefined;
    {
      const version = store.createResourceVersion({
        dataset: store.snapshot(),
        workspaceId: plan.workspaceId,
        projectId: plan.projectId,
        actorId: plan.actorId,
        resourceKind: "skill",
        resourceId: updated.id,
        resourceName: updated.name,
        operation: "update",
        snapshot: {
          skillId: updated.id,
          name: updated.name,
          status: updated.status,
          origin: updated.origin,
          draftContent: body,
          // Description and trigger are recorded beside the body (converge-hub never changes them)
          // so the next body write finds its prior state already in the head and records no
          // redundant baseline, and a rollback to this row restores all three.
          description: updated.description,
          triggerReason: updated.triggerReason,
          contentSha: item.baseSha,
          hubRevision: nextRevision,
          writer: "converge-hub",
          sync: {
            surface: item.surface,
            rootPath: item.rootPath,
            sourcePath: item.sourcePath,
            installId: item.installId
          }
        },
        changeSummary: `converge-hub: ${item.slug} from ${item.surface} ${item.rootPath}`,
        sourceReceiptIds: [receipt.id]
      }, reconcileExpectedParentVersion(store, reconcileParentVersionNumber(store.snapshot(), {
        workspaceId: plan.workspaceId,
        projectId: plan.projectId,
        resourceId: updated.id
      })));
      versionId = version.version.id;
      result.receipts.push(version.receipt);
    }

    result.convergedHub.push({
      slug: item.slug,
      hubSkillId: updated.id,
      hubRevision: nextRevision,
      contentSha: item.baseSha,
      coalesced,
      versionId
    });
    upsert(item, ledgerRowFor(plan, item, {
      contentSha: item.baseSha,
      status: "synced",
      hubSkillId: updated.id,
      hubRevision: nextRevision,
      now
    }));
  }

  return result;
}
