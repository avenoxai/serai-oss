import { isoInstantToEpochNanos } from "./iso-instant.js";
import { skillContentDigest } from "./skill-sync/content-digest.js";
import { createResourceVersion } from "./versioning.js";
import type {
  HubDataset,
  ResourceVersionOperation,
  ResourceVersionRecord,
  SkillCandidate,
  UUID,
  VersionedResourceKind
} from "./types.js";

/**
 * Skill body history IS the version ledger (adr-skill-body-ledger-v0).
 *
 * `resource_versions` already carried skill bodies before this module existed: the reconciler's
 * `converge-hub` appends a row with `draftContent` for every accepted body (autoskill-0912 §12
 * N1), and gardener promotion and lifecycle actions snapshot `draftContent` into skill resource
 * versions. What did not version was the busiest writer, `saveSkillBody`, and the live
 * `hub sync-skills` accept-local push. This module is the one place those writers record a body,
 * so the snapshot shape is defined once and the rollback in `skill-body-rollback.ts` reads exactly
 * what was written. There is deliberately no second table: one history, one rollback discipline.
 *
 * Every row here is appended with `appendResourceVersion` and cites the writer's OWN receipt in
 * `sourceReceiptIds` — the same "attach the version to the single receipt the mutation produced"
 * contract the unified mutation envelope uses — instead of minting a second
 * `hub_record_resource_version` receipt per body write.
 */

/**
 * How many rows of one skill's lineage a body writer or the rollback reads, newest first. The
 * refresh never loads this: the hydrated `versionLedger` facet is the per-lineage HEAD projection
 * (`resource_version_heads`), so a longer history costs nothing on the hot path. This window only
 * bounds the scoped, on-demand read.
 */
export const SKILL_BODY_VERSION_HISTORY_WINDOW = 50;

/**
 * Which writer produced a skill body version. Recorded in the snapshot as `writer`. `converge-hub`
 * rows are written by the reconciler (`skill-sync/reconcile.ts`) with its own N1 snapshot shape;
 * `checkpoint-rollback` marks a version-ledger checkpoint restore (`versioning.ts`), which records
 * a past state without rewriting the skill and so is not part of the body history.
 */
export type SkillBodyVersionWriter = "save" | "merge" | "baseline" | "sync-accept-local" | "rollback" | "converge-hub" | "checkpoint-rollback";

/** The store surface a body writer needs to record a version. */
export interface SkillBodyVersionStore {
  snapshot(): HubDataset;
  appendResourceVersion(version: ResourceVersionRecord): ResourceVersionRecord;
  /**
   * The scoped, on-demand lineage read (`VersionLedger.listResourceVersionHistory`). Optional: a
   * store without it answers from its in-process snapshot, which on Supabase holds only the
   * hydrated heads (or nothing, when the facet was not requested).
   */
  listResourceVersionHistory?(input: {
    workspaceId: UUID;
    projectId?: UUID;
    resourceKind: VersionedResourceKind;
    resourceId: UUID;
    limit?: number;
  }): Promise<ResourceVersionRecord[]>;
}

function hubRevisionOf(skill: SkillCandidate): number {
  const raw = skill.draftManifest?.version;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  const parsed = typeof raw === "string" ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * The snapshot every body writer records. A superset of `converge-hub`'s N1 shape
 * (`skillId`, `name`, `status`, `origin`, `draftContent`, `contentSha`, `hubRevision`) plus the two
 * fields a save rewrites beside the body — `description` and `triggerReason` — so a rollback can
 * restore all three. `contentSha` is computed here from the bytes, never taken from a caller.
 */
export function skillBodyVersionSnapshot(
  skill: SkillCandidate,
  input: { writer: SkillBodyVersionWriter; extras?: Record<string, unknown> }
): Record<string, unknown> {
  const body = skill.draftContent ?? "";
  return {
    ...(input.extras ?? {}),
    skillId: skill.id,
    name: skill.name,
    status: skill.status,
    origin: skill.origin,
    draftContent: body,
    description: skill.description,
    triggerReason: skill.triggerReason,
    contentSha: skillContentDigest(body),
    hubRevision: hubRevisionOf(skill),
    writer: input.writer
  };
}

/** The recorded state of one skill version, as far as that version recorded it. */
export interface SkillBodyVersionState {
  body: string;
  contentSha: string;
  /** Absent when the version did not record it (lifecycle, gardener and pre-wave2-0924 converge-hub rows). */
  description?: string;
  triggerReason?: string;
}

/**
 * The body state a skill resource version carries, or `undefined` for a skill version that records
 * no body (status-only rows such as the web dashboard's approve). Lifecycle, gardener and
 * converge-hub rows carry a body but no description/trigger; this reads what is there.
 */
export function skillBodyStateOfVersion(version: ResourceVersionRecord): SkillBodyVersionState | undefined {
  if (version.resourceKind !== "skill") return undefined;
  const snapshot = version.snapshot as Record<string, unknown> | undefined;
  // PRLAND-0923-F8: a `restore` row is a body write only when the skill body rollback wrote it
  // (`writer: "rollback"`, which also rewrites the skill). A version-ledger CHECKPOINT restore
  // copies an old snapshot into the ledger and leaves the skill row as it is, so it says nothing
  // about the live body. Counting it made it the head and every body rollback refuse
  // `body_changed_since` until the next save. Rows written before the fix carry the target's
  // copied tag instead of `checkpoint-rollback`, so this keys on "not the body rollback". The rule
  // also drops a third `restore` writer, lifecycle reactivate (`skill-forge/lifecycle.ts`), which
  // flips status and never changes the body, so skipping it loses nothing.
  if (version.operation === "restore" && snapshot?.writer !== "rollback") return undefined;
  const body = snapshot?.draftContent;
  if (typeof body !== "string") return undefined;
  const description = snapshot?.description;
  const triggerReason = snapshot?.triggerReason;
  return {
    body,
    contentSha: skillContentDigest(body),
    ...(typeof description === "string" ? { description } : {}),
    ...(typeof triggerReason === "string" ? { triggerReason } : {})
  };
}

/** Newest first by lineage sequence, then exact instant, then binary ID. */
export function newestSkillVersionsFirst(versions: readonly ResourceVersionRecord[]): ResourceVersionRecord[] {
  return [...versions].sort((left, right) => {
    const sequence = right.version - left.version;
    if (sequence !== 0 && Number.isFinite(sequence)) return sequence;
    const leftTime = isoInstantToEpochNanos(left.createdAt);
    const rightTime = isoInstantToEpochNanos(right.createdAt);
    if (leftTime !== null && rightTime !== null && leftTime !== rightTime) return leftTime > rightTime ? -1 : 1;
    if ((leftTime === null) !== (rightTime === null)) return leftTime === null ? 1 : -1;
    return right.id < left.id ? -1 : right.id > left.id ? 1 : 0;
  });
}

function inReadScope(version: ResourceVersionRecord, workspaceId: UUID, projectId?: UUID): boolean {
  if (version.workspaceId !== workspaceId) return false;
  return version.scope === "global" || (projectId !== undefined && version.projectId === projectId);
}

/**
 * One skill's body-carrying versions, newest first, from an in-process dataset. For synchronous
 * writers (the legacy sync applier) that cannot await a lineage read.
 */
export function skillBodyVersionsFromDataset(
  dataset: HubDataset,
  input: { workspaceId: UUID; projectId?: UUID; skillId: UUID }
): ResourceVersionRecord[] {
  return newestSkillVersionsFirst(
    dataset.resourceVersions.filter((version) =>
      version.resourceKind === "skill" &&
      version.resourceId === input.skillId &&
      inReadScope(version, input.workspaceId, input.projectId) &&
      skillBodyStateOfVersion(version) !== undefined
    )
  ).slice(0, SKILL_BODY_VERSION_HISTORY_WINDOW);
}

/**
 * One skill's body-carrying versions, newest first, read on demand through the store's scoped
 * lineage read when it has one (Supabase: one `resource_versions` query for this skill, bounded by
 * `SKILL_BODY_VERSION_HISTORY_WINDOW`), else from the in-process dataset.
 */
export async function loadSkillBodyVersions(
  store: Pick<SkillBodyVersionStore, "snapshot" | "listResourceVersionHistory">,
  input: { workspaceId: UUID; projectId?: UUID; skillId: UUID }
): Promise<ResourceVersionRecord[]> {
  if (!store.listResourceVersionHistory) return skillBodyVersionsFromDataset(store.snapshot(), input);
  const history = await store.listResourceVersionHistory({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    resourceKind: "skill",
    resourceId: input.skillId,
    limit: SKILL_BODY_VERSION_HISTORY_WINDOW
  });
  return newestSkillVersionsFirst(
    history.filter((version) =>
      version.resourceKind === "skill" &&
      version.resourceId === input.skillId &&
      inReadScope(version, input.workspaceId, input.projectId) &&
      skillBodyStateOfVersion(version) !== undefined
    )
  );
}

/**
 * Does recording a write over `prior` need a baseline row first?
 *
 * Yes unless the newest body version already records exactly `prior`'s state: the same bytes AND
 * the same description and trigger. That covers a skill minted or last written by a path that did
 * not version, a head written by converge-hub, lifecycle or gardener (bytes but no
 * description/trigger), and an unversioned metadata edit since the head. Without the baseline the
 * write's own row would be the only recorded state and a single-step rollback would restore the
 * wrong thing, or nothing.
 */
export function skillBodyBaselineNeeded(head: ResourceVersionRecord | undefined, prior: SkillCandidate): boolean {
  const state = head ? skillBodyStateOfVersion(head) : undefined;
  if (!state) return true;
  if (state.contentSha !== skillContentDigest(prior.draftContent ?? "")) return true;
  return state.description !== prior.description || state.triggerReason !== prior.triggerReason;
}

export interface AppendSkillBodyVersionInput {
  workspaceId: UUID;
  /**
   * The writing session's project. It does NOT scope the row — a version takes the skill's own
   * scope (`skillVersionProjectId`) — and is kept only so callers pass their scope uniformly.
   */
  projectId?: UUID;
  actorId: UUID;
  /** The row whose state is recorded — after the write for the write's own row. */
  skill: SkillCandidate;
  operation: ResourceVersionOperation;
  writer: SkillBodyVersionWriter;
  changeSummary: string;
  sourceReceiptIds: UUID[];
  extras?: Record<string, unknown>;
}

/**
 * The project a skill's versions are recorded under: the SKILL's own (undefined for a
 * workspace-global skill), never the writing session's. A version carries the skill's bytes, so it
 * shares the skill's audience; and `createResourceVersion` resolves the parent among global rows
 * plus the given project only, so a global skill versioned under each writer's project would split
 * into per-project chains (a second project's write restarting at version 1 with no parent) and a
 * history read from one project would miss the other's rows.
 */
export function skillVersionProjectId(skill: Pick<SkillCandidate, "scope" | "projectId">): UUID | undefined {
  return skill.scope === "project" ? skill.projectId : undefined;
}

/**
 * `createResourceVersion` resolves the parent among the rows in scope for the project it is given
 * (global rows plus that project's). A skill lineage can mix scopes — lifecycle actions, the
 * gardener, the web approve and converge-hub still stamp the CALLER's project on a skill version —
 * while the resource_versions chain guard (and the Supabase allocator) number the lineage as one
 * sequence per (workspace, kind, id). So the parent is resolved across every row of this skill's
 * lineage the dataset holds, whatever its scope; only the NEW row takes the skill's scope.
 */
function lineageWideDataset(dataset: HubDataset, workspaceId: UUID, skillId: UUID): HubDataset {
  const lineage = dataset.resourceVersions
    .filter((version) => version.workspaceId === workspaceId && version.resourceKind === "skill" && version.resourceId === skillId)
    .map((version) => ({ ...version, scope: "global" as const, projectId: undefined }));
  return { ...dataset, resourceVersions: lineage };
}

/** Append ONE skill body version through the existing versioning primitive. */
export function appendSkillBodyVersion(
  store: Pick<SkillBodyVersionStore, "snapshot" | "appendResourceVersion">,
  input: AppendSkillBodyVersionInput
): ResourceVersionRecord {
  const skillProjectId = skillVersionProjectId(input.skill);
  const built = createResourceVersion({
    dataset: lineageWideDataset(store.snapshot(), input.workspaceId, input.skill.id),
    workspaceId: input.workspaceId,
    // The skill's scope, not `input.projectId` (the writer's session): see skillVersionProjectId.
    projectId: skillProjectId,
    actorId: input.actorId,
    resourceKind: "skill",
    resourceId: input.skill.id,
    resourceName: input.skill.name,
    operation: input.operation,
    snapshot: skillBodyVersionSnapshot(input.skill, { writer: input.writer, extras: input.extras }),
    changeSummary: input.changeSummary,
    sourceReceiptIds: input.sourceReceiptIds
  });
  // `createResourceVersion` also composes a planned `hub_record_resource_version` receipt; it is
  // dropped on purpose. The row cites the writer's own receipt instead (see the module note).
  return store.appendResourceVersion(built.version);
}

/**
 * Record the pre-write state as a baseline row when the ledger's head does not already carry it
 * (`skillBodyBaselineNeeded`). Returns the appended row, or `undefined` when none was needed.
 */
export function ensureSkillBodyBaselineVersion(
  store: Pick<SkillBodyVersionStore, "snapshot" | "appendResourceVersion">,
  input: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    prior: SkillCandidate;
    /** The skill's body versions, newest first (`loadSkillBodyVersions`). */
    history: readonly ResourceVersionRecord[];
    sourceReceiptIds?: UUID[];
  }
): ResourceVersionRecord | undefined {
  if (!skillBodyBaselineNeeded(input.history[0], input.prior)) return undefined;
  return appendSkillBodyVersion(store, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    skill: input.prior,
    operation: "update",
    writer: "baseline",
    changeSummary: `Baseline of skill "${input.prior.name}" recorded before a body write, so the write can be rolled back.`,
    sourceReceiptIds: input.sourceReceiptIds ?? []
  });
}

/** True when a write changed anything a skill body version records for rollback. */
export function skillBodyStateChanged(prior: SkillCandidate | undefined, written: SkillCandidate): boolean {
  if (!prior) return true;
  return (prior.draftContent ?? "") !== (written.draftContent ?? "") ||
    prior.description !== written.description ||
    prior.triggerReason !== written.triggerReason;
}

export interface RecordSkillBodyWriteInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  /** The row as it was before the write; absent when the write minted the skill. */
  prior?: SkillCandidate;
  /** The row the write produced. */
  written: SkillCandidate;
  /** The skill's body versions before the write, newest first. */
  history: readonly ResourceVersionRecord[];
  writer: Exclude<SkillBodyVersionWriter, "baseline" | "rollback" | "checkpoint-rollback">;
  changeSummary: string;
  /** The writer's own receipt(s); every appended row cites them. */
  sourceReceiptIds: UUID[];
  extras?: Record<string, unknown>;
}

export interface RecordSkillBodyWriteResult {
  baseline?: ResourceVersionRecord;
  version?: ResourceVersionRecord;
}

/**
 * THE body-write recorder: a baseline row for the prior state when the ledger lacks it, then one
 * row for the written state. A write that changed none of body/description/trigger records
 * nothing — re-saving identical bytes is not a mutation, and a row for it would only add a step a
 * rollback has to skip.
 */
export function recordSkillBodyWrite(
  store: Pick<SkillBodyVersionStore, "snapshot" | "appendResourceVersion">,
  input: RecordSkillBodyWriteInput
): RecordSkillBodyWriteResult {
  if (!skillBodyStateChanged(input.prior, input.written)) return {};
  const baseline = input.prior
    ? ensureSkillBodyBaselineVersion(store, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        prior: input.prior,
        history: input.history,
        sourceReceiptIds: input.sourceReceiptIds
      })
    : undefined;
  const version = appendSkillBodyVersion(store, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    skill: input.written,
    operation: input.prior ? "update" : "create",
    writer: input.writer,
    changeSummary: input.changeSummary,
    sourceReceiptIds: input.sourceReceiptIds,
    extras: input.extras
  });
  return { ...(baseline ? { baseline } : {}), version };
}
