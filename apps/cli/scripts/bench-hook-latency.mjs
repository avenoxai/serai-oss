// Hook latency benchmark (PRD docs/prd/local-first-hook-sync.md §7.2).
//
// Proves the local-first fix: the hot path that was 12–57 s of transatlantic
// Supabase I/O (docs/prd/local-first-hook-sync.md §2.1; historical report path
// reports/serai-hook-latency-findings-2026-06-15.md is a tombstone) is
// now warm + network-free. Two complementary measurements:
//
//   Part B (hot-path logic, isolated): construct a warm MirrorSnapshotStore (reads
//     snapshot.json), getContext, append an audit write to the outbox — the exact
//     work that replaced the network read. This is what PRD §7.2's "< 50 ms" targets.
//     It also reports the hook-side live-daemon sync registry maintenance path,
//     which is below scoring weight but fires after hooks in mirror mode.
//
//   Part A (real process wall time): spawn the ACTUAL deployed hook entrypoint
//     (apps/cli/bin/dev-hook.mjs <cmd> --surface claude-code --harness) the way the
//     harness invokes it, with SERAI_ENV_FILE=/dev/null so NO Supabase creds exist
//     (zero-network proof: it can only serve the local mirror). Approximates the felt
//     per-hook latency on an idle bench host. The residual is node startup + the SLIM hub-hook import graph
//     (which transitively pulls the @serai/core barrel) — the slim-hook-entrypoint lane
//     (PRD App.B); NOT oclif (hooks resolve to hub-hook, not the full `hub` CLI) and
//     NOT the dev launcher's freshness stat-walk (a few ms, not ~0.13ms as this header once said;
//     `--fixture production` measures it on this host as productionShape.freshnessWalk).
//
// Production shape (C-OPT-hookbench-prodshape): node apps/cli/scripts/bench-hook-latency.mjs --json --fixture production [--iters N] [--seed N]
//   Opt-in. Everything above still runs on the demo mirror and keeps its JSON keys; this adds a
//   `productionShape` object. It seeds a synthetic, fixed-seed mirror shaped like a working hub
//   (see productionShapeDataset), queues a pending outbox backlog through the real mirror store,
//   then fires the five hook events in lifecycle order and reports p50 wall, p50 CPU (user+system)
//   and p50 max RSS per event, on that mirror and on the demo mirror for the ratio. CPU and RSS come
//   from the child's own process.resourceUsage() at exit. Synthetic rows only: it never reads a real
//   store or env file and never opens a socket. The snapshot is tens of MB: it lives under the OS
//   temp dir and is removed on exit.
//
// Profile (B-HOOK-prompt-profile): node apps/cli/scripts/bench-hook-latency.mjs --profile [--json] [--iters N]
//   Builds a synthetic large mirror (the demo dataset with receipts, hook events and Skill Forge
//   observations inflated to ~7.5k records; SERAI_BENCH_PROFILE_RECORDS overrides), fires the real
//   hook-prompt entrypoint with SERAI_HOOK_PROFILE=1, and prints per-phase p50/p95 from the hook's
//   own ~/.serai/hook-profile.jsonl lines. Runs instead of Parts A/B.
// Run (human):  SERAI_RUN_PERF=1 node apps/cli/scripts/bench-hook-latency.mjs
// Run (machine): node apps/cli/scripts/bench-hook-latency.mjs --json [--iters N] [--warmup N]
//   --json forces a run (no SERAI_RUN_PERF needed), routes the human log to stderr, and
//   prints ONE JSON object to stdout shaped for system-eval's mapHookLatencyReport
//   ({ warm:{p50} → cli_hook_warm_p50, hotPath:{p50} → cli_hook_hotpath_p50 }).
// Offline, deterministic, touches only tmp dirs. Never hits the network.
//
// HISTORICAL MICROBENCH. cli_hook_warm_p50 and cli_hook_hotpath_p50 are synthetic warm loops on
// the bench host, kept as regression pins for the local-first fix. They are NOT the hook latency
// an agent waits for. That is measured per event from the host's own Claude Code transcripts and
// published as the `hook.latency.wall_ms` metric (`hub metrics snapshot`; `hub doctor` renders the
// same readout). Do not quote the hot-path p50 as hook latency.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as core from "@serai/core";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const hookBin = join(repoRoot, "apps", "cli", "bin", "dev-hook.mjs");
const cliSrcDir = join(repoRoot, "apps", "cli", "src");
const coreSrcDir = join(repoRoot, "packages", "core", "src");
const hookBundle = join(repoRoot, "apps", "cli", "dist", "hub-hook.bundle.mjs");
const hookDist = join(repoRoot, "apps", "cli", "dist", "hub-hook.js");
const WS = "ws_demo";
const PROJ = "proj_serai";
const SURFACE = "claude-code";
const TOKEN = "bench-token-not-a-real-secret";
const tmpRoots = [];

// --- CLI args -------------------------------------------------------------
const ARGV = process.argv.slice(2);
const JSON_MODE = ARGV.includes("--json");
const PROFILE_MODE = ARGV.includes("--profile");
function numFlag(name, def) {
  const i = ARGV.indexOf(name);
  const v = i >= 0 ? Number(ARGV[i + 1]) : Number.NaN;
  return Number.isFinite(v) && v > 0 ? v : def;
}
const ITERS = numFlag("--iters", 40);
const WARMUP = numFlag("--warmup", 5);
const FIXTURES = ["demo", "production"];
class BenchUsageError extends Error {}
function fixtureFlag() {
  const i = ARGV.indexOf("--fixture");
  if (i < 0) return "demo";
  const value = ARGV[i + 1];
  if (!FIXTURES.includes(value)) {
    throw new BenchUsageError(`--fixture expects one of ${FIXTURES.join("|")}, got ${value === undefined ? "nothing" : JSON.stringify(value)}`);
  }
  return value;
}
// In --json mode human lines go to stderr so stdout stays a single pure JSON object.
function log(msg) {
  if (JSON_MODE) process.stderr.write(`${msg}\n`);
  else console.log(msg);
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

function mkTmp(prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tmpRoots.push(d);
  return d;
}

function pct(sorted, p) {
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}
function stats(samples) {
  const s = [...samples].sort((a, b) => a - b);
  const mean = s.reduce((a, b) => a + b, 0) / s.length;
  return {
    n: s.length,
    min: +s[0].toFixed(2),
    p50: +pct(s, 50).toFixed(2),
    p90: +pct(s, 90).toFixed(2),
    p99: +pct(s, 99).toFixed(2),
    max: +s[s.length - 1].toFixed(2),
    mean: +mean.toFixed(2)
  };
}

function newestTsSourceMtime(dir) {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) newest = Math.max(newest, newestTsSourceMtime(path));
    else if (entry.name.endsWith(".ts")) newest = Math.max(newest, statSync(path).mtimeMs);
  }
  return newest;
}

function mtimeOrZero(path) {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

function hookEntrypointFreshness() {
  let newestSrc = Infinity;
  try {
    newestSrc = Math.max(newestTsSourceMtime(cliSrcDir), newestTsSourceMtime(coreSrcDir));
  } catch {
    newestSrc = Infinity;
  }
  const bundleMtime = mtimeOrZero(hookBundle);
  const distMtime = mtimeOrZero(hookDist);
  // Mirrors `buildIsFresh` in bin/dev-hook.mjs: strictly newer is fresh, and an equal stamp is
  // trusted only once it is older than the launcher's settle window (BUILD_TIE_SETTLE_MS).
  const fresh = (mtime) => mtime > newestSrc || (mtime === newestSrc && Date.now() - mtime >= 3_000);
  const bundleFresh = fresh(bundleMtime);
  const distFresh = fresh(distMtime);
  return {
    newestSrcMs: Number.isFinite(newestSrc) ? Math.round(newestSrc) : null,
    bundleMtimeMs: Math.round(bundleMtime),
    distMtimeMs: Math.round(distMtime),
    bundleFresh,
    distFresh,
    expectedMode: bundleFresh ? "bundle" : distFresh ? "dist" : "source"
  };
}

// An enrollment whose token the harness controls, bound to the demo claude-code
// actor, so offline auth (resolveAgentEnrollment over the mirror) resolves scope
// with zero network — exactly how a synced laptop boots warm.
function augmentedDataset() {
  const ds = core.createDemoDataset();
  ds.agentEnrollments.push({
    id: "enroll_bench",
    agentId: "agent_claude_code",
    tokenHash: core.hashSecret(TOKEN),
    tokenPreview: "…bench",
    status: "claimed",
    claimExpiresAt: "2026-05-17T12:00:00.000Z",
    claimedBy: "user_avenox",
    claimedWorkspaceId: WS,
    createdAt: "2026-05-17T12:00:00.000Z",
    claimedAt: "2026-05-17T12:00:00.000Z",
    lastUsedAt: "2026-05-17T12:00:00.000Z",
    metadata: { surface: SURFACE, connectedVia: "hub connect" }
  });
  return ds;
}

function setupWarmRepo(dataset) {
  const repo = mkTmp("serai-bench-repo-");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(join(repo, ".serai"), { recursive: true });
  writeFileSync(join(repo, ".serai", "config.json"), JSON.stringify({ workspace: WS, project: PROJ, schemaVersion: 1 }));
  const home = mkTmp("serai-bench-home-");
  mkdirSync(join(home, ".serai"), { recursive: true });
  writeFileSync(
    join(home, ".serai", `agent.${SURFACE}.json`),
    JSON.stringify({ token: TOKEN, agentId: "agent_claude_code", enrollmentId: "enroll_bench", surface: SURFACE, hubUrl: "https://app.serai.run", createdAt: "2026-05-17T12:00:00.000Z" })
  );
  const cache = join(mkTmp("serai-bench-cache-"), "cache");
  if (dataset) core.persistMirrorSnapshot(cache, dataset, { workspaceId: WS, projectId: PROJ });
  return { repo, home, cache };
}

function stdinFor(command, repo, sessionId = "bench_session") {
  const base = { session_id: sessionId, cwd: repo };
  if (command === "hook-start") return JSON.stringify({ ...base, hook_event_name: "SessionStart", source: "startup" });
  if (command === "hook-stop") return JSON.stringify({ ...base, hook_event_name: "Stop", stop_hook_active: false });
  if (command === "hook-prompt") return JSON.stringify({ ...base, hook_event_name: "UserPromptSubmit", prompt: "summarize the local-first sync work and any open risks" });
  if (command === "hook-pretool") return JSON.stringify({ ...base, hook_event_name: "PreToolUse", tool_name: "read", tool_input: { path: "packages/core/src/store/mirror.ts" } });
  if (command === "hook-posttool") return JSON.stringify({ ...base, hook_event_name: "PostToolUse", tool_name: "read", tool_input: { path: "x" }, tool_response: { ok: true } });
  return JSON.stringify(base);
}

function spawnHook(command, env, repo) {
  const t0 = performance.now();
  const res = spawnSync(process.execPath, [hookBin, command, "--surface", SURFACE, "--harness"], {
    input: stdinFor(command, repo),
    env,
    cwd: repo,
    encoding: "utf8",
    timeout: 60000
  });
  return { ms: performance.now() - t0, res };
}

function benchProcess(label, command, ctx, iters, warmup) {
  // SERAI_SYNC_DAEMON=0: a latency benchmark must never spawn a background daemon. HOME below
  // points at a throwaway mkdtemp home that this script deletes on exit, so any daemon that
  // starts here outlives its own home. Two did, for three days (2026-07-30 → 2026-08-03).
  const env = {
    ...process.env,
    SERAI_STORE_MODE: "mirror",
    SERAI_CACHE_DIR: ctx.cache,
    SERAI_ENV_FILE: "/dev/null",
    SERAI_SYNC_DAEMON: "0",
    HOME: ctx.home
  };
  let firstStdoutLen = 0, anyError = "";
  for (let i = 0; i < warmup; i++) spawnHook(command, env, ctx.repo);
  const samples = [];
  for (let i = 0; i < iters; i++) {
    const { ms, res } = spawnHook(command, env, ctx.repo);
    samples.push(ms);
    if (i === 0) firstStdoutLen = (res.stdout || "").length;
    if (res.status !== 0 && !anyError) anyError = `exit=${res.status} ${(res.stderr || "").slice(0, 200)}`;
  }
  const st = stats(samples);
  log(`  [${label}] ${command}: p50=${st.p50}ms p90=${st.p90}ms p99=${st.p99}ms (min=${st.min} max=${st.max} n=${st.n}) stdout0=${firstStdoutLen}B${anyError ? " ERR=" + anyError : ""}`);
  return { ...st, firstStdoutLen, anyError };
}

function benchHotPath(label, dataset, iters, warmup) {
  const dir = join(mkTmp("serai-bench-hp-"), "cache");
  core.persistMirrorSnapshot(dir, dataset, { workspaceId: WS, projectId: PROJ });
  const mkReceipt = (i) => core.createReceipt({
    workspaceId: WS, projectId: PROJ, actorId: "agent_claude_code", sessionId: "bench",
    toolName: "bench.noop", riskLevel: "read", status: "executed",
    input: { i }
  });
  for (let i = 0; i < warmup; i++) { const st = new core.MirrorSnapshotStore(core.createEmptyDataset(), dir, { clone: false }); st.getContext({ workspaceId: WS, projectId: PROJ, surface: SURFACE }); st.appendReceipt(mkReceipt(i)); }
  const samples = [];
  for (let i = 0; i < iters; i++) {
    const t0 = performance.now();
    const st = new core.MirrorSnapshotStore(core.createEmptyDataset(), dir, { clone: false });
    st.getContext({ workspaceId: WS, projectId: PROJ, surface: SURFACE });
    st.appendReceipt(mkReceipt(i));
    samples.push(performance.now() - t0);
  }
  const s = stats(samples);
  let total = 0; for (const k of Object.keys(dataset)) if (Array.isArray(dataset[k])) total += dataset[k].length;
  log(`  [${label}] records=${total}: p50=${s.p50}ms p90=${s.p90}ms p99=${s.p99}ms (min=${s.min} max=${s.max} n=${s.n})`);
  return s;
}

function benchHotPathBreakdown(label, dataset, iters, warmup) {
  const dir = join(mkTmp("serai-bench-hp-breakdown-"), "cache");
  core.persistMirrorSnapshot(dir, dataset, { workspaceId: WS, projectId: PROJ });
  const mkReceipt = (i) => core.createReceipt({
    workspaceId: WS, projectId: PROJ, actorId: "agent_claude_code", sessionId: "bench",
    toolName: "bench.noop", riskLevel: "read", status: "executed",
    input: { i }
  });
  const sample = (i) => {
    const t0 = performance.now();
    const st = new core.MirrorSnapshotStore(core.createEmptyDataset(), dir, { clone: false });
    const t1 = performance.now();
    st.getContext({ workspaceId: WS, projectId: PROJ, surface: SURFACE });
    const t2 = performance.now();
    st.appendReceipt(mkReceipt(i));
    const t3 = performance.now();
    return {
      construct: t1 - t0,
      context: t2 - t1,
      append: t3 - t2,
      total: t3 - t0
    };
  };
  for (let i = 0; i < warmup; i++) sample(i);
  const samples = { construct: [], context: [], append: [], total: [] };
  for (let i = 0; i < iters; i++) {
    const s = sample(i);
    samples.construct.push(s.construct);
    samples.context.push(s.context);
    samples.append.push(s.append);
    samples.total.push(s.total);
  }
  const out = {
    construct: stats(samples.construct),
    context: stats(samples.context),
    append: stats(samples.append),
    total: stats(samples.total)
  };
  log(`  [${label}] breakdown p50: construct=${out.construct.p50}ms context=${out.context.p50}ms append=${out.append.p50}ms total=${out.total.p50}ms (n=${out.total.n})`);
  return out;
}

function benchSyncRegistry(label, iters, warmup) {
  const home = mkTmp("serai-bench-sync-home-");
  const cacheDir = join(mkTmp("serai-bench-sync-cache-"), "cache");
  const registryPath = join(home, ".serai", "serai-sync.scopes.json");
  const pidPath = join(home, ".serai", "serai-sync.pid");
  const scope = { cacheDir, workspaceId: WS, projectId: PROJ };
  const now = new Date("2026-05-17T12:00:00.000Z");
  core.acquireDaemonLock(pidPath, now);
  core.upsertSyncScope(registryPath, scope, now);

  const sample = (fn) => {
    for (let i = 0; i < warmup; i++) fn();
    const samples = [];
    for (let i = 0; i < iters; i++) {
      const t0 = performance.now();
      fn();
      samples.push(performance.now() - t0);
    }
    return stats(samples);
  };
  const fresh = sample(() => {
    if (core.isDaemonLive(pidPath, now) && core.isSyncScopeRegistrationFresh(registryPath, scope, now)) return;
    core.upsertSyncScope(registryPath, scope, now);
    if (!core.isDaemonLive(pidPath, now)) throw new Error("expected live sync daemon during fresh registry probe");
  });
  const rewrite = sample(() => {
    core.upsertSyncScope(registryPath, scope, now);
    if (!core.isDaemonLive(pidPath, now)) throw new Error("expected live sync daemon during rewrite registry probe");
  });
  log(`  [${label}] sync registry fresh: p50=${fresh.p50}ms p99=${fresh.p99}ms; forced rewrite: p50=${rewrite.p50}ms p99=${rewrite.p99}ms (n=${fresh.n})`);
  return { fresh, rewrite };
}

// --- --profile: per-phase prompt-hook breakdown on a large mirror ---------------------------

const PROFILE_TARGET_RECORDS = Number(process.env.SERAI_BENCH_PROFILE_RECORDS) > 0
  ? Math.floor(Number(process.env.SERAI_BENCH_PROFILE_RECORDS))
  : 7_500;

// The collections a working repo grows hook by hook. Clones carry fresh ids, spread over 60
// sessions and the last 30 days, so retrieval, closeout and observation scans see a realistic mix.
function inflatedDataset(targetRecords) {
  const ds = augmentedDataset();
  const grow = ["receipts", "hookEvents", "skillForgeObservations"].filter((key) => ds[key].length > 0);
  const base = Object.fromEntries(grow.map((key) => [key, [...ds[key]]]));
  let total = 0;
  for (const key of Object.keys(ds)) if (Array.isArray(ds[key])) total += ds[key].length;
  const dayMs = 86_400_000;
  const anchor = Date.parse("2026-09-30T12:00:00.000Z");
  for (let index = 0; total < targetRecords; index += 1) {
    const key = grow[index % grow.length];
    const source = base[key][index % base[key].length];
    const createdAt = new Date(anchor - (index % 30) * dayMs - index * 1_000).toISOString();
    const clone = {
      ...structuredClone(source),
      id: `bench_${key}_${index}`,
      sessionId: `bench_session_${index % 60}`,
      createdAt,
      ...(key === "receipts" ? { startedAt: createdAt } : {}),
      ...(key === "skillForgeObservations" ? { sourceObservationId: `bench_obs_${index}` } : {})
    };
    ds[key].push(clone);
    total += 1;
  }
  return { dataset: ds, total };
}

function benchPromptProfile(ctx, iters, warmup) {
  const env = {
    ...process.env,
    SERAI_STORE_MODE: "mirror",
    SERAI_CACHE_DIR: ctx.cache,
    SERAI_ENV_FILE: "/dev/null",
    SERAI_SYNC_DAEMON: "0",
    SERAI_HOOK_PROFILE: "1",
    HOME: ctx.home
  };
  const ledger = join(ctx.home, ".serai", "hook-profile.jsonl");
  for (let i = 0; i < warmup; i++) spawnHook("hook-prompt", env, ctx.repo);
  rmSync(ledger, { force: true });
  const wall = [];
  let anyError = "";
  for (let i = 0; i < iters; i++) {
    const { ms, res } = spawnHook("hook-prompt", env, ctx.repo);
    wall.push(ms);
    if (res.status !== 0 && !anyError) anyError = `exit=${res.status} ${(res.stderr || "").slice(0, 200)}`;
  }
  const lines = existsSync(ledger)
    ? readFileSync(ledger, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
    : [];
  const order = [];
  const byPhase = new Map();
  for (const line of lines) {
    for (const [phase, ms] of Object.entries(line.phases ?? {})) {
      if (!byPhase.has(phase)) { byPhase.set(phase, []); order.push(phase); }
      byPhase.get(phase).push(ms);
    }
  }
  const phases = {};
  for (const phase of order) {
    const values = byPhase.get(phase);
    // A phase absent from some fires (it did not run) counts as 0 there, so p50s stay comparable.
    while (values.length < lines.length) values.push(0);
    const st = stats(values);
    phases[phase] = { p50: st.p50, p95: pct([...values].sort((a, b) => a - b), 95), max: st.max };
  }
  return {
    profiled: lines.length,
    wall: stats(wall.length ? wall : [0]),
    total: stats(lines.length ? lines.map((line) => line.totalMs) : [0]),
    phases,
    anyError
  };
}

function profileMain() {
  const { dataset, total } = inflatedDataset(PROFILE_TARGET_RECORDS);
  const ctx = setupWarmRepo(dataset);
  const iters = numFlag("--iters", 15);
  const warmup = numFlag("--warmup", 2);
  log(`\n=== --profile: hook-prompt phases on a ${total}-record mirror (n=${iters}, warmup=${warmup}) ===`);
  const result = benchPromptProfile(ctx, iters, warmup);
  log(`  wall p50=${result.wall.p50}ms p90=${result.wall.p90}ms | in-process total p50=${result.total.p50}ms (profiled fires=${result.profiled})${result.anyError ? " ERR=" + result.anyError : ""}`);
  for (const [phase, st] of Object.entries(result.phases)) {
    log(`  ${phase.padEnd(22)} p50 ${String(st.p50).padStart(8)}ms  p95 ${String(+st.p95.toFixed(2)).padStart(8)}ms  max ${String(st.max).padStart(8)}ms`);
  }
  if (JSON_MODE) {
    process.stdout.write(`${JSON.stringify({
      scenario: "cli.hook-prompt-profile",
      generatedAt: new Date().toISOString(),
      codeVersion: resolveCodeVersion(),
      records: total,
      iters,
      ...result
    })}\n`);
  }
}

// --- --fixture production: seeded production-shape mirror + per-event CPU/RSS ----------------

export const PRODUCTION_SHAPE_DEFAULT_SEED = 1002;
export const PRODUCTION_SHAPE_MIN_SNAPSHOT_BYTES = 40 * 1024 * 1024;
// Row counts. The first block is the recon card's shape (C-OPT-hookbench-prodshape); the receipt-id
// fan-out is the profiled production figure (2,000 observations held 9.3 MB of sourceReceiptIds).
// resourceVersions and runEvents are ballast: collections every hook parses and none of the five
// events ranks, sized so snapshot.json clears PRODUCTION_SHAPE_MIN_SNAPSHOT_BYTES (the real mirror
// was 56-62 MB over ~106 collections; its per-collection split is not reproduced here).
export const PRODUCTION_SHAPE = Object.freeze({
  observations: 2_000,
  distinctSummaries: 1_000,
  workflowFingerprints: 400,
  embeddedObservationEvery: 100, // 1% carry a stored vector, the rest force embedText
  embeddingDims: 1_536,
  sessions: 300,
  receiptIdsPerObservation: [60, 180],
  receipts: 4_000,
  hookEvents: 3_500,
  approvals: 50,
  pendingOutbox: 2_000,
  resourceVersions: 3_000,
  runEvents: 6_000
});
const PRODUCTION_SHAPE_ANCHOR_MS = Date.parse("2026-09-30T12:00:00.000Z");
const ACCOUNTED_EVENTS = ["hook-start", "hook-prompt", "hook-pretool", "hook-posttool", "hook-stop"];

// Plain lowercase words only: nothing here may look like a credential, or a scrubber on some
// later path rewrites it and the same seed stops producing the same bytes.
const SHAPE_WORDS = (
  "align anchor apply approve archive assert backlog batch binding branch budget bundle cache canary " +
  "capture checkout cluster commit compile config context contract coverage daemon dataset decision " +
  "delegate deploy diff digest dispatch document drain embed enroll evidence export fallback fixture " +
  "flush frame gate governed handoff harness header hook hydrate import index ingest inject install " +
  "integrate journal lane latency ledger lint memory merge metric migrate mirror module note observe " +
  "outbox parse patch payload pending persist pipeline policy probe project prompt prune publish queue " +
  "rank rebase receipt recall reconcile record refresh registry release replay report resolve retrieve " +
  "review revision rollback route runtime sample scan schema scope seat segment session shard skill " +
  "snapshot source stage stamp store stream summary surface sync table task tenant test timeline token " +
  "trace transcript trigger typecheck update upsert validate vector verify version window workflow workspace"
).split(" ");
const SHAPE_TOOLS = [
  "read", "edit", "write", "bash", "grep", "glob", "github.create_pr", "github.push_branch", "github.get_issue",
  "hub.memory_search", "hub.document_get", "hub.skill_load", "hub.context_frame", "linear.create_issue",
  "slack.post_message", "supabase.query", "web.fetch", "web.search", "notion.update_page", "vercel.deploy"
];
const SHAPE_HOOK_EVENTS = ["PreToolUse", "PostToolUse", "PostToolUse", "PreToolUse", "UserPromptSubmit", "Stop", "SessionStart"];

/** mulberry32: a 32-bit seeded generator. The fixture never calls Math.random. */
function seededRandom(seed) {
  let state = (Number(seed) >>> 0) || 1;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shapeInt(rand, min, max) {
  return min + Math.floor(rand() * (max - min + 1));
}

function shapeText(rand, chars) {
  let out = "";
  while (out.length < chars) out += (out ? " " : "") + SHAPE_WORDS[Math.floor(rand() * SHAPE_WORDS.length)];
  return out;
}

const HEX = "0123456789abcdef";
function shapeUuid(rand) {
  let out = "";
  for (let i = 0; i < 32; i += 1) {
    if (i === 8 || i === 12 || i === 16 || i === 20) out += "-";
    out += HEX[Math.floor(rand() * 16)];
  }
  return out;
}

function shapeTimestamp(index, stepMs) {
  return new Date(PRODUCTION_SHAPE_ANCHOR_MS - (index % 30) * 86_400_000 - index * stepMs).toISOString();
}

/**
 * The demo dataset grown to the shape of a hub that has been worked in for months. Same seed,
 * same bytes: content comes from the seeded generator and a fixed time anchor, never from the
 * clock, the host or a real store. Rows are clones of demo rows with fresh ids, so every record
 * keeps a shape the hooks already accept.
 */
export function productionShapeDataset(seed = PRODUCTION_SHAPE_DEFAULT_SEED) {
  const rand = seededRandom(seed);
  const ds = augmentedDataset();
  const shape = PRODUCTION_SHAPE;
  const base = {};
  for (const key of ["sessions", "skillForgeObservations", "receipts", "hookEvents", "approvals", "resourceVersions", "runEvents"]) {
    if (!Array.isArray(ds[key]) || ds[key].length === 0) throw new Error(`production fixture: the demo dataset has no ${key} row to clone`);
    base[key] = ds[key].map((row) => structuredClone(row));
  }
  const pick = (key, index) => structuredClone(base[key][index % base[key].length]);
  const sessionId = (index) => `ps_session_${String(index).padStart(3, "0")}`;
  const actorFor = (index) => (index % 4 === 3
    ? { actorId: "agent_codex", surface: "codex" }
    : { actorId: "agent_claude_code", surface: SURFACE });

  for (let i = 0; i < shape.sessions; i += 1) {
    const createdAt = shapeTimestamp(i, 60_000);
    ds.sessions.push({
      ...pick("sessions", i),
      id: sessionId(i),
      workspaceId: WS,
      projectId: PROJ,
      scope: "project",
      actorId: actorFor(i).actorId,
      title: shapeText(rand, 40),
      createdAt,
      updatedAt: createdAt
    });
  }

  const summaries = [];
  for (let i = 0; i < shape.distinctSummaries; i += 1) summaries.push(`${shapeText(rand, shapeInt(rand, 90, 220))} #${i}`);
  for (let i = 0; i < shape.observations; i += 1) {
    const summaryIndex = i % shape.distinctSummaries;
    const sourceReceiptIds = [];
    const idCount = shapeInt(rand, shape.receiptIdsPerObservation[0], shape.receiptIdsPerObservation[1]);
    for (let n = 0; n < idCount; n += 1) sourceReceiptIds.push(shapeUuid(rand));
    const { embedding: _demoEmbedding, embeddingProvenance: _demoProvenance, correctionHash: _demoCorrection, ...row } = pick("skillForgeObservations", i);
    const observation = {
      ...row,
      id: `ps_obs_${i}`,
      sourceObservationId: `ps_obs_src_${i}`,
      workspaceId: WS,
      projectId: PROJ,
      scope: "project",
      ...actorFor(i),
      sessionId: sessionId(shapeInt(rand, 0, shape.sessions - 1)),
      eventName: "PostToolUse",
      workflowFingerprint: `wf_ps_${summaryIndex % shape.workflowFingerprints}`,
      summary: summaries[summaryIndex],
      sourceReceiptIds,
      createdAt: shapeTimestamp(i, 45_000),
      metadata: { fixture: "production-shape", tools: [SHAPE_TOOLS[i % SHAPE_TOOLS.length], SHAPE_TOOLS[(i * 7 + 3) % SHAPE_TOOLS.length]] }
    };
    if (i % shape.embeddedObservationEvery === 0) {
      observation.embedding = Array.from({ length: shape.embeddingDims }, () => Math.round((rand() * 2 - 1) * 1e6) / 1e6);
      observation.embeddingProvenance = { provider: "bench", model: "production-shape", inputVersion: "bench.v1", dims: shape.embeddingDims };
    }
    ds.skillForgeObservations.push(observation);
  }

  for (let i = 0; i < shape.receipts; i += 1) {
    const startedAt = shapeTimestamp(i, 20_000);
    const toolName = SHAPE_TOOLS[i % SHAPE_TOOLS.length];
    ds.receipts.push({
      ...pick("receipts", i),
      id: `ps_receipt_${i}`,
      workspaceId: WS,
      projectId: PROJ,
      actorId: actorFor(i).actorId,
      sessionId: sessionId(i % shape.sessions),
      toolName,
      status: i % 23 === 0 ? "failed" : "executed",
      startedAt,
      completedAt: startedAt,
      safeSummary: {
        decision: shapeText(rand, 60),
        argDigest: shapeText(rand, shapeInt(rand, 300, 500)),
        resultDigest: shapeText(rand, shapeInt(rand, 350, 550))
      },
      // Replaces the cloned demo row's metadata, which names a credential reference.
      metadata: { fixture: "production-shape" }
    });
  }

  for (let i = 0; i < shape.hookEvents; i += 1) {
    const eventName = SHAPE_HOOK_EVENTS[i % SHAPE_HOOK_EVENTS.length];
    const toolEvent = eventName === "PreToolUse" || eventName === "PostToolUse";
    const { toolName: _demoTool, receiptId: _demoReceipt, approvalId: _demoApproval, ...row } = pick("hookEvents", i);
    ds.hookEvents.push({
      ...row,
      id: `ps_hook_${i}`,
      workspaceId: WS,
      projectId: PROJ,
      scope: "project",
      // Owned by the benched actor: the hook's retrieval only ranks chats it may read.
      actorId: "agent_claude_code",
      surface: SURFACE,
      sessionId: sessionId(i % shape.sessions),
      eventName,
      ...(toolEvent ? { toolName: SHAPE_TOOLS[i % SHAPE_TOOLS.length] } : {}),
      decision: "allow",
      reason: shapeText(rand, shapeInt(rand, 120, 220)),
      createdAt: shapeTimestamp(i, 15_000),
      // Two fields, each under the diagnostics scrubber's 800-char string cap, so the indexed
      // chat text keeps its full ~1 KB instead of being cut.
      metadata: {
        fixture: "production-shape",
        detail: shapeText(rand, shapeInt(rand, 330, 480)),
        outcome: shapeText(rand, shapeInt(rand, 320, 470))
      }
    });
  }

  for (let i = 0; i < shape.approvals; i += 1) {
    const requestedAt = shapeTimestamp(i, 3_600_000);
    const status = i < 4 ? "pending" : i % 5 === 0 ? "rejected" : i % 7 === 0 ? "expired" : "approved";
    ds.approvals.push({
      ...pick("approvals", i),
      id: `ps_approval_${i}`,
      workspaceId: WS,
      projectId: PROJ,
      actorId: actorFor(i).actorId,
      surface: actorFor(i).surface,
      toolName: SHAPE_TOOLS[(i * 3 + 6) % SHAPE_TOOLS.length],
      reason: shapeText(rand, 90),
      details: shapeText(rand, 160),
      status,
      requestHash: `ps_request_hash_${i}`,
      requestedAt,
      ...(status === "approved" || status === "rejected"
        ? { decidedBy: "user_avenox", decidedAt: requestedAt, decisionReason: shapeText(rand, 60) }
        : {})
    });
  }

  for (let i = 0; i < shape.resourceVersions; i += 1) {
    ds.resourceVersions.push({
      ...pick("resourceVersions", i),
      id: `ps_version_${i}`,
      workspaceId: WS,
      projectId: PROJ,
      scope: "project",
      resourceId: `ps_resource_${i % 600}`,
      resourceName: shapeText(rand, 40),
      version: 1 + Math.floor(i / 600),
      status: "superseded",
      contentHash: `ps_version_hash_${i}`,
      snapshot: { namespace: "bench.production-shape", subject: shapeText(rand, 40), content: shapeText(rand, shapeInt(rand, 2_600, 3_400)) },
      changeSummary: shapeText(rand, 120),
      createdAt: shapeTimestamp(i, 30_000)
    });
  }

  for (let i = 0; i < shape.runEvents; i += 1) {
    ds.runEvents.push({
      ...pick("runEvents", i),
      id: `ps_run_event_${i}`,
      workspaceId: WS,
      projectId: PROJ,
      scope: "project",
      sequence: i + 2,
      sessionId: sessionId(i % shape.sessions),
      title: shapeText(rand, 60),
      safePayload: { toolName: SHAPE_TOOLS[i % SHAPE_TOOLS.length], detail: shapeText(rand, shapeInt(rand, 1_300, 1_900)) },
      occurredAt: shapeTimestamp(i, 10_000)
    });
  }

  return ds;
}

/** Counts the shape floors are asserted on (test) and reported with (--json). */
export function productionShapeSummary(dataset) {
  const inScope = (row) => row.workspaceId === WS && (row.projectId === undefined || row.projectId === PROJ);
  const observations = dataset.skillForgeObservations.filter(inScope);
  const receipts = dataset.receipts.filter(inScope);
  const ownedHookEvents = dataset.hookEvents.filter((row) => inScope(row) && row.actorId === "agent_claude_code");
  let records = 0;
  for (const key of Object.keys(dataset)) if (Array.isArray(dataset[key])) records += dataset[key].length;
  return {
    records,
    observations: observations.length,
    distinctSummaries: new Set(observations.map((row) => row.summary)).size,
    embeddedObservations: observations.filter((row) => Array.isArray(row.embedding) && row.embedding.length === PRODUCTION_SHAPE.embeddingDims).length,
    observationSessions: new Set(observations.map((row) => row.sessionId)).size,
    sessions: dataset.sessions.filter(inScope).length,
    receipts: receipts.length,
    hookEvents: ownedHookEvents.length,
    // The two kinds the card sizes: receipts in scope plus hook events ("chats") the benched actor owns.
    searchableReceiptsAndChats: receipts.length + ownedHookEvents.length,
    approvals: dataset.approvals.filter((row) => row.workspaceId === WS).length
  };
}

// The preload is the whole measuring instrument inside the child: one `exit` listener that writes
// the kernel's own accounting for that process to fd 3. It emits three numbers and nothing else,
// so no argument, path or environment value can reach the report.
const RESOURCE_PRELOAD_SOURCE = [
  'import { writeSync } from "node:fs";',
  'process.on("exit", () => {',
  "  try {",
  "    const usage = process.resourceUsage();",
  "    writeSync(3, JSON.stringify({ userUs: usage.userCPUTime, systemUs: usage.systemCPUTime, maxRssKb: usage.maxRSS }));",
  "  } catch {}",
  "});",
  ""
].join("\n");

function writeResourcePreload() {
  const file = join(mkTmp("serai-bench-preload-"), "resource-usage-preload.mjs");
  writeFileSync(file, RESOURCE_PRELOAD_SOURCE);
  return file;
}

// An allowlist, not `...process.env`: hook-start boots the full runtime, and an ambient store
// credential would turn this offline measurement into a live read. Nothing but these reaches the child.
function accountedHookEnv(ctx) {
  const env = {
    SERAI_STORE_MODE: "mirror",
    SERAI_CACHE_DIR: ctx.cache,
    SERAI_ENV_FILE: "/dev/null",
    SERAI_SYNC_DAEMON: "0",
    HOME: ctx.home
  };
  for (const key of ["PATH", "TMPDIR", "LANG", "TZ"]) if (process.env[key] !== undefined) env[key] = process.env[key];
  return env;
}

function spawnAccountedHook(command, env, repo, sessionId, preload) {
  const t0 = performance.now();
  const res = spawnSync(process.execPath, ["--import", preload, hookBin, command, "--surface", SURFACE, "--harness"], {
    input: stdinFor(command, repo, sessionId),
    env,
    cwd: repo,
    encoding: "utf8",
    timeout: 120000,
    stdio: ["pipe", "pipe", "pipe", "pipe"]
  });
  const wallMs = performance.now() - t0;
  let usage;
  try {
    usage = JSON.parse(res.output?.[3] || "");
  } catch {
    usage = undefined;
  }
  return { wallMs, res, usage };
}

function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return +pct(sorted, 50).toFixed(2);
}

/**
 * Fires the five hook events in lifecycle order, one fresh session per iteration, so every Stop
 * closes a session that really had a prompt and a tool call. Per event: p50 wall, p50 CPU
 * (user+system) and p50 max RSS of the hook process.
 */
function benchAccountedEvents(label, ctx, iters, warmup, preload) {
  const env = accountedHookEnv(ctx);
  const samples = Object.fromEntries(ACCOUNTED_EVENTS.map((event) => [event, { wall: [], cpu: [], rss: [], error: "", unaccounted: 0 }]));
  for (let i = -warmup; i < iters; i += 1) {
    const sessionId = `bench_ps_${label}_${i < 0 ? `warm${-i}` : i}`;
    for (const event of ACCOUNTED_EVENTS) {
      const { wallMs, res, usage } = spawnAccountedHook(event, env, ctx.repo, sessionId, preload);
      if (i < 0) continue;
      const bucket = samples[event];
      bucket.wall.push(wallMs);
      if (usage) {
        bucket.cpu.push((usage.userUs + usage.systemUs) / 1000);
        bucket.rss.push(usage.maxRssKb);
      } else {
        bucket.unaccounted += 1;
      }
      if ((res.status !== 0 || res.error) && !bucket.error) {
        bucket.error = `exit=${res.status}${res.signal ? ` signal=${res.signal}` : ""} ${(res.stderr || "").slice(0, 200)}`.trim();
      }
    }
  }
  const out = {};
  for (const event of ACCOUNTED_EVENTS) {
    const bucket = samples[event];
    out[event] = {
      wallP50Ms: median(bucket.wall),
      cpuP50Ms: median(bucket.cpu),
      maxRssP50Kb: bucket.rss.length ? Math.round(median(bucket.rss)) : null,
      n: bucket.wall.length,
      unaccounted: bucket.unaccounted,
      error: bucket.error || null
    };
    const row = out[event];
    log(`  [${label}] ${event.padEnd(13)} wall p50=${row.wallP50Ms}ms  cpu p50=${row.cpuP50Ms}ms  maxRSS p50=${row.maxRssP50Kb}KB (n=${row.n})${row.error ? " ERR=" + row.error : ""}`);
  }
  return out;
}

// The dev launcher stats every .ts under the CLI and core source trees on each fire. Timed here,
// in this process, with the same walk the launcher does.
function benchFreshnessWalk(rounds) {
  const countTs = (dir) => {
    let count = 0;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) count += countTs(join(dir, entry.name));
      else if (entry.name.endsWith(".ts")) count += 1;
    }
    return count;
  };
  const samples = [];
  for (let i = 0; i < rounds; i += 1) {
    const t0 = performance.now();
    Math.max(newestTsSourceMtime(cliSrcDir), newestTsSourceMtime(coreSrcDir));
    samples.push(performance.now() - t0);
  }
  return { p50Ms: median(samples), statCount: countTs(cliSrcDir) + countTs(coreSrcDir), n: samples.length };
}

// Queue a pending backlog through the store's own write path, so the pending-outbox scans the
// prompt and Stop hooks run see real segments, not a hand-written file.
function seedPendingOutbox(cacheDir, count) {
  const store = new core.MirrorSnapshotStore(core.createEmptyDataset(), cacheDir, { clone: false });
  for (let i = 0; i < count; i += 1) {
    store.appendReceipt(core.createReceipt({
      workspaceId: WS, projectId: PROJ, actorId: "agent_claude_code", sessionId: `ps_session_${String(i % PRODUCTION_SHAPE.sessions).padStart(3, "0")}`,
      toolName: "bench.backlog", riskLevel: "read", status: "executed",
      input: { i }
    }));
  }
  return core.readOutboxRecords(cacheDir, core.readSyncState(cacheDir).lastPushedSeq).length;
}

function benchProductionShape(demoDataset, iters, warmup, freshness) {
  const seedIndex = ARGV.indexOf("--seed");
  const seed = seedIndex >= 0 && Number.isInteger(Number(ARGV[seedIndex + 1])) ? Number(ARGV[seedIndex + 1]) : PRODUCTION_SHAPE_DEFAULT_SEED;
  log(`\n=== --fixture production: seeded production-shape mirror (seed=${seed}) ===`);
  const buildStart = performance.now();
  const dataset = productionShapeDataset(seed);
  const summary = productionShapeSummary(dataset);
  const production = setupWarmRepo(dataset);
  const snapshotPath = join(production.cache, "snapshot.json");
  const snapshotBytes = statSync(snapshotPath).size;
  log(`  snapshot ${snapshotBytes} bytes (${(snapshotBytes / 1048576).toFixed(1)} MB), ${summary.records} records: observations=${summary.observations} (distinct summaries=${summary.distinctSummaries}, embedded=${summary.embeddedObservations}, sessions=${summary.observationSessions}) receipts=${summary.receipts} chats=${summary.hookEvents} approvals=${summary.approvals}`);
  if (snapshotBytes < PRODUCTION_SHAPE_MIN_SNAPSHOT_BYTES) {
    throw new Error(`production fixture snapshot is ${snapshotBytes} bytes, below the ${PRODUCTION_SHAPE_MIN_SNAPSHOT_BYTES}-byte floor`);
  }
  const pendingOutbox = seedPendingOutbox(production.cache, PRODUCTION_SHAPE.pendingOutbox);
  const buildMs = +(performance.now() - buildStart).toFixed(0);
  log(`  pending outbox backlog: ${pendingOutbox} records (fixture built in ${buildMs}ms)`);

  const preload = writeResourcePreload();
  const walk = benchFreshnessWalk(9);
  log(`  dev-launcher freshness walk: p50=${walk.p50Ms}ms over ${walk.statCount} source files`);
  log(` per event, lifecycle order, n=${iters} warmup=${warmup} (CPU = user+system of the hook process):`);
  const demoEvents = benchAccountedEvents("demo", setupWarmRepo(demoDataset), iters, warmup, preload);
  const events = benchAccountedEvents("production", production, iters, warmup, preload);
  const snapshotBytesAfter = statSync(snapshotPath).size;
  return {
    seed,
    fixture: {
      snapshotBytes,
      // hook-start may republish the mirror; a shrunken file would mean later events ran on less.
      snapshotBytesAfter,
      minSnapshotBytes: PRODUCTION_SHAPE_MIN_SNAPSHOT_BYTES,
      pendingOutbox,
      buildMs,
      ...summary
    },
    accounting: {
      source: "process.resourceUsage() at child exit (--import preload, fd 3)",
      entrypointMode: freshness.expectedMode,
      // bundle and dist run in the launcher process; source mode re-spawns tsx, which the numbers miss.
      coversHookProcess: freshness.expectedMode !== "source"
    },
    freshnessWalk: walk,
    iters,
    warmup,
    events,
    demoEvents
  };
}

function main() {
  // Validated before the perf gate so a typo fails loudly instead of printing "skipped".
  const fixture = fixtureFlag();
  if (PROFILE_MODE) return profileMain();
  if (!process.env.SERAI_RUN_PERF && !JSON_MODE) {
    console.log("hook-latency benchmark skipped (set SERAI_RUN_PERF=1 to run, or pass --json).");
    return;
  }
  const ds = augmentedDataset();
  const freshness = hookEntrypointFreshness();
  let recs = 0; for (const k of Object.keys(ds)) if (Array.isArray(ds[k])) recs += ds[k].length;

  log("\n=== Baseline (measured remote path, report §2.1) ===");
  log("  hook-prompt 12000–57000ms | hook-pretool ~2800ms | hook-posttool ~3900ms (all network-bound)");
  log(`\n=== Entrypoint freshness ===\n  expectedMode=${freshness.expectedMode} bundleFresh=${freshness.bundleFresh} distFresh=${freshness.distFresh}`);

  log("\n=== Part B: local-first hot path (warm mirror read + getContext + outbox write; ZERO network) ===");
  const hpDemo = benchHotPath("demo", ds, 300, 30);
  const hpBreakdown = benchHotPathBreakdown("demo", ds, 300, 30);
  const syncRegistry = benchSyncRegistry("demo", 500, 40);

  log("\n=== Part A: real hook process wall time (deployed entrypoint, SERAI_ENV_FILE=/dev/null ⇒ zero network) ===");
  const warm = setupWarmRepo(ds);
  const cold = setupWarmRepo(null); // empty mirror = cold-start laptop (designed degrade)
  log(" warm mirror (synced laptop — full context injection):");
  const aPrompt = benchProcess("warm", "hook-prompt", warm, ITERS, WARMUP);
  const aPre = benchProcess("warm", "hook-pretool", warm, ITERS, WARMUP);
  const aPost = benchProcess("warm", "hook-posttool", warm, ITERS, WARMUP);
  log(" cold mirror (fresh laptop, daemon not yet synced — degrades, still no network):");
  const aCold = benchProcess("cold", "hook-prompt", cold, Math.min(20, ITERS), Math.min(3, WARMUP));

  log("\n=== Acceptance (PRD §7.2) ===");
  log(`  hot-path p50<50ms:  ${hpDemo.p50}ms  ${hpDemo.p50 < 50 ? "PASS" : "FAIL"}`);
  log(`  hot-path p99<150ms: ${hpDemo.p99}ms  ${hpDemo.p99 < 150 ? "PASS" : "FAIL"}`);
  log(`  warm process materially faster than remote baseline (prompt p50 ${aPrompt.p50}ms vs 12000–57000ms): ${aPrompt.p50 < 2000 ? "PASS" : "FAIL"} (${Math.round(12000 / aPrompt.p50)}–${Math.round(57000 / aPrompt.p50)}× faster)`);
  log(`  zero-network (warm hook served context with NO Supabase env, exit 0 + non-empty injection): ${aPrompt.firstStdoutLen > 0 && !aPrompt.anyError ? "PASS" : "FAIL (stdout0=" + aPrompt.firstStdoutLen + "B err=" + aPrompt.anyError + ")"}`);
  log("\n  NOTE: warm process residual is node startup + the slim hub-hook import graph (incl. the @serai/core barrel), the slim-hook-entrypoint lane (PRD App.B) — NOT oclif and NOT the dev-launcher freshness check (a few ms; measured by --fixture production). Local-first removed the 12–57s network (see hot path + cold≈warm).");

  // Opt-in, after every demo measurement so the default series are taken exactly as before.
  const productionShape = fixture === "production" ? benchProductionShape(ds, ITERS, WARMUP, freshness) : undefined;

  // --json: emit one machine-readable object on stdout for system-eval ingestion.
  // warm = the hook-prompt (UserPromptSubmit) warm series — the heaviest, most
  // defensible per-hook felt latency; hotPath = the isolated local-first hot path.
  if (JSON_MODE) {
    const report = {
      scenario: "cli.hook-latency",
      generatedAt: new Date().toISOString(),
      codeVersion: resolveCodeVersion(),
      measurementConfig: {
        iterations: ITERS, warmup: WARMUP, hotPathIterations: 300, hotPathWarmup: 30,
        percentile: "upper-index.v1", fixture: "augmented-demo-hooks.v1"
      },
      entry: "apps/cli/bin/dev-hook.mjs",
      freshness,
      warm: { p50: aPrompt.p50, p90: aPrompt.p90, p99: aPrompt.p99, min: aPrompt.min, max: aPrompt.max, n: aPrompt.n },
      hotPath: { p50: hpDemo.p50, p99: hpDemo.p99, n: hpDemo.n },
      hotPathBreakdown: {
        construct: { p50: hpBreakdown.construct.p50, p99: hpBreakdown.construct.p99, n: hpBreakdown.construct.n },
        context: { p50: hpBreakdown.context.p50, p99: hpBreakdown.context.p99, n: hpBreakdown.context.n },
        append: { p50: hpBreakdown.append.p50, p99: hpBreakdown.append.p99, n: hpBreakdown.append.n },
        total: { p50: hpBreakdown.total.p50, p99: hpBreakdown.total.p99, n: hpBreakdown.total.n }
      },
      commands: {
        "hook-prompt": { p50: aPrompt.p50, min: aPrompt.min, p90: aPrompt.p90 },
        "hook-pretool": { p50: aPre.p50, min: aPre.min },
        "hook-posttool": { p50: aPost.p50, min: aPost.min }
      },
      syncRegistry: {
        fresh: { p50: syncRegistry.fresh.p50, p99: syncRegistry.fresh.p99, n: syncRegistry.fresh.n },
        rewrite: { p50: syncRegistry.rewrite.p50, p99: syncRegistry.rewrite.p99, n: syncRegistry.rewrite.n }
      },
      coldPrompt: { p50: aCold.p50, min: aCold.min },
      zeroNetwork: aPrompt.firstStdoutLen > 0 && !aPrompt.anyError,
      error: aPrompt.anyError || aPre.anyError || aPost.anyError || null
    };
    // Added only on request: without --fixture production the object above is the whole report.
    if (productionShape) report.productionShape = productionShape;
    process.stdout.write(`${JSON.stringify(report)}\n`);
  }
}

/**
 * Reap anything still pointing at a temp root before we unlink it.
 *
 * Deliberately matches on the COMMAND LINE, not on a pidfile. The failure this exists to
 * prevent (two daemons stranded 2026-07-30 → 2026-08-03) wedged in the tsx/ESM bootstrap
 * before writing a pidfile at all, which is exactly the case the pidfile-shaped reaper in
 * handlers/bench.ts (reapBenchDaemonHome) returns early on. With SERAI_SYNC_DAEMON=0 set in
 * benchProcess() nothing should spawn here any more; this is the belt to that suspenders,
 * and it is what actually catches a pre-pidfile wedge.
 */
function reapProcessesHoldingRoot(root) {
  const self = process.pid;
  const list = () => {
    const out = spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" });
    if (out.status !== 0 || !out.stdout) return [];
    return out.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.includes(root))
      .map((line) => Number.parseInt(line, 10))
      .filter((pid) => Number.isInteger(pid) && pid !== self);
  };
  let pids = list();
  if (pids.length === 0) return;
  for (const pid of pids) { try { process.kill(pid, "SIGTERM"); } catch {} }
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    pids = list();
    if (pids.length === 0) return;
    spawnSync("sleep", ["0.05"]);
  }
  for (const pid of list()) { try { process.kill(pid, "SIGKILL"); } catch {} }
}

// Run only as a script. Importing this module (the structural fixture tests) measures nothing.
function isMainModule() {
  try {
    return process.argv[1] !== undefined && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  try {
    main();
  } catch (error) {
    if (!(error instanceof BenchUsageError)) throw error;
    process.stderr.write(`bench-hook-latency: ${error.message}\n`);
    process.exitCode = 2;
  } finally {
    // Reap BEFORE unlinking: deleting the home out from under a live process is what turned a
    // stray daemon into a three-day orphan whose home no longer existed.
    for (const d of tmpRoots) { try { reapProcessesHoldingRoot(d); } catch {} }
    for (const d of tmpRoots) { try { rmSync(d, { recursive: true, force: true }); } catch {} }
  }
}
