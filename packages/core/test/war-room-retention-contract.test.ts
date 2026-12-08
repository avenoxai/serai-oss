import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { requireExportedPath } from "./helpers/public-export-absent.js";

import { dataLifecycleRegistry } from "../src/data-lifecycle/registry.js";
import { lifecycleMutationContracts } from "../src/data-lifecycle/policy.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..", "..");
const migrationsDir = join(repoRoot, "supabase", "migrations");
const wormMigrationPath = "supabase/migrations/20260912060847_war_room_worm_and_legacy_purge_fence.sql";

const readRepo = (relative: string): string => readFileSync(join(repoRoot, relative), "utf8");

/** Prose wraps; the claim it encodes should not depend on where the line broke. */
const flow = (value: string): string => value.replace(/\s+/g, " ");

const migrationFiles = readdirSync(migrationsDir).filter((file) => file.endsWith(".sql")).sort();

/**
 * Resolve the last migration that defines a function — the only definition Postgres actually
 * has. Migrations are forward-only, so `20260711100000_hub_janitor_v1.sql` and
 * `20260810044000_…` still literally contain their war-room DELETEs forever; reading either
 * file directly could never express this contract in the post-ruling direction.
 */
function effectiveFunctionBody(functionName: string): { migration: string; sql: string } {
  const pattern = new RegExp(
    `create\\s+or\\s+replace\\s+function\\s+public\\.${functionName}\\s*\\([\\s\\S]*?\\$\\$;`,
    "gi"
  );
  let effective: { migration: string; sql: string } | undefined;
  for (const migration of migrationFiles) {
    const sql = readFileSync(join(migrationsDir, migration), "utf8");
    for (const match of sql.matchAll(pattern)) {
      effective = { migration, sql: match[0].toLowerCase() };
    }
  }
  if (!effective) throw new Error(`Could not resolve effective definition for ${functionName}.`);
  return effective;
}

/**
 * Operator ruling 2026-08-24 (DBG-9): `war_room_events` is retained evidence and the
 * `run_events.war_room_event_id` provenance edge must survive. Before that ruling this file
 * pinned the OPPOSITE doctrine — war-room rows as an expiring live projection that the janitor
 * was expected to purge. Every assertion below fails against the pre-ruling tree.
 */
describe("war-room retention contract", () => {
  const genericEventRetentionFunctions = [
    "purge_expired_hub_events",
    "plan_frozen_hub_event_retention",
    "apply_frozen_hub_event_retention"
  ] as const;

  it("leaves no effective SQL path that can delete a war-room row", () => {
    for (const functionName of genericEventRetentionFunctions) {
      const effective = effectiveFunctionBody(functionName);
      expect(effective.sql, `${functionName} (effective in ${effective.migration})`)
        .not.toContain("war_room_events");
    }

    // Nothing else in the schema may delete them either — this is the whole-tree sweep, not
    // just the three functions above. Every effective definition across every migration is
    // checked, so a new deleter in some unrelated RPC would fail here.
    const deleters: string[] = [];
    for (const migration of migrationFiles) {
      const sql = readFileSync(join(migrationsDir, migration), "utf8").toLowerCase();
      for (const match of sql.matchAll(
        /create\s+or\s+replace\s+function\s+public\.([a-z0-9_]+)\s*\([\s\S]*?\$\$;/gi
      )) {
        if (/delete\s+from\s+(?:only\s+)?(?:public\.)?war_room_events\b/.test(match[0])) {
          deleters.push(`${migration}:${match[1]}`);
        }
      }
    }
    // Historical definitions still exist on disk (forward-only), so this list is expected to
    // be non-empty; what matters is that none of them is still the EFFECTIVE definition.
    expect(deleters.length, "no migration ever deleted war-room rows — the guard is vacuous")
      .toBeGreaterThan(0);
    const stillEffective = deleters.filter((entry) => {
      const functionName = entry.slice(entry.indexOf(":") + 1);
      return effectiveFunctionBody(functionName).sql.includes("war_room_events");
    });
    expect(stillEffective, "these functions still delete war-room rows in their effective form")
      .toEqual([]);
  });

  it("declares no lifecycle mutation contract against war-room rows", () => {
    expect(lifecycleMutationContracts.filter((contract) =>
      contract.targetRelation === "war_room_events"
    )).toEqual([]);
  });

  it("installs an unconditional physical WORM boundary for every row-mutation shape", () => {
    const migration = readRepo(wormMigrationPath).toLowerCase();
    expect(migration).toContain("create or replace function public.reject_war_room_event_mutation()");
    expect(migration).toContain("errcode = '55000'");
    expect(migration).toContain("before update or delete on public.war_room_events");
    expect(migration).toContain("for each row execute function public.reject_war_room_event_mutation()");
    expect(migration).toContain("before truncate on public.war_room_events");
    expect(migration).toContain("for each statement execute function public.reject_war_room_event_mutation()");
    expect(migration).not.toMatch(/serai\.allow_war_room|current_setting\s*\(/);
  });

  it("retains the legacy signature only as a source-anchored denial with no runtime grant", () => {
    const migration = flow(readRepo(wormMigrationPath).toLowerCase());
    const legacy = effectiveFunctionBody("purge_expired_hub_events");
    expect(legacy.migration).toBe("20260912060847_war_room_worm_and_legacy_purge_fence.sql");
    expect(legacy.sql).toContain("errcode = '0a000'");
    expect(legacy.sql).toContain("is disabled; use the frozen hook-retention plan/apply contract");
    expect(legacy.sql).not.toMatch(/delete\s+from|update\s+|truncate\s+/);
    expect(migration).toContain(
      "revoke execute on function public.purge_expired_hub_events(integer) from public, anon, authenticated, service_role"
    );
    expect(migration).not.toMatch(
      /grant\s+execute\s+on\s+function\s+public\.purge_expired_hub_events\(integer\)[\s\S]*?to\s+service_role/
    );
  });

  it("documents every implicit FK writer as fail-closed instead of inventing a bypass", () => {
    const original = flow(readRepo("supabase/migrations/20260521000200_war_room.sql")).toLowerCase();
    const migration = flow(readRepo(wormMigrationPath).toLowerCase());
    for (const edge of [
      "workspace_id uuid not null references workspaces(id) on delete cascade",
      "project_id uuid not null references projects(id) on delete cascade",
      "session_id uuid references sessions(id) on delete set null",
      "actor_id uuid references agent_identities(id) on delete set null",
      "seat_profile_id uuid references seat_profiles(id) on delete set null",
      "live_item_id uuid references workflow_live_items(id) on delete set null",
      "payload_ref uuid references encrypted_payloads(id) on delete set null",
      "approval_id uuid references approval_requests(id) on delete set null",
      "receipt_id uuid references tool_call_receipts(id) on delete set null",
      "handoff_id uuid references agent_handoffs(id) on delete set null"
    ]) {
      expect(original, edge).toContain(edge);
    }
    expect(migration).toContain("foreign-key actions are implicit writers too");
    expect(migration).toContain("they deliberately fail at the same worm boundary; there is no bypass");
  });

  it("classifies war-room rows as a costed retain decision, not an executable lifecycle", () => {
    const entry = dataLifecycleRegistry.find((candidate) => candidate.relation === "war_room_events");
    expect(entry).toBeDefined();
    expect(entry!.terminalPath.kind).toBe("retain-explicit");
    expect(entry!.terminalPath).toMatchObject({
      reason: expect.stringContaining("Operator ruling 2026-08-24")
    });
  });

  it("keeps the run_events provenance edge declared", () => {
    // `ON DELETE SET NULL` remains the declared FK action — the ruling does not change the
    // schema, it removes the retention path that used to exercise it. So assert the column
    // and its action are still declared, and separately that no migration drops the column.
    const runEvents = readRepo("supabase/migrations/20260525000300_run_events.sql");
    expect(runEvents)
      .toMatch(/war_room_event_id uuid references war_room_events\(id\) on delete set null/);
    const dropped = migrationFiles.some((file) =>
      /alter\s+table\s+(?:only\s+)?(?:public\.)?run_events\s+drop\s+column\s+(?:if\s+exists\s+)?war_room_event_id/i
        .test(readFileSync(join(migrationsDir, file), "utf8"))
    );
    expect(dropped).toBe(false);
  });

  it("documents the ruling in both architecture and DB-plan doctrine", (context) => {
    requireExportedPath(context, "docs/ARCHITECTURE.md", "docs/DB_PLAN.md");
    const architecture = flow(readRepo("docs/ARCHITECTURE.md"));
    const dbPlan = flow(readRepo("docs/DB_PLAN.md"));

    expect(architecture).toContain("retained evidence, not a retention-bounded projection");
    expect(architecture).not.toContain("retention-bounded projection, not a WORM audit");
    expect(architecture).toContain("`runs` / `run_events` remain the durable execution timeline");

    expect(dbPlan).toContain("`war_room_events` joined that protected set");
    expect(dbPlan).not.toContain("is deliberately outside that set");
  });
});
