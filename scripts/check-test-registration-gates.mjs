#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pnpmCommand, repoRootFromScript } from "./quality-lib.mjs";
import { createGateEvidence, declaredGateTests, evidenceChildEnvironment, releaseEvidenceSteps } from "./gate-evidence.mjs";

const repoRoot = repoRootFromScript(import.meta.url);

function prerequisiteUnavailable(gate, detail, remediation, report = console.error) {
  report(`${gate} prerequisite unavailable: ${detail}; ${remediation}`);
  return 2;
}

export function probePythonPrerequisites({ spawn = spawnSync, report = console.error } = {}) {
  const python = spawn("python3", ["--version"], { stdio: "ignore" });
  if (python.error || python.status !== 0) {
    return prerequisiteUnavailable(
      "test:python",
      "python3 is not available on PATH",
      "install Python 3 and ensure python3 is executable",
      report
    );
  }

  const pytest = spawn("python3", ["-m", "pytest", "--version"], { stdio: "ignore" });
  if (pytest.error || pytest.status !== 0) {
    return prerequisiteUnavailable(
      "test:python",
      "the pytest module is not installed for python3",
      "install it with python3 -m pip install pytest",
      report
    );
  }
  return 0;
}

function resolvePlaywrightChromium() {
  const requireFromWeb = createRequire(resolve(repoRoot, "apps", "web", "package.json"));
  const { chromium } = requireFromWeb("@playwright/test");
  return chromium.executablePath();
}

export function probeE2ePrerequisites({
  browserExecutable = resolvePlaywrightChromium,
  access = accessSync,
  report = console.error
} = {}) {
  let executable;
  try {
    executable = browserExecutable();
  } catch {
    return prerequisiteUnavailable(
      "test:e2e",
      "@playwright/test is not installed in apps/web",
      "run pnpm install from the repository root",
      report
    );
  }

  try {
    access(executable, constants.X_OK);
  } catch {
    return prerequisiteUnavailable(
      "test:e2e",
      "the Playwright Chromium browser is not installed",
      "run pnpm --filter @serai/web exec playwright install chromium",
      report
    );
  }
  return 0;
}

export function probeLiveDbPrerequisites({
  access = accessSync,
  report = console.error
} = {}) {
  try {
    access(resolve(repoRoot, ".env"), constants.R_OK);
  } catch {
    return prerequisiteUnavailable(
      "verify:db:live",
      "the repository .env file is missing",
      "create .env with SUPABASE_PROJECT_REF and SUPABASE_ACCESS_TOKEN for an operator/live-DB context",
      report
    );
  }
  return 0;
}

function runRootGate(gate, overrides = {}) {
  const command = pnpmCommand([gate]);
  const result = spawnSync(command.command, command.args, {
    cwd: repoRoot,
    env: evidenceChildEnvironment(process.env, overrides),
    stdio: "inherit"
  });
  return result;
}

export function aggregateReleaseEvidence(
  gates,
  { runGate = runRootGate, report = console.error, evidence } = {}
) {
  for (const gate of gates) {
    const childEnv = evidence?.start(gate) ?? {};
    let result;
    try {
      const value = runGate(gate, childEnv);
      result = typeof value === "number" ? { status: value } : value;
    } catch (error) {
      evidence?.finish(gate, { error });
      throw error;
    }
    evidence?.finish(gate, result);
    // Preserve the release wrapper's existing prerequisite/spawn-error exit contract.
    // The raw envelope still records a spawn error as failed, never as executed evidence.
    const status = result.error ? 2 : result.status ?? 1;
    if (status === 0) continue;
    if (status === 2) {
      report(JSON.stringify({
        name: "release-evidence",
        outcomeClass: "prerequisite-missing",
        status: "failed",
        exitCode: 2,
        gate,
        message: `release evidence incomplete: ${gate} prerequisite unavailable`
      }));
      return 2;
    }
    report(JSON.stringify({
      name: "release-evidence",
      outcomeClass: "assertion-failed",
      status: "failed",
      exitCode: 1,
      gate,
      message: `release gate failed: ${gate}`
    }));
    return 1;
  }
  return 0;
}

function main() {
  const [mode, ...args] = process.argv.slice(2);
  let status;
  if (mode === "probe-python") {
    status = probePythonPrerequisites();
  } else if (mode === "probe-e2e") {
    status = probeE2ePrerequisites();
  } else if (mode === "probe-db") {
    status = probeLiveDbPrerequisites();
  } else if (mode === "release") {
    if (args.length === 0) {
      console.error("release gate requires at least one named sub-gate");
      status = 1;
    } else {
      const evidence = createGateEvidence({ root: repoRoot, lane: "verify:release", steps: releaseEvidenceSteps(args),
        declared: declaredGateTests(repoRoot, ["standalone", "package", "fast", "python", "e2e", "db-live", "release"]) });
      console.log(`Gate evidence: ${evidence.path}`);
      try { status = aggregateReleaseEvidence(args, { evidence }); }
      finally {
        const summary = evidence.complete();
        console.log(JSON.stringify({ name: "gate-evidence", path: evidence.path, status: summary.status,
          exactCandidateComplete: summary.exactCandidateComplete, landingReady: false }));
      }
      if (status === 0) {
        console.log(JSON.stringify({
          name: "release-evidence",
          outcomeClass: "passed",
          status: "passed",
          exitCode: 0,
          gates: args
        }));
      }
    }
  } else {
    console.error(`unknown gate-runner mode: ${mode ?? "(missing)"}`);
    status = 1;
  }
  process.exitCode = status;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
