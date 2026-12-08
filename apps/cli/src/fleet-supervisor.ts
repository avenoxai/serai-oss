import { isDeepStrictEqual } from "node:util";
import { normalizeFleetOwnerClaim, type FleetOwnerClaim } from "./fleet-owner-lease.js";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  fsyncSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeSync,
  type Stats
} from "node:fs";
import { cpus, freemem, loadavg, platform, tmpdir, totalmem } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Errors } from "@oclif/core";
import {
  buildFleetSupervisorPlan,
  CODEX_FLEET_REASONING_EFFORTS,
  DEFAULT_CODEX_FLEET_MODEL,
  DEFAULT_CODEX_FLEET_REASONING_EFFORT,
  parseProviderAdapter,
  readDaemonPidRecord,
  renderDelegationLaneClaimSection,
  renderFleetSkillCloseoutCommand,
  resolveFleetLanePolicy,
  resolveLaneStyleContract,
  SESSIONLESS_CLOSEOUT_BACKENDLESS_FALLBACK,
  type FleetCloseoutMode,
  type FleetStyleContractMode,
  type ResolvedStyleContract,
  type FleetResourceBudget,
  type FleetSupervisorLaneInput,
  type FleetSupervisorPlan,
  type FleetSupervisorProfile,
  type FleetSystemResources
} from "@serai/core";
import { conductorPathsForManifest } from "./fleet-conductor-contract.js";
import { readAgentTokenFromConfig } from "./agent-config.js";
import { collectHostResourcePressure } from "./host-resource-pressure.js";
import {
  compatibilityFleetLaneEnvironmentManifest,
  DEFAULT_CODEX_SPAWN_TEMPLATE,
  FLEET_HOST_UTILITY_ENVIRONMENT_MANIFEST,
  FLEET_PERMISSION_SKIPPED_ENV_DENYLIST,
  getLaneProviderAdapter,
  listLaneProviderAdapters,
  resolveLaneAssignedSurface,
  type FleetLaneEnvironmentManifest,
  type LaneProviderAdapter
} from "./fleet-provider-adapters.js";
import { buildFleetShellEnv, FLEET_POSIX_SHELL, sanitizeFleetShellEnv } from "./fleet-shell.js";

const FLEET_MANIFEST_LANE_STATUSES = [
  "planned",
  "delegated",
  "spawned",
  "failed",
  "settled"
] as const;

/** Process state plus journal-projected terminal state; the conductor journal stays authoritative. */
export type FleetManifestLaneStatus = typeof FLEET_MANIFEST_LANE_STATUSES[number];

function isFleetManifestLaneStatus(value: unknown): value is FleetManifestLaneStatus {
  return typeof value === "string" &&
    (FLEET_MANIFEST_LANE_STATUSES as readonly string[]).includes(value);
}

export interface FleetManifestLane {
  index: number;
  laneId: string;
  taskId?: string;
  runId?: string;
  delegationId?: string;
  baseCommit: string;
  worktreePath: string;
  setupCommands: string[];
  nodeRuntime?: { execPath: string; modules: string };
  spawnCommand: string;
  /** Provenance is verified against the registered adapter command before it can relax opaque-template policy. */
  spawnTemplateProvenance?: "registered-adapter" | "custom";
  prompt: string;
  promptPath?: string;
  model: string;
  tier: string;
  styleContract?: string;
  staggerOffsetMs: number;
  title: string;
  laneRole?: string;
  fleetCategory?: string;
  assignedActorId?: string;
  assignedSurface?: string;
  providerAdapter?: string;
  closeoutMode?: FleetCloseoutMode;
  laneClaims: string[];
  ownershipBundles?: string[];
  env: Record<string, string>;
  environmentManifest?: FleetLaneEnvironmentManifest;
  pid?: number;
  stdoutPath?: string;
  stderrPath?: string;
  logPath?: string;
  pidfilePath?: string;
  exitStatusPath?: string;
  lastObservedLogBytes?: number;
  lastObservedAt?: string;
  spawnedAt?: string;
  /** The provider executable this spawn ran, resolved the way the lane's login shell resolves it. */
  providerBinary?: FleetProviderBinary;
  /** Journal-derived terminal projection for collection and operator inspection. */
  settledAt?: string;
  /** Durable task outcome retained separately from the conductor's settled state. */
  runStatus?: "succeeded" | "failed" | "blocked" | "cancelled";
  status: FleetManifestLaneStatus;
  failure?: {
    code: "worktree-missing" | "worktree-root-mismatch" | "worktree-not-registered" | "worktree-base-mismatch" | "unsafe-sidecar-path" | "spawn-failed";
    message: string;
    expected?: string;
    observed?: string;
  };
  respawnCount: number;
}

export interface FleetOperatorAttestation {
  by: string;
  reason: string;
}

export interface FleetManifest {
  schemaVersion: 1;
  kind: "serai-fleet-manifest";
  createdAt: string;
  updatedAt: string;
  workspaceId: string;
  projectId?: string;
  actorId?: string;
  surface: string;
  sessionId?: string;
  ownerClaim?: FleetOwnerClaim;
  closeoutMode?: FleetCloseoutMode;
  profile: FleetSupervisorProfile;
  parentRunId?: string;
  fanOutGroupId?: string;
  contextSnapshotId?: string;
  operatorAttestation?: FleetOperatorAttestation;
  resourceBudget: FleetResourceBudget;
  plan: Pick<FleetSupervisorPlan, "kind" | "generatedAt" | "laneCount" | "waves" | "warnings">;
  lanes: FleetManifestLane[];
}

export const FLEET_LANE_OWNER_MARKER_PREFIX = "serai-fleet-owner.v1=";
const FLEET_LANE_PIDFILE_MAX_BYTES = 512;
const FLEET_LANE_OWNER_TOKEN_PATTERN = /^[0-9a-f]{64}$/;
const FLEET_MANIFEST_MUTATION_WAIT_MS = 30_000;

export type FleetLanePidRecord =
  | { kind: "structured"; pid: number; token: string; spawnedAt?: string }
  | { kind: "reservation"; ownerPid: number; token: string }
  | { kind: "abandoned"; token: string }
  | { kind: "unresolved"; pid: number; token: string }
  | { kind: "legacy"; pid: number }
  | { kind: "missing" }
  | { kind: "invalid"; reason: string };

export type FleetLaneProcessState = "dead" | "owned" | "foreign" | "unknown";

export interface FleetLaneProcessInspection {
  state: FleetLaneProcessState;
  detail: string;
}

interface FleetLanePidfileIdentity {
  dev: number;
  ino: number;
}

interface FleetLanePidfileMetadata {
  regularFile: boolean;
  nlink: number;
  mode: number;
}

interface FleetLanePidSnapshot {
  record: FleetLanePidRecord;
  identity?: FleetLanePidfileIdentity;
  metadata?: FleetLanePidfileMetadata;
}

function positivePid(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function fleetLaneOwnershipMarker(token: string): string | undefined {
  return FLEET_LANE_OWNER_TOKEN_PATTERN.test(token)
    ? `${FLEET_LANE_OWNER_MARKER_PREFIX}${token}`
    : undefined;
}

/**
 * The lane pidfile is an internal sidecar, not manifest/template state. Numeric
 * records remain readable for safe legacy recovery, but cannot prove ownership.
 */
function readFleetLanePidSnapshotFromFd(fd: number): FleetLanePidSnapshot {
  let identity: FleetLanePidfileIdentity | undefined;
  let metadata: FleetLanePidfileMetadata | undefined;
  try {
    const stat = fstatSync(fd);
    identity = { dev: stat.dev, ino: stat.ino };
    metadata = {
      regularFile: stat.isFile(),
      nlink: stat.nlink,
      mode: stat.mode & 0o7777
    };
    if (!stat.isFile()) {
      return { record: { kind: "invalid", reason: "pidfile is not a regular file" }, identity, metadata };
    }
    if (stat.size < 1 || stat.size > FLEET_LANE_PIDFILE_MAX_BYTES) {
      return {
        record: { kind: "invalid", reason: `pidfile size ${stat.size} is outside the accepted range` },
        identity,
        metadata
      };
    }
    const buffer = Buffer.alloc(FLEET_LANE_PIDFILE_MAX_BYTES + 1);
    const bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
    if (bytesRead < 1 || bytesRead > FLEET_LANE_PIDFILE_MAX_BYTES) {
      return {
        record: { kind: "invalid", reason: `pidfile read ${bytesRead} bytes outside the accepted range` },
        identity,
        metadata
      };
    }
    const raw = buffer.subarray(0, bytesRead).toString("utf8").trim();
    if (/^[1-9]\d*$/.test(raw)) {
      const pid = Number(raw);
      return {
        record: positivePid(pid)
          ? { kind: "legacy", pid }
          : { kind: "invalid", reason: "legacy pid is not a positive safe integer" },
        identity,
        metadata
      };
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { record: { kind: "invalid", reason: "structured pidfile is not an object" }, identity, metadata };
    }
    const record = parsed as {
      v?: unknown;
      state?: unknown;
      ownerPid?: unknown;
      pid?: unknown;
      token?: unknown;
      spawnedAt?: unknown;
    };
    if (
      record.v === 1 &&
      record.state === "reserved" &&
      positivePid(record.ownerPid) &&
      typeof record.token === "string" &&
      FLEET_LANE_OWNER_TOKEN_PATTERN.test(record.token)
    ) {
      return {
        record: { kind: "reservation", ownerPid: record.ownerPid, token: record.token },
        identity,
        metadata
      };
    }
    if (
      record.v === 1 &&
      record.state === "abandoned" &&
      typeof record.token === "string" &&
      FLEET_LANE_OWNER_TOKEN_PATTERN.test(record.token)
    ) {
      return {
        record: { kind: "abandoned", token: record.token },
        identity,
        metadata
      };
    }
    if (
      record.v === 1 &&
      record.state === "unresolved" &&
      positivePid(record.pid) &&
      typeof record.token === "string" &&
      FLEET_LANE_OWNER_TOKEN_PATTERN.test(record.token)
    ) {
      return {
        record: { kind: "unresolved", pid: record.pid, token: record.token },
        identity,
        metadata
      };
    }
    if (
      record.v !== 1 ||
      record.state !== undefined ||
      !positivePid(record.pid) ||
      typeof record.token !== "string" ||
      !FLEET_LANE_OWNER_TOKEN_PATTERN.test(record.token) ||
      (record.spawnedAt !== undefined &&
        (typeof record.spawnedAt !== "string" || !Number.isFinite(Date.parse(record.spawnedAt))))
    ) {
      return { record: { kind: "invalid", reason: "structured pidfile fields are invalid" }, identity, metadata };
    }
    return {
      record: {
        kind: "structured",
        pid: record.pid,
        token: record.token,
        ...(typeof record.spawnedAt === "string" ? { spawnedAt: record.spawnedAt } : {})
      },
      identity,
      metadata
    };
  } catch (error) {
    return {
      record: {
        kind: "invalid",
        reason: error instanceof Error ? error.message : String(error)
      },
      ...(identity ? { identity } : {}),
      ...(metadata ? { metadata } : {})
    };
  }
}

function exactFleetLanePidfileMetadata(
  snapshot: FleetLanePidSnapshot
): { ok: true } | { ok: false; detail: string } {
  const metadata = snapshot.metadata;
  if (!metadata) {
    return { ok: false, detail: "pidfile metadata is unavailable" };
  }
  const observed = [
    `regular=${metadata.regularFile ? "1" : "0"}`,
    `nlink=${metadata.nlink}`,
    `mode=${metadata.mode.toString(8).padStart(4, "0")}`
  ].join(", ");
  return metadata.regularFile && metadata.nlink === 1 && metadata.mode === 0o600
    ? { ok: true }
    : {
        ok: false,
        detail: `pidfile metadata must be regular=1, nlink=1, mode=0600; observed ${observed}`
      };
}

function readFleetLanePidSnapshot(path: string | undefined): FleetLanePidSnapshot {
  if (!path) return { record: { kind: "missing" } };
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    return readFleetLanePidSnapshotFromFd(fd);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return { record: { kind: "missing" } };
    return {
      record: {
        kind: "invalid",
        reason: error instanceof Error ? error.message : String(error)
      }
    };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function readFleetLanePidRecord(path: string | undefined): FleetLanePidRecord {
  return readFleetLanePidSnapshot(path).record;
}

function processGroupIsAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === "EPERM";
  }
}

export function fleetLaneProcessGroupOrPidIsAlive(pid: number | undefined): pid is number {
  return positivePid(pid) && (processGroupIsAlive(pid) || pidIsAlive(pid));
}

/** Startup classification only. Never authorizes cleanup, signaling or respawn. */
export function fleetLaneProcessGroupHasRunningMembers(pid: number | undefined): boolean {
  if (!positivePid(pid) || (!processGroupIsAlive(pid) && !pidIsAlive(pid))) return false;
  // A synchronous launcher cannot reap children until it yields. kill(0) also
  // succeeds for zombies; inspect the entire group, not just its dead leader.
  if (platform() === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
      if (state && !/^[ZX]$/.test(state)) return true;
    } catch {
      // A missing leader can still have living descendants in its group.
    }
  }
  const snapshot = spawnSync("ps", ["-e", "-o", "pid=,pgid=,stat="], { encoding: "utf8", timeout: 1_000 });
  if (snapshot.status !== 0 || typeof snapshot.stdout !== "string") return true;
  const observed = fleetProcessGroupLivenessFromPs(snapshot.stdout, pid);
  if (observed === "alive") return true;
  if (observed === "dead") return false;
  return processGroupIsAlive(pid) || pidIsAlive(pid);
}

/** Unknown/partial process observations cannot establish terminal startup. */
export function fleetProcessGroupLivenessFromPs(stdout: string, pid: number): "alive" | "dead" | "unknown" {
  let matched = false;
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*$/.exec(line);
    if (!match) return "unknown";
    if (Number(match[1]) === pid || Number(match[2]) === pid) {
      matched = true;
      if (!/^[ZX]/.test(match[3]!)) return "alive";
    }
  }
  return matched ? "dead" : "unknown";
}

function processCwd(pid: number): string | undefined {
  try {
    return realpathSync(`/proc/${pid}/cwd`);
  } catch {
    const result = spawnSync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], { encoding: "utf8", timeout: 1_000, killSignal: "SIGKILL" });
    if (result.status !== 0 || typeof result.stdout !== "string") return undefined;
    const cwd = result.stdout.split("\n").find((line) => line.startsWith("n"))?.slice(1).trim();
    return cwd || undefined;
  }
}

function processArgs(pid: number): string | undefined {
  try {
    const procArgs = readFileSync(`/proc/${pid}/cmdline`);
    if (procArgs.length > 0) return procArgs.toString("utf8").replaceAll("\0", " ");
  } catch {
    // macOS and non-procfs POSIX hosts fall back to ps below.
  }
  const result = spawnSync("ps", ["-ww", "-p", String(pid), "-o", "args="], { encoding: "utf8", timeout: 1_000, killSignal: "SIGKILL" });
  if (result.status !== 0 || typeof result.stdout !== "string") return undefined;
  const args = result.stdout.trim();
  return args || undefined;
}

/** Total cwd reads one ownership inspection makes before it answers `unknown`. */
export const FLEET_LANE_CWD_READ_ATTEMPTS = 3;
/** Pause between two cwd reads; the whole retry stays under 300 ms of added wall time. */
export const FLEET_LANE_CWD_RETRY_DELAY_MS = 100;

export interface FleetLaneProcessProbe {
  /** Reads the live process cwd; `undefined` means "could not be read", never "not ours". */
  readCwd?: (pid: number) => string | undefined;
  /** Blocks between two reads. */
  sleep?: (ms: number) => void;
  /**
   * Total reads, clamped to 1..FLEET_LANE_CWD_READ_ATTEMPTS. A caller that already polls the
   * inspection on its own cadence passes 1 so its loop keeps its wall-time bound.
   */
  cwdReadAttempts?: number;
  /** Host platform; defaults to `os.platform()`. A seam so the win32 branch is testable anywhere. */
  platform?: NodeJS.Platform;
}

/**
 * Read the cwd of a live lane leader, tolerating a transiently failing read.
 *
 * On a host without procfs the read is an `lsof` child; under machine load that child can fail
 * for a process that is alive and exactly where it should be. Only "unreadable" is retried: the
 * first answer that names a directory is returned as-is, so a readable-but-foreign cwd is never
 * re-asked, and exhausting the attempts still yields `undefined` (the caller answers `unknown`).
 */
function readFleetLaneProcessCwd(pid: number, probe: FleetLaneProcessProbe): string | undefined {
  const readCwd = probe.readCwd ?? processCwd;
  const sleep = probe.sleep ?? sleepSync;
  // The retry budget above exists for a TRANSIENT read failure ("under machine load that child can
  // fail for a process that is alive and exactly where it should be"). A host with no way to read a
  // process cwd at all is not that case: Windows has neither procfs nor lsof, so processCwd repeats
  // the same two ENOENTs every attempt and the sync sleeps between them are pure added latency.
  // Measured on Windows 11: 216 ms per inspectFleetLaneProcess call against a 1.2 ms floor for a
  // reader that answers first try, on the spawnFleetLane -> reconcileLiveFleetLanePidfile ->
  // inspectFleetLaneProcess path, once per lane and once per sweep. Answer `unknown` immediately
  // instead. Only the DEFAULT reader is short-circuited: an injected readCwd (tests, an embedding
  // host that knows how to answer) still runs, and POSIX is untouched.
  if ((probe.platform ?? platform()) === "win32" && probe.readCwd === undefined) return undefined;
  const requested = probe.cwdReadAttempts ?? FLEET_LANE_CWD_READ_ATTEMPTS;
  const attempts = Number.isInteger(requested)
    ? Math.min(FLEET_LANE_CWD_READ_ATTEMPTS, Math.max(1, requested))
    : FLEET_LANE_CWD_READ_ATTEMPTS;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const cwd = readCwd(pid);
    if (cwd) return cwd;
    if (attempt < attempts) sleep(FLEET_LANE_CWD_RETRY_DELAY_MS);
  }
  return undefined;
}

export function inspectFleetLaneProcess(
  lane: FleetManifest["lanes"][number],
  probe: FleetLaneProcessProbe = {}
): FleetLaneProcessInspection {
  if (!lane.pid || !fleetLaneProcessGroupOrPidIsAlive(lane.pid)) {
    return { state: "dead", detail: "no live lane process or process group" };
  }
  if (!pidIsAlive(lane.pid)) {
    return { state: "unknown", detail: "process group is live but its recorded leader cannot be inspected" };
  }
  const cwd = readFleetLaneProcessCwd(lane.pid, probe);
  if (!cwd) return { state: "unknown", detail: "live process cwd is unreadable" };
  try {
    if (realpathSync(cwd) !== realpathSync(resolve(lane.worktreePath))) {
      return { state: "foreign", detail: "live process cwd does not match the lane worktree" };
    }
  } catch {
    return { state: "unknown", detail: "lane or process cwd cannot be resolved" };
  }
  const pidfilePath = lane.pidfilePath ?? join(lane.worktreePath, ".serai", "fleet", `${lane.laneId}.pid`);
  const snapshot = readFleetLanePidSnapshot(pidfilePath);
  const record = snapshot.record;
  if (record.kind === "missing") return { state: "unknown", detail: "lane pidfile is missing" };
  if (record.kind === "invalid") return { state: "unknown", detail: `lane pidfile is invalid: ${record.reason}` };
  const metadataProof = exactFleetLanePidfileMetadata(snapshot);
  if (!metadataProof.ok) return { state: "unknown", detail: metadataProof.detail };
  if (record.kind === "reservation") return { state: "unknown", detail: "lane spawn reservation has not committed a child pid" };
  if (record.kind === "abandoned") return { state: "unknown", detail: "lane pidfile generation was abandoned" };
  if (record.kind === "unresolved") return { state: "unknown", detail: "lane cleanup left an unresolved live generation" };
  if (record.pid !== lane.pid) return { state: "unknown", detail: "lane pidfile pid does not match the manifest pid" };
  if (record.kind === "legacy") {
    return { state: "unknown", detail: "legacy numeric pidfile cannot prove process generation ownership" };
  }
  const marker = fleetLaneOwnershipMarker(record.token);
  if (!marker) return { state: "unknown", detail: "lane ownership token is invalid" };
  const args = processArgs(lane.pid);
  if (!args) return { state: "unknown", detail: "live process arguments are unreadable" };
  return args.includes(marker)
    ? { state: "owned", detail: "pid, cwd, pidfile token, and wrapper marker match" }
    : { state: "unknown", detail: "same-worktree process arguments do not contain the lane ownership marker" };
}

export interface FleetLocalPlanLane {
  index: number;
  laneId: string;
  taskId?: string;
  baseCommit: string;
  worktreePath: string;
  setupCommands: string[];
  spawnCommand: string;
  spawnTemplate?: string;
  spawnTemplateProvenance: "registered-adapter" | "custom";
  prompt: string;
  assignedSurface?: string;
  providerAdapter: string;
  model: string;
  tier: string;
  staggerOffsetMs: number;
  styleContract?: string;
}

export interface FleetLocalPlan {
  kind: "fleet-local-plan.v1";
  manifestPath: string;
  fleetDir: string;
  baseCommit: string;
  spawnTemplate: string;
  staggerMs: number;
  lanes: FleetLocalPlanLane[];
}

export interface FleetLaneLiveness {
  laneId: string;
  taskId?: string;
  pid?: number;
  pidAlive: boolean;
  logPath?: string;
  logBytes?: number;
  logGrowthBytes?: number;
  lastHubCheckInAt?: string;
  conductor?: FleetConductorLiveness;
  state: "live" | "suspect" | "dead";
  worktreeDirty: boolean;
  dead: boolean;
  reason?: string;
}

export const FLEET_CONDUCTOR_DEAD_AFTER_MS = 2 * 60 * 1000;

export interface FleetConductorLiveness {
  manifestPath: string;
  pidPath: string;
  journalPath: string;
  pid?: number;
  pidAlive: boolean;
  heartbeatAt?: string;
  heartbeatAgeMs?: number;
  journalUpdatedAt?: string;
  journalAgeMs?: number;
  signalAgeMs?: number;
  staleAfterMs: number;
  stale: boolean;
  dead: boolean;
  reason?: "pidfile-missing" | "pid-not-alive" | "heartbeat-missing" | "heartbeat-stale";
}

/** Structural match for the shared OpsStatusRow contract while a1 lands in parallel. */
export interface CliOpsStatusRowInput {
  key: "serving" | "supabase" | "sync" | "scheduler-janitor" | "fleets" | "dependencies";
  status: "green" | "amber" | "red" | "unknown";
  lastGoodAt: string | null;
  signalAgeMs: number | null;
  reason: string;
  drilldown: { label: string; command?: string; href?: string };
}

// `--dangerously-bypass-hook-trust` rides with the sandbox bypass because a headless `codex exec`
// lane cannot perform the interactive `/hooks` trust gesture: without it Codex leaves enabled
// command hooks INERT (untrusted), so the Serai lifecycle hooks silently never fire in a spawned
// fleet lane. The flag only runs hooks that are already ENABLED — it does not enable anything or
// bypass hub policy (risky tools still route through `hub invoke-tool` + approvals).
// Disable MCP discovery for unattended lanes as well: all hub lifecycle calls use the pinned CLI,
// while third-party MCP startup can wedge a lane before its prompt is processed.
export const DEFAULT_FLEET_SPAWN_TEMPLATE =
  DEFAULT_CODEX_SPAWN_TEMPLATE;

interface CodexExecProcessInfo {
  pid: number;
  ppid: number;
  stat: string;
  rssKiB: number;
  ageSeconds?: number;
  command: string;
  laneKey: string;
  zombie: boolean;
  stale: boolean;
  ignored: boolean;
}

export interface FleetLaneProcessInfo extends CodexExecProcessInfo {
  provider: string;
}

export interface CodexProcessSnapshot {
  observed: number;
  activeLanes: number;
  ignored: number;
  stale: number;
  zombie: number;
  processes: CodexExecProcessInfo[];
}

export interface FleetLaneProcessSnapshot {
  observed: number;
  activeLanes: number;
  ignored: number;
  stale: number;
  zombie: number;
  fleetLaneProcessesByProvider: Record<string, number>;
  processes: FleetLaneProcessInfo[];
}

export function collectFleetSystemResources(): FleetSystemResources {
  const oneMinuteLoad = loadavg()[0];
  const fleet = collectFleetLaneProcessSnapshot();
  const codex = providerProcessSnapshot(fleet, "codex");
  const observedNonCodex = fleet.processes.some((processInfo) => processInfo.provider !== "codex");
  return {
    cpuCount: cpus().length,
    totalMemoryBytes: totalmem(),
    freeMemoryBytes: collectAvailableMemoryBytes(),
    ...collectHostResourcePressure(),
    loadAverage1m: Number.isFinite(oneMinuteLoad) ? oneMinuteLoad : undefined,
    observedCodexProcesses: codex.observed,
    ignoredCodexProcesses: codex.ignored,
    staleCodexProcesses: codex.stale,
    zombieCodexProcesses: codex.zombie,
    existingCodexProcesses: codex.activeLanes,
    ...(observedNonCodex
      ? {
          existingFleetLaneProcesses: fleet.activeLanes,
          observedFleetLaneProcesses: fleet.observed,
          ignoredFleetLaneProcesses: fleet.ignored,
          staleFleetLaneProcesses: fleet.stale,
          zombieFleetLaneProcesses: fleet.zombie,
          fleetLaneProcessesByProvider: fleet.fleetLaneProcessesByProvider
        }
      : {})
  };
}

export function mergeFleetSystemResources(base: FleetSystemResources, override: unknown): FleetSystemResources {
  if (!override || typeof override !== "object" || Array.isArray(override)) return base;
  const record = override as Record<string, unknown>;
  const resources = record.resources && typeof record.resources === "object" && !Array.isArray(record.resources)
    ? record.resources as Record<string, unknown>
    : record;
  const numeric = (key: keyof FleetSystemResources): number | undefined => {
    const value = resources[key];
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
  };
  const bool = (key: keyof FleetSystemResources): boolean | undefined => {
    const value = resources[key];
    return typeof value === "boolean" ? value : undefined;
  };
  const thermal = resources.thermalPressure;
  const simulatedHost = ["cpuCount", "totalMemoryBytes", "freeMemoryBytes", "loadAverage1m", "swapTotalBytes", "swapUsedBytes"]
    .some((key) => numeric(key as keyof FleetSystemResources) !== undefined);
  const providerCounts = resources.fleetLaneProcessesByProvider;
  const fleetLaneProcessesByProvider = providerCounts && typeof providerCounts === "object" && !Array.isArray(providerCounts)
    ? Object.fromEntries(
        Object.entries(providerCounts)
          .filter((entry): entry is [string, number] => Boolean(entry[0]) && typeof entry[1] === "number" && Number.isFinite(entry[1]) && entry[1] >= 0)
          .map(([provider, count]) => [provider, Math.floor(count)])
      )
    : base.fleetLaneProcessesByProvider;
  return {
    ...base,
    cpuCount: numeric("cpuCount") ?? base.cpuCount,
    totalMemoryBytes: numeric("totalMemoryBytes") ?? base.totalMemoryBytes,
    freeMemoryBytes: numeric("freeMemoryBytes") ?? base.freeMemoryBytes,
    swapTotalBytes: numeric("swapTotalBytes") ?? (simulatedHost ? undefined : base.swapTotalBytes),
    swapUsedBytes: numeric("swapUsedBytes") ?? (simulatedHost ? undefined : base.swapUsedBytes),
    swapPressurePlatform: resources.swapPressurePlatform === "darwin" || resources.swapPressurePlatform === "linux"
      ? resources.swapPressurePlatform : simulatedHost ? undefined : base.swapPressurePlatform,
    nodeProcessCount: numeric("nodeProcessCount") ?? base.nodeProcessCount,
    mcpProcessCount: numeric("mcpProcessCount") ?? base.mcpProcessCount,
    possibleMcpHostProcessCount: numeric("possibleMcpHostProcessCount") ?? base.possibleMcpHostProcessCount,
    loadAverage1m: numeric("loadAverage1m") ?? base.loadAverage1m,
    batteryCharging: bool("batteryCharging") ?? base.batteryCharging,
    batteryPercent: numeric("batteryPercent") ?? base.batteryPercent,
    thermalPressure: typeof thermal === "string" ? thermal as FleetSystemResources["thermalPressure"] : base.thermalPressure,
    observedCodexProcesses: numeric("observedCodexProcesses") ?? base.observedCodexProcesses,
    ignoredCodexProcesses: numeric("ignoredCodexProcesses") ?? base.ignoredCodexProcesses,
    staleCodexProcesses: numeric("staleCodexProcesses") ?? base.staleCodexProcesses,
    zombieCodexProcesses: numeric("zombieCodexProcesses") ?? base.zombieCodexProcesses,
    existingCodexProcesses: numeric("existingCodexProcesses") ?? base.existingCodexProcesses,
    existingFleetLaneProcesses: numeric("existingFleetLaneProcesses") ?? base.existingFleetLaneProcesses,
    observedFleetLaneProcesses: numeric("observedFleetLaneProcesses") ?? base.observedFleetLaneProcesses,
    ignoredFleetLaneProcesses: numeric("ignoredFleetLaneProcesses") ?? base.ignoredFleetLaneProcesses,
    staleFleetLaneProcesses: numeric("staleFleetLaneProcesses") ?? base.staleFleetLaneProcesses,
    zombieFleetLaneProcesses: numeric("zombieFleetLaneProcesses") ?? base.zombieFleetLaneProcesses,
    ...(fleetLaneProcessesByProvider ? { fleetLaneProcessesByProvider } : {}),
    providerMaxConcurrent: numeric("providerMaxConcurrent") ?? base.providerMaxConcurrent
  };
}

function parseElapsedSeconds(value: string): number | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const [dayPart, timePartRaw] = trimmed.includes("-") ? trimmed.split("-", 2) : [undefined, trimmed];
  const days = dayPart !== undefined ? Number(dayPart) : 0;
  if (!Number.isFinite(days) || days < 0) return undefined;
  const parts = timePartRaw.split(":").map((part) => Number(part));
  if (parts.some((part) => !Number.isFinite(part) || part < 0)) return undefined;
  if (parts.length === 3) return days * 86_400 + parts[0]! * 3_600 + parts[1]! * 60 + parts[2]!;
  if (parts.length === 2) return days * 86_400 + parts[0]! * 60 + parts[1]!;
  if (parts.length === 1) return days * 86_400 + parts[0]!;
  return undefined;
}

export function isCodexExecCommand(command: string): boolean {
  return getLaneProviderAdapter("codex")!.process.matchesCommand(command);
}

function parseFleetLaneProcessLine(
  line: string,
  adapters: readonly LaneProviderAdapter[]
): Omit<FleetLaneProcessInfo, "laneKey"> | undefined {
  const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s+(\S+)\s+(.+)$/);
  if (!match) return undefined;
  const rawPid = match[1];
  const rawPpid = match[2];
  const stat = match[3];
  const rawRss = match[4];
  const rawAge = match[5];
  const command = match[6];
  if (!rawPid || !rawPpid || !stat || !rawRss || !rawAge || !command) return undefined;
  const adapter = adapters.find((candidate) => candidate.process.matchesCommand(command));
  if (!adapter) return undefined;
  const pid = Number(rawPid);
  const ppid = Number(rawPpid);
  const rssKiB = Number(rawRss);
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || ppid < 0 || !Number.isFinite(rssKiB) || rssKiB < 0) return undefined;
  const ageSeconds = parseElapsedSeconds(rawAge ?? "");
  const zombie = stat.includes("Z") || command.includes("<defunct>");
  const stale = (
    !zombie
    && ageSeconds !== undefined
    && ageSeconds >= adapter.process.staleAgeSeconds
    && rssKiB <= adapter.process.lowRssKiB
  );
  return {
    provider: adapter.id,
    pid,
    ppid,
    stat,
    rssKiB,
    ageSeconds,
    command,
    zombie,
    stale,
    ignored: zombie || stale
  };
}

function fleetLaneProcessSnapshotFromPsWithAdapters(
  output: string,
  adapters: readonly LaneProviderAdapter[]
): FleetLaneProcessSnapshot {
  const parsed = output
    .split("\n")
    .map((line) => parseFleetLaneProcessLine(line, adapters))
    .filter((item): item is Omit<FleetLaneProcessInfo, "laneKey"> => Boolean(item));
  const byPid = new Map(parsed.map((item) => [item.pid, item]));
  const processes = parsed.map((item): FleetLaneProcessInfo => {
    const parent = byPid.get(item.ppid);
    const rootPid = parent?.provider === item.provider ? item.ppid : item.pid;
    return {
      ...item,
      laneKey: `${item.provider}:pid:${rootPid}`
    };
  });
  const activeLanes = new Set(processes.filter((item) => !item.ignored).map((item) => item.laneKey));
  const fleetLaneProcessesByProvider: Record<string, number> = {};
  for (const adapter of adapters) {
    if (!processes.some((item) => item.provider === adapter.id)) continue;
    fleetLaneProcessesByProvider[adapter.id] = new Set(
      processes
        .filter((item) => item.provider === adapter.id && !item.ignored)
        .map((item) => item.laneKey)
    ).size;
  }
  return {
    observed: processes.length,
    activeLanes: activeLanes.size,
    ignored: processes.filter((item) => item.ignored).length,
    stale: processes.filter((item) => item.stale).length,
    zombie: processes.filter((item) => item.zombie).length,
    fleetLaneProcessesByProvider,
    processes
  };
}

export function fleetLaneProcessSnapshotFromPs(output: string): FleetLaneProcessSnapshot {
  return fleetLaneProcessSnapshotFromPsWithAdapters(output, listLaneProviderAdapters());
}

function providerProcessSnapshot(snapshot: FleetLaneProcessSnapshot, provider: string): CodexProcessSnapshot {
  const processes = snapshot.processes.filter((item) => item.provider === provider);
  return {
    observed: processes.length,
    activeLanes: new Set(processes.filter((item) => !item.ignored).map((item) => item.laneKey)).size,
    ignored: processes.filter((item) => item.ignored).length,
    stale: processes.filter((item) => item.stale).length,
    zombie: processes.filter((item) => item.zombie).length,
    processes: processes.map(({ provider: _provider, ...item }) => item)
  };
}

export function codexProcessSnapshotFromPs(output: string): CodexProcessSnapshot {
  return providerProcessSnapshot(
    fleetLaneProcessSnapshotFromPsWithAdapters(output, [getLaneProviderAdapter("codex")!]),
    "codex"
  );
}

export function collectFleetLaneProcessSnapshot(): FleetLaneProcessSnapshot {
  const result = spawnSync("ps", ["-axo", "pid=,ppid=,stat=,rss=,etime=,command="], { encoding: "utf8" });
  if (result.status !== 0 || typeof result.stdout !== "string") {
    return {
      observed: 0,
      activeLanes: 0,
      ignored: 0,
      stale: 0,
      zombie: 0,
      fleetLaneProcessesByProvider: {},
      processes: []
    };
  }
  return fleetLaneProcessSnapshotFromPs(result.stdout);
}

export function collectCodexProcessSnapshot(): CodexProcessSnapshot {
  return providerProcessSnapshot(collectFleetLaneProcessSnapshot(), "codex");
}

export function availableMemoryBytesFromMeminfo(output: string): number | undefined {
  const match = output.match(/^MemAvailable:\s+(\d+)\s+kB$/m);
  if (!match) return undefined;
  const kib = Number(match[1]);
  return Number.isFinite(kib) && kib > 0 ? kib * 1024 : undefined;
}

export function availableMemoryBytesFromVmStat(output: string, totalMemoryBytes = Number.POSITIVE_INFINITY): number | undefined {
  const pageSizeMatch = output.match(/page size of (\d+) bytes/i);
  const pageSize = pageSizeMatch ? Number(pageSizeMatch[1]) : undefined;
  if (!pageSize || !Number.isFinite(pageSize) || pageSize <= 0) return undefined;
  const pageCountFor = (label: string): number => {
    const match = output.match(new RegExp(`^${label}:\\s+(\\d+)\\.`, "im"));
    const pages = match ? Number(match[1]) : 0;
    return Number.isFinite(pages) && pages > 0 ? pages : 0;
  };
  const pages = pageCountFor("Pages free") + pageCountFor("Pages inactive") + pageCountFor("Pages purgeable");
  if (pages <= 0) return undefined;
  const bytes = pages * pageSize;
  return Number.isFinite(totalMemoryBytes) ? Math.min(totalMemoryBytes, bytes) : bytes;
}

export function availableMemoryBytesFromMemoryPressure(output: string, totalMemoryBytes = totalmem()): number | undefined {
  const totalMatch = output.match(/The system has\s+(\d+)\s+\(/i);
  const percentMatch = output.match(/System-wide memory free percentage:\s+(\d+(?:\.\d+)?)%/i);
  const total = totalMatch ? Number(totalMatch[1]) : totalMemoryBytes;
  const percent = percentMatch ? Number(percentMatch[1]) : undefined;
  if (!Number.isFinite(total) || total <= 0 || percent === undefined || !Number.isFinite(percent) || percent < 0) return undefined;
  const bytes = Math.floor(total * Math.min(percent, 100) / 100);
  return bytes > 0 ? bytes : undefined;
}

export type FleetMemoryProbeExec = (command: string, args?: readonly string[]) => { status: number | null; stdout: string };

function defaultMemoryProbeExec(command: string, args: readonly string[] = []): { status: number | null; stdout: string } {
  const result = spawnSync(command, [...args], { encoding: "utf8" });
  return {
    status: result.status,
    stdout: typeof result.stdout === "string" ? result.stdout : ""
  };
}

export function collectAvailableMemoryBytes(exec: FleetMemoryProbeExec = defaultMemoryProbeExec): number {
  if (platform() === "darwin") {
    const pressure = exec("memory_pressure", ["-Q"]);
    if (pressure.status === 0) {
      const available = availableMemoryBytesFromMemoryPressure(pressure.stdout, totalmem());
      if (available !== undefined) return Math.max(available, freemem());
    }
    const vm = exec("vm_stat");
    if (vm.status === 0) {
      const available = availableMemoryBytesFromVmStat(vm.stdout, totalmem());
      if (available !== undefined) return available;
    }
  }
  if (platform() === "linux" && existsSync("/proc/meminfo")) {
    const available = availableMemoryBytesFromMeminfo(readFileSync("/proc/meminfo", "utf8"));
    if (available !== undefined) return available;
  }
  return freemem();
}

export function defaultFleetManifestPath(input: { cacheDir?: string; fanOutGroupId?: string; now?: string }): string {
  const cacheDir = input.cacheDir ? resolve(input.cacheDir) : resolve(".serai", "cache");
  const slug = input.fanOutGroupId?.trim() || `planned-${(input.now ?? new Date().toISOString()).replace(/[^0-9A-Za-z]+/g, "-")}`;
  if (slug === "." || slug === ".." || /[\\/\0]/.test(slug)) {
    throw new Error(`fanOutGroupId must be one safe path segment: ${JSON.stringify(slug)}`);
  }
  return join(cacheDir, "fleets", slug, "manifest.json");
}

export function shellQuote(value: string): string {
  if (value === "") return "''";
  if (/^[A-Za-z0-9_/:=.,@%+-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\"'\"'")}'`;
}

/** True only when an existing path resolves physically inside the bound repository. */
export function fleetRepoOwnsPath(repoRoot: string, candidatePath: string): boolean {
  if (!existsSync(repoRoot) || !existsSync(candidatePath)) return false;
  try {
    const root = realpathSync(repoRoot);
    const candidate = realpathSync(candidatePath);
    const relativePath = relative(root, candidate);
    return relativePath === ""
      || (relativePath !== ".." && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath));
  } catch {
    return false;
  }
}

function stringFromRecord(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

const SAFE_FLEET_LANE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function assertSafeFleetLaneId(laneId: string): void {
  if (
    !SAFE_FLEET_LANE_ID.test(laneId) ||
    laneId.includes("..") ||
    laneId.endsWith(".") ||
    laneId.endsWith(".lock")
  ) {
    throw new Error(`unsafe fleet lane id ${JSON.stringify(laneId)}; expected one Git/path-safe component.`);
  }
}

function laneIdFor(lane: FleetSupervisorLaneInput, index: number): string {
  const laneId = stringFromRecord(lane.metadata, "laneId") ?? `lane-${index + 1}`;
  assertSafeFleetLaneId(laneId);
  return laneId;
}

function laneConsumerFor(lane: FleetSupervisorLaneInput, fallback: string): string {
  return stringFromRecord(lane.context, "consumer") ?? stringFromRecord(lane.metadata, "consumer") ?? fallback;
}

function renderTemplate(template: string, values: Record<string, string>): string {
  return template.replace(/\{([A-Za-z][A-Za-z0-9_]*)\}/g, (match, key: string) => {
    const value = values[key];
    if (value === undefined) throw new Error(`fleet spawn template references unsupported placeholder ${match}.`);
    return shellQuote(value);
  });
}

/** Repo roots whose explicitly named lane deliverables may need `git add -f`. */
const GITIGNORED_LANE_CLAIM_ROOTS = ["reports/", "fleets/"] as const;

const FLEET_FORCE_ADD_FORBIDDEN_SEGMENTS = new Set([
  ".cache",
  ".git",
  ".next",
  ".serai",
  "cache",
  "coverage",
  "dist",
  "node_modules"
]);

function isSafeFleetForceAddDeliverable(rawClaim: string): string | undefined {
  const trimmed = rawClaim.trim();
  const normalized = trimmed.startsWith("./") ? trimmed.slice(2) : trimmed;
  if (
    !normalized ||
    normalized.startsWith("/") ||
    normalized.endsWith("/") ||
    normalized.includes("\\") ||
    /[\0\r\n]/.test(normalized) ||
    /[*?[\]{}()!]/.test(normalized) ||
    !GITIGNORED_LANE_CLAIM_ROOTS.some((root) => normalized.startsWith(root))
  ) return undefined;

  const segments = normalized.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) return undefined;

  const lowerSegments = segments.map((segment) => segment.toLowerCase());
  const basename = lowerSegments.at(-1)!;
  if (
    lowerSegments.some((segment) => FLEET_FORCE_ADD_FORBIDDEN_SEGMENTS.has(segment)) ||
    basename === ".env" ||
    basename.startsWith(".env.") ||
    [".mcp.json", ".netrc", ".npmrc", ".pypirc"].includes(basename) ||
    /^id_(rsa|dsa|ecdsa|ed25519)(\..*)?$/.test(basename) ||
    /(?:credential|secret|token)/i.test(basename) ||
    /\.(?:pem|p12|pfx|keystore)$/i.test(basename)
  ) return undefined;

  return normalized;
}

/**
 * The host env file that backs read-only DB/live checks on this host (G070), if any.
 *
 * Supervisor-side detection only (INJ-2): its presence decides whether the lane brief
 * advertises the hub-held DB route. The path itself never reaches a lane — not in the
 * prompt, not in the lane env — because lanes run permission-skipped and that file holds
 * the very credentials SEC-06 keeps out of their environment. The remote-host registry
 * records this value per host (`envFile`); honour it through SERAI_HOST_ENV_FILE when
 * present, else fall back to the main checkout's `.env` when it exists. Never invents a path.
 */
export function resolveFleetHostEnvFile(
  repoRoot?: string,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  // An explicitly supplied env object is call-scoped configuration and may name a remote-host
  // path. The default process env is ambient: accept its override only when the bound repository
  // physically owns it, otherwise discard it before the legacy resolution below.
  if (arguments.length < 2) {
    const configPathKey = ["SERAI", "HOST", "ENV", "FILE"].join("_");
    const ambientPath = env[configPathKey]?.trim();
    if (ambientPath && (!repoRoot || !fleetRepoOwnsPath(repoRoot, ambientPath))) {
      env = { ...env, [configPathKey]: undefined };
    }
  }
  const declared = env.SERAI_HOST_ENV_FILE?.trim();
  if (declared) return declared;
  if (!repoRoot) return undefined;
  const candidate = join(repoRoot, ".env");
  return existsSync(candidate) ? candidate : undefined;
}

export function fleetLaneForceAddPaths(laneClaims?: readonly string[]): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  for (const claim of laneClaims ?? []) {
    const deliverable = isSafeFleetForceAddDeliverable(claim);
    if (deliverable && !seen.has(deliverable)) {
      seen.add(deliverable);
      paths.push(deliverable);
    }
  }
  return paths;
}

/**
 * INJ-2: the governed db-q request a lane uses for read-only DB checks. The refs name host env
 * VARIABLES that the hub process resolves itself (db-q-v1 resolver, approval-gated); a lane never
 * handles the values or the file that holds them.
 */
const FLEET_LANE_DB_CHECK_REQUEST = JSON.stringify({
  version: 0,
  command: "db-q",
  argv: ["select 1"],
  credentialRefs: {
    "project-ref": { kind: "host-env", name: "SUPABASE_PROJECT_REF" },
    "access-token": { kind: "host-env", name: "SUPABASE_ACCESS_TOKEN" }
  }
});

export function renderFleetLanePrompt(input: {
  instructions: string;
  taskId?: string;
  assignedSurface?: string;
  laneClaims?: readonly string[];
  styleContract?: ResolvedStyleContract;
  /** This host can serve read-only DB checks through the hub (its env file exists). */
  hubHeldDbChecks?: boolean;
}): string {
  const taskId = input.taskId?.trim();
  const styleSection = input.styleContract
    ? ["## Style contract", "", input.styleContract.text, ""]
    : [];
  if (!taskId) {
    return styleSection.length
      ? [...styleSection, "## Lane mission", "", input.instructions].join("\n")
      : input.instructions;
  }

  const surface = input.assignedSurface?.trim() || "codex";
  const forceAddPaths = fleetLaneForceAddPaths(input.laneClaims);
  const claimedPath = input.laneClaims?.find((claim) => claim.trim().length > 0)?.trim();
  const wildcardIndex = claimedPath?.search(/[?*\[]/) ?? -1;
  const wildcardPrefix = wildcardIndex >= 0 ? claimedPath!.slice(0, wildcardIndex) : undefined;
  const stablePrefix = wildcardPrefix && !wildcardPrefix.endsWith("/")
    ? wildcardPrefix.slice(0, wildcardPrefix.lastIndexOf("/") + 1)
    : wildcardPrefix ?? claimedPath;
  const diagnosticScope = stablePrefix
    ? stablePrefix.endsWith("/")
      ? `${stablePrefix}example.ts`
      : /\.[A-Za-z0-9]+$/.test(stablePrefix)
        ? stablePrefix
        : `${stablePrefix}/example.ts`
    : "path/to/touched-file.ts";

  return [
    "## Serai fleet lane protocol",
    "",
    `FIRST ACTION: \`hub task note --taskId ${taskId} --surface ${surface} --content "checked in" --json\`.`,
    `Before terminal closeout, claim the task: \`hub task-claim --taskId ${taskId} --surface ${surface} --json\`.`,
    `Then read the returned token from \`.value.task.claimToken\` and complete: \`hub task-complete --taskId ${taskId} --surface ${surface} --claimToken <claimToken> --runStatus succeeded --input '<result-json>' --json\`.`,
    "ORDERING: print your final report BEFORE task-complete, and run `hub hook-stop` before it too — task-complete is the LAST lane mutation. The conductor may reap this process as soon as the task turns terminal, so anything still being written to stdout after task-complete can be truncated.",
    `Successful diagnostics must path-cover every touched file, for example: \`{"touchedFiles":["${diagnosticScope}"],"diagnostics":[{"status":"passed","command":"pnpm --filter <owning-workspace> test","scope":"${diagnosticScope}","evidenceRef":"path/to/regression.test.ts"}]}\`.`,
    ...(forceAddPaths.length > 0
      ? [
          `This lane names ${forceAddPaths.length} literal deliverable${forceAddPaths.length === 1 ? "" : "s"} under gitignored roots; stage each one explicitly:`,
          ...forceAddPaths.map((deliverable) => `- \`git add -f -- ${shellQuote(deliverable)}\``)
        ]
      : []),
    ...(input.hubHeldDbChecks
      ? [`This worktree has no \`.env\`, and a lane never reads or sources one. Read-only DB checks go through the hub, which resolves its own credentials behind approval: \`hub invoke-host-command --input '${FLEET_LANE_DB_CHECK_REQUEST}' --json\` (one read-only SELECT; off on most hosts, and every call waits on a human approval). If it answers host_command_runtime_unavailable or waits on approval, put the query you need in your final report instead of retrying.`]
      : []),
    "",
    ...renderDelegationLaneClaimSection(input.laneClaims ?? []),
    ...styleSection,
    "## Lane mission",
    "",
    input.instructions
  ].join("\n");
}

const FLEET_LANE_CLOSEOUT_SECTION = "\n\n## Fleet closeout contract\n\n";

/**
 * The closeout section every fleet lane actually receives: a lane prompt is this supervisor's
 * render, not `buildDelegationBrief`. A worktree lane carries the committed binding but no `.env`,
 * so the section also carries the shared backendless fallback (scratchpad 5e38e95d). Persisted
 * manifests pick it up on read through `normalizePersistedFleetLaneCloseout`.
 */
function appendSessionlessFleetLaneCloseout(prompt: string): string {
  return [
    prompt,
    "",
    "## Fleet closeout contract",
    "",
    `This lane has no session scope, so skill outcomes are unavailable — a plumbing condition, not a "no reusable skill" verdict. Record it by code: \`${renderFleetSkillCloseoutCommand({ closeoutMode: "sessionless" })}\`. ${SESSIONLESS_CLOSEOUT_BACKENDLESS_FALLBACK}`
  ].join("\n");
}

function normalizePersistedFleetLaneCloseout(lane: Partial<FleetManifestLane>): void {
  const previousPrompt = lane.prompt ?? "";
  const closeoutIndex = previousPrompt.lastIndexOf(FLEET_LANE_CLOSEOUT_SECTION);
  const closeoutTail = closeoutIndex >= 0 ? previousPrompt.slice(closeoutIndex) : "";
  const basePrompt = closeoutTail.includes("hub hook-stop")
    ? previousPrompt.slice(0, closeoutIndex)
    : previousPrompt;
  const hadSessionfulLaneState = lane.closeoutMode === "sessionful" || Boolean(lane.env?.SERAI_SESSION_ID?.trim());
  const prompt = closeoutTail.includes("hub hook-stop") || hadSessionfulLaneState
    ? appendSessionlessFleetLaneCloseout(basePrompt)
    : previousPrompt;
  const previousSpawnCommand = lane.spawnCommand ?? "";
  if (prompt !== previousPrompt) {
    const quotedPreviousPrompt = shellQuote(previousPrompt);
    const quotedPrompt = shellQuote(prompt);
    lane.spawnCommand = previousPrompt && previousSpawnCommand.includes(quotedPreviousPrompt)
      ? previousSpawnCommand.split(quotedPreviousPrompt).join(quotedPrompt)
      : previousPrompt && previousSpawnCommand.includes(previousPrompt)
        ? previousSpawnCommand.split(previousPrompt).join(prompt)
        : previousSpawnCommand;
    lane.prompt = prompt;
  }
  lane.closeoutMode = "sessionless";
  if (lane.env) delete lane.env.SERAI_SESSION_ID;
}

export function resolveFleetLaneSpawnTarget(
  lane: FleetSupervisorLaneInput,
  defaults: {
    model?: string;
    tier?: string;
    laneId?: string;
    customSpawnTemplate?: boolean;
    validateRunTier?: boolean;
  } = {}
): { providerAdapter: string; model: string; tier: string } {
  const policy = resolveFleetLanePolicy({
    laneRole: lane.laneRole,
    fleetCategory: lane.fleetCategory,
    providerAdapter: lane.providerAdapter,
    metadata: lane.metadata
  });
  const parsed = policy.providerAdapter ? parseProviderAdapter(policy.providerAdapter) : undefined;
  const provider = parsed?.provider ?? "codex";
  const adapter = getLaneProviderAdapter(provider);
  const laneId = defaults.laneId ?? stringFromRecord(lane.metadata, "laneId") ?? "lane";
  const adapterSegments = policy.providerAdapter?.split("/") ?? [];
  if (adapter?.id === "claude" && adapterSegments.length > 3) {
    throw new Error(
      `Claude fleet lane ${laneId} providerAdapter must use claude/{opus|sonnet}/default; received ${JSON.stringify(policy.providerAdapter)}.`
    );
  }
  if (
    adapter?.id === "claude"
    && !lane.model?.trim()
    && !defaults.model?.trim()
    && !parsed?.model
  ) {
    throw new Error(`Claude fleet lane ${laneId} is missing a model; accepted values: opus, sonnet.`);
  }
  const model = lane.model?.trim()
    || defaults.model?.trim()
    || parsed?.model
    || adapter?.defaultModel
    || DEFAULT_CODEX_FLEET_MODEL;
  const tier = lane.tier?.trim()
    || defaults.tier?.trim()
    || parsed?.effort
    || adapter?.defaultTier
    || DEFAULT_CODEX_FLEET_REASONING_EFFORT;
  const runTier = defaults.tier?.trim();
  if (defaults.validateRunTier && runTier) {
    const allowedRunTiers = adapter?.id === "claude"
      ? adapter.allowedTiers
      : CODEX_FLEET_REASONING_EFFORTS;
    if (!allowedRunTiers.includes(runTier as never)) {
      const message = adapter?.id === "claude"
        ? `Claude fleet lane ${laneId} tier ${JSON.stringify(runTier)} is invalid; accepted values: ${allowedRunTiers.join(", ")}.`
        : adapter?.id === "codex"
          ? `Codex fleet lane ${laneId} tier ${JSON.stringify(runTier)} is invalid; accepted values: ${allowedRunTiers.join(", ")}.`
          : `fleet lane ${laneId} run-level reasoning ${JSON.stringify(runTier)} is invalid for custom provider ${JSON.stringify(provider)}; accepted values: ${allowedRunTiers.join(", ")}.`;
      throw new Errors.CLIError(message);
    }
  }
  if (adapter) {
    try {
      adapter.validateModel(model);
    } catch {
      const label = adapter.id === "claude" ? "Claude" : "Codex";
      throw new Error(
        `${label} fleet lane ${laneId} model ${JSON.stringify(model)} is invalid; accepted values: ${
          adapter.id === "claude" ? "opus, sonnet" : "any non-empty model"
        }.`
      );
    }
    // Every resolved tier is checked here unless the operator supplied the spawn template and
    // therefore owns the vocabulary. The run-level branch above checks the CLI option itself, not
    // the resolved tier: a lane's own tier takes precedence over that option, so skipping this
    // check whenever the option was validated would let a lane-level tier through unchecked. The
    // previous guard also required `!lane.tier` and `!parsed?.effort`; `!parsed?.effort` never
    // held, because every role and category preset carries one, so the whole check was unreachable
    // and any lane-level or run-level tier outside the enum reached the rendered spawn command.
    const validateTier = adapter.id === "claude" || !defaults.customSpawnTemplate;
    if (validateTier && !adapter.allowedTiers.includes(tier)) {
      const label = adapter.id === "claude" ? "Claude" : "Codex";
      throw new Error(
        `${label} fleet lane ${laneId} tier ${JSON.stringify(tier)} is invalid; accepted values: ${adapter.allowedTiers.join(", ")}.`
      );
    }
  } else if (
    (Boolean(defaults.tier?.trim()) || Boolean(lane.tier?.trim()))
    && !defaults.customSpawnTemplate
    && !CODEX_FLEET_REASONING_EFFORTS.includes(tier as (typeof CODEX_FLEET_REASONING_EFFORTS)[number])
  ) {
    throw new Error(
      `fleet lane ${laneId} run-level reasoning ${JSON.stringify(tier)} is invalid for custom provider ${JSON.stringify(provider)}; accepted values: ${CODEX_FLEET_REASONING_EFFORTS.join(", ")}.`
    );
  }
  return {
    providerAdapter: `${provider}/${model}/${tier}`,
    model,
    tier
  };
}

function assertFleetLanePromptLimit(
  adapter: LaneProviderAdapter | undefined,
  laneId: string,
  prompt: string
): void {
  if (!adapter?.maxPromptBytes) return;
  const bytes = Buffer.byteLength(prompt, "utf8");
  if (bytes > adapter.maxPromptBytes) {
    throw new Error(
      `Claude fleet lane ${laneId} prompt is ${bytes} bytes; v0 argv limit is ${adapter.maxPromptBytes} bytes. Shorten the brief or use an explicit spawn template.`
    );
  }
}

function gitHeadCommit(): string {
  const result = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" });
  if (result.status !== 0 || typeof result.stdout !== "string" || !result.stdout.trim()) {
    throw new Error("fleet plan could not resolve base commit with git rev-parse HEAD.");
  }
  return result.stdout.trim();
}

/** Resolve the requested fleet base to the immutable commit shared by preflight and worktrees. */
export function resolveFleetBaseCommit(
  repoRoot: string | undefined,
  requestedBase?: string
): string {
  const resolved = tryResolveFleetBaseCommit(repoRoot, requestedBase);
  if (!resolved) {
    const root = fleetManifestRepoRoot(repoRoot);
    throw new Error(`fleet plan could not resolve base commit ${requestedBase?.trim() || "HEAD"} in ${root}.`);
  }
  return resolved;
}

/**
 * Same resolution, but absent instead of fatal. Preflight is advisory: planning from a
 * directory that is not a git checkout, or against a revision that only exists on the
 * execution host, must still produce a plan — it just cannot inspect the frozen tree.
 */
export function tryResolveFleetBaseCommit(
  repoRoot: string | undefined,
  requestedBase?: string
): string | undefined {
  const root = fleetManifestRepoRoot(repoRoot);
  const revision = requestedBase?.trim() || "HEAD";
  const result = spawnSync("git", ["-C", root, "rev-parse", "--verify", `${revision}^{commit}`], {
    encoding: "utf8"
  });
  if (result.status !== 0 || typeof result.stdout !== "string" || !result.stdout.trim()) return undefined;
  return result.stdout.trim();
}

function fleetManifestRepoRoot(explicitRoot?: string): string {
  if (explicitRoot?.trim()) return resolve(explicitRoot);
  const result = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" });
  if (result.status === 0 && typeof result.stdout === "string" && result.stdout.trim()) {
    return resolve(result.stdout.trim());
  }
  return resolve(process.cwd());
}

export function fleetMainCheckoutRoot(explicitRoot?: string): string {
  if (explicitRoot?.trim()) return resolve(explicitRoot);
  const result = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" });
  if (result.status === 0 && typeof result.stdout === "string" && result.stdout.trim()) {
    const commonDir = resolve(result.stdout.trim());
    if (basename(commonDir) === ".git") return dirname(commonDir);
  }
  return fleetManifestRepoRoot();
}

export function buildFleetLocalPlan(input: {
  lanes: FleetSupervisorLaneInput[];
  manifestPath: string;
  fleetDir?: string;
  baseCommit?: string;
  spawnTemplate?: string;
  staggerMs?: number;
  model?: string;
  tier?: string;
  validateRunTier?: boolean;
  consumer?: string;
  repoRoot?: string;
  styleContractMode?: FleetStyleContractMode;
  delegatedTasks?: Array<{ task?: { id?: string; assignedSurface?: string; laneClaims?: string[] } }>;
}): FleetLocalPlan {
  const manifestPath = resolve(input.manifestPath);
  const fleetDir = resolve(input.fleetDir ?? join(dirname(manifestPath), "worktrees"));
  const baseCommit = input.baseCommit?.trim() || gitHeadCommit();
  const requestedSpawnTemplate = input.spawnTemplate?.trim();
  const spawnTemplate = requestedSpawnTemplate || DEFAULT_FLEET_SPAWN_TEMPLATE;
  const repoRoot = fleetMainCheckoutRoot(input.repoRoot);
  const hubHeldDbChecks = resolveFleetHostEnvFile(repoRoot) !== undefined;
  const staggerMs = input.staggerMs !== undefined && Number.isFinite(input.staggerMs) && input.staggerMs >= 0
    ? Math.floor(input.staggerMs)
    : 3_000;
  const consumerFallback = input.consumer?.trim() || "@serai/cli";
  const lanes = input.lanes.map((lane, index): FleetLocalPlanLane => {
    const laneId = laneIdFor(lane, index);
    const worktreePath = resolve(fleetDir, laneId);
    const consumer = laneConsumerFor(lane, consumerFallback);
    const delegatedTask = input.delegatedTasks?.[index]?.task;
    const spawnTarget = resolveFleetLaneSpawnTarget(lane, {
      model: input.model,
      tier: input.tier,
      laneId,
      customSpawnTemplate: Boolean(requestedSpawnTemplate),
      validateRunTier: input.validateRunTier
    });
    const provider = parseProviderAdapter(spawnTarget.providerAdapter).provider ?? "codex";
    const adapter = getLaneProviderAdapter(provider);
    if (!adapter && !requestedSpawnTemplate) {
      throw new Error(
        `default fleet spawn template has no registered adapter for lane ${laneId} provider '${provider}'; pass an explicit --spawnTemplate for that provider.`
      );
    }
    const assignedSurface = resolveLaneAssignedSurface({
      adapter,
      assignedSurface: delegatedTask?.assignedSurface ?? lane.assignedSurface,
      laneId
    });
    const styleContract = resolveLaneStyleContract({
      laneRole: lane.laneRole,
      fleetCategory: lane.fleetCategory,
      metadata: lane.metadata,
      laneSetting: lane.styleContract,
      fleetMode: input.styleContractMode
    });
    const prompt = renderFleetLanePrompt({
      instructions: lane.instructions,
      taskId: delegatedTask?.id,
      assignedSurface,
      laneClaims: delegatedTask?.laneClaims ?? lane.laneClaims,
      styleContract,
      hubHeldDbChecks
    });
    const laneSpawnTemplate = requestedSpawnTemplate || adapter?.defaultSpawnTemplate || spawnTemplate;
    if (!requestedSpawnTemplate) assertFleetLanePromptLimit(adapter, laneId, prompt);
    const spawnCommand = renderTemplate(laneSpawnTemplate, {
      laneDir: worktreePath,
      prompt,
      provider,
      tier: spawnTarget.tier,
      model: spawnTarget.model
    });
    return {
      index,
      laneId,
      taskId: delegatedTask?.id,
      baseCommit,
      worktreePath,
      setupCommands: [
        `git worktree add --detach ${shellQuote(worktreePath)} ${shellQuote(baseCommit)}`,
        `if [ -f ${shellQuote(join(repoRoot, "CLAUDE.md"))} ]; then cp ${shellQuote(join(repoRoot, "CLAUDE.md"))} ${shellQuote(join(worktreePath, "CLAUDE.md"))}; fi`,
        "pnpm install --prefer-offline",
        `pnpm --filter ${shellQuote(`${consumer}^...`)} build`
      ],
      spawnCommand,
      spawnTemplateProvenance: requestedSpawnTemplate ? "custom" : "registered-adapter",
      ...(adapter && adapter.id !== "codex" && !requestedSpawnTemplate
        ? { spawnTemplate: adapter.defaultSpawnTemplate }
        : {}),
      ...(adapter && adapter.id !== "codex"
        ? { assignedSurface }
        : {}),
      prompt,
      providerAdapter: spawnTarget.providerAdapter,
      model: spawnTarget.model,
      tier: spawnTarget.tier,
      staggerOffsetMs: index * staggerMs,
      styleContract: styleContract?.id
    };
  });
  return {
    kind: "fleet-local-plan.v1",
    manifestPath,
    fleetDir,
    baseCommit,
    spawnTemplate,
    staggerMs,
    lanes
  };
}

const FLEET_LANE_CAPABILITY_ENV_NAMES = new Set(["SERAI_HUB_TOKEN", "SERAI_AGENT_TOKEN"]);
// G083 (triage-0821): KEK/DEK are the wrapping-key family. `SERAI_MASTER_KEK` is on the
// explicit denylist, but any other `*_KEK`/`*_DEK` name matched none of the terms below
// and would have been exported into a lane's process env by name alone.
const FLEET_CREDENTIAL_ENV_NAME = /(?:^|_)(?:API_?)?(?:KEY|KEK|DEK|TOKEN|SECRET|PASSWORD|CREDENTIALS?)(?:_|$)/i;
const FLEET_OPERATOR_ATTESTATION_BY_MAX_CHARS = 200;
const FLEET_OPERATOR_ATTESTATION_REASON_MAX_CHARS = 2_000;

export function fleetLaneEnvNameIsDenied(
  name: string,
  manifest?: Pick<FleetLaneEnvironmentManifest, "deniedEnv">
): boolean {
  if (FLEET_LANE_CAPABILITY_ENV_NAMES.has(name)) return false;
  return FLEET_PERMISSION_SKIPPED_ENV_DENYLIST.includes(
    name as (typeof FLEET_PERMISSION_SKIPPED_ENV_DENYLIST)[number]
  ) || manifest?.deniedEnv.includes(name) === true || FLEET_CREDENTIAL_ENV_NAME.test(name);
}

function stringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
    throw new Error(`${label} must be an array of non-empty environment variable names.`);
  }
  const normalized = [...new Set(value.map((item) => String(item).trim()))];
  for (const name of normalized) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`${label} contains invalid environment variable name ${JSON.stringify(name)}.`);
  }
  return normalized;
}

function normalizeFleetLaneEnvironmentManifest(
  value: unknown,
  provider: string,
  laneId: string
): FleetLaneEnvironmentManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`fleet manifest lane ${laneId} environmentManifest must be an object.`);
  }
  const record = value as Partial<FleetLaneEnvironmentManifest>;
  if (record.kind !== "serai-fleet-lane-environment.v1") {
    throw new Error(`fleet manifest lane ${laneId} has an unsupported environmentManifest kind.`);
  }
  if (record.provider !== provider) {
    throw new Error(`fleet manifest lane ${laneId} environmentManifest provider must be ${provider}.`);
  }
  if (record.parentMode !== "allowlist" && record.parentMode !== "compatibility-inherit") {
    throw new Error(`fleet manifest lane ${laneId} environmentManifest parentMode must be allowlist or compatibility-inherit.`);
  }
  if (record.home !== "worktree" && record.home !== "inherit-compatibility") {
    throw new Error(`fleet manifest lane ${laneId} environmentManifest home must be worktree or inherit-compatibility.`);
  }
  const allowedParentEnv = stringArray(record.allowedParentEnv, `fleet manifest lane ${laneId} environmentManifest.allowedParentEnv`);
  const deniedEnv = stringArray(record.deniedEnv, `fleet manifest lane ${laneId} environmentManifest.deniedEnv`);
  for (const name of allowedParentEnv) {
    if (fleetLaneEnvNameIsDenied(name, { deniedEnv })) {
      throw new Error(`fleet manifest lane ${laneId} environmentManifest cannot allow denied variable ${name}.`);
    }
  }
  const compatibilityReason = record.compatibilityReason?.trim();
  if (record.parentMode === "compatibility-inherit" && !compatibilityReason) {
    throw new Error(`fleet manifest lane ${laneId} compatibility environment inheritance requires compatibilityReason.`);
  }
  let runtimeHome: FleetLaneEnvironmentManifest["runtimeHome"];
  if (record.runtimeHome !== undefined) {
    const env = record.runtimeHome.env?.trim();
    const parentHomeRelative = record.runtimeHome.parentHomeRelative?.trim();
    if (!env || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(env) || fleetLaneEnvNameIsDenied(env, { deniedEnv })) {
      throw new Error(`fleet manifest lane ${laneId} environmentManifest.runtimeHome.env is invalid or denied.`);
    }
    if (!parentHomeRelative || isAbsolute(parentHomeRelative) || parentHomeRelative.split(/[\\/]+/).includes("..")) {
      throw new Error(`fleet manifest lane ${laneId} environmentManifest.runtimeHome.parentHomeRelative must be a safe relative path.`);
    }
    runtimeHome = { env, parentHomeRelative };
  }
  return {
    kind: "serai-fleet-lane-environment.v1",
    provider,
    parentMode: record.parentMode,
    allowedParentEnv,
    deniedEnv,
    home: record.home,
    ...(runtimeHome ? { runtimeHome } : {}),
    filesystemPolicy: "cwd-and-home-scoped-host-unenforced",
    networkPolicy: "host-unenforced",
    ...(compatibilityReason ? { compatibilityReason } : {})
  };
}

function resolveFleetLaneEnvironmentManifest(
  value: unknown,
  provider: string,
  laneId: string
): FleetLaneEnvironmentManifest {
  const adapter = getLaneProviderAdapter(provider);
  const normalized = normalizeFleetLaneEnvironmentManifest(
    value ?? adapter?.environmentManifest ?? compatibilityFleetLaneEnvironmentManifest(provider),
    provider,
    laneId
  );
  if (adapter) {
    const registered = normalizeFleetLaneEnvironmentManifest(adapter.environmentManifest, provider, laneId);
    if (JSON.stringify(normalized) !== JSON.stringify(registered)) {
      throw new Error(`fleet manifest lane ${laneId} environmentManifest must match the registered ${provider} provider manifest.`);
    }
  }
  return normalized;
}

export function isDangerousFleetSpawnCommand(command: string): boolean {
  return /(?:^|[^A-Za-z0-9_-])--dangerously-(?:bypass-[A-Za-z0-9-]+|skip-permissions)(?=$|[^A-Za-z0-9_-])/.test(command);
}

function fleetLaneMatchesRegisteredAdapterCommand(
  lane: Pick<
    FleetManifestLane,
    "spawnCommand" | "spawnTemplateProvenance" | "providerAdapter" | "worktreePath" | "prompt" | "tier" | "model"
  >
): boolean {
  if (lane.spawnTemplateProvenance !== "registered-adapter") return false;
  const provider = parseProviderAdapter(lane.providerAdapter ?? "").provider ?? "codex";
  const adapter = getLaneProviderAdapter(provider);
  if (!adapter) return false;
  return renderTemplate(adapter.defaultSpawnTemplate, {
    laneDir: lane.worktreePath,
    prompt: lane.prompt,
    provider,
    tier: lane.tier,
    model: lane.model
  }) === lane.spawnCommand;
}

function fleetLaneRequiresOperatorAttestation(
  lane: Pick<
    FleetManifestLane,
    "spawnCommand" | "spawnTemplateProvenance" | "providerAdapter" | "worktreePath" | "prompt" | "tier" | "model"
  >
): boolean {
  if (!fleetLaneMatchesRegisteredAdapterCommand(lane)) return true;
  return isDangerousFleetSpawnCommand(lane.spawnCommand);
}

export class FleetOperatorAttestationRequiredError extends Error {
  readonly code = "fleet_operator_attestation_required";

  constructor(laneIds: readonly string[]) {
    super(
      `Dangerous fleet launch requires policy operatorAttestation {by, reason} before spawning permission-skipped lane(s): ${laneIds.join(", ")}.`
    );
    this.name = "FleetOperatorAttestationRequiredError";
  }
}

export function normalizeFleetOperatorAttestation(value: unknown, label = "operatorAttestation"): FleetOperatorAttestation {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object with non-empty by and reason fields.`);
  }
  const record = value as Partial<FleetOperatorAttestation>;
  const by = typeof record.by === "string" ? record.by.trim() : "";
  const reason = typeof record.reason === "string" ? record.reason.trim() : "";
  if (!by || !reason) throw new Error(`${label} must contain non-empty by and reason fields.`);
  if (by.length > FLEET_OPERATOR_ATTESTATION_BY_MAX_CHARS) {
    throw new Error(`${label}.by exceeds ${FLEET_OPERATOR_ATTESTATION_BY_MAX_CHARS} characters.`);
  }
  if (reason.length > FLEET_OPERATOR_ATTESTATION_REASON_MAX_CHARS) {
    throw new Error(`${label}.reason exceeds ${FLEET_OPERATOR_ATTESTATION_REASON_MAX_CHARS} characters.`);
  }
  return { by, reason };
}

export function applyFleetOperatorAttestation(
  manifest: FleetManifest,
  policyAttestation?: FleetOperatorAttestation
): FleetManifest {
  const supplied = policyAttestation
    ? normalizeFleetOperatorAttestation(policyAttestation, "Conductor policy operatorAttestation")
    : undefined;
  const recorded = manifest.operatorAttestation
    ? normalizeFleetOperatorAttestation(manifest.operatorAttestation, "manifest operatorAttestation")
    : undefined;
  if (supplied && recorded && (supplied.by !== recorded.by || supplied.reason !== recorded.reason)) {
    throw new Error("Conductor policy operatorAttestation conflicts with the attestation already recorded in the fleet manifest.");
  }
  const attestation = supplied ?? recorded;
  const dangerousLaneIds = manifest.lanes.filter(fleetLaneRequiresOperatorAttestation).map((lane) => lane.laneId);
  if (dangerousLaneIds.length > 0 && !attestation) throw new FleetOperatorAttestationRequiredError(dangerousLaneIds);
  return attestation && manifest.operatorAttestation !== attestation
    ? { ...manifest, operatorAttestation: attestation, updatedAt: new Date().toISOString() }
    : manifest;
}

/**
 * Lane statuses a well-formed manifest may carry. A lane with an ABSENT status key
 * (or any unrecognized value) is silently spawn-ineligible at the conductor's spawn
 * gate (fleet-conductor.ts requires planned|delegated) — the fleet just never drives
 * it and gives no signal. Validated at load so that degrades to a loud error instead
 * of a silent skip (routing-last-mile rake).
 */
export function readFleetManifest(path: string): FleetManifest {
  return normalizeFleetManifest(JSON.parse(readFileSync(path, "utf8")) as unknown);
}

function normalizeFleetManifest(parsed: unknown): FleetManifest {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("fleet manifest must be a JSON object.");
  const manifest = parsed as Partial<FleetManifest>;
  if (manifest.kind !== "serai-fleet-manifest" || manifest.schemaVersion !== 1) {
    throw new Error("unsupported fleet manifest format.");
  }
  if (!Array.isArray(manifest.lanes)) throw new Error("fleet manifest lanes must be an array.");
  if (manifest.ownerClaim !== undefined) manifest.ownerClaim = normalizeFleetOwnerClaim(manifest.ownerClaim);
  const closeoutMode = manifest.closeoutMode;
  if (closeoutMode !== undefined && closeoutMode !== "sessionful" && closeoutMode !== "sessionless") {
    throw new Error(`fleet manifest has an unrecognized closeoutMode ${JSON.stringify(closeoutMode)}.`);
  }
  const legacyCloseoutManifest = closeoutMode === undefined;
  manifest.closeoutMode = legacyCloseoutManifest ? "sessionless" : closeoutMode;
  if (manifest.closeoutMode === "sessionful" && !manifest.sessionId?.trim()) {
    throw new Error('fleet manifest closeoutMode "sessionful" requires a real sessionId.');
  }
  if (manifest.operatorAttestation !== undefined) {
    manifest.operatorAttestation = normalizeFleetOperatorAttestation(manifest.operatorAttestation, "manifest operatorAttestation");
  }
  manifest.lanes.forEach((lane, index) => {
    const laneId = typeof (lane as { laneId?: unknown })?.laneId === "string" && (lane as { laneId: string }).laneId.trim()
      ? (lane as { laneId: string }).laneId
      : `#${index}`;
    assertSafeFleetLaneId(laneId);
    const status = (lane as { status?: unknown })?.status;
    if (!isFleetManifestLaneStatus(status)) {
      throw new Error(
        `fleet manifest lane ${laneId} has ${status === undefined ? "an absent" : `an unrecognized (${JSON.stringify(status)})`} status; ` +
        `expected one of ${FLEET_MANIFEST_LANE_STATUSES.join(", ")}. ` +
        "An absent/unrecognized lane status is silently skipped at spawn — refusing to load a manifest that would strand it."
      );
    }
    const mutableLane = lane as Partial<FleetManifestLane>;
    if (mutableLane.nodeRuntime !== undefined && (
      !mutableLane.nodeRuntime
      || typeof mutableLane.nodeRuntime !== "object"
      || typeof mutableLane.nodeRuntime.execPath !== "string"
      || !isAbsolute(mutableLane.nodeRuntime.execPath)
      || typeof mutableLane.nodeRuntime.modules !== "string"
      || !/^\d+$/.test(mutableLane.nodeRuntime.modules)
    )) {
      throw new Error(`fleet manifest lane ${laneId} has an invalid nodeRuntime`);
    }
    if (mutableLane.spawnTemplateProvenance === undefined) {
      // Schema-v1 manifests predate template provenance. Treat their unknown origin as opaque
      // instead of trusting source-text regexes that shell composition can evade.
      mutableLane.spawnTemplateProvenance = "custom";
    } else if (
      mutableLane.spawnTemplateProvenance !== "registered-adapter"
      && mutableLane.spawnTemplateProvenance !== "custom"
    ) {
      throw new Error(`fleet manifest lane ${laneId} has an unrecognized spawnTemplateProvenance.`);
    } else if (
      mutableLane.spawnTemplateProvenance === "registered-adapter"
      && !fleetLaneMatchesRegisteredAdapterCommand(mutableLane as FleetManifestLane)
    ) {
      throw new Error(`fleet manifest lane ${laneId} registered-adapter spawn command does not match its adapter template.`);
    }
    const laneCloseoutMode = mutableLane.closeoutMode;
    if (laneCloseoutMode !== undefined && laneCloseoutMode !== "sessionful" && laneCloseoutMode !== "sessionless") {
      throw new Error(
        `fleet manifest lane ${laneId} has an unrecognized closeoutMode ${JSON.stringify(laneCloseoutMode)}.`
      );
    }
    normalizePersistedFleetLaneCloseout(mutableLane);
    const provider = parseProviderAdapter(mutableLane.providerAdapter ?? "").provider ?? "codex";
    mutableLane.environmentManifest = resolveFleetLaneEnvironmentManifest(
      mutableLane.environmentManifest,
      provider,
      laneId
    );
    for (const name of Object.keys(mutableLane.env ?? {})) {
      if (fleetLaneEnvNameIsDenied(name, mutableLane.environmentManifest)) {
        throw new Error(`fleet manifest lane ${laneId} env contains denied permission-skipped child variable ${name}.`);
      }
    }
  });
  return manifest as FleetManifest;
}

const RECOVERABLE_WORKTREE_FAILURE_CODES: ReadonlySet<string> = new Set([
  // The conductor provisions missing worktrees at spawn preflight.
  "worktree-missing",
  // A concurrent orchestrator advancing main between provision and launch leaves
  // the worktree HEAD behind the manifest baseCommit; once the worktree is
  // corrected the lane is spawnable again (spr-recon-0719 rake, 2026-07-19).
  "worktree-base-mismatch"
]);

/**
 * Recover sticky worktree quarantines (routing-last-mile + spr-recon rakes). A lane
 * that failed spawn ONLY because its worktree was missing or sat at the wrong base
 * commit persists `status:"failed"` (+ an incremented respawnCount) in the manifest,
 * so a later conductor never retries it even after the worktree is corrected. This
 * resets exactly those lanes back to a spawnable status, dropping the stale
 * failure/pid and zeroing respawnCount. Every OTHER failure code (root mismatch,
 * not-registered, spawn-failed) is a genuine problem and is left untouched. Pure
 * transform — and safe: spawn preflight (verifyFleetLaneWorktree) re-verifies the
 * worktree and base on every spawn, so a still-broken lane just re-fails without
 * spawning a process.
 */
export function resetRecoverableWorktreeLanes(manifest: FleetManifest): { manifest: FleetManifest; reset: string[] } {
  const reset: string[] = [];
  const lanes = manifest.lanes.map((lane): FleetManifestLane => {
    if (lane.status !== "failed" || !lane.failure || !RECOVERABLE_WORKTREE_FAILURE_CODES.has(lane.failure.code)) return lane;
    reset.push(lane.laneId);
    const { failure: _failure, pid: _pid, ...rest } = lane;
    return { ...rest, status: lane.taskId ? "delegated" : "planned", respawnCount: 0 };
  });
  return { manifest: reset.length > 0 ? { ...manifest, lanes } : manifest, reset };
}

export function writeFleetManifest(path: string, manifest: FleetManifest): void {
  const target = resolve(path);
  mkdirSync(dirname(target), { recursive: true });
  const temporary = join(
    dirname(target),
    `.${basename(target)}.${process.pid}.${randomBytes(16).toString("hex")}.tmp`
  );
  const payload = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  let fd: number | undefined;
  try {
    fd = openSync(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600
    );
    let written = 0;
    while (written < payload.length) {
      const bytesWritten = writeSync(fd, payload, written, payload.length - written, written);
      if (bytesWritten < 1) throw new Error("fleet manifest write made no progress");
      written += bytesWritten;
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, target);
  } finally {
    if (fd !== undefined) closeSync(fd);
    rmSync(temporary, { force: true });
  }
}

interface FleetManifestMutationLock {
  path: string;
  ownerPath: string;
  token: string;
  identity: FleetLanePidfileIdentity;
}

type FleetManifestMutationLockResult =
  | { kind: "locked"; lock: FleetManifestMutationLock }
  | { kind: "blocked"; detail: string };

function acquireFleetManifestMutationLock(
  manifestPath: string,
  waitMs: number
): FleetManifestMutationLockResult {
  const path = `${resolve(manifestPath)}.mutation.lock`;
  const ownerPath = join(path, "owner");
  const token = randomBytes(32).toString("hex");
  const waitIterations = Math.max(1, Math.ceil(waitMs / 25));
  for (let iteration = 0; iteration <= waitIterations; iteration += 1) {
    try {
      mkdirSync(path, { mode: 0o700 });
      let fd: number | undefined;
      try {
        fd = openSync(
          ownerPath,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
          0o600
        );
        const stat = fstatSync(fd);
        const identity = { dev: stat.dev, ino: stat.ino };
        writeFleetLanePidClaimRecord(fd, {
          v: 1,
          state: "reserved",
          ownerPid: process.pid,
          token
        });
        return { kind: "locked", lock: { path, ownerPath, token, identity } };
      } catch (error) {
        return {
          kind: "blocked",
          detail:
            `manifest mutation lock owner could not be persisted; manual cleanup required at ${path}: ` +
            (error instanceof Error ? error.message : String(error))
        };
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") {
        return {
          kind: "blocked",
          detail: `could not create manifest mutation lock ${path}: ${error instanceof Error ? error.message : String(error)}`
        };
      }
    }

    const owner = readFleetLanePidRecord(ownerPath);
    if (owner.kind === "reservation" && pidIsAlive(owner.ownerPid)) {
      if (iteration < waitIterations) {
        sleepSync(25);
        continue;
      }
      return {
        kind: "blocked",
        detail: `manifest mutation lock is held by live owner pid ${owner.ownerPid}`
      };
    }
    if ((owner.kind === "missing" || owner.kind === "invalid") && iteration < waitIterations) {
      // The owner may be between mkdir/write or unlink/rmdir.
      sleepSync(25);
      continue;
    }
    return {
      kind: "blocked",
      detail:
        `manifest mutation lock ownership is stale or unknown; refusing automatic reclaim and requiring manual cleanup at ${path}`
    };
  }
  return { kind: "blocked", detail: `manifest mutation lock did not settle at ${path}` };
}

function releaseFleetManifestMutationLock(lock: FleetManifestMutationLock): boolean {
  const owner = readFleetLanePidSnapshot(lock.ownerPath);
  if (
    owner.record.kind !== "reservation" ||
    owner.record.ownerPid !== process.pid ||
    owner.record.token !== lock.token ||
    !samePidfileIdentity(owner.identity, lock.identity)
  ) {
    return false;
  }
  try {
    unlinkSync(lock.ownerPath);
    rmdirSync(lock.path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Serializes the complete manifest read → transition → atomic publication.
 * Callers must keep the callback synchronous and bounded; long delegation,
 * provisioning, and gate work stays outside this lock.
 */
export function withFleetManifestLock<T>(
  path: string,
  callback: () => T,
  input: { waitMs?: number } = {}
): T {
  const requestedWaitMs = input.waitMs ?? FLEET_MANIFEST_MUTATION_WAIT_MS;
  const waitMs = Number.isFinite(requestedWaitMs) && requestedWaitMs > 0
    ? Math.min(requestedWaitMs, FLEET_MANIFEST_MUTATION_WAIT_MS)
    : FLEET_MANIFEST_MUTATION_WAIT_MS;
  const lockResult = acquireFleetManifestMutationLock(
    path,
    Math.max(25, waitMs)
  );
  if (lockResult.kind === "blocked") {
    throw new Error(`fleet manifest mutation refused: ${lockResult.detail}`);
  }
  const lock = lockResult.lock;
  let completed = false;
  try {
    const next = callback();
    completed = true;
    return next;
  } finally {
    const released = releaseFleetManifestMutationLock(lock);
    if (!released && completed) {
      throw new Error(
        `fleet manifest mutation committed but exact lock release failed; manual cleanup required at ${lock.path}`
      );
    }
  }
}

export function mutateFleetManifest(
  path: string,
  mutate: (manifest: FleetManifest) => FleetManifest,
  input: { waitMs?: number } = {}
): FleetManifest {
  return withFleetManifestLock(path, () => {
    const current = readFleetManifest(path);
    const next = mutate(current);
    if (next !== current) writeFleetManifest(path, next);
    return next;
  }, input);
}

/** Reserve a new destination before delegation, provisioning or spawning. */
export function createFleetManifest(path: string, manifest: FleetManifest): FleetManifest {
  mkdirSync(dirname(resolve(path)), { recursive: true });
  return withFleetManifestLock(path, () => {
    let present = false;
    try { lstatSync(path); present = true; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (present) throw new Error(`fleet manifest already exists: ${path}`);
    writeFleetManifest(path, manifest);
    return readFleetManifest(path);
  });
}

// A manifest as persisted (JSON round trip + read normalization), minus the fields a concurrent
// owner claim or timestamp bump may legitimately change while a reservation awaits delegation.
function comparableReservedFleetState(manifest: FleetManifest): Omit<FleetManifest, "ownerClaim" | "updatedAt"> {
  const { ownerClaim: _claim, updatedAt: _updatedAt, ...state } = normalizeFleetManifest(JSON.parse(JSON.stringify(manifest)));
  return state;
}

/**
 * Undo this invocation's create-only reservation after a failure before finalization, so a
 * retryable delegation error stays retryable instead of wedging the destination behind
 * "already exists". Only an untouched, unclaimed reservation is removed; anything another writer
 * changed is retained. Returns whether the reservation was removed.
 */
export function releaseFleetManifestReservation(
  path: string,
  reservation: FleetManifest,
  options: { removeEmptyParent?: boolean } = {}
): boolean {
  const released = withFleetManifestLock(path, () => {
    let current: FleetManifest;
    try {
      current = readFleetManifest(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    if (current.ownerClaim !== undefined) return false;
    if (!isDeepStrictEqual(comparableReservedFleetState(current), comparableReservedFleetState(reservation))) return false;
    unlinkSync(path);
    return true;
  });
  // Only a directory this launch created for the reservation, and only once empty (the mutation
  // lock is a sibling that is gone by now).
  if (released && options.removeEmptyParent) {
    try { rmdirSync(dirname(resolve(path))); } catch { /* not empty or already gone */ }
  }
  return released;
}

/** Async delegation cannot replace state changed since its create-only reservation. */
export function finalizeReservedFleetManifest(
  path: string, reservation: FleetManifest, rendered: FleetManifest
): FleetManifest {
  return mutateFleetManifest(path, (current) => {
    if (!isDeepStrictEqual(comparableReservedFleetState(current), comparableReservedFleetState(reservation))) {
      throw new Error("fleet reservation changed during delegation; refusing to overwrite current lanes or ownership");
    }
    if (rendered.fanOutGroupId !== reservation.fanOutGroupId) {
      throw new Error("fleet delegation returned a different group; reservation retained for diagnosis");
    }
    const { ownerClaim: _renderedClaim, ...next } = rendered;
    return { ...next, ...(current.ownerClaim ? { ownerClaim: current.ownerClaim } : {}) };
  });
}

function reservedFleetLaneChanges(current: FleetManifest, reserved: readonly FleetManifestLane[]): string[] {
  const currentLanes = new Map(comparableReservedFleetState(current).lanes.map((lane) => [lane.laneId, lane]));
  const reservedLanes = comparableReservedFleetState({ ...current, lanes: [...reserved] }).lanes;
  return reservedLanes.flatMap((lane) => {
    const present = currentLanes.get(lane.laneId);
    if (!present) return [`${lane.laneId} (removed)`];
    return isDeepStrictEqual(present, lane) ? [] : [lane.laneId];
  });
}

/**
 * Lane-scoped finalization for appending to a LIVE manifest (fleet programs). Only the lanes this
 * invocation reserved are fenced: each must still be exactly as reserved, and only they are
 * replaced. Earlier lanes the conductor spawns or settles meanwhile, other batches' reservations,
 * manifest fields and the owner claim are kept from the current manifest.
 */
export function finalizeReservedFleetLanes(
  path: string,
  input: {
    fanOutGroupId: string;
    reserved: readonly FleetManifestLane[];
    rendered: readonly FleetManifestLane[];
    patch?: (current: FleetManifest) => Partial<Omit<FleetManifest, "lanes" | "ownerClaim" | "fanOutGroupId">>;
  }
): FleetManifest {
  const renderedById = new Map(input.rendered.map((lane) => [lane.laneId, lane]));
  if (renderedById.size !== input.reserved.length || input.reserved.some((lane) => !renderedById.has(lane.laneId))) {
    throw new Error("fleet reservation finalization must render exactly the reserved lanes");
  }
  return mutateFleetManifest(path, (current) => {
    if (current.fanOutGroupId !== input.fanOutGroupId) {
      throw new Error("fleet reservation changed during delegation: the manifest now names a different fan-out group");
    }
    const changed = reservedFleetLaneChanges(current, input.reserved);
    if (changed.length > 0) {
      throw new Error(
        `fleet reservation changed during delegation for lane(s) ${changed.join(", ")}; refusing to overwrite them`
      );
    }
    return {
      ...current,
      ...(input.patch?.(current) ?? {}),
      lanes: current.lanes.map((lane) => renderedById.get(lane.laneId) ?? lane)
    };
  });
}

/**
 * Roll back lanes reserved by {@link finalizeReservedFleetLanes}'s caller after a failure before
 * finalization. All-or-nothing: the lanes are removed only while every one of them is untouched,
 * so a retry is not refused as a duplicate and nothing another writer changed is dropped.
 */
export function releaseReservedFleetLanes(
  path: string,
  input: { fanOutGroupId: string; reserved: readonly FleetManifestLane[]; now?: string }
): boolean {
  if (input.reserved.length === 0) return false;
  let released = false;
  mutateFleetManifest(path, (current) => {
    if (current.fanOutGroupId !== input.fanOutGroupId) return current;
    if (reservedFleetLaneChanges(current, input.reserved).length > 0) return current;
    const reservedIds = new Set(input.reserved.map((lane) => lane.laneId));
    released = true;
    return {
      ...current,
      ...(input.now ? { updatedAt: input.now } : {}),
      plan: { ...current.plan, laneCount: Math.max(0, current.plan.laneCount - reservedIds.size) },
      lanes: current.lanes.filter((lane) => !reservedIds.has(lane.laneId))
    };
  });
  return released;
}

export function buildFleetManifest(input: {
  workspaceId: string;
  projectId?: string;
  actorId?: string;
  surface: string;
  sessionId?: string;
  plan: FleetSupervisorPlan;
  lanes: FleetSupervisorLaneInput[];
  manifestPath: string;
  delegated?: {
    parentRun?: { id?: string };
    fanOutGroupId?: string;
    contextSnapshotId?: string;
    items?: Array<{
      task?: {
        id?: string;
        runId?: string;
        assignedActorId?: string;
        assignedSurface?: string;
        providerAdapter?: string;
        laneRole?: string;
        fleetCategory?: string;
        laneClaims?: string[];
      };
      delegation?: { id?: string };
    }>;
  };
  localPlan?: FleetLocalPlan;
  repoRoot?: string;
  now?: string;
}): FleetManifest {
  const now = input.now ?? new Date().toISOString();
  const sessionId = input.sessionId?.trim() || undefined;
  const closeoutMode: FleetCloseoutMode = sessionId ? "sessionful" : "sessionless";
  const localPlan = input.localPlan ?? buildFleetLocalPlan({
    lanes: input.lanes,
    manifestPath: input.manifestPath,
    repoRoot: input.repoRoot
  });
  const repoRoot = fleetManifestRepoRoot(input.repoRoot);
  if (sessionId) {
    input.lanes.forEach((lane, index) => {
      const task = input.delegated?.items?.[index]?.task;
      const localLane = localPlan.lanes[index]!;
      const assignedActorId = task?.assignedActorId ?? lane.assignedActorId;
      if (assignedActorId && input.actorId && assignedActorId !== input.actorId) {
        throw new Error(
          `fleet session actor mismatch for lane ${localLane.laneId}: assignedActorId ${assignedActorId} does not match manifest actorId ${input.actorId}.`
        );
      }
      const relativeWorktree = relative(repoRoot, localLane.worktreePath);
      if (
        relativeWorktree === ".." ||
        relativeWorktree.startsWith(`..${sep}`) ||
        isAbsolute(relativeWorktree)
      ) {
        throw new Error(
          `fleet session scope mismatch for lane ${localLane.laneId}: worktree path ${localLane.worktreePath} is outside manifest repo root ${repoRoot}.`
        );
      }
    });
  }
  return {
    schemaVersion: 1,
    kind: "serai-fleet-manifest",
    createdAt: now,
    updatedAt: now,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    sessionId,
    closeoutMode,
    profile: input.plan.profile,
    parentRunId: input.delegated?.parentRun?.id,
    fanOutGroupId: input.delegated?.fanOutGroupId,
    contextSnapshotId: input.delegated?.contextSnapshotId,
    resourceBudget: input.plan.resourceBudget,
    plan: {
      kind: input.plan.kind,
      generatedAt: input.plan.generatedAt,
      laneCount: input.plan.laneCount,
      waves: input.plan.waves,
      warnings: input.plan.warnings
    },
    lanes: input.lanes.map((lane, index) => {
      const delegated = input.delegated?.items?.[index];
      const task = delegated?.task;
      const localLane = localPlan.lanes[index]!;
      const laneRole = task?.laneRole ?? lane.laneRole;
      const fleetCategory = task?.fleetCategory ?? lane.fleetCategory;
      const providerAdapter = task?.providerAdapter ?? localLane.providerAdapter ?? lane.providerAdapter;
      const provider = parseProviderAdapter(providerAdapter).provider ?? "codex";
      const adapter = getLaneProviderAdapter(provider);
      const assignedSurface = resolveLaneAssignedSurface({
        adapter,
        assignedSurface: task?.assignedSurface ?? localLane.assignedSurface ?? lane.assignedSurface,
        laneId: localLane.laneId
      });
      const laneClaims = task?.laneClaims ?? lane.laneClaims;
      const laneCloseoutMode: FleetCloseoutMode = "sessionless";
      const prompt = appendSessionlessFleetLaneCloseout(localLane.prompt);
      if (localLane.spawnTemplate) assertFleetLanePromptLimit(adapter, localLane.laneId, prompt);
      const spawnCommand = renderTemplate(localLane.spawnTemplate ?? localPlan.spawnTemplate, {
        laneDir: localLane.worktreePath,
        prompt,
        provider,
        tier: localLane.tier,
        model: localLane.model
      });
      return {
        index,
        laneId: localLane.laneId,
        taskId: task?.id,
        runId: task?.runId,
        delegationId: delegated?.delegation?.id,
        baseCommit: localLane.baseCommit,
        worktreePath: localLane.worktreePath,
        setupCommands: localLane.setupCommands,
        spawnCommand,
        spawnTemplateProvenance: localLane.spawnTemplateProvenance,
        prompt,
        model: localLane.model,
        tier: localLane.tier,
        styleContract: localLane.styleContract,
        staggerOffsetMs: localLane.staggerOffsetMs,
        title: input.plan.lanes[index]?.title ?? lane.instructions,
        laneRole,
        fleetCategory,
        assignedActorId: task?.assignedActorId ?? lane.assignedActorId,
        assignedSurface,
        providerAdapter,
        closeoutMode: laneCloseoutMode,
        ownershipBundles: lane.ownershipBundles,
        laneClaims,
        env: {
          ...buildLaneEnv({
            workspaceId: input.workspaceId,
            projectId: input.projectId,
            actorId: task?.assignedActorId ?? lane.assignedActorId,
            surface: assignedSurface,
            taskId: task?.id,
            runId: task?.runId,
            fanOutGroupId: input.delegated?.fanOutGroupId,
            laneRole,
            laneClaims,
            manifestPath: input.manifestPath
          }),
          ...(adapter?.laneEnv ?? {})
        },
        environmentManifest: adapter?.environmentManifest ?? compatibilityFleetLaneEnvironmentManifest(provider),
        status: task?.id ? "delegated" : "planned",
        respawnCount: 0
      };
    })
  };
}

/**
 * G138: `fleet plan`/`fleet launch` derived `closeoutMode = sessionId ? "sessionful" :
 * "sessionless"` in silence, so an operator who simply forgot `--session` got a fleet whose
 * lanes can never close out against the session — with nothing in the plan saying so.
 *
 * Warn on every unbound plan, and — using the SAME host-session vocabulary session-start
 * honors (SERAI_SESSION_ID, then CLAUDE_CODE_SESSION_ID / CODEX_THREAD_ID / CODEX_SESSION_ID)
 * — say so explicitly when a session IS active in this shell but the plan is not bound to it.
 *
 * The warning must NOT sell `--session` as the fix for lane closeout: G086
 * (`normalizePersistedFleetLaneCloseout`) forces EVERY lane to `sessionless` and strips
 * `SERAI_SESSION_ID` from lane env by design — a lane must never close out against the
 * parent's session. Binding the manifest also imposes a hard constraint (every lane worktree
 * inside the manifest repo root, else `buildFleetManifest` throws), so recommending it
 * unconditionally can break a plan that works today.
 */
export const HOST_SESSION_ENV_VARS = ["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "CODEX_SESSION_ID"] as const;

export function detectHostSessionId(env: NodeJS.ProcessEnv = process.env): string | undefined {
  for (const name of HOST_SESSION_ENV_VARS) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

export function fleetSessionBindingWarnings(input: {
  sessionId?: string;
  env?: NodeJS.ProcessEnv;
}): string[] {
  if (input.sessionId?.trim()) return [];
  const hostSessionId = detectHostSessionId(input.env ?? process.env);
  const consequence =
    "fleet plan is not bound to a session: manifest closeoutMode=sessionless. Lane closeout is unaffected — lanes always close out sessionless (G086), so each lane records its skill ratings as unavailable either way.";
  if (!hostSessionId) return [consequence];
  return [
    `${consequence} Session ${hostSessionId} is active but this plan is not bound to it — binding it with --session ${hostSessionId} changes manifest attribution only, and requires every lane worktree to live inside the manifest repo root.`
  ];
}

/**
 * G200: the filesystem side of the lane-brief path preflight. Rooted at the plan's repoRoot —
 * the checkout the lane worktrees are cut from — and hardened against a brief that names an
 * absolute or escaping path: anything that resolves outside the root is reported as missing
 * rather than probed.
 */
export function createRepoPathExists(repoRoot: string = process.cwd()): (repoRelativePath: string) => boolean {
  const root = resolve(repoRoot);
  return (repoRelativePath: string): boolean => {
    if (!repoRelativePath || isAbsolute(repoRelativePath)) return false;
    const candidate = resolve(root, repoRelativePath);
    const relativeToRoot = relative(root, candidate);
    if (!relativeToRoot || relativeToRoot === ".." || relativeToRoot.startsWith(`..${sep}`) || isAbsolute(relativeToRoot)) {
      return false;
    }
    return existsSync(candidate);
  };
}

/** Inspect paths in the frozen base tree, never in the mutable checkout. */
export function createRepoPathExistsAtCommit(
  repoRoot: string,
  baseCommit: string
): (repoRelativePath: string) => boolean {
  const root = resolve(repoRoot);
  return (repoRelativePath: string): boolean => {
    if (!repoRelativePath || isAbsolute(repoRelativePath)) return false;
    const candidate = resolve(root, repoRelativePath);
    const relativeToRoot = relative(root, candidate);
    if (!relativeToRoot || relativeToRoot === ".." || relativeToRoot.startsWith(`..${sep}`) || isAbsolute(relativeToRoot)) {
      return false;
    }
    const result = spawnSync("git", ["-C", root, "cat-file", "-e", `${baseCommit}:${relativeToRoot}`], {
      encoding: "utf8"
    });
    return result.status === 0;
  };
}

export function buildFleetPlan(input: {
  lanes: FleetSupervisorLaneInput[];
  profile?: FleetSupervisorProfile | string;
  resources?: FleetSystemResources;
  maxConcurrentOverride?: number;
  manifestPath?: string;
  /** Repo root the lane briefs' paths are preflighted against (G200). */
  repoRoot?: string;
  /** Requested revision; resolved to an immutable commit before any path preflight. */
  baseCommit?: string;
  pathExists?: (repoRelativePath: string) => boolean;
  now?: string;
}): FleetSupervisorPlan {
  const repoRoot = fleetManifestRepoRoot(input.repoRoot);
  // G200/F6: an EXPLICIT base is a frozen-source contract and must resolve in this repository.
  // Only the implicit HEAD probe remains best-effort for non-git planning environments.
  const requestedBase = input.baseCommit?.trim();
  const baseCommit = requestedBase
    ? resolveFleetBaseCommit(repoRoot, requestedBase)
    : input.pathExists
      ? undefined
      : tryResolveFleetBaseCommit(repoRoot);
  const pathExists = input.pathExists
    ?? (baseCommit ? createRepoPathExistsAtCommit(repoRoot, baseCommit) : createRepoPathExists(repoRoot));
  return buildFleetSupervisorPlan({ ...input, pathExists });
}

/**
 * Provisioning shell. Non-login (B-SEC-LANE-LOGIN-SHELL): it starts no startup file, and its
 * PATH is the one the operator's login shell resolves, which is also what the lane receives.
 * `laneRoot` is the lane-writable worktree a trusted HOME must not sit inside.
 */
function runShell(command: string, cwd: string, laneRoot: string): string {
  const result = spawnSync(FLEET_POSIX_SHELL, ["-c", command], {
    cwd,
    encoding: "utf8",
    env: buildFleetShellEnv(process.env, { untrustedRoots: [laneRoot] })
  });
  if (result.status !== 0) {
    const detail = typeof result.stderr === "string" && result.stderr.trim() ? `: ${result.stderr.trim()}` : "";
    throw new Error(`fleet command failed (${command})${detail}`);
  }
  return String(result.stdout ?? "").trim();
}

export function provisionFleetLane(lane: FleetManifestLane, rootDir = process.cwd()): void {
  if (lane.setupCommands.length < 1) throw new Error(`fleet lane ${lane.laneId} has no setup commands.`);
  if (!existsSync(lane.worktreePath)) runShell(lane.setupCommands[0]!, rootDir, lane.worktreePath);
  const worktreeFailure = verifyFleetLaneWorktree(lane);
  if (worktreeFailure) throw new Error(`${worktreeFailure.code}: ${worktreeFailure.message}`);
  provisionFleetLaneContractDirectories(rootDir, lane.worktreePath);
  for (const command of lane.setupCommands.slice(1)) {
    runShell(command, lane.worktreePath, lane.worktreePath);
  }
  lane.nodeRuntime = recordFleetLaneNodeRuntime(lane);
  if (existsSync(join(lane.worktreePath, "packages/core/package.json"))) {
    preflightFleetLaneNativeModules(lane, lane.nodeRuntime);
  }
}

const FLEET_CONTRACT_DIRECTORIES = ["reports", "loops"] as const;
const MAX_FLEET_CONTRACT_FILES = 10_000;
const MAX_FLEET_CONTRACT_BYTES = 64 * 1024 * 1024;

/**
 * Names that conventionally hold credentials. A lane is an untrusted worker: a contract copy is
 * for briefs, plans and reports, so these never travel even when they sit under `reports/` or
 * `loops/`. This is a name heuristic, not a content scan; it narrows the copy, it does not make
 * the directories safe places to keep secrets.
 */
const FLEET_CONTRACT_SECRET_FILE = /^(\.env(\..*)?|\.envrc|\.npmrc|\.netrc|\.pypirc|\.mcp\.json|credentials(\..*)?|id_(rsa|dsa|ecdsa|ed25519)|agent(\.[\w-]+)?\.json|.*\.(pem|key|p12|pfx|jks|keystore|tfstate))$/i;
const FLEET_CONTRACT_SECRET_DIRECTORY = /^(\.git|\.ssh|\.aws|\.gnupg|\.serai)$/i;

/**
 * `reports/backlog.md` has exactly one live copy, in the main checkout. Where it is tracked the
 * lane already has `reports/` and the whole directory is left alone; this covers a checkout that
 * lacks it (sparse, or a base older than the tracked file) so a lane never gains a second copy.
 */
function isFleetContractSingleCopyFile(directory: string, relativePath: string): boolean {
  return directory === "reports" && relativePath === "backlog.md";
}

/** True only when git itself says a path under `<name>/` is ignored in the lane worktree. */
function fleetLaneIgnoresContractDirectory(laneRoot: string, name: string): boolean {
  // The question is about THIS worktree: a GIT_DIR inherited from a hook or wrapper would answer
  // for a different repository.
  const env = { ...process.env };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX"]) delete env[key];
  const result = spawnSync("git", ["-C", laneRoot, "check-ignore", "-q", "--", `${name}/.serai-contract-probe`], {
    encoding: "utf8",
    env
  });
  return result.status === 0;
}

/**
 * Copy bounded, gitignored lane contracts without following links or replacing lane data.
 *
 * Best-effort by contract: a directory that cannot be provisioned is reported and skipped, never
 * a reason to fail the lane (before this existed, lanes launched without these directories).
 * A directory is copied only when all of these hold: it exists in the source, nothing at all
 * (not even a dangling link) sits at the lane path, git ignores it in the lane (so the copy can
 * never show up as untracked work, be committed by the lane, or block a clean-tree check), it
 * holds only plain files and directories, and it fits the file and byte limits.
 */
export function provisionFleetLaneContractDirectories(
  sourceRoot: string,
  laneRoot: string,
  input: {
    maxFiles?: number;
    maxBytes?: number;
    report?: (message: string) => void;
  } = {}
): void {
  const maxFiles = input.maxFiles ?? MAX_FLEET_CONTRACT_FILES;
  const maxBytes = input.maxBytes ?? MAX_FLEET_CONTRACT_BYTES;
  const report = input.report ?? ((message: string) => console.warn(message));
  let sourceRootReal: string;
  let laneRootReal: string;
  try {
    sourceRootReal = realpathSync(sourceRoot);
    laneRootReal = realpathSync(laneRoot);
  } catch (error) {
    report(`fleet lane skipped contract directories: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }

  for (const name of FLEET_CONTRACT_DIRECTORIES) {
    const source = join(sourceRootReal, name);
    const destination = join(laneRootReal, name);
    let created = false;
    try {
      if (!existsSync(source)) continue;
      // lstat, not existsSync: a dangling link the lane left at this path must also stop the copy.
      if (lstatSync(destination, { throwIfNoEntry: false })) continue;
      if (!fleetLaneIgnoresContractDirectory(laneRootReal, name)) {
        report(`fleet lane skipped ${name}/: not git-ignored in the lane worktree`);
        continue;
      }

      const entries: Array<{ source: string; relativePath: string; directory: boolean }> = [];
      let files = 0;
      let bytes = 0;
      let withheld = 0;
      let refusal: string | undefined;
      const visit = (path: string, relativePath: string): void => {
        const metadata = lstatSync(path);
        if (metadata.isSymbolicLink()) {
          refusal = `contains symlink ${relativePath || name}`;
          return;
        }
        const resolved = realpathSync(path);
        const relativeToRoot = relative(sourceRootReal, resolved);
        if (relativeToRoot === ".." || relativeToRoot.startsWith(`..${sep}`) || isAbsolute(relativeToRoot)) {
          refusal = `resolves outside source root at ${relativePath || name}`;
          return;
        }
        if (metadata.isDirectory()) {
          if (relativePath && FLEET_CONTRACT_SECRET_DIRECTORY.test(basename(path))) {
            withheld += 1;
            return;
          }
          entries.push({ source: path, relativePath, directory: true });
          for (const child of readdirSync(path)) {
            visit(join(path, child), join(relativePath, child));
            if (refusal) return;
          }
          return;
        }
        if (!metadata.isFile()) {
          refusal = `contains unsupported entry ${relativePath}`;
          return;
        }
        if (FLEET_CONTRACT_SECRET_FILE.test(basename(path)) || isFleetContractSingleCopyFile(name, relativePath)) {
          withheld += 1;
          return;
        }
        files += 1;
        bytes += metadata.size;
        if (files > maxFiles || bytes > maxBytes) {
          refusal = `exceeds limit (${files} files, ${bytes} bytes; maximum ${maxFiles} files and ${maxBytes} bytes)`;
          return;
        }
        entries.push({ source: path, relativePath, directory: false });
      };

      visit(source, "");
      if (refusal) {
        report(`fleet lane skipped ${name}/: ${refusal}`);
        continue;
      }
      created = true;
      for (const entry of entries) {
        const target = join(destination, entry.relativePath);
        if (entry.directory) mkdirSync(target, { recursive: true });
        // FICLONE: a copy-on-write clone where the filesystem has one (APFS, btrfs, xfs), so
        // fifty lanes do not hold fifty real copies; a plain copy everywhere else.
        else copyFileSync(entry.source, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      }
      if (withheld > 0) {
        report(`fleet lane left ${withheld} credential-named or single-copy ${withheld === 1 ? "entry" : "entries"} out of ${name}/`);
      }
    } catch (error) {
      // Never leave half a contract behind: this call created `destination` (nothing was there).
      if (created) rmSync(destination, { recursive: true, force: true });
      report(`fleet lane skipped ${name}/: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

type FleetLaneNodeRuntime = NonNullable<FleetManifestLane["nodeRuntime"]>;

/**
 * Record the Node the provisioning shell resolves in the worktree (PATH from the operator's
 * login shell): the same resolution the setup commands (`pnpm install`) just ran under, so its
 * ABI is the one the native addons were built for. Only the last stdout line is the `node -p`
 * payload, so anything printed before it cannot pose as the runtime.
 */
function recordFleetLaneNodeRuntime(lane: FleetManifestLane): FleetLaneNodeRuntime {
  const output = runShell(
    "node -p 'JSON.stringify({execPath:process.execPath,modules:process.versions.modules})'",
    lane.worktreePath,
    lane.worktreePath
  );
  const payload = output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).at(-1) ?? "";
  let runtime: Partial<FleetLaneNodeRuntime> | undefined;
  try {
    runtime = JSON.parse(payload) as Partial<FleetLaneNodeRuntime>;
  } catch {
    runtime = undefined;
  }
  if (
    !runtime
    || typeof runtime.execPath !== "string"
    || !isAbsolute(runtime.execPath)
    || typeof runtime.modules !== "string"
    || !/^\d+$/.test(runtime.modules)
  ) {
    throw new Error(`fleet lane ${lane.laneId} could not record the Node runtime used for installation`);
  }
  return { execPath: runtime.execPath, modules: runtime.modules };
}

/**
 * Fail provisioning fast when `packages/core` cannot load its own better-sqlite3 under the
 * recorded Node. Both sides of the containment check are symlink-resolved: a worktree
 * reached through a symlinked parent (macOS `/tmp` and `/var/folders`, a cache-dir
 * override) is still the same worktree, and only a module that really lives outside it
 * (an unrelated `~/node_modules` copy) is refused.
 */
function preflightFleetLaneNativeModules(lane: FleetManifestLane, nodeRuntime: FleetLaneNodeRuntime): void {
  const preflight = [
    "const fs = require('node:fs'); const path = require('node:path');",
    "const fail = (code, error) => { process.stderr.write(String((error && error.message) || error).replace(/\\s+/g, ' ').trim().slice(0, 400)); process.exit(code); };",
    "let resolved; try { resolved = fs.realpathSync(require.resolve('better-sqlite3')); } catch (error) { fail(1, error); }",
    "const root = fs.realpathSync(path.resolve(process.argv[1]));",
    "if (!resolved.startsWith(root + path.sep)) fail(2, resolved);",
    "try { const Database = require('better-sqlite3'); const db = new Database(':memory:'); db.close(); } catch (error) { fail(1, error); }"
  ].join(" ");
  const check = spawnSync(nodeRuntime.execPath, ["-e", preflight, lane.worktreePath], {
    cwd: join(lane.worktreePath, "packages/core"),
    encoding: "utf8"
  });
  if (check.status === 0) return;
  const stderr = typeof check.stderr === "string" ? check.stderr.trim() : "";
  const detail = stderr || check.error?.message || `exit ${String(check.status ?? check.signal)}`;
  if (check.status === 2) {
    throw new Error(
      `fleet lane ${lane.laneId} native module preflight failed: better-sqlite3 resolves outside the lane worktree (${detail}); run pnpm install in the lane worktree, then pnpm --filter @serai/core rebuild better-sqlite3`
    );
  }
  throw new Error(
    `fleet lane ${lane.laneId} native module preflight failed under Node ABI ${nodeRuntime.modules} (${detail}); run pnpm --filter @serai/core rebuild better-sqlite3 in the lane worktree`
  );
}

export function combinedFleetLaneLogBytes(
  lane: Pick<FleetManifestLane, "stdoutPath" | "stderrPath" | "logPath">
): number | undefined {
  const paths = [lane.logPath, lane.stdoutPath, lane.stderrPath].filter((path): path is string => Boolean(path));
  if (paths.length === 0) return undefined;
  let total = 0;
  let observed = false;
  for (const path of new Set(paths)) {
    if (!existsSync(path)) continue;
    total += statSync(path).size;
    observed = true;
  }
  return observed ? total : 0;
}

/**
 * Process-terminal proof written by the lane wrapper itself: the monitored
 * command in `spawnFleetLane` redirects `$?` into `<lane>.exit` after the lane
 * command returns, and every spawn removes a previous episode's file first — so
 * the file's PRESENCE is episode-scoped evidence that this lane's process tree
 * already exited.
 *
 * Only the manifest-declared `exitStatusPath` counts. The conductor must not
 * infer process death from a conventionally-named file it never recorded:
 * evidence comes from the manifest row the supervisor wrote, not from guessing
 * at paths inside a worktree other tools also write to.
 */
export interface FleetLaneExitSignal {
  /** True only when the manifest declares an exit path AND that file exists. */
  present: boolean;
  /** Declared path, whether or not the file exists yet. */
  path?: string;
  /** Parsed wrapper exit status; undefined when absent or unparseable. */
  status?: number;
  /** Raw file contents (trimmed, bounded) when present but unparseable. */
  raw?: string;
}

const FLEET_LANE_EXIT_STATUS_MAX_BYTES = 64;

export function readFleetLaneExitStatus(
  lane: Pick<FleetManifestLane, "exitStatusPath">
): FleetLaneExitSignal {
  const path = lane.exitStatusPath;
  if (!path) return { present: false };
  try {
    if (!existsSync(path)) return { present: false, path };
    const raw = readFileSync(path, "utf8").slice(0, FLEET_LANE_EXIT_STATUS_MAX_BYTES).trim();
    if (/^\d+$/.test(raw)) {
      const status = Number(raw);
      if (Number.isSafeInteger(status)) return { present: true, path, status };
    }
    // A truncated or garbled record still proves the wrapper reached its exit
    // line: presence is the signal, the status is only diagnostic colour.
    return { present: true, path, ...(raw ? { raw } : {}) };
  } catch {
    // An unreadable exit file is ignorance, not proof — never infer death from it.
    return { present: false, path };
  }
}

export function fleetLaneWorktreeIsDirty(
  lane: Pick<FleetManifestLane, "worktreePath">
): boolean {
  if (!existsSync(lane.worktreePath)) return false;
  const result = spawnSync(
    "git",
    ["-C", lane.worktreePath, "status", "--porcelain=v1", "-z", "--untracked-files=all"],
    { encoding: "utf8", timeout: 2_000, killSignal: "SIGKILL" }
  );
  // Autonomous process cleanup must fail closed when an existing lane cannot be
  // proven clean. A missing lane is handled separately by provisioning/reconcile,
  // but a corrupt or non-Git path may still contain the delegate's only edits.
  if (result.status !== 0 || typeof result.stdout !== "string") return true;

  const records = result.stdout.split("\0").filter(Boolean);
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]!;
    const status = record.slice(0, 2);
    const path = record.slice(3);
    if (!fleetRuntimeScratchPath(path)) return true;
    if (status.includes("R") || status.includes("C")) {
      const sourcePath = records[index + 1] ?? "";
      index += 1;
      if (!fleetRuntimeScratchPath(sourcePath)) return true;
    }
  }
  return false;
}

function fleetRuntimeScratchPath(path: string): boolean {
  return path === ".serai/fleet" || path.startsWith(".serai/fleet/");
}

type FleetLaneWorktreeFailure = NonNullable<FleetManifestLane["failure"]>;

function gitOutput(cwd: string, args: string[]): { ok: true; stdout: string } | { ok: false; detail: string } {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  if (result.status !== 0 || typeof result.stdout !== "string") {
    const stderr = typeof result.stderr === "string" ? result.stderr.trim() : "";
    return { ok: false, detail: stderr || `git ${args.join(" ")} exited ${String(result.status)}` };
  }
  return { ok: true, stdout: result.stdout.trim() };
}

export function verifyFleetLaneWorktree(lane: Pick<FleetManifestLane, "laneId" | "worktreePath" | "baseCommit">): FleetLaneWorktreeFailure | undefined {
  if (!existsSync(lane.worktreePath) || !statSync(lane.worktreePath).isDirectory()) {
    return {
      code: "worktree-missing",
      message: `fleet lane ${lane.laneId} refused spawn: worktree path does not exist as a directory`,
      expected: lane.worktreePath
    };
  }

  const expectedRoot = realpathSync(lane.worktreePath);
  const topLevel = gitOutput(lane.worktreePath, ["rev-parse", "--show-toplevel"]);
  if (!topLevel.ok) {
    return {
      code: "worktree-not-registered",
      message: `fleet lane ${lane.laneId} refused spawn: worktree path is not a registered git worktree (${topLevel.detail})`,
      expected: expectedRoot
    };
  }
  const observedRoot = realpathSync(topLevel.stdout);
  if (observedRoot !== expectedRoot) {
    return {
      code: "worktree-root-mismatch",
      message: `fleet lane ${lane.laneId} refused spawn: git resolves the lane to another checkout`,
      expected: expectedRoot,
      observed: observedRoot
    };
  }

  const worktrees = gitOutput(lane.worktreePath, ["worktree", "list", "--porcelain", "-z"]);
  const registered = worktrees.ok && worktrees.stdout.split("\0")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length))
    .some((path) => existsSync(path) && realpathSync(path) === expectedRoot);
  if (!registered) {
    return {
      code: "worktree-not-registered",
      message: `fleet lane ${lane.laneId} refused spawn: lane root is absent from git worktree list`,
      expected: expectedRoot,
      observed: worktrees.ok ? worktrees.stdout : worktrees.detail
    };
  }

  const head = gitOutput(lane.worktreePath, ["rev-parse", "HEAD"]);
  const expectedHead = gitOutput(lane.worktreePath, ["rev-parse", `${lane.baseCommit}^{commit}`]);
  if (!head.ok || !expectedHead.ok || head.stdout !== expectedHead.stdout) {
    return {
      code: "worktree-base-mismatch",
      message: `fleet lane ${lane.laneId} refused spawn: worktree HEAD does not equal manifest baseCommit`,
      expected: expectedHead.ok ? expectedHead.stdout : lane.baseCommit,
      observed: head.ok ? head.stdout : head.detail
    };
  }
  return undefined;
}

interface FleetLanePidClaim {
  fd: number;
  path: string;
  token: string;
  dev: number;
  ino: number;
}

type FleetLanePidClaimResult =
  | { kind: "claimed"; claim: FleetLanePidClaim }
  | { kind: "owned"; lane: FleetManifestLane }
  | { kind: "blocked"; detail: string; pid?: number };

function stablePidfileIdentity(path: string): FleetLanePidfileIdentity | undefined {
  try {
    const stat = lstatSync(path);
    return stat.isFile() ? { dev: stat.dev, ino: stat.ino } : undefined;
  } catch {
    return undefined;
  }
}

function writeFleetLanePidClaimRecord(fd: number, record: object): void {
  const payload = Buffer.from(`${JSON.stringify(record)}\n`, "utf8");
  if (payload.byteLength > FLEET_LANE_PIDFILE_MAX_BYTES) throw new Error("fleet lane pid claim exceeds maximum size");
  ftruncateSync(fd, 0);
  let written = 0;
  while (written < payload.byteLength) {
    const bytesWritten = writeSync(fd, payload, written, payload.byteLength - written, written);
    if (bytesWritten < 1) throw new Error("fleet lane pid claim write made no progress");
    written += bytesWritten;
  }
  fsyncSync(fd);
}

interface FleetLaneSpawnLock {
  path: string;
  ownerPath: string;
  token: string;
}

type FleetLaneSpawnLockResult =
  | { kind: "locked"; lock: FleetLaneSpawnLock }
  | { kind: "blocked"; detail: string; pid?: number };

/**
 * Serializes every launcher's pidfile reconciliation and mutation. The bounded
 * per-lane directory is created atomically and removed only by its token owner.
 * A dead or malformed owner is deliberately not reclaimed automatically:
 * preserving one stale lock is safer than opening a second compare/delete race.
 */
function acquireFleetLaneSpawnLock(path: string, waitIterations: number): FleetLaneSpawnLockResult {
  const ownerPath = join(path, "owner");
  const token = randomBytes(32).toString("hex");
  for (let iteration = 0; iteration <= waitIterations; iteration += 1) {
    try {
      mkdirSync(path, { mode: 0o700 });
      let fd: number | undefined;
      try {
        fd = openSync(
          ownerPath,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
          0o600
        );
        writeFleetLanePidClaimRecord(fd, {
          v: 1,
          state: "reserved",
          ownerPid: process.pid,
          token
        });
        return { kind: "locked", lock: { path, ownerPath, token } };
      } catch (error) {
        return {
          kind: "blocked",
          detail:
            `lane spawn lock owner could not be persisted; manual cleanup required at ${path}: ` +
            (error instanceof Error ? error.message : String(error))
        };
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") {
        return {
          kind: "blocked",
          detail: `could not create lane spawn lock ${path}: ${error instanceof Error ? error.message : String(error)}`
        };
      }
    }

    const ownerSnapshot = readFleetLanePidSnapshot(ownerPath);
    const owner = ownerSnapshot.record;
    if (owner.kind === "reservation" && pidIsAlive(owner.ownerPid)) {
      if (iteration < waitIterations) {
        sleepSync(25);
        continue;
      }
      return {
        kind: "blocked",
        detail: `lane spawn lock is held by live owner pid ${owner.ownerPid}`
      };
    }
    if (owner.kind === "unresolved") {
      if (fleetLaneProcessGroupOrPidIsAlive(owner.pid)) {
        if (iteration < waitIterations) {
          sleepSync(25);
          continue;
        }
        return {
          kind: "blocked",
          pid: owner.pid,
          detail:
            `unresolved cleanup generation is still live behind survivor spawn fence (pid ${owner.pid}); ` +
            "refusing a second lane spawn"
        };
      }
      if (!ownerSnapshot.identity) {
        return {
          kind: "blocked",
          detail: "dead survivor spawn fence has no stable owner-file identity; manual cleanup required"
        };
      }
      const reclaimed = claimStaleFleetLanePidfile({
        path: ownerPath,
        expected: ownerSnapshot.identity,
        token
      });
      if (reclaimed.kind === "claimed") {
        closeFleetLanePidClaim(reclaimed.claim);
        return { kind: "locked", lock: { path, ownerPath, token } };
      }
      return {
        kind: "blocked",
        detail:
          `dead survivor spawn fence could not be safely reconciled; manual cleanup required at ${path}: ` +
          (reclaimed.kind === "blocked" ? reclaimed.detail : "unexpected live ownership result")
      };
    }
    if ((owner.kind === "missing" || owner.kind === "invalid") && iteration < waitIterations) {
      // A normal owner may be between mkdir/write or unlink/rmdir.
      sleepSync(25);
      continue;
    }
    return {
      kind: "blocked",
      detail:
        `lane spawn lock ownership is stale or unknown; refusing automatic reclaim and requiring manual cleanup at ${path}`
    };
  }
  return { kind: "blocked", detail: `lane spawn lock did not settle at ${path}` };
}

function releaseFleetLaneSpawnLock(lock: FleetLaneSpawnLock): boolean {
  const owner = readFleetLanePidRecord(lock.ownerPath);
  if (
    owner.kind !== "reservation" ||
    owner.ownerPid !== process.pid ||
    owner.token !== lock.token
  ) {
    return false;
  }
  try {
    unlinkSync(lock.ownerPath);
    rmdirSync(lock.path);
    return true;
  } catch {
    // Leave the single bounded lock fail-closed when its contents changed.
    return false;
  }
}

function retainFleetLaneSurvivorSpawnFence(lock: FleetLaneSpawnLock, pid: number): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(lock.ownerPath, constants.O_RDWR | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600) return false;
    const snapshot = readFleetLanePidSnapshotFromFd(fd);
    if (
      snapshot.record.kind !== "reservation" ||
      snapshot.record.ownerPid !== process.pid ||
      snapshot.record.token !== lock.token ||
      !snapshot.identity ||
      !samePidfileIdentity(stablePidfileIdentity(lock.ownerPath), snapshot.identity)
    ) {
      return false;
    }
    writeFleetLanePidClaimRecord(fd, {
      v: 1,
      state: "unresolved",
      pid,
      token: lock.token
    });
    return samePidfileIdentity(stablePidfileIdentity(lock.ownerPath), snapshot.identity);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function closeFleetLanePidClaim(claim: FleetLanePidClaim | undefined): void {
  if (!claim) return;
  try {
    closeSync(claim.fd);
  } catch {
    // Already closed by the success path.
  }
}

function abandonFleetLanePidClaim(claim: FleetLanePidClaim): boolean {
  try {
    writeFleetLanePidClaimRecord(claim.fd, {
      v: 1,
      state: "abandoned",
      token: claim.token
    });
    return samePidfileIdentity(stablePidfileIdentity(claim.path), claim);
  } catch {
    return false;
  }
}

function samePidfileIdentity(
  left: FleetLanePidfileIdentity | undefined,
  right: FleetLanePidfileIdentity
): boolean {
  return left?.dev === right.dev && left.ino === right.ino;
}

function claimStaleFleetLanePidfile(input: {
  path: string;
  expected: FleetLanePidfileIdentity;
  token: string;
  beforeClaim?: (path: string) => void;
}): FleetLanePidClaimResult {
  try {
    input.beforeClaim?.(input.path);
  } catch (error) {
    return {
      kind: "blocked",
      detail: `stale pidfile claim hook failed: ${error instanceof Error ? error.message : String(error)}`
    };
  }

  let fd: number | undefined;
  try {
    fd = openSync(input.path, constants.O_RDWR | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) {
      return {
        kind: "blocked",
        detail: `stale pidfile must be one regular link before in-place claim; observed nlink=${stat.nlink}`
      };
    }
    const snapshot = readFleetLanePidSnapshotFromFd(fd);
    if (!samePidfileIdentity(snapshot.identity, input.expected)) {
      return { kind: "blocked", detail: "pidfile generation changed before stale claim" };
    }
    if (!samePidfileIdentity(stablePidfileIdentity(input.path), input.expected)) {
      return { kind: "blocked", detail: "pidfile path changed before stale claim" };
    }

    const record = snapshot.record;
    if (
      (record.kind === "structured" || record.kind === "legacy" || record.kind === "unresolved") &&
      fleetLaneProcessGroupOrPidIsAlive(record.pid)
    ) {
      return { kind: "blocked", pid: record.pid, detail: "stale pid became live before in-place claim" };
    }
    if (record.kind === "reservation" && pidIsAlive(record.ownerPid)) {
      return {
        kind: "blocked",
        detail: `stale reservation owner pid ${record.ownerPid} became live before in-place claim`
      };
    }
    if (
      record.kind !== "structured" &&
      record.kind !== "legacy" &&
      record.kind !== "reservation" &&
      record.kind !== "abandoned" &&
      record.kind !== "unresolved"
    ) {
      return {
        kind: "blocked",
        detail: `pidfile became ${record.kind} before stale in-place claim`
      };
    }

    fchmodSync(fd, 0o600);
    writeFleetLanePidClaimRecord(fd, {
      v: 1,
      state: "reserved",
      ownerPid: process.pid,
      token: input.token
    });
    if (!samePidfileIdentity(stablePidfileIdentity(input.path), input.expected)) {
      return {
        kind: "blocked",
        detail: "pidfile path changed while stale inode was claimed; canonical generation left untouched"
      };
    }
    const claim = {
      fd,
      path: input.path,
      token: input.token,
      dev: input.expected.dev,
      ino: input.expected.ino
    };
    fd = undefined;
    return { kind: "claimed", claim };
  } catch (error) {
    return {
      kind: "blocked",
      detail: `could not claim stale pidfile in place: ${error instanceof Error ? error.message : String(error)}`
    };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function reconcileLiveFleetLanePidfile(
  input: {
    lane: FleetManifestLane;
    pidfilePath: string;
    stdoutPath: string;
    stderrPath: string;
    exitStatusPath: string;
  },
  snapshot: FleetLanePidSnapshot = readFleetLanePidSnapshot(input.pidfilePath)
): Extract<FleetLanePidClaimResult, { kind: "owned" | "blocked" }> | undefined {
  const record = snapshot.record;
  if (record.kind === "structured" || record.kind === "legacy") {
    if (!fleetLaneProcessGroupOrPidIsAlive(record.pid)) return undefined;
    if (record.kind === "legacy") {
      return {
        kind: "blocked",
        pid: record.pid,
        detail: "live legacy pidfile cannot prove process generation ownership"
      };
    }
    const candidate: FleetManifestLane = {
      ...input.lane,
      pid: record.pid,
      stdoutPath: input.stdoutPath,
      stderrPath: input.stderrPath,
      logPath: input.stdoutPath,
      pidfilePath: input.pidfilePath,
      exitStatusPath: input.exitStatusPath,
      spawnedAt: record.spawnedAt ?? input.lane.spawnedAt,
      status: "spawned",
      failure: undefined
    };
    const inspection = inspectFleetLaneProcess(candidate);
    if (inspection.state === "owned") return { kind: "owned", lane: candidate };
    return {
      kind: "blocked",
      pid: record.pid,
      detail: `live pidfile ownership is ${inspection.state}: ${inspection.detail}`
    };
  }
  if (record.kind === "reservation" && pidIsAlive(record.ownerPid)) {
    return {
      kind: "blocked",
      detail: `spawn reservation is still held by live owner pid ${record.ownerPid}`
    };
  }
  if (record.kind === "unresolved" && fleetLaneProcessGroupOrPidIsAlive(record.pid)) {
    return {
      kind: "blocked",
      pid: record.pid,
      detail: "unresolved cleanup generation is still live; refusing a second lane spawn"
    };
  }
  return undefined;
}

function acquireFleetLanePidClaim(input: {
  lane: FleetManifestLane;
  pidfilePath: string;
  stdoutPath: string;
  stderrPath: string;
  exitStatusPath: string;
  token: string;
  waitIterations: number;
  beforeStalePidfileClaim?: (path: string) => void;
}): FleetLanePidClaimResult {
  for (let iteration = 0; iteration <= input.waitIterations; iteration += 1) {
    const snapshot = readFleetLanePidSnapshot(input.pidfilePath);
    const identity = snapshot.identity;
    const record = snapshot.record;
    const reconciled = reconcileLiveFleetLanePidfile(input, snapshot);
    if (reconciled) {
      if (
        reconciled.kind === "blocked" &&
        record.kind === "reservation" &&
        iteration < input.waitIterations
      ) {
        sleepSync(25);
        continue;
      }
      return reconciled;
    }
    if (record.kind === "structured" || record.kind === "legacy") {
      if (fleetLaneProcessGroupOrPidIsAlive(record.pid)) {
        return { kind: "blocked", pid: record.pid, detail: "stale pid became live before conservative reclaim" };
      }
      if (!identity) return { kind: "blocked", detail: "stale-dead pidfile identity is unavailable" };
      return claimStaleFleetLanePidfile({
        path: input.pidfilePath,
        expected: identity,
        token: input.token,
        beforeClaim: input.beforeStalePidfileClaim
      });
    }
    if (record.kind === "reservation") {
      if (pidIsAlive(record.ownerPid)) {
        return {
          kind: "blocked",
          detail: `spawn reservation owner pid ${record.ownerPid} became live before conservative reclaim`
        };
      }
      if (!identity) return { kind: "blocked", detail: "stale spawn reservation identity is unavailable" };
      return claimStaleFleetLanePidfile({
        path: input.pidfilePath,
        expected: identity,
        token: input.token,
        beforeClaim: input.beforeStalePidfileClaim
      });
    }
    if (record.kind === "abandoned") {
      if (!identity) return { kind: "blocked", detail: "abandoned pidfile identity is unavailable" };
      return claimStaleFleetLanePidfile({
        path: input.pidfilePath,
        expected: identity,
        token: input.token,
        beforeClaim: input.beforeStalePidfileClaim
      });
    }
    if (record.kind === "unresolved") {
      if (fleetLaneProcessGroupOrPidIsAlive(record.pid)) {
        return {
          kind: "blocked",
          pid: record.pid,
          detail: "unresolved cleanup generation became live before conservative reclaim"
        };
      }
      if (!identity) return { kind: "blocked", detail: "unresolved pidfile identity is unavailable" };
      return claimStaleFleetLanePidfile({
        path: input.pidfilePath,
        expected: identity,
        token: input.token,
        beforeClaim: input.beforeStalePidfileClaim
      });
    }
    if (record.kind === "invalid") {
      if (iteration < input.waitIterations) {
        sleepSync(25);
        continue;
      }
      return { kind: "blocked", detail: `pidfile ownership is unknown: ${record.reason}` };
    }
    try {
      const fd = openSync(
        input.pidfilePath,
        constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600
      );
      const stat = fstatSync(fd);
      const claim = { fd, path: input.pidfilePath, token: input.token, dev: stat.dev, ino: stat.ino };
      try {
        writeFleetLanePidClaimRecord(fd, {
          v: 1,
          state: "reserved",
          ownerPid: process.pid,
          token: input.token
        });
        return { kind: "claimed", claim };
      } catch (error) {
        abandonFleetLanePidClaim(claim);
        closeFleetLanePidClaim(claim);
        return {
          kind: "blocked",
          detail: `could not persist spawn reservation: ${error instanceof Error ? error.message : String(error)}`
        };
      }
    } catch (error) {
      if ((error as { code?: string }).code === "EEXIST" && iteration < input.waitIterations) {
        sleepSync(25);
        continue;
      }
      return {
        kind: "blocked",
        detail: `could not exclusively reserve pidfile: ${error instanceof Error ? error.message : String(error)}`
      };
    }
  }
  return { kind: "blocked", detail: "pidfile reservation did not settle before the readiness deadline" };
}

function failedFleetLaneSpawn(
  lane: FleetManifestLane,
  paths: { stdoutPath: string; stderrPath: string; pidfilePath: string; exitStatusPath: string },
  detail: string,
  now: string,
  pid?: number
): FleetManifestLane {
  return {
    ...lane,
    ...(pid ? { pid } : {}),
    stdoutPath: paths.stdoutPath,
    stderrPath: paths.stderrPath,
    logPath: paths.stdoutPath,
    pidfilePath: paths.pidfilePath,
    exitStatusPath: paths.exitStatusPath,
    lastObservedAt: now,
    status: "failed",
    failure: {
      code: "spawn-failed",
      message: `fleet lane ${lane.laneId} refused detached spawn: ${detail}`,
      expected: "exclusive generation-bound pidfile ownership",
      observed: detail
    }
  };
}

interface FleetLaneFailedSpawnCleanup {
  termSignaled: number;
  killSignaled: number;
  survivor: number;
  proof: string;
  sidecar: string;
}

function exactClaimedFleetLaneInspection(input: {
  lane: FleetManifestLane;
  claim: FleetLanePidClaim;
  pid: number;
  token: string;
  probe?: FleetLaneProcessProbe;
}): FleetLaneProcessInspection {
  if (!fleetLaneProcessGroupOrPidIsAlive(input.pid)) {
    return { state: "dead", detail: "claimed lane process group is no longer live" };
  }
  const exactSnapshot = (snapshot: FleetLanePidSnapshot): boolean =>
    samePidfileIdentity(snapshot.identity, input.claim) &&
    exactFleetLanePidfileMetadata(snapshot).ok &&
    snapshot.record.kind === "structured" &&
    snapshot.record.pid === input.pid &&
    snapshot.record.token === input.token;
  const beforeInspection = readFleetLanePidSnapshot(input.claim.path);
  if (!exactSnapshot(beforeInspection)) {
    const metadataProof = exactFleetLanePidfileMetadata(beforeInspection);
    return {
      state: "unknown",
      detail: metadataProof.ok
        ? "pidfile no longer proves the exact claimed generation"
        : metadataProof.detail
    };
  }
  const inspection = inspectFleetLaneProcess(input.lane, input.probe);
  if (inspection.state !== "owned") return inspection;
  const afterInspection = readFleetLanePidSnapshot(input.claim.path);
  if (exactSnapshot(afterInspection)) return inspection;
  const metadataProof = exactFleetLanePidfileMetadata(afterInspection);
  return {
    state: "unknown",
    detail: metadataProof.ok
      ? "pidfile generation changed during ownership inspection"
      : metadataProof.detail
  };
}

function signalFleetLaneProcessGroupOnly(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

function preserveUnresolvedFleetLaneGeneration(
  claim: FleetLanePidClaim,
  pid: number,
  token: string
): string {
  const current = readFleetLanePidSnapshot(claim.path);
  if (samePidfileIdentity(current.identity, claim)) {
    if (
      current.record.kind === "structured" &&
      current.record.pid === pid &&
      current.record.token === token
    ) {
      return "retained exact structured pidfile";
    }
    try {
      writeFleetLanePidClaimRecord(claim.fd, {
        v: 1,
        state: "unresolved",
        pid,
        token
      });
      return "rewrote exact claim inode as unresolved";
    } catch (error) {
      return `could not persist unresolved claim: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  if (current.record.kind !== "missing") {
    return `canonical pidfile now contains ${current.record.kind}; left untouched`;
  }

  let fd: number | undefined;
  try {
    fd = openSync(
      claim.path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600
    );
    writeFleetLanePidClaimRecord(fd, {
      v: 1,
      state: "unresolved",
      pid,
      token
    });
    return "created unresolved survivor record without overwrite";
  } catch (error) {
    return (error as { code?: string }).code === "EEXIST"
      ? "canonical pidfile was concurrently replaced; left untouched"
      : `could not persist unresolved survivor record: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function cleanupFailedFleetLaneSpawn(input: {
  lane: FleetManifestLane;
  claim: FleetLanePidClaim;
  pid: number;
  token: string;
  beforeTerm?: () => void;
  beforeKill?: () => void;
}): FleetLaneFailedSpawnCleanup {
  let termSignaled = 0;
  let killSignaled = 0;
  let inspection: FleetLaneProcessInspection = {
    state: "dead",
    detail: "claimed lane process group is no longer live"
  };

  if (fleetLaneProcessGroupOrPidIsAlive(input.pid)) {
    input.beforeTerm?.();
    inspection = exactClaimedFleetLaneInspection(input);
    if (inspection.state === "owned") {
      if (signalFleetLaneProcessGroupOnly(input.pid, "SIGTERM")) termSignaled = 1;
      sleepSync(25);
      if (fleetLaneProcessGroupOrPidIsAlive(input.pid)) {
        input.beforeKill?.();
        inspection = exactClaimedFleetLaneInspection(input);
        if (inspection.state === "owned") {
          if (signalFleetLaneProcessGroupOnly(input.pid, "SIGKILL")) killSignaled = 1;
          sleepSync(25);
        }
      }
    }
  }

  const survivor = fleetLaneProcessGroupOrPidIsAlive(input.pid) ? 1 : 0;
  const sidecar = survivor === 1
    ? preserveUnresolvedFleetLaneGeneration(input.claim, input.pid, input.token)
    : abandonFleetLanePidClaim(input.claim)
      ? "marked exact claim generation abandoned after death"
      : "dead generation claim could not be marked abandoned";
  return {
    termSignaled,
    killSignaled,
    survivor,
    proof: `${inspection.state}: ${inspection.detail}`,
    sidecar
  };
}

export interface FleetProviderBinary {
  /** Absolute command path the lane's shell resolved; the path the lane executed. */
  path: string;
  /** `path` with symlinks resolved, naming the install behind a shim or a package-manager link. */
  realPath: string;
  /** First line of the adapter's version probe, run through `path`, or "unavailable". */
  version: string;
}

const FLEET_PROVIDER_BINARY_PROBE_TIMEOUT_MS = 2_000;

/**
 * Resolve the provider executable exactly the way the lane resolves it.
 *
 * A lane runs as `/bin/sh -c <command>` with the lane shell env and the worktree as cwd. That
 * env's PATH was already resolved by the operator's login shell (`buildFleetShellEnv`: path_helper
 * on macOS moves the `/etc/paths` entries such as `/usr/local/bin` ahead of the caller's PATH;
 * Debian resets PATH outright), so a `which` against the pre-login PATH could name a different
 * binary than the one the lane runs, which is exactly the version-skew case this record exists
 * for (scratchpad 5ecebbc2). So the lookup runs `command -v` under the same non-login shell, env
 * and cwd. Like the lane, it never starts a login shell: the lane HOME is lane-writable, and its
 * startup files must not choose the binary or run at all (B-SEC-LANE-LOGIN-SHELL).
 *
 * Best effort by contract: any failure returns undefined and never fails the spawn.
 */
export function resolveFleetProviderBinary(
  adapter: LaneProviderAdapter,
  env: NodeJS.ProcessEnv,
  spawnCommand?: string,
  cwd?: string
): FleetProviderBinary | undefined {
  const firstToken = spawnCommand?.trim().split(/\s+/)[0]?.replace(/^['"]|['"]$/g, "");
  const executableName = firstToken && isAbsolute(firstToken) && basename(firstToken) === adapter.readiness.executable
    ? firstToken
    : adapter.readiness.executable;
  // Startup-file variables go even for a direct caller: a wrapper script provider is a shell too.
  const shellEnv = sanitizeFleetShellEnv(env);
  try {
    // The name travels as a positional parameter, never spliced into the script text. The shell
    // is absolute: a bare `sh` would be looked up on this PATH, behind the lane-writable shim dir.
    const found = spawnSync(FLEET_POSIX_SHELL, ["-c", 'command -v "$1"', "sh", executableName], {
      env: shellEnv,
      ...(cwd ? { cwd } : {}),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: FLEET_PROVIDER_BINARY_PROBE_TIMEOUT_MS,
      killSignal: "SIGKILL"
    });
    if (found.status !== 0 || typeof found.stdout !== "string") return undefined;
    // `command -v` prints one line; keep reading the last one so nothing printed before it counts.
    const path = found.stdout.split("\n").map((line) => line.trim()).filter(Boolean).at(-1);
    if (!path || !isAbsolute(path)) return undefined;
    let realPath = path;
    try {
      realPath = realpathSync(path);
    } catch {
      // A dangling or unreadable link still names the command the shell resolved.
    }
    // `path` comes from the lane PATH, whose first entry (the node shim dir) is lane-writable, so
    // it is as lane-controlled as that dir: a TERM-trapping binary here would stall the same locks
    // the lookup holds.
    const probe = spawnSync(path, [...adapter.readiness.versionArgs], {
      env: shellEnv,
      ...(cwd ? { cwd } : {}),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: FLEET_PROVIDER_BINARY_PROBE_TIMEOUT_MS,
      killSignal: "SIGKILL"
    });
    const versionLine = probe.status === 0
      ? `${probe.stdout ?? ""}\n${probe.stderr ?? ""}`.split("\n").map((line) => line.trim()).find(Boolean)
      : undefined;
    return { path, realPath, version: versionLine?.slice(0, 200) ?? "unavailable" };
  } catch {
    return undefined;
  }
}

export function spawnFleetLane(
  lane: FleetManifestLane,
  input: {
    now?: string;
    darwin?: boolean;
    readinessMs?: number;
    operatorAttestation?: FleetOperatorAttestation;
    /** Deterministic filesystem interleaving seams; production callers omit this. */
    testHooks?: {
      beforeStalePidfileClaim?: (path: string) => void;
      beforeFailedReadinessTerm?: () => void;
      beforeFailedReadinessKill?: () => void;
    };
  } = {}
): FleetManifestLane {
  if (fleetLaneRequiresOperatorAttestation(lane)) {
    if (!input.operatorAttestation) throw new FleetOperatorAttestationRequiredError([lane.laneId]);
    normalizeFleetOperatorAttestation(input.operatorAttestation, "fleet spawn operatorAttestation");
  }
  const worktreeRoot = resolve(lane.worktreePath);
  const sidecarRoot = join(worktreeRoot, ".serai", "fleet");
  const stdoutPath = resolve(lane.stdoutPath ?? join(sidecarRoot, `${lane.laneId}.out.log`));
  const stderrPath = resolve(lane.stderrPath ?? join(sidecarRoot, `${lane.laneId}.err.log`));
  const pidfilePath = resolve(lane.pidfilePath ?? join(sidecarRoot, `${lane.laneId}.pid`));
  const exitStatusPath = resolve(lane.exitStatusPath ?? join(sidecarRoot, `${lane.laneId}.exit`));
  const paths = { stdoutPath, stderrPath, pidfilePath, exitStatusPath };
  const now = input.now ?? new Date().toISOString();
  const sidecarPaths = [stdoutPath, stderrPath, pidfilePath, exitStatusPath];
  const unsafeSidecar = sidecarPaths.find((path) => {
    const fromRoot = relative(sidecarRoot, path);
    if (!fromRoot || fromRoot === ".." || fromRoot.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(fromRoot)) {
      return true;
    }
    let cursor = worktreeRoot;
    for (const segment of relative(worktreeRoot, path).split(/[\\/]+/).slice(0, -1)) {
      cursor = join(cursor, segment);
      if (existsSync(cursor) && lstatSync(cursor).isSymbolicLink()) return true;
    }
    return existsSync(path) && lstatSync(path).isSymbolicLink();
  });
  if (unsafeSidecar) {
    return {
      ...lane,
      status: "failed",
      failure: {
        code: "unsafe-sidecar-path",
        message: `fleet lane ${lane.laneId} refused spawn: sidecar path escapes or follows a symlink`,
        expected: sidecarRoot,
        observed: unsafeSidecar
      }
    };
  }
  const initialWorktreeFailure = verifyFleetLaneWorktree(lane);
  if (
    initialWorktreeFailure &&
    initialWorktreeFailure.code !== "worktree-base-mismatch"
  ) {
    return {
      ...lane,
      status: "failed",
      failure: initialWorktreeFailure
    };
  }
  mkdirSync(sidecarRoot, { recursive: true });
  mkdirSync(dirname(stdoutPath), { recursive: true });
  mkdirSync(dirname(stderrPath), { recursive: true });
  mkdirSync(dirname(pidfilePath), { recursive: true });
  mkdirSync(dirname(exitStatusPath), { recursive: true });
  for (const path of sidecarPaths) {
    const parentRoot = realpathSync(dirname(path));
    const fromRoot = relative(realpathSync(sidecarRoot), parentRoot);
    if (fromRoot === ".." || fromRoot.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(fromRoot)) {
      return {
        ...lane,
        status: "failed",
        failure: {
          code: "unsafe-sidecar-path",
          message: `fleet lane ${lane.laneId} refused spawn: sidecar parent resolved outside the lane-owned directory`,
          expected: realpathSync(sidecarRoot),
          observed: parentRoot
        }
      };
    }
  }
  const requestedReadinessMs = input.readinessMs ?? Number(process.env.SERAI_FLEET_SPAWN_READINESS_MS ?? 250);
  const readinessMs = Number.isFinite(requestedReadinessMs) && requestedReadinessMs > 0
    ? Math.max(25, requestedReadinessMs)
    : 250;
  const readinessIterations = Math.ceil(readinessMs / 25);
  const spawnLockResult = acquireFleetLaneSpawnLock(join(sidecarRoot, "spawn.lock"), readinessIterations);
  if (spawnLockResult.kind === "blocked") {
    return failedFleetLaneSpawn(lane, paths, spawnLockResult.detail, now, spawnLockResult.pid ?? lane.pid);
  }
  const spawnLock = spawnLockResult.lock;
  let survivorFencePid: number | undefined;
  try {
    if (fleetLaneProcessGroupOrPidIsAlive(lane.pid)) {
      const existingLane = { ...lane, ...paths };
      const inspection = inspectFleetLaneProcess(existingLane);
      if (inspection.state === "owned") {
        return { ...existingLane, status: "spawned", failure: undefined };
      }
      if (inspection.state === "unknown") {
        return failedFleetLaneSpawn(
          existingLane,
          paths,
          `live manifest pid ownership is unknown: ${inspection.detail}`,
          now,
          lane.pid
        );
      }
    }
    const pidfileReconciliation = reconcileLiveFleetLanePidfile({ lane, ...paths });
    if (pidfileReconciliation?.kind === "owned") return pidfileReconciliation.lane;
    if (pidfileReconciliation?.kind === "blocked") {
      return failedFleetLaneSpawn(
        lane,
        paths,
        pidfileReconciliation.detail,
        now,
        pidfileReconciliation.pid
      );
    }
    const worktreeFailure = verifyFleetLaneWorktree(lane);
    if (worktreeFailure) {
      return {
        ...lane,
        status: "failed",
        failure: worktreeFailure
      };
    }
    const ownershipToken = randomBytes(32).toString("hex");
    const ownershipMarker = fleetLaneOwnershipMarker(ownershipToken)!;
    const claimResult = acquireFleetLanePidClaim({
      lane,
      ...paths,
      token: ownershipToken,
      waitIterations: readinessIterations,
      beforeStalePidfileClaim: input.testHooks?.beforeStalePidfileClaim
    });
    if (claimResult.kind === "owned") return claimResult.lane;
    if (claimResult.kind === "blocked") {
      return failedFleetLaneSpawn(lane, paths, claimResult.detail, now, claimResult.pid);
    }
    const claim = claimResult.claim;
    let stdoutFd: number | undefined;
    let stderrFd: number | undefined;
    let childPid: number | undefined;
    let spawnedLane: FleetManifestLane | undefined;
    let logBytes = 0;
    let laneTempPath: string | undefined;
    try {
      rmSync(exitStatusPath, { force: true });
      const appendNoFollow = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW;
      stdoutFd = openSync(stdoutPath, appendNoFollow, 0o600);
      stderrFd = openSync(stderrPath, appendNoFollow, 0o600);
      const provider = parseProviderAdapter(lane.providerAdapter ?? "").provider ?? "codex";
      const adapter = getLaneProviderAdapter(provider);
      const environmentManifest = resolveFleetLaneEnvironmentManifest(
        lane.environmentManifest,
        provider,
        lane.laneId
      );
      ensureFleetLaneScopedHome(lane.worktreePath, environmentManifest);
      if (environmentManifest.home === "worktree") {
        laneTempPath = prepareFleetLaneTempDir(lane.worktreePath);
      }
      const nodeShimDir = lane.nodeRuntime ? ensureFleetNodeShim(lane.nodeRuntime, lane.worktreePath) : undefined;
      const monitoredCommand = [
        `: ${shellQuote(ownershipMarker)}`,
        "umask 077",
        "set -C",
        ...(nodeShimDir ? [`export PATH=${shellQuote(nodeShimDir)}:"$PATH"`] : []),
        ...(laneTempPath
          ? [`trap ${shellQuote(fleetLaneTempCleanupCommand(laneTempPath))} EXIT`]
          : []),
        `(${wrapFleetSpawnCommand(lane.spawnCommand, input.darwin ?? platform() === "darwin")})`,
        "status=$?",
        ...(laneTempPath ? [`${fleetLaneTempCleanupCommand(laneTempPath)} && trap - EXIT`] : []),
        `printf '%s\\n' "$status" > ${shellQuote(exitStatusPath)}`,
        'exit "$status"'
      ].join("; ");
      if (environmentManifest.parentMode === "compatibility-inherit") {
        process.stderr.write(
          `[serai] fleet lane ${lane.laneId}: compatibility environment inheritance active for ${environmentManifest.provider}; ${environmentManifest.compatibilityReason}\n`
        );
      }
      const spawnEnv = buildFleetLaneSpawnEnv(
        lane.env,
        fleetLaneParentEnvWithCapabilityFallback(lane, process.env),
        environmentManifest,
        lane.worktreePath,
        laneTempPath,
        fleetLaneScopedHome(lane.worktreePath),
        nodeShimDir
      );
      // B-SEC-LANE-LOGIN-SHELL: the lane shell is non-login and starts by absolute path, because
      // its HOME (and the shim dir that leads its PATH) is lane-writable. PATH is resolved once by
      // the operator's login shell instead, and the provider probe sees exactly this env.
      const laneShellEnv = buildFleetShellEnv(spawnEnv, {
        pathPrefix: nodeShimDir,
        untrustedRoots: [lane.worktreePath]
      });
      const providerBinary = adapter && (lane.spawnTemplateProvenance === "registered-adapter"
        || basename(lane.spawnCommand.trim().split(/\s+/)[0]?.replace(/^['"]|['"]$/g, "") ?? "") === adapter.readiness.executable)
        ? resolveFleetProviderBinary(adapter, laneShellEnv, lane.spawnCommand, lane.worktreePath)
        : undefined;
      const child = spawn(FLEET_POSIX_SHELL, ["-c", monitoredCommand], {
        cwd: lane.worktreePath,
        detached: true,
        stdio: ["ignore", stdoutFd, stderrFd],
        env: laneShellEnv
      });
      childPid = child.pid;
      if (!positivePid(childPid)) throw new Error("spawn returned no positive child pid");
      spawnedLane = {
        ...lane,
        pid: childPid,
        stdoutPath,
        stderrPath,
        logPath: stdoutPath,
        pidfilePath,
        exitStatusPath,
        spawnedAt: now,
        // Describes THIS spawn: an unresolved probe clears a previous spawn's record rather than
        // letting `...lane` carry a stale binary forward on respawn.
        providerBinary,
        lastObservedAt: now,
        status: "spawned",
        failure: undefined
      };
      writeFleetLanePidClaimRecord(claim.fd, { v: 1, pid: childPid, token: ownershipToken, spawnedAt: now });
      // Readiness probing is bounded by iteration count, not a Date.now()
      // deadline: sleepSync sleeps real wall time even when the clock is mocked,
      // and a frozen Date.now() must not be able to make this loop unbounded.
      let ready = false;
      let alive = false;
      let ownershipDetail = "ownership proof was not observed";
      for (let iteration = 0; iteration < readinessIterations; iteration += 1) {
        sleepSync(25);
        alive = pidIsAlive(childPid);
        logBytes = combinedFleetLaneLogBytes({ stdoutPath, stderrPath }) ?? 0;
        ready = false;
        if (existsSync(exitStatusPath)) {
          const exitStatus = readFileSync(exitStatusPath, "utf8").trim();
          if (exitStatus !== "0") break;
          if (!fleetLaneProcessGroupHasRunningMembers(childPid)) {
            const snapshot = readFleetLanePidSnapshot(claim.path);
            ready = samePidfileIdentity(snapshot.identity, claim) &&
              exactFleetLanePidfileMetadata(snapshot).ok && snapshot.record.kind === "structured" &&
              snapshot.record.pid === childPid && snapshot.record.token === ownershipToken;
            break;
          }
          // A lane can write its own exit sidecar. A live group must still
          // prove ownership through the entire startup observation window.
        }
        const inspection = exactClaimedFleetLaneInspection({
          lane: spawnedLane,
          claim,
          pid: childPid,
          token: ownershipToken,
          // This loop already re-reads every 25 ms; one cwd read per iteration keeps its
          // iteration-count bound a wall-time bound.
          probe: { cwdReadAttempts: 1 }
        });
        ownershipDetail = inspection.detail;
        if (alive && inspection.state === "owned") {
          ready = true;
        }
      }
      if (!ready) {
        const exitStatus = existsSync(exitStatusPath) ? readFileSync(exitStatusPath, "utf8").trim() : undefined;
        const cleanup = cleanupFailedFleetLaneSpawn({
          lane: spawnedLane,
          claim,
          pid: childPid,
          token: ownershipToken,
          beforeTerm: input.testHooks?.beforeFailedReadinessTerm,
          beforeKill: input.testHooks?.beforeFailedReadinessKill
        });
        if (cleanup.survivor === 1) survivorFencePid = childPid;
        else if (laneTempPath) cleanupFleetLaneTempDir(laneTempPath);
        child.unref();
        const readinessDetail = exitStatus !== undefined
          ? `readiness exit-status=${exitStatus}; log-bytes=${logBytes}`
          : `readiness ownership failed for pid=${childPid}; alive=${String(alive)}; log-bytes=${logBytes}; ${ownershipDetail}`;
        const detail =
          `${readinessDetail}; cleanup-term=${cleanup.termSignaled}; cleanup-kill=${cleanup.killSignaled}; ` +
          `cleanup-survivor=${cleanup.survivor}; cleanup-proof=${cleanup.proof}; cleanup-sidecar=${cleanup.sidecar}`;
        return {
          ...failedFleetLaneSpawn(lane, paths, detail, now, childPid),
          lastObservedLogBytes: logBytes
        };
      }
      child.unref();
      return {
        ...spawnedLane,
        lastObservedLogBytes: logBytes
      };
    } catch (error) {
      const cleanup = childPid && spawnedLane
        ? cleanupFailedFleetLaneSpawn({
            lane: spawnedLane,
            claim,
            pid: childPid,
            token: ownershipToken,
            beforeTerm: input.testHooks?.beforeFailedReadinessTerm,
            beforeKill: input.testHooks?.beforeFailedReadinessKill
          })
        : undefined;
      if (cleanup?.survivor === 1 && childPid) survivorFencePid = childPid;
      else if (laneTempPath) cleanupFleetLaneTempDir(laneTempPath);
      if (!cleanup) abandonFleetLanePidClaim(claim);
      const detail = [
        error instanceof Error ? error.message : String(error),
        ...(cleanup
          ? [
              `cleanup-term=${cleanup.termSignaled}`,
              `cleanup-kill=${cleanup.killSignaled}`,
              `cleanup-survivor=${cleanup.survivor}`,
              `cleanup-proof=${cleanup.proof}`,
              `cleanup-sidecar=${cleanup.sidecar}`
            ]
          : [])
      ].join("; ");
      return failedFleetLaneSpawn(
        lane,
        paths,
        detail,
        now,
        childPid
      );
    } finally {
      if (stdoutFd !== undefined) closeSync(stdoutFd);
      if (stderrFd !== undefined) closeSync(stderrFd);
      closeFleetLanePidClaim(claim);
    }
  } finally {
    if (survivorFencePid) {
      // The canonical pidfile may have been replaced by an attacker-controlled
      // but syntactically valid record. Retain the independent lock directory as
      // a durable fail-closed fence until the exact survivor PGID is dead.
      retainFleetLaneSurvivorSpawnFence(spawnLock, survivorFencePid);
    } else {
      releaseFleetLaneSpawnLock(spawnLock);
    }
  }
}

export function wrapFleetSpawnCommand(command: string, darwin: boolean): string {
  return darwin ? `caffeinate -i ${command}` : command;
}

/**
 * Parent session carriers and session-local toggles never cross a lane process boundary. One
 * exception: buildFleetLaneSpawnEnv restores SERAI_STORE_MODE=sqlite next to a store path the lane
 * inherits, since that mode is how the file is read rather than a toggle.
 */
export const FLEET_LANE_SCRUBBED_ENV_VARS = [
  "SERAI_SESSION_ID",
  "CLAUDE_CODE_SESSION_ID",
  "CODEX_THREAD_ID",
  "CODEX_SESSION_ID",
  "SERAI_ENCRYPTION_STRICT",
  "SERAI_STORE_MODE",
  "SERAI_RUNTIME_MODE"
] as const;

/**
 * INJ-2: names a lane never receives, from the parent env or from its own manifest env. The host
 * env-file pointer is as good as the credentials in that file, which SEC-06 keeps out of every
 * permission-skipped lane. Withheld silently rather than refused, so a manifest written before
 * INJ-2 (whose lane env still carries it) stays readable and respawnable, minus the pointer.
 */
export const FLEET_LANE_WITHHELD_ENV_VARS: readonly string[] = ["SERAI_HOST_ENV_FILE"];

function resolvedFleetLaneEnvironmentManifest(
  manifest?: FleetLaneEnvironmentManifest
): FleetLaneEnvironmentManifest {
  return manifest ?? getLaneProviderAdapter("codex")!.environmentManifest;
}

function fleetLaneParentEnvWithCapabilityFallback(
  lane: Pick<FleetManifestLane, "assignedSurface">,
  parentEnv: NodeJS.ProcessEnv
): NodeJS.ProcessEnv {
  const env = { ...parentEnv };
  if (env.SERAI_HUB_TOKEN?.trim() || env.SERAI_AGENT_TOKEN?.trim()) return env;
  const parentHome = env.HOME?.trim();
  if (!parentHome) return env;
  const token = readAgentTokenFromConfig(parentHome, lane.assignedSurface);
  if (token) env.SERAI_AGENT_TOKEN = token;
  return env;
}

function fleetLaneScopedHome(worktreePath: string): string {
  return join(resolve(worktreePath), ".serai", "lane-home");
}

/** Private bin dir, inside the ignored lane home, that holds nothing but the pinned `node`. */
export function fleetNodeShimDir(worktreePath: string): string {
  return join(fleetLaneScopedHome(worktreePath), ".node-shim");
}

/** The one name the node-shim dir serves to PATH lookups. */
const FLEET_NODE_SHIM_LINK_NAME = "node";

/** An `ensureFleetNodeShim` stage: a link written beside `node`, then renamed over it. */
const FLEET_NODE_SHIM_STAGE_NAME = /^\.node\.\d+\.[0-9a-f]+$/;

/**
 * B-SEC-NODE-SHIM-ENTRIES: reset the shim dir to the pinned `node` alone. The dir leads the PATH
 * of every lane launch and provider-binary probe, and it sits in the lane-writable
 * worktree, so any other executable in it (a lane-planted pnpm, git, codex, sh, bash) would shadow
 * the real command for the conductor's probe, not just for the lane. Every entry except
 * `node` (checked by the caller) is unlinked without being followed, save one: a stage link a
 * concurrent conductor wrote after this process started and is about to rename over `node`. A
 * directory is refused rather than removed: the conductor never creates one here, and a recursive
 * delete inside lane-writable space could be redirected mid-walk.
 */
function pruneFleetNodeShimDir(dir: string): void {
  const processStartedAt = Date.now() - process.uptime() * 1_000;
  for (const entryName of readdirSync(dir)) {
    if (entryName === FLEET_NODE_SHIM_LINK_NAME) continue;
    const entryPath = join(dir, entryName);
    // Gone already: a concurrent conductor's stage was renamed over `node` or pruned by it.
    const entry = lstatSync(entryPath, { throwIfNoEntry: false });
    if (!entry) continue;
    if (entry.isDirectory()) {
      throw new Error(
        `refusing fleet node shim dir ${dir}: unexpected directory ${entryName}; the shim dir holds only the pinned node. Remove it and retry.`
      );
    }
    if (entry.isSymbolicLink() && FLEET_NODE_SHIM_STAGE_NAME.test(entryName) && entry.mtimeMs >= processStartedAt) {
      continue;
    }
    try {
      unlinkSync(entryPath);
    } catch (error) {
      if ((error as { code?: string }).code !== "ENOENT") throw error;
    }
  }
}

/**
 * Point `<worktree>/.serai/lane-home/.node-shim/node` at the provisioned Node and return
 * the directory, for lanes to put first on PATH. Prepending the runtime's own
 * bin dir instead would also put every sibling there (pnpm, npm, codex in an nvm or
 * Homebrew prefix) ahead of the operator's choices; the shim pins `node` and nothing else,
 * and every call clears anything else out of the dir before the lane starts.
 */
export function ensureFleetNodeShim(nodeRuntime: FleetLaneNodeRuntime, worktreePath: string): string {
  const dir = fleetNodeShimDir(worktreePath);
  ensureFleetLanePrivateDir(worktreePath, fleetLaneScopedHome(worktreePath));
  ensureFleetLanePrivateDir(worktreePath, dir);
  pruneFleetNodeShimDir(dir);
  const link = join(dir, FLEET_NODE_SHIM_LINK_NAME);
  let current: string | undefined;
  try {
    current = readlinkSync(link);
  } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT") {
      throw new Error(`refusing fleet node shim ${link}: the final path must be absent or a symbolic link`);
    }
    current = undefined;
  }
  if (current === nodeRuntime.execPath) return dir;
  const staged = join(dir, `.node.${process.pid}.${randomBytes(8).toString("hex")}`);
  symlinkSync(nodeRuntime.execPath, staged);
  try {
    ensureOwnedPrivateDir(dir);
    renameSync(staged, link);
  } catch (error) {
    rmSync(staged, { force: true });
    throw error;
  }
  return dir;
}

const FLEET_GATE_NODE_SHIM_PREFIX = "serai-fleet-gate-node-";

/**
 * Create a one-shot pinned-Node shim for a conductor gate outside the lane's writable roots.
 * Lane launches intentionally keep their reusable worktree shim; a host gate must not inherit
 * that capability because a surviving lane process can rewrite it after setup but before lookup.
 */
export function createFleetGateNodeShim(nodeRuntime: FleetLaneNodeRuntime, untrustedRoots: readonly string[]): string {
  const root = fleetLaneTempRoot();
  const parents = [resolve(root), realpathSync(root)];
  for (const untrustedRoot of untrustedRoots) {
    const roots = [resolve(untrustedRoot)];
    try {
      roots.push(realpathSync(untrustedRoot));
    } catch {
      // A missing gate cwd still needs the ordinary spawn-error result and shim cleanup.
    }
    if (roots.some((laneRoot) => parents.some((parent) => {
      const fromLane = relative(laneRoot, parent);
      return fromLane === "" || (fromLane !== ".." && !fromLane.startsWith(`..${sep}`) && !isAbsolute(fromLane));
    }))) {
      throw new Error(`refusing fleet gate node shim parent ${root}: it is lane-writable`);
    }
  }
  const dir = mkdtempSync(join(root, FLEET_GATE_NODE_SHIM_PREFIX));
  try {
    ensureOwnedPrivateDir(dir);
    symlinkSync(nodeRuntime.execPath, join(dir, FLEET_NODE_SHIM_LINK_NAME));
    return dir;
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Remove only a directory created by `createFleetGateNodeShim`. */
export function cleanupFleetGateNodeShim(dir: string): void {
  const root = fleetLaneTempRoot();
  if (dirname(dir) !== root || !basename(dir).startsWith(FLEET_GATE_NODE_SHIM_PREFIX)) {
    throw new Error(`refusing fleet gate node shim cleanup outside ${root}`);
  }
  rmSync(dir, { recursive: true, force: true });
}

function installedPnpmStoreDir(worktreePath: string): string | undefined {
  const modulesManifest = join(resolve(worktreePath), "node_modules", ".modules.yaml");
  if (!existsSync(modulesManifest)) return undefined;
  const match = readFileSync(modulesManifest, "utf8").match(/^storeDir:\s*(.+?)\s*$/m);
  if (!match?.[1]) return undefined;
  let value = match[1].trim();
  if (value.startsWith("\"") && value.endsWith("\"")) {
    try {
      value = JSON.parse(value) as string;
    } catch {
      return undefined;
    }
  } else if (value.startsWith("'") && value.endsWith("'")) {
    value = value.slice(1, -1).replaceAll("''", "'");
  }
  if (!value || value.includes("\0") || value.includes("\n") || value.includes("\r")) return undefined;
  return isAbsolute(value) ? value : resolve(worktreePath, value);
}

function ensureFleetLaneScopedHome(worktreePath: string, manifest: FleetLaneEnvironmentManifest): void {
  if (manifest.home !== "worktree") return;
  const home = fleetLaneScopedHome(worktreePath);
  ensureFleetLanePrivateDir(worktreePath, home);
  const storeDir = installedPnpmStoreDir(worktreePath);
  if (storeDir) {
    writeFleetLanePrivateFile(home, ".npmrc", `store-dir=${storeDir}\n`);
  }
}

function ensureFleetLanePrivateDir(worktreePath: string, targetPath: string): void {
  const root = resolve(worktreePath);
  const target = resolve(targetPath);
  const relativeTarget = relative(root, target);
  if (!relativeTarget || relativeTarget === ".." || relativeTarget.startsWith(`..${sep}`) || isAbsolute(relativeTarget)) {
    throw new Error(`refusing fleet private directory ${target}: it must be below worktree ${root}`);
  }
  let current = root;
  for (const component of relativeTarget.split(sep)) {
    current = join(current, component);
    try {
      const entry = lstatSync(current);
      const currentUid = process.getuid?.();
      if (!entry.isDirectory() || entry.isSymbolicLink() || (currentUid !== undefined && entry.uid !== currentUid)) {
        throw new Error(`refusing fleet private directory ${current}: every worktree path component must be a real directory owned by this user`);
      }
    } catch (error) {
      if ((error as { code?: string }).code !== "ENOENT") throw error;
      mkdirSync(current, { mode: 0o700 });
    }
  }
  ensureOwnedPrivateDir(target);
}

function writeFleetLanePrivateFile(directory: string, name: string, contents: string): void {
  const target = join(directory, name);
  try {
    if (lstatSync(target).isSymbolicLink()) {
      throw new Error(`refusing fleet lane ${name} symlink ${target}`);
    }
  } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT") throw error;
  }
  const staged = join(directory, `.${name}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(staged, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    const payload = Buffer.from(contents, "utf8");
    let written = 0;
    while (written < payload.length) {
      const count = writeSync(fd, payload, written, payload.length - written, written);
      if (count < 1) throw new Error(`fleet lane ${name} write made no progress`);
      written += count;
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    ensureOwnedPrivateDir(directory);
    renameSync(staged, target);
  } finally {
    if (fd !== undefined) closeSync(fd);
    rmSync(staged, { force: true });
  }
}

function fleetLaneTempRoot(): string {
  // POSIX Unix-domain socket paths are commonly limited to roughly 100 bytes.
  // The system temp path on macOS can already consume most of that budget.
  return platform() === "win32" ? resolve(tmpdir()) : "/tmp";
}

function fleetLaneTempPath(worktreePath: string): string {
  const laneKey = createHash("sha256")
    .update(resolve(worktreePath))
    .digest("hex")
    .slice(0, 24);
  return join(fleetLaneTempRoot(), `sf-${laneKey}`);
}

function cleanupFleetLaneTempDir(path: string): void {
  const root = fleetLaneTempRoot();
  if (dirname(path) !== root) {
    throw new Error(`refusing fleet lane temp cleanup outside ${root}`);
  }
  rmSync(path, { recursive: true, force: true });
}

function prepareFleetLaneTempDir(worktreePath: string): string {
  const path = fleetLaneTempPath(worktreePath);
  // The exclusive lane spawn lock is already held here, so replacing a stale
  // directory cannot race another legitimate generation of this worktree.
  cleanupFleetLaneTempDir(path);
  mkdirSync(path, { mode: 0o700 });
  return path;
}

function fleetLaneTempCleanupCommand(path: string): string {
  const script = "require('node:fs').rmSync(process.argv[1],{recursive:true,force:true})";
  return `${shellQuote(process.execPath)} -e ${shellQuote(script)} ${shellQuote(path)}`;
}

/**
 * Build the complete permission-skipped child environment from the provider's
 * manifest. Known providers start from empty; unknown custom providers may use
 * an explicit compatibility-inherit manifest, but named and credential-shaped
 * variables are still stripped. Lane scope and capability references are the
 * only secret-shaped names allowed back in.
 */
export function buildFleetLaneSpawnEnv(
  laneEnv: Record<string, string>,
  parentEnv: NodeJS.ProcessEnv = process.env,
  environmentManifest?: FleetLaneEnvironmentManifest,
  worktreePath = process.cwd(),
  laneTempPath = fleetLaneTempPath(worktreePath),
  /**
   * Scoped HOME for a `home: "worktree"` manifest. Defaults to the lane's own
   * `<worktree>/.serai/lane-home`; a read-only host inspection overrides it so
   * the child needs nothing created inside the worktree it is inspecting.
   */
  scopedHomePath = fleetLaneScopedHome(worktreePath),
  /** Pinned-Node shim dir (`ensureFleetNodeShim`) to put first on PATH; absent for unprovisioned lanes. */
  nodeShimDir?: string
): NodeJS.ProcessEnv {
  const manifest = resolvedFleetLaneEnvironmentManifest(environmentManifest);
  const env: NodeJS.ProcessEnv = {};
  const candidateNames = manifest.parentMode === "allowlist"
    ? manifest.allowedParentEnv
    : Object.keys(parentEnv);
  for (const name of candidateNames) {
    if (name === "SERAI_AGENT_TOKEN" && parentEnv.SERAI_HUB_TOKEN?.trim()) continue;
    if (FLEET_LANE_SCRUBBED_ENV_VARS.includes(name as (typeof FLEET_LANE_SCRUBBED_ENV_VARS)[number])) continue;
    if (FLEET_LANE_WITHHELD_ENV_VARS.includes(name)) continue;
    if (fleetLaneEnvNameIsDenied(name, manifest)) continue;
    const value = parentEnv[name];
    if (value !== undefined) env[name] = value;
  }
  for (const [name, value] of Object.entries(laneEnv)) {
    if (FLEET_LANE_WITHHELD_ENV_VARS.includes(name)) continue;
    if (fleetLaneEnvNameIsDenied(name, manifest)) {
      throw new Error(`fleet lane environment refused denied permission-skipped child variable ${name}.`);
    }
    env[name] = value;
  }
  // The scrub above keeps an operator's session-local store toggle out of the lane (9933fe472),
  // while SERAI_STORE_PATH is kept on purpose. A sqlite mode is not a toggle but how that inherited
  // file is read: given the path alone the runtime plans a JSONL journal over the sqlite file.
  // Restore it only next to the parent's own path, and never over a mode the lane env sets itself
  // (same rule as the governed auto-invoke env).
  if (
    parentEnv.SERAI_STORE_MODE === "sqlite" &&
    env.SERAI_STORE_MODE === undefined &&
    env.SERAI_STORE_PATH !== undefined &&
    env.SERAI_STORE_PATH === parentEnv.SERAI_STORE_PATH &&
    // The restore re-admits a parent variable, so it answers to the lane's manifest like any other.
    !fleetLaneEnvNameIsDenied("SERAI_STORE_MODE", manifest)
  ) {
    env.SERAI_STORE_MODE = "sqlite";
  }
  if (nodeShimDir) env.PATH = env.PATH ? `${nodeShimDir}${delimiter}${env.PATH}` : nodeShimDir;
  const parentHome = parentEnv.HOME?.trim();
  if (manifest.home === "worktree") {
    env.HOME = scopedHomePath;
    env.TMPDIR = laneTempPath;
    env.TMP = env.TMPDIR;
    env.TEMP = env.TMPDIR;
  } else if (parentHome) {
    env.HOME = parentHome;
  }
  if (manifest.runtimeHome) {
    const configured = parentEnv[manifest.runtimeHome.env]?.trim();
    if (configured) env[manifest.runtimeHome.env] = configured;
    else if (parentHome) env[manifest.runtimeHome.env] = join(parentHome, manifest.runtimeHome.parentHomeRelative);
  }
  return env;
}

export function buildFleetHostUtilityEnv(
  parentEnv: NodeJS.ProcessEnv = process.env,
  worktreePath = process.cwd()
): NodeJS.ProcessEnv {
  ensureFleetLaneScopedHome(worktreePath, FLEET_HOST_UTILITY_ENVIRONMENT_MANIFEST);
  const hostUtilityTempPath = join(fleetLaneScopedHome(worktreePath), "tmp");
  // A recursive mkdir accepts a lane-planted `tmp` symlink, and TMPDIR would then send the host
  // utility's temp files wherever it points; the same owned-private check as the home applies.
  ensureFleetLanePrivateDir(worktreePath, hostUtilityTempPath);
  return buildFleetLaneSpawnEnv(
    {},
    parentEnv,
    FLEET_HOST_UTILITY_ENVIRONMENT_MANIFEST,
    worktreePath,
    hostUtilityTempPath
  );
}

/**
 * Root of the out-of-tree scratch space a read-only host inspection uses for the
 * worktree at `worktreePath`. Deterministic per worktree and bounded to the same
 * short temp root as a lane temp path, so the socket-path budget still holds.
 */
export function fleetHostInspectionRoot(worktreePath: string): string {
  return `${fleetLaneTempPath(worktreePath)}-ro`;
}

/**
 * Remove the inspection scratch space for `worktreePath`.
 *
 * `buildFleetHostInspectionEnv` creates three directories per inspected worktree and
 * nothing else ever removes them, so a long-lived host accumulated one stale triple per
 * worktree it had ever inspected. Callers run this once every child of the inspection
 * has exited. The lane-temp cleanup guard applies unchanged: the `-ro` root is a direct
 * child of the same temp root, so a path outside it is still refused.
 *
 * The root is keyed by worktree path, so two inspections of the SAME worktree must not
 * overlap: the first to finish would remove the HOME/TMPDIR the other's children are
 * still using. That holds today — a lane worktree belongs to exactly one lane and the
 * conductor pins it once — and it is the assumption to re-check before inspecting a
 * worktree concurrently.
 */
export function cleanupFleetHostInspectionDirs(worktreePath: string): void {
  cleanupFleetLaneTempDir(fleetHostInspectionRoot(worktreePath));
}

/**
 * Create one inspection scratch directory and fail closed unless the current user
 * exclusively owns it.
 *
 * The scratch root lives in the SHARED temp root under a deterministic hash of the
 * worktree path, so on a multi-user host its name is guessable and it can be
 * pre-created by someone else. That matters most for HOME: every git child of the
 * inspection reads `$HOME/.gitconfig`, where `core.fsmonitor` names an executable.
 * A recursive mkdir silently accepts a pre-existing directory, so the ownership and
 * permission check below is the actual guard.
 */
function ensureOwnedPrivateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const refusal = fleetPrivateDirRefusal(path, lstatSync(path));
  if (refusal) throw new Error(refusal);
}

/**
 * Why `entry` (the `lstat` of `path`) cannot be trusted as a directory only this user can write,
 * or `undefined` when it can. The whole decision of {@link ensureOwnedPrivateDir}, kept pure so
 * both platform branches are exercised on any host.
 *
 * POSIX: a real directory, owned by this uid, with no group or other permission bit.
 *
 * Windows: always a refusal. `lstat` there carries no owner (`uid` is 0, `process.getuid` does
 * not exist) and a synthetic mode (0o666, or 0o444 with the read-only attribute) that says
 * nothing about the ACL, so the POSIX test rejected every directory with advice that could not
 * work. Accepting instead would be wrong, not merely unproven: the temp root is configurable
 * and a directory created under a shared one (C:\Windows\Temp, C:\Temp) inherits entries that let
 * other accounts create files in it. Whether another account can write here is answerable only
 * from the directory's security descriptor, which Node does not expose. Until the conductor
 * reads it, a Windows directory is refused and the message says why.
 */
export function fleetPrivateDirRefusal(
  path: string,
  entry: Pick<Stats, "isDirectory" | "isSymbolicLink" | "mode" | "uid">,
  host: { platform: NodeJS.Platform; uid: number | undefined } = { platform: process.platform, uid: process.getuid?.() }
): string | undefined {
  const realDirectory = entry.isDirectory() && !entry.isSymbolicLink();
  if (host.platform === "win32") {
    if (!realDirectory) {
      return `refusing fleet private directory ${path}: it must be a real directory, not a file, symbolic link or junction.`;
    }
    return `refusing fleet private directory ${path}: Windows reports no owner or access-control information through lstat, so it cannot be established that no other account can write here. Fleet lane-private directories and conductor gates are not supported on Windows.`;
  }
  if (
    !realDirectory ||
    (entry.mode & 0o077) !== 0 ||
    (host.uid !== undefined && entry.uid !== host.uid)
  ) {
    return `refusing fleet private directory ${path}: it must be a real directory owned by this user with no group or other access. Remove it (or re-run as the user that owns it) and retry.`;
  }
  return undefined;
}

/**
 * Environment for a host utility that only READS a lane worktree.
 *
 * `buildFleetHostUtilityEnv` scopes HOME and TMPDIR to `<worktree>/.serai/lane-home`
 * and creates it, which is correct for a gate command that runs inside the lane but
 * wrong for the cleanliness check: an inspection meant to be read-only was writing
 * into the very worktree whose cleanliness it was about to judge. Here HOME and
 * TMPDIR both live under the host temp root, so nothing is created inside
 * `worktreePath`. Scrubbing and the parent-env allowlist are unchanged.
 */
export function buildFleetHostInspectionEnv(
  parentEnv: NodeJS.ProcessEnv = process.env,
  worktreePath = process.cwd()
): NodeJS.ProcessEnv {
  const inspectionRoot = fleetHostInspectionRoot(worktreePath);
  const inspectionHome = join(inspectionRoot, "h");
  const inspectionTempPath = join(inspectionRoot, "t");
  // Root first: a scratch root someone else can write to lets them replace either leaf.
  ensureOwnedPrivateDir(inspectionRoot);
  ensureOwnedPrivateDir(inspectionHome);
  ensureOwnedPrivateDir(inspectionTempPath);
  return buildFleetLaneSpawnEnv(
    {},
    parentEnv,
    FLEET_HOST_UTILITY_ENVIRONMENT_MANIFEST,
    worktreePath,
    inspectionTempPath,
    inspectionHome
  );
}

export function spawnFleetLanes(
  manifest: FleetManifest,
  input: {
    onlyLaneId?: string;
    now?: string;
    darwin?: boolean;
    readinessMs?: number;
    /** Deterministic test seam for the declared launch stagger. */
    sleep?: (ms: number) => void;
  } = {}
): FleetManifest {
  const authorizedManifest = applyFleetOperatorAttestation(manifest);
  const target = input.onlyLaneId;
  const now = input.now ?? new Date().toISOString();
  const sleep = input.sleep ?? sleepSync;
  let previousOffsetMs = 0;
  return {
    ...authorizedManifest,
    updatedAt: now,
    lanes: authorizedManifest.lanes.map((lane) => {
      if (target && lane.laneId !== target) return lane;
      if (!target) {
        sleep(Math.max(0, lane.staggerOffsetMs - previousOffsetMs));
        previousOffsetMs = lane.staggerOffsetMs;
      }
      const spawned = spawnFleetLane(lane, {
        now,
        darwin: input.darwin,
        readinessMs: input.readinessMs,
        operatorAttestation: authorizedManifest.operatorAttestation
      });
      const reconciledExistingGeneration =
        lane.status === "spawned" &&
        spawned.status === "spawned" &&
        lane.pid === spawned.pid &&
        lane.spawnedAt === spawned.spawnedAt;
      return target
        ? { ...spawned, respawnCount: reconciledExistingGeneration ? lane.respawnCount : lane.respawnCount + 1 }
        : spawned;
    })
  };
}

export function spawnFleetLanesInManifest(
  manifestPath: string,
  input: {
    onlyLaneId?: string;
    now?: string;
    darwin?: boolean;
    readinessMs?: number;
    lockWaitMs?: number;
    /**
     * Policy attestation to record before spawning. Applied to the manifest read under the
     * mutation lock, so it is never written back from an unlocked earlier copy.
     */
    operatorAttestation?: FleetOperatorAttestation;
  } = {}
): FleetManifest {
  return mutateFleetManifest(
    manifestPath,
    (manifest) => {
      if (
        input.onlyLaneId &&
        !manifest.lanes.some((lane) => lane.laneId === input.onlyLaneId)
      ) {
        throw new Error(`fleet manifest has no lane ${input.onlyLaneId}`);
      }
      return spawnFleetLanes(applyFleetOperatorAttestation(manifest, input.operatorAttestation), input);
    },
    input.lockWaitMs === undefined ? {} : { waitMs: input.lockWaitMs }
  );
}

export function summarizeFleetSpawn(manifest: FleetManifest, onlyLaneId?: string): {
  spawned: boolean;
  failures: Array<{ laneId: string; failure: NonNullable<FleetManifestLane["failure"]> }>;
} {
  const lanes = onlyLaneId ? manifest.lanes.filter((lane) => lane.laneId === onlyLaneId) : manifest.lanes;
  return {
    spawned: lanes.length > 0 && lanes.every((lane) => lane.status === "spawned"),
    failures: lanes.flatMap((lane) => lane.status === "failed" && lane.failure
      ? [{ laneId: lane.laneId, failure: lane.failure }]
      : [])
  };
}

export function provisionFleetLanes(manifest: FleetManifest, input: { onlyLaneId?: string; rootDir?: string } = {}): void {
  for (const lane of manifest.lanes) {
    if (input.onlyLaneId && lane.laneId !== input.onlyLaneId) continue;
    provisionFleetLane(lane, input.rootDir);
  }
}

function pidIsAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === "EPERM";
  }
}

function ageMs(value: string | undefined, now: Date): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? Math.max(0, now.getTime() - parsed) : undefined;
}

function fileUpdatedAt(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return statSync(path).mtime.toISOString();
  } catch {
    return undefined;
  }
}

export function inspectFleetConductor(input: {
  manifestPath: string;
  manifestUpdatedAt?: string;
  missingSinceAt?: string;
  now?: Date;
  processAlive?: (pid: number | undefined) => boolean;
}): FleetConductorLiveness {
  const now = input.now ?? new Date();
  const paths = conductorPathsForManifest(input.manifestPath);
  const record = readDaemonPidRecord(paths.pidPath);
  const pidAlive = (input.processAlive ?? pidIsAlive)(record?.pid);
  const heartbeatAgeMs = ageMs(record?.heartbeatAt, now);
  const journalUpdatedAt = fileUpdatedAt(paths.journalPath);
  const journalAgeMs = ageMs(journalUpdatedAt, now);
  const signalAt = record?.heartbeatAt ?? journalUpdatedAt ?? input.missingSinceAt ?? input.manifestUpdatedAt;
  const signalAgeMs = ageMs(signalAt, now);
  const stale = heartbeatAgeMs !== undefined
    ? heartbeatAgeMs > FLEET_CONDUCTOR_DEAD_AFTER_MS
    : signalAgeMs !== undefined && signalAgeMs > FLEET_CONDUCTOR_DEAD_AFTER_MS;
  const dead = stale && (!pidAlive || heartbeatAgeMs === undefined || heartbeatAgeMs > FLEET_CONDUCTOR_DEAD_AFTER_MS);
  const reason = !dead
    ? undefined
    : !record
      ? "pidfile-missing" as const
      : !pidAlive
        ? "pid-not-alive" as const
        : heartbeatAgeMs === undefined
          ? "heartbeat-missing" as const
          : "heartbeat-stale" as const;
  return {
    manifestPath: resolve(input.manifestPath),
    pidPath: paths.pidPath,
    journalPath: paths.journalPath,
    ...(record?.pid ? { pid: record.pid } : {}),
    pidAlive,
    ...(record?.heartbeatAt ? { heartbeatAt: record.heartbeatAt } : {}),
    ...(heartbeatAgeMs !== undefined ? { heartbeatAgeMs } : {}),
    ...(journalUpdatedAt ? { journalUpdatedAt } : {}),
    ...(journalAgeMs !== undefined ? { journalAgeMs } : {}),
    ...(signalAgeMs !== undefined ? { signalAgeMs } : {}),
    staleAfterMs: FLEET_CONDUCTOR_DEAD_AFTER_MS,
    stale,
    dead,
    ...(reason ? { reason } : {})
  };
}

function validIso(value: string | undefined): string | undefined {
  return value && Number.isFinite(Date.parse(value)) ? value : undefined;
}

export function buildOpsStatusRowInputs(input: {
  sync?: {
    verdict: "ok" | "warn" | "crit";
    topReasons: string[];
    computedAt: string;
  };
  fleets: FleetConductorLiveness[];
  now?: Date;
}): [CliOpsStatusRowInput, CliOpsStatusRowInput] {
  const now = input.now ?? new Date();
  const syncComputedAt = validIso(input.sync?.computedAt);
  const syncStatus = input.sync?.verdict === "ok"
    ? "green"
    : input.sync?.verdict === "warn"
      ? "amber"
      : input.sync?.verdict === "crit"
        ? "red"
        : "unknown";
  const syncRow: CliOpsStatusRowInput = {
    key: "sync",
    status: syncStatus,
    lastGoodAt: syncStatus === "green" ? syncComputedAt ?? null : null,
    signalAgeMs: syncComputedAt ? ageMs(syncComputedAt, now) ?? null : null,
    reason: input.sync?.topReasons[0] ?? (syncStatus === "green" ? "sync healthy" : "sync signal unavailable"),
    drilldown: { label: "Inspect sync", command: "hub sync-status --json" }
  };

  const dead = input.fleets.filter((conductor) => conductor.dead);
  const oldestLiveHeartbeat = input.fleets
    .filter((conductor) => !conductor.dead)
    .map((conductor) => validIso(conductor.heartbeatAt))
    .filter((value): value is string => Boolean(value))
    .sort((left, right) => Date.parse(left) - Date.parse(right))[0];
  const maxSignalAgeMs = input.fleets.reduce<number | undefined>((max, conductor) => {
    if (conductor.signalAgeMs === undefined) return max;
    return max === undefined ? conductor.signalAgeMs : Math.max(max, conductor.signalAgeMs);
  }, undefined);
  const fleetStatus = input.fleets.length === 0
    ? "unknown"
    : dead.length > 0
      ? "red"
      : (maxSignalAgeMs ?? 0) > FLEET_CONDUCTOR_DEAD_AFTER_MS / 2
        ? "amber"
        : "green";
  const firstManifest = input.fleets[0]?.manifestPath;
  const fleetRow: CliOpsStatusRowInput = {
    key: "fleets",
    status: fleetStatus,
    lastGoodAt: dead.length === 0 ? oldestLiveHeartbeat ?? null : null,
    signalAgeMs: maxSignalAgeMs ?? null,
    reason: fleetStatus === "unknown"
      ? "no active fleet conductor signal"
      : dead.length > 0
        ? `${dead.length} conductor${dead.length === 1 ? "" : "s"} dead (${dead[0]!.reason ?? "unknown"})`
        : fleetStatus === "amber"
          ? `oldest conductor heartbeat is ${maxSignalAgeMs}ms old`
          : `${input.fleets.length} fleet conductor${input.fleets.length === 1 ? "" : "s"} live`,
    drilldown: {
      label: "Inspect fleets",
      ...(firstManifest ? { command: `hub fleet status --json --manifest ${shellQuote(firstManifest)}` } : {})
    }
  };
  return [syncRow, fleetRow];
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  const signal = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(signal, 0, 0, ms);
}

export function classifyFleetLaneLiveness(input: {
  lane: FleetManifestLane;
  nowMs?: number;
  lastHubCheckInAt?: string;
  staleMinutes?: number;
  taskStatus?: string;
  worktreeDirty?: boolean;
}): FleetLaneLiveness {
  const nowMs = input.nowMs ?? Date.now();
  const staleMinutes = input.staleMinutes ?? 10;
  const logBytes = combinedFleetLaneLogBytes(input.lane);
  const previous = input.lane.lastObservedLogBytes;
  const logGrowthBytes = logBytes !== undefined && previous !== undefined ? logBytes - previous : undefined;
  // The wrapper can exit while the `codex exec` process group keeps working, so a
  // dead leader pid alone is not death: ask the process group first.
  const pidAlive = fleetLaneProcessGroupOrPidIsAlive(input.lane.pid);
  const lastCheckInMs = input.lastHubCheckInAt ? Date.parse(input.lastHubCheckInAt) : undefined;
  const lastObservedMs = input.lane.lastObservedAt ? Date.parse(input.lane.lastObservedAt) : undefined;
  const quietSinceMs = Math.max(
    Number.isFinite(lastCheckInMs) ? lastCheckInMs! : 0,
    Number.isFinite(lastObservedMs) ? lastObservedMs! : 0
  );
  const stale = quietSinceMs > 0 && nowMs - quietSinceMs >= staleMinutes * 60_000;
  const noLogGrowth = logGrowthBytes !== undefined ? logGrowthBytes <= 0 : true;
  const recentCheckIn = Number.isFinite(lastCheckInMs) && nowMs - lastCheckInMs! < staleMinutes * 60_000;
  const terminalTask = input.taskStatus !== undefined && ["succeeded", "failed", "blocked", "cancelled"].includes(input.taskStatus);
  const worktreeDirty = input.worktreeDirty ?? fleetLaneWorktreeIsDirty(input.lane);
  // A missing/dead leader pid is not proof of dead work when a detached descendant
  // is still writing or the worktree contains edits that an autonomous kill could
  // destroy. Surface that asymmetric-risk case as suspect so callers escalate it
  // instead of counting the lane as free capacity.
  const suspect = !terminalTask && !pidAlive && (!noLogGrowth || worktreeDirty);
  const pidDeath = !pidAlive && !suspect;
  const dead = !suspect && (pidDeath || terminalTask || (stale && noLogGrowth && !recentCheckIn));
  const state: FleetLaneLiveness["state"] = suspect ? "suspect" : dead ? "dead" : "live";
  const conductorManifestPath = input.lane.env.SERAI_FLEET_MANIFEST;
  const conductor = conductorManifestPath
    ? inspectFleetConductor({ manifestPath: conductorManifestPath, now: new Date(nowMs) })
    : undefined;
  return {
    laneId: input.lane.laneId,
    taskId: input.lane.taskId,
    pid: input.lane.pid,
    pidAlive,
    logPath: input.lane.logPath ?? input.lane.stdoutPath,
    logBytes,
    logGrowthBytes,
    lastHubCheckInAt: input.lastHubCheckInAt,
    ...(conductor ? { conductor } : {}),
    state,
    worktreeDirty,
    dead,
    reason: suspect
      ? !noLogGrowth && worktreeDirty
        ? "pid-not-alive-with-log-growth-and-dirty-worktree"
        : !noLogGrowth
          ? "pid-not-alive-with-log-growth"
          : "pid-not-alive-with-dirty-worktree"
      : !dead
        ? undefined
      : !pidAlive
        ? "pid-not-alive"
        : terminalTask
          ? "terminal-task-live-pid"
          : "no-log-growth-and-no-hub-checkin"
  };
}

export function latestFleetCheckIns(runEvents: Array<{ eventType?: string; occurredAt?: string; safePayload?: Record<string, unknown> }>): Map<string, string> {
  const byTask = new Map<string, string>();
  for (const event of runEvents) {
    if (event.eventType !== "DelegationProgressNoted") continue;
    const taskId = event.safePayload?.taskId;
    if (typeof taskId !== "string" || !event.occurredAt) continue;
    const previous = byTask.get(taskId);
    if (!previous || event.occurredAt > previous) byTask.set(taskId, event.occurredAt);
  }
  return byTask;
}

export function buildLaneEnv(input: {
  workspaceId: string;
  projectId?: string;
  actorId?: string;
  surface?: string;
  sessionId?: string;
  taskId?: string;
  runId?: string;
  fanOutGroupId?: string;
  laneRole?: string;
  laneClaims?: string[];
  manifestPath?: string;
}): Record<string, string> {
  const env: Record<string, string> = {
    SERAI_WORKSPACE_ID: input.workspaceId
  };
  const optional: Record<string, string | undefined> = {
    SERAI_PROJECT_ID: input.projectId,
    SERAI_ACTOR_ID: input.actorId,
    SERAI_SURFACE: input.surface,
    SERAI_SESSION_ID: input.sessionId,
    // The CLI's surface detector reads SERAI_INVOKING_SURFACE, not SERAI_SURFACE, so a
    // lane exporting only the latter can't key its per-surface durable token
    // (~/.serai/agent.<surface>.json) and falls back to whichever identity is first on
    // disk. Export both so bare `hub` verbs in a lane resolve the lane's own surface.
    SERAI_INVOKING_SURFACE: input.surface,
    SERAI_TASK_ID: input.taskId,
    SERAI_RUN_ID: input.runId,
    SERAI_FANOUT_ID: input.fanOutGroupId,
    SERAI_LANE_ROLE: input.laneRole,
    SERAI_LANE_CLAIMS: input.laneClaims?.join(","),
    SERAI_FLEET_MANIFEST: input.manifestPath
    // INJ-2: no SERAI_HOST_ENV_FILE. A permission-skipped lane must not be handed the path to
    // the credentials SEC-06 keeps out of its env; DB checks go through the hub-held route.
  };
  for (const [key, value] of Object.entries(optional)) {
    if (value) env[key] = value;
  }
  return env;
}

export function laneTaskIdFromFlagsOrEnv(flags: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): string {
  const taskId = typeof flags.taskId === "string" && flags.taskId.trim() ? flags.taskId.trim() : env.SERAI_TASK_ID?.trim();
  if (!taskId) throw new Error("lane command requires --taskId or SERAI_TASK_ID.");
  return taskId;
}

export function readOptionalFleetManifest(path: string | undefined): FleetManifest | undefined {
  if (!path) return undefined;
  if (!existsSync(path)) throw new Error(`fleet manifest not found: ${path}`);
  return readFleetManifest(path);
}
