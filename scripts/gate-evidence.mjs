#!/usr/bin/env node
// Evidence is a local observation, never a replacement for GitHub's exact-SHA FULL ready check.
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const GATE_EVIDENCE_SCHEMA = "serai.gate-evidence.v1";
export const TEST_EVIDENCE_SCHEMA = "serai.test-evidence.v1";
export const DEFAULT_MAX_AGE_MS = 12 * 60 * 60_000;
const MAX_REPORT_BYTES = 32 * 1024 * 1024;
const HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const TERMINAL = new Set(["passed", "failed", "cancelled", "unavailable", "reused"]);
const HOOK_GIT_ENV = new Set(["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_PREFIX", "GIT_IMPLICIT_WORK_TREE"]);
const ENV_SWITCHES = ["SERAI_SKIP_PERF", "SERAI_RUN_WALL_CLOCK_BENCHMARKS"];
const TIMING_ONLY_FILES = new Set(["apps/cli/test/hook-latency.perf.test.ts", "apps/cli/test/hook-startup.perf.test.ts"]);
const FULL_STEPS = ["diff-check", "typecheck", "perf-protect", "build", "test", "web-perf-build", "test:python", "test:e2e"];
const FULL_COMMANDS = [
  ["git", "diff", "--check"], ["pnpm", "typecheck"], ["pnpm", "--filter", "@serai/bench", "perf:protect"],
  ["pnpm", "build"], ["pnpm", "test"], ["pnpm", "--filter", "@serai/web", "perf:build"],
  ["pnpm", "test:python"], ["pnpm", "test:e2e"],
];
const RELEASE_STEPS = ["verify:full", "test:python", "test:e2e", "check-test-registration", "verify:db:live"];
const RUNNER_STEPS = ["quality", "standalone", "packages"];
const FAST_FULL_COMMANDS = [
  ["node", "scripts/quality-fast.mjs"], ["pnpm", "typecheck"], ["pnpm", "build"],
  ["node", "scripts/check-package-manager.mjs"], ["node", "scripts/run-standalone-tests.mjs"],
  ["pnpm", "-r", "--workspace-concurrency=1", "test"],
];
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const digest = value => createHash("sha256").update(typeof value === "string" || Buffer.isBuffer(value) ? value : JSON.stringify(value) ?? "<undefined>").digest("hex");
const iso = now => new Date(now()).toISOString();
const canonicalPath = file => {
  const absolute = resolve(file);
  try { return realpathSync(absolute); } catch { return absolute; }
};
const pathKey = (root, file) => relative(canonicalPath(root), canonicalPath(file)).split(sep).join("/");
const safeRelative = file => typeof file === "string" && file && !isAbsolute(file) && !file.split("/").includes("..") && !file.includes("\\");

function git(root, args, env = process.env) {
  const result = spawnSync("git", ["--no-replace-objects", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", ...args], {
    cwd: root, env: Object.fromEntries(Object.entries(env).filter(([key]) => !HOOK_GIT_ENV.has(key))),
    encoding: "utf8", maxBuffer: MAX_REPORT_BYTES,
  });
  return result.status === 0 ? result.stdout : null;
}

export function captureGateCandidate(root, env = process.env) {
  const head = git(root, ["rev-parse", "--verify", "HEAD"], env)?.trim() ?? null;
  const tree = head && git(root, ["rev-parse", "--verify", `${head}^{tree}`], env)?.trim() || null;
  const files = git(root, ["ls-files", "-v", "-z"], env);
  const status = git(root, ["-c", "status.showUntrackedFiles=all", "status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none"], env);
  const hidden = files?.split("\0").filter(line => /^[a-zS] /u.test(line)).length ?? null;
  const dirty = status?.split("\n").filter(Boolean).length ?? null;
  const afterHead = git(root, ["rev-parse", "--verify", "HEAD"], env)?.trim() ?? null;
  const clean = Boolean(head && tree && afterHead === head && hidden === 0 && dirty === 0);
  // Hash only known non-secret inputs; never read .env or ignored runtime state.
  const inputs = {};
  for (const file of ["package.json", "pnpm-lock.yaml", "scripts/test-registry.json"]) {
    try { inputs[file] = digest(readFileSync(resolve(root, file))); } catch { inputs[file] = null; }
  }
  return { head, tree, clean, hiddenIndexPaths: hidden, changedPaths: dirty, inputs,
    runtime: { node: process.version, platform: process.platform, arch: process.arch },
    switches: Object.fromEntries(ENV_SWITCHES.map(key => [key, String(env[key] ?? "").trim() || null])) };
}

export function declaredGateTests(root, gates) {
  try {
    const bytes = readFileSync(resolve(root, "scripts/test-registry.json"));
    const registry = JSON.parse(bytes);
    if (registry.schemaVersion !== 1 || !object(registry.entries)) throw new Error("invalid registry");
    return { sha256: digest(bytes), registrySource: bytes.toString("utf8"), available: true,
      files: Object.entries(registry.entries).filter(([file, gate]) => gates.includes(gate) && /(?:\.test\.[cm]?[jt]sx?|\.spec\.[cm]?[jt]sx?|(?:^|\/)test_[^/]+\.py|_test\.py)$/u.test(file))
        .map(([file, gate]) => ({ file, gate, observer: ["package", "standalone", "fast"].includes(gate) ? "test-reporter" : "command-only" })).sort((a, b) => a.file.localeCompare(b.file)) };
  } catch { return { sha256: null, available: false, files: [] }; }
}

// Informational, reproducible gate telemetry. If lost, readers return INCOMPLETE/INVALID and
// require a rerun. Atomic publication only; this writer never publishes a reusable pass stamp.
export function atomicEvidenceWrite(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  renameSync(temporary, file);
}

export function readEvidenceJson(file) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > MAX_REPORT_BYTES) throw new Error("evidence must be a bounded regular file");
  return JSON.parse(readFileSync(file, "utf8"));
}

export function testEvidenceContext(env = process.env) {
  if (!env.SERAI_GATE_TEST_CONTEXT) return null;
  const value = JSON.parse(env.SERAI_GATE_TEST_CONTEXT);
  if (!object(value) || !value.runId || !value.stepId || !value.directory || !value.root || !value.candidateKey) throw new Error("invalid gate test context");
  return value;
}

export function testReporterArgs(args, env = process.env, cwd) {
  const context = testEvidenceContext(env);
  if (!context || (cwd && !["", "."].includes(pathKey(context.root, cwd)) && !safeRelative(pathKey(context.root, cwd)))) return args;
  const reporter = fileURLToPath(new URL("./gate-vitest-reporter.mjs", import.meta.url));
  return [...args, ...(!args.some(arg => /^--reporter(?:=|$)/u.test(arg)) ? ["--reporter=default"] : []), `--reporter=${reporter}`];
}

export function nodeTestReporterArgs(env = process.env, root) {
  const context = testEvidenceContext(env);
  if (!context || (root && resolve(root) !== resolve(context.root))) return [];
  return ["--test-reporter=tap", `--test-reporter=${new URL("./gate-node-reporter.mjs", import.meta.url).href}`,
    "--test-reporter-destination=stdout", "--test-reporter-destination=stdout"];
}

export function evidenceChildEnvironment(env, overrides) {
  // Node's private test-runner marker suppresses a nested --test invocation on Node 24.
  const { SERAI_GATE_RESULT: _result, SERAI_GATE_PARENT_CONTEXT: _parent, NODE_TEST_CONTEXT: _context, ...rest } = env;
  return { ...rest, ...overrides };
}

export function createTestObservation(runner, env = process.env) {
  const context = testEvidenceContext(env);
  if (!context) return null;
  const observation = { schema: TEST_EVIDENCE_SCHEMA, runId: context.runId, stepId: context.stepId,
    candidateKey: context.candidateKey, producerId: randomUUID(), runner, startedAt: new Date().toISOString(),
    finishedAt: null, complete: false, files: [] };
  const file = resolve(context.directory, `${observation.producerId}.json`);
  atomicEvidenceWrite(file, observation);
  return { relativeFile: absolute => pathKey(context.root, absolute),
    finish(files) {
      // Nested fixture runners may report files outside the tested checkout. They cannot vouch
      // for a declared repo file and are kept outside its execution inventory.
      observation.files = files.filter(row => safeRelative(row.file));
      observation.complete = true;
      observation.finishedAt = new Date().toISOString();
      atomicEvidenceWrite(file, observation);
    } };
}

export function fullEvidenceSteps() {
  return FULL_STEPS.map((id, index) => ({ id, program: FULL_COMMANDS[index][0], args: FULL_COMMANDS[index].slice(1),
    required: !id.startsWith("test:"), prerequisite: id.startsWith("test:") }));
}

export function releaseEvidenceSteps(gates = RELEASE_STEPS) {
  return gates.map(id => ({ id, program: "pnpm", args: [id], required: true, prerequisite: ["test:python", "test:e2e", "verify:db:live"].includes(id) }));
}

export function createGateEvidence({ root = process.cwd(), lane, steps, declared, env = process.env, output, now = Date.now, metadata = {} } = {}) {
  if (!Array.isArray(steps) || !steps.length || new Set(steps.map(step => step.id)).size !== steps.length) throw new Error("gate evidence requires unique nonempty steps");
  const before = captureGateCandidate(root, env);
  const runId = randomUUID();
  const common = git(root, ["rev-parse", "--git-common-dir"], env)?.trim();
  const resultPath = resolve(output ?? env.SERAI_GATE_RESULT ?? (common ? resolve(root, common, "serai-gate-evidence", `${runId}.json`) : (() => { throw new Error("set SERAI_GATE_RESULT outside a git checkout"); })()));
  const report = { schema: GATE_EVIDENCE_SCHEMA, runId, lane, startedAt: iso(now), finishedAt: null,
    candidate: { before, after: null }, metadata,
    parent: env.SERAI_GATE_PARENT_CONTEXT ? JSON.parse(env.SERAI_GATE_PARENT_CONTEXT) : null,
    declaration: declared ?? { available: true, sha256: null, files: [] },
    steps: steps.map(step => ({ ...step, state: "pending", startedAt: null, finishedAt: null, exitCode: null, signal: null, observations: [], observationErrors: [], childEvidence: null })),
    trust: "producer-reported; not authenticated GitHub check evidence", landingReady: false };
  const paths = new Map();
  const save = () => atomicEvidenceWrite(resultPath, report);
  const stepById = id => { const step = report.steps.find(value => value.id === id); if (!step) throw new Error(`unknown evidence step ${id}`); return step; };
  save();
  return { report, path: resultPath,
    start(id) {
      const step = stepById(id);
      if (step.state !== "pending") throw new Error(`evidence step ${id} already started`);
      step.state = "running"; step.startedAt = iso(now);
      const directory = resolve(`${resultPath}.observations`, runId, id.replace(/[^a-zA-Z0-9_-]/gu, "_"));
      mkdirSync(directory, { recursive: true });
      const context = { root: resolve(root), directory, runId, stepId: id, candidateKey: digest(before) };
      const childPath = resolve(directory, "child-gate.json");
      paths.set(id, { directory, context, childPath }); save();
      return { SERAI_GATE_TEST_CONTEXT: JSON.stringify(context), ...(lane === "verify:release" && id === "verify:full" ? {
        SERAI_GATE_RESULT: childPath, SERAI_GATE_PARENT_CONTEXT: JSON.stringify({ runId, stepId: id }),
      } : {}) };
    },
    finish(id, result) {
      const step = stepById(id);
      if (step.state !== "running") throw new Error(`evidence step ${id} is not running`);
      step.exitCode = Number.isInteger(result.status) ? result.status : null;
      step.signal = result.signal ?? null;
      step.state = result.signal || [130, 143].includes(result.status) ? "cancelled"
        : result.status === 2 && step.prerequisite ? "unavailable"
        : result.status === 0 && !result.error ? "passed" : "failed";
      step.finishedAt = iso(now);
      if (result.error) step.error = String(result.error.code ?? result.error.name ?? "spawn-error");
      const pathsForStep = paths.get(id);
      for (const name of readdirSync(pathsForStep.directory).filter(name => name.endsWith(".json") && name !== "child-gate.json")) {
        try {
          const observation = readEvidenceJson(resolve(pathsForStep.directory, name));
          if (observation.runId !== runId || observation.stepId !== id || observation.candidateKey !== pathsForStep.context.candidateKey) throw new Error("foreign or stale producer context");
          step.observations.push(observation);
        } catch (error) { step.observationErrors.push(`${name}: ${error.message}`); }
      }
      if (existsSync(pathsForStep.childPath)) {
        try { step.childEvidence = readEvidenceJson(pathsForStep.childPath); }
        catch (error) { step.observationErrors.push(`child evidence: ${error.message}`); }
      }
      save();
    },
    reuse(stamp) {
      for (const step of report.steps) {
        if (step.state !== "pending") throw new Error("reuse cannot overwrite executed evidence");
        step.state = "reused"; step.finishedAt = iso(now);
        step.reusedEvidence = { kind: "local-pass-stamp", ...stamp, executionInventory: "unavailable" };
      }
      save();
    },
    complete() { report.candidate.after = captureGateCandidate(root, env); report.finishedAt = iso(now); save(); return summarizeGateEvidence(report, { candidateSha: before.head, now: now() }); },
  };
}

function expectedSteps(report) {
  if (report.lane === "verify:full") return FULL_STEPS;
  if (report.lane === "verify:release") return RELEASE_STEPS;
  if (report.lane === "full-runner") return RUNNER_STEPS;
  if (report.lane === "verify:fast" && report.metadata?.tier === "full") return FAST_FULL_COMMANDS.map((_, index) => `command-${index + 1}`);
  return report.steps.map(step => step.id);
}

// Only this exact committed quality form is equivalent to the checkout quality command,
// and only for the captured clean HEAD/tree. All other command pins remain byte-exact.
function fastFullCommandMatches(report, step, index) {
  const actual = [step.program, ...(step.args ?? [])];
  if (digest(actual) === digest(FAST_FULL_COMMANDS[index])) {
    return index !== 0 || !Object.hasOwn(report.metadata ?? {}, "pushedEgressCommits");
  }
  if (index !== 0) return false;
  const before = report.candidate.before;
  const commits = report.metadata?.pushedEgressCommits;
  return before.clean === true && HASH.test(before.head ?? "") && !/^0+$/u.test(before.head)
    && HASH.test(before.tree ?? "") && !/^0+$/u.test(before.tree)
    && Array.isArray(commits) && commits.length === 1 && commits[0] === before.head
    && digest(actual) === digest(["node", "scripts/quality-fast.mjs", "--committed", "--commit", before.head]);
}

/** Reader recomputes the result; cached verdict/landingReady fields are never trusted. */
export function summarizeGateEvidence(report, { candidateSha, now = Date.now(), maxAgeMs = DEFAULT_MAX_AGE_MS } = {}) {
  const invalid = reason => ({ schema: GATE_EVIDENCE_SCHEMA, status: "INVALID", reasons: [reason], exactCandidateComplete: false, landingReady: false });
  if (!object(report) || report.schema !== GATE_EVIDENCE_SCHEMA || !["verify:full", "verify:release", "verify:fast", "runner-leg"].includes(report.lane)) return invalid("unrecognized gate evidence schema or lane");
  if (!HASH.test(candidateSha ?? "")) return invalid("an explicit exact candidate SHA is required");
  if (!Number.isFinite(now)) return invalid("invalid evidence clock");
  if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) return invalid("invalid evidence age limit");
  if (!object(report.candidate?.before) || !object(report.declaration) || !Array.isArray(report.declaration.files) || !Array.isArray(report.steps) || !report.steps.length) return invalid("missing candidate, declaration or step inventory");
  const started = Date.parse(report.startedAt);
  const ended = report.finishedAt === null ? null : Date.parse(report.finishedAt);
  if (!Number.isFinite(started) || started > now || now - started > maxAgeMs || (ended !== null && (!Number.isFinite(ended) || ended < started || ended > now))) return invalid("stale or invalid run timestamps");
  if (report.candidate.before.head !== candidateSha) return invalid("evidence belongs to a different candidate SHA");
  const ids = report.steps.map(step => step?.id);
  if (ids.some(id => typeof id !== "string" || !id) || new Set(ids).size !== ids.length) return invalid("duplicate or invalid step inventory");
  if (expectedSteps(report).length !== ids.length || expectedSteps(report).some((id, index) => ids[index] !== id)) return invalid("required lane inventory was omitted or changed");
  if (report.declaration.files.some(row => !object(row) || !safeRelative(row.file) || !["test-reporter", "command-only"].includes(row.observer)) || new Set(report.declaration.files.map(row => row.file)).size !== report.declaration.files.length) return invalid("invalid declared test inventory");
  const fixedFullInventory = report.lane === "verify:full" || report.lane === "verify:release" || (report.lane === "verify:fast" && report.metadata?.tier === "full");
  if (fixedFullInventory && report.declaration.available === true) {
    const source = report.declaration.registrySource;
    if (typeof source !== "string" || digest(source) !== report.declaration.sha256 || report.declaration.sha256 !== report.candidate.before.inputs?.["scripts/test-registry.json"]) return invalid("declaration is not bound to the captured candidate registry");
    let registry;
    try { registry = JSON.parse(source); } catch { return invalid("unreadable captured registry"); }
    if (registry.schemaVersion !== 1 || !object(registry.entries)) return invalid("invalid captured registry");
    const gates = report.lane === "verify:fast" ? ["standalone", "package", "fast"] : ["standalone", "package", "fast", "python", "e2e", ...(report.lane === "verify:release" ? ["db-live", "release"] : [])];
    const expected = Object.entries(registry.entries).filter(([file, gate]) => gates.includes(gate) && /(?:\.test\.[cm]?[jt]sx?|\.spec\.[cm]?[jt]sx?|(?:^|\/)test_[^/]+\.py|_test\.py)$/u.test(file))
      .map(([file, gate]) => ({ file, gate, observer: ["package", "standalone", "fast"].includes(gate) ? "test-reporter" : "command-only" })).sort((a, b) => a.file.localeCompare(b.file));
    if (expected.length === 0 || digest(expected) !== digest(report.declaration.files)) return invalid("declared test inventory was omitted or changed");
  }
  if (report.lane === "verify:fast" && report.metadata?.tier === "full" && report.steps.some((step, index) => !fastFullCommandMatches(report, step, index))) return invalid("verify:fast FULL command contract differs");
  if (report.lane === "verify:full" && report.steps.some((step, index) => digest([step.program, ...(step.args ?? [])]) !== digest(FULL_COMMANDS[index]))) return invalid("verify:full command contract differs");
  if (report.lane === "verify:release" && report.steps.some(step => step.program !== "pnpm" || digest(step.args) !== digest([step.id]))) return invalid("release command contract differs");
  const reasons = [];
  const observations = [];
  const children = [];
  const reused = [];
  const producerIds = new Set();
  for (const step of report.steps) {
    if (typeof step.required !== "boolean" || !["pending", "running", ...TERMINAL].includes(step.state) || !Array.isArray(step.observations) || !Array.isArray(step.observationErrors)) return invalid(`invalid step ${step.id}`);
    if (step.state === "passed" && (step.exitCode !== 0 || step.signal)) return invalid(`contradictory pass for ${step.id}`);
    if (step.state === "unavailable" && (step.exitCode !== 2 || !step.prerequisite)) return invalid(`invalid prerequisite result for ${step.id}`);
    if (step.state !== "pending" && step.state !== "reused" && (!Number.isFinite(Date.parse(step.startedAt)) || Date.parse(step.startedAt) < started)) return invalid(`invalid start time for ${step.id}`);
    if (TERMINAL.has(step.state) && (!Number.isFinite(Date.parse(step.finishedAt)) || Date.parse(step.finishedAt) < Date.parse(step.startedAt ?? report.startedAt) || (ended !== null && Date.parse(step.finishedAt) > ended))) return invalid(`invalid finish time for ${step.id}`);
    if (step.state === "reused") reused.push({ id: step.id, evidence: step.reusedEvidence });
    if (step.observationErrors.length) reasons.push(`${step.id}: invalid or unreadable producer reports`);
    if (report.lane === "verify:release" && step.id === "verify:full" && step.state === "passed" && !step.childEvidence) reasons.push("verify:full: nested full evidence is absent");
    if (step.childEvidence) {
      if (report.lane !== "verify:release" || step.id !== "verify:full" || step.childEvidence.lane !== "verify:full"
        || step.childEvidence.parent?.runId !== report.runId || step.childEvidence.parent?.stepId !== step.id
        || Date.parse(step.childEvidence.startedAt) < Date.parse(step.startedAt)
        || Date.parse(step.childEvidence.finishedAt) > Date.parse(step.finishedAt)) return invalid(`foreign or stale nested evidence for ${step.id}`);
      const child = summarizeGateEvidence(step.childEvidence, { candidateSha, now, maxAgeMs });
      if (child.status === "INVALID") reasons.push(`${step.id}: invalid nested evidence`);
      else {
        children.push(child); observations.push(...child.observedTestFiles);
        if (!child.exactCandidateComplete) reasons.push(`${step.id}: nested gate is ${child.status}, not complete current evidence`);
      }
    }
    for (const producer of step.observations) {
      if (!object(producer) || producer.schema !== TEST_EVIDENCE_SCHEMA || producer.runId !== report.runId || producer.stepId !== step.id || producer.candidateKey !== digest(report.candidate.before) || !producer.producerId || !Array.isArray(producer.files)) return invalid(`foreign or malformed producer report in ${step.id}`);
      if (producerIds.has(producer.producerId)) return invalid(`replayed producer ${producer.producerId}`);
      producerIds.add(producer.producerId);
      const producerStarted = Date.parse(producer.startedAt);
      const producerEnded = Date.parse(producer.finishedAt);
      if (!Number.isFinite(producerStarted) || producerStarted < Date.parse(step.startedAt) || producerStarted > now || (producer.finishedAt !== null && (!Number.isFinite(producerEnded) || producerEnded < producerStarted || producerEnded > Date.parse(step.finishedAt)))) return invalid(`stale or invalid producer timestamps in ${step.id}`);
      if (producer.complete !== true || !Number.isFinite(producerEnded)) { reasons.push(`${step.id}: interrupted test reporter`); continue; }
      if (new Set(producer.files.map(row => row?.file)).size !== producer.files.length) return invalid(`duplicate file in producer ${producer.producerId}`);
      for (const row of producer.files) {
        if (!safeRelative(row?.file) || !object(row.counts) || ["passed", "failed", "skipped", "todo"].some(key => !Number.isSafeInteger(row.counts[key]) || row.counts[key] < 0) || !["passed", "failed", "skipped", "todo", "empty"].includes(row.state)) return invalid(`invalid observed test file in ${step.id}`);
        const state = row.counts.failed > 0 ? "failed" : row.counts.passed > 0 ? "passed" : row.counts.skipped > 0 ? "skipped" : row.counts.todo > 0 ? "todo" : "empty";
        if (row.state !== state) return invalid(`test counts contradict state for ${row.file}`);
        observations.push({ ...row, stepId: step.id, runner: producer.runner, producerId: producer.producerId });
      }
    }
  }
  const required = report.steps.filter(step => step.required);
  // A supplied result cannot redefine optional/required membership for a fixed lane.
  const requiredIds = report.lane === "verify:full" ? FULL_STEPS.filter(id => !id.startsWith("test:"))
    : report.lane === "verify:release" ? RELEASE_STEPS : report.lane === "full-runner" ? RUNNER_STEPS
      : report.lane === "verify:fast" && report.metadata?.tier === "full" ? FAST_FULL_COMMANDS.map((_, index) => `command-${index + 1}`) : required.map(step => step.id);
  if (required.length !== requiredIds.length || requiredIds.some(id => !required.some(step => step.id === id))) return invalid("required lane membership was weakened");
  const requiredCommandsComplete = required.length > 0 && required.every(step => step.state === "passed");
  const allCommandsComplete = report.steps.every(step => step.state === "passed");
  const unavailable = report.steps.filter(step => step.state === "unavailable").map(step => ({ id: step.id, required: step.required, exitCode: 2 }));
  const byFile = new Map();
  for (const row of observations) { const values = byFile.get(row.file) ?? []; values.push(row); byFile.set(row.file, values); }
  const expected = report.declaration.files.filter(row => row.observer === "test-reporter");
  const missingTestFiles = expected.filter(row => !byFile.has(row.file)).map(row => row.file);
  const skippedTestFiles = expected.filter(row => byFile.has(row.file) && byFile.get(row.file).every(value => ["skipped", "todo", "empty"].includes(value.state))).map(row => row.file);
  const optionalSkippedTestFiles = skippedTestFiles.filter(file => TIMING_ONLY_FILES.has(file) && report.candidate.before.switches?.SERAI_RUN_WALL_CLOCK_BENCHMARKS !== "1");
  const requiredSkippedTestFiles = skippedTestFiles.filter(file => !optionalSkippedTestFiles.includes(file));
  const failedTestFiles = [...byFile].filter(([, values]) => values.some(row => row.state === "failed")).map(([file]) => file);
  const commandOnlyTestFiles = report.declaration.files.filter(row => row.observer === "command-only").map(row => row.file);
  const extraObservedTestFiles = [...byFile.keys()].filter(file => !expected.some(row => row.file === file));
  const testInventoryComplete = report.declaration.available === true && missingTestFiles.length === 0 && requiredSkippedTestFiles.length === 0 && failedTestFiles.length === 0 && reasons.length === 0;
  const after = report.candidate.after;
  const candidateStable = report.candidate.before.clean === true && object(after) && after.clean === true && after.head === candidateSha && digest(after) === digest(report.candidate.before);
  if (!candidateStable) reasons.push("candidate is dirty, changed or unfinished");
  if (report.declaration.available !== true) reasons.push("test registry inventory unavailable");
  if (missingTestFiles.length) reasons.push(`${missingTestFiles.length} expected test files have no observed reporter result`);
  if (requiredSkippedTestFiles.length) reasons.push(`${requiredSkippedTestFiles.length} required files executed no tests`);
  if (reused.length) reasons.push("reused local stamp has no current executed inventory");
  const feedbackOnly = report.lane === "verify:fast" && report.metadata?.tier !== "full";
  const cancelled = report.steps.some(step => step.state === "cancelled") || children.some(child => child.status === "CANCELLED");
  const failed = report.steps.some(step => step.state === "failed") || failedTestFiles.length > 0 || children.some(child => child.status === "FAILED");
  const exactCandidateComplete = ended !== null && candidateStable && allCommandsComplete && testInventoryComplete && !feedbackOnly && reused.length === 0
    && !cancelled && !failed && report.steps.every(step => ["passed", "unavailable"].includes(step.state)) && report.lane !== "runner-leg";
  const status = cancelled ? "CANCELLED" : failed ? "FAILED" : ended === null ? "RUNNING"
    : !requiredCommandsComplete || !testInventoryComplete || !candidateStable || unavailable.length > 0 || reused.length > 0 ? "INCOMPLETE" : feedbackOnly ? "FEEDBACK_ONLY" : "PASSED";
  return { schema: GATE_EVIDENCE_SCHEMA, runId: report.runId, lane: report.lane, candidateSha, status, reasons,
    requiredCommandsComplete, allCommandsComplete, testInventoryComplete, exactCandidateComplete,
    registeredTestFileObservationComplete: testInventoryComplete && commandOnlyTestFiles.length === 0,
    exhaustiveTestFileObservation: false,
    inventoryScope: "registered test-reporter files; additional observations are retained, not a claim of exhaustive discovery",
    observedTestFiles: observations, extraObservedTestFiles, missingTestFiles, skippedTestFiles, optionalSkippedTestFiles, failedTestFiles, commandOnlyTestFiles,
    unavailable, reused, children, landingReady: false,
    trust: "Producer reports and local stamps are unauthenticated. Require the repository workflow's completed FULL ready check for this exact SHA." };
}

export function readGateEvidence(file, options) {
  try { return summarizeGateEvidence(readEvidenceJson(file), options); }
  catch (error) { return { schema: GATE_EVIDENCE_SCHEMA, status: "INVALID", reasons: [error.message], exactCandidateComplete: false, landingReady: false }; }
}

// The workflow prints this before its unchanged fail-closed shell checks. A copied needs result
// is useful evidence of scheduling/cancellation, but its authenticity still belongs to GitHub.
export function summarizeFullReadyObservation(observation, { candidateSha } = {}) {
  const valid = object(observation) && observation.schema === "serai.full-ready-observation.v1"
    && HASH.test(candidateSha ?? "") && observation.candidateSha === candidateSha
    && object(observation.jobs) && Object.keys(observation.jobs).length === RUNNER_STEPS.length
    && RUNNER_STEPS.every(id => ["success", "failure", "cancelled", "skipped", ""].includes(observation.jobs[id]));
  const status = !valid ? "INVALID" : RUNNER_STEPS.every(id => observation.jobs[id] === "success") ? "PASSED"
    : RUNNER_STEPS.some(id => observation.jobs[id] === "cancelled") ? "CANCELLED"
      : RUNNER_STEPS.some(id => observation.jobs[id] === "failure") ? "FAILED" : "INCOMPLETE";
  return { status, candidateSha, jobResults: valid ? observation.jobs : null, landingReady: false,
    testFileInventory: "not present in needs; inspect package reporter artifacts and standalone evidence",
    trust: "Authenticate the FULL ready check and Actions workflow/run/head SHA through GitHub before landing." };
}

if (process.argv[1] && canonicalPath(process.argv[1]) === canonicalPath(fileURLToPath(import.meta.url))) {
  const [file, candidateSha] = process.argv.slice(2);
  const summary = readGateEvidence(file, { candidateSha });
  console.log(JSON.stringify(summary, null, 2));
  process.exitCode = summary.status === "PASSED" && summary.exactCandidateComplete ? 0 : summary.status === "FAILED" ? 1 : 2;
}
