import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { bashExecutable } from "./helpers/bash-executable";
import { requireExportedPath } from "./helpers/public-export-absent";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const EXPORT_SCRIPT = ".agents/skills/gptpro/scripts/export.sh";
const exportScript = resolve(repoRoot, EXPORT_SCRIPT);
const sandboxes: string[] = [];

function makeSandbox(withEnv: boolean): { root: string; output: string; bin: string; nodeLog: string; cpLog: string } {
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "serai-gptpro-export-")));
  sandboxes.push(sandbox);
  const root = join(sandbox, "repo");
  const output = join(sandbox, "output");
  const bin = join(sandbox, "bin");
  const nodeLog = join(sandbox, "node.log");
  const cpLog = join(sandbox, "cp.log");

  for (const path of [
    "packages/core", "apps/web", "apps/cli", "apps/mcp-server", "packages/bench",
    "supabase/migrations", "docs", "adrs", "prds", "scripts"
  ]) mkdirSync(join(root, path), { recursive: true });
  writeFileSync(join(root, "supabase/migrations/one.sql"), "-- one\n");
  writeFileSync(join(root, "supabase/migrations/two.sql"), "-- two\n");
  writeFileSync(join(root, "scripts/db-review-snapshot.mjs"), "// invoked through the node stub\n");
  if (withEnv) writeFileSync(join(root, ".env"), "SUPABASE_PROJECT_REF=fake\n");
  mkdirSync(bin);

  writeFileSync(join(bin, "node"), `#!/usr/bin/env bash
printf '%s\\n' "$*" > ${JSON.stringify(nodeLog)}
printf '{"tables":2}\\n' > "$SERAI_DB_REVIEW_OUTPUT_DIR/_summary.json"
`);
  writeFileSync(join(bin, "cp"), `#!/usr/bin/env bash
if [[ "$1" == */serai-db-review.*/_summary.json ]]; then
  printf '%s\\n' "$1" > ${JSON.stringify(cpLog)}
  cat "$1" > "$2"
else
  /bin/cp "$@"
fi
`);
  chmodSync(join(bin, "node"), 0o755);
  chmodSync(join(bin, "cp"), 0o755);
  return { root, output, bin, nodeLog, cpLog };
}

function runExport(withEnv: boolean) {
  const fixture = makeSandbox(withEnv);
  const result = spawnSync(bashExecutable(), [exportScript], {
    cwd: fixture.root,
    env: {
      ...process.env,
      PATH: `${fixture.bin}:${process.env.PATH ?? ""}`,
      SERAI_ROOT: fixture.root,
      OUTPUT_DIR: fixture.output,
      TMPDIR: fixture.root
    },
    encoding: "utf8"
  });
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  return { ...fixture, stdout: result.stdout };
}

afterEach(() => {
  for (const sandbox of sandboxes.splice(0)) rmSync(sandbox, { recursive: true, force: true });
});

// The export is a POSIX operator tool (bash, rsync, zip, a /tmp snapshot directory) and these cases
// drive it through `:`-separated PATH stubs; nothing here is skipped on macOS or Linux.
// The gptpro skill lives under .agents/ and .claude/, which the public export does not carry; each
// case skips there with that reason and runs unchanged wherever the skill is present.
describe.skipIf(process.platform === "win32")("gptpro export schema snapshot", () => {
  // Read as text on purpose: running a copy that still had a default output folder would write
  // the export into that folder on whichever machine runs the suite.
  it.for([".agents/skills/gptpro", ".claude/skills/gptpro"])(
    "%s keeps machine-specific paths out of the script and out of the instructions that run it",
    (skill, context) => {
      requireExportedPath(context, `${skill}/scripts/export.sh`, `${skill}/SKILL.md`);
      const script = readFileSync(resolve(repoRoot, skill, "scripts/export.sh"), "utf8");
      const instructions = readFileSync(resolve(repoRoot, skill, "SKILL.md"), "utf8");
      expect(script).toContain('SERAI_ROOT="${SERAI_ROOT:-$(git rev-parse --show-toplevel)}"');
      expect(script).toContain(': "${OUTPUT_DIR:?OUTPUT_DIR must be set to the operator-configured upload folder}"');
      for (const source of [script, instructions]) expect(source).not.toMatch(/\/Users\/|~\/Desktop/u);
      // The script has no default output folder, so the instructions may not show a bare run:
      // every command that names the script sits in a block that requires OUTPUT_DIR first.
      const blocks = instructions.split("```").filter((_, index) => index % 2 === 1).filter((block) => block.includes("export.sh"));
      expect(blocks.length).toBeGreaterThan(0);
      for (const block of blocks) {
        expect(block).toContain(': "${OUTPUT_DIR:?Set OUTPUT_DIR to the operator-configured upload folder}"');
        expect(block).toContain(`"$SERAI_ROOT/${skill}/scripts/export.sh"`);
      }
    }
  );

  it("loads the repository env and copies the snapshot script's summary output", (context) => {
    requireExportedPath(context, EXPORT_SCRIPT);
    const fixture = runExport(true);
    expect(readFileSync(fixture.nodeLog, "utf8").trim()).toBe("--env-file=.env scripts/db-review-snapshot.mjs");
    // The summary comes from the directory this export made for the snapshot (the stub writes it
    // there and the copy reads it back), under the export's own temp root, never a shared fixed path.
    const copied = readFileSync(fixture.cpLog, "utf8").trim();
    expect(copied).toMatch(/\/serai-db-review\.[^/]+\/_summary\.json$/u);
    expect(dirname(dirname(copied))).toBe(fixture.root);
    // ... and that directory does not outlive the export.
    expect(readdirSync(fixture.root).filter((name) => name.startsWith("serai-db-review"))).toEqual([]);
    const zipped = spawnSync("unzip", ["-p", join(fixture.output, "serai-db.zip"), "db/schema-snapshot.json"], { encoding: "utf8" });
    expect(zipped.status).toBe(0);
    expect(zipped.stdout).toBe('{"tables":2}\n');
  });

  it("keeps the optional snapshot skipped when the repository env file is absent", (context) => {
    requireExportedPath(context, EXPORT_SCRIPT);
    const fixture = runExport(false);
    expect(fixture.stdout).toContain("schema snapshot skipped (no DB env)");
    expect(() => readFileSync(fixture.nodeLog)).toThrow();
  });

  it("never runs the snapshot or copies a stale summary when the env file is absent", (context) => {
    requireExportedPath(context, EXPORT_SCRIPT);
    const fixture = runExport(false);
    expect(() => readFileSync(fixture.cpLog)).toThrow();
    const listing = spawnSync("unzip", ["-Z1", join(fixture.output, "serai-db.zip")], { encoding: "utf8" });
    expect(listing.status).toBe(0);
    expect(listing.stdout).toContain("db/migrations/one.sql");
    expect(listing.stdout).not.toContain("schema-snapshot.json");
  });

  it("ships no env file in any bundle even when the repository has one", (context) => {
    requireExportedPath(context, EXPORT_SCRIPT);
    const fixture = runExport(true);
    writeFileSync(join(fixture.root, "apps/web/.env"), "IGNORED=1\n");
    writeFileSync(join(fixture.root, "apps/web/.env.local"), "IGNORED=1\n");
    writeFileSync(join(fixture.root, "apps/web/kept.ts"), "export {};\n");
    const rerun = spawnSync(bashExecutable(), [exportScript], {
      cwd: fixture.root,
      env: {
        ...process.env,
        PATH: `${fixture.bin}:${process.env.PATH ?? ""}`,
        SERAI_ROOT: fixture.root,
        OUTPUT_DIR: fixture.output,
        TMPDIR: fixture.root
      },
      encoding: "utf8"
    });
    expect(rerun.status).toBe(0);
    const names: string[] = [];
    for (const bundle of ["core", "web", "cli", "mcp", "bench", "db", "docs"]) {
      const listing = spawnSync("unzip", ["-Z1", join(fixture.output, `serai-${bundle}.zip`)], { encoding: "utf8" });
      if (listing.status === 0) names.push(...listing.stdout.split("\n").filter(Boolean));
    }
    expect(names).toContain("web/web/kept.ts");
    expect(names.filter((name) => /(^|\/)\.env(\.|$)/u.test(name))).toEqual([]);
  });

  it("keeps the snapshot stanza identical in the .agents and .claude copies of the script", (context) => {
    requireExportedPath(context, EXPORT_SCRIPT, ".claude/skills/gptpro/scripts/export.sh");
    const stanza = (path: string): string => {
      const source = readFileSync(resolve(repoRoot, path), "utf8");
      const start = source.indexOf("# Opportunistic live schema snapshot");
      const end = source.indexOf("zip_bundle db", start);
      expect(start).toBeGreaterThan(0);
      expect(end).toBeGreaterThan(start);
      return source.slice(start, end);
    };
    const agents = stanza(".agents/skills/gptpro/scripts/export.sh");
    expect(agents).toContain('snapshot_dir="$(mktemp -d "${TMPDIR:-/tmp}/serai-db-review.XXXXXX")"');
    expect(agents).toContain('SERAI_DB_REVIEW_OUTPUT_DIR="$snapshot_dir" node --env-file=.env scripts/db-review-snapshot.mjs >/dev/null 2>&1');
    expect(agents).toContain('[ -f "$SERAI_ROOT/.env" ]');
    expect(stanza(".claude/skills/gptpro/scripts/export.sh")).toBe(agents);
  });

  it("derives the migration total from the SQL files", (context) => {
    requireExportedPath(context, EXPORT_SCRIPT);
    const fixture = runExport(false);
    expect(fixture.stdout).toContain("DB_PLAN.md + 2 forward-only migrations");
    expect(fixture.stdout).not.toContain("151 forward-only migrations");
  });
});
