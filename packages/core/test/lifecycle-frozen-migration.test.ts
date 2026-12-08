import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const migration = readFileSync(resolve(
  process.cwd(),
  "../../supabase/migrations/20260725190000_lifecycle_frozen_system_maintenance.sql"
), "utf8").toLowerCase();

const benchContentHashMigration = readFileSync(resolve(
  process.cwd(),
  "../../supabase/migrations/20260808161000_bench_compaction_content_hash.sql"
), "utf8").toLowerCase();

const warRoomWormMigration = readFileSync(resolve(
  process.cwd(),
  "../../supabase/migrations/20260912060847_war_room_worm_and_legacy_purge_fence.sql"
), "utf8").toLowerCase();

describe("frozen system-maintenance migration", () => {
  it("serializes every global apply with active legal-hold receipts across all tenants", () => {
    const guard = migration.slice(
      migration.indexOf("create or replace function public.try_parse_lifecycle_timestamp"),
      migration.indexOf("create or replace function public.plan_frozen_policy_retention")
    );
    expect(guard).toContain("lock table public.tool_call_receipts in share row exclusive mode");
    expect(guard).toContain("metadata -> 'lifecyclehold'");
    expect(guard).toContain("metadata -> 'lifecycleholdrelease' ->> 'holdid'");
    expect(guard).toContain("hold_receipt.tool_name = 'hub_lifecycle_hold_create'");
    expect(guard).toContain("release_receipt.tool_name = 'hub_lifecycle_hold_release'");
    expect(guard).toContain("release_receipt.workspace_id = active_hold.workspace_id");
    expect(guard).toContain("release_receipt.project_id is not distinct from active_hold.project_id");
    expect(guard).toContain("coalesce(hold_receipt.metadata ->> 'origin', '') <> 'manual'");
    expect(guard).toContain("public.try_parse_lifecycle_timestamp");
    expect(guard).toContain("jsonb_typeof(hold_receipt.metadata -> 'lifecyclehold' -> 'createdat') = 'string'");
    expect(guard).not.toContain("and active_hold.created_at is not null");
    expect(guard).toContain(") >= active_hold.created_at");
    expect(guard).toContain("active_hold.created_at is null\n      or active_hold.expires_at_text is null");
    expect(guard).toContain("or active_hold.expires_at is null");
    expect(guard).toContain("statement_timestamp()");
    expect(guard).toContain("global lifecycle maintenance is blocked by an active lifecycle hold");
    expect(
      migration.match(/perform public\.assert_no_active_global_lifecycle_holds\(\)/g)
    ).toHaveLength(4);
    expect(
      migration.match(/'active_global_hold_count', public\.active_global_lifecycle_hold_count\(\)/g)
    ).toHaveLength(4);
  });

  it.each([
    "policy",
    "hub_event",
    "agent_enrollment"
  ])("pairs the %s retention planner with an exact candidate coverage hash", (family) => {
    expect(migration).toContain(`function public.plan_frozen_${family}_retention`);
    expect(migration).toContain(`function public.apply_frozen_${family}_retention`);
  });

  it("deletes global candidates only through the verified temporary id sets", () => {
    expect(migration).toContain("using pg_temp.serai_policy_apply_candidates candidate");
    expect(migration).toContain("using pg_temp.serai_event_apply_candidates candidate");
    expect(migration).toContain("from pg_temp.serai_enrollment_apply_candidates");
    expect(migration).toContain("using pg_temp.serai_bench_apply_candidates candidate");
    expect(migration).toContain("using pg_temp.serai_receipt_drop_candidates candidate");
    expect(migration).toContain("coverage changed after planning");
  });

  it("requires matching hourly and daily rollups before deleting raw bench spans", () => {
    expect(migration).toContain("(values ('hour'::text), ('day'::text))");
    expect(migration).toContain("'bench.rollup.count'");
    expect(migration).toContain("'sourcehash'");
    expect(migration).toContain("'sourcecount'");
    expect(migration).toContain("bench compaction is missing % hourly/day rollup group(s)");
  });

  it("re-attests the closed receipt row set before the scoped WORM opt-out", () => {
    const dropFunction = migration.slice(
      migration.indexOf("create or replace function public.drop_frozen_tool_receipt_partition")
    );
    expect(dropFunction).toContain("p_expected_row_ids_hash");
    expect(dropFunction).toContain("order by started_at, id");
    expect(dropFunction).toContain("cold-tier hot receipt set does not match the restore-verified manifest");
    expect(dropFunction.indexOf("v_row_ids_hash is distinct from p_expected_row_ids_hash"))
      .toBeLessThan(dropFunction.indexOf("set_config('serai.allow_receipt_delete', 'on', true)"));
  });

  it("serializes the cold-tier drop with matching scoped holds inside the delete transaction", () => {
    const dropFunction = migration.slice(
      migration.indexOf("create or replace function public.drop_frozen_tool_receipt_partition")
    );
    expect(dropFunction).toContain("p_manifest_id text");
    expect(dropFunction).toContain("p_registry_id text");
    expect(dropFunction).toContain("p_object_path text");
    expect(dropFunction).toContain("perform public.assert_no_active_scoped_lifecycle_holds(");
    expect(dropFunction.indexOf("perform public.assert_no_active_scoped_lifecycle_holds("))
      .toBeLessThan(dropFunction.indexOf("create temporary table serai_receipt_drop_candidates"));
    const scopedGuard = migration.slice(
      migration.indexOf("create or replace function public.assert_no_active_scoped_lifecycle_holds"),
      migration.indexOf("create or replace function public.plan_frozen_policy_retention")
    );
    expect(scopedGuard).toContain("lock table public.tool_call_receipts in share row exclusive mode");
    expect(scopedGuard).toContain("active_hold.workspace_id = p_workspace_id");
    expect(scopedGuard).toContain("active_hold.project_id is not distinct from p_project_id");
    expect(scopedGuard).toContain("public.lifecycle_glob_matches(active_hold.artifact_pattern, p_artifact_path)");
    expect(scopedGuard).toContain("cold-tier hot receipt drop is blocked by an active lifecycle hold");
  });

  it("refuses to delete authoritative lifecycle hold-create or hold-release control receipts", () => {
    const dropFunction = migration.slice(
      migration.indexOf("create or replace function public.drop_frozen_tool_receipt_partition")
    );
    expect(dropFunction).toContain("v_authoritative_lifecycle_control_receipts");
    expect(dropFunction).toContain("join pg_temp.serai_receipt_drop_candidates candidate");
    expect(dropFunction).toContain("candidate.id = receipt.id");
    expect(dropFunction).toContain("receipt.tool_name = 'hub_lifecycle_hold_create'");
    expect(dropFunction).toContain("receipt.tool_name = 'hub_lifecycle_hold_release'");
    expect(dropFunction).toContain("receipt.metadata -> 'lifecyclehold' ->> 'workspaceid' = receipt.workspace_id::text");
    expect(dropFunction).toContain("receipt.metadata -> 'lifecyclehold' ->> 'createdby' = receipt.actor_id::text");
    expect(dropFunction).toContain("public.try_parse_lifecycle_timestamp(");
    expect(dropFunction).toContain("authoritative lifecycle hold control receipt(s)");
    expect(dropFunction.indexOf("v_authoritative_lifecycle_control_receipts > 0"))
      .toBeLessThan(dropFunction.indexOf("set_config('serai.allow_receipt_delete', 'on', true)"));
  });

  it("catalog-locks and checks every receipt foreign key before the WORM opt-out", () => {
    const dropFunction = migration.slice(
      migration.indexOf("create or replace function public.drop_frozen_tool_receipt_partition")
    );
    expect(dropFunction).toContain("from pg_catalog.pg_constraint fk");
    expect(dropFunction).toContain("fk.confrelid = 'public.tool_call_receipts'::regclass");
    expect(dropFunction).toContain("pg_catalog.array_length(fk.conkey, 1)");
    expect(dropFunction).toContain("v_dependency.referenced_column_name <> 'id'");
    expect(dropFunction).toContain("'lock table %i.%i in share row exclusive mode'");
    expect(dropFunction).toContain("'on candidate.id = dependency.%i'");
    expect(dropFunction).toContain("v_dependency_references > 0");
    expect(dropFunction).toContain("dependent row(s) at %.%");
    expect(dropFunction.indexOf("for v_dependency in"))
      .toBeLessThan(dropFunction.indexOf("set_config('serai.allow_receipt_delete', 'on', true)"));
  });

  it("keeps every new definer RPC service-role-only", () => {
    const functions = [
      "try_parse_lifecycle_timestamp(text)",
      "active_lifecycle_holds()",
      "active_global_lifecycle_hold_count()",
      "assert_no_active_global_lifecycle_holds()",
      "lifecycle_glob_matches(text, text)",
      "assert_no_active_scoped_lifecycle_holds(uuid, uuid, text, text, text)",
      "plan_frozen_policy_retention(timestamptz, timestamptz)",
      "apply_frozen_policy_retention(timestamptz, timestamptz, text)",
      "plan_frozen_hub_event_retention(timestamptz, timestamptz)",
      "apply_frozen_hub_event_retention(timestamptz, timestamptz, text)",
      "plan_frozen_agent_enrollment_retention(timestamptz, timestamptz)",
      "apply_frozen_agent_enrollment_retention(timestamptz, timestamptz, text)",
      "plan_bench_telemetry_compaction(timestamptz, timestamptz)",
      "apply_frozen_bench_telemetry_compaction(timestamptz, timestamptz, text)",
      "drop_frozen_tool_receipt_partition(uuid, uuid, text, text, text, text, bigint, text, text)"
    ];
    for (const signature of functions) {
      expect(migration).toContain(
        `revoke execute on function public.${signature}\n  from public, anon, authenticated`
      );
      expect(migration).toContain(
        `grant execute on function public.${signature}\n  to service_role`
      );
    }
  });
});

describe("G03 frozen hook-retention successor", () => {
  const plan = warRoomWormMigration.slice(
    warRoomWormMigration.indexOf("create or replace function public.plan_frozen_hub_event_retention"),
    warRoomWormMigration.indexOf("create or replace function public.apply_frozen_hub_event_retention")
  );
  const apply = warRoomWormMigration.slice(
    warRoomWormMigration.indexOf("create or replace function public.apply_frozen_hub_event_retention")
  );

  it("binds exact membership and full row content to one deterministic fingerprint", () => {
    expect(warRoomWormMigration).toContain("function public.hook_event_retention_fingerprint");
    expect(warRoomWormMigration).toContain("to_jsonb(p_event) - 'created_at'");
    expect(warRoomWormMigration).toContain("'created_at_epoch_us'");
    expect(plan).toContain("public.hook_event_retention_fingerprint(event)");
    expect(apply).toContain("public.hook_event_retention_fingerprint(event)");
    expect(warRoomWormMigration.match(/'serai-hook-retention-v2\|'/g)).toHaveLength(2);
    expect(plan).toContain("relation_name || ':' || id::text || ':' || row_fingerprint");
    expect(apply).toContain("relation_name || ':' || id::text || ':' || row_fingerprint");
  });

  it("preserves hold/checkpoint refusal and freezes content through exact-row deletion", () => {
    expect(apply).toContain("perform public.assert_no_active_global_lifecycle_holds()");
    expect(apply).toContain("lock table public.hook_events in share row exclusive mode");
    expect(apply).toContain("lock table public.hook_closeout_checkpoints in share row exclusive mode");
    for (const definition of [plan, apply]) {
      expect(definition).toContain("from public.hook_closeout_checkpoints checkpoint");
      expect(definition).toContain("checkpoint.hook_event_id = event.id");
    }
    expect(apply).toContain("public.hook_event_retention_fingerprint(event) = candidate.row_fingerprint");
    expect(apply).toContain("v_hooks is distinct from v_expected_hooks");
    expect(apply).toContain("hub event retention content changed during apply");
  });

  it("does not alter the separate DB04 receipt serialization lock", () => {
    expect(warRoomWormMigration).not.toContain("create or replace function public.assert_no_active_global_lifecycle_holds");
    expect(migration).toContain("lock table public.tool_call_receipts in share row exclusive mode");
  });
});

describe("bench compaction content-hash hardening migration", () => {
  const fingerprint = benchContentHashMigration.slice(
    benchContentHashMigration.indexOf("create or replace function public.bench_compaction_row_fingerprint"),
    benchContentHashMigration.indexOf("create or replace function public.plan_bench_telemetry_compaction")
  );
  const plan = benchContentHashMigration.slice(
    benchContentHashMigration.indexOf("create or replace function public.plan_bench_telemetry_compaction"),
    benchContentHashMigration.indexOf("create or replace function public.apply_frozen_bench_telemetry_compaction")
  );
  const apply = benchContentHashMigration.slice(
    benchContentHashMigration.indexOf("create or replace function public.apply_frozen_bench_telemetry_compaction")
  );

  it("binds same-id value and dimension mutations into the frozen coverage hash", () => {
    for (const fragment of [
      "'id', p_id",
      "'atepoch', pg_catalog.date_part('epoch', p_at)::text",
      "'createdatepoch', pg_catalog.date_part('epoch', p_created_at)::text",
      "'workspaceid', p_workspace_id",
      "'projectid', p_project_id",
      "'surface', p_surface",
      "'unitkind', p_unit_kind",
      "'unitname', p_unit_name",
      "'durationms', p_duration_ms",
      "'status', p_status",
      "'samplerate', p_sample_rate",
      "'tool', p_tool_dim",
      "'experiment', p_experiment_dim"
    ]) {
      expect(fingerprint).toContain(fragment);
    }
    expect(fingerprint).toContain("extensions.digest");
    expect(fingerprint).toContain("pg_catalog.jsonb_build_object");

    // Plan and apply must invoke the one canonical encoder, then hash its ordered row
    // fingerprints for both the whole frozen set and each hourly/day group.
    expect(plan).toContain("public.bench_compaction_row_fingerprint(");
    expect(apply).toContain("public.bench_compaction_row_fingerprint(");
    expect(plan.match(/string_agg\([^)]*row_fingerprint/g)).toHaveLength(2);
    expect(apply.match(/string_agg\([^)]*row_fingerprint/g)).toHaveLength(2);
    expect(benchContentHashMigration).not.toContain("string_agg(id::text");
    expect(benchContentHashMigration).not.toContain("string_agg(candidate.id::text");
    expect(plan).toContain("'beforeepoch', date_part('epoch', p_before)::text");
    expect(plan).toContain("'observedthroughepoch', date_part('epoch', p_observed_through)::text");
    expect(apply).toContain("'beforeepoch', date_part('epoch', p_before)::text");
    expect(apply).toContain("'observedthroughepoch', date_part('epoch', p_observed_through)::text");
  });

  it("uses the exact deletable selector for planner and applier candidates", () => {
    const planCandidates = plan.slice(
      plan.indexOf("create temporary table serai_bench_plan_candidates"),
      plan.indexOf("drop table if exists pg_temp.serai_bench_rollup_stage")
    );
    const applyCandidates = apply.slice(
      apply.indexOf("create temporary table serai_bench_apply_candidates"),
      apply.indexOf("select encode(")
    );
    for (const candidates of [planCandidates, applyCandidates]) {
      expect(candidates).toContain("span.at < p_before");
      expect(candidates).toContain("span.created_at <= p_observed_through");
      expect(candidates).toContain("span.metadata ->> 'pinned'");
      expect(candidates).toContain("span.metadata ->> 'releaseevidence'");
      expect(candidates).toContain("span.metadata ->> 'retentionclass'");
      expect(candidates).toContain("<> 'release-evidence'");
    }
    expect(plan).toContain("from pg_temp.serai_bench_plan_candidates source");
  });

  it("keeps source rows stable from attestation through append-only rollup verification and delete", () => {
    expect(plan).toContain("lock table public.bench_latency_spans in share row exclusive mode");
    expect(apply).toContain("lock table public.bench_latency_spans in share row exclusive mode");
    expect(plan).not.toContain("insert into public.metric_snapshots");
    expect(apply).toContain("insert into public.metric_snapshots");
    expect(apply.indexOf("lock table public.bench_latency_spans"))
      .toBeLessThan(apply.indexOf("create temporary table serai_bench_apply_candidates"));
    expect(apply.indexOf("if v_current_hash is distinct from p_coverage_hash"))
      .toBeLessThan(apply.indexOf("perform public.plan_bench_telemetry_compaction"));
    expect(apply.indexOf("perform public.plan_bench_telemetry_compaction"))
      .toBeLessThan(apply.indexOf("insert into public.metric_snapshots"));
    expect(apply.indexOf("insert into public.metric_snapshots"))
      .toBeLessThan(apply.indexOf("delete from public.bench_latency_spans"));
  });

  it("requires exact values and identity for every rollup metric before raw deletion", () => {
    for (const metricKey of [
      "bench.rollup.count",
      "bench.rollup.estimated_volume",
      "bench.rollup.error_rate",
      "bench.rollup.p50_ms",
      "bench.rollup.p95_ms",
      "bench.rollup.p99_ms",
      "bench.rollup.min_ms",
      "bench.rollup.max_ms"
    ]) {
      expect(apply.match(new RegExp(`'${metricKey.replace(".", "\\.")}'`, "g"))?.length ?? 0)
        .toBeGreaterThanOrEqual(2);
    }
    expect(apply).toContain("snapshot.metric_key = required.metric_key");
    expect(apply).toContain("snapshot.value is not distinct from required.value");
    expect(apply).toContain("snapshot.\"window\" = required.resolution");
    expect(apply).toContain("snapshot.source = 'bench'");
    expect(apply).toContain("snapshot.recorded_at = p_observed_through");
    expect(apply).toContain("snapshot.dims = jsonb_strip_nulls(jsonb_build_object(");
    expect(apply.indexOf("snapshot.value is not distinct from required.value"))
      .toBeLessThan(apply.indexOf("delete from public.bench_latency_spans"));
  });

  it("preserves service-role-only access on the repaired RPCs and helper", () => {
    for (const signature of [
      "plan_bench_telemetry_compaction(timestamptz, timestamptz)",
      "apply_frozen_bench_telemetry_compaction(timestamptz, timestamptz, text)"
    ]) {
      expect(benchContentHashMigration).toContain(
        `revoke execute on function public.${signature}\n  from public, anon, authenticated`
      );
      expect(benchContentHashMigration).toContain(
        `grant execute on function public.${signature}\n  to service_role`
      );
    }
    expect(fingerprint).toContain(
      ") from public, anon, authenticated"
    );
    expect(fingerprint).toContain(
      ") to service_role"
    );
  });
});
