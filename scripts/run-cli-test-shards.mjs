#!/usr/bin/env node
// The package-wide @serai/cli test leg, sharded at the gate fork cap.
//
// Package-wide runs spread files over parallel `vitest run <files> --maxWorkers=1` children.
// Explicit worker counts (including FULL's --maxWorkers=2) use one vitest process whose isolated
// forks may run files concurrently. Every CLI test file gets a private HOME and temp directory
// (apps/cli/test/setup-env.ts); rebuilding and artifact-tampering tests own copied workspaces.
//
// scripts/run-package-tests.mjs execs this script in place of `pnpm exec vitest run` for a
// package-wide @serai/cli run (see cliShardableArgs). The runner's lock (taken once), lock
// marker, PTY wrapper, signal forwarding and silence watchdog therefore wrap the whole sharded
// run exactly as they wrapped the single vitest process. SERAI_CLI_TEST_SHARDS=1 selects one
// vitest process; package-wide runs without an explicit worker count still use the gate fork
// environment cap. For serial files, use VITEST_MAX_FORKS=1 VITEST_MIN_FORKS=1 with --maxWorkers=1.
//
// 1. The file set is vitest's own: `vitest list --filesOnly --json=<file>` from the package, never
//    a hand glob. The shards' union is checked against it before anything runs.
// 2. test/cli-bundle.test.ts remains a separate first build/provenance leg. Its rebuilds and
//    tampering use an owned fixture, so the checkout's dependency closure must be built explicitly
//    before the suite; this leg does not prepare shared dist for the remaining files.
// 3. The remaining files are spread by partitionCliTests (scripts/cli-test-partition.mjs) over
//    N = fullTierForkCap(env).maxForks parallel `pnpm exec vitest run <files> --maxWorkers=1
//    --passWithNoTests=false` children. VITEST_MAX_FORKS is the budget of the WHOLE run, so it is
//    spent as N shards and removed from each shard's env (vitest lets it override --maxWorkers).
// 4. Every shard is awaited — a red shard never cancels the others — and each one prints a
//    summary line. The exit status is the first non-zero leg status in leg order (bundle, then
//    shard 1..N). A shard that prints nothing for SERAI_TEST_SILENCE_MS is killed (status 124).
//    SIGINT/SIGTERM reach every running shard and exit 130/143.
// 5. A caller --outputFile is rewritten per leg with the suffix .shard-<i> (0 = the bundle leg).
import { spawn, spawnSync } from "./lib/portable-spawn.mjs";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { CLI_TEST_COST_SECONDS, partitionCliTests } from "./cli-test-partition.mjs";
import { fullTierForkCap } from "./gate-fork-cap.mjs";
import { testReporterArgs } from "./gate-evidence.mjs";

export const CLI_BUNDLE_TEST = "test/cli-bundle.test.ts";
// Positionals that the package runner already treats as "the whole suite".
export const PACKAGE_WIDE_SELECTORS = Object.freeze(["test", "test/", "."]);
// The only flags a sharded run forwards. Anything else (a worker count, --shard, a test-name
// filter, coverage, a space-separated value...) could change what runs or how, so the runner
// keeps the single-process path for it rather than guessing what sharding would do to it.
const SHARD_SAFE_FLAGS = Object.freeze([
  /^--reporter=[^=\s]+$/u,
  /^--outputFile(?:\.[A-Za-z0-9_-]+)?=.+$/u,
  /^--silent(?:=(?:true|false|passed-only))?$/u,
]);
const SHARD_ARGS = Object.freeze(["--maxWorkers=1", "--passWithNoTests=false"]);
const DEFAULT_SILENCE_MS = 10 * 60_000;

export function cliShardableArgs(args) {
  return args.every(arg => PACKAGE_WIDE_SELECTORS.includes(arg) || SHARD_SAFE_FLAGS.some(pattern => pattern.test(arg)));
}

// Vitest treats a positional as a case-insensitive SUBSTRING filter of the package-relative path,
// so a shard naming test/a.test.ts would also run test/x/test/a.test.ts. Refuse such a set rather
// than run a file twice.
export function shardFilterCollisions(files) {
  const lower = files.map(file => file.toLowerCase());
  const collisions = [];
  lower.forEach((filter, i) => lower.forEach((other, j) => {
    if (i !== j && other.includes(filter)) collisions.push([files[i], files[j]]);
  }));
  return collisions;
}

export function planCliShards(files, count) {
  if (!Array.isArray(files) || !files.length) throw new Error("cli shards: vitest listed no CLI test files");
  const duplicates = files.filter((file, index) => files.indexOf(file) !== index);
  if (duplicates.length) throw new Error(`cli shards: vitest listed ${duplicates[0]} more than once`);
  const outside = files.find(file => isAbsolute(file) || file.startsWith("../") || file.startsWith(`..${sep}`));
  if (outside) throw new Error(`cli shards: listed file ${outside} is outside the package`);
  const collisions = shardFilterCollisions(files);
  if (collisions.length) {
    const [filter, other] = collisions[0];
    throw new Error(`cli shards: the filter ${filter} would also select ${other}; run with SERAI_CLI_TEST_SHARDS=1`);
  }
  if (!Number.isInteger(count) || count < 1) throw new Error("cli shards: invalid shard count");
  const bundle = files.includes(CLI_BUNDLE_TEST) ? [CLI_BUNDLE_TEST] : [];
  const rest = files.filter(file => file !== CLI_BUNDLE_TEST);
  const shards = rest.length ? partitionCliTests(rest, count) : [];
  const planned = [...bundle, ...shards.flat()];
  if (planned.length !== files.length || [...planned].sort().join("\n") !== [...files].sort().join("\n")) {
    throw new Error("cli shards: the shard union does not equal the listed file set");
  }
  return { bundle, shards };
}

export function shardOutputArgs(flags, index) {
  return flags.map(flag => flag.replace(/^(--outputFile(?:\.[A-Za-z0-9_-]+)?=)(.+)$/u, (_, key, path) => `${key}${path}.shard-${index}`));
}

export function shardCost(files) {
  return files.reduce((sum, file) => sum + (CLI_TEST_COST_SECONDS[file] ?? 1), 0);
}

export function silenceBudget(env = process.env) {
  const raw = env.SERAI_TEST_SILENCE_MS;
  const value = raw === undefined ? DEFAULT_SILENCE_MS : Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error("cli shards: SERAI_TEST_SILENCE_MS must be a positive integer");
  return value;
}

export function shardEnvironment(env) {
  const { VITEST_MAX_FORKS: _max, VITEST_MIN_FORKS: _min, ...rest } = env;
  return rest;
}

// The same tree walk as scripts/run-package-tests.mjs: pnpm exec does not forward every signal
// to vitest, so a signal goes to each descendant, deepest first.
function descendants(pid) {
  if (process.platform === "win32") return [];
  const ps = spawnSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8" });
  if (ps.status !== 0) return [];
  const children = new Map();
  for (const line of ps.stdout.split("\n")) {
    const [child, parent] = line.trim().split(/\s+/u).map(Number);
    if (!Number.isInteger(child) || !Number.isInteger(parent)) continue;
    children.set(parent, [...(children.get(parent) ?? []), child]);
  }
  const found = [];
  const visit = parent => { for (const child of children.get(parent) ?? []) { visit(child); found.push(child); } };
  visit(pid);
  return found;
}

function signalTree(pid, signal) {
  if (process.platform === "win32" && signal === "SIGKILL") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
    return;
  }
  for (const target of [...descendants(pid), pid]) {
    try { process.kill(target, signal); } catch (error) { if (error.code !== "ESRCH") throw error; }
  }
}

function packageRelative(cwd, file) {
  const roots = [cwd];
  try { roots.push(realpathSync(cwd)); } catch { /* the listed path decides */ }
  let candidate = file;
  try { candidate = realpathSync(file); } catch { /* keep the listed path */ }
  for (const root of roots) {
    for (const path of [file, candidate]) {
      const rel = relative(root, path);
      if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return rel.split(sep).join("/");
    }
  }
  return file;
}

export function listCliTestFiles({ cwd = process.cwd(), env = process.env } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "serai-cli-shards-"));
  const output = join(dir, "files.json");
  try {
    const listed = spawnSync("pnpm", ["exec", "vitest", "list", "--filesOnly", `--json=${output}`], {
      cwd, env: shardEnvironment(env), encoding: "utf8",
    });
    if (listed.error) throw new Error(`cli shards: vitest list failed to start: ${listed.error.message}`);
    if (listed.status !== 0 || !existsSync(output)) {
      const detail = `${listed.stdout ?? ""}${listed.stderr ?? ""}`.trim();
      throw new Error(`cli shards: vitest list exited ${listed.status ?? listed.signal}${detail ? `\n${detail}` : ""}`);
    }
    const entries = JSON.parse(readFileSync(output, "utf8"));
    if (!Array.isArray(entries) || entries.some(entry => typeof entry?.file !== "string")) {
      throw new Error("cli shards: vitest list --json returned an unexpected shape");
    }
    return entries.map(entry => packageRelative(cwd, entry.file));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function prefixed(stream, target, prefix, onOutput) {
  let pending = "";
  stream.on("data", chunk => {
    onOutput();
    const text = pending + chunk.toString();
    const lines = text.split("\n");
    pending = lines.pop();
    if (lines.length) target.write(lines.map(line => `${prefix}${line}\n`).join(""));
  });
  return () => { if (pending) target.write(`${prefix}${pending}\n`); pending = ""; };
}

function runLeg(leg, { cwd, env, silenceMs, stdout, stderr, state, log }) {
  return new Promise(resolveLeg => {
    const started = performance.now();
    const child = spawn("pnpm", ["exec", "vitest", "run", ...testReporterArgs([...leg.files, ...SHARD_ARGS, ...leg.flags], env, cwd)], {
      cwd, env, stdio: ["ignore", "pipe", "pipe"],
    });
    state.running.add(child);
    let last = Date.now();
    let silent = false;
    const touch = () => { last = Date.now(); };
    const flushOut = prefixed(child.stdout, stdout, `[${leg.label}] `, touch);
    const flushErr = prefixed(child.stderr, stderr, `[${leg.label}] `, touch);
    const watchdog = setInterval(() => {
      if (!silent && Date.now() - last >= silenceMs) {
        silent = true;
        log(`cli shards: ${leg.label} printed nothing for ${silenceMs}ms; killing the stalled shard`);
        signalTree(child.pid, "SIGKILL");
      }
    }, Math.min(1000, silenceMs));
    let settled = false;
    const finish = status => {
      if (settled) return;
      settled = true;
      clearInterval(watchdog);
      state.running.delete(child);
      flushOut();
      flushErr();
      const seconds = ((performance.now() - started) / 1000).toFixed(1);
      log(`cli shards: ${leg.label} — ${leg.files.length} files (cost hint ${shardCost(leg.files)}s) exit ${status} in ${seconds}s`);
      resolveLeg(status);
    };
    child.once("error", error => { log(`cli shards: ${leg.label} failed to start: ${error.message}`); finish(1); });
    child.once("close", (code, signal) => finish(silent ? 124 : code ?? (signal ? 1 : 0)));
  });
}

export async function runCliShards({ cwd = process.cwd(), args = [], env = process.env, stdout = process.stdout, stderr = process.stderr } = {}) {
  const log = line => stdout.write(`${line}\n`);
  if (!cliShardableArgs(args)) {
    stderr.write(`cli shards: unsupported arguments for a sharded run (${args.join(" ")}); use SERAI_CLI_TEST_SHARDS=1\n`);
    return 2;
  }
  const flags = args.filter(arg => !PACKAGE_WIDE_SELECTORS.includes(arg));
  const started = performance.now();
  const silenceMs = silenceBudget(env);
  const count = fullTierForkCap(env).maxForks;
  const files = listCliTestFiles({ cwd, env });
  const plan = planCliShards(files, count);
  const childEnv = shardEnvironment(env);
  log(`cli shards: ${files.length} files from vitest list; ${plan.bundle.length ? `${CLI_BUNDLE_TEST} alone first, then ` : ""}${plan.shards.length} parallel shards (VITEST_MAX_FORKS=${count}, --maxWorkers=1 each); SERAI_CLI_TEST_SHARDS=1 runs one process`);
  const state = { running: new Set(), interrupted: null };
  const onSignal = signal => {
    if (state.interrupted) return;
    state.interrupted = signal;
    for (const child of state.running) signalTree(child.pid, signal);
    const force = setTimeout(() => { for (const child of state.running) signalTree(child.pid, "SIGKILL"); }, 5000);
    force.unref();
  };
  const onInt = () => onSignal("SIGINT");
  const onTerm = () => onSignal("SIGTERM");
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  const context = { cwd, env: childEnv, silenceMs, stdout, stderr, state, log };
  const statuses = [];
  try {
    if (plan.bundle.length) statuses.push(await runLeg({ label: "cli bundle", files: plan.bundle, flags: shardOutputArgs(flags, 0) }, context));
    if (!state.interrupted) {
      statuses.push(...await Promise.all(plan.shards.map((selection, index) => runLeg({
        label: `cli shard ${index + 1}/${plan.shards.length}`, files: selection, flags: shardOutputArgs(flags, index + 1),
      }, context))));
    }
  } finally {
    process.removeListener("SIGINT", onInt);
    process.removeListener("SIGTERM", onTerm);
  }
  const status = state.interrupted === "SIGINT" ? 130 : state.interrupted === "SIGTERM" ? 143 : statuses.find(code => code !== 0) ?? 0;
  log(`cli shards: ${statuses.length} legs finished in ${((performance.now() - started) / 1000).toFixed(1)}s — exit ${status}`);
  return status;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    if (args[0] === "--") args.shift();
    process.exitCode = await runCliShards({ args });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
