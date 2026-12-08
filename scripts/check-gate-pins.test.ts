import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { checkGatePins } from "./check-gate-pins.mjs";
import { CLI_RUNTIME_OWNERS, executePlan, planFastGate } from "./verify-fast.mjs";
import { ACTIVE_PERF_GOAL_PATH } from "../packages/bench/src/system-eval/perf/goal.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const goalPath = `packages/bench/${ACTIVE_PERF_GOAL_PATH}`;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "serai-gate-pins-"));
  const put = (path: string, value: string | Buffer) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), value);
  };
  for (const file of Object.keys(CLI_RUNTIME_OWNERS)) {
    put(`apps/cli/${file}`, readFileSync(join(repoRoot, "apps/cli", file)));
  }
  const goal = JSON.parse(readFileSync(join(repoRoot, goalPath), "utf8"));
  goal.protectedArtifacts = [{ path: "protected.mjs", sha256: hash("reviewed\n") }];
  put("protected.mjs", "reviewed\n");
  const saveGoal = () => put(goalPath, JSON.stringify(goal));
  saveGoal();
  return { root, put, goal, saveGoal, close: () => rmSync(root, { recursive: true, force: true }) };
}

test("fresh pins pass without modifying files or inspecting historical goals", () => {
  const f = fixture();
  try {
    f.put("packages/bench/goals/serai-perf.v1.json", "historical malformed stale evidence");
    const before = readFileSync(join(f.root, goalPath));
    const entries = readdirSync(f.root, { recursive: true }).sort();
    const result = checkGatePins({ root: f.root });
    assert.equal(result.ok, true, JSON.stringify(result.failures));
    assert.equal(result.ownershipCount, Object.keys(CLI_RUNTIME_OWNERS).length);
    assert.equal(result.artifactCount, 1);
    assert.deepEqual(readFileSync(join(f.root, goalPath)), before);
    assert.deepEqual(readdirSync(f.root, { recursive: true }).sort(), entries);
  } finally { f.close(); }
});

for (const file of ["test/cli-bundle.test.ts", "test/operations-verbs.test.ts"]) {
  test(`refuses stale ownership bytes for ${file}`, () => {
    const f = fixture();
    try {
      f.put(`apps/cli/${file}`, "// new unreviewed transport\n");
      const result = checkGatePins({ root: f.root });
      assert.equal(result.ok, false);
      assert.ok(result.failures.some(row => row.path === `apps/cli/${file}` && row.reason.includes("ownership hash mismatch")));
      assert.equal(readFileSync(join(f.root, `apps/cli/${file}`), "utf8"), "// new unreviewed transport\n");
    } finally { f.close(); }
  });
}

test("reports stale ownership and protected artifact bytes together", () => {
  const f = fixture();
  try {
    f.put("apps/cli/test/cli-bundle.test.ts", "unreviewed\n");
    f.put("protected.mjs", "unreviewed\n");
    const result = checkGatePins({ root: f.root });
    assert.equal(result.ok, false);
    assert.equal(result.failures.length, 2);
    assert.ok(result.failures.some(row => row.path === "protected.mjs" && row.reason.includes("protected artifact hash mismatch")));
  } finally { f.close(); }
});

for (const path of ["apps/cli/test/cli-bundle.test.ts", "protected.mjs"]) {
  test(`missing required file refuses: ${path}`, () => {
    const f = fixture();
    try {
      rmSync(join(f.root, path));
      assert.equal(checkGatePins({ root: f.root }).ok, false);
    } finally { f.close(); }
  });
}

for (const change of ["invalid JSON", "superseded", "wrong identity", "empty inventory", "invalid hash", "duplicate artifact", "escaping path", "env path"]) {
  test(`refuses an active goal with ${change}`, () => {
    const f = fixture();
    try {
      switch (change) {
        case "invalid JSON": f.put(goalPath, "{"); break;
        case "superseded": f.goal.status = "superseded"; f.goal.supersededBy = "other"; break;
        case "wrong identity": f.goal.goalId = "other"; break;
        case "empty inventory": f.goal.protectedArtifacts = []; break;
        case "invalid hash": f.goal.protectedArtifacts[0].sha256 = "wrong"; break;
        case "duplicate artifact": f.goal.protectedArtifacts.push(f.goal.protectedArtifacts[0]); break;
        case "escaping path": f.goal.protectedArtifacts[0].path = "../outside"; break;
        case "env path": f.goal.protectedArtifacts[0].path = ".env.fake"; break;
      }
      if (change !== "invalid JSON") f.saveGoal();
      assert.equal(checkGatePins({ root: f.root }).ok, false);
    } finally { f.close(); }
  });
}

test("refuses a protected dependency linked outside the candidate", () => {
  const f = fixture();
  const outside = mkdtempSync(join(tmpdir(), "serai-gate-pins-outside-"));
  try {
    writeFileSync(join(outside, "artifact.mjs"), "reviewed\n");
    rmSync(join(f.root, "protected.mjs"));
    symlinkSync(join(outside, "artifact.mjs"), join(f.root, "protected.mjs"));
    const result = checkGatePins({ root: f.root });
    assert.equal(result.ok, false);
    assert.match(result.failures[0].reason, /escapes the repository/u);
  } finally { f.close(); rmSync(outside, { recursive: true, force: true }); }
});

test("a deferred FULL guardrail failure stops before subsequent expensive commands", async () => {
  const f = fixture();
  try {
    f.put("protected.mjs", "unreviewed\n");
    const plan = planFastGate(["packages/core/src/value.ts"], [], false, { root: f.root, deferFull: true });
    assert.equal(plan.tier, "full-deferred");
    plan.commands.push({ program: "expensive", args: [] });
    const called: string[] = [];
    await assert.rejects(executePlan(plan, {
      root: f.root,
      run: async (command: { program: string; args: string[] }) => {
        called.push(command.program);
        assert.deepEqual(command.args, ["scripts/quality-fast.mjs"]);
        return { status: checkGatePins({ root: f.root }).ok ? 0 : 1 };
      }
    }), /failed/u);
    assert.deepEqual(called, ["node"]);
  } finally { f.close(); }
});
