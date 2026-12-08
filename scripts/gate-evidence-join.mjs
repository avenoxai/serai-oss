#!/usr/bin/env node
import { isMainModule } from "./lib/script-entry.mjs";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { captureGateCandidate, declaredGateTests, readEvidenceJson, summarizeFullReadyObservation, summarizeGateEvidence } from "./gate-evidence.mjs";
import { globToRegExp } from "./check-test-registration.mjs";

const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const ids = ["quality", "standalone", "packages"];
const legKey = row => row.kind === "standalone" ? "standalone" : `${row.package} ${row.shard}`;
const PACKAGE_RECIPE = 'node "$GITHUB_WORKSPACE/scripts/gate-runner-evidence.mjs" package "$GATE_PACKAGE" "$GATE_SHARD" "$RUNNER_TEMP/serai-gate-results/evidence.json" -- pnpm run test --shard="$GATE_SHARD" --maxWorkers=2 --reporter=default --reporter=json --reporter=../../scripts/vitest-test-durations.mjs --outputFile="$gate_json" > "$gate_log" 2>&1';
const STANDALONE_RECIPE = 'node scripts/gate-runner-evidence.mjs standalone - 1/1 "$RUNNER_TEMP/serai-gate-results/evidence.json" -- node scripts/run-standalone-tests.mjs';

function commandMatches(actual, expected) {
  if (!expected || typeof expected.program !== "string" || !Array.isArray(expected.args)
    || actual.program !== expected.program || !Array.isArray(actual.args) || actual.args.length !== expected.args.length) return false;
  return expected.args.every((value, index) => typeof value === "string" ? actual.args[index] === value
    : value?.kind === "outputFile" && typeof actual.args[index] === "string" && actual.args[index].startsWith("--outputFile=") && isAbsolute(actual.args[index].slice("--outputFile=".length)));
}

// A declaration is not discovery. Read the candidate's simple literal Vitest include/exclude
// lists against tracked names so an unregistered .tsx file cannot disappear from the join.
// Richer/dynamic config shapes require an explicit reader update; never guess their inventory.
export function configuredPackageTestFiles(root, matrix) {
  const require = createRequire(resolve(root, "packages/core/package.json"));
  const ts = require("typescript");
  const tracked = spawnSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))) });
  if (tracked.status !== 0) throw new Error("candidate tracked inventory is unavailable");
  const files = new Set();
  for (const directory of new Set(matrix.map(row => row.directory))) {
    const file = resolve(root, directory, "vitest.config.ts");
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const exports = source.statements.filter(node => ts.isExportAssignment(node));
    const expression = exports.length === 1 ? exports[0].expression : null;
    const config = expression && ts.isCallExpression(expression) && expression.expression.getText(source) === "defineConfig" && expression.arguments.length === 1 ? expression.arguments[0] : null;
    const property = (node, name) => node && ts.isObjectLiteralExpression(node)
      ? node.properties.filter(value => ts.isPropertyAssignment(value) && value.name.getText(source).replaceAll(/["']/gu, "") === name) : [];
    const test = property(config, "test");
    if (!config || !ts.isObjectLiteralExpression(config) || config.properties.some(node => ts.isSpreadAssignment(node)) || test.length !== 1 || !ts.isObjectLiteralExpression(test[0].initializer)) throw new Error(`unsupported test config for ${directory}`);
    const block = test[0].initializer;
    if (block.properties.some(node => !ts.isPropertyAssignment(node) || ts.isComputedPropertyName(node.name))
      || ["root", "dir", "projects", "workspace", "includeSource"].some(name => property(block, name).length || property(config, name).length)) throw new Error(`unsupported discovery config for ${directory}`);
    const patterns = name => {
      const entries = property(block, name);
      if (!entries.length && name === "exclude") return [];
      if (entries.length !== 1 || !ts.isArrayLiteralExpression(entries[0].initializer)
        || entries[0].initializer.elements.some(node => !ts.isStringLiteral(node) || /[^a-zA-Z0-9_./*?\-]/u.test(node.text))) throw new Error(`unsupported ${name} globs for ${directory}`);
      return entries[0].initializer.elements.map(node => globToRegExp(node.text));
    };
    const include = patterns("include"); const exclude = patterns("exclude");
    if (!include.length) throw new Error(`empty test discovery for ${directory}`);
    for (const name of tracked.stdout.split("\0")) {
      if (!name.startsWith(`${directory}/`)) continue;
      const local = name.slice(directory.length + 1);
      if (include.some(pattern => pattern.test(local)) && !exclude.some(pattern => pattern.test(local))) files.add(name);
    }
  }
  return [...files].sort();
}

// Expectations come from the candidate checkout, never from the artifacts being admitted.
export function readRunnerEvidenceContract(root) {
  const require = createRequire(resolve(root, "packages/core/package.json"));
  const workflow = require("yaml").parse(readFileSync(resolve(root, ".github/workflows/full.yml"), "utf8"));
  const matrix = workflow?.jobs?.packages?.strategy?.matrix?.include;
  if (!Array.isArray(matrix) || !matrix.length || !same(workflow?.jobs?.ready?.needs, ids)
    || matrix.some(row => typeof row.package !== "string" || typeof row.directory !== "string" || !/^\d+\/\d+$/u.test(row.shard))) throw new Error("unsupported FULL workflow contract");
  const packageRecipes = workflow.jobs.packages.steps.flatMap(step => typeof step.run === "string" ? step.run.split("\n").filter(line => line.includes("gate-runner-evidence.mjs")) : []);
  const standaloneRecipes = workflow.jobs.standalone.steps.filter(step => step.run?.includes("gate-runner-evidence.mjs")).map(step => step.run);
  if (!same(packageRecipes, [PACKAGE_RECIPE]) || !same(standaloneRecipes, [STANDALONE_RECIPE])) throw new Error("unsupported FULL runner command contract");
  const declaration = declaredGateTests(root, ["standalone", "package", "fast"]);
  if (!declaration.available || !declaration.files.length) throw new Error("candidate test inventory unavailable");
  const configuredTestFiles = configuredPackageTestFiles(root, matrix);
  return { candidate: captureGateCandidate(root), declaration, configuredTestFiles, legs: [{ kind: "standalone", directory: "", shard: "1/1", command: { program: "node", args: ["scripts/run-standalone-tests.mjs"] } },
    ...matrix.map(row => ({ kind: "package", ...row, command: { program: "pnpm", args: ["run", "test", `--shard=${row.shard}`, "--maxWorkers=2", "--reporter=default", "--reporter=json", "--reporter=../../scripts/vitest-test-durations.mjs", { kind: "outputFile" }] } }))] };
}

/** Join current runner legs with optional local/full/release evidence. Local evidence never fills
 * a runner slot; a green needs snapshot never fills missing file observations. */
export function joinGateEvidence({ candidateSha, actions, runnerObservation, reports = [], contract, now = Date.now() } = {}) {
  const result = { schema: "serai.gate-evidence-join.v1", candidateSha, actions, status: "INCOMPLETE", reasons: [],
    fullRunnerComplete: false, exactCandidateComplete: false, landingReady: false, observedTestFiles: [], extraObservedTestFiles: [],
    inventoryScope: "registered reporter files plus candidate tracked package include globs; quality remains job-level evidence",
    unregisteredTestFiles: [], outOfScopeObservations: [],
    missingLegs: [], missingTestFiles: [], skippedTestFiles: [], supplemental: [],
    excluded: ["Python/browser/live-DB gates are outside this FULL workflow's required inventory", "quality job is observed through its Actions result; individual quality subcommands are not attested by this join"],
    trust: "Reports are producer observations. The operator must authenticate the actual FULL ready check, workflow, run, attempt and exact SHA through GitHub." };
  const invalid = reason => ({ ...result, status: "INVALID", reasons: [...result.reasons, reason] });
  if (!Number.isFinite(now)) return invalid("invalid evidence clock");
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(candidateSha ?? "") || !/^[1-9]\d*$/u.test(actions?.runId ?? "") || !/^[1-9]\d*$/u.test(actions?.attempt ?? "")
    || typeof actions?.workflowRef !== "string" || !actions.workflowRef.startsWith("avenoxai/serai/.github/workflows/full.yml@refs/heads/")) return invalid("explicit candidate and FULL Actions run/attempt/workflow identity are required");
  if (!contract?.declaration?.available || !Array.isArray(contract?.legs) || !contract.legs.length || !Array.isArray(contract.configuredTestFiles) || !Array.isArray(reports)) return invalid("independently supplied candidate contract is required");
  if (contract.candidate?.head !== candidateSha || !contract.candidate.tree || !contract.candidate.clean) return invalid("clean candidate checkout does not match the expected SHA");
  if (typeof contract.declaration.registrySource !== "string" || createHash("sha256").update(contract.declaration.registrySource).digest("hex") !== contract.declaration.sha256
    || contract.candidate.inputs?.["scripts/test-registry.json"] !== contract.declaration.sha256) return invalid("candidate contract registry digest differs from the captured checkout");
  const expected = new Map(contract.legs.map(leg => [legKey(leg), leg]));
  if (expected.size !== contract.legs.length || !expected.has("standalone")) return invalid("invalid expected runner inventory");
  let runnerStatus = "INCOMPLETE";
  if (!runnerObservation) result.reasons.push("FULL ready runner observation is absent or pending");
  else {
    if (!same(runnerObservation.actions, actions)) return invalid("FULL ready observation belongs to another Actions run, attempt or workflow");
    const summary = summarizeFullReadyObservation(runnerObservation, { candidateSha });
    if (summary.status === "INVALID") return invalid("invalid FULL ready scheduling observation");
    runnerStatus = summary.status;
    if (runnerStatus !== "PASSED") result.reasons.push("a required FULL job failed, was cancelled, skipped or is unavailable");
  }
  const received = new Set();
  const runs = new Set();
  const byFile = new Map();
  let legFailure = false;
  let commandFailed = false; let commandCancelled = false;
  for (const report of reports) {
    const summary = summarizeGateEvidence(report, { candidateSha, now });
    if (summary.status === "INVALID") return invalid(`invalid gate artifact: ${summary.reasons.join("; ")}`);
    if (runs.has(report.runId)) return invalid("duplicate gate run artifact");
    runs.add(report.runId);
    if (report.lane !== "runner-leg") {
      result.supplemental.push({ lane: report.lane, runId: report.runId, status: summary.status,
        requiredCommandsComplete: summary.requiredCommandsComplete, testInventoryComplete: summary.testInventoryComplete,
        unavailable: summary.unavailable, reused: summary.reused, reasons: summary.reasons });
      continue;
    }
    if (!same(report.metadata?.actions, actions)) return invalid("runner leg belongs to another Actions run, attempt or workflow");
    commandFailed ||= summary.status === "FAILED";
    commandCancelled ||= summary.status === "CANCELLED";
    if (report.candidate.before.tree !== contract.candidate.tree) return invalid("runner leg source tree differs from the candidate checkout");
    const key = legKey(report.metadata);
    const leg = expected.get(key);
    if (!leg || received.has(key)) return invalid(`unexpected or duplicate runner leg ${key}`);
    received.add(key);
    if (report.metadata.directory !== leg.directory || report.metadata.shard !== leg.shard
      || report.steps.length !== 1 || report.steps[0].id !== "tests" || !report.steps[0].required) return invalid(`runner scope differs for ${key}`);
    if (!commandMatches(report.steps[0], leg.command)) return invalid(`runner command differs from the candidate workflow for ${key}`);
    const expectedFiles = contract.declaration.files.filter(row => leg.kind === "standalone" ? row.gate === "standalone" : ["package", "fast"].includes(row.gate) && row.file.startsWith(`${leg.directory}/`));
    if (!same(report.declaration.files, expectedFiles) || report.declaration.sha256 !== contract.declaration.sha256
      || report.declaration.registrySource !== contract.declaration.registrySource
      || report.candidate.before.inputs?.["scripts/test-registry.json"] !== contract.declaration.sha256) return invalid(`runner declaration differs from candidate inventory for ${key}`);
    const stable = report.candidate.before.clean === true && report.candidate.after?.clean === true
      && same(report.candidate.before, report.candidate.after);
    if (!stable || !summary.requiredCommandsComplete || !report.finishedAt || report.steps[0].observationErrors.length
      || report.steps[0].observations.some(producer => !producer.complete) || summary.reused.length) {
      result.reasons.push(`runner leg ${key} is incomplete, changed or unsuccessful`); legFailure = true;
    }
    if (summary.failedTestFiles.length) legFailure = true;
    for (const row of summary.observedTestFiles) {
      // A nested fixture or overlapping different gate cannot fill this leg's inventory.
      if (!expectedFiles.some(expected => expected.file === row.file)
        && !(leg.kind === "package" && row.file.startsWith(`${leg.directory}/`))) {
        result.outOfScopeObservations.push({ ...row, leg: key }); continue;
      }
      const values = byFile.get(row.file) ?? [];
      values.push({ ...row, leg: key }); byFile.set(row.file, values);
    }
  }
  result.missingLegs = [...expected.keys()].filter(key => !received.has(key));
  const registeredFiles = contract.declaration.files.filter(row => row.observer === "test-reporter").map(row => row.file);
  const files = [...new Set([...registeredFiles, ...contract.configuredTestFiles])];
  result.unregisteredTestFiles = contract.configuredTestFiles.filter(file => !registeredFiles.includes(file));
  result.extraObservedTestFiles = [...byFile.keys()].filter(file => !registeredFiles.includes(file));
  result.missingTestFiles = files.filter(file => !byFile.has(file));
  result.skippedTestFiles = files.filter(file => byFile.has(file) && byFile.get(file).every(value => ["empty", "skipped", "todo"].includes(value.state)));
  result.observedTestFiles = [...byFile.values()].flat();
  // The only whole-file timing opt-outs are the two existing CLI lanes. Their skip is visible
  // but does not turn the default deterministic suite into a mandatory wall-clock benchmark.
  const timingOnly = new Set(["apps/cli/test/hook-latency.perf.test.ts", "apps/cli/test/hook-startup.perf.test.ts"]);
  const switches = reports.filter(report => report.lane === "runner-leg").map(report => report.candidate.before.switches);
  const requiredSkipped = result.skippedTestFiles.filter(file => !timingOnly.has(file) || switches.some(value => value?.SERAI_RUN_WALL_CLOCK_BENCHMARKS === "1"));
  if (result.missingLegs.length) result.reasons.push(`${result.missingLegs.length} required runner legs have no admitted artifact`);
  if (result.missingTestFiles.length) result.reasons.push(`${result.missingTestFiles.length} required files have no observed result`);
  if (requiredSkipped.length) result.reasons.push(`${requiredSkipped.length} required files ran no assertions`);
  if (result.unregisteredTestFiles.length) result.reasons.push(`${result.unregisteredTestFiles.length} configured tracked test files lack registration; integrator must reconcile the inventory`);
  const observedFailure = result.observedTestFiles.some(row => row.state === "failed");
  const supplementalCancelled = result.supplemental.some(row => row.status === "CANCELLED");
  const supplementalFailure = result.supplemental.some(row => row.status === "FAILED");
  result.fullRunnerComplete = runnerStatus === "PASSED" && !legFailure && !result.missingLegs.length && !result.missingTestFiles.length && !requiredSkipped.length && !observedFailure && !result.unregisteredTestFiles.length;
  result.exactCandidateComplete = result.fullRunnerComplete && !supplementalFailure && !supplementalCancelled;
  result.status = runnerStatus === "CANCELLED" || commandCancelled || supplementalCancelled ? "CANCELLED" : runnerStatus === "FAILED" || commandFailed || observedFailure || supplementalFailure ? "FAILED" : result.exactCandidateComplete ? "PASSED" : "INCOMPLETE";
  return result;
}

if (isMainModule(import.meta.url)) {
  try {
    const [manifestPath, root = resolve(fileURLToPath(new URL("..", import.meta.url)))] = process.argv.slice(2);
    const input = readEvidenceJson(manifestPath);
    const result = joinGateEvidence({ candidateSha: input.candidateSha, actions: input.actions, runnerObservation: input.runnerObservation,
      contract: readRunnerEvidenceContract(root), reports: input.evidenceFiles.map(file => readEvidenceJson(file)), now: Date.now() });
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.status === "PASSED" ? 0 : result.status === "FAILED" ? 1 : 2;
  } catch (error) { console.log(JSON.stringify({ schema: "serai.gate-evidence-join.v1", status: "INVALID", reasons: [error.message], landingReady: false })); process.exitCode = 2; }
}
