import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Reporter, { durationSummary, testDurations } from "./vitest-test-durations.mjs";

const file = { type: "file", filepath: "/repo/test/example.test.ts", tasks: [
  { type: "suite", name: "suite", tasks: [
    { type: "test", name: "default", timeout: 5_000, result: { state: "pass", duration: 2_001 } },
    { type: "test", name: "explicit", timeout: 120_000, result: { state: "pass", duration: 40_000 } },
    { type: "test", name: "boundary", timeout: 5_000, result: { state: "fail", duration: 2_000 } },
    { type: "test", name: "unlimited", timeout: 0, result: { state: "pass", duration: 10_000 } },
    { type: "test", name: "skipped", timeout: 5_000, mode: "skip" }
  ] }
] };

test("uses resolved case budgets, preserves failed/skipped cases, and excludes unlimited budgets", () => {
  const rows = testDurations([file], "/repo");
  assert.equal(rows.length, 5);
  assert.equal(rows[0].timeoutFraction, 0.4002);
  assert.equal(rows[0].name, "suite > default");
  assert.equal(rows[0].file, "test/example.test.ts");
  assert.equal(rows.find(row => row.name.endsWith("explicit")).timeoutMs, 120_000);
  assert.equal(rows.find(row => row.name.endsWith("boundary")).state, "fail");
  assert.equal(rows.find(row => row.name.endsWith("unlimited")).timeoutFraction, null);
  assert.equal(rows.find(row => row.name.endsWith("skipped")).durationMs, null);
  const summary = durationSummary(rows);
  assert.match(summary, /1 of 5 cases/);
  assert.match(summary, /40.0%/);
  assert.doesNotMatch(summary, /suite > boundary/);
});

test("writes an artifact and summary even when the run has unhandled errors", () => {
  const root = mkdtempSync(join(tmpdir(), "serai-test-durations-"));
  const saved = { output: process.env.SERAI_TEST_DURATIONS_PATH, summary: process.env.GITHUB_STEP_SUMMARY };
  try {
    process.env.SERAI_TEST_DURATIONS_PATH = join(root, "nested", "tests-durations.json");
    process.env.GITHUB_STEP_SUMMARY = join(root, "summary.md");
    const reporter = new Reporter();
    reporter.onInit({ config: { root: "/repo" } });
    reporter.onFinished([file], [new Error("worker RPC")]);
    const artifact = JSON.parse(readFileSync(process.env.SERAI_TEST_DURATIONS_PATH, "utf8"));
    assert.equal(artifact.unhandledErrors, 1);
    assert.equal(artifact.tests.length, 5);
    assert.match(readFileSync(process.env.GITHUB_STEP_SUMMARY, "utf8"), /1 of 5 cases/);
  } finally {
    for (const [key, value] of [["SERAI_TEST_DURATIONS_PATH", saved.output], ["GITHUB_STEP_SUMMARY", saved.summary]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("the pinned Vitest runner supplies resolved default, file and explicit timeouts", async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { writeFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const repo = fileURLToPath(new URL("../", import.meta.url));
  const root = mkdtempSync(join(repo, ".timing-fixture-"));
  try {
    const output = join(root, "durations.json");
    writeFileSync(join(root, "vitest.config.mjs"), `export default { test: { include: ['${root}/case.test.mjs'], testTimeout: 4321, reporters: ['${repo}/scripts/vitest-test-durations.mjs'] } };`);
    writeFileSync(join(root, "case.test.mjs"), `import { it, vi } from 'vitest';\nit('default', () => {});\nvi.setConfig({testTimeout: 8765});\nit('file override', () => {});\nit('explicit', () => {}, 12345);\n`);
    await promisify(execFile)(process.execPath, [join(repo, "node_modules/vitest/vitest.mjs"), "run", "--config", join(root, "vitest.config.mjs"), "--maxWorkers=2"], {
      cwd: repo, timeout: 30_000,
      env: { ...process.env, VITEST_MAX_FORKS: "2", SERAI_TEST_DURATIONS_PATH: output, GITHUB_STEP_SUMMARY: "" }
    });
    const rows = JSON.parse(readFileSync(output, "utf8")).tests;
    assert.equal(rows.find(row => row.name === "default").timeoutMs, 4321);
    assert.equal(rows.find(row => row.name === "file override").timeoutMs, 8765);
    assert.equal(rows.find(row => row.name === "explicit").timeoutMs, 12345);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
