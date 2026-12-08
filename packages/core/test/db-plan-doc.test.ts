import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { absentFromPublicExport, requireExportedPath } from "./helpers/public-export-absent.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");

// F-DB-PLAN-DOC-TEST-FALSE-GREEN: this test used to REQUIRE the exact stale header
// literals ("159 applied migrations", "latest live migration 20260702000100",
// "20260702000200 ... NOT YET PUSHED"), so it passed green while the doc was wrong and
// migrations kept landing. It now DERIVES the migration inventory from the filesystem so
// the header must move with the catalog, and forbids the specific stale claims.
describe("DB plan document — migration inventory stays live with the catalog", () => {
  // DB_PLAN.md is a private doc; the migration-inventory tests below run in every tree, and each
  // test that reads the doc skips with a reason when it is absent.
  const dbPlanPath = "docs/DB_PLAN.md";
  const doc = absentFromPublicExport(dbPlanPath) ? "" : readFileSync(join(repoRoot, "docs", "DB_PLAN.md"), "utf8");
  const migrationFiles = readdirSync(join(repoRoot, "supabase", "migrations"))
    .filter((file) => /^\d{14}_.*\.sql$/.test(file))
    .sort();
  const migrationVersions = migrationFiles.map((file) => file.slice(0, 14));
  const latestLocalVersion = migrationVersions.at(-1)!;

  it("has migration files to reason about", () => {
    expect(migrationVersions.length).toBeGreaterThan(0);
  });

  it("keeps every apply-once migration version unique", () => {
    const filesByVersion = new Map<string, string[]>();
    for (const file of migrationFiles) {
      const version = file.slice(0, 14);
      filesByVersion.set(version, [...(filesByVersion.get(version) ?? []), file]);
    }
    const collisions = [...filesByVersion.entries()]
      .filter(([, files]) => files.length > 1)
      .map(([version, files]) => `${version}: ${files.join(", ")}`);
    expect(collisions, "duplicate migration versions make the apply-once ledger ambiguous").toEqual([]);
  });

  it("names the newest local migration so the header cannot silently rot", (context) => {
    requireExportedPath(context, dbPlanPath);
    // Derived from the filesystem, not a pinned literal: adding a migration without
    // refreshing DB_PLAN.md's header fails here, which is the point.
    expect(doc, `DB_PLAN.md must mention the newest local migration ${latestLocalVersion}`).toContain(
      latestLocalVersion
    );
  });

  it("states the current local migration file count", (context) => {
    requireExportedPath(context, dbPlanPath);
    expect(doc).toContain(`local repo has ${migrationVersions.length} migration files`);
  });

  it("does not carry the stale pre-2026-07-03 migration facts", (context) => {
    requireExportedPath(context, dbPlanPath);
    expect(doc).not.toContain("159 applied migrations");
    expect(doc).not.toContain("latest live migration `20260702000100`");
    expect(doc).not.toContain("`20260702000200_hybrid_retrieval_document_filter.sql` authored locally");
    // A migration that is now applied live must not still be flagged NOT YET PUSHED.
    expect(doc).not.toMatch(/20260702000200[\s\S]{0,120}NOT YET PUSHED/);
  });

  it("records a dated live-refresh snapshot with a public-table count", (context) => {
    requireExportedPath(context, dbPlanPath);
    expect(doc).toMatch(/Live refresh \*\*2026-\d\d-\d\d\*\*/);
    expect(doc).toMatch(/\*\*\d+ public tables\*\*/);
    // The header must state a concrete applied-migration count and a latest live migration.
    expect(doc).toMatch(/\d+ applied migrations/);
    expect(doc).toMatch(/latest live migration `\d{14}`/);
  });
});
