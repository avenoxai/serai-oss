import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { FLEET_LANE_DB_HINT, isFleetLaneEnv, missingDbEnvHint } from "./lane-db-hint.mjs";

// Review F5 (INJ-2 follow-up). A permission-skipped fleet lane that runs one of the read-only DB
// helpers without credentials must not be taught to load the main checkout's `.env`: it gets the
// hub-held route and the report-the-query fallback, and no --env-file recipe at all.

const LANE_ENV = { SERAI_FLEET_MANIFEST: "/tmp/fleets/fixture/manifest.json", SERAI_LANE_ROLE: "executor" };
const HOST_KEY = ["SERAI", "HOST", "ENV", "FILE"].join("_");

test("recognises a fleet lane by any of its lane markers, and nothing else", () => {
  assert.equal(isFleetLaneEnv({ SERAI_FLEET_MANIFEST: "/tmp/m.json" }), true);
  assert.equal(isFleetLaneEnv({ SERAI_LANE_ROLE: "executor" }), true);
  assert.equal(isFleetLaneEnv({ SERAI_LANE_CLAIMS: "apps/cli/src" }), true);
  assert.equal(isFleetLaneEnv({ SERAI_LANE_ROLE: "   " }), false);
  assert.equal(isFleetLaneEnv({ PATH: "/usr/bin", SERAI_WORKSPACE_ID: "ws_demo" }), false);
});

test("hands a lane the hub route instead of the human recipe", () => {
  const human = "Re-run as: node --env-file=<abs path to the main checkout .env> scripts/db-q.mjs";
  assert.equal(missingDbEnvHint(human, LANE_ENV), FLEET_LANE_DB_HINT);
  assert.equal(missingDbEnvHint(human, {}), human);
  assert.doesNotMatch(FLEET_LANE_DB_HINT, /--env-file|\.env\b/u);
  assert.match(FLEET_LANE_DB_HINT, /hub invoke-host-command/u);
  assert.match(FLEET_LANE_DB_HINT, /final report/u);
});

for (const [script, args] of [
  ["db-q.mjs", ["select 1"]],
  ["check-migration-content-drift.mjs", []],
  ["check-embedding-space.mjs", []]
]) {
  test(`${script} gives a lane without credentials no --env-file recipe, even with a host env-file pointer`, () => {
    const result = spawnSync(process.execPath, [join(import.meta.dirname, script), ...args], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", ...LANE_ENV, [HOST_KEY]: "/opt/serai/.env" }
    });

    assert.notEqual(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /--env-file/u);
    assert.doesNotMatch(result.stderr, /\/opt\/serai\/\.env/u);
    assert.match(result.stderr, /hub invoke-host-command/u);
  });
}

// The entrypoint check compared argv[1] to this module's path as plain strings. Node resolves the
// module through symlinks and leaves argv[1] alone, so a checkout reached through a symlinked path
// made the comparison false and the guard exited 0 without checking anything.
test("check-embedding-space.mjs still runs when the checkout is reached through a symlinked path", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "embedding-space-entry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const link = join(dir, "scripts-link");
  try {
    symlinkSync(import.meta.dirname, link, "dir");
  } catch (error) {
    if (process.platform === "win32") return t.skip(`cannot create a directory symlink here: ${error.code}`);
    throw error;
  }
  // No credentials in the environment: the guard refuses before any request is made.
  const result = spawnSync(process.execPath, [join(link, "check-embedding-space.mjs")], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "" }
  });
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /missing SUPABASE_PROJECT_REF \/ SUPABASE_ACCESS_TOKEN/u);
  assert.equal(result.stdout, "");
});

// db-q.mjs is trusted by the harness through its pinned sha256 (DB_QUERY_SCRIPT_SHA256), so it
// must not import an unpinned sibling module; it inlines the lane hint instead. Keep both copies equal.
test("db-q.mjs inlines the lane hint and imports nothing relative but the core dist", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("./db-q.mjs", import.meta.url), "utf8");
  const relativeImports = [...source.matchAll(/^import [^\n]* from "(\.[^"]+)";$/gmu)].map((match) => match[1]);
  assert.deepEqual(relativeImports, ["../packages/core/dist/index.js"]);
  const inlinedHint = source.match(/const FLEET_LANE_DB_HINT =\n([\s\S]*?);\n/u);
  assert.ok(inlinedHint, "db-q.mjs declares FLEET_LANE_DB_HINT");
  assert.equal(new Function(`return ${inlinedHint[1]};`)(), FLEET_LANE_DB_HINT);
  const markers = source.match(/const FLEET_LANE_ENV_MARKERS = (\[[^\]]*\]);/u);
  assert.ok(markers, "db-q.mjs declares FLEET_LANE_ENV_MARKERS");
  const { FLEET_LANE_ENV_MARKERS } = await import("./lane-db-hint.mjs");
  assert.deepEqual(JSON.parse(markers[1]), [...FLEET_LANE_ENV_MARKERS]);
});
