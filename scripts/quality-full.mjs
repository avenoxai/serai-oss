#!/usr/bin/env node
import { isMainModule } from "./lib/script-entry.mjs";
import { ensurePinnedPnpm } from "./check-package-manager.mjs";
import { runStatus, runPnpmStatus, repoRootFromScript } from "./quality-lib.mjs";
import { fullTierForkCap, describeForkCap } from "./gate-fork-cap.mjs";
import { createGateEvidence, declaredGateTests, evidenceChildEnvironment, fullEvidenceSteps } from "./gate-evidence.mjs";

export function runFullGate({ root = repoRootFromScript(import.meta.url), env = process.env,
  execute = (id, args, options) => id === "diff-check" ? runStatus("git", args, options) : runPnpmStatus(args, options),
  report = console.log } = {}) {
  const evidence = createGateEvidence({ root, env, lane: "verify:full", steps: fullEvidenceSteps(),
    declared: declaredGateTests(root, ["standalone", "package", "fast", "python", "e2e"]) });
  report(`Gate evidence: ${evidence.path}`);

  // Announce the cap once; quality-lib applies it to every child it spawns below.
  const forkCap = fullTierForkCap();
  for (const warning of forkCap.warnings) console.log(warning);
  console.log(describeForkCap(forkCap));

  const runStep = (id, args) => {
    const childEnv = evidence.start(id);
    let outcome;
    try { outcome = execute(id, args, { cwd: root, env: evidenceChildEnvironment(env, childEnv) }); }
    catch (error) { evidence.finish(id, { error }); throw error; }
    evidence.finish(id, outcome.result);
    return outcome;
  };
  let passed = 0;
  let skipped = 0;
  try {
    for (const [id, args] of [
      ["diff-check", ["diff", "--check"]],
      ["typecheck", ["typecheck"]],
      ["perf-protect", ["--filter", "@serai/bench", "perf:protect"]],
      // Build BEFORE test: bundle parity and hook-latency suites need this candidate's dist.
      ["build", ["build"]],
      ["test", ["test"]],
      ["web-perf-build", ["--filter", "@serai/web", "perf:build"]],
    ]) {
      const { result, label } = runStep(id, args);
      if (result.error) throw result.error;
      if (result.status !== 0) {
        process.exitCode = result.status ?? 1;
        throw new Error(`${label} failed with exit code ${result.status ?? result.signal}`);
      }
    }

    for (const gate of ["test:python", "test:e2e"]) {
      const { result, label } = runStep(gate, [gate]);
      if (result.error) throw result.error;
      if (result.status === 0) { passed += 1; continue; }
      if (result.status === 2) {
        skipped += 1;
        report(`SKIP: ${gate} prerequisite unavailable (exit 2)`);
        continue;
      }
      process.exitCode = result.status ?? 1;
      throw new Error(`${label} failed with exit code ${result.status ?? result.signal}`);
    }
    report(`Optional prerequisite gates: ${passed} passed, ${skipped} skipped.`);
  } finally {
    const summary = evidence.complete();
    report(JSON.stringify({ name: "gate-evidence", path: evidence.path, status: summary.status,
      exactCandidateComplete: summary.exactCandidateComplete, landingReady: false }));
  }
  return evidence.path;
}

if (isMainModule(import.meta.url)) {
  ensurePinnedPnpm();
  runFullGate();
}
