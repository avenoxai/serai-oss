import { fleetOwnerClaimStatus, type FleetOwnerClaim } from "./fleet-owner-claim.js";
/**
 * `SERAI_DOCTOR_PROCESS_TABLE` is a test-only hook for supplying a JSON array of
 * DoctorProcessRecord rows. It is consulted only when set and when the caller did not
 * inject a process lister; production otherwise reads the host table through `ps`.
 */
import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import { existsSync, opendirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { hasCriticalSwapPressure, type FleetSystemResources, type McpLaunchBuildContract } from "@serai/core";

import { daemonPidfilePath, resolveSeraiCacheDir } from "./agent-config.js";

const MAX_TEMP_HOMES = 128;
const MAX_PROCESS_ROWS = 2_048;
/**
 * DB31-8. This is not a display bound: every `codex exec` process group that is NOT in the
 * owned set is published as STALE, so a group dropped by truncation is reported as an abandoned
 * lane and gets killed. A live machine carried 271 fleet group directories against the previous
 * cap of 64, which silently misclassified whichever groups the filesystem listed last.
 */
const MAX_FLEET_MANIFESTS = 512;
/**
 * The directory scan stays bounded even though the cap grew: entries beyond this are not read at
 * all, so a pathological `.serai/cache/fleets` cannot turn `hub doctor` into an unbounded walk.
 * Only above this many group directories does truncation become unordered again.
 */
const MAX_FLEET_GROUP_DIR_SCAN = 4_096;
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_ARTIFACT_ERRORS = 64;
const MAX_ARTIFACT_PATH_CHARS = 512;
const MAX_ARTIFACT_ERROR_CHARS = 240;
const DEFAULT_STALE_CODEX_MS = 6 * 60 * 60 * 1_000;
const PROCESS_TABLE_ENV_ERROR = "SERAI_DOCTOR_PROCESS_TABLE must be a JSON array of rows with positive integer pid and pgid, non-negative integer ppid, non-negative finite elapsedMs, and a non-empty command.";

export interface DoctorProcessRecord {
  pid: number;
  ppid: number;
  pgid: number;
  elapsedMs: number;
  command: string;
}

interface DaemonPidRecord {
  pid: number;
}

export interface DoctorCensusArtifactError {
  kind: "daemon-pidfile" | "fleet-manifest";
  path: string;
  error: string;
}

export type DoctorFleetOwnerLease = { manifestPath: string } & ReturnType<typeof fleetOwnerClaimStatus>;

export interface DoctorCensusDependencies {
  listTempHomeNames: (root: string, limit: number) => string[];
  readDaemonPid: (homeDir: string) => DaemonPidRecord | undefined;
  listProcesses: (limit: number) => DoctorProcessRecord[];
  resolveFleetCacheRoot: (projectRoot: string) => string;
  listOwnedFleetProcessGroups: (input: {
    cwd: string;
    projectRoot: string;
    fleetCacheRoot: string;
    env: NodeJS.ProcessEnv;
    limit: number;
    onArtifactError?: (path: string, error: unknown) => void;
    onOwnerLease?: (lease: DoctorFleetOwnerLease) => void;
    now?: string;
  }) => Set<number>;
}

export interface DoctorProcessCensus {
  bounded: {
    maxTempHomes: number;
    maxProcessRows: number;
    maxFleetManifests: number;
    maxArtifactErrors: number;
    staleCodexThresholdMs: number;
  };
  scanned: {
    tempHomes: number;
    processRows: number;
    ownedFleetProcessGroups: number;
  };
  orphanBenchHomes: Array<{
    homeDir: string;
    pidfilePath: string;
    pid?: number;
    status: "live" | "stale";
  }>;
  unownedDetachedSyncDaemons: Array<{
    pid: number;
    pgid: number;
    homeDir?: string;
    command: string;
  }>;
  staleCodexExecGroups: Array<{
    pgid: number;
    pids: number[];
    oldestAgeMs: number;
    command: string;
  }>;
  mcpServerProcesses?: Array<{
    pid: number;
    startedAt: string;
    /** Internal census evidence; omitted from the public runtime projection. */
    matchesProjectRoot?: boolean;
  }>;
  fleetOwnerLeases?: DoctorFleetOwnerLease[];
  artifactErrors: DoctorCensusArtifactError[];
  artifactErrorsTruncated: boolean;
  censusUnavailable?: string;
}

export interface CollectDoctorProcessCensusInput {
  homeDir: string;
  /**
   * Host-scope injection. `cwd`, `projectRoot`, and `env` describe ONE thing — the tree
   * this census inspects — so their ambient defaults are all-or-nothing: pinning `cwd` or
   * `projectRoot` also stops `env` from falling back to the live `process.env`. Without
   * that coupling a caller could pin a sandbox root and still have the host's
   * `SERAI_FLEET_MANIFEST` (an absolute path outside the pinned root) counted into the
   * scan. Pass `env` explicitly to inspect the live host, as `hub doctor` does.
   */
  cwd?: string;
  projectRoot?: string;
  env?: NodeJS.ProcessEnv;
  nowMs?: number;
  staleCodexThresholdMs?: number;
  tempRoot?: string;
  dependencies?: Partial<DoctorCensusDependencies>;
}

/** Env for a caller-pinned scope that supplied no env of its own: never the host's. */
const PINNED_SCOPE_ENV: NodeJS.ProcessEnv = Object.freeze({});

interface DoctorSyncHealthShape {
  health: { verdict: "ok" | "warn" | "crit"; reasons?: string[] };
  daemon?: { stale?: boolean };
  scopes?: Array<{
    outboxDepth?: number;
    outbox?: { dlqCount?: number };
    failureSearchDeadLetters?: { count?: number; byErrorKind?: Record<string, number>; malformed?: number; unreadable?: boolean };
    failureSearchQuarantine?: { count?: number; unreadable?: boolean };
  }>;
}

export interface CompactDoctorSyncHealth {
  verdict: "ok" | "warn" | "crit";
  stale?: boolean;
  outboxDepth: number;
  dlqCount: number;
  failureSearchDeadLetters: { count: number; byErrorKind: Record<string, number>; malformed: number; unreadableScopes: number };
  failureSearchQuarantine: { count: number; unreadableScopes: number };
  blockedReason?: string;
}

export interface CompactDoctorProcessCensus {
  fleetOwnerLeases?: { unclaimed: number; "claimed-fresh": number; "claimed-expired": number; "claimed-clock-uncertain": number; uncoveredWorktrees: number; clockRollback: number };
  counts: {
    orphanBenchHomes: number;
    unownedDetachedSyncDaemons: number;
    staleCodexExecGroups: number;
    mcpServerProcesses: number;
    artifactErrors: number;
  };
  artifactErrorsTruncated: boolean;
  censusUnavailable?: string;
}

/**
 * Stable, paste-safe subset of the operational doctor report. This deliberately names every
 * field it publishes: the full report contains host paths, process argv and backend diagnostics
 * that must never drift into this profile through object spreading.
 */
export interface DoctorOperationalProfile {
  verdict?: "proceed" | "proceed-with-info" | "stop";
  sync: {
    verdict: "ok" | "warn" | "crit";
    stale: boolean;
    outboxDepth: number;
    dlqCount: number;
  };
  processes: {
    orphanBenchHomes: number;
    unownedDetachedSyncDaemons: number;
    staleCodexExecGroups: number;
    mcpServerProcesses: number;
    artifactErrors: number;
    artifactErrorsTruncated: boolean;
    censusAvailable: boolean;
  };
  host: {
    criticalSwapPressure: boolean;
  };
}

export interface DoctorOperationalProfileEnvelope {
  schemaVersion: 1;
  operationalProfile: DoctorOperationalProfile;
}

function compactSyncHealth(input: DoctorSyncHealthShape): CompactDoctorSyncHealth {
  const outboxDepth = input.scopes?.reduce((total, scope) => total + (scope.outboxDepth ?? 0), 0) ?? 0;
  const dlqCount = input.scopes?.reduce((total, scope) => total + (scope.outbox?.dlqCount ?? 0), 0) ?? 0;
  const blockedReason = input.health.verdict === "ok" ? undefined : input.health.reasons?.[0];
  const failureSearchDeadLetters = (input.scopes ?? []).reduce((summary, scope) => {
    summary.count += scope.failureSearchDeadLetters?.count ?? 0;
    summary.malformed += scope.failureSearchDeadLetters?.malformed ?? 0;
    if (scope.failureSearchDeadLetters?.unreadable) summary.unreadableScopes += 1;
    for (const [kind, count] of Object.entries(scope.failureSearchDeadLetters?.byErrorKind ?? {})) {
      summary.byErrorKind[kind] = (summary.byErrorKind[kind] ?? 0) + count;
    }
    return summary;
  }, { count: 0, byErrorKind: {} as Record<string, number>, malformed: 0, unreadableScopes: 0 });
  const failureSearchQuarantine = (input.scopes ?? []).reduce((summary, scope) => ({
    count: summary.count + (scope.failureSearchQuarantine?.count ?? 0),
    unreadableScopes: summary.unreadableScopes + (scope.failureSearchQuarantine?.unreadable ? 1 : 0)
  }), { count: 0, unreadableScopes: 0 });
  return {
    verdict: input.health.verdict,
    ...(input.daemon?.stale === true ? { stale: true } : {}),
    outboxDepth,
    dlqCount,
    failureSearchDeadLetters,
    failureSearchQuarantine,
    ...(blockedReason ? { blockedReason } : {})
  };
}

function compactProcessCensus(input: DoctorProcessCensus): CompactDoctorProcessCensus {
  const fleetOwnerLeases = input.fleetOwnerLeases?.reduce((counts, lease) => {
    counts[lease.state] += 1;
    counts.uncoveredWorktrees += lease.uncoveredWorktrees.length;
    if (lease.clockRollback) counts.clockRollback += 1;
    return counts;
  }, { unclaimed: 0, "claimed-fresh": 0, "claimed-expired": 0, "claimed-clock-uncertain": 0, uncoveredWorktrees: 0, clockRollback: 0 });
  return {
    ...(fleetOwnerLeases ? { fleetOwnerLeases } : {}),
    counts: {
      orphanBenchHomes: input.orphanBenchHomes.length,
      unownedDetachedSyncDaemons: input.unownedDetachedSyncDaemons.length,
      staleCodexExecGroups: input.staleCodexExecGroups.length,
      mcpServerProcesses: input.mcpServerProcesses?.length ?? 0,
      artifactErrors: input.artifactErrors.length
    },
    artifactErrorsTruncated: input.artifactErrorsTruncated,
    ...(input.censusUnavailable ? { censusUnavailable: input.censusUnavailable } : {})
  };
}

function projectDoctorOperationalProfile(input: {
  verdict?: "proceed" | "proceed-with-info" | "stop";
  syncHealth: DoctorSyncHealthShape;
  processCensus: DoctorProcessCensus;
  criticalSwapPressure: boolean;
}): DoctorOperationalProfileEnvelope {
  const sync = compactSyncHealth(input.syncHealth);
  const processes = compactProcessCensus(input.processCensus);
  return {
    schemaVersion: 1,
    operationalProfile: {
      ...(input.verdict ? { verdict: input.verdict } : {}),
      sync: {
        verdict: sync.verdict,
        stale: sync.stale === true,
        outboxDepth: sync.outboxDepth,
        dlqCount: sync.dlqCount
      },
      processes: {
        orphanBenchHomes: processes.counts.orphanBenchHomes,
        unownedDetachedSyncDaemons: processes.counts.unownedDetachedSyncDaemons,
        staleCodexExecGroups: processes.counts.staleCodexExecGroups,
        mcpServerProcesses: processes.counts.mcpServerProcesses,
        artifactErrors: processes.counts.artifactErrors,
        artifactErrorsTruncated: processes.artifactErrorsTruncated,
        censusAvailable: processes.censusUnavailable === undefined
      },
      host: { criticalSwapPressure: input.criticalSwapPressure }
    }
  };
}

export interface DoctorRuntimeReport {
  cli: {
    commit: string | null;
    builtAt: string | null;
    bundleSha256: string | null;
    current: boolean;
  };
  mcp: {
    launchMode: "package" | "source-tsx";
    distNewestAt: string | null;
    srcNewestAt: string | null;
    distStale: boolean;
    processes: Array<{ pid: number; startedAt: string; predatesSource: boolean }>;
  };
}

export function buildDoctorRuntimeReport(input: {
  cliCurrent: boolean;
  launch: McpLaunchBuildContract;
  processCensus: DoctorProcessCensus;
}): DoctorRuntimeReport {
  const sourceMs = input.launch.srcNewestAt ? Date.parse(input.launch.srcNewestAt) : Number.NaN;
  return {
    cli: {
      commit: input.launch.commit,
      builtAt: input.launch.builtAt,
      bundleSha256: input.launch.bundleSha256,
      current: input.cliCurrent
    },
    mcp: {
      launchMode: input.launch.launchMode,
      distNewestAt: input.launch.distNewestAt,
      srcNewestAt: input.launch.srcNewestAt,
      distStale: input.launch.distStale,
      processes: (input.processCensus.mcpServerProcesses ?? [])
        .filter((process) => process.matchesProjectRoot !== false)
        .map((process) => ({
          pid: process.pid,
          startedAt: process.startedAt,
          predatesSource: Number.isFinite(sourceMs) && Date.parse(process.startedAt) < sourceMs
        }))
    }
  };
}

export function composeDoctorOperationalReport<
  Report extends { verdict?: "proceed" | "proceed-with-info" | "stop" },
  SyncAssessment extends DoctorSyncHealthShape
>(
  report: Report,
  input: { syncHealth: SyncAssessment; processCensus: DoctorProcessCensus; hostResources?: FleetSystemResources }
): Report & DoctorOperationalProfileEnvelope & { syncHealth: SyncAssessment; processCensus: DoctorProcessCensus; hostResources?: FleetSystemResources; hostPressureReason?: string };
export function composeDoctorOperationalReport<
  Report extends { verdict?: "proceed" | "proceed-with-info" | "stop" },
  SyncAssessment extends DoctorSyncHealthShape
>(
  report: Report,
  input: { syncHealth: SyncAssessment; processCensus: DoctorProcessCensus; hostResources?: FleetSystemResources },
  options: { compact: true }
): Report & DoctorOperationalProfileEnvelope & { syncHealth: CompactDoctorSyncHealth; processCensus: CompactDoctorProcessCensus; hostResources?: FleetSystemResources; hostPressureReason?: string };
export function composeDoctorOperationalReport<
  Report extends { verdict?: "proceed" | "proceed-with-info" | "stop" },
  SyncAssessment extends DoctorSyncHealthShape
>(
  report: Report,
  input: {
    syncHealth: SyncAssessment;
    processCensus: DoctorProcessCensus;
    hostResources?: FleetSystemResources;
  },
  options?: { compact?: boolean }
): Report & {
  syncHealth: SyncAssessment | CompactDoctorSyncHealth;
  processCensus: DoctorProcessCensus | CompactDoctorProcessCensus;
  hostResources?: FleetSystemResources;
  hostPressureReason?: string;
} & DoctorOperationalProfileEnvelope {
  const criticalSwap = hasCriticalSwapPressure(input.hostResources ?? {});
  const verdict = input.syncHealth.health.verdict === "crit" || criticalSwap
    ? "stop"
    : input.syncHealth.health.verdict === "warn" && report.verdict === "proceed"
      ? "proceed-with-info"
      : report.verdict;
  return {
    ...report,
    ...(verdict ? { verdict } : {}),
    ...projectDoctorOperationalProfile({
      verdict,
      syncHealth: input.syncHealth,
      processCensus: input.processCensus,
      criticalSwapPressure: criticalSwap
    }),
    ...(criticalSwap ? { hostPressureReason: "Critical swap pressure blocks gates and fleet admission." } : {}),
    syncHealth: options?.compact ? compactSyncHealth(input.syncHealth) : input.syncHealth,
    processCensus: options?.compact ? compactProcessCensus(input.processCensus) : input.processCensus,
    ...(input.hostResources ? { hostResources: input.hostResources } : {})
  };
}

function readDirectoryNamesBounded(root: string, limit: number): string[] {
  const directory = opendirSync(root);
  const names: string[] = [];
  try {
    while (names.length < limit) {
      const entry = directory.readSync();
      if (!entry) break;
      if (entry.isDirectory()) names.push(entry.name);
    }
  } finally {
    directory.closeSync();
  }
  return names;
}

/** Directory mtime, with a torn-down group sorting oldest rather than aborting the census. */
function directoryMtimeMs(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * Fleet group directory names, newest first, truncated to `limit`.
 *
 * DB31-8: the previous scan took the first `limit` names in raw dirent order, which is filesystem
 * hash order on APFS — so which fleets counted as "owned" (and therefore which live lanes escaped
 * the stale-codex readout) was decided by nothing at all. Recency is the cheap proxy for "still
 * running", so when the cap bites it is the oldest groups that go.
 *
 * Under the limit no stat work happens: the caller keeps every entry, so ordering is irrelevant.
 */
export function fleetGroupNamesByRecency(root: string, limit: number): string[] {
  if (limit <= 0) return [];
  const names = readDirectoryNamesBounded(root, MAX_FLEET_GROUP_DIR_SCAN);
  if (names.length <= limit) return names;
  return names
    .map((name) => ({ name, mtimeMs: directoryMtimeMs(join(root, name)) }))
    // Newest first. Equal mtimes break on name so the survivors are stable across runs rather
    // than re-shuffling every invocation — an unstable owned set reads as lanes appearing and
    // disappearing between two `hub doctor` calls.
    .sort((left, right) => right.mtimeMs - left.mtimeMs || (left.name < right.name ? 1 : left.name > right.name ? -1 : 0))
    .slice(0, limit)
    .map((entry) => entry.name);
}

function readDaemonPid(homeDir: string): DaemonPidRecord | undefined {
  const path = daemonPidfilePath(homeDir);
  if (!existsSync(path)) return undefined;
  const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error('Expected an object containing a positive integer "pid".');
  }
  const pid = (parsed as { pid?: unknown }).pid;
  if (!Number.isSafeInteger(pid) || Number(pid) <= 0) {
    throw new Error('Expected an object containing a positive integer "pid".');
  }
  return { pid: Number(pid) };
}

function parseElapsedMs(value: string): number | undefined {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(value.trim());
  if (!match) return undefined;
  const days = Number(match[1] ?? 0);
  const hours = Number(match[2] ?? 0);
  const minutes = Number(match[3]);
  const seconds = Number(match[4]);
  return (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1_000;
}

/** Where the process table comes from. Injected in tests; the default is this host's `ps`. */
export interface ProcessListHost {
  platform: NodeJS.Platform;
  run: (file: string, args: string[], options: ExecFileSyncOptionsWithStringEncoding) => string;
}

const UNMEASURED = "unownedDetachedSyncDaemons, staleCodexExecGroups, mcpServerProcesses and the other census lists are unmeasured, not empty";

/**
 * Why `ps` gave no table, from the error's code or exit status only. The error message and the
 * captured output are never read: the output of a `ps` that half-worked is other processes'
 * command lines, which carry credentials.
 */
function processListFailure(error: unknown): string {
  const record = error && typeof error === "object" ? error as { code?: unknown; status?: unknown; signal?: unknown } : {};
  if (typeof record.code === "string" && /^[A-Z0-9_]{1,32}$/.test(record.code)) return record.code;
  if (typeof record.status === "number") return `exit status ${record.status}`;
  if (typeof record.signal === "string" && /^[A-Z0-9]{1,16}$/.test(record.signal)) return `signal ${record.signal}`;
  return "unknown failure";
}

/**
 * The process table for the census. Issue #420: on Windows no `ps` answers this invocation (Git
 * for Windows ships one with no `-o` at all, and its working forms report neither pgid nor elapsed
 * time, which every projection below needs), so there the census is unavailable by construction
 * and nothing is spawned: an unqualified `ps` on Windows is also resolved through the working
 * directory first. Elsewhere a failure is reported once, through `censusUnavailable`, and `ps`'s
 * own stderr is not also forwarded to the operator's terminal.
 */
export function listHostProcesses(
  limit: number,
  host: ProcessListHost = { platform: process.platform, run: (file, args, options) => execFileSync(file, args, options) }
): DoctorProcessRecord[] {
  if (host.platform === "win32") {
    throw new Error(
      `process census unavailable on Windows: it needs a ps that reports pgid and elapsed time (ps -axo pid,ppid,pgid,etime,command), and no ps on Windows does; ${UNMEASURED}.`
    );
  }
  let output: string;
  try {
    output = host.run("ps", ["-axo", "pid=,ppid=,pgid=,etime=,command="], {
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
      timeout: 2_000,
      // Unset, execFileSync copies the child's stderr onto ours when it fails.
      stdio: ["ignore", "pipe", "ignore"]
    });
  } catch (error) {
    throw new Error(
      `process census unavailable: ps -axo pid,ppid,pgid,etime,command did not produce a process table (${processListFailure(error)}); ${UNMEASURED}.`
    );
  }
  const rows: DoctorProcessRecord[] = [];
  for (const line of output.split("\n")) {
    if (rows.length >= limit) break;
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const elapsedMs = parseElapsedMs(match[4]!);
    if (elapsedMs === undefined) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      elapsedMs,
      command: match[5]!
    });
  }
  return rows;
}

function processRowsFromTestEnv(env: NodeJS.ProcessEnv, limit: number): DoctorProcessRecord[] | undefined {
  const serialized = env.SERAI_DOCTOR_PROCESS_TABLE;
  if (serialized === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch {
    throw new Error(PROCESS_TABLE_ENV_ERROR);
  }
  if (!Array.isArray(parsed)) throw new Error(PROCESS_TABLE_ENV_ERROR);
  const rows = parsed.slice(0, limit);
  if (!rows.every((row): row is DoctorProcessRecord =>
    row !== null
    && typeof row === "object"
    && !Array.isArray(row)
    && Number.isSafeInteger((row as Partial<DoctorProcessRecord>).pid)
    && Number((row as Partial<DoctorProcessRecord>).pid) > 0
    && Number.isSafeInteger((row as Partial<DoctorProcessRecord>).ppid)
    && Number((row as Partial<DoctorProcessRecord>).ppid) >= 0
    && Number.isSafeInteger((row as Partial<DoctorProcessRecord>).pgid)
    && Number((row as Partial<DoctorProcessRecord>).pgid) > 0
    && Number.isFinite((row as Partial<DoctorProcessRecord>).elapsedMs)
    && Number((row as Partial<DoctorProcessRecord>).elapsedMs) >= 0
    && typeof (row as Partial<DoctorProcessRecord>).command === "string"
    && String((row as Partial<DoctorProcessRecord>).command).length > 0
  )) {
    throw new Error(PROCESS_TABLE_ENV_ERROR);
  }
  return rows;
}

function manifestProcessGroups(path: string, onArtifactError?: (path: string, error: unknown) => void, onOwnerLease?: (lease: DoctorFleetOwnerLease) => void, now?: string): number[] {
  if (!existsSync(path)) return [];
  try {
    const size = statSync(path).size;
    if (size > MAX_MANIFEST_BYTES) {
      onArtifactError?.(path, new Error(`Manifest exceeds the ${MAX_MANIFEST_BYTES}-byte inspection bound.`));
      return [];
    }
    const manifest = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
      throw new Error('Expected a manifest object with an optional "lanes" array.');
    }
    const lanes = (manifest as { lanes?: unknown }).lanes;
    if (lanes !== undefined && !Array.isArray(lanes)) {
      throw new Error('Expected manifest "lanes" to be an array.');
    }
    if (onOwnerLease) {
      try {
        const declared = manifest as { ownerClaim?: FleetOwnerClaim };
        onOwnerLease({ manifestPath: path, ...fleetOwnerClaimStatus({
          ownerClaim: declared.ownerClaim,
          lanes: (lanes ?? []).filter((lane): lane is { worktreePath: string } =>
            Boolean(lane && typeof lane === "object" && typeof lane.worktreePath === "string"))
        }, now) });
      } catch (error) {
        // Invalid coordination metadata does not erase valid lane process ownership.
        onArtifactError?.(path, error);
      }
    }
    const groups: number[] = [];
    let invalidPid = false;
    for (const lane of lanes ?? []) {
      if (!lane || typeof lane !== "object" || Array.isArray(lane)) {
        invalidPid = true;
        continue;
      }
      const pid = (lane as { pid?: unknown }).pid;
      if (pid === undefined) continue;
      if (!Number.isSafeInteger(pid) || Number(pid) <= 0) {
        invalidPid = true;
        continue;
      }
      groups.push(Number(pid));
    }
    if (invalidPid) {
      onArtifactError?.(path, new Error('Manifest contains a lane with an invalid "pid".'));
    }
    return groups;
  } catch (error) {
    onArtifactError?.(path, error);
    return [];
  }
}

function listOwnedFleetProcessGroups(input: {
  cwd: string;
  projectRoot: string;
  fleetCacheRoot: string;
  env: NodeJS.ProcessEnv;
  limit: number;
  onArtifactError?: (path: string, error: unknown) => void;
  onOwnerLease?: (lease: DoctorFleetOwnerLease) => void;
  now?: string;
}): Set<number> {
  const manifests = new Set<string>();
  const explicit = input.env.SERAI_FLEET_MANIFEST?.trim();
  if (explicit) manifests.add(isAbsolute(explicit) ? explicit : resolve(input.cwd, explicit));

  const fleetRoot = join(input.fleetCacheRoot, "fleets");
  if (existsSync(fleetRoot)) {
    for (const name of fleetGroupNamesByRecency(fleetRoot, input.limit)) {
      // Keeps the bound exact rather than protecting the pin: a `Set` cannot evict, and the
      // insertion-order `slice` below already guarantees the explicitly pinned manifest keeps its
      // slot. Without this break the set merely overshoots `limit` by one before the slice trims
      // it — same owned set, one wasted entry.
      if (manifests.size >= input.limit) break;
      manifests.add(join(fleetRoot, name, "manifest.json"));
    }
  }

  const groups = new Set<number>();
  for (const path of [...manifests].slice(0, input.limit)) {
    for (const pgid of manifestProcessGroups(path, input.onArtifactError, input.onOwnerLease, input.now)) groups.add(pgid);
  }
  return groups;
}

function boundedArtifactPath(path: string): string {
  const compact = path.replace(/\s+/g, " ");
  return compact.length <= MAX_ARTIFACT_PATH_CHARS
    ? compact
    : `${compact.slice(0, MAX_ARTIFACT_PATH_CHARS - 1)}…`;
}

function boundedArtifactError(error: unknown): string {
  if (error instanceof SyntaxError) return "Malformed JSON.";
  const raw = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim() || "Artifact could not be read.";
  return raw.length <= MAX_ARTIFACT_ERROR_CHARS
    ? raw
    : `${raw.slice(0, MAX_ARTIFACT_ERROR_CHARS - 1)}…`;
}

function homeDirFromCommand(command: string): string | undefined {
  const match = /(?:^|\s)--homeDir(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(command);
  return match?.[1] ?? match?.[2] ?? match?.[3];
}

function isSyncDaemon(command: string): boolean {
  return /(?:^|\s)sync-daemon(?:\s|$)/.test(command);
}

function isCodexExec(command: string): boolean {
  return /(?:^|\s)\S*codex\s+exec(?:\s|$)/.test(command);
}

function isMcpServer(command: string): boolean {
  return /(?:^|\s)(?:\S*hub|\S*dev-hook\.mjs)\s+mcp\s+serve(?:\s|$)/.test(command);
}

const defaultDependencies: DoctorCensusDependencies = {
  listTempHomeNames: readDirectoryNamesBounded,
  readDaemonPid,
  listProcesses: (limit) => listHostProcesses(limit),
  resolveFleetCacheRoot: (projectRoot) => resolveSeraiCacheDir(projectRoot) ?? join(projectRoot, ".serai", "cache"),
  listOwnedFleetProcessGroups
};

export function collectDoctorProcessCensus(input: CollectDoctorProcessCensusInput): DoctorProcessCensus {
  const staleCodexThresholdMs = input.staleCodexThresholdMs ?? DEFAULT_STALE_CODEX_MS;
  const bounded = {
    maxTempHomes: MAX_TEMP_HOMES,
    maxProcessRows: MAX_PROCESS_ROWS,
    maxFleetManifests: MAX_FLEET_MANIFESTS,
    maxArtifactErrors: MAX_ARTIFACT_ERRORS,
    staleCodexThresholdMs
  };
  const artifactErrors: DoctorCensusArtifactError[] = [];
  const fleetOwnerLeases: DoctorFleetOwnerLease[] = [];
  let artifactErrorCount = 0;
  const recordArtifactError = (kind: DoctorCensusArtifactError["kind"], path: string, error: unknown): void => {
    artifactErrorCount += 1;
    if (artifactErrors.length >= MAX_ARTIFACT_ERRORS) return;
    artifactErrors.push({
      kind,
      path: boundedArtifactPath(path),
      error: boundedArtifactError(error)
    });
  };
  try {
    const dependencies = { ...defaultDependencies, ...input.dependencies };
    // See CollectDoctorProcessCensusInput: a pinned host scope must be honored whole.
    const scopePinned = input.cwd !== undefined || input.projectRoot !== undefined;
    const cwd = input.cwd ?? input.projectRoot ?? process.cwd();
    const projectRoot = input.projectRoot ?? cwd;
    const env = input.env ?? (scopePinned ? PINNED_SCOPE_ENV : process.env);
    const fleetCacheRoot = dependencies.resolveFleetCacheRoot(projectRoot);
    const processRows = (
      input.dependencies?.listProcesses === undefined
        ? processRowsFromTestEnv(env, MAX_PROCESS_ROWS)
        : undefined
    ) ?? dependencies.listProcesses(MAX_PROCESS_ROWS).slice(0, MAX_PROCESS_ROWS);
    const nowMs = input.nowMs ?? Date.now();
    const byPid = new Map(processRows.map((process) => [process.pid, process]));
    const readDaemonPidIsolated = (homeDir: string): DaemonPidRecord | undefined => {
      try {
        return dependencies.readDaemonPid(homeDir);
      } catch (error) {
        recordArtifactError("daemon-pidfile", daemonPidfilePath(homeDir), error);
        return undefined;
      }
    };
    const activePid = readDaemonPidIsolated(input.homeDir)?.pid;
    const tempHomes = dependencies
      .listTempHomeNames(input.tempRoot ?? tmpdir(), MAX_TEMP_HOMES)
      .filter((name) => name.startsWith("serai-bench-home-"))
      .slice(0, MAX_TEMP_HOMES);
    const orphanBenchHomes = tempHomes
      .map((name) => join(input.tempRoot ?? tmpdir(), name))
      .filter((homeDir) => resolve(homeDir) !== resolve(input.homeDir))
      .map((homeDir) => {
        const pid = readDaemonPidIsolated(homeDir)?.pid;
        return {
          homeDir,
          pidfilePath: daemonPidfilePath(homeDir),
          ...(pid ? { pid } : {}),
          status: pid && byPid.has(pid) ? "live" as const : "stale" as const
        };
      });

    const unownedDetachedSyncDaemons = processRows
      .filter((process) => process.ppid === 1 && isSyncDaemon(process.command) && process.pid !== activePid)
      .map((process) => ({
        pid: process.pid,
        pgid: process.pgid,
        ...(homeDirFromCommand(process.command) ? { homeDir: homeDirFromCommand(process.command) } : {}),
        command: "sync-daemon"
      }));

    let ownedGroups: Set<number>;
    try {
      ownedGroups = dependencies.listOwnedFleetProcessGroups({
        cwd,
        projectRoot,
        fleetCacheRoot,
        env,
        limit: MAX_FLEET_MANIFESTS,
        onArtifactError: (path, error) => recordArtifactError("fleet-manifest", path, error),
        onOwnerLease: (lease) => { if (fleetOwnerLeases.length < MAX_FLEET_MANIFESTS) fleetOwnerLeases.push(lease); },
        now: new Date(nowMs).toISOString()
      });
    } catch (error) {
      const explicitManifest = env.SERAI_FLEET_MANIFEST?.trim();
      recordArtifactError(
        "fleet-manifest",
        explicitManifest
          ? isAbsolute(explicitManifest) ? explicitManifest : resolve(cwd, explicitManifest)
          : join(fleetCacheRoot, "fleets"),
        error
      );
      ownedGroups = new Set();
    }
    const codexGroups = new Map<number, DoctorProcessRecord[]>();
    for (const process of processRows) {
      if (!isCodexExec(process.command)) continue;
      const group = codexGroups.get(process.pgid) ?? [];
      group.push(process);
      codexGroups.set(process.pgid, group);
    }
    const staleCodexExecGroups = [...codexGroups.entries()]
      .filter(([pgid, processes]) => !ownedGroups.has(pgid) && Math.max(...processes.map((process) => process.elapsedMs)) > staleCodexThresholdMs)
      .map(([pgid, processes]) => ({
        pgid,
        pids: processes.map((process) => process.pid).sort((left, right) => left - right),
        oldestAgeMs: Math.max(...processes.map((process) => process.elapsedMs)),
        command: "codex exec"
      }));
    const mcpServerProcesses = processRows
      .filter((process) => isMcpServer(process.command))
      .map((process) => ({
        pid: process.pid,
        startedAt: new Date(Math.max(0, nowMs - process.elapsedMs)).toISOString(),
        // A direct `hub mcp serve` does not expose its resolved launcher path in argv,
        // so it belongs to this runtime projection by default. A dev-hook launch does
        // expose an absolute script path and can be fenced to the inspected checkout.
        matchesProjectRoot: !process.command.includes("dev-hook.mjs")
          || process.command.includes(resolve(projectRoot))
      }));

    return {
      bounded,
      scanned: {
        tempHomes: tempHomes.length,
        processRows: processRows.length,
        ownedFleetProcessGroups: ownedGroups.size
      },
      orphanBenchHomes,
      unownedDetachedSyncDaemons,
      staleCodexExecGroups,
      mcpServerProcesses,
      fleetOwnerLeases,
      artifactErrors,
      artifactErrorsTruncated: artifactErrorCount > artifactErrors.length
    };
  } catch (error) {
    return {
      bounded,
      scanned: { tempHomes: 0, processRows: 0, ownedFleetProcessGroups: 0 },
      orphanBenchHomes: [],
      unownedDetachedSyncDaemons: [],
      staleCodexExecGroups: [],
      mcpServerProcesses: [],
      fleetOwnerLeases,
      artifactErrors,
      artifactErrorsTruncated: artifactErrorCount > artifactErrors.length,
      censusUnavailable: error instanceof Error ? error.message : String(error)
    };
  }
}
