import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

function scannerRoot(root) {
  for (const directory of ["scripts/lib", "apps/web/app/api", "apps/web/lib", "apps/cli/src", "apps/mcp-server/src", "packages/core/src"]) {
    mkdirSync(join(root, directory), { recursive: true });
  }
  // The scanner's whole static import closure: its committed mode reads Git objects through
  // the snapshot helper and its portable spawn wrapper; the entry helper resolves symlinks.
  for (const file of ["check-egress-ratchet.mjs", "quality-inventory-lib.mjs", "git-commit-snapshot.mjs", "lib/portable-spawn.mjs", "lib/script-entry.mjs"]) {
    copyFileSync(new URL(file, import.meta.url), join(root, "scripts", file));
  }
  return root;
}

test("inventories wrapped web error sinks alongside direct NextResponse errors", () => {
  const root = mkdtempSync(join(tmpdir(), "serai-egress-wrapper-"));
  try {
    scannerRoot(root);
    writeFileSync(join(root, "apps/web/lib/refusals.ts"), [
      "export function webFailureJson(error: string) { /* wrapper declaration is not an egress */ }",
      'return webFailureJson("Conflict", 409);',
      'return NextResponse.json({ error: "Conflict" }, { status: 409 });',
      'const response = webFailureJson("Unavailable", 503);'
    ].join("\n"));
    const result = JSON.parse(execFileSync(process.execPath,
      [join(root, "scripts/check-egress-ratchet.mjs"), "--json", "--no-check"], { encoding: "utf8" }));
    assert.deepEqual(result.items.map(({ line, kind, classification }) => ({ line, kind, classification })),
      [2, 3, 4].map(line => ({ line, kind: "next-json-error", classification: "web-lib-egress" })));
    assert.equal(result.summary.total, 3);
    assert.equal(result.summary.unknown, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a scanner reached through a symlinked path still measures and fails closed on drift", t => {
  const root = mkdtempSync(join(tmpdir(), "serai-egress-link-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const real = scannerRoot(join(root, "real")), link = join(root, "link");
  try { symlinkSync(real, link, "dir"); } catch (error) { if (error.code === "EPERM") { t.skip("symlink privilege unavailable"); return; } throw error; }
  writeFileSync(join(real, "apps/web/lib/refusals.ts"), 'return NextResponse.json({ error: "Conflict" }, { status: 409 });\n');
  writeFileSync(join(real, "scripts/quality-ratchet-baseline.json"), JSON.stringify({ egress: { total: 0, byClassification: {}, byKind: {}, unknown: 0 } }));
  const env = { ...process.env }; delete env.SERAI_QUALITY_BASELINE_PATH;
  const run = args => spawnSync(process.execPath, [join(link, "scripts/check-egress-ratchet.mjs"), ...args], { cwd: root, env, encoding: "utf8" });
  const listed = run(["--json", "--no-check"]);
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(JSON.parse(listed.stdout).summary.total, 1, "the entrypoint ran instead of silently exiting");
  const checked = run([]);
  assert.equal(checked.status, 1, "a drifted inventory must not exit 0 through a symlinked entrypoint");
  assert.match(checked.stderr, /egress inventory drifted/);
});

test("a count-preserving move of an egress site to another file fails the ratchet", t => {
  const root = scannerRoot(mkdtempSync(join(tmpdir(), "serai-egress-move-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env }; delete env.SERAI_QUALITY_BASELINE_PATH;
  const run = args => spawnSync(process.execPath, [join(root, "scripts/check-egress-ratchet.mjs"), ...args], { cwd: root, env, encoding: "utf8" });
  const reviewed = join(root, "apps/web/app/api/reviewed/route.ts");
  const unreviewed = join(root, "apps/web/app/api/unreviewed/route.ts");
  mkdirSync(join(root, "apps/web/app/api/reviewed"), { recursive: true });
  mkdirSync(join(root, "apps/web/app/api/unreviewed"), { recursive: true });
  writeFileSync(reviewed, "return NextResponse.json({ error: error.message }, { status: 500 });\n");
  writeFileSync(unreviewed, "export const ok = true;\n");

  // Pin the baseline from the reviewed tree, exactly as a maintainer would after review.
  const pinned = JSON.parse(run(["--json", "--no-check"]).stdout);
  writeFileSync(join(root, "scripts/quality-ratchet-baseline.json"),
    JSON.stringify({ egress: { ...pinned.summary, ...pinned.nameSets } }));
  const clean = run([]);
  assert.equal(clean.status, 0, `the pinned tree itself must pass: ${clean.stderr}`);

  // Move the sink: the reviewed route stops leaking, an unreviewed route starts. Every count
  // (total, per classification, per kind) is unchanged, so a count-only ratchet passes.
  writeFileSync(reviewed, "export const ok = true;\n");
  writeFileSync(unreviewed, "return NextResponse.json({ error: error.message }, { status: 500 });\n");
  const moved = JSON.parse(run(["--json", "--no-check"]).stdout);
  assert.deepEqual(moved.summary, pinned.summary, "precondition: the move preserves every count");

  const checked = run([]);
  assert.equal(checked.status, 1, "a moved egress site must not pass review silently");
  assert.match(checked.stderr, /apps\/web\/app\/api\/unreviewed\/route\.ts/);
  assert.match(checked.stderr, /apps\/web\/app\/api\/reviewed\/route\.ts/);
});
