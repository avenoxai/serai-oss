#!/usr/bin/env node
// Plans a FULL delta run: proof for a landing candidate built from the complete FULL run of an
// earlier candidate (the base) plus a rerun of everything the difference can change. Only a
// difference made entirely of modified package test files qualifies; anything else (source,
// config, helpers, fixtures, added, deleted or renamed files) needs a complete FULL.
//
// The rerun covers, per package: the modified test files, every test file that failed in the
// base run, and every ratchet/inventory/contract test (they read other files as data). Quality
// and standalone legs run in full in the delta workflow itself.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fullRequirements, fullPackageBuildRequirements, packageBuildErrors } from "./full-evidence.mjs";

export const PACKAGE_DIRECTORIES = Object.freeze({
  "packages/core": "@serai/core",
  "packages/bench": "@serai/bench",
  "apps/cli": "@serai/cli",
  "apps/mcp-server": "@serai/mcp-server",
  "apps/web": "@serai/web"
});
// Path segments are restricted to plain characters: the planned files reach a shell command line.
const TEST_FILE = /^(packages\/core|packages\/bench|apps\/cli|apps\/mcp-server|apps\/web)\/(test\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.test\.(?:ts|mts|tsx))$/u;
// The same families the pre-push ratchet run selects by name: tests that read other files.
export const RATCHET_TEST = /(import-graph|bundle|ratchet|contract-drift|inventory|pins|boot|budget|ceiling|catalog|registry)/u;
// Tests that read other test files by content (spawn-suite-timeouts scans every CLI test,
// perf-timing-evidence reads the hook perf tests): they name a test file or pattern, read the
// registry, or list a test directory. A changed test file can turn them red without changing them.
export const TEST_READER = /\.test\\?\.(?:ts|mts|tsx|js|mjs)|\\\.test\\\.|test-registry|\*\*\/\*\.test|readdirSync\([^)]*test/u;
// Files per delta job, from FULL's per-file cost (core ~2 s a file, CLI ~17 s): each job pays its
// own install and build, so fast packages take large parts and the CLI small ones.
export const DELTA_CHUNKS = Object.freeze({ "packages/core": 120, "packages/bench": 60, "apps/cli": 20, "apps/mcp-server": 40, "apps/web": 60 });
const BASE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const SHA = /^[0-9a-f]{40}$/u;
const PACKAGE_JOB = /^(@serai\/[a-z-]+) (\d+)\/(\d+)$/u;

/** Classify `git diff --name-status --no-renames` lines. Returns the test files per package or a refusal. */
export function classifyDifference(nameStatus) {
  const refusals = [];
  const changed = new Map();
  const lines = nameStatus.split("\n").filter(line => line.trim());
  if (!lines.length) refusals.push("the candidate does not differ from the base");
  for (const line of lines) {
    const [status, path, ...rest] = line.split("\t");
    if (rest.length || !path) { refusals.push(`unreadable difference line: ${line}`); continue; }
    if (status !== "M") { refusals.push(`${path}: status ${status}; only modified test files qualify`); continue; }
    const match = TEST_FILE.exec(path);
    if (!match) { refusals.push(`${path}: not a package test file`); continue; }
    const files = changed.get(match[1]) ?? [];
    files.push(match[2]);
    changed.set(match[1], files);
  }
  return { ok: refusals.length === 0, refusals, changed };
}

/** Repo-relative test file paths that a vitest JSON report lists as failed, or a refusal. */
export function failedTestFiles(report, { exitCode, durations }) {
  if (exitCode === 0) return { ok: true, files: [] };
  // Vitest exits 1 for failed tests. Anything else (124 from the silence watchdog, a signal) left
  // tests unreported; an unhandled error is not attributed to the file that leaked it.
  if (exitCode !== 1) return { ok: false, reason: `the failing leg exited ${exitCode}, not with failed tests` };
  if (!durations || durations.unhandledErrors !== 0) return { ok: false, reason: "the failing leg had unhandled errors or no durations report" };
  if (!report || !Array.isArray(report.testResults)) return { ok: false, reason: "the failing leg left no readable test report" };
  const files = new Set();
  for (const result of report.testResults) {
    const failed = result.status === "failed" || (result.assertionResults ?? []).some(test => test.status === "failed");
    if (!failed) continue;
    const match = /(?:^|\/)((?:packages|apps)\/[^/]+\/test\/.+)$/u.exec(String(result.name ?? ""));
    if (!match) return { ok: false, reason: `a failed result names no package test file: ${result.name}` };
    files.add(match[1]);
  }
  // A non-zero exit with no failed file is an unhandled error, a crash or a build failure.
  if (!files.size) return { ok: false, reason: "the leg failed without a failed test file (unhandled error or setup failure)" };
  return { ok: true, files: [...files].sort() };
}

/** The rerun matrix: one row per package with at least one file. */
export function deltaMatrix({ changed, failed, ratchets, chunks = DELTA_CHUNKS }) {
  const rows = [];
  for (const [directory, name] of Object.entries(PACKAGE_DIRECTORIES)) {
    const files = new Set([...(changed.get(directory) ?? []), ...(ratchets.get(directory) ?? [])]);
    for (const path of failed) if (path.startsWith(`${directory}/`)) files.add(path.slice(directory.length + 1));
    const sorted = [...files].sort();
    const chunk = chunks[directory];
    const parts = Math.ceil(sorted.length / chunk);
    for (let index = 0; index < parts; index += 1) {
      rows.push({ package: name, directory, part: `${index + 1}/${parts}`, files: sorted.slice(index * chunk, (index + 1) * chunk).join(" ") });
    }
  }
  return rows;
}

function listRatchetTests(root) {
  const ratchets = new Map();
  for (const directory of Object.keys(PACKAGE_DIRECTORIES)) {
    const found = [];
    const walk = (dir) => {
      if (!existsSync(dir)) return;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) { if (entry.name !== "node_modules") walk(path); continue; }
        const rel = relative(join(root, directory), path).split("\\").join("/");
        if (!/\.test\.(?:ts|mts|tsx)$/u.test(entry.name) || !TEST_FILE.test(`${directory}/${rel}`)) continue;
        if (RATCHET_TEST.test(rel) || TEST_READER.test(readFileSync(path, "utf8"))) found.push(rel);
      }
    };
    walk(join(root, directory, "test"));
    ratchets.set(directory, found.sort());
  }
  return ratchets;
}

/** Files at `head` that name a changed test file in an import specifier. A leaf test file has none. */
export function changedFileImporters(root, head, paths) {
  const found = [];
  for (const path of paths) {
    const stem = path.split("/").pop().replace(/\.(?:ts|mts|tsx)$/u, "");
    // An import specifier, not a data reference such as a registry key or a cost-hint table.
    const pattern = `(from[[:space:]]+|import[[:space:]]*\\(?[[:space:]]*|require[[:space:]]*\\([[:space:]]*)["'][^"']*${stem.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(\\.(js|ts|mjs|mts|tsx))?["']`;
    let output = "";
    try {
      output = execFileSync("git", ["grep", "-l", "-E", pattern, head, "--", "*.ts", "*.tsx", "*.mts", "*.mjs", "*.js", "*.cjs"], { cwd: root, encoding: "utf8" });
    } catch (error) {
      if (error?.status !== 1) throw error;
    }
    for (const line of output.split("\n").filter(Boolean)) {
      const file = line.slice(head.length + 1);
      if (file !== path) found.push(`${file} names ${path}`);
    }
  }
  return found.sort();
}

async function api(path, token, { binary = false } = {}) {
  const response = await fetch(`https://api.github.com${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
    redirect: "follow"
  });
  if (!response.ok) throw new Error(`GitHub API ${path}: HTTP ${response.status}`);
  return binary ? Buffer.from(await response.arrayBuffer()) : response.json();
}

function historicalReportErrors(report, packageName, shard, expected) {
  const evidence = report.evidence;
  const before = evidence?.candidate?.before;
  const after = evidence?.candidate?.after;
  const metadata = evidence?.metadata;
  const actions = metadata?.actions;
  const directory = Object.entries(PACKAGE_DIRECTORIES).find(([, name]) => name === packageName)?.[0];
  const step = evidence?.steps?.[0];
  const started = Date.parse(evidence?.startedAt);
  const finished = Date.parse(evidence?.finishedAt);
  if (evidence?.schema !== "serai.gate-evidence.v1" || evidence?.lane !== "runner-leg"
    || typeof evidence.runId !== "string" || !evidence.runId
    || !Number.isFinite(started) || !Number.isFinite(finished) || finished < started
    || before?.head !== expected.candidateSha || after?.head !== expected.candidateSha
    || before?.tree !== expected.tree || after?.tree !== expected.tree
    || before?.clean !== true || after?.clean !== true || JSON.stringify(before) !== JSON.stringify(after)
    || metadata?.kind !== "package" || metadata.package !== packageName || metadata.shard !== shard || metadata.directory !== directory
    || actions?.runId !== expected.runId || actions.attempt !== expected.attempt || actions.workflowRef !== expected.workflowRef
    || evidence.steps?.length !== 1 || step?.id !== "tests" || step.required !== true
    || step.exitCode !== report.exitCode || step.signal !== null
    || step.state !== (report.exitCode === 0 ? "passed" : "failed")) {
    return [`${packageName} ${shard}: missing, unstable or foreign historical gate evidence`];
  }
  return [];
}

/** Match each latest-attempt package job to its own report. Reuse additionally requires the
 * complete historical workflow inventory and each producer's exact run/candidate envelope. */
export function matchLegReports(jobs, reports, packageBuilds, historical) {
  const errors = [];
  const failed = new Set();
  const failingLegs = [];
  const producerRuns = new Set();
  if (historical) {
    const expected = historical.requirements?.filter(job => PACKAGE_JOB.test(job.name)) ?? [];
    if (!expected.length || !SHA.test(historical.candidateSha ?? "") || !SHA.test(historical.tree ?? "")
      || !/^[1-9]\d*$/u.test(historical.runId ?? "") || !/^[1-9]\d*$/u.test(historical.attempt ?? "")
      || typeof historical.workflowRef !== "string" || !historical.workflowRef.includes("/.github/workflows/full.yml@refs/heads/land/")) {
      errors.push("complete historical workflow and exact FULL identity are required");
    }
    for (const job of expected) {
      if (jobs.filter(actual => actual.name === job.name).length !== 1) errors.push(`${job.name}: expected exactly one historical package job`);
    }
    for (const job of jobs) {
      if (!expected.some(value => value.name === job.name)) errors.push(`${job.name}: unexpected historical package job`);
      if (job.status !== "completed" || !["success", "failure"].includes(job.conclusion)
        || String(job.run_attempt) !== historical.attempt) errors.push(`${job.name}: incomplete or foreign FULL attempt`);
    }
    if (errors.length) return { ok: false, errors, failed: [], failingLegs: [] };
  }
  for (const job of jobs) {
    const match = PACKAGE_JOB.exec(job.name);
    if (!match) { errors.push(`${job.name}: invalid package job`); continue; }
    const [, packageName, index, total] = match;
    const buildErrors = packageBuildErrors(job, packageName, packageBuilds);
    if (buildErrors.length) { errors.push(...buildErrors); continue; }
    const shard = `${index}/${total}`;
    const matches = reports.filter(report => report.package === packageName && report.shard === shard && report.attempt === String(job.run_attempt));
    if (matches.length !== 1) { errors.push(`${job.name}: expected one report from attempt ${job.run_attempt}, found ${matches.length}`); continue; }
    const report = matches[0];
    if (historical) {
      const identityErrors = historicalReportErrors(report, packageName, shard, historical);
      if (identityErrors.length) { errors.push(...identityErrors); continue; }
      if (producerRuns.has(report.evidence.runId)) { errors.push(`${job.name}: duplicate historical gate producer`); continue; }
      producerRuns.add(report.evidence.runId);
    }
    if ((report.exitCode === 0) !== (job.conclusion === "success")) { errors.push(`${job.name}: job ${job.conclusion} but its report exited ${report.exitCode}`); continue; }
    const result = failedTestFiles(report.tests, { exitCode: report.exitCode, durations: report.durations });
    if (!result.ok) { errors.push(`${job.name}: ${result.reason}`); continue; }
    if (report.exitCode !== 0) failingLegs.push(job.name);
    for (const file of result.files) failed.add(file);
  }
  return { ok: errors.length === 0, errors, failed: [...failed].sort(), failingLegs: failingLegs.sort() };
}

async function fullRunsFor(repo, sha, token) {
  const runs = await api(`/repos/${repo}/actions/workflows/full.yml/runs?head_sha=${sha}&per_page=50`, token);
  return (runs.workflow_runs ?? []).filter(run => run.head_sha === sha);
}

async function baseFailures({ root, repo, base, token, workDirectory, now }) {
  // Historical FULL runs may require both builds. Derive from that base's workflow,
  // never use the candidate's newly deduplicated requirements to excuse a base failure.
  const baseWorkflow = execFileSync("git", ["show", `${base}:.github/workflows/full.yml`], { cwd: root, encoding: "utf8" });
  const requirements = fullRequirements(baseWorkflow);
  const packageBuilds = fullPackageBuildRequirements(requirements);
  const run = (await fullRunsFor(repo, base, token))
    .filter(candidate => candidate.event === "push" && candidate.status === "completed" && /^land\/.+/u.test(candidate.head_branch ?? ""))
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
  if (!run) throw new Error(`no completed FULL push run on a land branch for the base ${base}`);
  if (now - Date.parse(run.created_at) > BASE_MAX_AGE_MS) throw new Error(`the base FULL run ${run.id} is older than seven days`);
  // filter=latest returns the newest attempt's jobs. After "re-run failed jobs" GitHub reports the
  // carried-over jobs with the new attempt number while their only reports carry the earlier one,
  // so such a base fails the per-attempt match below and needs a fresh complete FULL.
  const jobs = (await api(`/repos/${repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`, token)).jobs ?? [];
  const packageJobs = jobs.filter(job => PACKAGE_JOB.test(job.name));
  if (!packageJobs.length) throw new Error(`base run ${run.id} has no package legs`);
  for (const job of packageJobs) {
    if (job.status !== "completed" || !["success", "failure"].includes(job.conclusion)) {
      throw new Error(`base run ${run.id}: ${job.name} ended ${job.conclusion ?? job.status}; its tests are unknown`);
    }
  }
  // The artifact list holds every attempt's reports under the same names; each carries its attempt.
  const artifacts = (await api(`/repos/${repo}/actions/runs/${run.id}/artifacts?per_page=100`, token)).artifacts ?? [];
  const reports = [];
  for (const artifact of artifacts.filter(item => /^full-package-\d+$/u.test(item.name))) {
    if (artifact.expired) throw new Error(`base run ${run.id}: artifact ${artifact.name} expired`);
    const zip = join(workDirectory, `${artifact.id}.zip`);
    const directory = join(workDirectory, String(artifact.id));
    writeFileSync(zip, await api(`/repos/${repo}/actions/artifacts/${artifact.id}/zip`, token, { binary: true }));
    mkdirSync(directory, { recursive: true });
    execFileSync("unzip", ["-o", "-q", zip, "-d", directory]);
    const read = name => existsSync(join(directory, name)) ? JSON.parse(readFileSync(join(directory, name), "utf8")) : undefined;
    const evidence = read("evidence.json");
    const metadata = evidence?.metadata ?? {};
    const exitText = existsSync(join(directory, "exit-code.txt")) ? readFileSync(join(directory, "exit-code.txt"), "utf8").trim() : "";
    reports.push({
      package: metadata.package, shard: metadata.shard, attempt: String(metadata.actions?.attempt ?? ""),
      exitCode: /^\d+$/u.test(exitText) ? Number(exitText) : Number.NaN,
      tests: read("tests.json"), durations: read("tests-durations.json"), evidence
    });
  }
  const matched = matchLegReports(packageJobs, reports, packageBuilds, {
    requirements, candidateSha: base,
    tree: execFileSync("git", ["rev-parse", `${base}^{tree}`], { cwd: root, encoding: "utf8" }).trim(),
    runId: String(run.id), attempt: String(run.run_attempt),
    workflowRef: `${repo}/.github/workflows/full.yml@refs/heads/${run.head_branch}`
  });
  if (!matched.ok) throw new Error(`base run ${run.id}:\n- ${matched.errors.join("\n- ")}`);
  return { runId: run.id, failed: matched.failed, failingJobs: matched.failingLegs };
}

async function main() {
  const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const base = process.env.DELTA_BASE_SHA ?? "";
  const head = process.env.DELTA_HEAD_SHA ?? "";
  const repo = process.env.GITHUB_REPOSITORY ?? "";
  const token = process.env.GITHUB_TOKEN ?? "";
  if (!SHA.test(base) || !SHA.test(head)) throw new Error("DELTA_BASE_SHA and DELTA_HEAD_SHA must be full 40-character SHAs");
  if (base === head) throw new Error("the base and the candidate are the same commit; run FULL on it instead");
  if (!/^[\w.-]+\/[\w.-]+$/u.test(repo) || !token) throw new Error("GITHUB_REPOSITORY and GITHUB_TOKEN are required");
  if (!/^refs\/heads\/land-delta\/.+/u.test(process.env.GITHUB_REF ?? "")) throw new Error("FULL delta runs only on a land-delta/** branch");
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", base, head], { cwd: root, stdio: "ignore" });
  } catch {
    throw new Error(`the base ${base} is not an ancestor of the candidate ${head}`);
  }
  const difference = classifyDifference(execFileSync("git", ["diff", "--name-status", "--no-renames", base, head], { cwd: root, encoding: "utf8" }));
  if (!difference.ok) throw new Error(`the difference needs a complete FULL:\n- ${difference.refusals.join("\n- ")}`);
  const importers = changedFileImporters(root, head, [...difference.changed.entries()].flatMap(([directory, files]) => files.map(file => `${directory}/${file}`)));
  if (importers.length) throw new Error(`a changed test file is imported by another file, so its change can reach other tests:\n- ${importers.join("\n- ")}`);
  // The base must be the nearest FULL-run candidate, and the candidate itself must have no FULL
  // run: a FULL run on it (or between) has already judged code the delta would otherwise re-judge.
  const between = execFileSync("git", ["rev-list", `${base}..${head}`], { cwd: root, encoding: "utf8" }).split("\n").filter(Boolean);
  if (between.length > 30) throw new Error(`${between.length} commits since the base; a test-only repair needs a complete FULL past 30`);
  for (const sha of between) {
    if ((await fullRunsFor(repo, sha, token)).length) throw new Error(`${sha} already has a FULL run; use it as the base, or repair what it found`);
  }
  const workDirectory = join(process.env.RUNNER_TEMP ?? root, "full-delta-base");
  mkdirSync(workDirectory, { recursive: true });
  const baseRun = await baseFailures({ root, repo, base, token, workDirectory, now: Date.now() });
  const matrix = deltaMatrix({ changed: difference.changed, failed: baseRun.failed, ratchets: listRatchetTests(root) });
  const plan = {
    schema: "serai.full-delta-plan.v1", base, candidate: head, baseRunId: baseRun.runId,
    baseFailedLegs: baseRun.failingJobs, baseFailedFiles: baseRun.failed,
    changedFiles: [...difference.changed.entries()].flatMap(([directory, files]) => files.map(file => `${directory}/${file}`)),
    matrix
  };
  console.log(JSON.stringify(plan, null, 2));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `matrix=${JSON.stringify(matrix)}\nbase_run_id=${baseRun.runId}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(`FULL delta refused: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
