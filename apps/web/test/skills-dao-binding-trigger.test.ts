import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createIsolatedLiveScope,
  createSupabaseTestClient,
  expectSupabaseOk,
  hasDisposableSupabaseEnv
} from "../../../packages/core/test/helpers/live-supabase";

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SERAI_ALLOW_SHARED_SUPABASE_SMOKE"
];
const DISPOSABLE_DB_SKIP_REASON =
  "SKIPPED: no disposable Supabase configuration; provide a localhost/127.0.0.1 stack or explicitly allow shared smoke";
const disposableDatabaseConfigured = hasDisposableSupabaseEnv();

function defineTriggerSuite() {
  const originalEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) originalEnv[key] = process.env[key];
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
  });

  it("creates the matching seat-private binding after a skill candidate insert", async () => {
    const client = createSupabaseTestClient();
    const scope = await createIsolatedLiveScope(client);
    const candidateId = randomUUID();
    try {
      await expectSupabaseOk(
        "skill candidate insert",
        client.from("skill_candidates").insert({
          id: candidateId,
          workspace_id: scope.workspaceId,
          project_id: scope.projectId,
          owner_id: scope.ownerId,
          scope: "project",
          actor_id: scope.actorId,
          name: `Trigger binding proof ${candidateId}`,
          description: "Disposable execution proof for the skill candidate audience trigger.",
          trigger_reason: "Verify the live database trigger owns the default resource binding.",
          status: "candidate",
          origin: "agent",
          source_receipt_ids: [],
          evidence: {},
          metadata: {},
          revision: 0,
          draft_manifest: {},
          validation_result: {},
          canonical_key: `${scope.workspaceId}:${scope.projectId}:trigger-binding-${candidateId}`
        })
      );

      const { data: binding, error } = await client
        .from("resource_scope_bindings")
        .select("workspace_id, resource_kind, resource_id, audience, seat_owner_id, project_id, created_by")
        .eq("workspace_id", scope.workspaceId)
        .eq("resource_kind", "skill")
        .eq("resource_id", candidateId)
        .single();

      expect(error).toBeNull();
      expect(binding).toEqual({
        workspace_id: scope.workspaceId,
        resource_kind: "skill",
        resource_id: candidateId,
        audience: "seat-private",
        seat_owner_id: scope.ownerId,
        project_id: scope.projectId,
        created_by: scope.ownerId
      });
    } finally {
      await expectSupabaseOk(
        "resource binding cleanup",
        client
          .from("resource_scope_bindings")
          .delete()
          .eq("workspace_id", scope.workspaceId)
          .eq("resource_kind", "skill")
          .eq("resource_id", candidateId)
      );
      await expectSupabaseOk(
        "skill candidate cleanup",
        client.from("skill_candidates").delete().eq("workspace_id", scope.workspaceId).eq("id", candidateId)
      );
      await scope.cleanup();
    }
  }, 30_000);
}

if (disposableDatabaseConfigured) {
  describe("skill candidate resource binding trigger", defineTriggerSuite);
} else {
  describe.skip(`skill candidate resource binding trigger (${DISPOSABLE_DB_SKIP_REASON})`, defineTriggerSuite);
}
