import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { persistResourceVersion } from "../src/supabase/repositories/versioning.js";
import type { ResourceVersionRecord } from "../src/types.js";

const migrationPath = fileURLToPath(new URL(
  "../../../supabase/migrations/20260713004000_atomic_resource_version_append.sql",
  import.meta.url
));

function version(id: string, contentHash: string): ResourceVersionRecord {
  return {
    id,
    workspaceId: "10000000-0000-4000-8000-000000000001",
    projectId: "20000000-0000-4000-8000-000000000001",
    scope: "project",
    resourceKind: "document",
    resourceId: "30000000-0000-4000-8000-000000000001",
    resourceName: "Concurrency fixture",
    version: 1,
    operation: "update",
    status: "active",
    actorId: "40000000-0000-4000-8000-000000000001",
    sourceReceiptIds: [],
    contentHash,
    snapshot: { contentHash },
    changeSummary: "concurrent write",
    createdAt: "2026-07-13T00:00:00.000Z"
  };
}

describe("atomic resource-version persistence", () => {
  it("pins database allocation, lock ordering, WORM insert, and service-role-only ACL", () => {
    const sql = readFileSync(migrationPath, "utf8");
    const idLockAt = sql.indexOf("'resource-version-id:' || p_id::text");
    const replayLookupAt = sql.indexOf("where id = p_id");
    const lineageLockAt = sql.indexOf("p_workspace_id::text || ':' || p_resource_kind::text");
    const headAt = sql.indexOf("order by version desc");
    const insertAt = sql.indexOf("insert into public.resource_versions");

    expect(sql).toContain("create or replace function public.append_resource_version_atomic");
    expect(sql).toContain("security definer");
    expect(sql).toContain("set search_path = ''");
    expect(idLockAt).toBeGreaterThan(0);
    expect(replayLookupAt).toBeGreaterThan(idLockAt);
    expect(lineageLockAt).toBeGreaterThan(replayLookupAt);
    expect(headAt).toBeGreaterThan(lineageLockAt);
    expect(insertAt).toBeGreaterThan(headAt);
    expect(sql.match(/pg_advisory_xact_lock/g)).toHaveLength(2);
    expect(sql.match(/replayed with different immutable content/g)).toHaveLength(1);
    expect(sql).toContain("coalesce(predecessor.version, 0) + 1");
    expect(sql).toContain("predecessor.id");
    expect(sql).toContain("predecessor.content_hash");
    expect(sql).toMatch(/revoke execute on function public\.append_resource_version_atomic[\s\S]+from public, anon, authenticated;/);
    expect(sql).toMatch(/grant execute on function public\.append_resource_version_atomic[\s\S]+to service_role;/);
  });

  it("accepts two stale process proposals and adopts distinct database-assigned chain rows", async () => {
    const allocated: Array<Record<string, unknown>> = [];
    let tail = Promise.resolve();
    const rpc = async (_name: string, args: Record<string, unknown>) => {
      let release!: () => void;
      const prior = tail;
      tail = new Promise<void>((resolve) => { release = resolve; });
      await prior;
      const predecessor = allocated.at(-1);
      const row = {
        id: args.p_id,
        workspace_id: args.p_workspace_id,
        project_id: args.p_project_id,
        owner_id: args.p_owner_id,
        scope: args.p_scope,
        resource_kind: args.p_resource_kind,
        resource_id: args.p_resource_id,
        resource_name: args.p_resource_name,
        version: allocated.length + 1,
        operation: args.p_operation,
        status: args.p_status,
        actor_id: args.p_actor_id,
        parent_version_id: predecessor?.id ?? null,
        source_receipt_ids: args.p_source_receipt_ids,
        content_hash: args.p_content_hash,
        previous_content_hash: predecessor?.content_hash ?? null,
        snapshot: args.p_snapshot,
        change_summary: args.p_change_summary,
        created_at: args.p_created_at
      };
      allocated.push(row);
      release();
      return { data: row, error: null };
    };
    const context = {
      client: { rpc },
      idAliases: new Map(),
      resolveActorRefs: async () => ({
        workspaceId: "10000000-0000-4000-8000-000000000001",
        projectId: "20000000-0000-4000-8000-000000000001",
        ownerId: "50000000-0000-4000-8000-000000000001",
        actorId: "40000000-0000-4000-8000-000000000001"
      }),
      resolveScope: async () => { throw new Error("actor scope expected"); },
      recordStoreWrite: () => undefined
    };
    const first = version("60000000-0000-4000-8000-000000000001", "hash-a");
    const second = version("60000000-0000-4000-8000-000000000002", "hash-b");

    await Promise.all([
      persistResourceVersion(context as never, first),
      persistResourceVersion(context as never, second)
    ]);

    expect([first.version, second.version].sort()).toEqual([1, 2]);
    const later = first.version === 2 ? first : second;
    const earlier = first.version === 1 ? first : second;
    expect(later.parentVersionId).toBe(earlier.id);
    expect(later.previousContentHash).toBe(earlier.contentHash);
  });

  it("fails closed when the atomic RPC returns no ledger row", async () => {
    const record = version("60000000-0000-4000-8000-000000000003", "hash-c");
    const context = {
      client: { rpc: async () => ({ data: null, error: null }) },
      idAliases: new Map(),
      resolveActorRefs: async () => ({
        workspaceId: record.workspaceId,
        projectId: record.projectId,
        ownerId: "50000000-0000-4000-8000-000000000001",
        actorId: record.actorId
      }),
      resolveScope: async () => { throw new Error("actor scope expected"); },
      recordStoreWrite: () => undefined
    };

    await expect(persistResourceVersion(context as never, record))
      .rejects.toThrow(/returned no resource version/i);
  });
});
