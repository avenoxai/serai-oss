#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { flagValue, hasFlag } from "./quality-lib.mjs";
import { DEFAULT_PROBE_TIMEOUT_MS, probeReady } from "./ready-parse.mjs";
import { runRemoteHeadCommand } from "./remote-head-command.mjs";

function execCapture(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? process.cwd(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    shell: false
  });
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: result.stdout?.trim() ?? "",
    stderr:
      result.stderr?.trim() ||
      (result.error ? `${result.error.code ?? "spawn error"}: ${result.error.message}` : "")
  };
}

const MAX_PROBE_TIMEOUT_MS = 120_000;

/**
 * The one deadline for both live probes. A value that is not a positive number is never read as
 * "no deadline": it is reported as a failure and the default bound applies.
 */
function resolveProbeTimeout(raw) {
  if (raw === undefined || raw === "") return { timeoutMs: DEFAULT_PROBE_TIMEOUT_MS, invalid: false };
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return { timeoutMs: DEFAULT_PROBE_TIMEOUT_MS, invalid: true };
  return { timeoutMs: Math.min(Math.ceil(parsed), MAX_PROBE_TIMEOUT_MS), invalid: false };
}

/**
 * Fetch and parse the health document under a hard deadline that covers the headers AND the body,
 * so a peer that accepts the connection and then stalls cannot hang the report. A deadline or a
 * network fault resolves to `ok: false` with a classified reason; the error text is not surfaced
 * (it can embed the URL).
 */
async function fetchJson(url, timeoutMs) {
  try {
    const response = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { parseError: true, text };
    }
    return { ok: response.ok, status: response.status, json, reason: response.ok ? "ok" : "http-error" };
  } catch (error) {
    const name = error && typeof error === "object" ? error.name : undefined;
    const causeName = error && typeof error === "object" && error.cause && typeof error.cause === "object" ? error.cause.name : undefined;
    const timedOut = name === "TimeoutError" || name === "AbortError" || causeName === "TimeoutError" || causeName === "AbortError";
    return { ok: false, status: null, json: null, reason: timedOut ? "timeout" : "unreachable" };
  }
}

const jsonMode = hasFlag("--json");
const expectOrigin = hasFlag("--expect-origin");
const expectLive = hasFlag("--expect-live");
const refreshOrigin = (hasFlag("--refresh-origin") || expectOrigin || expectLive) && !hasFlag("--no-refresh-origin");
const healthUrl = flagValue("--health-url") ?? process.env.SERAI_HEALTH_URL;
const readyUrl = flagValue("--ready-url") ?? process.env.SERAI_READY_URL;
const remoteCommand = flagValue("--remote-command") ?? process.env.SERAI_REMOTE_HEAD_COMMAND;
const probeTimeout = resolveProbeTimeout(flagValue("--timeout-ms") ?? process.env.SERAI_RUNTIME_PROBE_TIMEOUT_MS);

const originRefresh = refreshOrigin
  ? execCapture("git", ["fetch", "origin", "+refs/heads/main:refs/remotes/origin/main"])
  : null;
const local = execCapture("git", ["rev-parse", "HEAD"]);
const origin = execCapture("git", ["rev-parse", "origin/main"]);
const branch = execCapture("git", ["branch", "--show-current"]);
// Verbatim `sh -c` on POSIX; on win32, where `sh` does not exist, a plain program-plus-arguments
// command is spawned directly and shell syntax is refused with a named reason.
const remote = remoteCommand ? runRemoteHeadCommand(remoteCommand, { exec: execCapture }) : null;

const live = {};
if (healthUrl || expectLive) {
  const url = healthUrl ?? "https://app.serai.run/api/health";
  live.health = await fetchJson(url, probeTimeout.timeoutMs);
  live.healthUrl = url;
}
if (readyUrl || expectLive) {
  const url = readyUrl ?? "https://app.serai.run/api/ready";
  // The one readiness contract (scripts/ready-parse.mjs): schema tag, status "ready" and
  // checks.database.kind "ok", so a container that fell back to the demo store does not pass.
  live.ready = await probeReady({ url, timeoutMs: probeTimeout.timeoutMs });
  live.readyUrl = url;
}

const healthCommit =
  live.health?.json?.commit ??
  live.health?.json?.git?.commit ??
  live.health?.json?.version?.commit ??
  null;
const readyStatus = live.ready?.status ?? null;

const checks = {
  localHeadResolved: local.ok,
  originRefreshed: originRefresh ? originRefresh.ok : null,
  originHeadResolved: origin.ok,
  localMatchesOrigin: local.ok && origin.ok && local.stdout === origin.stdout,
  remoteHeadResolved: remote ? remote.ok : null,
  remoteMatchesOrigin: remote && origin.ok ? remote.stdout === origin.stdout : null,
  liveHealthResolved: live.health ? Boolean(live.health.ok) : null,
  liveMatchesOrigin: healthCommit && origin.ok ? healthCommit === origin.stdout : null,
  readyResolved: live.ready ? live.ready.httpStatus !== null : null,
  readyStatus
};

const failures = [];
if (probeTimeout.invalid) failures.push("--timeout-ms must be a positive number of milliseconds");
if (!local.ok) failures.push("local HEAD could not be resolved");
if (refreshOrigin && !originRefresh?.ok) failures.push("origin/main could not be refreshed from origin");
if (!origin.ok) failures.push("origin/main could not be resolved");
if (expectOrigin && !checks.localMatchesOrigin) failures.push("local HEAD does not match origin/main");
if (remote && !remote.ok) failures.push(remote.unsupported ?? "remote head command failed");
if (remote && origin.ok && remote.ok && remote.stdout !== origin.stdout) failures.push("remote head does not match origin/main");
if (expectLive && !live.health?.ok) failures.push("live health did not resolve");
if (expectLive && healthCommit !== origin.stdout) failures.push("live health commit does not match origin/main");
if (expectLive && !checks.readyResolved) failures.push("live ready did not resolve");
else if (expectLive && !live.ready.ok) failures.push(`live ready is not ready: ${live.ready.reason}`);

const output = {
  branch: branch.stdout || null,
  localHead: local.ok ? local.stdout : null,
  originMain: origin.ok ? origin.stdout : null,
  originRefresh: originRefresh
    ? { ok: originRefresh.ok, status: originRefresh.status, stderr: originRefresh.stderr || null }
    : null,
  remoteHead: remote?.ok ? remote.stdout : null,
  liveHealthCommit: healthCommit,
  liveHealthReason: live.health?.reason ?? null,
  liveReadyStatus: readyStatus,
  liveReadyReason: live.ready?.reason ?? null,
  probeTimeoutMs: probeTimeout.timeoutMs,
  checks,
  failures
};

if (jsonMode) {
  console.log(JSON.stringify(output, null, 2));
} else {
  console.log(`branch: ${output.branch ?? "unknown"}`);
  console.log(`local:  ${output.localHead ?? "unresolved"}`);
  console.log(`origin: ${output.originMain ?? "unresolved"}`);
  if (remote) console.log(`remote: ${output.remoteHead ?? "unresolved"}`);
  if (healthUrl || expectLive) console.log(`live:   ${output.liveHealthCommit ?? "unresolved"}`);
  if (readyUrl || expectLive) console.log(`ready:  ${String(output.liveReadyStatus ?? "unresolved")}`);
  if (failures.length) {
    console.error(`failures:\n- ${failures.join("\n- ")}`);
  }
}

if (failures.length) process.exit(1);
