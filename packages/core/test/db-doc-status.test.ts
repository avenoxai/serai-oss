import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { absentFromPublicExport, repoPath, requireExportedPath } from "./helpers/public-export-absent.js";
// These shared offline readers never invoke a database or the operator apply path.
// @ts-expect-error Repository evidence tooling is JavaScript without declarations.
import { buildMigrationEvidence, loadMigrationDeclaration, loadMigrationSources } from "../../../scripts/migration-evidence.mjs";

// This cross-workspace documentation gate intentionally reads CLI, web, skills and schema inventories.
// A surface change in those workspaces can therefore fail this core-owned suite.
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

// The docs below are private (not part of the public export). Each is read only when the tree
// carries it, and every test that reads one calls requireExportedPath for it first, so the
// empty fallback is never asserted against.
const DB_PLAN = "docs/DB_PLAN.md";
const SYSTEM_MAP = "docs/SYSTEM_MAP.md";
const SYSTEM_MAP_HTML = "docs/system-map.html";
const ARCHITECTURE = "docs/ARCHITECTURE.md";
const AUTH_SETUP = "docs/AUTH_SETUP.md";
const SKILLS_ROOT = ".agents/skills";
function readPrivateDoc(relativePath: string): string {
  return absentFromPublicExport(relativePath) ? "" : readFileSync(repoPath(relativePath), "utf8");
}
const dbPlan = readPrivateDoc(DB_PLAN);
const systemMap = readPrivateDoc(SYSTEM_MAP);
const systemMapHtml = readPrivateDoc(SYSTEM_MAP_HTML);
const architecture = readPrivateDoc(ARCHITECTURE);
const readme = readFileSync(fileURLToPath(new URL("../../../README.md", import.meta.url)), "utf8");
const authSetup = readPrivateDoc(AUTH_SETUP);
const migrationsDir = fileURLToPath(new URL("../../../supabase/migrations/", import.meta.url));
interface MigrationIdentity { version: string; file: string; sha256: string }
const migrationSources: Array<MigrationIdentity & { sql: string }> = loadMigrationSources(repoRoot);
const migrationDeclaration = loadMigrationDeclaration(repoRoot);
const declaredPending = new Set<string>(migrationDeclaration.pending.map((row: MigrationIdentity) => row.version));
const migrationFiles = migrationSources.map((row) => row.file);
const migrationVersions = migrationSources.map((row) => row.version);

describe("README database privilege guard documentation", () => {
  it("states that the live definer guard rejects untrusted schema and database CREATE", () => {
    expect(readme).toMatch(
      /live catalog[^\n]*scripts\/check-definer-acl\.mjs[^\n]*fails when `public`, `anon` or `authenticated` can CREATE on the database or in any schema the platform does not own/
    );
  });
});

// The surface-inventory counts below used to be pinned literals, so every verb, page or skill
// added went red on an unrelated commit — the CLI count rotted to 378 the moment the review
// series added a verb. Each one is now DERIVED from the tree and the docs are asserted to agree
// with the measurement, which is what these guards were always meant to pin.

/** `export const commands = [...]` in the CLI help registry is the advertised-verb source of truth. */
function advertisedCliCommandCount(): number {
  const source = readFileSync(join(repoRoot, "apps", "cli", "src", "cli-help.ts"), "utf8");
  const start = source.indexOf("export const commands = [");
  if (start < 0) throw new Error("apps/cli/src/cli-help.ts no longer exports a `commands` array.");
  const end = source.indexOf("\n];", start);
  if (end < 0) throw new Error("the `commands` array in apps/cli/src/cli-help.ts is unterminated.");
  return [...source.slice(start, end).matchAll(/"(?:[^"\\]|\\.)*"/g)].length;
}

function webControlPlanePageCount(): number {
  let count = 0;
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(directory, entry.name));
      else if (entry.name === "page.tsx") count += 1;
    }
  };
  walk(join(repoRoot, "apps", "web", "app", "app"));
  return count;
}

function seraiSkillCount(): number {
  return readdirSync(join(repoRoot, ".agents", "skills"), { withFileTypes: true }).filter((entry) =>
    entry.isDirectory()
  ).length;
}

function mcpSurfaceInventory(): { tools: number; staticDomains: number } {
  const run = spawnSync(process.execPath, [join(repoRoot, "scripts", "surface-parity-inventory.mjs"), "--json"], {
    cwd: repoRoot,
    encoding: "utf8"
  });
  if (run.status !== 0) {
    throw new Error(`surface-parity-inventory.mjs failed: ${run.stderr || run.stdout}`);
  }
  const inventory = JSON.parse(run.stdout) as { summary?: { mcpRegisteredTools?: number } };
  const tools = inventory.summary?.mcpRegisteredTools;
  if (typeof tools !== "number" || !Number.isInteger(tools)) {
    throw new Error("surface inventory is missing mcpRegisteredTools.");
  }

  const source = readFileSync(join(repoRoot, "apps", "mcp-server", "src", "tool-domains.ts"), "utf8");
  const domainBlock = source.match(/export const HUB_TOOL_DOMAINS = \[([\s\S]*?)\] as const;/)?.[1];
  if (!domainBlock) throw new Error("apps/mcp-server/src/tool-domains.ts is missing HUB_TOOL_DOMAINS.");
  const domains = [...domainBlock.matchAll(/"([^"]+)"/g)].map((match) => match[1]!);
  const staticDomains = domains.filter((domain) => domain !== "proxies").length;
  return { tools, staticDomains };
}

/** Rows of the "## 2. Core subsystems" table, minus its header row. */
function coreSubsystemCount(): number {
  const section = systemMap.match(/## 2\. Core subsystems[\s\S]*?(?=\n## 3\.)/)?.[0];
  if (!section) throw new Error("SYSTEM_MAP.md is missing its core-subsystem table.");
  return section.split("\n").filter((line) => line.startsWith("| ")).length - 1;
}

/** Dated table-count evidence for the map twins, never current applied/pending authority. */
function historicalPublicTableCount(): number {
  const summaries = dbPlan.split("\n").filter((line) => line.startsWith("**Parity re-verified 2026-09-24**"));
  if (summaries.length !== 1) throw new Error("DB_PLAN.md must retain exactly one 2026-09-24 historical parity summary.");
  const summary = summaries[0]!;
  const tables = summary.match(/\*\*(\d+) public base tables\*\*/)?.[1];
  if (!tables) throw new Error("DB_PLAN.md historical parity summary must state its public base-table count.");
  return Number(tables);
}

function migrationSection(version: string): string {
  const section = dbPlan
    .split(/(?=^## \d+\.)/m)
    .find((candidate) => candidate.includes(`Migration \`${version}_`));
  if (!section) throw new Error(`DB_PLAN.md is missing the section for migration ${version}.`);
  return section;
}

describe("database documentation deployment status", () => {
  it("uses the reviewed source declaration for current evidence without claiming a new live verification", (context) => {
    const report = buildMigrationEvidence({ sources: migrationSources, declaration: migrationDeclaration });
    expect(report.outcome).toBe("declaration-consistent");
    expect(report.findings).toEqual([]);
    expect(report.source.migrations).toEqual(migrationDeclaration.authored.migrations);
    expect(report.appliedDeclaration).toEqual(migrationDeclaration.applied);
    expect(report.appliedDeclaration.evidenceClass).toBe("documented-operator-summary");
    expect(report.compatibility.recordedMigrationContent).toBe("unknown");
    expect(report.rows.every((row: { capturedApplied: unknown }) => row.capturedApplied === "unknown")).toBe(true);
    expect(report.authority).toEqual({ liveVerificationPerformed: false, applyAuthorized: false, readsFormDatabaseSnapshot: false });
    requireExportedPath(context, DB_PLAN);
    expect(dbPlan).toContain("scripts/migration-evidence.json");
    expect(dbPlan).toContain("pnpm db:evidence");
  });

  it("states the migration authoring rule beside the declaration it governs, naming findings the guards really emit", (context) => {
    requireExportedPath(context, DB_PLAN);
    const rule = dbPlan.split("\n").find((line) => line.startsWith("**Migration authoring rule:**"));
    expect(rule).toBeDefined();
    expect(rule).toMatch(/same change that adds a migration must name its full filename in the current operator-pending declaration/i);
    expect(rule).toContain("`scripts/migration-evidence.json`");
    const evidenceSource = readFileSync(join(repoRoot, "scripts", "migration-evidence.mjs"), "utf8");
    for (const finding of ["authored-version-undeclared", "documented-pending-version-applied"]) {
      expect(rule).toContain(`\`${finding}\``);
      expect(evidenceSource).toContain(`reason: "${finding}"`);
    }
  });

  it("binds the explicit operator-pending set to authored filenames and bytes, with the head derived from its complement", () => {
    const pending = migrationSources.filter((row) => declaredPending.has(row.version));
    const applied = migrationSources.filter((row) => !declaredPending.has(row.version));
    expect(pending.map(({ version, file, sha256 }) => ({ version, file, sha256 }))).toEqual(migrationDeclaration.pending);
    expect(migrationDeclaration.applied.count).toBe(applied.length);
    expect(migrationDeclaration.applied.head).toBe(applied.at(-1)?.version ?? null);
    expect(applied.length + pending.length).toBe(migrationSources.length);
  });

  it("does not infer pending membership from a historical head or dated prose", () => {
    // A synthetic declaration can explicitly retain an older pending file while later files
    // are documented as applied. This exercises the same report used above without live claims.
    const declaration = structuredClone(migrationDeclaration);
    declaration.pending = [declaration.authored.migrations[0]];
    declaration.applied = {
      ...declaration.applied,
      count: migrationSources.length - 1,
      head: migrationSources.at(-1)!.version,
      source: { path: "synthetic-fixture", revision: "fixture", section: "Explicit non-tail pending set" }
    };
    const report = buildMigrationEvidence({ sources: migrationSources, declaration });
    expect(report.outcome).toBe("declaration-consistent");
    expect(report.rows.filter((row: { declaredPending: boolean }) => row.declaredPending)
      .map((row: MigrationIdentity) => row.version)).toEqual([migrationSources[0]!.version]);
    expect(report.rows.at(-1).declaredPending).toBe(false);
    expect(report.authority.applyAuthorized).toBe(false);
  });

  it("marks the applied 20260823 tail as historical and non-operative", (context) => {
    requireExportedPath(context, DB_PLAN);
    for (const version of ["20260823210100", "20260823210200", "20260823210300"]) {
      const section = migrationSection(version);
      expect(section).toMatch(/Historical status \(non-operative\)/i);
      expect(section).toMatch(/applied 2026-08-24/i);
      expect(section).toMatch(/superseded/i);
      expect(section).not.toMatch(
        /operator-pending|Apply (?:only|after|last)|current five-file pending tail/i
      );
    }
  });

  it("keeps the map twins aligned to authored inventory and the dated table-count checkpoint", (context) => {
    requireExportedPath(context, DB_PLAN, SYSTEM_MAP, SYSTEM_MAP_HTML);
    const tableCount = historicalPublicTableCount();
    const domainMapLead = dbPlan.match(/## 3\. Domain map \(all tables → product domain\)([\s\S]*?)\n\| Domain /)?.[1];
    expect(domainMapLead).toContain(`- ${tableCount} live base tables in \`public\``);
    expect(systemMap).toContain(`${tableCount} verified-live tables`);
    expect(systemMap).toContain(`${migrationVersions.length} local migration files`);
    expect(systemMapHtml).toContain(`<b>${tableCount}</b> live tables`);
    expect(systemMapHtml).toContain(`<b>${migrationVersions.length}</b> local migration files`);
    expect(systemMap).not.toMatch(/\b\d+ applied migrations?\b|\boperator-pending migrations?\b/i);
    expect(systemMapHtml).not.toMatch(/\b\d+ applied migrations?\b|\boperator-pending migrations?\b/i);
    expect(systemMap).toContain("docs/DB_PLAN.md");
    expect(systemMapHtml).toContain("docs/DB_PLAN.md");

    const markdownLiveTableCounts = [...systemMap.matchAll(/\b(\d+) (?:verified-live tables|live-base-table count)\b/g)]
      .map((match) => Number(match[1]));
    const markdownMigrationCounts = [...systemMap.matchAll(/\b(\d+) (?:local )?migration files\b/g)]
      .map((match) => Number(match[1]));
    const htmlLiveTableCounts = [...systemMapHtml.matchAll(/<b>(\d+)<\/b> live tables\b/g)]
      .map((match) => Number(match[1]));
    const htmlMigrationCounts = [...systemMapHtml.matchAll(/<b>(\d+)<\/b> local migration files\b/g)]
      .map((match) => Number(match[1]));

    expect(markdownLiveTableCounts.length).toBeGreaterThan(1);
    expect(markdownMigrationCounts.length).toBeGreaterThan(1);
    expect(new Set(markdownLiveTableCounts)).toEqual(new Set([tableCount]));
    expect(new Set(markdownMigrationCounts)).toEqual(new Set([migrationVersions.length]));
    expect(new Set(htmlLiveTableCounts)).toEqual(new Set([tableCount]));
    expect(new Set(htmlMigrationCounts)).toEqual(new Set([migrationVersions.length]));
  });

  it("keeps the agent-facing surface inventory synchronized between map twins", (context) => {
    requireExportedPath(context, SYSTEM_MAP, SYSTEM_MAP_HTML, SKILLS_ROOT);
    const cliCommands = advertisedCliCommandCount();
    const webPages = webControlPlanePageCount();
    const skills = seraiSkillCount();
    const subsystems = coreSubsystemCount();
    const mcp = mcpSurfaceInventory();

    expect(systemMap).toContain(`${cliCommands} advertised CLI commands`);
    expect(systemMap).toContain(
      `~${mcp.tools} MCP tools across ${mcp.staticDomains} static domains plus dynamic proxies`
    );
    expect(systemMap).toContain(`${webPages} web control-plane pages`);
    expect(systemMap).toContain(`${skills} Serai skills`);
    expect(systemMap).toContain(`${subsystems} core subsystems`);
    const markdownCliCounts = [...systemMap.matchAll(/(\d+) advertised (?:CLI )?commands/g)]
      .map((match) => Number(match[1]));
    expect(markdownCliCounts.length).toBeGreaterThan(1);
    expect(new Set(markdownCliCounts)).toEqual(new Set([cliCommands]));

    expect(systemMapHtml).toContain(`<b>${cliCommands}</b> advertised CLI commands`);
    expect(systemMapHtml).toContain(`stats:"${cliCommands} advertised commands"`);
    expect(systemMapHtml).toContain(
      `<b>~${mcp.tools}</b> MCP tools / <b>${mcp.staticDomains}</b> static domains + dynamic proxies`
    );
    expect(systemMapHtml).toContain(`<b>${webPages}</b> web pages`);
    expect(systemMapHtml).toContain(`<b>${skills}</b> Serai skills`);
    expect(systemMapHtml).toContain(`<b>${subsystems}</b> core subsystems`);

    expect(systemMap).toContain("MCP authentication is a startup exchange");
    expect(systemMap).toContain("hub doctor --surface <surface> --json");
    expect(systemMapHtml).toContain("MCP startup uses SERAI_MCP_SURFACE");
    expect(systemMapHtml).toContain("Missing MCP hub token: continue via CLI session-start");

    expect(systemMap).toContain("Codex-native `SessionEnd` with session identity triggers this closeout-flavored durable `Stop`");
    expect(systemMap).not.toContain("· SessionEnd (");
    expect(systemMapHtml).toContain("Codex-native SessionEnd triggers a session-id-bound closeout-flavored durable Stop");
    expect(systemMapHtml).not.toContain("· Stop · SessionEnd ·");

    expect(systemMap).not.toMatch(/~305 verbs|306 advertised|26 lazy domains|planned to fast-exit|planned silence path/);
    expect(systemMapHtml).not.toMatch(/~305 verbs|306 advertised|26 domains|27 pages|18 skills|27 core subsystems|Planned v1: unbound|planned --never/);
  });
});

// W-41-1: the map twins are the canonical, export-candidate system explanation. A specific
// deployment's account binding and host filesystem layout are operator-private (CLAUDE.md
// "Server access": remote endpoints, account names, and aliases never live in tracked guidance),
// so they must be parameterized here even though DB_PLAN keeps the ledger. A Supabase project ref
// is exactly twenty lowercase letters. Fail closed on that shape regardless of surrounding syntax:
// refs also occur bare, in CLI flags, dashboard URLs, connection strings, and HTML attributes.
// Case-sensitive on purpose: CamelCase identifiers are not project refs. Exempt only the named
// vocabulary in @modelcontextprotocol/sdk (docs/ARCHITECTURE.md), not arbitrary words/CSS classes.
const TWENTY_LETTER_ALLOWLIST = new Set(["modelcontextprotocol"]);
const PROJECT_REF_URL = /\b[a-z]{20}\.supabase\.co\b/;

/** Lines of `source` that carry a provider URL or a non-allowlisted project-ref-shaped token. */
function projectRefLeaks(source: string): string[] {
  return source
    .split("\n")
    .filter((line) => PROJECT_REF_URL.test(line) ||
      (line.match(/\b[a-z]{20}\b/g) ?? []).some((token) => !TWENTY_LETTER_ALLOWLIST.has(token)))
    .map((line) => line.trim());
}

/** Reads a repo-relative file; `undefined` when it is absent rather than throwing. */
function readRepoFile(relativePath: string): string | undefined {
  try {
    return readFileSync(join(repoRoot, ...relativePath.split("/")), "utf8");
  } catch {
    return undefined;
  }
}

/**
 * W-41-1 follow-up: the same scrub, extended to the remaining tracked sites the first pass found
 * outside its scope — the ARCHITECTURE deployment paragraph, the remote-fleet runbook, and the CLI
 * help/error strings, which are the most user-visible surface of the three.
 */
const PRIVACY_SCRUBBED_FILES = [
  "docs/SYSTEM_MAP.md",
  "docs/system-map.html",
  "docs/ARCHITECTURE.md",
  "docs/FLEET_REMOTE.md",
  "apps/cli/src/cli-help.ts",
  "apps/cli/src/handlers/fleet-remote.ts",
  "apps/cli/src/harness-manifest.ts"
] as const;

/**
 * This optional operator registry supplies extra identifiers for the bounded guidance check.
 * It is currently tracked, so passing this gate is NOT proof that a plain clone is private:
 * the export policy excludes .serai/, while removing the registry/history needs separate work.
 * Never copy its values into fixtures. Aliases remain guarded even when they collide with product
 * vocabulary; any exemption needs an explicit value. Missing registry leaves the URL/path gates.
 */
function registeredHostIdentifiers(raw = readRepoFile(".serai/hosts.json")): string[] {
  if (!raw) return [];
  let parsed: { hosts?: Array<{ name?: unknown; ssh?: unknown; repoPath?: unknown; envFile?: unknown }> };
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    throw new Error(".serai/hosts.json is present but not valid JSON.");
  }
  const identifiers = new Set<string>();
  for (const host of parsed.hosts ?? []) {
    for (const [key, field] of [
      ["name", host.name], ["ssh", host.ssh], ["repoPath", host.repoPath], ["envFile", host.envFile]
    ] as const) {
      // Keep usable short aliases guarded; the larger floor applies only to filesystem paths.
      const floor = key === "name" || key === "ssh" ? 4 : 8;
      // An `ssh` of `user@host` leaks the host half too; keep the whole string and the tail.
      if (typeof field !== "string" || field.length < floor) continue;
      identifiers.add(field);
      const afterAt = field.split("@").at(-1);
      if (afterAt && afterAt.length >= floor) identifiers.add(afterAt);
    }
  }
  return [...identifiers];
}

describe("privacy guard precision", () => {
  it.each([
    "@modelcontextprotocol/sdk is an allowed twenty-letter token",
    "Supabase EventSourcedHubStore adapter"
  ])("allows named vocabulary and case-distinct identifiers: %s", (source) => {
    expect(projectRefLeaks(source)).toEqual([]);
  });

  it.each([
    "Supabase abcdefghijklmnopqrst",
    "Supabase project ref `abcdefghijklmnopqrst`",
    "Project abcdefghijklmnopqrst (test-region)",
    "https://abcdefghijklmnopqrst.supabase.co",
    "abcdefghijklmnopqrst",
    "Supabase project ref: `abcdefghijklmnopqrst`",
    "Project ref: abcdefghijklmnopqrst",
    "Project: abcdefghijklmnopqrst",
    "**Project ref** abcdefghijklmnopqrst",
    "supabase link --project-ref abcdefghijklmnopqrst",
    "| project ref | abcdefghijklmnopqrst |",
    "https://supabase.com/dashboard/project/abcdefghijklmnopqrst",
    "postgresql://postgres.abcdefghijklmnopqrst:FAKE_TEST_PASSWORD@aws-0-test.pooler.supabase.com:5432/postgres",
    "SUPABASE_PROJECT_REF=abcdefghijklmnopqrst",
    'projectRef: "abcdefghijklmnopqrst"',
    "project_id: abcdefghijklmnopqrst",
    "abcdefghijklmnopqrst.storage.supabase.co",
    '<div data-project="abcdefghijklmnopqrst">',
    "CSS class: abcdefghijklmnopqrst-panel",
    "Product identifier: abcdefghijklmnopqrst",
    "@modelcontextprotocol/sdk and abcdefghijklmnopqrst",
    "https://modelcontextprotocol.supabase.co"
  ])("detects a project binding regardless of its surrounding syntax: %s", (source) => {
    expect(projectRefLeaks(source)).toEqual([source]);
  });

  it("guards short aliases, SSH host tails, and specific filesystem paths", () => {
    // A name colliding with product vocabulary is an operator-visible finding, not a reason
    // to exempt every short alias. Any necessary exemption must name that specific value.
    const raw = JSON.stringify({ hosts: [
      { name: "serai", ssh: "tester@node", repoPath: "/opt/test-fixture-repo" },
      { name: "testbox", ssh: "testbox", envFile: "/opt/test-fixture.env" },
      { name: "fixture-long-host", ssh: "tester@fixture-long-host" },
      { name: "abc", ssh: "ab", repoPath: "short", envFile: "tiny" }
    ] });
    expect(registeredHostIdentifiers(raw).sort()).toEqual([
      "/opt/test-fixture-repo", "/opt/test-fixture.env", "fixture-long-host", "tester@fixture-long-host",
      "tester@node", "node", "serai", "testbox"
    ].sort());
  });

  it.each([undefined, "", JSON.stringify({ hosts: [] })])("allows an absent or empty host registry: %s", (raw) => {
    // Pass an explicit empty string for absent input so this fixture never falls back to local state.
    expect(registeredHostIdentifiers(raw ?? "")).toEqual([]);
  });

  it("refuses a present malformed host registry", () => {
    expect(() => registeredHostIdentifiers("{broken")).toThrow(/present but not valid JSON/);
  });
});

describe("canonical map twins carry no operator account binding", () => {
  const twins: Array<[string, string]> = [
    ["docs/SYSTEM_MAP.md", systemMap],
    ["docs/system-map.html", systemMapHtml]
  ];
  beforeEach((context) => requireExportedPath(context, SYSTEM_MAP, SYSTEM_MAP_HTML));

  it.each(twins)("%s names no live Supabase project ref", (_name, source) => {
    expect(projectRefLeaks(source)).toEqual([]);
  });

  it.each(twins)("%s names no deployment-host filesystem path", (_name, source) => {
    const leaks = source
      .split("\n")
      .filter((line) => /\/opt\/serai\b/.test(line))
      .map((line) => line.trim());
    expect(leaks).toEqual([]);
  });

  it.each(twins)("%s still explains the data layer it stopped naming a project for", (_name, source) => {
    expect(source).toMatch(/SUPABASE_PROJECT_REF/);
  });
});

// W-41-2: SYSTEM_MAP.md:9 already fences the ledger boundary — which migrations are applied live
// is deploy state and DB_PLAN owns it — and :156-157 enforce it on the map twins. ARCHITECTURE is
// the third canonical doc and was outside that fence, so it called `20260908000100_authority_
// boundary.sql` "pending" long after DB_PLAN recorded it applied (2026-09-09, ledger 242). The
// narrative doc must carry NO deployment-state adjective at all, not a corrected one: an adjective
// that is right today is a second copy of the ledger that rots on the next apply.
const APPLY_STATE_ADJECTIVE = /\b(pending|applied|operator-pending)\b[^.]*\.sql/i;
// A relation and its apply-state claim must be nearby within the same sentence. Referencing
// the ledger's qualified table is structural documentation, not a claim about a feature migration.
function hasRelationApplyState(line: string): boolean {
  return line.replace(/\bsupabase_migrations\.schema_migrations\b/g, "<ledger>").split(".").some((sentence) => {
    // Keep relation names case-sensitive: DB_PLAN is a document, not a relation.
    const relations = [...sentence.matchAll(/\b[a-z][a-z0-9]*_[a-z0-9_]+\b/g)];
    const states = [...sentence.matchAll(/\b(?:pending(?: operator)? apply|(?:not yet )?applied)\b/gi)];
    return relations.some((relation) => states.some((state) =>
      Math.max(state.index - (relation.index + relation[0].length),
        relation.index - (state.index + state[0].length)) <= 80
    ));
  });
}

function applyStateLeaks(source: string): string[] {
  return source.split("\n").filter((line) =>
    APPLY_STATE_ADJECTIVE.test(line) ||
    hasRelationApplyState(line)
  ).map((line) => line.trim());
}

describe("DB_PLAN alone owns migration apply state", () => {
  it.for([
    ["docs/SYSTEM_MAP.md", systemMap],
    ["docs/system-map.html", systemMapHtml]
  ] as const)("%s carries no per-migration apply-state adjective", ([name, source], context) => {
    requireExportedPath(context, name);
    expect(applyStateLeaks(source)).toEqual([]);
  });

  it.each([
    "`retrieval_maintenance_state` (authored 2026-09-16, pending operator apply)",
    "retrieval_maintenance_state was applied yesterday",
    "pending `20260921000100_retrieval_maintenance_state.sql`",
    "Applied yesterday: `retrieval_maintenance_state`",
    "Not yet applied: `retrieval_maintenance_state`",
    "`retrieval_maintenance_state` was applied per `supabase_migrations.schema_migrations`"
  ])("detects relation-specific apply state: %s", (line) => {
    expect(applyStateLeaks(line)).toEqual([line]);
  });

  it.each([
    "DB_PLAN owns which migrations are applied and which are pending operator apply.",
    "The local-chain-only table is `retrieval_maintenance_state`.",
    "Run pnpm db:push:exact <reviewed-version> --apply.",
    "DB_PLAN owns which migrations are applied according to `supabase_migrations.schema_migrations`.",
    "The `supabase_migrations.schema_migrations` ledger records which migrations are applied live.",
    "DATA includes `retrieval_maintenance_state`. Applied-vs-pending ledger lives in docs/DB_PLAN.md.",
    "Applied-vs-pending ledger lives in docs/DB_PLAN.md. DATA includes `retrieval_maintenance_state`."
  ])("allows ledger boundaries and structural facts: %s", (line) => {
    expect(applyStateLeaks(line)).toEqual([]);
  });
  it("keeps deployment-state adjectives out of ARCHITECTURE", (context) => {
    requireExportedPath(context, ARCHITECTURE);
    const offenders = architecture
      .split("\n")
      .filter((line) => APPLY_STATE_ADJECTIVE.test(line))
      .map((line) => line.trim().slice(0, 160));
    expect(offenders).toEqual([]);
  });

  it("points ARCHITECTURE at DB_PLAN for apply state instead of restating it", (context) => {
    requireExportedPath(context, ARCHITECTURE);
    expect(architecture).toContain("docs/DB_PLAN.md");
  });
});

// W-41-4: `pnpm db:push` maps to scripts/db-push-guarded.mjs, whose REFUSAL (:37-40, emitted at
// :1009 and :1018) is unconditional — it applies EVERY pending migration and ignores --dry-run, so
// it would sweep in a concurrent lane's WIP. A doc that prints it hands the reader a command the
// repo refuses. Only these three instruction docs are scoped: DB_PLAN carries ~20 HISTORICAL
// mentions, including DB_PLAN.md:139 which is the sentence explaining WHY the bare form is
// prohibited, and a substring ban would delete its own rationale.
const INSTRUCTION_DOCS: Array<[string, string]> = [
  ["README.md", readme],
  ["docs/AUTH_SETUP.md", authSetup],
  ["docs/SYSTEM_MAP.md", systemMap]
];
/** `pnpm db:push` NOT continued by `:exact` — the guarded wrapper's refused form. */
const BARE_DB_PUSH = /\bpnpm\s+db:push(?!:exact)/;

describe("migration instruction docs name only the supported apply lane", () => {
  it.for(INSTRUCTION_DOCS)("%s never prints the refused bare pnpm db:push", ([name, source], context) => {
    requireExportedPath(context, name);
    const offenders = source
      .split("\n")
      .filter((line) => BARE_DB_PUSH.test(line))
      .map((line) => line.trim().slice(0, 160));
    expect(offenders).toEqual([]);
  });

  it("still documents the supported exact-version form somewhere in those docs", (context) => {
    requireExportedPath(context, AUTH_SETUP);
    const named = INSTRUCTION_DOCS.filter(([, source]) => /pnpm db:push:exact/.test(source));
    expect(named.map(([name]) => name)).toContain("README.md");
    expect(named.map(([name]) => name)).toContain("docs/AUTH_SETUP.md");
  });

  it("leaves DB_PLAN's historical mentions and its prohibition rationale intact", (context) => {
    requireExportedPath(context, DB_PLAN);
    // The guard rule itself is stated in DB_PLAN; banning the substring repo-wide would erase it.
    expect(dbPlan).toMatch(BARE_DB_PUSH);
  });
});

// ---------------------------------------------------------------------------
// W-41-7: three SYSTEM_MAP numbers the existing gate did not derive.
//
// The block at :178-218 already derives CLI verbs, web pages, skills, subsystems and the MCP
// inventory from the tree. Three more were still hand-maintained literals, and all three had
// rotted: the version-ledger kind count ("33-kind" vs 35 members), the §5 per-domain table column
// (25 rows summing to 113 against a stated 126), and the `Snapshot:` header (2026-08-25, three
// weeks behind the newest migration). Each one is derived here from its real source instead.
// ---------------------------------------------------------------------------

/** `VersionedResourceKind` in packages/core/src/types/entities/_base.ts is the version-ledger universe. */
function versionedResourceKindCount(): number {
  const source = readFileSync(join(repoRoot, "packages", "core", "src", "types", "entities", "_base.ts"), "utf8");
  const union = source.match(/export type VersionedResourceKind =([\s\S]*?);/)?.[1];
  if (!union) {
    throw new Error("packages/core/src/types/entities/_base.ts no longer exports VersionedResourceKind.");
  }
  return new Set([...union.matchAll(/"([^"]+)"/g)].map((match) => match[1]!)).size;
}

/**
 * Public base tables created by the complete local migration chain. Private projection schemas
 * are separate from the product-domain inventory. `create table` is only recognized at
 * the start of a line so a command tag inside a string literal (`'CREATE TABLE AS'` in
 * 20260619000300) cannot be mistaken for a relation.
 */
function publicBaseTables(sql: string): Set<string> {
  const tables = new Set<string>();
  const pattern = /^[\t ]*create\s+table\s+(?:if\s+not\s+exists\s+)?(?:"?([a-z_][a-z0-9_]*)"?\.)?"?([a-z_][a-z0-9_]*)"?(?=\s|\()/gim;
  for (const match of sql.matchAll(pattern)) {
    if (match[1] === undefined || match[1].toLowerCase() === "public") tables.add(match[2]!);
  }
  return tables;
}

function migrationChainBaseTables(files = migrationFiles): Set<string> {
  return new Set(files.flatMap((file) => [...publicBaseTables(readFileSync(join(migrationsDir, file), "utf8"))]));
}

/** `**auth / workspaces / projects**` (DB_PLAN) and `auth/workspaces/projects` (the maps) are one domain. */
function normalizeDomainLabel(label: string): string {
  return label
    .replace(/\*\*/g, "")
    .replace(/\([^)]*\)/g, "")
    .toLowerCase()
    .replace(/\s*\/\s*/g, "/")
    .replace(/\s+/g, " ")
    .trim();
}

interface DomainMembership {
  /** Domain order as DB_PLAN §3 lists it. */
  domains: string[];
  /** relation name → owning domain. */
  owner: Map<string, string>;
  /** Relations named by more than one row (or twice in one row). */
  duplicates: string[];
  /** Relations DB_PLAN explicitly annotates as views, e.g. `resource_version_heads` (view projection). */
  views: Set<string>;
}

/** DB_PLAN §3 is the relation→domain membership map; every other per-domain count derives from it. */
function dbPlanDomainMembership(): DomainMembership {
  const section = dbPlan.match(/## 3\. Domain map \(all tables → product domain\)[\s\S]*?(?=\n## 4\.)/)?.[0];
  if (!section) throw new Error("DB_PLAN.md is missing its domain map section.");
  const rows = section.split("\n").filter((line) => /^\|\s*\*\*/.test(line));
  const membership: DomainMembership = { domains: [], owner: new Map(), duplicates: [], views: new Set() };
  for (const row of rows) {
    const cells = row.split("|").map((cell) => cell.trim());
    const domain = normalizeDomainLabel(cells[1] ?? "");
    if (!domain) throw new Error(`DB_PLAN.md domain row has no domain name: ${row.slice(0, 80)}`);
    membership.domains.push(domain);
    // A 14-digit migration version also appears in backticks in one row; `[a-z_]` excludes it.
    for (const match of (cells[3] ?? "").matchAll(/`([a-z_][a-z0-9_]*)`(?:\s*\(([^)]*)\))?/g)) {
      const relation = match[1]!;
      if (membership.owner.has(relation)) membership.duplicates.push(relation);
      else membership.owner.set(relation, domain);
      if (/\bview\b/i.test(match[2] ?? "")) membership.views.add(relation);
    }
  }
  return membership;
}

/**
 * SYSTEM_MAP §5 reconciles the complete local chain with the verified-live checkpoint.
 * An empty chain-only set must be explicit; omitted table names cannot silently mean zero.
 */
function localChainProfile(): { chainTotal: number; chainOnly: Set<string> } {
  const total = systemMap.match(/complete local migration chain defines \*\*(\d+) base tables\*\*/)?.[1];
  const sentence = systemMap.split("\n").find((line) => /local-chain-only/i.test(line));
  if (!total || !sentence) {
    throw new Error("SYSTEM_MAP.md must state the local migration chain total and name its local-chain-only tables.");
  }
  const chainOnly = new Set([...sentence.matchAll(/`([a-z_][a-z0-9_]*)`/g)].map((match) => match[1]!));
  if (/\bzero local-chain-only tables\b/i.test(sentence)) {
    if (chainOnly.size !== 0) throw new Error("SYSTEM_MAP.md claims zero chain-only tables but names exclusions.");
  } else if (chainOnly.size === 0) {
    throw new Error("SYSTEM_MAP.md must name local-chain-only tables or explicitly state zero.");
  }
  return { chainTotal: Number(total), chainOnly };
}

/** The `| Domain | Tables |` column of SYSTEM_MAP §5. */
function systemMapDomainTableCounts(): Map<string, number> {
  const section = systemMap.match(/## 5\. Data \([\s\S]*?(?=\n## 6\.)/)?.[0];
  if (!section) throw new Error("SYSTEM_MAP.md is missing its §5 data-domain table.");
  const counts = new Map<string, number>();
  for (const line of section.split("\n")) {
    const cells = line.split("|").map((cell) => cell.trim());
    if (cells.length < 4 || !/^\d+$/.test(cells[2] ?? "")) continue;
    counts.set(normalizeDomainLabel(cells[1] ?? ""), Number(cells[2]));
  }
  return counts;
}

/** The `stats:"N tables"` field of every `layer:"data"` node in the HTML twin. */
function systemMapHtmlDomainTableCounts(): Map<string, number> {
  const counts = new Map<string, number>();
  const pattern = /\{id:"[^"]+", layer:"data", label:"([^"]+)"[^\n]*?stats:"(\d+) (?:live )?tables?"/g;
  for (const match of systemMapHtml.matchAll(pattern)) {
    counts.set(normalizeDomainLabel(match[1]!), Number(match[2]));
  }
  return counts;
}

/** `20260912145624_…sql` → `2026-09-12`. */
function versionDate(version: string): string {
  return `${version.slice(0, 4)}-${version.slice(4, 6)}-${version.slice(6, 8)}`;
}

describe("SYSTEM_MAP derives its inventory numbers from the tree", () => {
  it("counts public domain tables without treating a private schema as a table", () => {
    const fixture = 'create table serai_projection.resource_version_heads (id uuid);\ncreate table public.documents (id uuid);\ncreate table "public"."skills" (id uuid);';
    expect([...publicBaseTables(fixture)].sort()).toEqual(["documents", "skills"]);
  });


  it("states the derived versioned-resource-kind count wherever it names one", (context) => {
    requireExportedPath(context, SYSTEM_MAP, SYSTEM_MAP_HTML, DB_PLAN);
    const kinds = versionedResourceKindCount();
    expect(kinds).toBeGreaterThan(0);
    for (const [name, source] of [
      ["docs/SYSTEM_MAP.md", systemMap],
      ["docs/system-map.html", systemMapHtml],
      ["docs/DB_PLAN.md", dbPlan]
    ] as const) {
      const stated = new Set([...source.matchAll(/\b(\d+)-kind\b/g)].map((match) => Number(match[1])));
      expect({ [name]: [...stated] }).toEqual({ [name]: [kinds] });
    }
  });

  it("assigns every migration-chain base table to exactly one DB_PLAN domain", (context) => {
    requireExportedPath(context, DB_PLAN);
    const chain = migrationChainBaseTables();
    const membership = dbPlanDomainMembership();

    expect(membership.duplicates).toEqual([]);
    expect(membership.domains.length).toBe(25);
    expect(new Set(membership.domains).size).toBe(25);

    const assignedTables = [...membership.owner.keys()].filter((relation) => !membership.views.has(relation));
    expect([...chain].filter((table) => !membership.owner.has(table)).sort()).toEqual([]);
    expect(assignedTables.filter((relation) => !chain.has(relation)).sort()).toEqual([]);
    expect(new Set(assignedTables)).toEqual(chain);

    // Anything DB_PLAN lists that the chain never creates must be labelled a view, so a typo
    // cannot masquerade as one.
    for (const relation of membership.views) expect(chain.has(relation)).toBe(false);
  });

  it("reconciles the chain profile against the explicit applied declaration and dated table checkpoint", (context) => {
    requireExportedPath(context, DB_PLAN, SYSTEM_MAP, SYSTEM_MAP_HTML);
    const chain = migrationChainBaseTables();
    const tableCount = historicalPublicTableCount();
    const { chainTotal, chainOnly } = localChainProfile();

    expect(chainTotal).toBe(chain.size);
    const appliedTables = migrationChainBaseTables(
      migrationSources.filter((row) => !declaredPending.has(row.version)).map((row) => row.file)
    );
    expect([...chainOnly].sort()).toEqual([...chain].filter((table) => !appliedTables.has(table)).sort());
    const htmlChainTotals = [...systemMapHtml.matchAll(/Local chain: (\d+) base tables/g)]
      .map((match) => Number(match[1]));
    expect(htmlChainTotals, "HTML must state the same derived local-chain total as markdown")
      .toEqual([chainTotal]);
    for (const relation of chainOnly) expect(chain.has(relation)).toBe(true);
    expect(chain.size - chainOnly.size).toBe(tableCount);
  });

  it.for([
    ["docs/SYSTEM_MAP.md", systemMapDomainTableCounts],
    ["docs/system-map.html", systemMapHtmlDomainTableCounts]
  ] as const)("matches %s per-domain table counts to the DB_PLAN membership", ([name, read], context) => {
    requireExportedPath(context, name, SYSTEM_MAP, DB_PLAN);
    const chain = migrationChainBaseTables();
    const tableCount = historicalPublicTableCount();
    const { chainOnly } = localChainProfile();
    const membership = dbPlanDomainMembership();

    const expected = new Map<string, number>(membership.domains.map((domain) => [domain, 0]));
    for (const [relation, domain] of membership.owner) {
      if (membership.views.has(relation) || chainOnly.has(relation) || !chain.has(relation)) continue;
      expected.set(domain, (expected.get(domain) ?? 0) + 1);
    }

    const stated = read();
    expect([...stated.keys()].sort()).toEqual([...expected.keys()].sort());
    expect(Object.fromEntries([...stated].sort())).toEqual(Object.fromEntries([...expected].sort()));
    expect([...stated.values()].reduce((sum, value) => sum + value, 0)).toBe(tableCount);
  });

  it("keeps the snapshot header no older than the newest migration, on both twins", (context) => {
    requireExportedPath(context, SYSTEM_MAP, SYSTEM_MAP_HTML);
    const newest = versionDate(migrationVersions.at(-1)!);
    const markdown = systemMap.match(/^> Snapshot: (\d{4}-\d{2}-\d{2})/m)?.[1];
    const html = systemMapHtml.match(/snapshot (\d{4}-\d{2}-\d{2})/)?.[1];
    expect(markdown).toBeDefined();
    expect(html).toBe(markdown);
    expect(markdown! >= newest).toBe(true);
  });
});

describe("the privacy scrub holds across every tracked file it covers", () => {
  const covered = PRIVACY_SCRUBBED_FILES.map((path) => [path, readRepoFile(path)] as const);

  it("resolves every covered file, so a rename cannot silently empty this gate", (context) => {
    requireExportedPath(context, ...PRIVACY_SCRUBBED_FILES.filter((path) => path.startsWith("docs/")));
    expect(covered.filter(([, source]) => source === undefined).map(([path]) => path)).toEqual([]);
    expect(covered.length).toBe(PRIVACY_SCRUBBED_FILES.length);
  });

  it.each([
    ["operator registry", readRepoFile(".serai/hosts.json")],
    ["short-alias fixture", JSON.stringify({ hosts: [{ name: "testbox", ssh: "testbox" }] })]
  ])("keeps the echo gate non-vacuous for a populated %s", (_name, raw) => {
    if (!raw) return; // A checkout without the optional registry has nothing to echo.
    const hosts = (JSON.parse(raw) as { hosts?: unknown[] }).hosts ?? [];
    if (hosts.length === 0) return;
    expect(registeredHostIdentifiers(raw).length,
      "a populated host registry that yields no identifiers turns the echo gate into a no-op")
      .toBeGreaterThan(0);
  });

  it.each(covered)("%s embeds no Supabase project-ref URL", (_path, source) => {
    const leaks = (source ?? "")
      .split("\n")
      .filter((line) => PROJECT_REF_URL.test(line))
      .map((line) => line.trim().slice(0, 160));
    expect(leaks).toEqual([]);
  });

  it.each(covered)("%s names no deployment-host filesystem path", (_path, source) => {
    const leaks = (source ?? "")
      .split("\n")
      .filter((line) => /\/opt\/serai\b/.test(line))
      .map((line) => line.trim().slice(0, 160));
    expect(leaks).toEqual([]);
  });

  it.each(covered)("%s echoes no identifier from the operator host registry", (_path, source) => {
    const identifiers = registeredHostIdentifiers();
    const haystack = (source ?? "").toLowerCase();
    expect(identifiers.filter((identifier) => haystack.includes(identifier.toLowerCase()))).toEqual([]);
  });

  it("keeps the CLI's own help and error text on the parameter form", () => {
    for (const path of ["apps/cli/src/cli-help.ts", "apps/cli/src/handlers/fleet-remote.ts"]) {
      expect({ [path]: readRepoFile(path)?.includes("--host <host>") }).toEqual({ [path]: true });
    }
  });
});
