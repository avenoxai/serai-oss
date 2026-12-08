import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { dataLifecycleRegistry } from "../src/data-lifecycle/registry.js";
import { SUPABASE_RPC_WRITE_TABLES } from "../src/supabase/refresh-config.js";

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = join(here, "..", "..", "..", "supabase", "migrations");

/**
 * `20260810044000` made retrieval receipts fail-closed inside the generic event-retention
 * family. `20260825120000` then split war-room rows out of that same family under the
 * 2026-08-24 operator ruling. Migrations are forward-only, so both files still literally
 * contain their historical text — every assertion below therefore resolves the EFFECTIVE
 * definition (last migration that defines the function wins) and never reads a historical
 * file directly.
 */
const failClosedSuccessor = "20260810044000_retrieval_receipts_retention_fail_closed.sql";
const warRoomSplitSuccessor = "20260825120000_split_hub_event_retention_war_room.sql";
const wormSuccessor = "20260912060847_war_room_worm_and_legacy_purge_fence.sql";

interface EffectiveFunctionDefinition {
  migration: string;
  sql: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function effectiveFunctionDefinition(functionName: string): EffectiveFunctionDefinition {
  const definitionPattern = new RegExp(
    `create\\s+or\\s+replace\\s+function\\s+public\\.${escapeRegExp(functionName)}\\s*\\([\\s\\S]*?\\$\\$;`,
    "gi"
  );
  let effective: EffectiveFunctionDefinition | undefined;

  for (const migration of readdirSync(migrationsDir).filter((file) => file.endsWith(".sql")).sort()) {
    const sql = readFileSync(join(migrationsDir, migration), "utf8");
    for (const match of sql.matchAll(definitionPattern)) {
      effective = { migration, sql: match[0].toLowerCase() };
    }
  }

  if (!effective) throw new Error(`Could not resolve effective definition for ${functionName}.`);
  return effective;
}

const genericEventRetentionFunctions = [
  "purge_expired_hub_events",
  "plan_frozen_hub_event_retention",
  "apply_frozen_hub_event_retention"
] as const;

describe("generic event retention parity", () => {
  const effectiveDefinitions = Object.fromEntries(
    genericEventRetentionFunctions.map((functionName) => [
      functionName,
      effectiveFunctionDefinition(functionName)
    ])
  ) as Record<(typeof genericEventRetentionFunctions)[number], EffectiveFunctionDefinition>;

  it("keeps retrieval receipts immutable and outside every effective generic retention function", () => {
    const registryEntry = dataLifecycleRegistry.find((entry) => entry.relation === "retrieval_receipts");
    expect(registryEntry).toMatchObject({
      lifecycleClass: "immutable-evidence",
      terminalAction: "tier",
      hardDelete: false
    });

    for (const functionName of genericEventRetentionFunctions) {
      const definition = effectiveDefinitions[functionName];
      expect(definition.sql, `${functionName} must not advertise or target retrieval receipts`)
        .not.toContain("retrieval_receipts");
    }

    // The fail-closed successor must still be on disk and must still sort BEFORE the
    // war-room split, or "effective" would resolve to the pre-fail-closed body that did
    // delete retrieval receipts.
    const migrations = readdirSync(migrationsDir).filter((file) => file.endsWith(".sql")).sort();
    expect(migrations).toContain(failClosedSuccessor);
    expect(migrations).toContain(warRoomSplitSuccessor);
    expect(migrations).toContain(wormSuccessor);
    expect(migrations.indexOf(failClosedSuccessor))
      .toBeLessThan(migrations.indexOf(warRoomSplitSuccessor));
    expect(migrations.indexOf(warRoomSplitSuccessor))
      .toBeLessThan(migrations.indexOf(wormSuccessor));
    expect(
      readFileSync(join(migrationsDir, failClosedSuccessor), "utf8").toLowerCase(),
      "the fail-closed successor itself must still exclude retrieval receipts"
    ).not.toContain("delete from public.retrieval_receipts");
  });

  it("keeps war-room rows outside every effective generic retention function", () => {
    // Operator ruling 2026-08-24: war_room_events is retained evidence. Before the split,
    // `purge_expired_hub_events` deleted it directly and `plan_/apply_frozen_hub_event_retention`
    // bound it into the same candidate set and coverage hash as hook_events, so every one of
    // these assertions failed.
    for (const functionName of genericEventRetentionFunctions) {
      const definition = effectiveDefinitions[functionName];
      expect(definition.migration, `${functionName} must resolve to the WORM successor`)
        .toBe(wormSuccessor);
      expect(definition.sql, `${functionName} must not name war_room_events at all`)
        .not.toContain("war_room");
      expect(definition.sql, `${functionName} must not select on the war-room age column`)
        .not.toContain("occurred_at");
    }

    // Absence is only meaningful if the unfrozen path denies and the frozen hook-only path
    // still works, so pin both sides.
    const purge = effectiveDefinitions.purge_expired_hub_events.sql;
    expect(purge).toContain("errcode = '0a000'");
    expect(purge).toContain("is disabled; use the frozen hook-retention plan/apply contract");
    expect(purge).not.toContain("delete from");

    const plan = effectiveDefinitions.plan_frozen_hub_event_retention.sql;
    expect(plan).toContain("from public.hook_events");
    expect(plan).toContain("event.created_at < p_before");
    expect(plan).toContain("event.created_at <= p_observed_through");
    expect(plan).toContain("public.hook_event_retention_fingerprint(event)");
    expect(plan).toContain("'active_global_hold_count', public.active_global_lifecycle_hold_count()");
    expect(plan).toContain("'coverage_hash', v_coverage_hash");

    const apply = effectiveDefinitions.apply_frozen_hub_event_retention.sql;
    expect(apply).toContain("perform public.assert_no_active_global_lifecycle_holds()");
    expect(apply).toContain("create temporary table serai_event_apply_candidates on commit drop as");
    expect(apply).toContain("event.created_at < p_before");
    expect(apply).toContain("event.created_at <= p_observed_through");
    expect(apply).toContain("lock table public.hook_events in share row exclusive mode");
    expect(apply).toContain("lock table public.hook_closeout_checkpoints in share row exclusive mode");
    expect(apply).toContain("hub event retention coverage changed after planning");
    expect(apply).toContain("delete from public.hook_events");
  });

  it("keeps the run_events war-room provenance edge declared and unpurgeable", () => {
    // The point of the ruling: the durable execution timeline keeps its pointer into the
    // war-room projection. The FK still declares ON DELETE SET NULL — that action simply
    // stops being exercised, because no effective retention path deletes the parent row.
    const runEvents = readFileSync(
      join(migrationsDir, "20260525000300_run_events.sql"),
      "utf8"
    ).toLowerCase();
    expect(runEvents)
      .toMatch(/war_room_event_id uuid references war_room_events\(id\) on delete set null/);

    const everyMigrationSql = readdirSync(migrationsDir)
      .filter((file) => file.endsWith(".sql"))
      .sort()
      .map((file) => readFileSync(join(migrationsDir, file), "utf8"));
    const droppedColumn = everyMigrationSql.some((sql) =>
      /alter\s+table\s+(?:only\s+)?(?:public\.)?run_events\s+drop\s+column\s+(?:if\s+exists\s+)?war_room_event_id/i
        .test(sql)
    );
    expect(droppedColumn, "run_events.war_room_event_id must not be dropped by a later migration")
      .toBe(false);
  });

  it("preserves the definer posture and re-locks every effective signature", () => {
    for (const functionName of genericEventRetentionFunctions) {
      const definition = effectiveDefinitions[functionName].sql;
      expect(definition).toContain("security definer");
      expect(definition).toContain("set search_path = pg_catalog, public");
    }

    // Read the migration that actually carries the effective definitions, so a future
    // redefinition cannot silently ship without its own revoke/grant pair.
    const effectiveMigrationSql = readFileSync(
      join(migrationsDir, wormSuccessor),
      "utf8"
    ).toLowerCase();
    expect(effectiveMigrationSql).toContain(
      "revoke execute on function public.purge_expired_hub_events(integer)\n  from public, anon, authenticated, service_role"
    );
    expect(effectiveMigrationSql).not.toMatch(
      /grant\s+execute\s+on\s+function\s+public\.purge_expired_hub_events\(integer\)/
    );
    for (const signature of [
      "plan_frozen_hub_event_retention(timestamptz, timestamptz)",
      "apply_frozen_hub_event_retention(timestamptz, timestamptz, text)"
    ]) {
      expect(effectiveMigrationSql).toContain(
        `revoke execute on function public.${signature}\n  from public, anon, authenticated`
      );
      expect(effectiveMigrationSql).toContain(
        `grant execute on function public.${signature}\n  to service_role`
      );
    }
  });

  it("invalidates only relations the effective purge and apply functions can mutate", () => {
    expect(SUPABASE_RPC_WRITE_TABLES.purge_expired_hub_events).toBeUndefined();
    expect(SUPABASE_RPC_WRITE_TABLES.apply_frozen_hub_event_retention).toEqual(["hook_events"]);
  });
});
