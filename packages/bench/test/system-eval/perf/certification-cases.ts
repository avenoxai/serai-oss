import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createRequire, syncBuiltinESMExports } from "node:module";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error The web producer is intentionally exercised through its JavaScript entry point.
import { buildWebWithProvenance } from "../../../../../apps/web/scripts/build-with-provenance.mjs";
// @ts-expect-error The trusted web checker is intentionally exercised through its JavaScript entry point.
import { measureBudgetReport } from "../../../../../apps/web/scripts/check-build-budgets.mjs";
import { parsePerfCapture } from "../../../src/system-eval/perf/capture.js";
import { comparePerfCaptures } from "../../../src/system-eval/perf/compare.js";
import type { PerfReleaseCertificationContext } from "../../../src/system-eval/perf/certification.js";
import {
  PERF_WEB_METRIC_KEY,
  type PerfCapture,
  type PerfGoal,
  type PerfWebMetricEvidence
} from "../../../src/system-eval/perf/types.js";
import {
  REQUIRED_WEB_BUDGETS_KIB,
  verifyWebBudgetReport,
  type WebBuildProvenanceVerification
} from "../../../src/system-eval/perf/web-build-evidence.js";

const harnessRoot = fileURLToPath(new URL("../../../../../", import.meta.url));
const goalPath = join(harnessRoot, "packages/bench/goals/serai-perf.v2.json");
const goal = JSON.parse(readFileSync(goalPath, "utf8")) as PerfGoal;
const roots: string[] = [];

interface BuiltFixture {
  root: string;
  reportPath: string;
  sourcePath: string;
  chunkPath: string;
  provenancePath: string;
  capture: PerfCapture;
}

function write(path: string, value: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value);
}

function copyFromHarness(root: string, relativePath: string): void {
  const target = join(root, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(join(harnessRoot, relativePath), target);
}

function installResolvedDependencyManifests(root: string): void {
  const webPackage = JSON.parse(readFileSync(join(harnessRoot, "apps/web/package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const names = [...new Set([
    ...Object.keys(webPackage.dependencies ?? {}),
    ...Object.keys(webPackage.devDependencies ?? {})
  ])].filter((name) => name !== "@serai/core");
  for (const name of names) {
    copyFromHarness(root, `apps/web/node_modules/${name}/package.json`);
  }
}

function git(root: string, args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

function trustedProvenance(root: string): WebBuildProvenanceVerification {
  const verifierHome = mkdtempSync(join(tmpdir(), "serai-certification-verifier-"));
  roots.push(verifierHome);
  // Match the producer's fixed fixture environment instead of inheriting the
  // caller's auth, review flags or private configuration into artifact replay.
  const verifierEnv: NodeJS.ProcessEnv = {
    NODE_ENV: "test", HOME: verifierHome, USERPROFILE: verifierHome,
    TMPDIR: verifierHome, TMP: verifierHome, TEMP: verifierHome,
    ...(process.env.PATH === undefined ? {} : { PATH: process.env.PATH })
  };
  const result = spawnSync(process.execPath, [
    join(harnessRoot, "apps/web/scripts/build-provenance.mjs"),
    "verify",
    "--root",
    root
  ], { cwd: root, encoding: "utf8", env: verifierEnv });
  if (!result.stdout) throw new Error(result.stderr || `trusted verifier exit ${result.status}`);
  return JSON.parse(result.stdout) as WebBuildProvenanceVerification;
}

function completeCapture(reportEvidence: PerfWebMetricEvidence, ref: string, otherMetric: number): PerfCapture {
  return {
    schemaVersion: "serai.perf-capture.v1",
    goalId: goal.goalId,
    ref,
    profile: "truth",
    capturedAt: "2026-09-12T00:00:00.000Z",
    envFingerprint: { os: "fixture", arch: "fixture", node: "fixture", cpu: "fixture", pnpmLock: "fixture" },
    inputHashes: Object.fromEntries(goal.protectedArtifacts.map((artifact) => [artifact.path, artifact.sha256])),
    collectors: Object.fromEntries(goal.requiredCollectors.map((collector) => [collector, { enabled: true, status: "ok" }])),
    metrics: Object.fromEntries(goal.metrics.map((metric) => [
      metric.key,
      metric.key === PERF_WEB_METRIC_KEY
        ? reportEvidence.value
        : metric.key === "quality.l0_composite"
          ? 1
          : otherMetric
    ])),
    // This fixture stands in for a fully measured truth-profile capture: the web metric is
    // certified against a real build below, and the remaining goal metrics are supplied as
    // measured values. Declaring provenance is part of the capture contract since W-36-3.
    metricProvenance: Object.fromEntries(goal.metrics.map((metric) => [metric.key, "measured" as const])),
    metricEvidence: { [PERF_WEB_METRIC_KEY]: reportEvidence },
    quality: {
      floors: {
        l0_composite: 1,
        l2_delta_success_pp: 8,
        token_micro_survived: true,
        l1_never_used_rate: 0,
        l1_hint_hit_rate: 1,
        l1_bad_hint_rate: 0
      },
      signals: {
        l1_never_used_rate: 0,
        l1_hint_hit_rate: 1,
        l1_bad_hint_rate: 0,
        l2_delta_success_pp: 8
      },
      invariants: Object.fromEntries(goal.quality.exactInvariants.map((invariant) => [invariant, "same"])),
      coverage: { full: 1 }
    }
  };
}

function buildFixture(label: string, layoutKiB: number, otherMetric: number, credentialSentinel?: string): BuiltFixture {
  const root = mkdtempSync(join(tmpdir(), `serai-perf-cert-${label}-`));
  roots.push(root);
  write(join(root, ".gitignore"), "apps/web/.next/\napps/web/node_modules/\nreports/\n.env\napps/web/.env*\n");
  for (const relativePath of [
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "tsconfig.base.json",
    "apps/web/package.json",
    "apps/web/next.config.mjs",
    "apps/web/scripts/build-observation.cjs",
    "apps/web/scripts/build-provenance.mjs",
    "apps/web/scripts/build-with-provenance.mjs",
    "apps/web/scripts/next-with-environment.mjs",
    "apps/web/scripts/check-build-budgets.mjs",
    "packages/core/package.json",
    "packages/core/tsconfig.json"
  ]) copyFromHarness(root, relativePath);
  installResolvedDependencyManifests(root);
  const sourcePath = join(root, "apps/web/app/page.tsx");
  write(sourcePath, `export default function Page(){return ${JSON.stringify(label)}}\n`);
  write(join(root, "packages/core/src/index.ts"), `export const fixture = ${JSON.stringify(label)};\n`);
  write(join(root, "packages/core/dist/index.js"), `export const fixture = ${JSON.stringify(label)};\n`);
  if (credentialSentinel) {
    write(join(root, ".env"), `SYNTHETIC_ROOT_SENTINEL=${credentialSentinel}\n`);
    write(join(root, "apps/web/.env.local"), `SYNTHETIC_WEB_SENTINEL=${credentialSentinel}\n`);
    write(join(root, "apps/web/config/review-private.pem"), credentialSentinel);
    write(join(root, "apps/web/.mcp.json"), JSON.stringify({ synthetic: credentialSentinel }));
    write(join(root, ".pnpmfile.cjs"), `throw new Error(${JSON.stringify(`must not execute ${credentialSentinel}`)});\n`);
  }
  git(root, ["init", "-q"]);
  git(root, ["config", "user.email", "test@example.invalid"]);
  git(root, ["config", "user.name", "Serai Test"]);
  git(root, ["add", "."]);
  git(root, ["commit", "-qm", `fixture ${label}`]);

  const pages: Record<string, string[]> = {};
  let layoutChunkPath = "";
  const built = buildWebWithProvenance({
    root,
    env: { NODE_ENV: "test" },
    runCoreBuild: () => 0,
    runNextBuild: (inputDigest: string) => {
      write(join(root, "apps/web/.next/BUILD_ID"), inputDigest);
      for (const [index, route] of Object.keys(REQUIRED_WEB_BUDGETS_KIB).sort().entries()) {
        const asset = `static/chunks/${index}.js`;
        const bytes = route === "/app/layout" ? layoutKiB * 1024 : 1024;
        write(join(root, "apps/web/.next", asset), Buffer.alloc(bytes, index + 1));
        pages[route] = [asset];
        if (route === "/app/layout") layoutChunkPath = join(root, "apps/web/.next", asset);
      }
      write(join(root, "apps/web/.next/app-build-manifest.json"), JSON.stringify({ pages }));
      return 0;
    }
  });
  if (!built.ok) throw new Error(`fixture producer failed during ${built.phase}`);

  const report = measureBudgetReport({ appRoot: join(root, "apps/web") }, {
    root,
    env: { NODE_ENV: "test" },
    verifyProvenance: () => trustedProvenance(root)
  });
  const reportText = `${JSON.stringify(report, null, 2)}\n`;
  const reportPath = "reports/web-budget.json";
  write(join(root, reportPath), reportText);
  const verified = verifyWebBudgetReport(report, root, {
    verifyProvenance: () => trustedProvenance(root),
    reportSha256: createHash("sha256").update(reportText).digest("hex")
  });
  if (!verified.evidence || verified.value === undefined || verified.warnings.length > 0) {
    throw new Error(`fixture report did not verify: ${verified.warnings.join("; ")}`);
  }
  return {
    root,
    reportPath,
    sourcePath,
    chunkPath: layoutChunkPath,
    provenancePath: join(root, "apps/web/.next/serai-build-provenance.v1.json"),
    capture: completeCapture(verified.evidence, label, otherMetric)
  };
}

function contextFor(baseline: BuiltFixture, candidate: BuiltFixture): PerfReleaseCertificationContext {
  return {
    harnessRoot,
    baseline: { root: baseline.root, reportPath: baseline.reportPath },
    candidate: { root: candidate.root, reportPath: candidate.reportPath }
  };
}

function forgedCapture(ref: string, webValue: number, otherMetric: number, fill: string): PerfCapture {
  const fakeEvidence: PerfWebMetricEvidence = {
    schemaVersion: "serai.perf-web-metric-evidence.v1",
    status: "verified",
    metricKey: PERF_WEB_METRIC_KEY,
    value: webValue,
    route: "/app/layout",
    budgetKiB: 540,
    appInputDigest: fill.repeat(64),
    appOutputDigest: (fill === "a" ? "b" : "c").repeat(64),
    appGitHead: fill.repeat(40),
    appArtifactIdentity: (fill === "a" ? "d" : "e").repeat(64),
    measurementHarnessIdentity: "f".repeat(64),
    provenanceSha256: "1".repeat(64),
    reportSha256: "2".repeat(64)
  };
  return completeCapture(fakeEvidence, ref, otherMetric);
}

export function registerCertificationCases(): void {
describe("serialized perf capture certification", () => {
  let baseline: BuiltFixture;
  let candidate: BuiltFixture;

  beforeAll(() => {
    baseline = buildFixture("baseline", 500, 100);
    candidate = buildFixture("candidate", 480, 90);
  }, 60_000);

  afterAll(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it("accepts different source-bound app artifacts only after fresh same-harness revalidation", () => {
    const verdict = comparePerfCaptures(goal, baseline.capture, candidate.capture, contextFor(baseline, candidate));
    expect(verdict).not.toBeInstanceOf(Promise);
    expect(verdict.verdict).toBe("ACCEPT");
    expect(verdict.evidenceComplete).toBe(true);
    expect(baseline.capture.metricEvidence?.[PERF_WEB_METRIC_KEY]?.appArtifactIdentity)
      .not.toBe(candidate.capture.metricEvidence?.[PERF_WEB_METRIC_KEY]?.appArtifactIdentity);
    expect(baseline.capture.metricEvidence?.[PERF_WEB_METRIC_KEY]?.measurementHarnessIdentity)
      .toBe(candidate.capture.metricEvidence?.[PERF_WEB_METRIC_KEY]?.measurementHarnessIdentity);
  });

  it("rejects the retained copied-digest attack for direct objects, parsed JSON, and a fresh CLI process", () => {
    const forgedBaseline = forgedCapture("baseline", 500, 100, "a");
    const forgedCandidate = forgedCapture("candidate", 480, 90, "3");
    const withoutCertification = comparePerfCaptures(goal, forgedBaseline, forgedCandidate);
    expect(withoutCertification.verdict).toBe("INVALID");
    expect(withoutCertification.missingEvidence).toContainEqual(expect.objectContaining({
      path: "certification.context"
    }));

    const parsedBaseline = parsePerfCapture(JSON.parse(JSON.stringify(forgedBaseline)));
    const parsedCandidate = parsePerfCapture(JSON.parse(JSON.stringify(forgedCandidate)));
    const parsedVerdict = comparePerfCaptures(goal, parsedBaseline, parsedCandidate, contextFor(baseline, candidate));
    expect(parsedVerdict.verdict).toBe("INVALID");
    expect(parsedVerdict.missingEvidence).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "baseline.certification.captureBinding" }),
      expect.objectContaining({ path: "candidate.certification.captureBinding" })
    ]));

    const cliDir = mkdtempSync(join(tmpdir(), "serai-perf-cert-cli-forged-"));
    roots.push(cliDir);
    const baselinePath = join(cliDir, "baseline.json");
    const candidatePath = join(cliDir, "candidate.json");
    const outPath = join(cliDir, "verdict.json");
    write(baselinePath, JSON.stringify(forgedBaseline));
    write(candidatePath, JSON.stringify(forgedCandidate));
    const result = spawnSync("pnpm", [
      "exec", "tsx", "src/system-eval/perf/cli.ts", "compare",
      "--goal", goalPath,
      "--baseline", baselinePath,
      "--candidate", candidatePath,
      "--harness-root", harnessRoot,
      "--baseline-root", baseline.root,
      "--candidate-root", candidate.root,
      "--baseline-web-budget", baseline.reportPath,
      "--candidate-web-budget", candidate.reportPath,
      "--out", outPath
    ], { cwd: join(harnessRoot, "packages/bench"), encoding: "utf8" });
    expect(result.status).toBe(2);
    expect(JSON.parse(readFileSync(outPath, "utf8"))).toMatchObject({ verdict: "INVALID", evidenceComplete: false });
  }, 60_000);

  it.each([
    ["changed source", (fixture: BuiltFixture) => fixture.sourcePath],
    ["tampered report", (fixture: BuiltFixture) => join(fixture.root, fixture.reportPath)],
    ["tampered provenance", (fixture: BuiltFixture) => fixture.provenancePath],
    ["tampered chunk", (fixture: BuiltFixture) => fixture.chunkPath]
  ])("revalidates and rejects %s after an earlier successful comparison", (_label, selectedPath) => {
    expect(comparePerfCaptures(goal, baseline.capture, candidate.capture, contextFor(baseline, candidate)).verdict).toBe("ACCEPT");
    const path = selectedPath(candidate);
    const original = readFileSync(path);
    try {
      write(path, Buffer.concat([original, Buffer.from("tampered")]));
      expect(comparePerfCaptures(goal, baseline.capture, candidate.capture, contextFor(baseline, candidate)).verdict).toBe("INVALID");
    } finally {
      write(path, original);
    }
  }, 60_000);

  it("rejects a semantic-equal rewrite whose raw report bytes changed", () => {
    const reportPath = join(candidate.root, candidate.reportPath);
    const original = readFileSync(reportPath);
    const parsed = JSON.parse(original.toString("utf8")) as unknown;
    const rewritten = Buffer.from(JSON.stringify(parsed));
    expect(rewritten).not.toEqual(original);
    try {
      write(reportPath, rewritten);
      const verdict = comparePerfCaptures(goal, baseline.capture, candidate.capture, contextFor(baseline, candidate));
      expect(verdict.verdict).toBe("INVALID");
      expect(verdict.missingEvidence).toContainEqual(expect.objectContaining({
        path: "candidate.certification.captureBinding"
      }));
    } finally {
      write(reportPath, original);
    }
  });

  it("rejects missing reports, mismatched roots, untrusted harness roots, and capture mutation", () => {
    expect(comparePerfCaptures(goal, baseline.capture, candidate.capture, contextFor(baseline, candidate)).verdict).toBe("ACCEPT");
    const missingReport = contextFor(baseline, candidate);
    missingReport.candidate.reportPath = "reports/missing.json";
    expect(comparePerfCaptures(goal, baseline.capture, candidate.capture, missingReport).verdict).toBe("INVALID");

    const escapedReport = contextFor(baseline, candidate);
    escapedReport.candidate.reportPath = "../outside.json";
    expect(comparePerfCaptures(goal, baseline.capture, candidate.capture, escapedReport).verdict).toBe("INVALID");

    const wrongRoot = contextFor(baseline, candidate);
    wrongRoot.candidate.root = baseline.root;
    expect(comparePerfCaptures(goal, baseline.capture, candidate.capture, wrongRoot).verdict).toBe("INVALID");

    const wrongHarness = contextFor(baseline, candidate);
    wrongHarness.harnessRoot = baseline.root;
    expect(comparePerfCaptures(goal, baseline.capture, candidate.capture, wrongHarness).verdict).toBe("INVALID");

    const mutated = structuredClone(candidate.capture);
    mutated.metrics[PERF_WEB_METRIC_KEY] = 1;
    expect(comparePerfCaptures(goal, baseline.capture, mutated, contextFor(baseline, candidate)).verdict).toBe("INVALID");
  }, 60_000);

  it.each(["build-provenance.mjs", "build-observation.cjs"])(
    "never executes untrusted artifact harness code from %s",
    (filename) => {
    const verifierPath = join(candidate.root, "apps/web/scripts", filename);
    const sentinelPath = join(candidate.root, "untrusted-verifier-executed");
    const original = readFileSync(verifierPath);
    try {
      write(
        verifierPath,
        filename.endsWith(".cjs")
          ? `require("node:fs").writeFileSync(${JSON.stringify(sentinelPath)}, "executed");\n`
          : `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(sentinelPath)}, "executed");\n`
      );
      const verdict = comparePerfCaptures(goal, baseline.capture, candidate.capture, contextFor(baseline, candidate));
      expect(verdict.verdict).toBe("INVALID");
      expect(() => readFileSync(sentinelPath)).toThrow();
    } finally {
      write(verifierPath, original);
      rmSync(sentinelPath, { force: true });
    }
  });

  it("rejects a private trusted-module copy changed before the synchronous load", () => {
    const require = createRequire(import.meta.url);
    const mutableFs = require("node:fs") as Record<string, (...args: unknown[]) => unknown>;
    const originalWrite = mutableFs.writeFileSync as (...args: unknown[]) => unknown;
    let tampered = false;
    mutableFs.writeFileSync = ((target: unknown, value: unknown, ...args: unknown[]) => {
      const result = originalWrite(target, value, ...args);
      const targetText = String(target);
      if (!tampered && targetText.includes("serai-perf-trusted-code-") && targetText.endsWith("build-observation.cjs")) {
        tampered = true;
        chmodSync(targetText, 0o600);
        originalWrite(targetText, Buffer.concat([readFileSync(targetText), Buffer.from("\n// synthetic tamper\n")]));
      }
      return result;
    });
    syncBuiltinESMExports();
    let verdict: ReturnType<typeof comparePerfCaptures>;
    try {
      verdict = comparePerfCaptures(goal, baseline.capture, candidate.capture, contextFor(baseline, candidate));
    } finally {
      mutableFs.writeFileSync = originalWrite;
      syncBuiltinESMExports();
    }
    expect(tampered).toBe(true);
    expect(verdict.verdict).toBe("INVALID");
    expect(verdict.missingEvidence).toContainEqual(expect.objectContaining({ path: "certification.harness.loader" }));
  });

});
}

export function registerCertificationAdversarialCases(): void {
describe("serialized perf capture certification adversarial cases", () => {
  let baseline: BuiltFixture;
  let candidate: BuiltFixture;

  beforeAll(() => {
    baseline = buildFixture("baseline-adversarial", 500, 100);
    candidate = buildFixture("candidate-adversarial", 480, 90);
  }, 60_000);

  afterAll(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it("does not execute artifact Git configuration or allow candidate verification to mutate the baseline", () => {
    const hookPath = join(candidate.root, ".git", "artifact-fsmonitor");
    const markerPath = join(candidate.root, "artifact-git-config-executed");
    const baselineChunkBefore = readFileSync(baseline.chunkPath);
    write(
      hookPath,
      [
        "#!/bin/sh",
        `printf 'executed\\n' > ${JSON.stringify(markerPath)}`,
        `printf 'x' >> ${JSON.stringify(baseline.chunkPath)}`,
        "printf '0\\0'"
      ].join("\n")
    );
    chmodSync(hookPath, 0o755);
    git(candidate.root, ["config", "core.fsmonitor", hookPath]);
    git(candidate.root, ["config", "core.hooksPath", join(candidate.root, ".git", "artifact-hooks")]);
    git(candidate.root, ["config", "filter.artifact.clean", hookPath]);
    try {
      const verdict = comparePerfCaptures(goal, baseline.capture, candidate.capture, contextFor(baseline, candidate));
      expect(verdict.verdict).toBe("ACCEPT");
      expect(verdict.evidenceComplete).toBe(true);
      expect(readFileSync(baseline.chunkPath)).toEqual(baselineChunkBefore);
      expect(existsSync(markerPath)).toBe(false);
    } finally {
      git(candidate.root, ["config", "--unset", "core.fsmonitor"]);
      git(candidate.root, ["config", "--unset", "core.hooksPath"]);
      git(candidate.root, ["config", "--unset", "filter.artifact.clean"]);
      rmSync(hookPath, { force: true });
      rmSync(markerPath, { force: true });
      write(baseline.chunkPath, baselineChunkBefore);
    }
  }, 60_000);

  it.each(["--assume-unchanged", "--skip-worktree"])(
    "rejects a changed artifact source hidden by %s",
    (flag) => {
      const sourceBefore = readFileSync(candidate.sourcePath);
      const sourceRelative = "apps/web/app/page.tsx";
      git(candidate.root, ["update-index", flag, "--", sourceRelative]);
      write(candidate.sourcePath, `export default function Page(){return ${JSON.stringify(flag)}}\n`);
      try {
        expect(git(candidate.root, ["status", "--porcelain=v1", "--", sourceRelative])).toBe("");
        const verdict = comparePerfCaptures(goal, baseline.capture, candidate.capture, contextFor(baseline, candidate));
        expect(verdict.verdict).toBe("INVALID");
        expect(verdict.evidenceComplete).toBe(false);
      } finally {
        write(candidate.sourcePath, sourceBefore);
        git(candidate.root, ["update-index", "--no-assume-unchanged", "--no-skip-worktree", "--", sourceRelative]);
      }
    },
    60_000
  );

  it("rejects a source subtree redirected through an escaping symbolic-link ancestor", () => {
    const sourceTree = join(candidate.root, "packages/core/src");
    const savedTree = join(candidate.root, "packages/core/src.saved");
    const outside = mkdtempSync(join(tmpdir(), "serai-perf-cert-source-outside-"));
    roots.push(outside);
    write(join(outside, "index.ts"), "export const escaped = true;\n");
    renameSync(sourceTree, savedTree);
    symlinkSync(outside, sourceTree);
    try {
      const verdict = comparePerfCaptures(goal, baseline.capture, candidate.capture, contextFor(baseline, candidate));
      expect(verdict.verdict).toBe("INVALID");
      expect(verdict.missingEvidence).toContainEqual(expect.objectContaining({
        path: "candidate.certification.snapshot"
      }));
    } finally {
      rmSync(sourceTree);
      renameSync(savedTree, sourceTree);
    }
  });

  it("rejects a source-tree replacement racing snapshot capture", async () => {
    const sourceTree = join(candidate.root, "packages/core/src");
    const savedTree = join(candidate.root, "packages/core/src.race-saved");
    const outside = mkdtempSync(join(tmpdir(), "serai-perf-cert-source-race-"));
    roots.push(outside);
    write(join(outside, "index.ts"), "export const racedOutside = true;\n");
    const mutator = spawn(process.execPath, [
      "--input-type=module",
      "--eval",
      [
        "import { renameSync, symlinkSync } from 'node:fs';",
        "setTimeout(() => { renameSync(process.argv[1], process.argv[2]); symlinkSync(process.argv[3], process.argv[1]); }, 20);"
      ].join("\n"),
      sourceTree,
      savedTree,
      outside
    ], { stdio: "ignore" });
    try {
      const verdict = comparePerfCaptures(goal, baseline.capture, candidate.capture, contextFor(baseline, candidate));
      if (mutator.exitCode === null) await once(mutator, "exit");
      expect(mutator.exitCode).toBe(0);
      expect(verdict.verdict).toBe("INVALID");
      expect(verdict.evidenceComplete).toBe(false);
      expect(verdict.missingEvidence).toEqual(expect.arrayContaining([
        expect.objectContaining({ path: expect.stringMatching(/^candidate\.certification\.(snapshot|mutation)$/) })
      ]));
    } finally {
      if (mutator.exitCode === null) mutator.kill();
      if (existsSync(savedTree)) {
        rmSync(sourceTree, { force: true });
        renameSync(savedTree, sourceTree);
      }
    }
  }, 60_000);

  it("rejects replacement of the selected artifact root during certification", async () => {
    const swapRoot = mkdtempSync(join(tmpdir(), "serai-perf-cert-root-swap-"));
    roots.push(swapRoot);
    const replacement = join(swapRoot, "replacement");
    const saved = join(swapRoot, "saved");
    cpSync(candidate.root, replacement, { recursive: true, preserveTimestamps: true });
    const mutator = spawn(process.execPath, [
      "--input-type=module",
      "--eval",
      [
        "import { renameSync } from 'node:fs';",
        "setTimeout(() => { renameSync(process.argv[1], process.argv[2]); renameSync(process.argv[3], process.argv[1]); }, 50);"
      ].join("\n"),
      candidate.root,
      saved,
      replacement
    ], { stdio: "ignore" });
    try {
      const verdict = comparePerfCaptures(goal, baseline.capture, candidate.capture, contextFor(baseline, candidate));
      if (mutator.exitCode === null) await once(mutator, "exit");
      expect(mutator.exitCode).toBe(0);
      expect(verdict.verdict).toBe("INVALID");
      expect(verdict.missingEvidence).toEqual(expect.arrayContaining([
        expect.objectContaining({ path: expect.stringMatching(/^candidate\.certification\.(snapshot|mutation)$/) })
      ]));
    } finally {
      if (mutator.exitCode === null) mutator.kill();
      if (existsSync(saved)) {
        rmSync(candidate.root, { recursive: true, force: true });
        renameSync(saved, candidate.root);
      }
    }
  }, 60_000);

  it("rejects assets above the trusted canonical raw allocation ceiling", () => {
    const original = readFileSync(candidate.chunkPath);
    try {
      write(candidate.chunkPath, Buffer.alloc(791 * 1024, 7));
      const verdict = comparePerfCaptures(goal, baseline.capture, candidate.capture, contextFor(baseline, candidate));
      expect(verdict.verdict).toBe("INVALID");
      expect(verdict.missingEvidence).toContainEqual(expect.objectContaining({
        path: "candidate.certification.snapshot",
        reason: expect.stringContaining("exceeds")
      }));
    } finally {
      write(candidate.chunkPath, original);
    }
  });

  it("preserves contained dependency-manifest indirection", () => {
    const webPackage = JSON.parse(readFileSync(join(candidate.root, "apps/web/package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const dependency = [...Object.keys(webPackage.dependencies ?? {}), ...Object.keys(webPackage.devDependencies ?? {})]
      .find((name) => name !== "@serai/core");
    expect(dependency).toBeDefined();
    const dependencyRoot = join(candidate.root, "apps/web/node_modules", dependency!);
    const storedRoot = join(candidate.root, ".contained-dependencies", dependency!.replace("/", "__"));
    mkdirSync(dirname(storedRoot), { recursive: true });
    renameSync(dependencyRoot, storedRoot);
    symlinkSync(storedRoot, dependencyRoot);
    try {
      expect(comparePerfCaptures(goal, baseline.capture, candidate.capture, contextFor(baseline, candidate)).verdict).toBe("ACCEPT");
    } finally {
      rmSync(dependencyRoot);
      renameSync(storedRoot, dependencyRoot);
    }
  });

  it("certifies arbitrary configuration and key inputs without exposing synthetic plaintext", () => {
    const sentinel = "SYNTHETIC_CREDENTIAL_INPUT_DO_NOT_COPY_0912";
    const secureBaseline = buildFixture("secure-baseline", 500, 100, sentinel);
    const secureCandidate = buildFixture("secure-candidate", 480, 90, sentinel);
    const require = createRequire(import.meta.url);
    const mutableFs = require("node:fs") as Record<string, (...args: unknown[]) => unknown>;
    const originalWrite = mutableFs.writeFileSync as (...args: unknown[]) => unknown;
    const originalCopy = mutableFs.copyFileSync as (...args: unknown[]) => unknown;
    const leakedWrites: string[] = [];
    mutableFs.writeFileSync = ((target: unknown, value: unknown, ...args: unknown[]) => {
      const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
      if (bytes.includes(Buffer.from(sentinel))) leakedWrites.push(String(target));
      return originalWrite(target, value, ...args);
    });
    mutableFs.copyFileSync = ((source: unknown, target: unknown, ...args: unknown[]) => {
      try {
        if (readFileSync(String(source)).includes(Buffer.from(sentinel))) leakedWrites.push(String(target));
      } catch { /* a non-artifact control file may disappear during a race */ }
      return originalCopy(source, target, ...args);
    });
    syncBuiltinESMExports();
    let verdict: ReturnType<typeof comparePerfCaptures>;
    try {
      verdict = comparePerfCaptures(goal, secureBaseline.capture, secureCandidate.capture, contextFor(secureBaseline, secureCandidate));
    } finally {
      mutableFs.writeFileSync = originalWrite;
      mutableFs.copyFileSync = originalCopy;
      syncBuiltinESMExports();
    }
    expect(verdict.verdict).toBe("ACCEPT");
    expect(verdict.evidenceComplete).toBe(true);
    expect(leakedWrites).toEqual([]);
    for (const fixture of [secureBaseline, secureCandidate]) {
      expect(readFileSync(join(fixture.root, fixture.reportPath), "utf8")).not.toContain(sentinel);
      expect(readFileSync(fixture.provenancePath, "utf8")).not.toContain(sentinel);
    }
    expect(JSON.stringify(verdict)).not.toContain(sentinel);
  }, 60_000);

  it("rejects persistent baseline drift that occurs while the pair snapshots are being certified", async () => {
    const baselineChunkBefore = readFileSync(baseline.chunkPath);
    const mutator = spawn(process.execPath, [
      "--input-type=module",
      "--eval",
      "import { appendFileSync } from 'node:fs'; setTimeout(() => appendFileSync(process.argv[1], 'x'), 50);",
      baseline.chunkPath
    ], { stdio: "ignore" });
    try {
      const verdict = comparePerfCaptures(goal, baseline.capture, candidate.capture, contextFor(baseline, candidate));
      if (mutator.exitCode === null) await once(mutator, "exit");
      expect(verdict.verdict).toBe("INVALID");
      expect(verdict.evidenceComplete).toBe(false);
      expect(verdict.missingEvidence).toContainEqual(expect.objectContaining({
        path: expect.stringMatching(/^baseline\.certification\.(snapshot|mutation)$/)
      }));
    } finally {
      if (mutator.exitCode === null) mutator.kill();
      write(baseline.chunkPath, baselineChunkBefore);
    }
  }, 60_000);

  it("accepts the valid persisted pair in a fresh CLI process", () => {
    const cliDir = mkdtempSync(join(tmpdir(), "serai-perf-cert-cli-valid-"));
    roots.push(cliDir);
    const baselinePath = join(cliDir, "baseline.json");
    const candidatePath = join(cliDir, "candidate.json");
    const outPath = join(cliDir, "verdict.json");
    write(baselinePath, JSON.stringify(baseline.capture));
    write(candidatePath, JSON.stringify(candidate.capture));
    const result = spawnSync("pnpm", [
      "exec", "tsx", "src/system-eval/perf/cli.ts", "compare",
      "--goal", goalPath,
      "--baseline", baselinePath,
      "--candidate", candidatePath,
      "--harness-root", harnessRoot,
      "--baseline-root", baseline.root,
      "--candidate-root", candidate.root,
      "--baseline-web-budget", baseline.reportPath,
      "--candidate-web-budget", candidate.reportPath,
      "--out", outPath
    ], { cwd: join(harnessRoot, "packages/bench"), encoding: "utf8" });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(JSON.parse(readFileSync(outPath, "utf8"))).toMatchObject({ verdict: "ACCEPT", evidenceComplete: true });
  }, 60_000);
});
}
