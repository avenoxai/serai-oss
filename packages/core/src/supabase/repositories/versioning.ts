import type { SupabaseStoreContext } from "../context.js";
import {
  deterministicUuid,
  getRowArray,
  getRowNumber,
  getRowObject,
  getRowString,
  isUuid,
  projectScopedRows,
  rowScope,
  scopedRow,
  type DbRecord
} from "../row-mappers.js";
import { canonicalReceiptTimestamp } from "../../receipt.js";
import { assertAppendOnlyResourceVersion } from "../../store/internal.js";
import type { AppendResourceVersionOptions } from "../../contracts/kernel-ledgers.js";
import {
  assertResourceVersionOptions,
  ResourceVersionCapabilityError,
  RESOURCE_VERSION_CAS_CAPABILITY
} from "../../store/schema-compatibility.js";
import {
  isSchemaCapabilityAbsentError,
  markSchemaCapability,
  noteResourceVersionCasRejection,
  schemaCapabilityCompatibility,
  supabaseSchemaCompatibility
} from "../schema-capabilities.js";
import type { FeatureCheckpoint, ResourceVersionRecord, UUID } from "../../types.js";

const RESOURCE_VERSION_READ_CHUNK_SIZE = 200;

/**
 * The dedicated SQLSTATE `append_resource_version_atomic` raises when the caller named an expected
 * parent and the lineage head has moved. Deliberately outside every transient class
 * (`store/transient-retry.ts`): a CAS loss is a caller decision to re-plan, never a retry.
 */
export const RESOURCE_VERSION_CAS_SQLSTATE = "P0007";

/** A resource-version append refused because the lineage head was not what the caller expected. */
export class ResourceVersionConflictError extends Error {
  readonly code = RESOURCE_VERSION_CAS_SQLSTATE;
  readonly transient = false;
  readonly resourceKind: string;
  readonly resourceId: string;
  readonly expectedParentVersion: number;

  constructor(input: {
    resourceKind: string;
    resourceId: string;
    expectedParentVersion: number;
    detail: string;
  }) {
    super(
      `resource version append for ${input.resourceKind} ${input.resourceId} expected parent version ${input.expectedParentVersion}: ${input.detail}`
    );
    this.name = "ResourceVersionConflictError";
    this.resourceKind = input.resourceKind;
    this.resourceId = input.resourceId;
    this.expectedParentVersion = input.expectedParentVersion;
  }
}

function isResourceVersionCasConflict(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  return (error as { code?: unknown }).code === RESOURCE_VERSION_CAS_SQLSTATE;
}

function mergeLoadedResourceVersion(ctx: SupabaseStoreContext, version: ResourceVersionRecord): ResourceVersionRecord {
  const existing = ctx.dataset.resourceVersions.find((item) => item.id === version.id);
  if (existing) return assertAppendOnlyResourceVersion(existing, version);
  ctx.dataset.resourceVersions.push(version);
  return version;
}

export function appendResourceVersion(
  ctx: SupabaseStoreContext,
  version: ResourceVersionRecord,
  options?: AppendResourceVersionOptions
): ResourceVersionRecord {
  // Validated BEFORE the dataset is touched, so a malformed expectation cannot leave a row in the
  // in-memory projection that no persist will ever carry.
  const persistenceOptions = options ? { ...options } : undefined;
  assertResourceVersionOptions(supabaseSchemaCompatibility(ctx.client), persistenceOptions);
  const existing = ctx.dataset.resourceVersions.find((item) => item.id === version.id);
  if (existing) return assertAppendOnlyResourceVersion(existing, version);
  ctx.dataset.resourceVersions.push(version);
  // The CAS rides the queued persist, so a loss surfaces at flush — `flushRuntimeStore()` stays the
  // point where `{id, revision}` becomes trustworthy, exactly as before.
  ctx.enqueue(() => persistResourceVersion(ctx, version, persistenceOptions));
  return version;
}

export async function ensureResourceVersionsLoaded(
  ctx: SupabaseStoreContext,
  versionIds: UUID[]
): Promise<ResourceVersionRecord[]> {
  const uniqueIds = [...new Set(versionIds)];
  if (uniqueIds.length === 0) return [];

  const loadedIds = new Set(ctx.dataset.resourceVersions.map((version) => version.id));
  const missingIds = uniqueIds.filter((id) => !loadedIds.has(id));
  for (let offset = 0; offset < missingIds.length; offset += RESOURCE_VERSION_READ_CHUNK_SIZE) {
    const chunk = missingIds.slice(offset, offset + RESOURCE_VERSION_READ_CHUNK_SIZE);
    const rows = await ctx.selectRows("resource_versions", "*", (query) => query.in("id", chunk));
    for (const row of rows) mergeLoadedResourceVersion(ctx, mapVersionRow(row));
  }

  const resolvedById = new Map(ctx.dataset.resourceVersions.map((version) => [version.id, version]));
  return uniqueIds.flatMap((id) => {
    const version = resolvedById.get(id);
    return version ? [version] : [];
  });
}

export async function listResourceVersionHistory(
  ctx: SupabaseStoreContext,
  input: {
    workspaceId: UUID;
    projectId?: UUID;
    resourceKind: ResourceVersionRecord["resourceKind"];
    resourceId: UUID;
    limit?: number;
  }
): Promise<ResourceVersionRecord[]> {
  const rows = await ctx.selectRows("resource_versions", "*", (query) => {
    let scoped = projectScopedRows(
      query
        .eq("workspace_id", input.workspaceId)
        .eq("resource_kind", input.resourceKind)
        .eq("resource_id", input.resourceId),
      input.projectId
    ).order("version", { ascending: false });
    if (input.limit !== undefined) scoped = scoped.limit(Math.max(0, input.limit));
    return scoped;
  });
  return rows.map(mapVersionRow).map((version) => mergeLoadedResourceVersion(ctx, version));
}

export async function persistResourceVersion(
  ctx: SupabaseStoreContext,
  version: ResourceVersionRecord,
  options?: AppendResourceVersionOptions
) {
  const expectedParentVersion = assertResourceVersionOptions(supabaseSchemaCompatibility(ctx.client), options);
  const refs = version.actorId ? await ctx.resolveActorRefs({ ...version, actorId: version.actorId }) : await ctx.resolveScope(version.workspaceId, version.projectId);
  const requestedId = version.id;
  const casRequested = expectedParentVersion !== undefined;
  const params: Record<string, unknown> = {
    p_id: isUuid(version.id) ? version.id : deterministicUuid(`version:${version.id}`),
    p_workspace_id: refs.workspaceId,
    p_project_id: refs.projectId ?? null,
    p_owner_id: refs.ownerId,
    p_scope: version.scope,
    p_resource_kind: version.resourceKind,
    p_resource_id: isUuid(version.resourceId) ? version.resourceId : deterministicUuid(`resource:${version.resourceKind}:${version.resourceId}`),
    p_resource_name: version.resourceName,
    p_operation: version.operation,
    p_status: version.status,
    p_actor_id: "actorId" in refs ? refs.actorId : null,
    p_source_receipt_ids: version.sourceReceiptIds.filter(isUuid),
    p_content_hash: version.contentHash,
    p_snapshot: version.snapshot,
    p_change_summary: version.changeSummary,
    p_created_at: version.createdAt
  };

  const call = async (withCas: boolean): Promise<DbRecord> => {
    ctx.recordStoreWrite("append_resource_version_atomic", "rpc");
    // Keep the RPC name on the same line as `.rpc(`: the persisted-table source scan in
    // agent-enrollment-rehome-contract.test.ts matches `rpc("append_resource_version_atomic"` to
    // prove this store still persists resource_versions, and a wrapped call hides it.
    const callParams = withCas ? { ...params, p_expected_parent_version: expectedParentVersion } : params;
    const { data, error } = await ctx.client.rpc("append_resource_version_atomic", callParams);
    if (error) {
      // Only a call that actually carried an expectation can lose a CAS. Converting on the legacy
      // path would invent an `expectedParentVersion` the caller never named.
      if (withCas && expectedParentVersion !== undefined && isResourceVersionCasConflict(error)) {
        noteResourceVersionCasRejection(ctx.client);
        throw new ResourceVersionConflictError({
          resourceKind: version.resourceKind,
          resourceId: version.resourceId,
          expectedParentVersion,
          detail: error.message
        });
      }
      // Attribute the raw provider error before adding our RPC name to its message. Otherwise
      // an unrelated missing column inside the function would appear to name the CAS seam.
      if (withCas && isSchemaCapabilityAbsentError(RESOURCE_VERSION_CAS_CAPABILITY, error)) {
        markSchemaCapability(RESOURCE_VERSION_CAS_CAPABILITY, "absent", ctx.client);
        throw new ResourceVersionCapabilityError(
          "supabase", schemaCapabilityCompatibility(RESOURCE_VERSION_CAS_CAPABILITY, ctx.client), "cas-request"
        );
      }
      // The code is preserved so the capability probe can see a PGRST202/42883 signature miss
      // rather than having to read it back out of the prose.
      throw Object.assign(
        new Error(`append_resource_version_atomic rpc failed: ${error.message}`),
        { code: (error as { code?: string }).code }
      );
    }
    const row = Array.isArray(data) ? data[0] : data;
    if (!row || typeof row !== "object") {
      throw new Error("append_resource_version_atomic rpc returned no resource version.");
    }
    return row as DbRecord;
  };

  // A caller-supplied expectation is never dropped. Unknown presence may attempt the actual
  // guarded request; missing schema refuses it, while success proves signature presence only.
  const row = await call(casRequested);
  if (casRequested) markSchemaCapability(RESOURCE_VERSION_CAS_CAPABILITY, "present", ctx.client);
  const persisted = mapVersionRow(row);
  if (requestedId !== persisted.id) ctx.idAliases.set(requestedId, persisted.id);
  // The caller owns this object and the in-memory dataset stores the same reference. Updating it
  // after the RPC makes the database-assigned version/parent/hash visible before flush returns.
  Object.assign(version, persisted);
}

export async function persistCheckpoint(ctx: SupabaseStoreContext, checkpoint: FeatureCheckpoint) {
  const refs = checkpoint.actorId ? await ctx.resolveActorRefs({ ...checkpoint, actorId: checkpoint.actorId }) : await ctx.resolveScope(checkpoint.workspaceId, checkpoint.projectId);
  const checkpointId = isUuid(checkpoint.id) ? checkpoint.id : deterministicUuid(`checkpoint:${checkpoint.id}`);
  await ctx.upsert("checkpoints", {
    id: checkpointId,
    ...scopedRow(refs, checkpoint),
    owner_id: refs.ownerId,
    name: checkpoint.name,
    description: checkpoint.description ?? null,
    actor_id: "actorId" in refs ? refs.actorId : null,
    status: checkpoint.status,
    resource_kinds: checkpoint.resourceKinds,
    source_receipt_ids: checkpoint.sourceReceiptIds.filter(isUuid),
    checkpoint_hash: checkpoint.checkpointHash,
    previous_checkpoint_hash: checkpoint.previousCheckpointHash ?? null,
    created_at: checkpoint.createdAt
  });
  for (const versionId of checkpoint.versionIds.filter(isUuid)) {
    await ctx.upsert("checkpoint_items", {
      id: deterministicUuid(`checkpoint-item:${checkpointId}:${versionId}`),
      workspace_id: refs.workspaceId,
      project_id: refs.projectId ?? null,
      scope: checkpoint.scope,
      checkpoint_id: checkpointId,
      version_id: versionId
    });
  }
}

export function mapVersionRow(row: DbRecord): ResourceVersionRecord {
  return {
    ...rowScope(row),
    id: String(row.id),
    resourceKind: String(row.resource_kind) as ResourceVersionRecord["resourceKind"],
    resourceId: String(row.resource_id),
    resourceName: String(row.resource_name),
    version: getRowNumber(row, "version"),
    operation: String(row.operation) as ResourceVersionRecord["operation"],
    status: String(row.status) as ResourceVersionRecord["status"],
    actorId: getRowString(row, "actor_id"),
    parentVersionId: getRowString(row, "parent_version_id"),
    sourceReceiptIds: getRowArray(row, "source_receipt_ids"),
    contentHash: String(row.content_hash),
    previousContentHash: getRowString(row, "previous_content_hash"),
    snapshot: getRowObject(row, "snapshot"),
    changeSummary: String(row.change_summary ?? ""),
    // Same class as the receipt timestamps: tool-catalog reconcile compares this value
    // byte-for-byte (stableJson) against a `versionCreatedAt` captured in receipt metadata as
    // canonical ISO-Z, and assertAppendOnlyResourceVersion compares a hydrated row against an
    // in-memory one. PostgREST's `+00:00` rendering made both reject the same instant.
    createdAt: canonicalReceiptTimestamp(String(row.created_at))
  };
}
