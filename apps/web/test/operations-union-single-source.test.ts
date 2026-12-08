import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, expectTypeOf, it } from "vitest";
import type {
  KpiDirection,
  KpiMeasurementSource,
  OperationCycleStatus as CoreOperationCycleStatus,
  OperationDatasetLinkRole,
  OperationStatus as CoreOperationStatus
} from "@serai/core";
import type {
  OperationCycleStatus,
  OperationDatasetRole,
  OperationKpiDirection,
  OperationKpiMeasurementSource,
  OperationStatus
} from "../lib/dao/operations";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const daoSource = readFileSync(join(repoRoot, "apps/web/lib/dao/operations.ts"), "utf8");
const coreEnumSource = readFileSync(join(repoRoot, "packages/core/src/types/enums.ts"), "utf8");
const migrationsDir = join(repoRoot, "supabase/migrations");

/** Web-facing name -> the core type it must alias. */
const ALIASES = [
  ["OperationStatus", "OperationStatus"],
  ["OperationCycleStatus", "OperationCycleStatus"],
  ["OperationKpiDirection", "KpiDirection"],
  ["OperationKpiMeasurementSource", "KpiMeasurementSource"],
  ["OperationDatasetRole", "OperationDatasetLinkRole"]
] as const;

/** Local binding -> exported core name, for every specifier imported from "@serai/core". */
function coreImportBindings(source: string): Map<string, string> {
  const bindings = new Map<string, string>();
  for (const match of source.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*"@serai\/core";/g)) {
    for (const raw of match[1]!.split(",")) {
      const specifier = raw.trim().replace(/^type\s+/, "");
      if (!specifier) continue;
      const [imported, local] = specifier.split(/\s+as\s+/);
      bindings.set((local ?? imported)!.trim(), imported!.trim());
    }
  }
  return bindings;
}

/**
 * Why each web name is NOT a plain alias of its core type; empty when all five are.
 *
 * Reads the right-hand side structurally instead of looking for one spelling of the old literals,
 * so a copy with reordered members, different spacing or a multi-line union is caught as well.
 */
function aliasProblems(source: string): string[] {
  const bindings = coreImportBindings(source);
  const problems: string[] = [];
  for (const [webName, coreName] of ALIASES) {
    const declaration = source.match(new RegExp(`export type ${webName}\\s*=([^;]*);`));
    if (!declaration) {
      problems.push(`${webName}: not declared`);
      continue;
    }
    const rhs = declaration[1]!.trim();
    if (!/^[A-Za-z_]\w*$/.test(rhs)) {
      problems.push(`${webName}: right-hand side is not a bare type reference (${rhs})`);
      continue;
    }
    if (bindings.get(rhs) !== coreName) {
      problems.push(`${webName}: ${rhs} is not @serai/core's ${coreName}`);
    }
  }
  return problems;
}

function coreUnionMembers(typeName: string): string[] {
  const declaration = coreEnumSource.match(new RegExp(`export type ${typeName}\\s*=([^;]*);`));
  if (!declaration) throw new Error(`core enums.ts no longer declares ${typeName}`);
  return [...declaration[1]!.matchAll(/"([^"]+)"/g)].map((match) => match[1]!).sort();
}

/** Members of a Postgres enum across every migration: its `create type` plus any `add value`. */
function postgresEnumMembers(enumName: string): string[] {
  const members = new Set<string>();
  for (const file of readdirSync(migrationsDir).filter((name) => name.endsWith(".sql")).sort()) {
    const sql = readFileSync(join(migrationsDir, file), "utf8");
    const created = sql.match(new RegExp(`create type (?:public\\.)?${enumName} as enum\\s*\\(([^)]*)\\)`, "i"));
    for (const match of created?.[1]?.matchAll(/'([^']+)'/g) ?? []) members.add(match[1]!);
    const added = new RegExp(
      `alter type (?:public\\.)?${enumName} add value(?: if not exists)?\\s*'([^']+)'`,
      "gi"
    );
    for (const match of sql.matchAll(added)) members.add(match[1]!);
  }
  return [...members].sort();
}

describe("the web operations DAO does not fork core's operation unions", () => {
  it("declares all five web names as bare aliases of the core-owned types", () => {
    expect(aliasProblems(daoSource)).toEqual([]);
  });

  it("the structural check rejects a copy, however it is spelled", () => {
    const original = "export type OperationStatus = CoreOperationStatus;";
    expect(daoSource).toContain(original);
    // The members reordered: a check for the original literal spelling would not see this one.
    expect(aliasProblems(daoSource.replace(original, 'export type OperationStatus = "active" | "draft" | "paused" | "archived";')))
      .toEqual([expect.stringMatching(/^OperationStatus: right-hand side is not a bare type reference/)]);
    // A bare reference that is not the core type (a local re-declaration under another name).
    expect(aliasProblems(daoSource.replace(original, "export type OperationStatus = LocalOperationStatus;")))
      .toEqual(["OperationStatus: LocalOperationStatus is not @serai/core's OperationStatus"]);
    // Aliased to the wrong core union.
    expect(aliasProblems(daoSource.replace(original, "export type OperationStatus = CoreOperationCycleStatus;")))
      .toEqual(["OperationStatus: CoreOperationCycleStatus is not @serai/core's OperationStatus"]);
    expect(aliasProblems(daoSource.replace(original, ""))).toEqual(["OperationStatus: not declared"]);
  });

  it("the web types are exactly the core types (enforced by `pnpm typecheck`, not at runtime)", () => {
    // vitest strips types, so these lines only bite under `tsc -p tsconfig.test.json`. They pin
    // identity in both directions; a single-value assignment would pass for a narrower copy too.
    expectTypeOf<OperationStatus>().toEqualTypeOf<CoreOperationStatus>();
    expectTypeOf<OperationCycleStatus>().toEqualTypeOf<CoreOperationCycleStatus>();
    expectTypeOf<OperationKpiDirection>().toEqualTypeOf<KpiDirection>();
    expectTypeOf<OperationKpiMeasurementSource>().toEqualTypeOf<KpiMeasurementSource>();
    expectTypeOf<OperationDatasetRole>().toEqualTypeOf<OperationDatasetLinkRole>();
  });

  it.each([
    ["OperationStatus", "operation_status"],
    ["OperationCycleStatus", "operation_cycle_status"],
    ["OperationDatasetLinkRole", "operation_dataset_link_role"]
  ])("core's %s has exactly the members of the Postgres enum %s", (coreName, enumName) => {
    // Read from both sources rather than from a list in this file: the DAO's rows come from these
    // enums, so a member added on one side only is the drift the aliases exist to surface.
    const postgres = postgresEnumMembers(enumName);
    expect(postgres.length).toBeGreaterThan(0);
    expect(coreUnionMembers(coreName)).toEqual(postgres);
  });

  it("the KPI unions are not Postgres enums, so core is their only source", () => {
    // kpis / kpi_measurements are jsonb; there is no enum to compare against.
    expect(postgresEnumMembers("kpi_direction")).toEqual([]);
    expect(postgresEnumMembers("kpi_measurement_source")).toEqual([]);
    expect(coreUnionMembers("KpiDirection").length).toBeGreaterThan(0);
    expect(coreUnionMembers("KpiMeasurementSource").length).toBeGreaterThan(0);
  });
});
