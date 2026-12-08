import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, it } from "vitest";
import { applyTuningOverrides, DEFAULT_TUNING, resolvedTuningSnapshotIdentity, sha256, TOKENIZER_FAST_ESTIMATE_ENV } from "@serai/core";
import { L2_HUB_V2_TUNING_OVERRIDES } from "../src/l2/arm-specs.js";
import { loadCorpusDir } from "../src/corpus.js";
import { runContextReadinessOffline } from "../src/context-readiness-offline.js";


const corpus = loadCorpusDir(fileURLToPath(new URL("../corpus/public", import.meta.url)));
const scenario = corpus.find(task => task.scenarioId === "exact-match-anchor")!;
// Every budget assertion here is stated in exact o200k tokens. The tokenizer reads its fast-estimate
// switch from the ambient environment on each call, and a runner that exports it (a bisect or a
// low-load gate wrapper) shrinks the measured frames enough that the pressured 1000-token scenario
// fits: the overrun test then failed on such a host and passed everywhere else. Pin exact
// measurement for this file, in-process and for the spawned CLI, and hand the ambient value back.
const ambientFastEstimate = process.env[TOKENIZER_FAST_ESTIMATE_ENV];
beforeAll(() => { delete process.env[TOKENIZER_FAST_ESTIMATE_ENV]; });
afterAll(() => {
  if (ambientFastEstimate === undefined) delete process.env[TOKENIZER_FAST_ESTIMATE_ENV];
  else process.env[TOKENIZER_FAST_ESTIMATE_ENV] = ambientFastEstimate;
});

const options = { incumbentTuning: DEFAULT_TUNING, incumbentLabel: "explicit test baseline", candidateTuning: DEFAULT_TUNING, candidateLabel: "identity control", codeVersion: "fixture-code" };

describe("incumbent-aware offline admission", () => {
  it("pins and runs a nondefault incumbent instead of silently comparing with defaults", () => {
    const tuning = applyTuningOverrides(DEFAULT_TUNING, { "retrieval.rrfK": 120 }, 9);
    const report = runContextReadinessOffline([scenario], { ...options, incumbentTuning: tuning, candidateTuning: tuning });
    assert.equal(report.incumbentTuningSha256, sha256(tuning));
    assert.deepEqual(report.quality.incumbent, resolvedTuningSnapshotIdentity(tuning));
    assert.deepEqual(report.quality.incumbent, report.quality.candidate);
    assert.deepEqual(report.rows[0]!.l0, report.rows[1]!.l0);
    assert.equal(report.rows[2]!.modelTaskSuccess, "UNKNOWN");
    assert.equal(report.quality.promotionEligible, false);
  });
  it("hashes stable assertion evidence separately from nondeterministic compiler timings", () => {
    const before = JSON.stringify(scenario);
    const first = runContextReadinessOffline([scenario], options);
    const second = runContextReadinessOffline([scenario], options);
    assert.deepEqual(first.quality, second.quality);
    assert.equal(first.qualitySha256, second.qualitySha256);
    assert.equal(first.qualitySha256, sha256(first.quality));
    assert.equal(JSON.stringify(first.quality).includes("compileLatencyMs"), false);
    assert.equal(JSON.stringify(first.quality).includes("frameWireSha256"), false);
    assert.equal(JSON.stringify(scenario), before);
  });
  it("does not let knownGap hide a real missing-evidence violation in either compiled arm", () => {
    const task = structuredClone(scenario);
    task.knownGap = "test-only known failure";
    task.labels.mustInclude = [{ kind: "frame-text", ref: "ABSENT_ISSUE37_ASSERTION_9FA18D", why: "Must fail despite knownGap" }];
    const report = runContextReadinessOffline([task], options);
    assert.equal(report.quality.status, "FAIL");
    assert.equal(report.quality.counts.OBSERVED_FAILURE, 2);
    assert.equal(report.rows.length, 3);
    assert.equal(report.rows[2]!.admission, null);
    assert.equal(report.rows[2]!.l0, null);
  });
  it("does not label missing ranking obligations as a passing perfect composite", () => {
    const task = structuredClone(scenario);
    task.labels = {};
    const report = runContextReadinessOffline([task], options);
    assert.equal(report.quality.status, "UNKNOWN");
    assert.equal(report.quality.counts.INSUFFICIENT_EVIDENCE, 2);
    assert.equal(report.modelBenefit, "UNKNOWN");
  });
});

describe("per-arm admission summaries", () => {
  it("keeps all-gap reports unknown and mixed measured/gap reports passing", () => {
    const gap = structuredClone(scenario);
    gap.scenarioId = "declared-gap";
    gap.knownGap = "fixture gap";
    assert.equal(runContextReadinessOffline([gap], options).quality.byArm["hub-candidate"].status, "UNKNOWN");
    const mixed = runContextReadinessOffline([gap, scenario], options);
    assert.equal(mixed.quality.byArm["hub-candidate"].status, "PASS");
    assert.equal(mixed.quality.byArm["hub-candidate"].counts.PASS, 1);
    assert.equal(mixed.quality.byArm["hub-incumbent"].counts.KNOWN_GAP, 1);
    assert.equal(mixed.quality.counts.PASS, 2);
    assert.equal(mixed.version, "context-readiness.offline.v3");
  });
  it("retains observed token overruns in the default L2 projection", () => {
    const tasks = corpus.filter(task => ["budget-spine-survives-secret-pressure", "delegate-purpose-brief"].includes(task.scenarioId)).map(task => structuredClone(task));
    assert.equal(tasks.length, 2);
    // 2026-09-26: the catalog count and snapshot hashes change trimming enough for the public 1100-token
    // scenario to fit. Keep this admission test's overrun pressure without changing the public
    // corpus ceiling used by the strict passing-candidate check below.
    const pressuredBoot = tasks.find(task => task.scenarioId === "budget-spine-survives-secret-pressure")!;
    pressuredBoot.request.maxFrameTokens = 1000;
    pressuredBoot.labels.maxTokens = 1000;
    // 2026-12-08: the rewritten demo persona seed is shorter, so the delegate brief now fits its
    // public 800-token ceiling; the same pressure keeps its overrun here.
    const pressuredDelegate = tasks.find(task => task.scenarioId === "delegate-purpose-brief")!;
    pressuredDelegate.labels.maxTokens = 700;
    const report = runContextReadinessOffline(tasks, { ...options,
      candidateTuning: applyTuningOverrides(DEFAULT_TUNING, L2_HUB_V2_TUNING_OVERRIDES, 1) });
    assert.equal(report.quality.byArm["hub-candidate"].status, "FAIL");
    for (const row of report.rows.filter(row => row.arm === "hub-candidate")) {
      assert.ok(row.admission!.failures.includes("observed-token-budget-overrun"));
    }
  });
  it("records admission from exactly the scorer evidence already measured in each row", () => {
    const report = runContextReadinessOffline([scenario], options);
    for (const row of report.rows.filter(row => row.arm !== "hub-off")) {
      assert.ok(row.admission);
      assert.ok(row.l0);
      for (const scorer of row.admission.assertedScorers) assert.ok(row.l0.scorerResults.some(score => score.scorer === scorer));
    }
    assert.equal(report.rows[2]!.admission, null);
  });
});

const fixtureHomes: string[] = [];
afterEach(() => { for (const home of fixtureHomes.splice(0)) rmSync(home, { recursive: true, force: true }); });
function runCli(args: string[]) {
  // Execute the installed local entry directly: no package-manager bootstrap/cache lookup.
  // Preserve HOME and COREPACK_HOME; neither offline entry reads operator configuration.
  // Keep worker IPC responsive even when one corpus child takes most of its 60s budget.
  return new Promise<{ status: number | null; stdout: string; stderr: string; error: Error | undefined }>(resolveResult => {
    execFile(process.execPath,
      ["--import", "tsx", "src/context-readiness-offline-cli.ts", ...args],
      { cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8", timeout: 60_000,
        maxBuffer: 16 * 1024 * 1024, env: { ...process.env, [TOKENIZER_FAST_ESTIMATE_ENV]: "", npm_config_offline: "true", npm_config_registry: "http://127.0.0.1:9", COREPACK_ENABLE_NETWORK: "0" } },
      (error, stdout, stderr) => resolveResult({
        status: error ? typeof error.code === "number" ? error.code : null : 0,
        stdout, stderr, error: error && typeof error.code !== "number" ? error : undefined
      }));
  });
}
describe("required-incumbent readiness CLI", () => {
  it("runs the explicit quality profile across existing and golden cases without promoting defaults", async () => {
    let workerAdvanced = false;
    const heartbeat = setImmediate(() => { workerAdvanced = true; });
    const child = await runCli(["--code-version", "quality-fixture", "--incumbent", "default", "--strict", "--corpus", "quality",
      "--candidate-overrides", "profiles/context-quality-v1.json"]);
    clearImmediate(heartbeat);
    assert.equal(workerAdvanced, true, "worker must process I/O while the corpus child runs");
    assert.equal(child.error, undefined);
    assert.equal(child.status, 0, child.stderr);
    const report = JSON.parse(child.stdout);
    assert.equal(report.taskIds.length, 61);
    assert.equal(report.quality.byArm["hub-candidate"].status, "PASS");
    assert.equal(report.quality.byArm["hub-candidate"].counts.OBSERVED_FAILURE, 0);
    assert.equal(report.modelBenefit, "UNKNOWN");
    assert.equal(report.quality.byArm["hub-candidate"].promotionEligible, false);
  });
  it("wires the package script to the tested local entry", () => {
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    assert.equal(manifest.scripts["readiness:offline"], "tsx src/context-readiness-offline-cli.ts");
  });
  it.each([
    [], ["--code-version", "fixture"],
    ["--code-version", "fixture", "--incumbent", "default", "--activate"],
    ["--code-version", "fixture", "--incumbent", "default", "--strict", "--strict"],
    ["--code-version", "fixture", "--incumbent", "default", "--corpus", "private"],
    ["--code-version", "one", "--code-version", "two", "--incumbent", "default"]
  ].map(args => ({ args })))("rejects malformed arguments $args", async ({ args }) => {
    const child = await runCli(args);
    assert.equal(child.error, undefined);
    assert.notEqual(child.status, 0);
    assert.match(child.stderr, /Use --code-version|readiness argument|corpus/);
  });
  it("runs strict public admission on a passing candidate even when the incumbent fails", async () => {
    const root = mkdtempSync(join(tmpdir(), "serai-readiness-public-"));
    fixtureHomes.push(root);
    const candidatePath = join(root, "candidate.json");
    // The cloned 1000-token task above retains the L2 overrun; the public 1100-token
    // task now fits. State a retrieval-only candidate against the unchanged public corpus.
    writeFileSync(candidatePath, JSON.stringify({ ...L2_HUB_V2_TUNING_OVERRIDES,
      "frame.sufficiencyGateEnabled": 0, "frame.evidencePresentationEnabled": 0 }));
    const child = await runCli(["--", "--code-version", "fixture", "--incumbent", "default", "--strict", "--corpus", "public",
      "--candidate-overrides", candidatePath]);
    assert.equal(child.error, undefined);
    const report = child.stdout ? JSON.parse(child.stdout) : undefined;
    assert.equal(child.status, 0, child.stderr || JSON.stringify(report?.quality.byArm));
    assert.equal(report.quality.byArm["hub-candidate"].status, "PASS");
    assert.equal(report.quality.byArm["hub-incumbent"].status, "FAIL");
    assert.equal(report.quality.byArm["hub-candidate"].counts.PASS, corpus.filter(task => !task.knownGap).length);
    assert.equal(report.quality.byArm["hub-candidate"].counts.KNOWN_GAP, corpus.filter(task => task.knownGap).length);
    assert.equal(report.quality.byArm["hub-candidate"].counts.INSUFFICIENT_EVIDENCE, 0);
    assert.equal(report.quality.status, "FAIL", "combined display status must not control the strict exit");
    assert.equal(report.taskIds.length, corpus.length);
    assert.equal(report.incumbentTuningSha256, sha256(DEFAULT_TUNING));
  }, 90_000);
  it("applies candidate overrides to a stated incumbent at revision one", async () => {
    const root = mkdtempSync(join(tmpdir(), "serai-readiness-overrides-"));
    fixtureHomes.push(root);
    const incumbentPath = join(root, "incumbent.json");
    const candidatePath = join(root, "candidate.json");
    const incumbent = applyTuningOverrides(DEFAULT_TUNING, { "retrieval.rrfK": 80 }, 7);
    writeFileSync(incumbentPath, JSON.stringify(incumbent));
    writeFileSync(candidatePath, JSON.stringify({ "retrieval.fusionMode": 1 }));
    const child = await runCli(["--code-version", "fixture", "--incumbent", incumbentPath,
      "--candidate-overrides", candidatePath, "--corpus", "all"]);
    assert.equal(child.error, undefined);
    assert.equal(child.status, 0, child.stderr);
    const report = JSON.parse(child.stdout);
    assert.equal(report.incumbentTuningSha256, sha256(incumbent));
    assert.equal(report.candidate.tuningSha256, sha256(applyTuningOverrides(incumbent, { "retrieval.fusionMode": 1 }, 1)));
    assert.ok(report.taskIds.length > corpus.length);
    assert.deepEqual(report.interventions.declaredKeys, ["retrieval.fusionMode"]);
  }, 90_000);
});
