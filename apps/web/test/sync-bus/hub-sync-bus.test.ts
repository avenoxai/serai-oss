import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  dashboardPollFallbackInterval,
  HUB_POLL_FALLBACK_INTERVAL_MS,
  POLL_FALLBACK_INVALIDATION_MAP,
  SYNC_INVALIDATION_MAP
} from "../../lib/sync/sync-map";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const migrationsDir = join(repoRoot, "supabase/migrations");
const migrationName = readdirSync(migrationsDir).find((entry) =>
  /^20260612\d+_hub_sync_bus\.sql$/.test(entry)
);

if (!migrationName) {
  throw new Error("hub sync bus migration is missing");
}

const migrationSql = readFileSync(join(migrationsDir, migrationName), "utf8");

// The sync bus is forward-only and now spans more than one migration: the base file installs the
// trigger function + the original table set, and later files add triggers for tables added to the
// invalidation map afterwards (e.g. 20260703000300_hub_sync_broadcast_health_outcome.sql). The
// contract is the UNION of every trigger table across all hub-sync migrations, not any single file.
const HUB_SYNC_MIGRATION_PATTERN = /_hub_sync(_bus|_broadcast[a-z0-9_]*)\.sql$/;
const hubSyncMigrationSqls = readdirSync(migrationsDir)
  .filter((entry) => HUB_SYNC_MIGRATION_PATTERN.test(entry))
  .sort()
  .map((entry) => readFileSync(join(migrationsDir, entry), "utf8"));
const orderedMigrationSqls = readdirSync(migrationsDir)
  .filter((entry) => entry.endsWith(".sql"))
  .sort()
  .map((entry) => ({ name: entry, sql: readFileSync(join(migrationsDir, entry), "utf8") }));

function extractTriggerTablesFromSql(sql: string): string[] {
  return [...sql.matchAll(/v_tables constant text\[\] := array\[(?<body>[\s\S]*?)\];/g)].flatMap((arrayMatch) => {
    const body = arrayMatch.groups?.body;
    if (!body) throw new Error("hub sync bus trigger table array is malformed");
    return [...body.matchAll(/'([a-z0-9_]+)'/g)].map((entry) => {
      const table = entry[1];
      if (!table) throw new Error("hub sync bus trigger table entry is malformed");
      return table;
    });
  });
}

// Kept for the base-migration-scoped assertions below.
function extractTriggerTables(sql: string): string[] {
  return extractTriggerTablesFromSql(sql);
}

function effectiveTriggerTables(): string[] {
  const tables = new Set<string>();
  for (const { name, sql } of orderedMigrationSqls) {
    if (HUB_SYNC_MIGRATION_PATTERN.test(name)) {
      for (const table of extractTriggerTablesFromSql(sql)) tables.add(table);
    }
    for (const match of sql.matchAll(/drop trigger if exists hub_sync_broadcast on public\.([a-z0-9_]+)/g)) {
      if (match[1]) tables.delete(match[1]);
    }
  }
  return [...tables];
}

describe("hub sync bus migration", () => {
  it("keeps the effective ordered trigger state equal to the sync map", () => {
    const contractTables = [...Object.keys(SYNC_INVALIDATION_MAP)].sort();
    const triggerTables = effectiveTriggerTables();

    // Bijection with the FE invalidation map after forward-only add/drop migrations: every
    // broadcasting table has a domain route, and every mapped table actually broadcasts.
    expect([...triggerTables].sort()).toEqual(contractTables);
  });

  it("adds the health + outcome + positions/setup tables in the forward-only extension migration", () => {
    const extension = hubSyncMigrationSqls.find((sql) => sql.includes("hub sync broadcast: table public.%"));
    expect(extension, "forward-only hub-sync extension migration is missing").toBeTruthy();
    for (const table of [
      "skill_usage_records",
      "skill_outcome_events",
      "health_score_snapshots",
      "seat_templates",
      "workspace_setup_progress"
    ]) {
      expect(extractTriggerTablesFromSql(extension!)).toContain(table);
    }
  });

  it("polls every dashboard whose table deliberately shed its broadcast trigger", () => {
    for (const table of [
      "skill_usage_records",
      "skill_outcome_events",
      "agent_enrollments"
    ]) {
      expect(POLL_FALLBACK_INVALIDATION_MAP[table], `${table} needs a bounded poll fallback`).toBeDefined();
      for (const domain of POLL_FALLBACK_INVALIDATION_MAP[table] ?? []) {
        expect(dashboardPollFallbackInterval(domain)).toBeGreaterThan(0);
      }
    }
    expect(dashboardPollFallbackInterval("receipts")).toBe(false);
    expect(POLL_FALLBACK_INVALIDATION_MAP.metric_snapshots).toContain("lifecycle");
    expect(dashboardPollFallbackInterval("lifecycle")).toBe(HUB_POLL_FALLBACK_INTERVAL_MS);
  });

  it("keeps the war room on its dedicated channel", () => {
    expect(extractTriggerTables(migrationSql)).not.toContain("war_room_events");
    expect(migrationSql).not.toContain("warroom:project:");
  });

  it("uses the hub workspace channel and event contract", () => {
    expect(migrationSql).toContain("'hub:workspace:' || v_workspace_id::text");
    expect(migrationSql).toContain("'hub_change'");
    expect(migrationSql).toContain("TG_TABLE_NAME");
    expect(migrationSql).toContain("TG_TABLE_SCHEMA");
  });

  it("handles tables that do not expose a workspace_id column", () => {
    expect(migrationSql).toContain("TG_TABLE_NAME = 'workspaces'");
    expect(migrationSql).toContain("v_new ->> 'id'");
    expect(migrationSql).toContain("TG_TABLE_NAME = 'agent_enrollments'");
    expect(migrationSql).toContain("v_new ->> 'claimed_workspace_id'");
    expect(migrationSql).toContain("v_new ->> 'provisional_workspace_id'");
    expect(migrationSql).toContain("v_old ->> 'claimed_workspace_id'");
    expect(migrationSql).toContain("v_old ->> 'provisional_workspace_id'");
  });

  it("authorizes only authenticated workspace readers for private broadcasts", () => {
    expect(migrationSql).toContain("on realtime.messages");
    expect(migrationSql).toContain("for select");
    expect(migrationSql).toContain("to authenticated");
    expect(migrationSql).toContain("realtime.messages.extension = 'broadcast'");
    expect(migrationSql).toContain("'hub:workspace:' || w.id::text = realtime.topic()");
    expect(migrationSql).toContain("public.can_read_workspace(w.id)");
  });
});
