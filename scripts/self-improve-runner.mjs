#!/usr/bin/env node

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const FORBIDDEN_COMMAND_FRAGMENTS = ["db:push", "db push", "supabase", "deploy", "docker"];
const DEFAULT_TIMEBOX_MINUTES = 240;
const MAX_PINNED_LANE_COMMITS = 256;
const COMMAND_TIMEOUT_MS = 5 * 60_000;
const MAX_CAPTURED_OUTPUT_CHARS = 1_000_000;
const PROTECTED_LANE_PATHS = [
  ".serai",
  ".github/workflows",
  "docs/deploy.md",
  "infra",
  "supabase/migrations",
  "packages/bench",
  "scripts/self-improve-runner.mjs",
  "scripts/quality-full.mjs",
  "fleets/self-improve"
];

export function assertNoForbiddenCommands(parts) {
  const rendered = (Array.isArray(parts) ? parts : [parts]).map(String).join(" ").toLowerCase();
  for (const fragment of FORBIDDEN_COMMAND_FRAGMENTS) {
    if (rendered.includes(fragment)) {
      throw new Error(`refusing to compose a forbidden worker command (${fragment})`);
    }
  }
  return true;
}

export function killSwitchPath(projectRoot) {
  return join(resolve(projectRoot), ".serai", "runner.halt");
}

export function parseTimeboxMinutes(value) {
  const parsed = value === undefined ? DEFAULT_TIMEBOX_MINUTES : Number(value);
  if (!Number.isInteger(parsed) || parsed < 30 || parsed > 720) {
    throw new Error("timebox must be an integer between 30 and 720 minutes");
  }
  return parsed;
}

export function classifyAttendOutcome(reason) {
  return reason === "finished" ? "success" : "attention";
}

export const PRIOR_CYCLE_LIMIT = 5;
const PRIOR_CYCLE_TEXT_LIMIT = 240;
export const PRIOR_CYCLE_CLAIM_LIMIT = 16;
// The memory travels as one `hub fleet run --args` argv string, and Linux caps
// a single argument at 128 KiB (MAX_ARG_STRLEN): an argv over it fails the
// launch with E2BIG before the program runs, every night. Keep the memory's
// serialized UTF-8 well under that.
export const PRIOR_CYCLE_ARGS_MAX_BYTES = 32 * 1024;

// Stable key for "the same task" across cycles. The title text itself may be
// redacted before it reaches the program, so the match runs on this key.
export function priorTaskKey(title) {
  const normalized = String(title ?? "").trim().replace(/\s+/g, " ").toLowerCase();
  if (!normalized) return undefined;
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

// Identity of one claimed path: the claim-side twin of priorTaskKey. A claim
// whose text cannot travel past the command guard (a path naming supabase or
// deploy) is shown redacted and matched by this key instead.
export function priorClaimKey(claim) {
  const normalized = String(claim ?? "").trim();
  if (!normalized) return undefined;
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

const PRIOR_CLAIM_KEY = /^[0-9a-f]{16}$/;

// The claims a prior cycle actually wrote to. A reworded title hides the repeat;
// the paths do not, so the selector needs them alongside the title key.
// A claim is a path compared literally, so one over the text limit is dropped,
// never clipped: a clipped path would match nothing.
function clipClaims(value) {
  if (!Array.isArray(value)) return undefined;
  const claims = [...new Set(value.filter((claim) => typeof claim === "string" && claim.trim()).map((claim) => claim.trim()))]
    .filter((claim) => claim.length <= PRIOR_CYCLE_TEXT_LIMIT)
    .sort()
    .slice(0, PRIOR_CYCLE_CLAIM_LIMIT);
  return claims.length > 0 ? claims : undefined;
}

function clipText(value, limit = PRIOR_CYCLE_TEXT_LIMIT) {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text) return undefined;
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

// Typed death class for a cycle. The program tags what it can see (selection,
// executor, review); the runner refines integration failures from the
// integration result so the selector reads a class, not free text.
export const DIED_REASONS = Object.freeze([
  "none",
  "config-invalid",
  "selection-rejected",
  "executor-failed",
  "review-rejected",
  "integration-failed",
  "worktree-drift",
  "cherry-pick-conflict",
  "gate-red",
  "origin-moved",
  "push-failed",
  "post-push-unconfirmed",
  "teardown-failed",
  "kill-switch",
  "timebox",
  "attend-failed",
  "attention-halt",
  "report-missing",
  "unknown"
]);

export function resolveDiedReason({ requested, integration } = {}) {
  const status = typeof requested?.status === "string" ? requested.status : "unknown";
  const asked = typeof requested?.diedReason === "string" && DIED_REASONS.includes(requested.diedReason)
    ? requested.diedReason
    : undefined;
  if (integration && typeof integration === "object") {
    const landed = integration.landed === true;
    const cleanupFailed = integration.cleanup?.status === "failed";
    if (!landed || cleanupFailed) {
      const cls = typeof integration.failureClass === "string" && DIED_REASONS.includes(integration.failureClass)
        ? integration.failureClass
        : undefined;
      if (cls) return cls;
      if (cleanupFailed) return "teardown-failed";
      return asked && asked !== "none" ? asked : "unknown";
    }
    if (status === "succeeded" || status === "supervised-dry-run") return "none";
  }
  if (asked) return asked;
  if (status === "succeeded" || status === "supervised-dry-run") return "none";
  if (status === "skipped") return "kill-switch";
  return "unknown";
}

// The fleet host refuses a program report over 256 KiB (MAX_PROGRAM_REPORT_BYTES
// in apps/cli/src/fleet-program-contract.ts); a larger file is not a digest this
// loop wrote, so it is skipped rather than parsed.
const PRIOR_CYCLE_FILE_MAX_BYTES = 256 * 1024;
const PROGRAM_DIGEST_REPORT = "self-improve-digest.json";

function readDigestFile(path) {
  let stats;
  try {
    stats = lstatSync(path);
  } catch {
    return undefined;
  }
  if (!stats.isFile() || stats.size > PRIOR_CYCLE_FILE_MAX_BYTES) return undefined;
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? { value, stats } : undefined;
  } catch {
    return undefined;
  }
}

// The live cycle digest is the program's ctx.report("self-improve-digest"),
// which the fleet host publishes beside the group manifest
// (publishProgramReport in apps/cli/src/fleet-program-host.ts:
// <group>/reports/self-improve-digest.json). The program cannot date it: a
// resumed program replays its report call and the host accepts only a
// byte-identical replay, so a wall-clock field would fail the resume closed.
// The cycle is therefore dated by the report's publication time and joined with
// the runner's own integration result for the same group here, at read time.
// The program can only tag an integration death "integration-failed"; the
// integration result knows which step died (gate-red, origin-moved, ...), so a
// tagged report's class is refined from it here. A legacy report that carries no
// diedReason stays untagged, and untagged cycles never block reselection.
//
// A self-improve cycle can also end with no readable report at all. The host
// escalates an integration failure inside ctx.integrate, before the program's
// stop() publishes its digest, so `fleet attend` may already say "finished" and
// the runner never halts; the stopping daemon can then refuse the late report,
// or die outright. Such a group is still read here, from what the fleet
// directory holds: the executor lanes' claims from the manifest and, when the
// integration step ran, its result. Without a result it is tagged
// report-missing, which blocks its claims like any other death: a cycle whose
// outcome is unknown must not have its task silently reselected. Only groups
// whose conductor.program.json names the self-improve program count, and a
// report that lands later supersedes this entry on the next fire.
const SELF_IMPROVE_PROGRAM_PATH = /(^|[\\/])fleets[\\/]self-improve[\\/]program\.mjs$/;

function readFleetCycleDigests(root) {
  const fleetsDirectory = join(root, ".serai", "cache", "fleets");
  if (!existsSync(fleetsDirectory)) return { reported: [], unreported: [] };
  const integrationDirectory = join(root, ".serai", "cache", "self-improve", "integration-results");
  const reported = [];
  const unreported = [];
  for (const entry of readdirSync(fleetsDirectory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !SAFE_GROUP_ID.test(entry.name)) continue;
    const groupDirectory = join(fleetsDirectory, entry.name);
    const report = readDigestFile(join(groupDirectory, "reports", PROGRAM_DIGEST_REPORT));
    const integration = readDigestFile(join(integrationDirectory, `${entry.name}.json`))?.value;
    if (report) {
      reported.push({
        ...report.value,
        fanOutGroupId: entry.name,
        createdAt: report.stats.mtime.toISOString(),
        ...(typeof report.value.diedReason === "string"
          ? { diedReason: resolveDiedReason({ requested: report.value, integration }) }
          : {}),
        ...(integration ? { integration } : {})
      });
      continue;
    }
    const unreportedCycle = readUnreportedCycle(groupDirectory, entry.name, integration);
    if (unreportedCycle) unreported.push(unreportedCycle);
  }
  return { reported, unreported };
}

function readUnreportedCycle(groupDirectory, groupId, integration) {
  const programRun = readDigestFile(join(groupDirectory, "conductor.program.json"));
  if (typeof programRun?.value.programPath !== "string" || !SELF_IMPROVE_PROGRAM_PATH.test(programRun.value.programPath)) {
    return undefined;
  }
  const manifest = readDigestFile(join(groupDirectory, "manifest.json"))?.value;
  const lanes = Array.isArray(manifest?.lanes) ? manifest.lanes : [];
  const claims = clipClaims(lanes
    .filter((lane) => /^executor-[12]$/.test(String(lane?.laneId ?? "")))
    .flatMap((lane) => (Array.isArray(lane.laneClaims) ? lane.laneClaims : [])));
  const createdAt = typeof manifest?.createdAt === "string" && Number.isFinite(Date.parse(manifest.createdAt))
    ? manifest.createdAt
    : programRun.stats.mtime.toISOString();
  const landed = integration?.landed === true;
  const requested = landed ? { status: "succeeded", diedReason: "none" } : { status: "failed", diedReason: "report-missing" };
  return {
    fanOutGroupId: groupId,
    createdAt,
    status: requested.status,
    landed,
    diedReason: resolveDiedReason({ requested, integration }),
    reason: "the cycle ended without publishing its digest",
    ...(claims ? { selectedClaims: claims } : {}),
    ...(integration ? { integration } : {})
  };
}

// Runner-owned digests: the kill-switch skip the timer writes itself.
function readRunnerCycleDigests(root) {
  const directory = join(root, ".serai", "cache", "self-improve", "digests");
  if (!existsSync(directory)) return [];
  const digests = [];
  for (const entry of readdirSync(directory)) {
    if (!entry.endsWith(".json")) continue;
    const digest = readDigestFile(join(directory, entry))?.value;
    // A createdAt that is not a date would sort as text and could pin itself
    // above every real cycle for as long as the file exists.
    if (!digest || typeof digest.createdAt !== "string" || !Number.isFinite(Date.parse(digest.createdAt))) continue;
    digests.push({
      ...digest,
      fanOutGroupId: typeof digest.fanOutGroupId === "string" ? digest.fanOutGroupId : entry.slice(0, -".json".length)
    });
  }
  return digests;
}

// Failure memory for the selector: the most recent cycles, reduced to the
// fields that say what was tried and why it died. The program's report and the
// integration result stay the audit record; this is a bounded, read-only
// projection of them.
export function summarizePriorCycles(projectRoot, { limit = PRIOR_CYCLE_LIMIT } = {}) {
  const root = resolve(projectRoot);
  // One entry per cycle. The program's own report wins over a runner digest
  // that names the same group, and a runner digest (a halt the runner recorded
  // with its class) wins over an entry read from a group with no report.
  const byGroup = new Map();
  const fleetCycles = readFleetCycleDigests(root);
  for (const digest of [...fleetCycles.unreported, ...readRunnerCycleDigests(root), ...fleetCycles.reported]) {
    byGroup.set(digest.fanOutGroupId, digest);
  }
  const cycles = [];
  for (const digest of byGroup.values()) {
    const integration = digest.integration && typeof digest.integration === "object" ? digest.integration : undefined;
    cycles.push({
      fanOutGroupId: digest.fanOutGroupId,
      createdAt: digest.createdAt,
      status: clipText(digest.status) ?? "unknown",
      // The program stops with landed:false whenever integrate() exits non-zero,
      // which includes a teardown that failed after the push landed. The
      // integration result is the authority on whether the change reached main.
      landed: digest.landed === true || integration?.landed === true,
      ...(typeof digest.diedReason === "string" && DIED_REASONS.includes(digest.diedReason) ? { diedReason: digest.diedReason } : {}),
      ...(clipText(digest.selectedTask) ? { selectedTask: clipText(digest.selectedTask), selectedTaskKey: priorTaskKey(digest.selectedTask) } : {}),
      ...(clipClaims(digest.selectedClaims) ? { selectedClaims: clipClaims(digest.selectedClaims) } : {}),
      ...(clipText(digest.reason) ? { reason: clipText(digest.reason) } : {}),
      ...(integration && clipText(integration.status) ? { integrationStatus: clipText(integration.status) } : {}),
      ...(integration && clipText(integration.error) ? { integrationError: clipText(integration.error) } : {})
    });
  }
  cycles.sort(newestFirst);
  // A cycle that names its task is what the "died here" rule needs, so it keeps
  // its slot: cycles without a task (a kill-switch skip, a rejected selection)
  // only fill the slots task-bearing cycles leave free. Otherwise five skipped
  // nights would push a dead task out of memory and silently lift its block.
  const bound = Math.max(0, limit);
  const named = cycles.filter(namesPriorTask).slice(0, bound);
  const unnamed = cycles.filter((cycle) => !namesPriorTask(cycle)).slice(0, bound - named.length);
  return [...named, ...unnamed].sort(newestFirst);
}

// By instant, not by text: an offset timestamp orders by when it happened.
function newestFirst(a, b) {
  return Date.parse(b.createdAt) - Date.parse(a.createdAt);
}

function namesPriorTask(cycle) {
  return typeof cycle.selectedTask === "string" || Array.isArray(cycle.selectedClaims);
}

// assertNoForbiddenCommands scans the whole rendered invocation, and the digest
// text we now carry is a *description* of a past failure: a legitimate reason
// naming "deploy" or "supabase" must not be read as an attempt to run one and
// abort the nightly cycle. Redact the fragments out of the free text instead.
//
// selectedClaims are repo paths the program compares literally, and
// packages/core/src/supabase-store.ts or scripts/deploy.mjs are legitimate
// ones. Dropping such a claim made the claim match blind for every path that
// names a guarded word; rewriting it alone would invent a path that matches
// nothing. So the claim is shown with the command fragment redacted (a real
// claim can never contain "[", so the display never matches by accident) and
// its identity travels as a key in redactedClaimKeys.
//
// The guard lowercases what it scans, while the redaction regex does not fold
// compatibility characters: a title written with a Kelvin sign (U+212A)
// slipped past redaction as "docKer" and then tripped the guard. Free text is
// folded to NFKC first so both see the same letters; claims are never folded
// (that would rewrite the path), a claim is dropped when either its raw or its
// folded spelling carries a fragment.
function redactText(value) {
  let text = value.normalize("NFKC");
  for (const fragment of FORBIDDEN_COMMAND_FRAGMENTS) {
    text = text.replace(new RegExp(fragment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), "[redacted]");
  }
  // Whatever still trips the guard is neutralised whole: memory is advisory.
  // Check the view the guard actually scans, the JSON-rendered args: a control
  // character renders as \u00XX, so U+001D followed by "eploy" reads "deploy"
  // there and nowhere in the raw text. Checked raw, such a field passed here and
  // then tripped the per-entry guard, which dropped the whole cycle, title key
  // and all, and lifted its block.
  if (!passesCommandGuard(JSON.stringify(text))) return "[redacted]";
  return clipText(text) ?? text;
}

function hasForbiddenFragment(value) {
  const raw = String(value);
  const spellings = [raw.toLowerCase(), raw.normalize("NFKC").toLowerCase()];
  return FORBIDDEN_COMMAND_FRAGMENTS.some((fragment) => spellings.some((spelling) => spelling.includes(fragment)));
}

function claimTravelsVerbatim(claim) {
  return !hasForbiddenFragment(claim) && passesCommandGuard(JSON.stringify(claim));
}

function redactForbiddenFragments(cycles) {
  return cycles.map((cycle) => {
    const projected = {};
    const redactedClaimKeys = new Set();
    for (const [key, value] of Object.entries(cycle ?? {})) {
      if (key === "selectedClaims" && Array.isArray(value)) {
        const shown = [];
        for (const claim of value
          .filter((claim) => typeof claim === "string" && claim.trim() && claim.length <= PRIOR_CYCLE_TEXT_LIMIT)
          .slice(0, PRIOR_CYCLE_CLAIM_LIMIT)) {
          if (claimTravelsVerbatim(claim)) {
            shown.push(claim);
          } else {
            shown.push(redactText(claim));
            redactedClaimKeys.add(priorClaimKey(claim));
          }
        }
        if (shown.length > 0) projected[key] = shown;
        continue;
      }
      if (key === "redactedClaimKeys" && Array.isArray(value)) {
        for (const claimKey of value) if (typeof claimKey === "string" && PRIOR_CLAIM_KEY.test(claimKey)) redactedClaimKeys.add(claimKey);
        continue;
      }
      projected[key] = typeof value === "string" ? redactText(value) : value;
    }
    if (redactedClaimKeys.size > 0) projected.redactedClaimKeys = [...redactedClaimKeys].sort().slice(0, PRIOR_CYCLE_CLAIM_LIMIT);
    return projected;
  });
}

function passesCommandGuard(value) {
  try {
    assertNoForbiddenCommands(typeof value === "string" ? value : JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

// Memory is advisory and must never stop a night. A throw from
// composeFleetRunInvocation writes no new digest, so the entry that caused it
// would stay among the newest and wedge every later night too. Whatever
// survives redaction still gets the real guard, per entry, and an entry that
// would trip it (a forbidden key, say) is dropped instead. The oldest entries
// then go until the payload fits the argv budget.
function priorCyclesForArgs(priorCycles) {
  if (!Array.isArray(priorCycles) || priorCycles.length === 0) return [];
  const kept = redactForbiddenFragments(priorCycles.slice(0, PRIOR_CYCLE_LIMIT)).filter(passesCommandGuard);
  while (kept.length > 0 && Buffer.byteLength(JSON.stringify(kept), "utf8") > PRIOR_CYCLE_ARGS_MAX_BYTES) kept.pop();
  return kept;
}

export function composeFleetRunInvocation({ projectRoot, baseCommit, profile = "server", timeboxMinutes = DEFAULT_TIMEBOX_MINUTES, priorCycles = [] }) {
  const root = resolve(projectRoot);
  const program = join(root, "fleets", "self-improve", "program.mjs");
  const policy = join(root, "fleets", "self-improve", "policy.json");
  const memory = priorCyclesForArgs(priorCycles);
  const args = JSON.stringify({
    timeboxMinutes,
    maxExecutorLanes: 2,
    fullGate: "pnpm verify:full",
    ...(memory.length > 0 ? { priorCycles: memory } : {})
  });
  const invocation = {
    command: "hub",
    args: [
      "fleet", "run",
      "--program", program,
      "--args", args,
      "--policy", policy,
      "--profile", profile,
      "--projectRoot", root,
      "--baseCommit", baseCommit,
      "--fleetDir", join(root, ".serai", "cache", "self-improve", "lanes"),
      // Project default since 2026-09-05: codex delegate lanes run gpt-6-astra
      // (packages/core/src/fleet-lanes.ts DEFAULT_CODEX_FLEET_MODEL).
      "--model", "gpt-6-astra",
      "--reasoning", "low",
      "--json"
    ]
  };
  assertNoForbiddenCommands([invocation.command, ...invocation.args]);
  return invocation;
}

function parseOptions(argv) {
  const options = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (!value.startsWith("--")) {
      options._.push(value);
      continue;
    }
    const key = value.slice(2);
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) options[key] = true;
    else {
      options[key] = next;
      index += 1;
    }
  }
  return options;
}

function safeError(error) {
  return error instanceof Error ? error.message : String(error);
}

export function runInvocation(command, args, { cwd, timeoutMs = COMMAND_TIMEOUT_MS, env = process.env } = {}) {
  assertNoForbiddenCommands([command, ...args]);
  return new Promise((resolvePromise, rejectPromise) => {
    let stdout = "";
    let stderr = "";
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let settled = false;
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true
    });
    const finish = (result, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) rejectPromise(error);
      else resolvePromise(result);
    };
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
      const error = new Error(`${basename(command)} timed out`);
      error.code = "TIMEOUT";
      finish(undefined, error);
    }, timeoutMs);
    child.stdout?.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      const remaining = MAX_CAPTURED_OUTPUT_CHARS - stdout.length;
      if (text.length > remaining) stdoutTruncated = true;
      if (remaining > 0) stdout += text.slice(0, remaining);
    });
    child.stderr?.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      const remaining = MAX_CAPTURED_OUTPUT_CHARS - stderr.length;
      if (text.length > remaining) stderrTruncated = true;
      if (remaining > 0) stderr += text.slice(0, remaining);
    });
    child.once("error", (error) => finish(undefined, error));
    child.once("exit", (code, signal) => finish({
      code: code ?? 1,
      signal,
      stdout,
      stderr,
      stdoutTruncated,
      stderrTruncated
    }));
  });
}

async function runChecked(command, args, options) {
  const result = await runInvocation(command, args, options);
  if (result.code !== 0) throw new Error(`${basename(command)} exited ${result.code}`);
  return result.stdout.trim();
}

function parseJsonOutput(value, label) {
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`${label} did not return JSON`);
  }
}

function readJson(path, label = path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`could not read ${label}`);
  }
}

const SAFE_GROUP_ID = /^[a-z0-9-]{8,80}$/i;

function safeGroupId(value) {
  const group = String(value ?? "").trim();
  if (!SAFE_GROUP_ID.test(group)) throw new Error("manifest has an unsafe fanOutGroupId");
  return group;
}

function assertInside(root, candidate, label) {
  const rel = relative(realpathSync(root), realpathSync(candidate));
  if (rel.startsWith("..") || isAbsolute(rel)) throw new Error(`${label} is outside the project worktree set`);
}

function writeDigestFiles(projectRoot, groupId, payload) {
  const directory = join(projectRoot, ".serai", "cache", "self-improve", "digests");
  mkdirSync(directory, { recursive: true });
  const safeId = safeGroupId(groupId);
  const jsonPath = join(directory, `${safeId}.json`);
  const markdownPath = join(directory, `${safeId}.md`);
  writeFileSync(jsonPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  const lines = [
    `# Self-improvement cycle ${safeId}`,
    "",
    `- Status: ${payload.status}`,
    `- Created: ${payload.createdAt}`,
    `- Landed: ${payload.landed === true ? "yes" : "no"}`,
    ...(payload.selectedTask ? [`- Selected task: ${payload.selectedTask}`] : []),
    ...(payload.diedReason ? [`- Died reason: ${payload.diedReason}`] : []),
    ...(payload.reason ? [`- Reason: ${payload.reason}`] : []),
    ...(payload.integration ? [`- Integration: ${JSON.stringify(payload.integration)}`] : []),
    ""
  ];
  writeFileSync(markdownPath, `${lines.join("\n")}\n`, "utf8");
  return { jsonPath, markdownPath };
}

// The runner halted a launched cycle (wall-clock timebox, attend failure, a
// conductor halt) and the program never published its digest, so nothing would
// remember the cycle and a task that times out would be reselected every night.
// Record it from what the manifest still knows: the executor lanes' claims,
// which the program's claim match treats as the task's identity. Best effort:
// this never masks the error that stopped the night.
function recordHaltedCycle(projectRoot, manifestPath, diedReason, reason, warn) {
  try {
    const manifestFile = resolve(projectRoot, manifestPath);
    if (existsSync(join(dirname(manifestFile), "reports", PROGRAM_DIGEST_REPORT))) return;
    const manifest = readJson(manifestFile, "fleet manifest");
    const groupId = safeGroupId(manifest.fanOutGroupId ?? basename(dirname(manifestFile)));
    const lanes = Array.isArray(manifest.lanes) ? manifest.lanes : [];
    const claims = clipClaims(lanes
      .filter((lane) => /^executor-[12]$/.test(String(lane?.laneId ?? "")))
      .flatMap((lane) => (Array.isArray(lane.laneClaims) ? lane.laneClaims : [])));
    writeDigestFiles(projectRoot, groupId, {
      schemaVersion: 1,
      fanOutGroupId: groupId,
      status: "failed",
      diedReason,
      landed: false,
      reason: clipText(reason) ?? diedReason,
      ...(claims ? { selectedClaims: claims } : {}),
      createdAt: new Date().toISOString()
    });
  } catch (error) {
    warn(`[self-improve-runner] could not record the halted cycle: ${safeError(error)}\n`);
  }
}

async function integrationResultPath(projectRoot, groupId) {
  const directory = join(projectRoot, ".serai", "cache", "self-improve", "integration-results");
  mkdirSync(directory, { recursive: true });
  return join(directory, `${safeGroupId(groupId)}.json`);
}

export function parsePinnedLanes(encoded) {
  let decoded;
  try {
    decoded = JSON.parse(Buffer.from(String(encoded ?? ""), "base64").toString("utf8"));
  } catch {
    throw new Error("lane pins must be valid base64-encoded JSON");
  }
  if (!Array.isArray(decoded) || decoded.length < 1 || decoded.length > 2) {
    throw new Error("lane pins must contain executor-1 and optionally executor-2");
  }
  const laneIds = new Set();
  const commitIds = new Set();
  const parsed = decoded.map((pin) => {
    const laneId = typeof pin?.laneId === "string" ? pin.laneId.trim() : "";
    const headSha = typeof pin?.headSha === "string" ? pin.headSha.trim() : "";
    const commits = Array.isArray(pin?.commits)
      ? pin.commits.map((value) => typeof value === "string" ? value.trim() : "")
      : [];
    const claims = Array.isArray(pin?.claims)
      ? pin.claims.map((value) => typeof value === "string" ? value : "")
      : [];
    if (!/^executor-[12]$/.test(laneId) || laneIds.has(laneId)) {
      throw new Error("lane pins contain an invalid or duplicate executor lane");
    }
    if (
      !/^[a-f0-9]{40}$/i.test(headSha) ||
      commits.length > MAX_PINNED_LANE_COMMITS ||
      new Set(commits).size !== commits.length ||
      commits.some((sha) => !/^[a-f0-9]{40}$/i.test(sha))
    ) {
      throw new Error(`lane pin ${laneId} must use full commit SHAs`);
    }
    if (commits.length === 0 || commits.at(-1) !== headSha) {
      throw new Error(`lane pin ${laneId} commit set must be non-empty and end at its head`);
    }
    if (claims.length === 0 || claims.length > 64) {
      throw new Error(`lane pin ${laneId} must preserve its bounded writable claims`);
    }
    claims.forEach((claim) => parseStrictLaneClaim(laneId, claim));
    if (commits.some((sha) => commitIds.has(sha))) {
      throw new Error("lane pins must not repeat a commit across executors");
    }
    commits.forEach((sha) => commitIds.add(sha));
    laneIds.add(laneId);
    return { laneId, headSha, commits, claims };
  });
  if (
    parsed[0]?.laneId !== "executor-1" ||
    (parsed.length === 2 && parsed[1]?.laneId !== "executor-2")
  ) {
    throw new Error("lane pins must be ordered executor-1 then optional executor-2");
  }
  return parsed;
}

function parseStrictLaneClaim(laneId, rawClaim) {
  if (typeof rawClaim !== "string" || rawClaim !== rawClaim.trim()) {
    throw new Error(`lane pin ${laneId} has an invalid claim`);
  }
  const recursive = rawClaim.endsWith("/**");
  const base = recursive ? rawClaim.slice(0, -3) : rawClaim;
  if (
    !base ||
    rawClaim.includes("*") !== recursive ||
    (recursive && base.includes("*")) ||
    ["?", "[", "]", "{", "}", "(", ")", "!"].some((character) => rawClaim.includes(character))
  ) {
    throw new Error(`lane pin ${laneId} claims must be literal paths or end in /**`);
  }
  assertSafeRepoPath(laneId, base);
  return { base, recursive };
}

function assertSafeRepoPath(laneId, path) {
  if (
    !path ||
    path.startsWith("/") ||
    path.includes("\\") ||
    path.includes("\0") ||
    path.split("/").some((segment) => !segment || segment === "." || segment === "..")
  ) {
    throw new Error(`lane pin ${laneId} contains an unsafe path`);
  }
}

function isProtectedLanePath(path) {
  const lower = path.toLowerCase();
  if (lower === ".env" || lower.startsWith(".env.")) return true;
  if (lower.startsWith("scripts/deploy")) return true;
  return PROTECTED_LANE_PATHS.some((protectedPath) =>
    lower === protectedPath || lower.startsWith(`${protectedPath}/`)
  );
}

export function assertPinnedChangedPaths(laneId, nameStatus, claims) {
  const normalizedClaims = claims.map((claim) => parseStrictLaneClaim(laneId, claim));
  const fields = nameStatus.split("\0");
  if (fields.at(-1) === "") fields.pop();
  for (let index = 0; index < fields.length;) {
    const status = fields[index++] ?? "";
    if (!/^[ACDMRTUXB][0-9]*$/.test(status)) {
      throw new Error(`${laneId} changed-path status is malformed`);
    }
    const pathCount = status.startsWith("R") || status.startsWith("C") ? 2 : 1;
    if (index + pathCount > fields.length) throw new Error(`${laneId} changed-path record is malformed`);
    for (let pathIndex = 0; pathIndex < pathCount; pathIndex += 1) {
      const path = fields[index++];
      assertSafeRepoPath(laneId, path);
      if (isProtectedLanePath(path)) throw new Error(`${laneId} committed protected path ${path}`);
      if (!normalizedClaims.some((claim) =>
        path === claim.base || (claim.recursive && path.startsWith(`${claim.base}/`))
      )) {
        throw new Error(`${laneId} committed path outside its claims: ${path}`);
      }
    }
  }
}

export async function verifyPinnedLaneWorktrees(lanes, baseCommit, runtime = {}) {
  const checked = runtime.runChecked ?? runChecked;
  const invoked = runtime.runInvocation ?? runInvocation;
  for (const lane of lanes) {
    const dirty = await checked("git", ["status", "--porcelain"], { cwd: lane.worktreePath });
    if (dirty) throw new Error(`${lane.laneId} worktree is not clean`);
    const headSha = await checked("git", ["rev-parse", "HEAD"], { cwd: lane.worktreePath });
    if (headSha !== lane.headSha) {
      throw new Error(`${lane.laneId} changed after review (pinned ${lane.headSha}, live ${headSha})`);
    }
    const ancestry = await invoked("git", ["merge-base", "--is-ancestor", baseCommit, lane.headSha], {
      cwd: lane.worktreePath
    });
    if (ancestry.code !== 0) throw new Error(`${lane.laneId} is not descended from the frozen fleet base`);
    const countText = await checked(
      "git",
      ["rev-list", "--count", `${baseCommit}..${lane.headSha}`],
      { cwd: lane.worktreePath }
    );
    const commitCount = /^(0|[1-9][0-9]*)$/.test(countText)
      ? Number.parseInt(countText, 10)
      : Number.NaN;
    if (
      !Number.isSafeInteger(commitCount) ||
      commitCount < 0 ||
      commitCount > MAX_PINNED_LANE_COMMITS ||
      commitCount !== lane.commits.length
    ) {
      throw new Error(`${lane.laneId} commit count is outside the immutable lane bound`);
    }
    const merges = await checked(
      "git",
      ["rev-list", "--merges", `${baseCommit}..${lane.headSha}`],
      { cwd: lane.worktreePath }
    );
    if (merges.trim()) throw new Error(`${lane.laneId} history contains a merge commit`);
    const commitText = await checked(
      "git",
      ["log", "--reverse", "--format=%H", `${baseCommit}..${lane.headSha}`],
      { cwd: lane.worktreePath }
    );
    const commits = commitText.split(/\s+/).map((value) => value.trim()).filter(Boolean);
    if (commits.length !== lane.commits.length || commits.some((sha, index) => sha !== lane.commits[index])) {
      throw new Error(`${lane.laneId} commit set changed after review`);
    }
    const changed = await invoked(
      "git",
      ["diff", "--name-status", "-z", "--find-renames", `${baseCommit}..${lane.headSha}`, "--"],
      { cwd: lane.worktreePath }
    );
    if (changed.code !== 0) throw new Error(`${lane.laneId} changed-path inspection failed`);
    if (changed.stdoutTruncated) {
      throw new Error(`${lane.laneId} changed-path inspection output was truncated`);
    }
    assertPinnedChangedPaths(lane.laneId, changed.stdout, lane.claims);
    for (const commit of commits) {
      const commitChanged = await invoked(
        "git",
        ["diff-tree", "--root", "--name-status", "-z", "--find-renames", "-r", "--no-commit-id", commit, "--"],
        { cwd: lane.worktreePath }
      );
      if (commitChanged.code !== 0) {
        throw new Error(`${lane.laneId} changed-path inspection failed for commit ${commit}`);
      }
      if (commitChanged.stdoutTruncated) {
        throw new Error(`${lane.laneId} changed-path inspection output was truncated for commit ${commit}`);
      }
      assertPinnedChangedPaths(lane.laneId, commitChanged.stdout, lane.claims);
    }
  }
}

export async function verifyIntegrationWorktreeState(
  worktreePath,
  { label, expectedHead } = {},
  runtime = {}
) {
  const checked = runtime.runChecked ?? runChecked;
  const stage = typeof label === "string" && label.trim() ? label.trim() : "integration";
  const dirty = await checked(
    "git",
    ["status", "--porcelain=v1", "--untracked-files=all"],
    { cwd: worktreePath }
  );
  if (dirty) throw new Error(`${stage} integration worktree is not clean`);
  const head = await checked("git", ["rev-parse", "HEAD"], { cwd: worktreePath });
  if (!/^[a-f0-9]{40}$/i.test(head)) throw new Error(`${stage} integration worktree has no full HEAD`);
  if (expectedHead !== undefined && head !== expectedHead) {
    throw new Error(`integration worktree HEAD changed ${stage} (expected ${expectedHead}, live ${head})`);
  }
  return head;
}

// The integration step is the one runner path that cannot be exercised against
// real git without pushing to origin. Thread the same optional runtime seam the
// pinned-lane verifier already uses so a test can script git, the full gate,
// stdout, and the exit-code side effect. Every default is the real thing, so
// the production path is byte-for-byte what it was.
export async function integrate(options, runtime = {}) {
  const checked = runtime.runChecked ?? runChecked;
  const invoked = runtime.runInvocation ?? runInvocation;
  const write = runtime.stdout ?? ((text) => process.stdout.write(text));
  const onFailure = runtime.onFailure ?? (() => { process.exitCode = 1; });
  if (typeof options.manifest !== "string" || typeof options["lane-pins-base64"] !== "string" || typeof options["full-gate-base64"] !== "string") {
    throw new Error("integrate requires --manifest, --lane-pins-base64, and --full-gate-base64");
  }
  const manifestPath = resolve(options.manifest);
  const projectRoot = await checked("git", ["rev-parse", "--show-toplevel"], { cwd: process.cwd() });
  const manifest = readJson(manifestPath, "fleet manifest");
  const groupId = safeGroupId(manifest.fanOutGroupId);
  const lanePins = parsePinnedLanes(options["lane-pins-base64"]);
  const fullGate = Buffer.from(options["full-gate-base64"], "base64").toString("utf8").trim();
  if (!fullGate || fullGate.includes("\n") || fullGate.includes("\r")) throw new Error("full gate must be one non-empty command line");
  if (fullGate !== "pnpm verify:full") throw new Error("v0 full gate is frozen to pnpm verify:full");
  assertNoForbiddenCommands(fullGate);

  const programRun = readJson(join(dirname(manifestPath), "conductor.program.json"), "conductor program run");
  const baseCommit = String(programRun.baseCommit ?? "");
  if (!/^[a-f0-9]{40}$/i.test(baseCommit)) throw new Error("conductor program has no canonical base commit");
  const lanes = lanePins.map((pin) => {
    const lane = manifest.lanes?.find((item) => item.laneId === pin.laneId);
    if (!lane?.worktreePath) throw new Error(`manifest is missing worktree for ${pin.laneId}`);
    if (
      !Array.isArray(lane.laneClaims) ||
      lane.laneClaims.length !== pin.claims.length ||
      lane.laneClaims.some((claim, index) => claim !== pin.claims[index])
    ) {
      throw new Error(`manifest claims changed after ${pin.laneId} settlement`);
    }
    const worktreePath = resolve(lane.worktreePath);
    assertInside(projectRoot, worktreePath, pin.laneId);
    return { ...pin, worktreePath };
  });

  // Second, process-boundary drift check. Keep it ahead of result-directory
  // creation, fetch, worktree creation, cherry-pick, push, or any other
  // runner-owned mutation.
  await verifyPinnedLaneWorktrees(lanes, baseCommit, runtime);

  const resultPath = await integrationResultPath(projectRoot, groupId);
  const result = {
    schemaVersion: 1,
    fanOutGroupId: groupId,
    status: "failed",
    landed: false,
    pushed: false,
    executorLanes: lanePins.map((pin) => pin.laneId),
    startedAt: new Date().toISOString()
  };
  const integrationParent = join(projectRoot, ".serai", "cache", "self-improve", "integration-worktrees");
  const integrationWorktree = join(integrationParent, `${groupId}-${process.pid}`);
  mkdirSync(integrationParent, { recursive: true });
  if (existsSync(integrationWorktree)) throw new Error("integration worktree path already exists");
  let worktreeAdded = false;
  let cleanupError;
  const classified = (message, failureClass) => Object.assign(new Error(message), { failureClass });
  const classify = async (failureClass, step) => {
    try {
      return await step();
    } catch (error) {
      if (error && typeof error === "object" && !("failureClass" in error)) error.failureClass = failureClass;
      throw error;
    }
  };

  try {
    await checked("git", ["fetch", "origin", "main"], { cwd: projectRoot });
    const frozenOrigin = await checked("git", ["rev-parse", "origin/main"], { cwd: projectRoot });
    result.frozenOrigin = frozenOrigin;

    await checked("git", ["worktree", "add", "--detach", integrationWorktree, frozenOrigin], { cwd: projectRoot });
    worktreeAdded = true;
    await classify("worktree-drift", () => verifyIntegrationWorktreeState(
      integrationWorktree,
      { label: "after creation", expectedHead: frozenOrigin },
      runtime
    ));

    for (const lane of lanes) {
      for (const sha of lane.commits) {
        const picked = await invoked(
          "git",
          ["cherry-pick", "--allow-empty", "--empty=keep", sha],
          { cwd: integrationWorktree, timeoutMs: 10 * 60_000 }
        );
        if (picked.code !== 0) {
          await invoked("git", ["cherry-pick", "--abort"], { cwd: integrationWorktree }).catch(() => undefined);
          throw classified(`${lane.laneId} exact commit ${sha} failed integration`, "cherry-pick-conflict");
        }
      }
    }

    const gateHead = await classify("worktree-drift", () => verifyIntegrationWorktreeState(
      integrationWorktree,
      { label: "before full gate" },
      runtime
    ));
    const gate = await classify("gate-red", () => invoked("/bin/sh", ["-c", fullGate], {
      cwd: integrationWorktree,
      timeoutMs: 120 * 60_000,
      env: { ...process.env, PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin" }
    }));
    if (gate.code !== 0) {
      result.fullGate = { command: fullGate, status: "failed", exitCode: gate.code };
      throw classified(`full gate exited ${gate.code}`, "gate-red");
    }
    await classify("worktree-drift", () => verifyIntegrationWorktreeState(
      integrationWorktree,
      { label: "after full gate", expectedHead: gateHead },
      runtime
    ));
    result.fullGate = { command: fullGate, status: "passed" };

    await checked("git", ["fetch", "origin", "main"], { cwd: projectRoot });
    const currentOrigin = await checked("git", ["rev-parse", "origin/main"], { cwd: projectRoot });
    if (currentOrigin !== frozenOrigin) throw classified("origin/main moved during the frozen full gate", "origin-moved");

    const landedHead = await classify("worktree-drift", () => verifyIntegrationWorktreeState(
      integrationWorktree,
      { label: "before push", expectedHead: gateHead },
      runtime
    ));
    await classify("push-failed", () => checked("git", ["push", "origin", "HEAD:main"], { cwd: integrationWorktree, timeoutMs: 10 * 60_000 }));
    result.pushed = true;
    await classify("post-push-unconfirmed", () => checked("git", ["fetch", "origin", "main"], { cwd: projectRoot }));
    const confirmed = await invoked("git", ["merge-base", "--is-ancestor", landedHead, "origin/main"], { cwd: projectRoot });
    if (confirmed.code !== 0) throw classified("pushed integration head is not an ancestor of refreshed origin/main", "post-push-unconfirmed");

    result.status = "succeeded";
    result.landed = true;
    result.landedHead = landedHead;
    result.confirmedOrigin = await checked("git", ["rev-parse", "origin/main"], { cwd: projectRoot });
  } catch (error) {
    result.status = result.pushed ? "landed-with-post-push-failure" : "failed-before-push";
    result.error = safeError(error);
    result.failureClass = typeof error?.failureClass === "string" && DIED_REASONS.includes(error.failureClass)
      ? error.failureClass
      : "integration-failed";
  } finally {
    if (worktreeAdded) {
      const cleanup = await invoked("git", ["worktree", "remove", "--force", integrationWorktree], { cwd: projectRoot, timeoutMs: 10 * 60_000 });
      if (cleanup.code !== 0) cleanupError = "temporary integration worktree teardown failed";
    }
    result.cleanup = cleanupError ? { status: "failed", reason: cleanupError } : { status: "passed" };
    if (cleanupError && !result.failureClass) result.failureClass = "teardown-failed";
    result.finishedAt = new Date().toISOString();
    writeFileSync(resultPath, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  }

  write(`${JSON.stringify({ status: result.status, landed: result.landed, resultPath })}\n`);
  if (!result.landed || cleanupError) onFailure();
  return result;
}

async function checkPrerequisites(projectRoot, runtime = {}) {
  const checked = runtime.runChecked ?? runChecked;
  const invoked = runtime.runInvocation ?? runInvocation;
  const checks = [
    ["git", ["--version"]],
    ["codex", ["--version"]],
    ["pnpm", ["--version"]],
    ["hub", ["--version"]]
  ];
  for (const [command, args] of checks) {
    try {
      const result = await invoked(command, args, { cwd: projectRoot, timeoutMs: 30_000 });
      if (result.code !== 0) throw new Error(`${command} prerequisite check exited ${result.code}`);
    } catch (error) {
      if (error?.code === "ENOENT") throw new Error(`missing prerequisite: ${command} is not on PATH`);
      throw new Error(`prerequisite failed: ${command} is not runnable`);
    }
  }
  await checked("git", ["rev-parse", "--is-inside-work-tree"], { cwd: projectRoot });
}

async function haltFleet(manifestPath, projectRoot, reason, runtime = {}) {
  const invoked = runtime.runInvocation ?? runInvocation;
  const encodedReason = Buffer.from(reason, "utf8").toString("base64");
  const result = await invoked("hub", [
    "fleet", "halt",
    "--manifest", manifestPath,
    "--reason", `timebox-${encodedReason}`,
    "--json"
  ], { cwd: projectRoot, timeoutMs: 60_000 }).catch(() => undefined);
  return result?.code === 0;
}

// The timer entrypoint takes the same optional runtime seam as integrate() and
// the pinned-lane verifier, so a test can script every spawn (prerequisites,
// git, hub fleet run/attend/halt) and read what the runner launches. Every
// default is the real thing.
export async function runTimer(options, runtime = {}) {
  const checked = runtime.runChecked ?? runChecked;
  const invoked = runtime.runInvocation ?? runInvocation;
  const write = runtime.stdout ?? ((text) => process.stdout.write(text));
  const warn = runtime.stderr ?? ((text) => process.stderr.write(text));
  const projectRoot = resolve(typeof options["project-root"] === "string" ? options["project-root"] : process.cwd());
  const timeboxMinutes = parseTimeboxMinutes(options["timebox-minutes"]);
  const profile = typeof options.profile === "string" ? options.profile : "server";
  const haltPath = killSwitchPath(projectRoot);

  if (existsSync(haltPath)) {
    const groupId = `skipped-${new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14)}`;
    const payload = {
      schemaVersion: 1,
      status: "skipped",
      diedReason: "kill-switch",
      landed: false,
      reason: "kill switch present",
      createdAt: new Date().toISOString()
    };
    const paths = writeDigestFiles(projectRoot, groupId, payload);
    write(`${JSON.stringify({ status: "skipped", digestPath: paths.jsonPath })}\n`);
    return;
  }

  await checkPrerequisites(projectRoot, runtime);
  const requiredFiles = [
    join(projectRoot, "fleets", "self-improve", "program.mjs"),
    join(projectRoot, "fleets", "self-improve", "policy.json")
  ];
  for (const file of requiredFiles) {
    if (!existsSync(file)) throw new Error(`required runner file is missing: ${relative(projectRoot, file)}`);
  }

  await checked("git", ["fetch", "origin", "main"], { cwd: projectRoot });
  const baseCommit = await checked("git", ["rev-parse", "origin/main"], { cwd: projectRoot });
  const programAtBase = await invoked("git", ["cat-file", "-e", `${baseCommit}:fleets/self-improve/program.mjs`], { cwd: projectRoot });
  if (programAtBase.code !== 0) throw new Error("origin/main does not contain the self-improvement program");

  // Memory is advisory: an unreadable cache (EACCES, a file where a directory
  // belongs) must not stop tonight's cycle, so it degrades to no memory.
  let priorCycles = [];
  try {
    priorCycles = summarizePriorCycles(projectRoot);
  } catch (error) {
    warn(`[self-improve-runner] prior-cycle memory unavailable, launching without it: ${safeError(error)}\n`);
  }
  const invocation = composeFleetRunInvocation({ projectRoot, baseCommit, profile, timeboxMinutes, priorCycles });
  const launched = await invoked(invocation.command, invocation.args, { cwd: projectRoot, timeoutMs: 120_000 });
  if (launched.code !== 0) throw new Error("fleet program launch failed");
  const launch = parseJsonOutput(launched.stdout, "fleet program launch");
  if (launch.started !== true || typeof launch.manifestPath !== "string") {
    throw new Error("fleet program did not start honestly");
  }

  const attend = await invoked("hub", [
    "fleet", "attend",
    "--manifest", launch.manifestPath,
    "--ttlMinutes", String(timeboxMinutes),
    "--json"
  ], { cwd: projectRoot, timeoutMs: timeboxMinutes * 60_000 + 30_000 }).catch(async (error) => {
    await haltFleet(launch.manifestPath, projectRoot, "wall-clock-expired", runtime);
    const timedOut = error?.code === "TIMEOUT";
    const stopped = timedOut ? new Error("fleet exceeded the wall-clock timebox and was halted") : error;
    recordHaltedCycle(projectRoot, launch.manifestPath, timedOut ? "timebox" : "attend-failed", safeError(stopped), warn);
    throw stopped;
  });
  if (attend.code !== 0) {
    await haltFleet(launch.manifestPath, projectRoot, "attend-failed", runtime);
    recordHaltedCycle(projectRoot, launch.manifestPath, "attend-failed", "fleet attend failed", warn);
    throw new Error("fleet attend failed");
  }
  const outcome = parseJsonOutput(attend.stdout, "fleet attend");
  if (classifyAttendOutcome(outcome.reason) === "attention") {
    await haltFleet(launch.manifestPath, projectRoot, `attention-${String(outcome.reason ?? "unknown")}`, runtime);
    const stopped = `fleet stopped for attention: ${String(outcome.reason ?? "unknown")}`;
    recordHaltedCycle(projectRoot, launch.manifestPath, "attention-halt", stopped, warn);
    throw new Error(stopped);
  }
  write(`${JSON.stringify({ status: "completed", manifestPath: launch.manifestPath })}\n`);
}

async function main(argv) {
  const options = parseOptions(argv);
  const action = options._[0] ?? "run";
  if (action === "integrate") return await integrate(options);
  if (action !== "run") throw new Error(`unknown action: ${action}`);
  return await runTimer(options);
}

// Both sides are resolved through symlinks: Node resolves this module's URL but leaves argv[1] as
// typed, so a plain comparison is false when the checkout is reached through a symlinked path and
// the runner would exit 0 having done nothing. Kept inline rather than on the shared entry helper:
// this file is a protected lane path and must not take its entry decision from an unprotected one.
function invokedAsMain() {
  if (!process.argv[1]) return false;
  const real = (path) => {
    try {
      return realpathSync(path);
    } catch {
      return resolve(path);
    }
  };
  return real(process.argv[1]) === real(fileURLToPath(import.meta.url));
}

if (invokedAsMain()) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`[self-improve-runner] ${safeError(error)}\n`);
    process.exitCode = 1;
  });
}
