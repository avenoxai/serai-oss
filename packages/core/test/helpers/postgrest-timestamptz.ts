// PostgREST `timestamptz` rendering, reproduced for tests.
//
// An in-memory store round trip preserves the exact bytes a writer produced, so no in-memory
// suite can see what the production backend does to a hashed timestamp: PostgreSQL stores a
// `timestamptz` as a microsecond instant and PostgREST renders it back as ISO 8601 with a
// `+00:00` offset and trailing fractional zeros trimmed. `2026-09-20T21:33:43.666Z` comes back
// as `2026-09-20T21:33:43.666+00:00`, `…43.000Z` as `…43+00:00` (no fraction at all), and
// `…43.120Z` as `…43.12+00:00`. Same instant, different bytes — which is exactly what breaks a
// hash recomputed over a hydrated receipt.
//
// Tests that need that failure mode run their Supabase double through these helpers.
import { mapVersionRow } from "../../src/supabase/repositories/versioning.js";
import type { DbRecord } from "../../src/supabase/row-mappers.js";
import type { HubDataset, ResourceVersionRecord } from "../../src/types.js";

/** Columns of `tool_call_receipts` that PostgREST renders as `timestamptz`. */
export const POSTGREST_RECEIPT_TIMESTAMP_COLUMNS = Object.freeze(["started_at", "completed_at"]);

/**
 * Render an instant the way PostgREST renders a `timestamptz` column: UTC, `+00:00` offset,
 * microsecond field with trailing zeros trimmed and omitted entirely when it is zero.
 */
export function postgrestTimestamptz(value: string): string {
  const epochMilliseconds = Date.parse(value);
  if (!Number.isFinite(epochMilliseconds)) {
    throw new Error(`postgrestTimestamptz requires a parseable instant, received: ${value}`);
  }
  const iso = new Date(epochMilliseconds).toISOString();
  // `iso` is always `YYYY-MM-DDTHH:mm:ss.SSSZ`; pad the milliseconds out to PostgreSQL's six
  // stored digits before trimming so `.120` trims to `.12` and `.000` disappears.
  const microseconds = `${iso.slice(20, 23)}000`.replace(/0+$/u, "");
  return `${iso.slice(0, 19)}${microseconds ? `.${microseconds}` : ""}+00:00`;
}

/** Reformat the named `timestamptz` columns of one PostgREST row; other columns pass through. */
export function postgrestTimestampRow<T extends Record<string, unknown>>(
  row: T,
  columns: readonly string[] = POSTGREST_RECEIPT_TIMESTAMP_COLUMNS
): T {
  const reformatted: Record<string, unknown> = { ...row };
  for (const column of columns) {
    const value = reformatted[column];
    if (typeof value === "string" && value.length > 0) reformatted[column] = postgrestTimestamptz(value);
  }
  return reformatted as T;
}

/**
 * Re-render every durable timestamp a receipt-hash or recovery comparison reads back out of a
 * `timestamptz` column: `tool_call_receipts.started_at` / `.completed_at` and
 * `resource_versions.created_at`. Models "this process restarted and hydrated the durable rows"
 * for stores that take a `HubDataset` snapshot instead of a Supabase client.
 */
export function postgrestHydratedDataset(dataset: HubDataset): HubDataset {
  const hydrated = structuredClone(dataset);
  hydrated.receipts = hydrated.receipts.map((receipt) => ({
    ...receipt,
    startedAt: postgrestTimestamptz(receipt.startedAt),
    ...(receipt.completedAt === undefined
      ? {}
      : { completedAt: postgrestTimestamptz(receipt.completedAt) })
  }));
  hydrated.resourceVersions = hydrated.resourceVersions.map((version) => ({
    ...version,
    createdAt: postgrestTimestamptz(version.createdAt)
  }));
  return hydrated;
}

/** The `resource_versions` columns {@link mapVersionRow} reads, as PostgREST would return them. */
function resourceVersionRow(version: ResourceVersionRecord): DbRecord {
  return {
    id: version.id,
    workspace_id: version.workspaceId,
    project_id: version.projectId ?? null,
    scope: version.scope,
    resource_kind: version.resourceKind,
    resource_id: version.resourceId,
    resource_name: version.resourceName,
    version: version.version,
    operation: version.operation,
    status: version.status,
    actor_id: version.actorId ?? null,
    parent_version_id: version.parentVersionId ?? null,
    source_receipt_ids: version.sourceReceiptIds,
    content_hash: version.contentHash,
    previous_content_hash: version.previousContentHash ?? null,
    snapshot: version.snapshot,
    change_summary: version.changeSummary,
    created_at: postgrestTimestamptz(version.createdAt)
  };
}

/**
 * Round-trip resource versions through a real durable read: serialise each record into the
 * `resource_versions` row PostgREST would return (with `created_at` re-spelled the way PostgreSQL
 * renders a `timestamptz`) and hydrate it back through the REAL {@link mapVersionRow}.
 *
 * Unlike {@link postgrestHydratedDataset}, which models the stored BYTES, this exercises the
 * production mapper, so a test built on it fails if that mapper stops canonicalising.
 */
export function postgrestHydratedResourceVersions(
  versions: readonly ResourceVersionRecord[]
): ResourceVersionRecord[] {
  return versions.map((version) => mapVersionRow(resourceVersionRow(version)));
}
