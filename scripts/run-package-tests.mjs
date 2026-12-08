#!/usr/bin/env node
import { spawn, spawnSync } from "./lib/portable-spawn.mjs";
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fullTierForkCap } from "./gate-fork-cap.mjs";
import { cliShardableArgs } from "./run-cli-test-shards.mjs";
import { testReporterArgs } from "./gate-evidence.mjs";

const args = process.argv.slice(2);
if (args[0] === "--") args.shift();
// Keep Vitest's arguments byte-for-byte intact, but distinguish option values from file filters
// when deciding whether this invocation needs the package-wide lock. Unknown options are
// conservative: their following words remain ambiguous and therefore cannot disable the lock.
const VITEST_VALUE_OPTIONS = new Set([
  "--bail", "--browser", "--config", "--diff", "--dir", "--environment", "--exclude", "--hookTimeout", "--maxWorkers",
  "--minWorkers", "--mode", "--outputFile", "--pool", "--poolOptions", "--project", "--reporter",
  "--retry", "--root", "--sequence", "--setupFiles", "--shard", "--testNamePattern", "--testTimeout",
  "--workspace", "-c", "-t",
]);
const VITEST_BOOLEAN_OPTIONS = new Set([
  "--allowOnly", "--clearScreen", "--color", "--coverage", "--dangerouslyIgnoreUnhandledErrors", "--dom",
  "--expandSnapshotDiff", "--fileParallelism", "--globals", "--hideSkippedTests", "--isolate",
  "--logHeapUsage", "--open", "--passWithNoTests", "--run", "--typecheck", "--ui", "--update", "--watch",
]);
function testTargets(argv) {
  const targets = [];
  let ambiguous = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") return [...targets, ...argv.slice(index + 1)];
    if (!arg.startsWith("-")) {
      if (!ambiguous) targets.push(arg);
      continue;
    }
    const option = arg.split("=", 1)[0];
    if (arg.includes("=")) continue;
    if (VITEST_BOOLEAN_OPTIONS.has(option)) {
      // Vitest accepts an optional boolean literal, but a file after a boolean
      // flag stays positional. Never swallow that genuine target.
      if (argv[index + 1] === "true" || argv[index + 1] === "false") index += 1;
      continue;
    }
    if (VITEST_VALUE_OPTIONS.has(option)) {
      if (argv[index + 1] && !argv[index + 1].startsWith("-")) index += 1;
      else ambiguous = true;
      continue;
    }
    ambiguous = true;
  }
  return targets;
}
// A file or a subdirectory is a targeted probe. `test/` still selects the entire suite.
const targets = testTargets(args);
const packageWide = targets.length === 0 || targets.every(arg => arg === "test" || arg === "test/" || arg === ".");
const useLock = packageWide && process.env.SERAI_TEST_LOCK !== "0" && process.platform !== "win32";
const rawSilence = process.env.SERAI_TEST_SILENCE_MS;
const silenceMs = rawSilence === undefined ? 10 * 60_000 : Number(rawSilence);
if (!Number.isSafeInteger(silenceMs) || silenceMs < 1) {
  console.error("package tests: SERAI_TEST_SILENCE_MS must be a positive integer");
  process.exit(1);
}

let lock;
if (useLock) {
  // Linked worktrees share this inode. The OS releases the advisory lock when
  // flock/lockf and its child die; a stale PID file cannot block another gate.
  const common = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    encoding: "utf8", env: Object.fromEntries(Object.entries(process.env).filter(([key]) => ![
      "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"
    ].includes(key)))
  });
  if (common.status !== 0 || !common.stdout.trim()) {
    console.error(`package tests: cannot locate git common directory: ${common.stderr?.trim() ?? common.error?.message ?? "unknown error"}`);
    process.exit(1);
  }
  lock = resolve(common.stdout.trim(), "serai-package-tests.lock");
}

// An interactive Vitest needs a PTY for its terminal summary and colors. The
// PTY's output remains visible here so the silence watchdog still works.
const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";
// An explicit worker count is the caller's choice (FAST passes --maxWorkers=4). Vitest lets
// VITEST_MAX_FORKS override it, so the fork cap is injected only when no count was given.
const explicitWorkers = args.some(arg => /^--(?:max|min)Workers(?:=|$)/u.test(arg));
const packageName = dir => {
  try { return JSON.parse(readFileSync(resolve(dir, "package.json"), "utf8")).name ?? null; } catch { return null; }
};
// A package-wide @serai/cli run is sharded at the fork cap (scripts/run-cli-test-shards.mjs):
// cli-bundle.test.ts alone, then N parallel `vitest run <files> --maxWorkers=1` children. The lock,
// PTY, signal forwarding and watchdog below wrap the sharded run exactly as they wrap one vitest.
// A targeted run, an explicit worker count, a flag the shard runner does not forward and
// SERAI_CLI_TEST_SHARDS=1 all keep the single vitest process.
const shardCli = packageWide && !explicitWorkers && process.env.SERAI_CLI_TEST_SHARDS !== "1"
  && packageName(process.cwd()) === "@serai/cli" && cliShardableArgs(args);
const vitest = shardCli
  ? [process.execPath, fileURLToPath(new URL("./run-cli-test-shards.mjs", import.meta.url)), ...args]
  : ["pnpm", "exec", "vitest", "run", ...testReporterArgs(args, process.env, process.cwd())];
const scriptStatusDir = process.stdout.isTTY && process.platform === "darwin"
  ? mkdtempSync(resolve(tmpdir(), "serai-test-status-")) : null;
const scriptStatus = scriptStatusDir ? resolve(scriptStatusDir, "exit-code") : null;
const suite = process.stdout.isTTY && process.platform === "linux"
  ? ["script", "-q", "-e", "-c", vitest.map(shellQuote).join(" "), "/dev/null"]
  : process.stdout.isTTY && process.platform === "darwin"
    // BSD script always returns its own status. Record the suite's status separately.
    ? ["script", "-q", "/dev/null", "sh", "-c",
      '"$@"; code=$?; printf "%s\\n" "$code" > "$SERAI_SCRIPT_STATUS"; exit "$code"', "sh", ...vitest]
    : vitest;
const env = { ...process.env, ...(packageWide && !explicitWorkers ? fullTierForkCap(process.env).env : {}),
  ...(scriptStatus ? { SERAI_SCRIPT_STATUS: scriptStatus } : {}) };
// A runner that is SIGKILLed never reaches its `finally`, so its marker directory stays in TMPDIR.
// Each directory therefore records the runner that made it, and the next package-wide run removes
// the ones whose runner is gone. Linked worktrees share TMPDIR, so the rule is deliberately narrow:
// only a real directory with this prefix that this user owns, and only when its recorded process
// no longer exists. A directory with no usable record (one made by a checkout that predates the
// record, or by a runner killed before it wrote it) cannot be told from a live sibling's, so it is
// left alone until it is a day old, which no gate run is. Nothing here can fail the run.
const MARKER_PREFIX = "serai-test-lock-";
const MARKER_OWNER_FILE = "owner-pid";
const UNRECORDED_MARKER_MAX_AGE_MS = 24 * 60 * 60_000;
function processExists(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== "ESRCH"; }
}
function recordedMarkerOwner(dir) {
  try {
    const file = resolve(dir, MARKER_OWNER_FILE);
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 32) return null;
    const text = readFileSync(file, "utf8").trim();
    // Nothing above the largest process id names a runner, and process.kill refuses to probe one:
    // such a record would read as a live runner for ever, so it is no record at all.
    return /^[1-9]\d{0,9}$/u.test(text) && Number(text) <= 0x7fffffff ? Number(text) : null;
  } catch { return null; }
}
function removeStaleMarkerDirs(root, now = Date.now()) {
  if (typeof process.getuid !== "function") return;
  const uid = process.getuid();
  let names;
  try { names = readdirSync(root); } catch { return; }
  for (const name of names) {
    if (!name.startsWith(MARKER_PREFIX)) continue;
    try {
      const dir = resolve(root, name);
      const stat = lstatSync(dir);
      if (!stat.isDirectory() || stat.uid !== uid) continue;
      const owner = recordedMarkerOwner(dir);
      const stale = owner === null ? now - stat.mtimeMs > UNRECORDED_MARKER_MAX_AGE_MS : !processExists(owner);
      if (stale) rmSync(dir, { recursive: true, force: true });
    } catch { /* another runner removed it first, or it is not ours to judge */ }
  }
}
if (useLock) removeStaleMarkerDirs(tmpdir());
const markerDir = useLock ? mkdtempSync(resolve(tmpdir(), MARKER_PREFIX)) : null;
// Best effort: without the record this directory simply falls under the day-old rule.
if (markerDir) { try { writeFileSync(resolve(markerDir, MARKER_OWNER_FILE), `${process.pid}\n`); } catch { /* unrecorded */ } }
const marker = markerDir ? resolve(markerDir, "acquired") : null;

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

function signalTree(child, signal) {
  if (process.platform === "win32" && signal === "SIGKILL") {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    return;
  }
  for (const pid of [...descendants(child.pid), child.pid]) {
    try { process.kill(pid, signal); } catch (error) { if (error.code !== "ESRCH") throw error; }
  }
}

// A started suite whose status is missing, empty or garbled was cut short: it failed.
function recordedStatus(file) {
  const recorded = existsSync(file) ? readFileSync(file, "utf8").trim() : "";
  return /^\d{1,3}$/u.test(recorded) && Number(recorded) <= 255 ? Number(recorded) : 1;
}

function run() {
  return new Promise((resolveResult, reject) => {
    const command = useLock ? process.platform === "darwin" ? "lockf" : "flock" : suite[0];
    const commandArgs = useLock
      ? [...(process.platform === "darwin" ? ["-k", "-s", "-t", "1", lock] : ["-w", "1", "-E", "75", lock]),
          "sh", "-c", 'touch "$SERAI_LOCK_MARKER" || exit 1; exec "$@"', "sh", ...suite]
      : suite.slice(1);
    const child = spawn(command, commandArgs, {
      stdio: ["inherit", "pipe", "pipe"],
      // The child stays in verify:fast's group, so its FAST-deadline SIGKILL
      // reaches lock waiters and running Vitest workers.
      env: marker ? { ...env, SERAI_LOCK_MARKER: marker } : env
    });
    let acquired = !useLock;
    let lastOutput = Date.now();
    let timedOut = false;
    let interrupted = null;
    let forceTimer;
    const observe = () => {
      if (!acquired && marker && existsSync(marker)) { acquired = true; lastOutput = Date.now(); }
      if (acquired && !timedOut && Date.now() - lastOutput >= silenceMs) {
        timedOut = true;
        console.error(`package tests: no output for ${silenceMs}ms; killing stalled suite`);
        signalTree(child, "SIGKILL");
      }
    };
    const interval = setInterval(observe, Math.min(1000, silenceMs));
    const forward = (stream, target) => stream.on("data", chunk => {
      observe();
      if (acquired) lastOutput = Date.now();
      target.write(chunk);
    });
    forward(child.stdout, process.stdout);
    forward(child.stderr, process.stderr);
    const onSignal = signal => {
      interrupted = signal;
      signalTree(child, signal); // Let Vitest handle Ctrl-C before escalating.
      forceTimer = setTimeout(() => signalTree(child, "SIGKILL"), 5000);
      forceTimer.unref();
    };
    const onInt = () => onSignal("SIGINT");
    const onTerm = () => onSignal("SIGTERM");
    process.once("SIGINT", onInt);
    process.once("SIGTERM", onTerm);
    const cleanup = () => {
      clearInterval(interval);
      clearTimeout(forceTimer);
      process.removeListener("SIGINT", onInt);
      process.removeListener("SIGTERM", onTerm);
    };
    child.once("error", error => { cleanup(); reject(error); });
    child.once("close", (code, signal) => {
      cleanup();
      // A suite can start and finish before the first tick, so settle acquisition from the marker.
      if (!acquired && marker && existsSync(marker)) acquired = true;
      // Before acquisition the status is the lock tool's own (75 = lock busy), even on the macOS
      // PTY path: the suite never started, so its status file cannot exist.
      const suiteCode = scriptStatus && acquired ? recordedStatus(scriptStatus) : code;
      resolveResult({ code: timedOut ? 124 : interrupted === "SIGINT" ? 130 : interrupted === "SIGTERM" ? 143 : suiteCode ?? (signal ? 1 : 0), acquired });
    });
  });
}

try {
  let waiting = false;
  while (true) {
    if (marker) rmSync(marker, { force: true });
    const result = await run();
    if (useLock && !result.acquired && result.code === 75) {
      if (!waiting) console.log("package tests: waiting for gate lock shared by sibling worktrees");
      waiting = true;
      continue;
    }
    process.exitCode = result.code;
    break;
  }
} catch (error) {
  console.error(`package tests: ${error.message}`);
  process.exitCode = 1;
} finally {
  if (markerDir) rmSync(markerDir, { recursive: true, force: true });
  if (scriptStatusDir) rmSync(scriptStatusDir, { recursive: true, force: true });
}
