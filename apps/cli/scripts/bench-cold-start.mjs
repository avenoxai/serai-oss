// CLI cold-start benchmark — SystemEval `cli_cold_start_p50` axis.
//
// Measures the real process wall time of `hub session-start` (the full session
// boot: node + import(@serai/core dist barrel) + store hydrate + context-frame
// build + SessionStart decision). Spawns the generated package-bin launcher with
// `node` (not tsx — isolates the hub's cost from dev-runtime loader overhead,
// mirroring bench-hook-latency.mjs Part A), in demo mode with SERAI_ENV_FILE=/dev/null
// and external-memory/vector credentials blanked (zero-network: the boot can only
// serve the in-memory demo dataset).
//
//   cold  = first spawn (cold OS cache + cold JIT) — fresh-laptop worst case.
//   warm  = steady-state p50/p95 over the remaining spawns — the stable axis.
//
// Run: node apps/cli/scripts/bench-cold-start.mjs [--iters N] [--warmup N] [--json]
// Offline, deterministic env. Built dist must exist (pnpm --filter @serai/cli build).

import { spawnSync } from "node:child_process";
import { resolve, dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const entry = join(repoRoot, "apps", "cli", "dist", "hub-launcher.mjs");
const coreEntry = join(repoRoot, "packages", "core", "dist", "index.js");

const args = process.argv.slice(2);
function flag(name, def) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
}
const ITERS = Number(flag("--iters", "12"));
const WARMUP = Number(flag("--warmup", "2"));
const JSON_OUT = args.includes("--json");

function pct(sorted, p) {
  if (!sorted.length) return 0;
  const idx = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(idx), hi = Math.ceil(idx);
  return sorted[lo] * (1 - (idx - lo)) + sorted[hi] * (idx - lo);
}
function stats(samples) {
  const s = [...samples].sort((a, b) => a - b);
  const mean = s.reduce((a, b) => a + b, 0) / s.length;
  return {
    n: s.length,
    min: +s[0].toFixed(1),
    p50: +pct(s, 50).toFixed(1),
    p90: +pct(s, 90).toFixed(1),
    p95: +pct(s, 95).toFixed(1),
    max: +s[s.length - 1].toFixed(1),
    mean: +mean.toFixed(1)
  };
}

function hermeticEnv() {
  return {
    ...process.env,
    SERAI_RUNTIME_MODE: "demo",
    // The benchmark intentionally targets the demo fixture even when invoked from
    // a live-bound checkout. This opt-in keeps repo binding protection enabled for
    // normal commands while making the zero-network probe hermetic.
    SERAI_ALLOW_DEMO_SCOPE_IN_BOUND_REPO: "1",
    SERAI_AGENT_TOKEN: "",
    SERAI_HUB_TOKEN: "",
    SERAI_ENV_FILE: "/dev/null",
    NODE_ENV: "development",
    // Force the hermetic in-memory demo store — blank any inherited persistence
    // overrides so the measurement can't accidentally benchmark JSONL/mirror I/O.
    SERAI_STORE_PATH: "",
    SERAI_STORE_MODE: "",
    SERAI_CACHE_DIR: "",
    SERAI_CONTEXT_CACHE_PATH: "off",
    SERAI_MEM0_API_KEY: "",
    MEM0_API_KEY: "",
    GEMINI_API_KEY: "",
    GOOGLE_AI_API_KEY: "",
    SERAI_RETRIEVAL_LOCAL_VECTOR: "0"
  };
}

function resolveCodeVersion() {
  const envVersion = process.env.SERAI_COMMIT?.trim();
  if (envVersion) return envVersion;
  const result = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"]
  });
  const head = result.status === 0 ? result.stdout.trim() : "";
  return head || "dev";
}

function spawnSessionStart() {
  const env = hermeticEnv();
  const t0 = performance.now();
  const res = spawnSync(process.execPath, [
    entry, "session-start",
    "--workspace", "ws_demo",
    "--project", "proj_serai",
    "--actor", "agent_codex",
    "--surface", "codex",
    "--task", "cold-start benchmark probe",
    "--json"
  ], { env, cwd: repoRoot, encoding: "utf8", timeout: 60000 });
  return { ms: performance.now() - t0, res };
}

function spawnCoreImport() {
  const env = hermeticEnv();
  const t0 = performance.now();
  const res = spawnSync(process.execPath, [
    "--input-type=module",
    "--eval",
    `await import(${JSON.stringify(pathToFileURL(coreEntry).href)});`
  ], { env, cwd: repoRoot, encoding: "utf8", timeout: 60000 });
  return { ms: performance.now() - t0, res };
}

function measureCoreImportFloor() {
  if (!existsSync(coreEntry)) return { error: `core dist missing (${coreEntry})` };
  const first = spawnCoreImport();
  const coldMs = +first.ms.toFixed(1);
  if (first.res.status !== 0) {
    return { cold: { ms: coldMs, ok: false }, error: `core import exit=${first.res.status} ${(first.res.stderr || "").slice(0, 200)}` };
  }
  for (let i = 0; i < WARMUP; i += 1) spawnCoreImport();
  const samples = [];
  let error = "";
  for (let i = 0; i < ITERS; i += 1) {
    const { ms, res } = spawnCoreImport();
    samples.push(ms);
    if (res.status !== 0 && !error) error = `core import exit=${res.status} ${(res.stderr || "").slice(0, 200)}`;
  }
  const warm = stats(samples);
  return {
    cold: { ms: coldMs, ok: true },
    warm,
    nodeCoreImportP50Ms: warm.p50,
    source: "node --input-type=module import packages/core/dist/index.js",
    error: error || null
  };
}

function main() {
  if (!existsSync(entry)) {
    console.error(`cold-start bench: built launcher missing (${entry}). Run: pnpm --filter @serai/cli build`);
    process.exit(2);
  }

  // Cold: the very first spawn, captured before any warmup.
  const first = spawnSessionStart();
  const coldMs = +first.ms.toFixed(1);
  const coldOk = first.res.status === 0 && (first.res.stdout || "").length > 0;
  let anyError = "";
  if (!coldOk) anyError = `cold exit=${first.res.status} ${(first.res.stderr || "").slice(0, 200)}`;

  for (let i = 0; i < WARMUP; i += 1) {
    const w = spawnSessionStart();
    if (w.res.status !== 0 && !anyError) anyError = `warmup exit=${w.res.status} ${(w.res.stderr || "").slice(0, 200)}`;
  }

  const samples = [];
  let firstStdoutLen = 0;
  for (let i = 0; i < ITERS; i += 1) {
    const { ms, res } = spawnSessionStart();
    samples.push(ms);
    if (i === 0) firstStdoutLen = (res.stdout || "").length;
    if (res.status !== 0 && !anyError) anyError = `exit=${res.status} ${(res.stderr || "").slice(0, 200)}`;
  }
  const warm = stats(samples);
  const breakdown = measureCoreImportFloor();
  const out = {
    scenario: "cli.session-start",
    generatedAt: new Date().toISOString(),
    codeVersion: resolveCodeVersion(),
    measurementConfig: {
      iterations: ITERS, warmup: WARMUP,
      percentile: "linear-interpolation.v1", fixture: "demo-session-start.v1"
    },
    cold: { ms: coldMs, ok: coldOk },
    warm,
    stdoutBytes: firstStdoutLen,
    breakdown,
    error: anyError || null,
    entry
  };

  if (JSON_OUT) {
    console.log(JSON.stringify(out));
  } else {
    console.log(`cli session-start cold-start (built package launcher, demo, zero-network):`);
    console.log(`  cold (1st spawn): ${coldMs}ms ok=${coldOk}`);
    console.log(`  warm: p50=${warm.p50}ms p90=${warm.p90}ms p95=${warm.p95}ms (min=${warm.min} max=${warm.max} n=${warm.n})`);
    console.log(`  stdout=${firstStdoutLen}B${anyError ? " ERR=" + anyError : ""}`);
  }
  if (anyError) process.exitCode = 1;
}

main();
