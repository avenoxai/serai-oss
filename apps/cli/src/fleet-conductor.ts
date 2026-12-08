import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, delimiter, dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
  acquireDaemonLock,
  assertDaemonOwnership,
  buildProgramCallCache,
  classifyConductorStartup,
  computeDelegationWatchSignal,
  conductorReduce,
  createInitialConductorState,
  decodeConductorJournalLine,
  encodeConductorJournalEntry,
  coerceReceiptUsageReport,
  createReceipt,
  getRuntimeSupabaseClient,
  hasSupabaseRuntimeEnv,
  isDaemonLive,
  fleetLaneRoleIsReadOnly,
  readDelegationMessageFromDataset,
  reevaluateFleetRuntimeCapacity,
  refreshDaemonHeartbeat,
  redactSecretsForEmbedding,
  releaseDaemonLock,
  settleWorkflowRunFromTasksOnStore,
  type AgentSurface,
  type ConductorEffect,
  type ConductorEvent,
  type ConductorHaltDisposition,
  type ConductorAttentionKind,
  type ConductorGroupRef,
  type ConductorGateOutputTail,
  type ConductorJournalEntry,
  type ConductorLaneMetrics,
  type ConductorLaneSeed,
  type ConductorLaneState,
  type ConductorPolicy,
  type ConductorState,
  type DelegationWatchSignal,
  type FleetCapacityHysteresisState,
  type FleetSystemResources,
  type HubDataset,
  type HubStore,
  type TaskStatusPointValue,
  type ReceiptUsageReport,
  type UUID
} from "@serai/core";
import {
  appendConductorJournalEntry,
  conductorPathsForManifest,
  mergeConductorJournalTail,
  readConductorControl,
  readConductorJournalSnapshot,
  readConductorJournalTail,
  readConductorProgramRun,
  readConductorJournalLines,
  stampHaltConsumed
} from "./fleet-conductor-contract.js";
import type { ConductorProgramRun } from "./fleet-conductor-contract.js";
import {
  applyFleetOperatorAttestation,
  buildFleetHostUtilityEnv,
  classifyFleetLaneLiveness,
  combinedFleetLaneLogBytes,
  cleanupFleetGateNodeShim,
  createFleetGateNodeShim,
  fleetMainCheckoutRoot,
  collectFleetSystemResources,
  fleetLaneWorktreeIsDirty,
  fleetLaneProcessGroupOrPidIsAlive,
  inspectFleetLaneProcess,
  latestFleetCheckIns,
  mutateFleetManifest,
  provisionFleetLane,
  readFleetLaneExitStatus,
  readFleetManifest,
  resetRecoverableWorktreeLanes,
  shellQuote,
  spawnFleetLanesInManifest,
  withFleetManifestLock,
  type FleetLaneProcessInspection,
  type FleetLaneProcessState,
  type FleetManifest
} from "./fleet-supervisor.js";
import { fleetOwnerClaimStatus } from "./fleet-owner-lease.js";
import { buildFleetProgramHooks, defaultRunCommand } from "./fleet-program-host.js";
import { buildFleetShellEnv, fleetGateBashArgs, resolveFleetGateBash } from "./fleet-shell.js";
import { runFleetProgram } from "./fleet-program.js";
import type { FleetProgramModule } from "./fleet-program-contract.js";
import type { RealtimeClientLike, RealtimeChannelLike } from "./sync-daemon.js";
import {
  createLaneLogWatchdog,
  fleetConductorErrorMessage,
  fleetLaneLogGrowthVetoesKill
} from "./fleet-conductor-log-watchdog.js";

export {
  fleetLaneLogGrowthDeltaBytes,
  fleetLaneLogGrowthVetoesKill,
  observeFleetLaneLogWatchdog,
  type FleetLaneLogWatchdogObservation
} from "./fleet-conductor-log-watchdog.js";

const HUB_SYNC_EVENT = "hub_change";
const REALTIME_TABLES = new Set(["run_events", "delegation_messages", "workflow_tasks"]);
const TERMINAL_WORKFLOW_TASK_STATUSES = new Set(["succeeded", "failed", "blocked", "cancelled"] as const);
export const GATE_OUTPUT_TAIL_MAX_BYTES = 16 * 1024;
/**
 * Byte budget for one appended journal record, framing included.
 *
 * This is NOT a platform atomicity constant. POSIX PIPE_BUF governs pipes, not
 * regular files, and on Darwin it is 512 — no standard promises that a
 * regular-file O_APPEND write of any size is indivisible. Serialization between
 * the daemon, the terminal cleanup sweep, and program-mode journal hooks is
 * owned by the pidfile lock; keeping each record inside a single small write is
 * defense-in-depth beneath that lock, so a record can never be split into a
 * window where another appender interleaves. 4096 is a deliberate portable
 * budget. A 16KB gate tail blew straight through it.
 */
export const CONDUCTOR_JOURNAL_ATOMIC_APPEND_MAX_BYTES = 4096;
export const HALT_GRACE_MS = 5_000;
/**
 * Floor for the derived terminality-reconcile cadence when the policy omits
 * `finishReconcileSeconds`. Fast enough that a missed completion costs minutes,
 * slow enough that the reconcile never becomes a second poll loop.
 */
export const FINISH_RECONCILE_FLOOR_SECONDS = 120;
/**
 * Default absolute ceiling on one conductor generation. Applied by the shell so
 * a policy built in code — not only a parsed policy document — is still bounded:
 * before BL-1743 nothing bounded conductor runtime at all and a deceived
 * conductor watched a finished fleet for 19 hours.
 */
export const CONDUCTOR_DEFAULT_MAX_RUNTIME_HOURS = 24;
/** A writing terminal lane must be quiet twice in a row before cleanup can reap it. */
export const FINISH_DRAIN_QUIESCENT_SAMPLES = 2;
/** Finish-drain cadence for a lane still flushing its final report. */
export const FINISH_DRAIN_POLL_MS = 1_000;
/** Hard ceiling: a forever-writing owned clean lane cannot starve fleet settlement. */
export const FINISH_DRAIN_DEADLINE_MS = 30_000;
/** First retry delay for a lane run whose watch window proved a gap. */
export const LANE_RUN_RESYNC_BACKOFF_BASE_MS = 5_000;
/** Backoff ceiling, so a permanently-skewed run settles at one read a minute. */
export const LANE_RUN_RESYNC_BACKOFF_CEILING_MS = 60_000;
/** Maximum bytes read from each provider stream when collecting terminal usage. */
export const LANE_USAGE_STREAM_TAIL_MAX_BYTES = 512 * 1024;

export interface FleetLaneUsageEvidence {
  usage: ReceiptUsageReport | "unavailable";
  source: string;
}

type UnknownRecord = Record<string, unknown>;

function unknownRecord(value: unknown): UnknownRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as UnknownRecord
    : undefined;
}

function structuredOutputRecords(rawOutput: string): UnknownRecord[] {
  const records: UnknownRecord[] = [];
  for (const line of rawOutput.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "").split(/\r?\n/)) {
    const jsonStart = line.indexOf("{");
    if (jsonStart < 0) continue;
    try {
      const parsed = JSON.parse(line.slice(jsonStart)) as unknown;
      const record = unknownRecord(parsed);
      if (record) records.push(record);
    } catch {
      // Provider streams can mix JSONL with human diagnostics. A malformed line
      // is not usage evidence and must not turn into a synthetic zero.
    }
  }
  return records;
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function normalizedUsage(
  candidate: Record<string, unknown>,
  source: string
): FleetLaneUsageEvidence {
  const usage = coerceReceiptUsageReport(candidate);
  return usage ? { usage, source } : { usage: "unavailable", source: "unavailable" };
}

/**
 * Parse provider terminal output into the same canonical usage report accepted
 * by receipt finalization. Aggregate-only "tokens used" summaries are not split
 * into invented input/output zeros; without canonical components they remain
 * explicitly unavailable.
 */
export function parseFleetLaneUsageEvidence(
  rawOutput: string,
  provider: string
): FleetLaneUsageEvidence {
  const providerId = provider.trim().toLowerCase();
  const records = structuredOutputRecords(rawOutput);
  if (providerId === "claude") {
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;
    let cachedInputTokens: number | undefined;
    let costUsd: number | undefined;
    for (const result of records) {
      if (result.type !== "result") continue;
      const usage = unknownRecord(result.usage);
      if (!usage) continue;
      const baseInput = finiteNonNegative(usage.input_tokens);
      const cacheCreation = finiteNonNegative(usage.cache_creation_input_tokens);
      if (baseInput !== undefined || cacheCreation !== undefined) {
        inputTokens = (inputTokens ?? 0) + (baseInput ?? 0) + (cacheCreation ?? 0);
      }
      const output = finiteNonNegative(usage.output_tokens);
      if (output !== undefined) outputTokens = (outputTokens ?? 0) + output;
      const cached = finiteNonNegative(usage.cache_read_input_tokens);
      if (cached !== undefined) cachedInputTokens = (cachedInputTokens ?? 0) + cached;
      const cost = finiteNonNegative(result.total_cost_usd);
      if (cost !== undefined) costUsd = (costUsd ?? 0) + cost;
    }
    return normalizedUsage({
      inputTokens,
      outputTokens,
      cachedInputTokens,
      costUsd,
      provider: "claude"
    }, "claude-stream-json");
  }

  if (providerId === "codex") {
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;
    let cachedInputTokens: number | undefined;
    for (const completed of records) {
      if (completed.type !== "turn.completed") continue;
      const usage = unknownRecord(completed.usage);
      if (!usage) continue;
      const inclusiveInput = finiteNonNegative(usage.input_tokens);
      const cachedInput = finiteNonNegative(usage.cached_input_tokens);
      if (inclusiveInput !== undefined) {
        inputTokens = (inputTokens ?? 0) + Math.max(0, inclusiveInput - (cachedInput ?? 0));
      }
      if (cachedInput !== undefined) cachedInputTokens = (cachedInputTokens ?? 0) + cachedInput;
      const output = finiteNonNegative(usage.output_tokens);
      if (output !== undefined) outputTokens = (outputTokens ?? 0) + output;
    }
    return normalizedUsage({
      inputTokens,
      outputTokens,
      cachedInputTokens,
      provider: "codex"
    }, "codex-jsonl");
  }

  return { usage: "unavailable", source: "unavailable" };
}

function readStreamTail(path: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    const length = Math.min(size, LANE_USAGE_STREAM_TAIL_MAX_BYTES);
    if (length <= 0) return "";
    const bytes = Buffer.allocUnsafe(length);
    const read = readSync(fd, bytes, 0, length, size - length);
    return bytes.subarray(0, read).toString("utf8");
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function laneProviderId(lane: FleetManifest["lanes"][number]): string {
  const declared = lane.providerAdapter?.trim().split("/")[0]?.toLowerCase();
  if (declared) return declared;
  return lane.assignedSurface === "claude-code" ? "claude" : "codex";
}

function collectFleetLaneUsageEvidence(lane: FleetManifest["lanes"][number]): FleetLaneUsageEvidence {
  const paths = [...new Set([lane.stdoutPath, lane.stderrPath, lane.logPath]
    .filter((path): path is string => typeof path === "string" && path.length > 0))];
  const rawOutput = paths.flatMap((path) => {
    const tail = readStreamTail(path);
    return tail === undefined ? [] : [tail];
  }).join("\n");
  return parseFleetLaneUsageEvidence(rawOutput, laneProviderId(lane));
}

function readLaneMetrics(value: unknown): ConductorLaneMetrics | undefined {
  const record = unknownRecord(value);
  if (!record || typeof record.source !== "string" || typeof record.recordedAt !== "string") return undefined;
  const usage = record.usage === "unavailable" ? "unavailable" : coerceReceiptUsageReport(record.usage);
  if (!usage) return undefined;
  return {
    usage,
    source: record.source,
    recordedAt: record.recordedAt,
    ...(typeof record.receiptId === "string" ? { receiptId: record.receiptId } : {})
  };
}

export interface GateCommandResult {
  exitCode: number;
  /** Present only for a non-zero exit. Already redacted and byte-bounded. */
  outputTail?: ConductorGateOutputTail;
  /**
   * Fixed-text observations about the gate PROCESS that never change `exitCode` — today only
   * "the shell exited but something it started still held the output pipes". Carries no gate output.
   */
  warnings?: string[];
}

export interface ConductorGateScheduler {
  run<T>(operation: () => Promise<T>): Promise<T>;
}

/** Fair FIFO scheduler shared by every per-lane gate in one conductor. */
export function createConductorGateScheduler(concurrency = 1): ConductorGateScheduler {
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error("Conductor gate concurrency must be a positive integer.");
  }
  let active = 0;
  const waiters: Array<() => void> = [];
  const acquire = async (): Promise<void> => {
    if (active < concurrency) {
      active += 1;
      return;
    }
    await new Promise<void>((resolvePermit) => {
      waiters.push(() => {
        active += 1;
        resolvePermit();
      });
    });
  };
  const release = (): void => {
    active -= 1;
    waiters.shift()?.();
  };
  return {
    async run<T>(operation: () => Promise<T>): Promise<T> {
      await acquire();
      try {
        return await operation();
      } finally {
        release();
      }
    }
  };
}

type WorkflowTaskRow = HubDataset["workflowTasks"][number];
type TerminalWorkflowTaskStatus = "succeeded" | "failed" | "blocked" | "cancelled";

function terminalWorkflowTaskStatus(task: WorkflowTaskRow): TerminalWorkflowTaskStatus | undefined {
  return TERMINAL_WORKFLOW_TASK_STATUSES.has(task.status as TerminalWorkflowTaskStatus)
    ? task.status as TerminalWorkflowTaskStatus
    : undefined;
}

export interface UnintegratedFleetLane {
  laneId: string;
  worktreePath: string;
  head: string;
  commits: string[];
  commands: {
    rebase: string;
    fastForward: string;
  };
}

export interface FleetConductorOptions {
  manifestPath: string;
  policy: ConductorPolicy;
  resume?: boolean;
  store: HubStore & {
    flush?(): Promise<void>;
    refresh?(input?: { workspaceId?: string; projectId?: string }, opts?: unknown): Promise<unknown>;
  };
  /**
   * Hub re-hydration for one poll tick. The optional run scope narrows the
   * execution-event suffix to a single run's unseen sequence range — the
   * conductor uses it to repair a lane run whose window proved a gap.
   */
  refreshForPoll: (scope?: { runId?: UUID; sinceSequence?: number }) => Promise<void>;
  realtimeClient?: RealtimeClientLike;
  spawnLane?: (manifest: FleetManifest, laneId: string) => FleetManifest;
  inspectLaneProcess?: (lane: FleetManifest["lanes"][number]) => FleetLaneProcessInspection;
  /** Combined stdout+stderr byte sampler. Test seam for the local log watchdog. */
  readLaneLogBytes?: (lane: FleetManifest["lanes"][number]) => number | undefined;
  sampleResources?: () => FleetSystemResources;
  provisionLane?: (manifest: FleetManifest, laneId: string) => Promise<{ exitCode: number }>;
  /**
   * Provision a spawnable lane's MISSING worktree at fleet-run startup, reusing the
   * launch-time provisioning path. Defaults to `provisionFleetLane`. Test seam.
   */
  provisionLaneWorktree?: (lane: FleetManifest["lanes"][number]) => void;
  /** When false, a missing worktree refuses startup instead of provisioning it. Default true. */
  provisionMissingWorktrees?: boolean;
  /** True when a lane's worktree directory is absent. Defaults to a filesystem check. Test seam. */
  laneWorktreeMissing?: (lane: FleetManifest["lanes"][number]) => boolean;
  /** True when a lane's worktree holds uncommitted work. Defaults to a git status check. Test seam. */
  laneWorktreeDirty?: (lane: FleetManifest["lanes"][number]) => boolean;
  /**
   * Lane gate executor. The 4th argument is passed only for a lane whose provisioning
   * recorded a Node runtime; lanes provisioned before that get the 3-argument call.
   */
  runGate?: (command: string, cwd: string | undefined, timeoutMs: number, nodeRuntime?: FleetManifest["lanes"][number]["nodeRuntime"]) => Promise<GateCommandResult>;
  /**
   * Separate baseline executor seam. Production defaults to `defaultRunGate`;
   * custom lane executors opt in explicitly so older test harnesses remain inert.
   * Never Node-pinned: the main checkout's native modules come from the operator's
   * own install, not from any lane's recorded runtime.
   */
  runBaselineGate?: (command: string, cwd: string | undefined, timeoutMs: number) => Promise<GateCommandResult>;
  /** Main checkout used for STEP-0 baselines. Program mode supplies its repoRoot. */
  gateBaselineCwd?: string;
  terminateLaneProcesses?: (
    lanes: FleetManifest["lanes"]
  ) => { termSignaled: number; killSignaled: number; survivors: number };
  runShellCommand?: (command: string, opts: { cwd?: string; timeoutMs: number }) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
  program?: {
    run: ConductorProgramRun;
    module?: FleetProgramModule;
    args?: unknown;
    budget?: { recommendedMaxConcurrent: number; profile: string };
  };
  now?: () => string;
  intervals?: {
    controlPollMs?: number;
    livenessMs?: number;
    heartbeatMs?: number;
    debounceMs?: number;
    /** Test seam for the bounded terminal-report drain cadence. */
    finishDrainPollMs?: number;
    /** Test seam for the hard terminal-report drain deadline. */
    finishDrainDeadlineMs?: number;
  };
  /** Host self-sync exclusion marker; derived from the manifest cache root by default. */
  selfsyncLockPath?: string;
  /** Explicit terminal-journal lane cleanup; never holds conductor.pid. */
  cleanup?: boolean;
  /** Test seam between lock-free classification and driver-lock acquisition. */
  afterClassify?: () => void | Promise<void>;
  /**
   * Test seam inside the halt-consumption gap: fired AFTER the halt reaches the
   * journal and BEFORE the control record is stamped consumed. Throwing from it
   * models a conductor killed in that window (L1-1).
   */
  afterHaltJournaled?: (input: { disposition: ConductorHaltDisposition }) => void | Promise<void>;
}

export interface FleetConductorResult {
  outcome?: "completed" | "halted";
  interrupted?: boolean;
  cleanupPendingSurvivors?: number;
  resumed?: false;
  reason?: string;
  generation?: number;
  lanes?: { owned: number; dead: number; unknown: number };
  next?: string;
  orFresh?: string;
  cleanup?: "completed" | "pending" | "skipped";
  journalPath: string;
}

export { inspectFleetLaneProcess };
export type { FleetLaneProcessInspection, FleetLaneProcessState };

const errMsg = fleetConductorErrorMessage;

function nowDate(nowIso: () => string): Date {
  const parsed = new Date(nowIso());
  return Number.isFinite(parsed.getTime()) ? parsed : new Date();
}

export function fleetHostSelfsyncLockPath(manifestPath: string): string {
  const manifestDir = dirname(resolve(manifestPath));
  const parent = dirname(manifestDir);
  return basename(parent) === "fleets"
    ? join(dirname(parent), "fleet-host-selfsync.lock")
    : join(manifestDir, ".fleet-host-selfsync.lock");
}

export function hasFleetLaneExceededRuntimeCeiling(input: {
  checkedAt: string;
  spawnedAt?: string;
  maxLaneMinutes?: number;
}): boolean {
  if (input.maxLaneMinutes === undefined || input.spawnedAt === undefined) return false;
  const checkedAtMs = Date.parse(input.checkedAt);
  const spawnedAtMs = Date.parse(input.spawnedAt);
  if (!Number.isFinite(checkedAtMs) || !Number.isFinite(spawnedAtMs)) return false;
  return checkedAtMs - spawnedAtMs >= input.maxLaneMinutes * 60_000;
}

export function hasFleetLaneMissedInitialCheckIn(input: {
  checkedAt: string;
  spawnedAt?: string;
  lastHubCheckInAt?: string;
  checkinTimeoutMinutes: number;
}): boolean {
  if (input.lastHubCheckInAt !== undefined || input.spawnedAt === undefined) return false;
  const checkedAtMs = Date.parse(input.checkedAt);
  const spawnedAtMs = Date.parse(input.spawnedAt);
  if (!Number.isFinite(checkedAtMs) || !Number.isFinite(spawnedAtMs)) return false;
  return checkedAtMs - spawnedAtMs >= input.checkinTimeoutMinutes * 60_000;
}

/**
 * True only when git proves the lane worktree holds uncommitted work. An
 * unreadable or non-git worktree reports false: the termination guard downgrades
 * a kill on evidence, never on ignorance.
 */
export function defaultLaneWorktreeDirty(lane: FleetManifest["lanes"][number]): boolean {
  return fleetLaneWorktreeIsDirty(lane);
}

export function selectFleetRealtimeClient(input?: RealtimeClientLike): RealtimeClientLike | undefined {
  if (process.env.SERAI_STORE_MODE === "sqlite") return undefined;
  if (input) return input;
  if (!hasSupabaseRuntimeEnv()) return undefined;
  return getRuntimeSupabaseClient() as unknown as RealtimeClientLike;
}

function defaultSpawnLane(manifestPath: string): (manifest: FleetManifest, laneId: string) => FleetManifest {
  return (_manifest, laneId) =>
    spawnFleetLanesInManifest(manifestPath, { onlyLaneId: laneId });
}

interface GateTailCapture {
  bytes: Buffer;
  truncated: boolean;
}

function tailBytes(value: Buffer): Buffer {
  if (value.length <= GATE_OUTPUT_TAIL_MAX_BYTES) return value;
  return value.subarray(value.length - GATE_OUTPUT_TAIL_MAX_BYTES);
}

function appendGateOutput(capture: GateTailCapture, chunk: Buffer | string): GateTailCapture {
  const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
  if (bytes.length >= GATE_OUTPUT_TAIL_MAX_BYTES) {
    return { bytes: tailBytes(bytes), truncated: true };
  }
  const combined = Buffer.concat([capture.bytes, bytes]);
  return combined.length <= GATE_OUTPUT_TAIL_MAX_BYTES
    ? { bytes: combined, truncated: capture.truncated }
    : { bytes: tailBytes(combined), truncated: true };
}

function decodeUtf8Tail(bytes: Buffer): string {
  let start = 0;
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start += 1;
  return bytes.subarray(start).toString("utf8");
}

function finalizeGateOutput(capture: GateTailCapture): ConductorGateOutputTail | undefined {
  const redacted = redactSecretsForEmbedding(decodeUtf8Tail(capture.bytes)).text.trimEnd();
  if (!redacted) return undefined;
  const redactedBytes = Buffer.from(redacted);
  const bounded = tailBytes(redactedBytes);
  return {
    text: decodeUtf8Tail(bounded),
    truncated: capture.truncated || redactedBytes.length > GATE_OUTPUT_TAIL_MAX_BYTES
  };
}

export function gateOutputTailFromText(
  text: string,
  truncated = false
): ConductorGateOutputTail | undefined {
  return finalizeGateOutput(appendGateOutput({ bytes: Buffer.alloc(0), truncated }, text));
}

export const CONDUCTOR_GATE_SCRUBBED_ENV_VARS = [
  "SERAI_ENCRYPTION_STRICT",
  "SERAI_RUN_ID",
  "SERAI_SESSION_ID",
  "SERAI_TASK_ID",
  "SERAI_LANE_ROLE",
  "SERAI_LANE_CLAIMS",
  "SERAI_FLEET_MANIFEST",
  "SERAI_FANOUT_ID",
  "SERAI_SURFACE",
  "SERAI_INVOKING_SURFACE",
  "SERAI_ACTOR_ID",
  "SERAI_WORKSPACE_ID",
  "SERAI_PROJECT_ID",
  "SERAI_STORE_MODE",
  "SERAI_HOST_ENV_FILE",
  "SERAI_RUNTIME_MODE"
] as const;

// The conductor already serializes lane gates (createConductorGateScheduler) and bounds each with
// a process-group deadline. A gate queued behind a sibling worktree's full suite on the host-wide
// package-test lock (scripts/run-package-tests.mjs) would burn that timeout waiting and read as a
// false 124 red, so conductor gates always run with the lock switched off.
export const CONDUCTOR_GATE_FORCED_ENV = Object.freeze({ SERAI_TEST_LOCK: "0" });

/** A private gate prefix must not leave a reusable lane shim elsewhere on its inherited PATH. */
function withoutConductorLaneNodeShims(path: string): string {
  const laneShimSegment = `${sep}.serai${sep}lane-home${sep}.node-shim${sep}`;
  return path.split(delimiter).filter((entry) => {
    const candidates = [resolve(entry)];
    try {
      candidates.push(realpathSync(entry));
    } catch {
      // Preserve absent host directories; their lexical lane-shim spelling is still checked.
    }
    return candidates.every((candidate) => !`${candidate}${sep}`.includes(laneShimSegment));
  }).join(delimiter);
}

export function buildConductorGateEnv(
  parentEnv: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
  /** Private, one-shot pinned-Node shim dir to put first on PATH; absent for unprovisioned lanes. */
  nodeShimDir?: string
): NodeJS.ProcessEnv {
  const env = buildFleetHostUtilityEnv(parentEnv, cwd);
  for (const key of CONDUCTOR_GATE_SCRUBBED_ENV_VARS) delete env[key];
  if (env.PATH !== undefined) env.PATH = withoutConductorLaneNodeShims(env.PATH);
  if (nodeShimDir) env.PATH = env.PATH ? `${nodeShimDir}${delimiter}${env.PATH}` : nodeShimDir;
  return { ...env, ...CONDUCTOR_GATE_FORCED_ENV };
}

export async function defaultRunGate(
  command: string,
  cwd: string | undefined,
  timeoutMs: number,
  nodeRuntime?: FleetManifest["lanes"][number]["nodeRuntime"]
): Promise<GateCommandResult> {
  return runConductorGateProcess(command, cwd, timeoutMs, nodeRuntime);
}

/**
 * How long a gate's output pipes may stay open after its shell exited before the result is
 * reported anyway. A gate that backgrounds a process holding stdout must not pin the conductor
 * for the whole deadline, and must not be reported as a timeout: the shell DID finish.
 */
export const GATE_OUTPUT_DRAIN_MS = 2_000;

export interface ConductorGateProcessHooks {
  cancellation?: { signal: AbortSignal; onUnconfirmedCleanup: () => void };
  /** Post-exit pipe drain bound; defaults to {@link GATE_OUTPUT_DRAIN_MS}. */
  outputDrainMs?: number;
  /**
   * The one place a gate process GROUP is signalled (POSIX only). Defaults to
   * `process.kill(-pgid, signal)`. Injectable so a test can observe that no group signal is ever
   * sent once the gate shell has exited.
   */
  signalProcessGroup?: (pgid: number, signal: NodeJS.Signals) => void;
}

export async function runConductorGateProcess(
  command: string,
  cwd: string | undefined,
  timeoutMs: number,
  nodeRuntime?: FleetManifest["lanes"][number]["nodeRuntime"],
  hooks: ConductorGateProcessHooks = {}
): Promise<GateCommandResult> {
  const cancellation = hooks.cancellation;
  const outputDrainMs = hooks.outputDrainMs ?? GATE_OUTPUT_DRAIN_MS;
  const signalProcessGroup = hooks.signalProcessGroup
    ?? ((pgid: number, signal: NodeJS.Signals): void => { process.kill(-pgid, signal); });
  if (cancellation?.signal.aborted) return { exitCode: 130 };
  // B-SEC-LANE-LOGIN-SHELL: the gate runs with HOME at the lane's own lane-home, so it is a
  // NON-login bash that reads no profile or rc file, chosen from the conductor's PATH (a bare
  // `bash` would be looked up behind the lane-writable shim dir). PATH is resolved once by the
  // operator's login shell; the in-command export keeps the node pin first regardless.
  const gateCwd = cwd ?? process.cwd();
  const nodeShimDir = nodeRuntime ? createFleetGateNodeShim(nodeRuntime, [gateCwd]) : undefined;
  // The private shim is reclaimed on every settle path (exit, timeout, cancellation, spawn
  // failure, and a synchronous throw inside the executor, which rejects this promise).
  return await new Promise<GateCommandResult>((resolve) => {
    const pinnedCommand = nodeShimDir
      ? `export PATH=${shellQuote(nodeShimDir)}:"$PATH"; ${command}`
      : command;
    const env = buildFleetShellEnv(buildConductorGateEnv(process.env, cwd, nodeShimDir), {
      pathPrefix: nodeShimDir,
      untrustedRoots: [gateCwd]
    });
    // A trusted login profile can reintroduce an inherited shim; exclude it after the probe too.
    if (env.PATH !== undefined) env.PATH = withoutConductorLaneNodeShims(env.PATH);
    const child = spawn(resolveFleetGateBash(process.env.PATH, [gateCwd]), fleetGateBashArgs(pinnedCommand), {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      // Own the gate's group so its workers cannot outlive the deadline by ignoring TERM.
      detached: process.platform !== "win32",
      env
    });
    let settled = false;
    let cancelled = false;
    let cancellationTimer: NodeJS.Timeout | undefined;
    let drainTimer: NodeJS.Timeout | undefined;
    // Set synchronously in the `exit` handler, which Node emits from the same callback that
    // reaped the shell: while this is false the shell's pid is still held (alive or zombie).
    let leaderExited = false;
    const warnings: string[] = [];
    let cleanupUnconfirmed = false;
    const reportUnconfirmedCleanup = (): void => {
      if (cleanupUnconfirmed) return;
      cleanupUnconfirmed = true;
      cancellation?.onUnconfirmedCleanup();
    };
    let capture: GateTailCapture = { bytes: Buffer.alloc(0), truncated: false };
    const captureChunk = (chunk: Buffer | string): void => {
      capture = appendGateOutput(capture, chunk);
    };
    child.stdout?.on("data", captureChunk);
    child.stderr?.on("data", captureChunk);
    const finish = (exitCode: number): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(cancellationTimer);
      clearTimeout(drainTimer);
      cancellation?.signal.removeEventListener("abort", cancel);
      const outputTail = exitCode === 0 ? undefined : finalizeGateOutput(capture);
      resolve({
        exitCode,
        ...(outputTail ? { outputTail } : {}),
        ...(warnings.length > 0 ? { warnings: [...warnings] } : {})
      });
    };
    const releaseOutputPipes = (): void => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    /**
     * SIGKILL the gate's own process group. Returns false WITHOUT signalling once the shell has
     * exited: the group id is the shell's pid, and after the shell is reaped that number is only
     * ours while some member still lives. If every member left (setsid, a detached spawn) the id
     * is free for the kernel to hand to an unrelated same-uid group leader, and a late
     * `kill(-pid)` would hit it. There is no way to tell the two cases apart after the reap, so
     * the rule is the strict one: a group is signalled only while its leader is known to be ours.
     */
    const killGroup = (): boolean => {
      if (leaderExited || child.exitCode !== null || child.signalCode !== null) return false;
      try {
        if (process.platform !== "win32" && child.pid) signalProcessGroup(child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") reportUnconfirmedCleanup();
        try {
          child.kill("SIGKILL");
        } catch {
          reportUnconfirmedCleanup();
        }
      }
      return true;
    };
    const cancel = (): void => {
      if (settled || cancelled) return;
      cancelled = true;
      clearTimeout(timer);
      clearTimeout(drainTimer);
      // After the shell exited nothing is signalled: whatever still holds its pipes gets the same
      // bounded wait below and is then reported as unconfirmed cleanup rather than killed blind.
      captureChunk(killGroup()
        ? "\n[gate cancelled; termination requested; earlier effects are not rolled back]"
        : "\n[gate cancelled after its shell exited; no signal sent; earlier effects are not rolled back]");
      // Do not hand ownership back while the ordinary killed child is still closing.
      // A child that escaped the group must not hold conductor shutdown indefinitely.
      cancellationTimer = setTimeout(() => {
        reportUnconfirmedCleanup();
        captureChunk("\n[gate cleanup unconfirmed after cancellation deadline]");
        releaseOutputPipes();
        child.unref();
        finish(130);
      }, 1_000);
    };
    // 124 means one thing: the gate SHELL was still running at the deadline. The timer is
    // disarmed the moment the shell exits, so it can never fire against a reaped leader.
    const timer = setTimeout(() => {
      if (settled || leaderExited) return;
      killGroup();
      captureChunk(`\n[gate timed out after ${timeoutMs}ms]`);
      finish(124);
    }, timeoutMs);
    timer.unref?.();
    child.once("exit", (code) => {
      leaderExited = true;
      clearTimeout(timer);
      if (settled || cancelled) return;
      // The shell's own exit code is the gate's result. Normally `close` follows at once; if a
      // background process the gate started still holds stdout/stderr, wait a short bounded
      // drain for late output, then report the real code with a warning instead of a timeout.
      const exitCode = typeof code === "number" ? code : 1;
      drainTimer = setTimeout(() => {
        const warning = `gate shell exited with code ${exitCode} but its output pipes were still open after ${outputDrainMs}ms; a background process started by the gate is probably still running and was not signalled`;
        warnings.push(warning);
        captureChunk(`\n[${warning}]`);
        releaseOutputPipes();
        finish(exitCode);
      }, outputDrainMs);
    });
    child.once("close", (code) => {
      finish(cancelled ? 130 : typeof code === "number" ? code : 1);
    });
    child.once("error", (error) => {
      if (settled) return;
      captureChunk(`\n[gate spawn error] ${errMsg(error)}`);
      finish(cancelled ? 130 : 1);
    });
    cancellation?.signal.addEventListener("abort", cancel, { once: true });
    if (cancellation?.signal.aborted) cancel();
  }).finally(() => {
    if (nodeShimDir) cleanupFleetGateNodeShim(nodeShimDir);
  });
}

/** Journal suffix for a gate's process warnings; empty when there are none. */
function gateWarningDetail(result: GateCommandResult): string {
  return result.warnings?.length ? `; warning=${result.warnings.join(" | ")}` : "";
}

function nextConductorGeneration(lines: readonly string[]): number {
  let highest = 0;
  for (const line of lines) {
    const entry = decodeConductorJournalLine(line);
    if (entry?.kind !== "meta" && entry?.kind !== "generation") continue;
    if (entry.generation !== undefined && Number.isSafeInteger(entry.generation) && entry.generation > highest) {
      highest = entry.generation;
    }
  }
  return highest + 1;
}

function appendConductorGenerationIdentity(
  journalPath: string,
  generation: number,
  startedAt: string
): void {
  appendConductorJournalEntry(journalPath, {
    v: 1,
    kind: "generation",
    at: startedAt,
    generation,
    startedAt
  });
}

function conductorJournalContainsOperatorHalt(lines: readonly string[]): boolean {
  return lines.some((line) => {
    const entry = decodeConductorJournalLine(line);
    return entry?.kind === "event" && entry.event.kind === "halt-requested";
  });
}

export function runTerminalConductorRequest(options: {
  manifestPath: string;
  policy: ConductorPolicy;
  cleanup?: boolean;
  now?: () => string;
  inspectLaneProcess?: (lane: FleetManifest["lanes"][number]) => FleetLaneProcessInspection;
  laneWorktreeDirty?: (lane: FleetManifest["lanes"][number]) => boolean;
  terminateLaneProcesses?: (
    lanes: FleetManifest["lanes"]
  ) => { termSignaled: number; killSignaled: number; survivors: number };
}): FleetConductorResult | undefined {
  const now = options.now ?? (() => new Date().toISOString());
  const paths = conductorPathsForManifest(options.manifestPath);
  const snapshot = readConductorJournalSnapshot(paths.journalPath);
  const decision = classifyConductorStartup({ resume: true, lines: snapshot.lines, policy: options.policy });
  if (decision.kind !== "no-work-terminal") return undefined;
  const manifest = readFleetManifest(options.manifestPath);
  const inspectLaneProcess = options.inspectLaneProcess ?? inspectFleetLaneProcess;
  const laneWorktreeDirty = options.laneWorktreeDirty ?? defaultLaneWorktreeDirty;
  const terminateLaneProcesses = options.terminateLaneProcesses ?? ((lanes: FleetManifest["lanes"]) =>
    defaultTerminateLaneProcesses(lanes, { inspectLaneProcess }));
  const generation = nextConductorGeneration(snapshot.lines);
  const terminalState = decision.replay.state!;
  const finishedAt = [...terminalState.attention].reverse().find((item) => item.kind === "completed")?.at;
  const inspections = manifest.lanes.map((lane) => ({ lane, inspection: inspectLaneProcess(lane) }));
  const lanes = {
    owned: inspections.filter(({ inspection }) => inspection.state === "owned").length,
    dead: inspections.filter(({ inspection }) => inspection.state === "dead" || inspection.state === "foreign").length,
    unknown: inspections.filter(({ inspection }) => inspection.state === "unknown").length
  };
  const base: FleetConductorResult = {
    resumed: false,
    reason: `conductor journal is terminal (outcome: ${terminalState.outcome ?? "unknown"}, finished at ${finishedAt ?? "unknown"})`,
    generation,
    lanes,
    next: `hub fleet resume --manifest ${shellQuote(paths.manifestPath)} --cleanup`,
    orFresh: `archive the journal, then hub fleet run --manifest ${shellQuote(paths.manifestPath)}`,
    journalPath: paths.journalPath
  };
  if (options.cleanup !== true) return base;
  if (isDaemonLive(paths.pidPath, nowDate(now))) {
    return { ...base, cleanup: "skipped", reason: "the conductor is still driving this terminal journal" };
  }

  const cleanupLock = acquireDaemonLock(paths.cleanupPidPath, nowDate(now), { generation });
  if (!cleanupLock) return { ...base, cleanup: "skipped", reason: "another cleanup pass is running" };
  try {
    // The claim decision and all process effects share the same serialization
    // boundary as claim/renew/release. Never sweep an unlocked manifest snapshot.
    return withFleetManifestLock<FleetConductorResult>(options.manifestPath, () => {
      const currentManifest = readFleetManifest(options.manifestPath);
      const ownerLease = fleetOwnerClaimStatus(currentManifest, now());
      if (ownerLease.claim && !ownerLease.expiryEstablished) {
        return { ...base, cleanup: "skipped", reason: ownerLease.clockRollback
          ? "fleet session-owner claim expiry cannot be established after clock rollback"
          : "a fresh fleet session-owner claim protects these lanes" };
      }
      if (isDaemonLive(paths.pidPath, nowDate(now))) {
        return { ...base, cleanup: "skipped", reason: "the conductor is still driving this terminal journal" };
      }
      appendConductorGenerationIdentity(paths.journalPath, generation, cleanupLock.startedAt);
      const liveInspections = currentManifest.lanes.map((lane) => ({ lane, inspection: inspectLaneProcess(lane) }));
      const owned = liveInspections.filter(({ inspection }) => inspection.state === "owned").map(({ lane }) => lane);
      const unknown = liveInspections.filter(({ inspection }) => inspection.state === "unknown").length;
      const allowDirty = conductorJournalContainsOperatorHalt(snapshot.lines);
      const terminable = allowDirty ? owned : owned.filter((lane) => !laneWorktreeDirty(lane));
      const withheldDirty = owned.length - terminable.length;
      if (assertDaemonOwnership(paths.cleanupPidPath, cleanupLock.startedAt) !== "held") {
        return { ...base, cleanup: "skipped", reason: "cleanup ownership was lost before the lane sweep" };
      }
      const swept = terminateLaneProcesses(terminable);
      const pending = swept.survivors + unknown + withheldDirty;
      // The sweep signals real processes, so it owes the journal a durable record
      // — the same effect-result line the in-daemon resume cleanup used to write.
      // Without it a terminal journal ends at "finished" and the operator has no
      // evidence of what the cleanup pass killed, spared, or left behind.
      appendEffectResult(
        paths.journalPath,
        now(),
        "finish",
        pending === 0,
        `terminal cleanup: term=${swept.termSignaled} kill=${swept.killSignaled} survivors=${swept.survivors} unknown=${unknown} dirty-withheld=${withheldDirty}`
      );
      return {
        ...base,
        cleanup: pending === 0 ? "completed" : "pending",
        ...(pending > 0 ? { cleanupPendingSurvivors: pending } : {})
      };
    });
  } finally {
    releaseDaemonLock(paths.cleanupPidPath, cleanupLock.startedAt);
  }
}

function requireGroupRef(manifest: FleetManifest): ConductorGroupRef {
  if (!manifest.fanOutGroupId) throw new Error("fleet conductor requires manifest fanOutGroupId.");
  if (!manifest.workspaceId) throw new Error("fleet conductor requires manifest workspaceId.");
  if (!manifest.actorId) throw new Error("fleet conductor requires manifest actorId.");
  return {
    fanOutGroupId: manifest.fanOutGroupId,
    workspaceId: manifest.workspaceId,
    projectId: manifest.projectId,
    actorId: manifest.actorId,
    surface: manifest.surface,
    parentRunId: manifest.parentRunId
  };
}

function requireLaneTaskIds(manifest: FleetManifest): void {
  const missing = manifest.lanes.filter((lane) => !lane.taskId).map((lane) => lane.laneId);
  if (missing.length > 0) {
    throw new Error(`fleet conductor requires every manifest lane to have a taskId; missing: ${missing.join(", ")}.`);
  }
}

export function signalLaneProcessGroup(
  pid: number,
  signal: NodeJS.Signals,
  kill: (target: number, signal: NodeJS.Signals) => void = (target, requestedSignal) => {
    process.kill(target, requestedSignal);
  }
): boolean {
  try {
    kill(-pid, signal);
    return true;
  } catch {
    // A failed PGID signal is never retried against the positive PID: the
    // leader may have exited and that numeric PID may already name a new process.
    return false;
  }
}

export interface FleetLaneTerminationRuntime {
  inspectLaneProcess?: (lane: FleetManifest["lanes"][number]) => FleetLaneProcessInspection;
  isLaneProcessAlive?: (lane: FleetManifest["lanes"][number]) => boolean;
  signalLaneProcessGroup?: (pid: number, signal: NodeJS.Signals) => boolean;
  wait?: (ms: number) => void;
  graceMs?: number;
}

export function defaultTerminateLaneProcesses(
  lanes: FleetManifest["lanes"],
  runtime: FleetLaneTerminationRuntime = {}
): { termSignaled: number; killSignaled: number; survivors: number } {
  const inspect = runtime.inspectLaneProcess ?? inspectFleetLaneProcess;
  const isAlive = runtime.isLaneProcessAlive ?? ((lane: FleetManifest["lanes"][number]) =>
    fleetLaneProcessGroupOrPidIsAlive(lane.pid));
  const signal = runtime.signalLaneProcessGroup ?? signalLaneProcessGroup;
  const wait = runtime.wait ?? ((ms: number) => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  });
  // Never signal the conductor's own process/group: a manifest that records the
  // conductor's pid as a lane pid must not let residual-lane cleanup kill (or
  // wait forever on) the conductor itself.
  const candidates = [...new Map(
    lanes
      .filter((lane) => lane.pid !== process.pid && typeof lane.pid === "number" && Number.isInteger(lane.pid) && lane.pid > 0)
      .filter(isAlive)
      .map((lane) => [lane.pid!, lane] as const)
  ).values()];
  const withheld = new Map<number, FleetManifest["lanes"][number]>();
  let termCandidates: FleetManifest["lanes"] = [];
  let termSignaled = 0;
  for (const lane of candidates) {
    const inspection = inspect(lane);
    if (inspection.state === "unknown" && isAlive(lane)) withheld.set(lane.pid!, lane);
    if (inspection.state !== "owned" || !isAlive(lane)) continue;
    if (signal(lane.pid!, "SIGTERM")) termSignaled += 1;
    termCandidates.push(lane);
  }

  // Grace wait is bounded by iteration count, not a Date.now() deadline:
  // Atomics.wait sleeps real wall time even when the clock is mocked, and a
  // frozen Date.now() must not be able to make this loop unbounded.
  const graceIterations = Math.ceil(Math.max(0, runtime.graceMs ?? 2_000) / 25);
  let survivors = termCandidates.filter(isAlive);
  for (let iteration = 0; survivors.length > 0 && iteration < graceIterations; iteration += 1) {
    wait(25);
    survivors = survivors.filter(isAlive);
  }

  let killSignaled = 0;
  for (const lane of survivors) {
    const inspection = inspect(lane);
    if (inspection.state !== "owned" && isAlive(lane)) {
      withheld.set(lane.pid!, lane);
      continue;
    }
    if (inspection.state !== "owned" || !isAlive(lane)) continue;
    if (signal(lane.pid!, "SIGKILL")) killSignaled += 1;
  }
  const pending = [...new Map(
    [...withheld.values(), ...survivors].map((lane) => [lane.pid!, lane] as const)
  ).values()].filter(isAlive);
  return { termSignaled, killSignaled, survivors: pending.length };
}

function laneSeeds(manifest: FleetManifest): ConductorLaneSeed[] {
  return manifest.lanes.map((lane) => ({
    laneId: lane.laneId,
    taskId: lane.taskId as UUID,
    runId: lane.runId as UUID | undefined,
    worktreePath: lane.worktreePath,
    readOnly: fleetLaneRoleIsReadOnly(lane.laneRole ?? "") === true
  }));
}

function manifestTaskIds(manifest: FleetManifest): Set<string> {
  return new Set(manifest.lanes.map((lane) => lane.taskId).filter((taskId): taskId is string => Boolean(taskId)));
}

function localSpawnLimit(manifest: FleetManifest, policy: ConductorPolicy): number {
  const raw = policy.maxConcurrentLanes === undefined
    ? manifest.resourceBudget.recommendedMaxConcurrent
    : Math.min(policy.maxConcurrentLanes, manifest.resourceBudget.recommendedMaxConcurrent);
  return Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : 0;
}

function activeLocalLaneCount(state: ConductorState): number {
  return Object.values(state.lanes).filter((lane) =>
    lane.status === "spawn-pending" || lane.status === "spawned" || lane.status === "settling-gate"
  ).length;
}

function gitText(cwd: string, args: string[]): string | undefined {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  if (result.status !== 0 || typeof result.stdout !== "string") return undefined;
  return result.stdout.trim();
}

export function collectUnintegratedFleetLanes(manifest: FleetManifest, state: ConductorState): UnintegratedFleetLane[] {
  return manifest.lanes.flatMap((lane): UnintegratedFleetLane[] => {
    const laneState = state.lanes[lane.laneId];
    if (!laneState || laneState.readOnly || laneState.runStatus !== "succeeded") return [];
    const head = gitText(lane.worktreePath, ["rev-parse", "HEAD"]);
    const commitText = gitText(lane.worktreePath, ["rev-list", "--reverse", "origin/main..HEAD"]);
    if (!head || !commitText) return [];
    const commits = commitText.split(/\s+/).filter(Boolean);
    if (commits.length === 0) return [];
    const worktreeList = gitText(lane.worktreePath, ["worktree", "list", "--porcelain"]);
    const primaryWorktree = worktreeList?.split("\n").find((line) => line.startsWith("worktree "))?.slice("worktree ".length);
    if (!primaryWorktree) return [];
    const lanePath = shellQuote(lane.worktreePath);
    const primaryPath = shellQuote(primaryWorktree);
    return [{
      laneId: lane.laneId,
      worktreePath: lane.worktreePath,
      head,
      commits,
      commands: {
        rebase: `git -C ${lanePath} rebase "$(git -C ${primaryPath} rev-parse HEAD)"`,
        fastForward: `git -C ${primaryPath} merge --ff-only "$(git -C ${lanePath} rev-parse HEAD)"`
      }
    }];
  });
}

function openQuestionMessageIds(state: ConductorState): Set<UUID> {
  const ids = new Set<UUID>();
  for (const id of state.answerInFlightMessageIds) ids.add(id as UUID);
  for (const item of state.attention) {
    if (item.kind === "question" && item.messageId && !item.resolvedAt) ids.add(item.messageId);
  }
  return ids;
}

function runGateTimeoutMs(effect: Extract<ConductorEffect, { kind: "run-gate" }>): number {
  return Math.max(1, effect.timeoutMinutes ?? 15) * 60_000;
}

/**
 * Bytes `appendConductorJournalEntry` actually writes: the encoded line, its
 * terminating newline, and the leading newline the torn-tail repair prepends
 * when the file does not already end in one. Measuring only the encoded line
 * under-counts by up to 2 and lets a record land just over the ceiling it was
 * supposed to respect.
 */
const JOURNAL_APPEND_FRAMING_BYTES = 2;

function appendedJournalEntryBytes(entry: ConductorJournalEntry): number {
  return Buffer.byteLength(encodeConductorJournalEntry(entry), "utf8") + JOURNAL_APPEND_FRAMING_BYTES;
}

function appendedEventPayloadBytes(event: ConductorEvent): number {
  return appendedJournalEntryBytes({ v: 1, kind: "event", at: event.at, event });
}

/** Text fields safe to truncate, with the end of the string worth keeping. */
const TAIL_ANCHORED_SHRINK = new Set(["outputTail"]);
/**
 * Text fields safe to truncate, with the START of the string worth keeping —
 * they are evidence, and the lead carries the meaning.
 *
 * `body` and `summary` are the ones that make this list load-bearing rather
 * than theoretical: a question body is written by the DELEGATE, so its length
 * is not something the conductor controls at all, and an attention summary can
 * carry the same delegate text forward. Both routinely reach several KB.
 */
const HEAD_ANCHORED_SHRINK = ["error", "reason", "body", "summary"] as const;
/** Object fields replaced wholesale, since a partial object is not evidence. */
const REPLACEABLE_OBJECT_SHRINK = ["safeResult"] as const;

function shrinkJournalTextField<T>(
  rebuild: (text: string) => T,
  appendedBytes: (value: T) => number,
  original: string,
  keepEnd: boolean,
  maxBytes: number
): T | undefined {
  let low = 0;
  let high = original.length;
  let best: string | undefined;
  while (low <= high) {
    const midpoint = Math.floor((low + high) / 2);
    const candidate = midpoint === 0
      ? ""
      : keepEnd ? original.slice(original.length - midpoint) : original.slice(0, midpoint);
    const rebuilt = rebuild(candidate);
    if (appendedBytes(rebuilt) <= maxBytes) {
      best = candidate;
      low = midpoint + 1;
    } else {
      high = midpoint - 1;
    }
  }
  return best === undefined ? undefined : rebuild(best);
}

/**
 * Bounds one EVENT into journal records that fit the append budget where that
 * is possible without destroying evidence.
 *
 * This is best-effort by design, not a guarantee. A record whose overflow lives
 * in a field with no safe truncation (and no chunking vocabulary) is returned
 * UNCHANGED and oversized, because shipping the operator a mutilated record
 * buys nothing. Shrinkable fields are: the gate `outputTail` (keeps its end),
 * `error`/`reason`/`body`/`summary` (keep their start), and `safeResult`
 * (replaced by a truncation marker). Lane registrations are chunked across the
 * reducer's additive vocabulary rather than shortened, which is why the return
 * type is a LIST. Effect-result and program-call records use the sibling entry
 * bound below; meta and effect records do not pass through either bound.
 *
 * Why bound at all: the daemon is not the only writer beside a manifest, and
 * the pidfile lock is what actually serializes the ones it covers. Keeping a
 * record inside one write is defense-in-depth under that lock — not a claim
 * that the kernel guarantees atomicity at this size. (POSIX PIPE_BUF governs
 * pipes, not regular files, and on Darwin it is only 512; 4096 is a deliberate
 * portable budget, not a platform constant.)
 *
 * Bounding happens before the reducer sees the event, so journal and folded
 * state always agree.
 */
export function boundEventsForAtomicAppend(
  event: ConductorEvent,
  maxBytes = CONDUCTOR_JOURNAL_ATOMIC_APPEND_MAX_BYTES
): ConductorEvent[] {
  if (appendedEventPayloadBytes(event) <= maxBytes) return [event];

  if (event.kind === "lanes-registered" || event.kind === "lanes-added") {
    // The FIRST event every conductor writes trips the ceiling around 18 lanes.
    // Truncating the lane list would drop lanes the fleet is about to drive, so
    // split it: the head keeps the original kind (boot -> running) and the rest
    // arrive as lanes-added, which the reducer merges additively.
    const chunks: ConductorEvent[] = [];
    let pending = [...event.lanes];
    while (pending.length > 0) {
      const kind = chunks.length === 0 ? event.kind : "lanes-added";
      let take = pending.length;
      while (
        take > 1
        && appendedEventPayloadBytes({ ...event, kind, lanes: pending.slice(0, take) } as ConductorEvent) > maxBytes
      ) {
        take = Math.floor(take / 2);
      }
      chunks.push({ ...event, kind, lanes: pending.slice(0, take) } as ConductorEvent);
      pending = pending.slice(take);
    }
    // A bounding pass must never return zero records — that would silently drop
    // the event instead of shrinking it. Only reachable if `lanes` was empty.
    return chunks.length > 0 ? chunks : [event];
  }

  // An event can carry SEVERAL oversized fields at once (attention-raised has
  // both a summary and a gate tail), and shrinking them one at a time fails:
  // whichever field is measured first is packed against the OTHER field's full
  // size, so neither ever fits. Empty every shrinkable field to find the
  // skeleton, then re-grow them in priority order against the real remaining
  // budget.
  const fits = (value: ConductorEvent): boolean => appendedEventPayloadBytes(value) <= maxBytes;
  const originalFields = event as unknown as Record<string, unknown>;
  const originalTail = (event as { outputTail?: ConductorGateOutputTail }).outputTail;

  let skeleton: ConductorEvent = event;
  // Structured payloads are replaced wholesale — half an object is not
  // evidence, and a marker says plainly that the real value was too large.
  for (const field of REPLACEABLE_OBJECT_SHRINK) {
    const value = originalFields[field];
    if (!value || typeof value !== "object") continue;
    skeleton = {
      ...skeleton,
      [field]: { truncated: true, reason: `${field} exceeded the conductor journal record budget` }
    } as ConductorEvent;
  }
  if (originalTail) {
    const { outputTail: _dropped, ...rest } = skeleton as ConductorEvent & { outputTail?: ConductorGateOutputTail };
    skeleton = rest as ConductorEvent;
  }
  for (const field of HEAD_ANCHORED_SHRINK) {
    if (typeof originalFields[field] !== "string") continue;
    skeleton = { ...skeleton, [field]: "" } as ConductorEvent;
  }

  // Even stripped bare the record overflows, so rewriting it cannot achieve the
  // bound — destroying the operator's evidence for nothing.
  if (!fits(skeleton)) return [event];

  let candidate = skeleton;
  // Prose keeps its START: the message leads, the noise trails.
  for (const field of HEAD_ANCHORED_SHRINK) {
    const original = originalFields[field];
    if (typeof original !== "string" || original.length === 0) continue;
    const grown = shrinkJournalTextField(
      (text) => ({ ...candidate, [field]: text }) as ConductorEvent,
      appendedEventPayloadBytes,
      original,
      false,
      maxBytes
    );
    if (grown) candidate = grown;
  }
  // Gate output keeps its END: a gate's verdict is its last lines. It re-grows
  // last because it is supporting detail behind the human-readable fields.
  if (originalTail && TAIL_ANCHORED_SHRINK.has("outputTail")) {
    const grown = shrinkJournalTextField(
      (text) => ({ ...candidate, outputTail: { text, truncated: true } }) as ConductorEvent,
      appendedEventPayloadBytes,
      originalTail.text,
      true,
      maxBytes
    );
    const grownTail = grown ? (grown as { outputTail?: ConductorGateOutputTail }).outputTail : undefined;
    // An empty tail reads worse than an absent one, so keep it dropped.
    if (grown && grownTail && grownTail.text.length > 0) candidate = grown;
  }

  return fits(candidate) ? [candidate] : [event];
}

const PROGRAM_CALL_RESULT_OMITTED_ERROR =
  "program-call result exceeded the conductor journal record budget; durable resume cache is unavailable";

/**
 * Delegate-written prose INSIDE a program-call result, in shrink priority order.
 *
 * These are the fields whose size the conductor does not control: `liftLaneResult`
 * copies the hub task's completion `summary` verbatim and carries the conductor's
 * `quarantineReason` forward. `quarantineReason` re-grows FIRST because it is the
 * diagnosis for a lane that did not settle, while `summary` is unbounded delegate
 * prose. Everything else in a lane result is identity or the settlement pin
 * (`laneId`, `taskId`, `claims`, `headSha`, `commits`) and is never touched — a
 * partial pin is worse than no result at all.
 */
const PROGRAM_RESULT_PROSE_SHRINK = ["quarantineReason", "summary"] as const;

/**
 * Shrinks the delegate-written prose inside an oversized program-call result so
 * the record fits WITHOUT discarding the result.
 *
 * Why this exists: replacing the whole result with a fail-closed error is right
 * for `gate`/`report`/`integrate`, where a torn record would otherwise reopen a
 * re-run window. For a `lane` call it is a real trade — a torn finished record
 * still leaves the `started` record, so resume re-attaches through
 * `cachedCall`'s `started-lane` branch and repeats no side effect, while a
 * destroyed result becomes a hard escalate. And oversized lane results are
 * routine, not exotic: `summary` is uncapped and the pin carries up to
 * `MAX_PINNED_LANE_COMMITS` 40-char SHAs, so ~85 commits or a ~3.7 KB summary
 * alone passes the budget. Shrinking the prose first keeps the load-bearing pin
 * for the common case; a result that still overflows without any prose (a wide
 * commit set) falls through to the fail-closed replacement below.
 *
 * Returns `undefined` when there is no prose to shrink or when the prose-free
 * skeleton still exceeds the budget — i.e. when the caller must fall through.
 */
function shrinkProgramCallResultProse(
  entry: Extract<ConductorJournalEntry, { kind: "program-call" }>,
  maxBytes: number
): ConductorJournalEntry | undefined {
  const result = entry.result;
  if (!result || typeof result !== "object" || Array.isArray(result)) return undefined;
  const fields = result as Record<string, unknown>;
  const shrinkable = PROGRAM_RESULT_PROSE_SHRINK.filter(
    (field) => typeof fields[field] === "string" && (fields[field] as string).length > 0
  );
  if (shrinkable.length === 0) return undefined;

  // Same two-phase shape as event bounding: a result can carry SEVERAL oversized
  // prose fields, and measuring one at a time packs it against the other's full
  // size so neither ever fits. Empty them all to find the skeleton, then re-grow
  // in priority order against the real remaining budget.
  const withResult = (value: Record<string, unknown>): ConductorJournalEntry => ({ ...entry, result: value });
  const skeleton: Record<string, unknown> = { ...fields };
  for (const field of shrinkable) skeleton[field] = "";
  if (appendedJournalEntryBytes(withResult(skeleton)) > maxBytes) return undefined;

  let candidate = skeleton;
  for (const field of shrinkable) {
    const grown = shrinkJournalTextField(
      (text) => ({ ...candidate, [field]: text }),
      (value: Record<string, unknown>) => appendedJournalEntryBytes(withResult(value)),
      fields[field] as string,
      false,
      maxBytes
    );
    if (grown) candidate = grown;
  }
  // An empty string reads as "the delegate wrote nothing"; absence reads as "not
  // recorded", which is what actually happened. Dropping keys only shrinks bytes.
  for (const field of shrinkable) {
    if (candidate[field] === "") delete candidate[field];
  }

  const bounded = withResult(candidate);
  return appendedJournalEntryBytes(bounded) <= maxBytes ? bounded : undefined;
}

/**
 * Bounds the two non-event journal records that can carry wide runtime data.
 *
 * Effect-result details and program-call errors keep their leading text, and an
 * oversized program result first tries to shrink its delegate-written prose so
 * the settlement pin survives. A structured result cannot be PARTIALLY
 * authoritative, so a result that still overflows once its prose is gone becomes
 * an explicit cached error instead of a mutilated success. That makes a later
 * resume fail closed without re-running an already-finished call — at the cost,
 * for a `lane` call, of turning a previously benign re-attach into a hard
 * escalate (see `shrinkProgramCallResultProse`).
 * As with event bounding, an entry whose fixed fields alone exceed the budget is
 * returned unchanged: the limit is best-effort and never destroys irreplaceable
 * identity just to make a stronger claim than the implementation can keep.
 */
export function boundJournalEntryForAtomicAppend(
  entry: ConductorJournalEntry,
  maxBytes = CONDUCTOR_JOURNAL_ATOMIC_APPEND_MAX_BYTES
): ConductorJournalEntry {
  if (appendedJournalEntryBytes(entry) <= maxBytes) return entry;

  if (entry.kind === "effect-result" && typeof entry.detail === "string") {
    const rebuild = (detail: string): ConductorJournalEntry => ({ ...entry, detail });
    return shrinkJournalTextField(rebuild, appendedJournalEntryBytes, entry.detail, false, maxBytes) ?? entry;
  }

  if (entry.kind === "program-call") {
    const withProse = shrinkProgramCallResultProse(entry, maxBytes);
    if (withProse) return withProse;

    const withoutResult: Extract<ConductorJournalEntry, { kind: "program-call" }> = entry.result === undefined
      ? entry
      : (() => {
          const { result: _omitted, ...rest } = entry;
          return {
            ...rest,
            error: typeof entry.error === "string" ? entry.error : PROGRAM_CALL_RESULT_OMITTED_ERROR
          };
        })();
    if (typeof withoutResult.error === "string") {
      const rebuild = (error: string): ConductorJournalEntry => ({ ...withoutResult, error });
      const shrunk = shrinkJournalTextField(
        rebuild,
        appendedJournalEntryBytes,
        withoutResult.error,
        false,
        maxBytes
      );
      // A shrunk error must still SAY something. The binary search settles on
      // "" once the fixed identity fills the budget on its own (reachable: no
      // laneId length cap), and `cachedCall` reads the record's error with a
      // truthiness check — so `error: ""` with the result already dropped
      // replays as a FINISHED call with an undefined result. That is exactly
      // the silent success this whole path exists to prevent, so an error that
      // cannot survive as a non-empty string falls back to the unchanged
      // oversized entry, the same way fixed identity that alone exceeds the
      // budget already does.
      const shrunkError = (shrunk as { error?: string } | undefined)?.error;
      return shrunk !== undefined && typeof shrunkError === "string" && shrunkError.length > 0 ? shrunk : entry;
    }
  }

  return entry;
}

export function appendBoundedConductorJournalEntry(
  journalPath: string,
  entry: ConductorJournalEntry
): void {
  appendConductorJournalEntry(journalPath, boundJournalEntryForAtomicAppend(entry));
}

function appendEvent(journalPath: string, event: ConductorEvent): void {
  appendConductorJournalEntry(journalPath, { v: 1, kind: "event", at: event.at, event });
}

function appendEffect(journalPath: string, at: string, effect: ConductorEffect): void {
  appendConductorJournalEntry(journalPath, { v: 1, kind: "effect", at, effect });
}

function appendEffectResult(
  journalPath: string,
  at: string,
  effectKind: ConductorEffect["kind"],
  ok: boolean,
  detail?: string
): void {
  const entry: ConductorJournalEntry = { v: 1, kind: "effect-result", at, effectKind, ok, ...(detail ? { detail } : {}) };
  appendBoundedConductorJournalEntry(journalPath, entry);
}

/**
 * Lane runs whose per-run watch window PROVES lost events for this tick. Foreign
 * runs in the same delta are ignored on purpose: the conductor only ever
 * re-derives state it owns.
 */
export function laneRunIdsRequiringResync(
  runBounds: DelegationWatchSignal["runBounds"],
  manifest: Pick<FleetManifest, "lanes">
): UUID[] {
  if (!runBounds) return [];
  const laneRunIds = new Set(manifest.lanes.flatMap((lane) => lane.runId ? [lane.runId as UUID] : []));
  return [...laneRunIds]
    .filter((runId) => runBounds[runId]?.resyncRequired === true)
    .sort();
}

export async function rederiveFleetLaneDatasetFromTaskStatus(input: {
  store: Pick<HubStore, "readWorkflowTaskPoint">;
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  taskIds: readonly UUID[];
}): Promise<HubDataset> {
  const points = await Promise.all(
    input.taskIds.map((taskId) =>
      input.store.readWorkflowTaskPoint({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        taskId
      })
    )
  );
  const authoritative: TaskStatusPointValue[] = [];
  for (let i = 0; i < points.length; i++) {
    const point = points[i]!;
    const taskId = input.taskIds[i]!;
    if (point.state !== "found" || !point.value) {
      throw new Error(point.failure ?? `workflow task ${taskId} task-status reread returned ${point.state}`);
    }
    authoritative.push(point.value);
  }
  const taskIds = new Set(input.taskIds);
  return {
    ...input.dataset,
    workflowTasks: [
      ...input.dataset.workflowTasks.filter((task) => !taskIds.has(task.id)),
      ...authoritative.map((value) => value.task)
    ],
    delegationRecords: [
      ...input.dataset.delegationRecords.filter((record) => !taskIds.has(record.taskId)),
      ...authoritative.flatMap((value) => value.delegation ? [value.delegation] : [])
    ],
    delegationMessages: [
      ...input.dataset.delegationMessages.filter((message) => !taskIds.has(message.taskId)),
      ...authoritative.flatMap((value) => value.messages)
    ]
  };
}

/**
 * Project journal-replayed terminal lane truth onto the process manifest.
 *
 * The conductor journal remains authoritative. The manifest is only the atomic,
 * collect-friendly projection, so replaying this transform after a crash between
 * journal append and manifest rename converges without inventing new state.
 */
export function projectConductorSettlements(
  current: FleetManifest,
  state: ConductorState
): FleetManifest {
  let changed = false;
  const lanes = current.lanes.map((lane) => {
    const journalLane = state.lanes[lane.laneId];
    if (journalLane?.status !== "settled" || !journalLane.settledAt) return lane;
    if (
      lane.status === "settled"
      && lane.settledAt === journalLane.settledAt
      && lane.runStatus === journalLane.runStatus
    ) {
      return lane;
    }
    changed = true;
    return {
      ...lane,
      status: "settled" as const,
      settledAt: journalLane.settledAt,
      ...(journalLane.runStatus ? { runStatus: journalLane.runStatus } : {})
    };
  });
  if (!changed) return current;
  const settledTimes = lanes.flatMap((lane) => lane.settledAt ? [lane.settledAt] : []);
  const projectedUpdatedAt = [current.updatedAt, ...settledTimes].sort().at(-1) ?? current.updatedAt;
  return {
    ...current,
    updatedAt: projectedUpdatedAt,
    lanes
  };
}

export async function runFleetConductor(options: FleetConductorOptions): Promise<FleetConductorResult> {
  const now = options.now ?? (() => new Date().toISOString());
  const paths = conductorPathsForManifest(options.manifestPath);
  const selfsyncLockPath = options.selfsyncLockPath ?? fleetHostSelfsyncLockPath(options.manifestPath);
  if (existsSync(selfsyncLockPath)) throw new Error(`fleet host self-sync is active (${selfsyncLockPath}); refusing to start conductor`);
  let manifest = mutateFleetManifest(options.manifestPath, (current) =>
    applyFleetOperatorAttestation(current, options.policy.operatorAttestation));
  const group = requireGroupRef(manifest);
  requireLaneTaskIds(manifest);
  const unassigned = manifest.lanes.filter((lane) => !lane.assignedActorId).map((lane) => lane.laneId);
  if (unassigned.length > 0) {
    // Without assignedActorId the watch's same-actor exclusion swallows the lane's
    // questions (delegation-messages.ts carve-out keys on the task's assignee), so
    // the answer table can never fire. Loud beats silently degraded.
    process.stderr.write(
      `[serai] fleet-conductor: lanes without assignedActorId (${unassigned.join(", ")}) — their questions cannot reach the conductor; set assignedActor on the lanes file\n`
    );
  }
  const realtimeClient = selectFleetRealtimeClient(options.realtimeClient);
  const spawnLane = options.spawnLane ?? defaultSpawnLane(paths.manifestPath);
  const inspectLaneProcess = options.inspectLaneProcess ?? inspectFleetLaneProcess;
  const readLaneLogBytes = options.readLaneLogBytes ?? combinedFleetLaneLogBytes;
  const provisionLaneWorktree = options.provisionLaneWorktree ?? ((lane: FleetManifest["lanes"][number]) => provisionFleetLane(lane));
  const provisionMissingWorktrees = options.provisionMissingWorktrees ?? true;
  const laneWorktreeMissing = options.laneWorktreeMissing ?? ((lane: FleetManifest["lanes"][number]) => !existsSync(lane.worktreePath));
  const laneWorktreeDirty = options.laneWorktreeDirty ?? defaultLaneWorktreeDirty;
  const gateCancellation = new AbortController();
  const activeOwnedGates = new Set<Promise<GateCommandResult>>();
  let unconfirmedGateCleanups = 0;
  const runOwnedGate: typeof defaultRunGate = (command, cwd, timeoutMs, nodeRuntime) => {
    const pending = runConductorGateProcess(command, cwd, timeoutMs, nodeRuntime, {
      cancellation: {
        signal: gateCancellation.signal,
        onUnconfirmedCleanup: () => { unconfirmedGateCleanups += 1; }
      }
    });
    activeOwnedGates.add(pending);
    void pending.then(() => activeOwnedGates.delete(pending), () => activeOwnedGates.delete(pending));
    return pending;
  };
  const runLaneGate = options.runGate ?? runOwnedGate;
  const runBaselineGate = options.runBaselineGate ?? (options.runGate === undefined ? runOwnedGate : undefined);
  const gateScheduler = createConductorGateScheduler(options.policy.gateConcurrency ?? 1);
  const terminateLaneProcesses = options.terminateLaneProcesses ?? ((lanes: FleetManifest["lanes"]) =>
    defaultTerminateLaneProcesses(lanes, { inspectLaneProcess }));
  const controlPollMs = options.intervals?.controlPollMs ?? 1_000;
  const livenessMs = options.intervals?.livenessMs ?? 60_000;
  const heartbeatMs = options.intervals?.heartbeatMs ?? 30_000;
  const debounceMs = options.intervals?.debounceMs ?? 600;
  const finishDrainPollMs = Math.max(1, options.intervals?.finishDrainPollMs ?? FINISH_DRAIN_POLL_MS);
  const finishDrainDeadlineMs = Math.max(
    finishDrainPollMs,
    options.intervals?.finishDrainDeadlineMs ?? FINISH_DRAIN_DEADLINE_MS
  );
  const pollFallbackMs = Math.max(1, options.policy.pollFallbackSeconds) * 1_000;
  // The terminality reconcile rides the poll-fallback cadence but never faster
  // than its own floor: it point-reads one hub row per lane, and its job is to
  // catch a MISSED completion, not to race the watch. Never off — a policy that
  // omits the knob still gets the derived cadence (BL-1743 fix 1).
  const finishReconcileMs = Math.max(
    1,
    options.policy.finishReconcileSeconds ?? Math.max(options.policy.pollFallbackSeconds, FINISH_RECONCILE_FLOOR_SECONDS)
  ) * 1_000;
  // Absolute wall-clock bound on THIS generation. A resume deliberately starts a
  // new clock: a takeover is a fresh supervision decision, and inheriting an
  // expired lineage clock would kill lanes the new generation never watched.
  const maxConductorMs = Math.max(1, options.policy.maxConductorHours ?? CONDUCTOR_DEFAULT_MAX_RUNTIME_HOURS)
    * 60 * 60 * 1_000;
  let capacityState: FleetCapacityHysteresisState = {
    currentLimit: localSpawnLimit(manifest, options.policy),
    calmSamples: 0
  };
  const sampleResources = options.sampleResources ?? collectFleetSystemResources;
  const startupSnapshot = readConductorJournalSnapshot(paths.journalPath);
  let startupDecision = classifyConductorStartup({
    resume: options.resume === true,
    lines: startupSnapshot.lines,
    policy: options.policy
  });
  const generation = nextConductorGeneration(startupSnapshot.lines);

  if (startupDecision.kind === "no-work-refuse") {
    if (startupDecision.reason === "nothing-to-resume") throw new Error("nothing to resume");
    throw new Error(
      `conductor journal already exists for ${group.fanOutGroupId} (${startupDecision.lineCount} lines) — use fleet resume; a fresh start would double-drive lanes`
    );
  }
  if (startupDecision.kind === "no-work-terminal") {
    const terminalState = startupDecision.replay.state;
    if (terminalState) {
      // Crash convergence: a terminal journal may be newer than its manifest
      // projection. Rebuild it before returning the terminal report or cleanup.
      manifest = mutateFleetManifest(paths.manifestPath, (current) =>
        projectConductorSettlements(current, terminalState));
    }
    const cleanupRequested = options.cleanup ?? process.argv.includes("--cleanup");
    return runTerminalConductorRequest({
      manifestPath: paths.manifestPath,
      policy: options.policy,
      cleanup: cleanupRequested,
      now,
      inspectLaneProcess,
      laneWorktreeDirty,
      terminateLaneProcesses
    })!;
  }

  await options.afterClassify?.();
  if (isDaemonLive(paths.pidPath, nowDate(now))) throw new Error("conductor already running for this group");
  const lock = acquireDaemonLock(paths.pidPath, nowDate(now), { generation });
  if (!lock) throw new Error("conductor already running for this group");
  if (existsSync(selfsyncLockPath)) {
    releaseDaemonLock(paths.pidPath, lock.startedAt);
    throw new Error(`fleet host self-sync started while conductor acquired its pidfile (${selfsyncLockPath}); refusing to launch lanes`);
  }
  const journalTail = readConductorJournalTail(paths.journalPath, startupSnapshot.byteOffset);
  const currentLines = journalTail.truncated
    ? readConductorJournalLines(paths.journalPath)
    : mergeConductorJournalTail(startupSnapshot, journalTail.text);
  const reclassified = classifyConductorStartup({ resume: options.resume === true, lines: currentLines, policy: options.policy });
  if (reclassified.kind !== startupDecision.kind) {
    releaseDaemonLock(paths.pidPath, lock.startedAt);
    throw new Error(
      `conductor startup classification changed from ${startupDecision.kind} to ${reclassified.kind} while acquiring the lock; retry the command`
    );
  }
  startupDecision = reclassified;

  let state: ConductorState | undefined;
  let stopped = false;
  let cycleRunning = false;
  let rerunRequested = false;
  let finishOutcome: FleetConductorResult["outcome"];
  let interrupted = false;
  let cleanupPendingSurvivors: number | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let controlTimer: ReturnType<typeof setInterval> | undefined;
  let livenessTimer: ReturnType<typeof setInterval> | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let reconcileTimer: ReturnType<typeof setInterval> | undefined;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let finishDrainTimer: ReturnType<typeof setTimeout> | undefined;
  let channel: RealtimeChannelLike | undefined;
  let answersAwaitingFlush: Array<{ messageId: UUID }> = [];
  let hubReportedStallsThisCycle = new Set<string>();
  // Session-local continuity cursor. On resume a bounded suffix may prove a gap from zero;
  // that safely forces one task-status reconstruction before event deltas are trusted again.
  let parentRunSinceSequence = 0;
  // One stderr notice per lane run that proved a gap; the repair itself stays
  // idempotent and re-runs for as long as the bounds keep proving loss.
  const laneRunResyncNoticed = new Set<string>();
  // Per-run exponential backoff. The resync predicate is not purely a loss
  // proof: `maxPresentSequence < lastSequence` also fires on routine read skew
  // between the run row and its event window, so a run can look permanently
  // gapped. Without a throttle that becomes a run-scoped hub read on EVERY
  // control tick, forever.
  const laneRunResyncBackoff = new Map<string, { attempts: number; nextAllowedAtMs: number }>();
  // requestedAt of the halt this generation has already journaled. Session-local
  // on purpose — see consumeControl.
  let haltRequestedAtAppliedThisGeneration: string | undefined;

  const laneRunResyncAllowedAt = (runId: string): number =>
    laneRunResyncBackoff.get(runId)?.nextAllowedAtMs ?? 0;

  const noteLaneRunResyncAttempt = (runId: string, repaired: boolean): void => {
    const previous = laneRunResyncBackoff.get(runId);
    const attempts = (previous?.attempts ?? 0) + 1;
    const delayMs = Math.min(
      LANE_RUN_RESYNC_BACKOFF_CEILING_MS,
      LANE_RUN_RESYNC_BACKOFF_BASE_MS * 2 ** (attempts - 1)
    );
    laneRunResyncBackoff.set(runId, { attempts, nextAllowedAtMs: Date.parse(now()) + delayMs });
    // Only a SUCCESSFUL repair earns the notice. Printing it on failure both
    // stated something untrue ("re-derived from task-status" when nothing was)
    // and burned the once-per-run budget, so the real repair went unannounced.
    if (repaired && !laneRunResyncNoticed.has(runId)) {
      laneRunResyncNoticed.add(runId);
      process.stderr.write(
        `[resync] fleet lane run ${runId}: hydration window broke event continuity; lane state re-derived from task-status\n`
      );
    }
  };
  const safetyAttentionNoticed = new Set<string>();
  const terminalWaiters = new Map<string, Array<() => void>>();
  let resolveDone: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const resolveTerminalWaiters = (): void => {
    if (!state) return;
    for (const [laneId, waiters] of terminalWaiters) {
      const status = state.lanes[laneId]?.status;
      if (status !== "settled" && status !== "quarantined") continue;
      terminalWaiters.delete(laneId);
      for (const resolve of waiters) resolve();
    }
  };

  let cleanupPromise: Promise<void> | undefined;
  const cleanup = (): Promise<void> => {
    if (cleanupPromise) return cleanupPromise;
    gateCancellation.abort();
    clearInterval(pollTimer);
    clearInterval(controlTimer);
    clearInterval(livenessTimer);
    clearInterval(heartbeatTimer);
    clearInterval(reconcileTimer);
    clearTimeout(debounceTimer);
    clearTimeout(finishDrainTimer);
    if (channel && realtimeClient) {
      try {
        realtimeClient.removeChannel(channel);
      } catch {
        // socket may already be closed
      }
      channel = undefined;
    }
    cleanupPromise = Promise.allSettled([...activeOwnedGates]).then(() => {
      if (unconfirmedGateCleanups > 0) {
        cleanupPendingSurvivors = (cleanupPendingSurvivors ?? 0) + unconfirmedGateCleanups;
        interrupted = true;
        process.stderr.write(
          `[serai] fleet-conductor gate cleanup unconfirmed for ${unconfirmedGateCleanups} executor(s); inspect host processes before resuming\n`
        );
      }
      releaseDaemonLock(paths.pidPath, lock.startedAt);
      process.removeListener("SIGINT", onInterrupt);
      process.removeListener("SIGTERM", onInterrupt);
    });
    return cleanupPromise;
  };

  const stop = (input: {
    outcome?: FleetConductorResult["outcome"];
    interrupted?: boolean;
    cleanupPendingSurvivors?: number;
  } = {}): void => {
    if (stopped) return;
    stopped = true;
    finishOutcome = input.outcome ?? finishOutcome;
    interrupted = input.interrupted === true;
    cleanupPendingSurvivors = input.cleanupPendingSurvivors ?? cleanupPendingSurvivors;
    void cleanup().then(resolveDone);
  };

  function onInterrupt(): void {
    stop({ interrupted: true });
  }

  const heartbeat = (): boolean => {
    if (stopped) return false;
    const outcome = refreshDaemonHeartbeat(paths.pidPath, lock.startedAt, nowDate(now));
    if (outcome === "written") return true;
    process.stderr.write(
      `[serai] fleet-conductor pidfile ${outcome === "taken-over" ? "taken over" : "lost"}; yielding (single-flight)\n`
    );
    stop({ interrupted: true });
    return false;
  };

  const ownsForEffect = (effectLabel: string): boolean => {
    if (stopped) return false;
    const ownership = assertDaemonOwnership(paths.pidPath, lock.startedAt);
    if (ownership === "held") return true;
    process.stderr.write(
      `[serai] fleet-conductor pidfile ${ownership === "taken-over" ? "taken over" : "lost"} ` +
      `before ${effectLabel}; yielding without effect (single-flight)\n`
    );
    stop({ interrupted: true });
    return false;
  };

  const assertOwnsForEffect = (effectLabel: string): void => {
    if (!ownsForEffect(effectLabel)) {
      throw new Error(`conductor ownership lost before ${effectLabel}`);
    }
  };

  /** Process-terminal proof for a lane, keyed on the manifest-declared exit path. */
  const laneProcessExited = (lane: FleetManifest["lanes"][number]): boolean =>
    readFleetLaneExitStatus(lane).present;

  const laneLogWatchdog = createLaneLogWatchdog({
    readLaneLogBytes,
    now,
    logStallMinutes: options.policy.logStallMinutes,
    resume: options.resume === true,
    manifestPath: paths.manifestPath,
    getManifest: () => manifest,
    setManifest: (next) => { manifest = next; }
  });

  const recordSafetyCheckpoint = (
    summary: string,
    lane: FleetManifest["lanes"][number],
    body: Record<string, unknown>
  ): void => {
    const at = now();
    const payload = { laneId: lane.laneId, taskId: lane.taskId, worktreePath: lane.worktreePath, ...body };
    appendEffect(paths.journalPath, at, { kind: "record-checkpoint", summary, body: payload });
    try {
      if (group.parentRunId) {
        options.store.recordRunEvent({
          workspaceId: group.workspaceId,
          projectId: group.projectId,
          runId: group.parentRunId,
          actorId: group.actorId,
          surface: group.surface as AgentSurface,
          eventType: "CheckpointWritten",
          status: "running",
          title: summary,
          safePayload: payload,
          occurredAt: at,
          idempotencyKey: `fleet-conductor:${group.fanOutGroupId}:${summary}:${lane.laneId}:${lane.spawnedAt ?? "unspawned"}`
        });
      }
      appendEffectResult(paths.journalPath, at, "record-checkpoint", true, JSON.stringify(payload));
    } catch (error) {
      appendEffectResult(paths.journalPath, now(), "record-checkpoint", false, errMsg(error));
    }
  };

  /**
   * Fleet-scoped sibling of `recordSafetyCheckpoint`: the same journal + parent-run
   * record for a decision that belongs to the whole fan-out rather than one lane.
   * `discriminator` keeps the hub idempotency key unique across repeats of the
   * same summary (an unqualified key silently collapses them into one row).
   */
  const recordGroupCheckpoint = (
    summary: string,
    body: Record<string, unknown>,
    discriminator?: string
  ): void => {
    const at = now();
    const payload = { fanOutGroupId: group.fanOutGroupId, ...body };
    appendEffect(paths.journalPath, at, { kind: "record-checkpoint", summary, body: payload });
    try {
      if (group.parentRunId) {
        options.store.recordRunEvent({
          workspaceId: group.workspaceId,
          projectId: group.projectId,
          runId: group.parentRunId,
          actorId: group.actorId,
          surface: group.surface as AgentSurface,
          eventType: "CheckpointWritten",
          status: "running",
          title: summary,
          safePayload: payload,
          occurredAt: at,
          idempotencyKey:
            `fleet-conductor:${group.fanOutGroupId}:${summary}${discriminator ? `:${discriminator}` : ""}`
        });
      }
      appendEffectResult(paths.journalPath, at, "record-checkpoint", true, JSON.stringify(payload));
    } catch (error) {
      appendEffectResult(paths.journalPath, now(), "record-checkpoint", false, errMsg(error));
    }
  };

  const emitLaneSafetyAttention = async (
    kind: Extract<
      ConductorAttentionKind,
      "lane-uncommitted-work-kill-suppressed" | "lane-still-writing-kill-suppressed" | "lane-liveness-suspect"
    >,
    lane: FleetManifest["lanes"][number],
    summary: string,
    body: Record<string, unknown>
  ): Promise<void> => {
    const itemId = `${kind}:${lane.laneId}`;
    if (safetyAttentionNoticed.has(itemId)) return;
    safetyAttentionNoticed.add(itemId);
    const at = now();
    await applyEvent({
      kind: "attention-raised",
      at,
      attentionKind: kind,
      subject: lane.laneId,
      laneId: lane.laneId,
      taskId: lane.taskId,
      summary
    });
    recordSafetyCheckpoint(kind, lane, { kind, summary, ...body });
    process.stdout.write(`[serai] ATTENTION ${itemId}: ${summary}\n`);
  };

  /**
   * A clean, read-only lane still has one thing to lose at finish time: the final
   * report it is composing on stdout after `task-complete` turned the task terminal.
   * The dirty-worktree guard never sees it (nothing is uncommitted), so the plain
   * SIGTERM→SIGKILL truncated it. Reuse the same growth predicate the stall lane
   * uses: a lane whose combined log is STILL GROWING is provably alive and is
   * withheld from the terminal kill exactly like a dirty worktree.
   */
  const laneLogCleanupSample = (lane: FleetManifest["lanes"][number]): {
    growing: boolean;
    logBytes?: number;
  } => {
    const logBytes = readLaneLogBytes(lane);
    return {
      growing: fleetLaneLogGrowthVetoesKill({
        logBytes,
        previous: laneLogWatchdog.vetoPrevious(lane, lane.spawnedAt ?? "unspawned"),
        processExited: laneProcessExited(lane)
      }),
      ...(logBytes === undefined ? {} : { logBytes })
    };
  };

  const autonomousCleanupSelection = async (
    lanes: FleetManifest["lanes"],
    allowDirty: boolean
  ): Promise<{
    terminable: FleetManifest["lanes"];
    withheldDirty: FleetManifest["lanes"];
    withheldWriting: FleetManifest["lanes"];
    writingLogBytes: Map<string, number | undefined>;
  }> => {
    // An explicit operator halt outranks both guards: the operator asked for the kill.
    if (allowDirty) {
      return { terminable: lanes, withheldDirty: [], withheldWriting: [], writingLogBytes: new Map() };
    }
    const terminable: FleetManifest["lanes"] = [];
    const withheldDirty: FleetManifest["lanes"] = [];
    const withheldWriting: FleetManifest["lanes"] = [];
    const writingLogBytes = new Map<string, number | undefined>();
    for (const lane of lanes) {
      if (laneWorktreeDirty(lane)) {
        withheldDirty.push(lane);
        await emitLaneSafetyAttention(
          "lane-uncommitted-work-kill-suppressed",
          lane,
          "lane has uncommitted work; kill suppressed",
          { detail: "autonomous conductor cleanup withheld" }
        );
      } else {
        const sample = laneLogCleanupSample(lane);
        if (!sample.growing) {
          terminable.push(lane);
          continue;
        }
        withheldWriting.push(lane);
        writingLogBytes.set(lane.laneId, sample.logBytes);
        await emitLaneSafetyAttention(
          "lane-still-writing-kill-suppressed",
          lane,
          "lane log is still growing; kill suppressed",
          { detail: "autonomous conductor cleanup withheld: final report may still be in flight" }
        );
      }
    }
    return { terminable, withheldDirty, withheldWriting, writingLogBytes };
  };

  /**
   * Settle the fleet's PARENT run at finish time.
   *
   * Every conductor write to the parent run is `status: "running"`, and a fan-out
   * parent is unreachable by the ordinary settlement paths: `reapCandidateForRun`
   * deliberately skips a run with fan-out children (the join owns it), and the join
   * evaluator no-ops unless a `joinPolicy` was declared at launch — which fleet
   * launch does not do by default. The run therefore stayed non-terminal until the
   * async reap janitor happened to sweep it, and session-start kept projecting a
   * finished fleet as still running.
   *
   * `olderThanHours: 0` reaches core's garbage-collection branch — "a fan-out parent
   * whose join never came" — deriving the status its terminal children earned. At
   * conductor finish the fleet is provably done, so there is nothing left to wait for.
   */
  const settleParentRunAtFinish = (): void => {
    const runId = group.parentRunId;
    if (!runId) return;
    const at = now();
    try {
      const dataset = options.store.snapshot();
      const parentRun = (dataset.runs ?? []).find((item) => item.id === runId);
      if (!parentRun) return;
      if (parentRun.status === "succeeded" || parentRun.status === "failed" || parentRun.status === "cancelled") {
        appendEffectResult(paths.journalPath, at, "finish", true, `parent run ${runId} is already ${parentRun.status}`);
        return;
      }
      // Never derive "cancelled" for a parent that simply has no children recorded:
      // a status with no task to earn it is a lie, and the janitor can still age it out.
      if (!(dataset.workflowTasks ?? []).some((task) => task.runId === runId)) {
        appendEffectResult(paths.journalPath, at, "finish", true, `parent run ${runId} settlement skipped: no workflow task to derive a status from`);
        return;
      }
      const settlement = settleWorkflowRunFromTasksOnStore(options.store, {
        workspaceId: group.workspaceId,
        projectId: group.projectId,
        runId,
        actorId: group.actorId,
        surface: group.surface as AgentSurface,
        reason: `fleet conductor finished fan-out ${group.fanOutGroupId}`,
        olderThanHours: 0,
        idempotencyKey: `fleet-conductor:${group.fanOutGroupId}:parent-run-settled`,
        now: at
      });
      appendEffectResult(
        paths.journalPath,
        now(),
        "finish",
        true,
        settlement.settled
          ? `parent run ${runId} settled: ${settlement.status}`
          : `parent run ${runId} not settled: ${settlement.reason ?? "unknown"}`
      );
    } catch (error) {
      // A settlement failure must never block the conductor's terminal outcome:
      // the janitor remains the backstop.
      appendEffectResult(paths.journalPath, now(), "finish", false, `parent run ${runId} settlement failed: ${errMsg(error)}`);
    }
  };

  const journalContainsOperatorHalt = (): boolean =>
    conductorJournalContainsOperatorHalt(readConductorJournalLines(paths.journalPath));

  const persistSettlementProjection = (): void => {
    if (!state || !Object.values(state.lanes).some((lane) => lane.status === "settled")) return;
    // Patch memory and disk independently. A spawn seam may hold newer in-memory
    // process fields than the disk copy; adopting the disk object here would erase
    // them. Both copies receive only the journal-derived settlement fields.
    manifest = projectConductorSettlements(manifest, state);
    mutateFleetManifest(paths.manifestPath, (current) => projectConductorSettlements(current, state!));
  };

  interface FinishCleanupCounts {
    termSignaled: number;
    killSignaled: number;
    survivors: number;
    unknown: number;
    dirty: number;
  }

  interface FinishDrainLane {
    lane: FleetManifest["lanes"][number];
    previousLogBytes?: number;
    quiescentSamples: number;
  }

  interface FinishDrainContext {
    outcome: NonNullable<FleetConductorResult["outcome"]>;
    deadlineAtMs: number;
    lanes: Map<string, FinishDrainLane>;
    counts: FinishCleanupCounts;
  }

  let finishDrainContext: FinishDrainContext | undefined;

  const finishCleanupDetail = (counts: FinishCleanupCounts, writingWithheld: number): string =>
    `lane process cleanup: term=${counts.termSignaled} kill=${counts.killSignaled} ` +
    `survivors=${counts.survivors} unknown=${counts.unknown} dirty-withheld=${counts.dirty} ` +
    `writing-withheld=${writingWithheld}`;

  const finalizeFinishCleanup = async (context: FinishDrainContext): Promise<void> => {
    const pendingCleanup = context.counts.survivors + context.counts.unknown + context.counts.dirty;
    appendEffectResult(
      paths.journalPath,
      now(),
      "finish",
      pendingCleanup === 0,
      finishCleanupDetail(context.counts, 0)
    );
    finishDrainContext = undefined;
    if (pendingCleanup > 0) {
      process.stderr.write(
        `[serai] fleet-conductor cleanup incomplete: ${context.counts.survivors} lane process(es) survived, ` +
        `${context.counts.unknown} have unknown ownership, ${context.counts.dirty} have uncommitted work, ` +
        `and 0 are still writing; terminal outcome withheld\n`
      );
      await options.store.flush?.();
      stop({ interrupted: true, cleanupPendingSurvivors: pendingCleanup });
      return;
    }

    // Parent settlement is deliberately AFTER every owned lane process is gone.
    // A terminal parent while a delegate is still flushing or surviving cleanup is
    // an externally visible lie and was the G064/G107 ordering defect.
    if (ownsForEffect("settle-parent-run-after-cleanup")) settleParentRunAtFinish();
    await options.store.flush?.();
    stop({ outcome: context.outcome });
  };

  const scheduleFinishDrainSample = (delayMs: number): void => {
    clearTimeout(finishDrainTimer);
    finishDrainTimer = setTimeout(() => {
      void runFinishDrainSample().catch((error) => {
        process.stderr.write(`[serai] fleet-conductor finish drain failed: ${errMsg(error)}\n`);
        stop({ interrupted: true, cleanupPendingSurvivors: finishDrainContext?.lanes.size });
      });
    }, Math.max(1, delayMs));
    finishDrainTimer.unref?.();
  };

  const runFinishDrainSample = async (): Promise<void> => {
    const context = finishDrainContext;
    if (!context || stopped || !ownsForEffect("finish-drain-sample")) return;
    const sampledAtMs = nowDate(now).getTime();
    const deadlineReached = sampledAtMs >= context.deadlineAtMs;
    const terminable: FleetManifest["lanes"] = [];
    const collectable: FleetManifest["lanes"] = [];

    for (const [laneId, item] of context.lanes) {
      const inspection = inspectLaneProcess(item.lane);
      if (inspection.state === "dead" || inspection.state === "foreign") {
        collectable.push(item.lane);
        context.lanes.delete(laneId);
        continue;
      }
      if (inspection.state === "unknown") {
        if (deadlineReached) {
          context.counts.unknown += 1;
          context.lanes.delete(laneId);
        }
        continue;
      }
      if (laneWorktreeDirty(item.lane)) {
        if (deadlineReached) {
          context.counts.dirty += 1;
          context.lanes.delete(laneId);
        }
        continue;
      }

      const logBytes = readLaneLogBytes(item.lane);
      const quiescent = logBytes !== undefined && item.previousLogBytes !== undefined
        && logBytes <= item.previousLogBytes;
      item.quiescentSamples = quiescent ? item.quiescentSamples + 1 : 0;
      if (logBytes !== undefined) item.previousLogBytes = logBytes;

      if (deadlineReached) {
        recordSafetyCheckpoint("lane-final-report-drain-deadline", item.lane, {
          detail: "bounded final-report drain expired; terminating owned clean lane process",
          deadlineMs: finishDrainDeadlineMs,
          quiescentSamples: item.quiescentSamples,
          lastLogBytes: item.previousLogBytes
        });
        terminable.push(item.lane);
        collectable.push(item.lane);
        context.lanes.delete(laneId);
      } else if (item.quiescentSamples >= FINISH_DRAIN_QUIESCENT_SAMPLES) {
        terminable.push(item.lane);
        collectable.push(item.lane);
        context.lanes.delete(laneId);
      }
    }

    for (const lane of collectable) await recordLaneMetricsAtReap(lane);
    if (collectable.length > 0) await options.store.flush?.();

    if (terminable.length > 0) {
      const cleanup = terminateLaneProcesses(terminable);
      context.counts.termSignaled += cleanup.termSignaled;
      context.counts.killSignaled += cleanup.killSignaled;
      context.counts.survivors += cleanup.survivors;
    }

    if (context.lanes.size === 0) {
      await finalizeFinishCleanup(context);
      return;
    }

    const remainingMs = Math.max(1, context.deadlineAtMs - nowDate(now).getTime());
    scheduleFinishDrainSample(Math.min(finishDrainPollMs, remainingMs));
  };

  const beginFinishDrain = (
    outcome: NonNullable<FleetConductorResult["outcome"]>,
    lanes: FleetManifest["lanes"],
    writingLogBytes: Map<string, number | undefined>,
    counts: FinishCleanupCounts
  ): void => {
    const startedAtMs = nowDate(now).getTime();
    finishDrainContext = {
      outcome,
      deadlineAtMs: startedAtMs + finishDrainDeadlineMs,
      counts,
      lanes: new Map(lanes.map((lane) => [lane.laneId, {
        lane,
        previousLogBytes: writingLogBytes.get(lane.laneId),
        quiescentSamples: 0
      }]))
    };
    appendEffectResult(
      paths.journalPath,
      now(),
      "finish",
      false,
      finishCleanupDetail(counts, lanes.length)
    );
    process.stderr.write(
      `[serai] fleet-conductor draining ${lanes.length} terminal lane log(s): ` +
      `${FINISH_DRAIN_QUIESCENT_SAMPLES} consecutive quiescent samples required, ` +
      `${finishDrainDeadlineMs}ms hard deadline\n`
    );
    scheduleFinishDrainSample(Math.min(finishDrainPollMs, finishDrainDeadlineMs));
  };

  const terminateLaneEffect = async (laneId: string): Promise<{ safeToProceed: boolean; detail: string }> => {
    const effectAt = now();
    appendEffect(paths.journalPath, effectAt, { kind: "terminate-lane", laneId });
    try {
      const lane = manifest.lanes.find((item) => item.laneId === laneId);
      if (!lane) {
        const detail = "lane process termination skipped: no live process";
        appendEffectResult(paths.journalPath, now(), "terminate-lane", true, detail);
        return { safeToProceed: true, detail };
      }
      const inspection = inspectLaneProcess(lane);
      if (inspection.state === "dead") {
        const detail = `lane process termination skipped: ${inspection.detail}`;
        appendEffectResult(paths.journalPath, now(), "terminate-lane", true, detail);
        return { safeToProceed: true, detail };
      }
      if (inspection.state === "foreign") {
        const detail = `lane process termination skipped: foreign process (${inspection.detail})`;
        appendEffectResult(paths.journalPath, now(), "terminate-lane", true, detail);
        return { safeToProceed: true, detail };
      }
      if (inspection.state === "unknown") {
        const detail = `lane process termination withheld: ownership unknown (${inspection.detail})`;
        appendEffectResult(paths.journalPath, now(), "terminate-lane", false, detail);
        return { safeToProceed: false, detail };
      }
      if (laneWorktreeDirty(lane)) {
        // Signalling a lane mid-edit throws away work that only exists in its
        // worktree (frame-relevance-w0 lane-1 lost 170 uncommitted insertions this
        // way). Downgrade to a warning and let the caller defer: a lane left
        // running is recoverable, deleted work is not.
        const detail = `lane process termination withheld: worktree holds uncommitted work (${lane.worktreePath})`;
        process.stderr.write(`[serai] fleet-conductor ${detail}\n`);
        await emitLaneSafetyAttention(
          "lane-uncommitted-work-kill-suppressed",
          lane,
          "lane has uncommitted work; kill suppressed",
          { detail }
        );
        appendEffectResult(paths.journalPath, now(), "terminate-lane", false, detail);
        return { safeToProceed: false, detail };
      }
      if (!ownsForEffect(`terminate-lane ${laneId}`)) {
        return { safeToProceed: false, detail: "conductor ownership lost before lane termination" };
      }
      const cleanup = terminateLaneProcesses([lane]);
      const detail =
        `lane process termination: term=${cleanup.termSignaled} kill=${cleanup.killSignaled} survivors=${cleanup.survivors}`;
      appendEffectResult(paths.journalPath, now(), "terminate-lane", cleanup.survivors === 0, detail);
      return { safeToProceed: cleanup.survivors === 0, detail };
    } catch (error) {
      const detail = errMsg(error);
      appendEffectResult(paths.journalPath, now(), "terminate-lane", false, detail);
      return { safeToProceed: false, detail };
    }
  };

  /**
   * Returns true only when the entry actually reached the journal. Callers that
   * durably ACK an event elsewhere (halt consumption) must not record the ack
   * when the append was withheld — a lost ownership check silently no-ops here.
   */
  const applyEvent = async (rawEvent: ConductorEvent): Promise<boolean> => {
    if (!state || stopped) return false;
    if (!ownsForEffect(`journal-event ${rawEvent.kind}`)) return false;
    // Journal and state fold the SAME bytes: bound once, here, so a replay can
    // never rebuild a record wider than the line the journal actually holds.
    const records = boundEventsForAtomicAppend(rawEvent);
    // APPEND EVERY RECORD FIRST, with nothing awaited in between. A chunked
    // lane registration is one logical event; interleaving its effects — the
    // start checkpoint does real awaited hub I/O — let a takeover or SIGTERM
    // land after chunk 1 and leave the rest permanently unwritten. Only a hard
    // crash can tear this loop now, and resume reconciles that (see below).
    for (const event of records) appendEvent(paths.journalPath, event);
    const pendingEffects: ConductorEffect[] = [];
    for (const event of records) {
      const reduced = conductorReduce(state, event, options.policy);
      state = reduced.state;
      pendingEffects.push(...reduced.effects);
    }
    try {
      persistSettlementProjection();
    } catch (error) {
      // The journal append already committed. Preserve it as the source of truth
      // and retry the projection on the next event; terminal startup also replays
      // it after a process crash in this exact gap.
      process.stderr.write(
        `[serai] fleet-conductor could not project lane settlement into the manifest (retrying on next event): ${errMsg(error)}\n`
      );
    }
    resolveTerminalWaiters();
    const fullLaneCount = Object.keys(state.lanes).length;
    for (const effect of pendingEffects) {
      // A chunked registration reduces per chunk, so the start receipt would
      // otherwise report the head chunk's lane count as the whole fleet.
      const corrected = records.length > 1 && effect.kind === "record-checkpoint" && typeof effect.body.lanes === "number"
        ? { ...effect, body: { ...effect.body, lanes: fullLaneCount } }
        : effect;
      await executeEffect(corrected);
      if (stopped) break;
    }
    resolveTerminalWaiters();

    return true;
  };
  const terminalTasksById = new Map<UUID, WorkflowTaskRow>();

  const recordLaneMetricsAtReap = async (lane: FleetManifest["lanes"][number]): Promise<void> => {
    const laneState = state?.lanes[lane.laneId];
    if (!lane.taskId || laneState?.laneMetrics || laneState?.status !== "settled") return;
    let task = terminalTasksById.get(lane.taskId as UUID)
      ?? options.store.snapshot().workflowTasks.find((item) => item.id === lane.taskId);
    if (!task || !terminalWorkflowTaskStatus(task)) {
      const point = await options.store.readWorkflowTaskPoint({
        workspaceId: group.workspaceId,
        projectId: group.projectId,
        taskId: lane.taskId as UUID
      });
      task = point.state === "found" && point.value && terminalWorkflowTaskStatus(point.value.task)
        ? point.value.task
        : undefined;
    }
    if (!task) {
      throw new Error(`cannot record reap metrics for ${lane.laneId}: terminal task ${lane.taskId} is unavailable`);
    }
    const existing = readLaneMetrics(task.metadata?.laneMetrics);
    if (existing?.receiptId) {
      await applyEvent({
        kind: "lane-metrics-recorded",
        at: existing.recordedAt,
        laneId: lane.laneId,
        taskId: task.id,
        laneMetrics: existing
      });
      return;
    }

    const recordedAt = now();
    const evidence = collectFleetLaneUsageEvidence(lane);
    const receiptMetrics = {
      usage: evidence.usage,
      source: evidence.source,
      recordedAt
    } satisfies Omit<ConductorLaneMetrics, "receiptId">;
    const receipt = options.store.appendReceipt(createReceipt({
      workspaceId: group.workspaceId,
      projectId: group.projectId,
      actorId: group.actorId,
      toolName: "hub.fleet.lane_reap",
      riskLevel: "write",
      status: "executed",
      completedAt: recordedAt,
      idempotencyKey: `fleet-conductor:${group.fanOutGroupId}:lane-metrics:${lane.laneId}`,
      input: {
        fanOutGroupId: group.fanOutGroupId,
        laneId: lane.laneId,
        taskId: task.id
      },
      metadata: {
        laneId: lane.laneId,
        taskId: task.id,
        laneMetrics: receiptMetrics,
        ...(evidence.usage === "unavailable" ? {} : { usage: evidence.usage })
      }
    }));
    const persistedMetrics = readLaneMetrics(receipt.metadata?.laneMetrics);
    if (!persistedMetrics) {
      throw new Error(`lane metrics receipt ${receipt.id} is missing its normalized usage envelope`);
    }
    const laneMetrics: ConductorLaneMetrics = { ...persistedMetrics, receiptId: receipt.id };
    const enrichedTask: WorkflowTaskRow = {
      ...task,
      updatedAt: recordedAt,
      version: (task.version ?? 1) + 1,
      metadata: { ...(task.metadata ?? {}), laneMetrics }
    };
    options.store.appendWorkflowTask(enrichedTask);
    terminalTasksById.set(task.id, enrichedTask);
    await applyEvent({
      kind: "lane-metrics-recorded",
      at: recordedAt,
      laneId: lane.laneId,
      taskId: task.id,
      laneMetrics
    });
  };

  const recordGateBaselines = async (): Promise<void> => {
    if (!state || stopped || !runBaselineGate) return;
    const plans = new Map<string, { laneIds: string[]; timeoutMinutes: number }>();
    for (const lane of manifest.lanes) {
      if (fleetLaneRoleIsReadOnly(lane.laneRole ?? "") === true) continue;
      if (state.gateBaselines?.[lane.laneId]) continue;
      const rule = options.policy.gates[lane.laneId];
      if (!rule) continue;
      const plan = plans.get(rule.command);
      if (plan) {
        plan.laneIds.push(lane.laneId);
        plan.timeoutMinutes = Math.max(plan.timeoutMinutes, rule.timeoutMinutes ?? 15);
      } else {
        plans.set(rule.command, {
          laneIds: [lane.laneId],
          timeoutMinutes: rule.timeoutMinutes ?? 15
        });
      }
    }
    const baselineCwd = options.gateBaselineCwd ?? options.program?.run.repoRoot ?? fleetMainCheckoutRoot();
    for (const [command, plan] of plans) {
      if (stopped || !state) return;
      const reusable = Object.values(state.gateBaselines ?? {}).find(
        (baseline) => baseline.command === command
      );
      let result: GateCommandResult;
      let recordedAt: string;
      if (reusable) {
        result = {
          exitCode: reusable.exitCode,
          ...(reusable.outputTail ? { outputTail: reusable.outputTail } : {})
        };
        recordedAt = reusable.recordedAt;
      } else {
        try {
          const scheduled = await gateScheduler.run(async () => {
            if (!ownsForEffect(`run-gate-baseline ${plan.laneIds.join(",")}`)) return undefined;
            return await runBaselineGate(command, baselineCwd, plan.timeoutMinutes * 60_000);
          });
          if (!scheduled) return;
          result = scheduled;
          for (const warning of result.warnings ?? []) {
            process.stderr.write(`[serai] fleet-conductor baseline gate warning (${plan.laneIds.join(",")}): ${warning}\n`);
          }
          // The same durable record a lane gate leaves (`run-gate` effect-result, `exitCode=N;
          // warning=...`): stderr alone is gone once the conductor's terminal is. A baseline has no
          // effect of its own, so the detail says which lanes it was run for. Only a baseline that
          // actually warned is journaled; a clean one keeps the journal exactly as before.
          if (result.warnings?.length) {
            appendEffectResult(
              paths.journalPath,
              now(),
              "run-gate",
              true,
              `baseline lanes=${plan.laneIds.join(",")}; exitCode=${result.exitCode}${gateWarningDetail(result)}`
            );
          }
        } catch (error) {
          const outputTail = gateOutputTailFromText(`[baseline gate runner error] ${errMsg(error)}`);
          result = {
            exitCode: 124,
            ...(outputTail ? { outputTail } : {})
          };
        }
        recordedAt = now();
      }
      for (const laneId of plan.laneIds) {
        if (stopped || !state || state.gateBaselines?.[laneId]) continue;
        await applyEvent({
          kind: "gate-baseline-recorded",
          at: recordedAt,
          laneId,
          exitCode: result.exitCode,
          ...(result.exitCode !== 0 && result.outputTail ? { outputTail: result.outputTail } : {})
        });
      }
    }
  };

  const completionEventForTask = (task: WorkflowTaskRow): Extract<ConductorEvent, { kind: "completion" }> | undefined => {
    const runStatus = terminalWorkflowTaskStatus(task);
    if (!runStatus) return undefined;
    const laneMetrics = readLaneMetrics(task.metadata?.laneMetrics);
    return {
      kind: "completion",
      at: task.completedAt ?? task.cancelledAt ?? task.updatedAt ?? now(),
      taskId: task.id,
      runStatus,
      safeResult: task.safeResult,
      resultReceiptId: task.resultReceiptId,
      ...(laneMetrics?.receiptId ? { laneMetrics } : {})
    };
  };

  const reconcileTerminalTasksFromDataset = async (dataset: HubDataset): Promise<void> => {
    if (!state || stopped) return;
    const tasksById = new Map(dataset.workflowTasks.map((task) => [task.id, task]));
    for (const lane of Object.values(state.lanes)) {
      if (stopped) return;
      if (state.seenCompletionTaskIds.includes(lane.taskId)) continue;
      const task = tasksById.get(lane.taskId);
      if (!task) continue;
      const completion = completionEventForTask(task);
      if (completion) await applyEvent(completion);
    }
  };

  type DurableTaskCheck =
    | { state: "terminal"; task: WorkflowTaskRow; runStatus: TerminalWorkflowTaskStatus }
    | { state: "non-terminal" }
    | { state: "unavailable"; reason: string };

  const checkDurableTaskTerminal = async (taskId: UUID): Promise<DurableTaskCheck> => {
    try {
      const result = await options.store.readWorkflowTaskPoint({
        workspaceId: group.workspaceId,
        projectId: group.projectId,
        taskId
      });
      if (result.state !== "found" || !result.value) {
        return {
          state: "unavailable",
          reason: result.failure ?? `task point-read returned ${result.state}`
        };
      }
      const runStatus = terminalWorkflowTaskStatus(result.value.task);
      return runStatus
        ? { state: "terminal", task: result.value.task, runStatus }
        : { state: "non-terminal" };
    } catch (error) {
      return { state: "unavailable", reason: errMsg(error) };
    }
  };

  const recordTerminalStallSkip = async (
    check: Extract<DurableTaskCheck, { state: "terminal" }>,
    attemptedAction: "respawn" | "quarantine"
  ): Promise<void> => {
    await applyEvent({
      kind: "terminal-stall-ignored",
      at: now(),
      taskId: check.task.id,
      runStatus: check.runStatus,
      attemptedAction
    });
    const completion = completionEventForTask(check.task);
    if (completion) await applyEvent(completion);
  };

  /**
   * A lane whose wrapper wrote `.exit` while its hub task is still non-terminal:
   * the process is gone but the work never reported a verdict. Respawning it is
   * wrong (there is nothing to kill and the delegate may have finished its edits
   * without closing the task), so the conductor journals the suspicion instead
   * and lets the orchestrator reconcile — the wrapper-kill recovery class.
   */
  const orphanedCompletionNoticed = new Set<string>();
  const noteOrphanedCompletionSuspect = (
    lane: FleetManifest["lanes"][number],
    detail: { stallKind?: string; reason: string }
  ): void => {
    const exit = readFleetLaneExitStatus(lane);
    const episodeKey = `${lane.laneId}:${lane.spawnedAt ?? "unspawned"}`;
    if (orphanedCompletionNoticed.has(episodeKey)) return;
    orphanedCompletionNoticed.add(episodeKey);
    recordSafetyCheckpoint("orphaned-completion-suspect", lane, {
      kind: "orphaned-completion-suspect",
      reason: detail.reason,
      ...(detail.stallKind ? { stallKind: detail.stallKind } : {}),
      exitStatusPath: exit.path,
      ...(exit.status !== undefined ? { exitStatus: exit.status } : {}),
      ...(exit.raw !== undefined ? { exitStatusRaw: exit.raw } : {}),
      spawnedAt: lane.spawnedAt,
      logBytes: readLaneLogBytes(lane)
    });
    process.stderr.write(
      `[serai] fleet-conductor ${lane.laneId}: lane process exited (${exit.path}) while its hub task is still `
      + "non-terminal; recorded orphaned-completion-suspect instead of respawning a process that already exited\n"
    );
  };

  const applyVerifiedStall = async (event: Extract<ConductorEvent, { kind: "stall" }>): Promise<void> => {
    if (!state || stopped) return;
    const lane = Object.values(state.lanes).find((item) => item.taskId === event.taskId);
    if (!lane || (lane.status !== "spawned" && lane.status !== "delegated")) return;
    // Process-terminal proof is checked BEFORE any log heuristic. A lane that
    // wrote its exit file is not stalled — it is finished, one way or the other.
    const manifestLaneForExit = manifest.lanes.find((item) => item.laneId === lane.laneId);
    if (manifestLaneForExit && laneProcessExited(manifestLaneForExit)) {
      const attempted = lane.respawnCount < options.policy.respawn.maxRespawns ? "respawn" : "quarantine";
      const durable = await checkDurableTaskTerminal(event.taskId);
      if (durable.state === "terminal") {
        // Exit file + terminal task = lane closed. Fold the completion instead of
        // running stall machinery over a lane that is already done.
        await recordTerminalStallSkip(durable, attempted);
        return;
      }
      if (durable.state === "unavailable") {
        process.stderr.write(
          `[serai] fleet-conductor deferred ${attempted} for ${lane.laneId}: lane process exited and the terminal `
          + `task check is unavailable (${durable.reason})\n`
        );
        return;
      }
      noteOrphanedCompletionSuspect(manifestLaneForExit, {
        stallKind: event.stallKind,
        reason: "lane wrapper wrote its exit file while the hub task is non-terminal"
      });
      return;
    }
    // Every stall verdict funnels through here — the hub watch's stalledTasks, the
    // never-checked-in clock and the liveness classifier — so the growth veto sits
    // at the chokepoint instead of on one path a fourth caller could route around.
    // The log watchdog keeps its authority: a lane it calls stalled has no growth
    // to veto with.
    if (laneLogWatchdog.growthVetoesStall(lane.laneId)) {
      if (laneLogWatchdog.noteVetoOnce(lane.laneId)) {
        const manifestLane = manifest.lanes.find((item) => item.laneId === lane.laneId);
        if (manifestLane) {
          recordSafetyCheckpoint("stall-vetoed-by-log-growth", manifestLane, {
            kind: "stall-vetoed-by-log-growth",
            stallKind: event.stallKind,
            stalledSince: event.stalledSince,
            logBytes: readLaneLogBytes(manifestLane)
          });
        }
        process.stderr.write(
          `[serai] fleet-conductor ignored ${event.stallKind} stall for ${lane.laneId}: lane log is still growing\n`
        );
      }
      return;
    }
    const attemptedAction = lane.respawnCount < options.policy.respawn.maxRespawns ? "respawn" : "quarantine";
    const durable = await checkDurableTaskTerminal(event.taskId);
    if (durable.state === "terminal") {
      await recordTerminalStallSkip(durable, attemptedAction);
      return;
    }
    if (durable.state === "unavailable") {
      process.stderr.write(
        `[serai] fleet-conductor deferred ${attemptedAction} for ${lane.laneId}: terminal task check unavailable (${durable.reason})\n`
      );
      return;
    }
    if (attemptedAction === "quarantine") {
      const termination = await terminateLaneEffect(lane.laneId);
      if (!termination.safeToProceed) {
        process.stderr.write(
          `[serai] fleet-conductor deferred quarantine for ${lane.laneId}: live lane termination failed (${termination.detail})\n`
        );
        return;
      }
    }
    await applyEvent(event);
  };

  const applyVerifiedOverrun = async (event: Extract<ConductorEvent, { kind: "lane-overrun" }>): Promise<void> => {
    if (!state || stopped) return;
    const lane = state.lanes[event.laneId];
    if (!lane || lane.taskId !== event.taskId || (lane.status !== "spawned" && lane.status !== "delegated")) return;
    const durable = await checkDurableTaskTerminal(event.taskId);
    if (durable.state === "terminal") {
      await recordTerminalStallSkip(durable, "quarantine");
      return;
    }
    if (durable.state === "unavailable") {
      process.stderr.write(
        `[serai] fleet-conductor deferred runtime quarantine for ${lane.laneId}: terminal task check unavailable (${durable.reason})\n`
      );
      return;
    }
    const termination = await terminateLaneEffect(lane.laneId);
    if (!termination.safeToProceed) {
      process.stderr.write(
        `[serai] fleet-conductor deferred runtime quarantine for ${lane.laneId}: live lane termination failed (${termination.detail})\n`
      );
      return;
    }
    const afterTermination = await checkDurableTaskTerminal(event.taskId);
    if (afterTermination.state === "terminal") {
      await recordTerminalStallSkip(afterTermination, "quarantine");
      return;
    }
    if (afterTermination.state === "unavailable") {
      process.stderr.write(
        `[serai] fleet-conductor deferred runtime quarantine for ${lane.laneId}: post-termination task check unavailable (${afterTermination.reason})\n`
      );
      return;
    }
    await applyEvent(event);
  };

  const consumeControl = async (): Promise<boolean> => {
    if (!state || stopped) return false;
    const control = readConductorControl(paths.controlPath);
    if (!control.halt || control.halt.consumedAt) return false;
    // In-memory ACK for THIS generation. The journal append now leads the
    // control stamp, so a stamp that never lands (already-consumed by a racing
    // pass, request-changed, an unwritable control file) leaves the request
    // open — and consumeControl re-enters from both the 1s control timer and
    // every runCycle with no re-entrancy guard. Without this the journal would
    // grow one halt-requested per second, forever, for a halt already applied.
    // Deliberately not persisted: a NEW generation must re-consume, because a
    // crash before the append is exactly the case that has to be recoverable.
    if (haltRequestedAtAppliedThisGeneration === control.halt.requestedAt) return false;
    const requestedAtMs = Date.parse(control.halt.requestedAt);
    const startedAtMs = Date.parse(lock.startedAt);
    let disposition: ConductorHaltDisposition = "obeyed";
    let ignoredReason: string | undefined;
    if (!Number.isFinite(requestedAtMs)) {
      disposition = "ignored:unparseable";
      ignoredReason = "halt requestedAt is not a finite timestamp";
    } else if (requestedAtMs < startedAtMs - HALT_GRACE_MS && options.resume !== true) {
      // L1-6: the age test only protects a FRESH fleet from an ancient leftover
      // control file. A resume continues the very lineage the operator halted,
      // and an UNCONSUMED halt is by construction one no conductor ever
      // acknowledged — "operator halts, conductor dies, operator resumes 30s
      // later" must not silently drop it just because 30s > the 5s boot grace.
      // Withdrawing a halt is an explicit act: `hub fleet halt --clear`.
      disposition = "ignored:predates-generation";
      ignoredReason = `halt predates this conductor generation by ${startedAtMs - requestedAtMs}ms`;
    }
    if (disposition === "ignored:predates-generation") {
      process.stderr.write(
        `[serai] fleet-conductor DROPPING an unconsumed operator halt requested at ${control.halt.requestedAt} `
        + `(${startedAtMs - requestedAtMs}ms before this generation started) — no conductor ever acknowledged it. `
        + `If the fleet should still stop, reissue: hub fleet halt --manifest ${shellQuote(paths.manifestPath)} --reason ${shellQuote(control.halt.reason)}\n`
      );
    }
    if (!ownsForEffect("halt-consumption")) return false;
    // ORDER IS THE CONTRACT (L1-1). The durable journal append LEADS and the
    // control-file stamp FOLLOWS. Killed in the gap, the control record is left
    // unconsumed over a halt that is already applied: the next generation
    // re-consumes it and the reducer folds a replayed halt-requested
    // idempotently (phase halting -> halting; a finished journal short-circuits).
    // Stamping first was the losing order — a crash there left a record claiming
    // `disposition: "obeyed"` for a halt no journal ever saw, and because a
    // consumed halt is never re-read the fleet resumed forever.
    const applied = disposition === "obeyed"
      ? await applyEvent({ kind: "halt-requested", at: control.halt.requestedAt, reason: control.halt.reason })
      : await applyEvent({
          kind: "halt-ignored",
          at: now(),
          requestedAt: control.halt.requestedAt,
          reason: ignoredReason!,
          disposition
        });
    if (!applied) {
      process.stderr.write(
        `[serai] fleet-conductor could not journal the ${disposition} halt requested at ${control.halt.requestedAt}; `
        + "leaving the control request UNCONSUMED so the next conductor generation delivers it\n"
      );
      return false;
    }
    // The halt is durable now, so this generation must never append it twice.
    haltRequestedAtAppliedThisGeneration = control.halt.requestedAt;
    await options.afterHaltJournaled?.({ disposition });
    const stampResult = stampHaltConsumed(paths.controlPath, {
      requestedAt: control.halt.requestedAt,
      consumedAt: now(),
      consumedBy: {
        pid: lock.pid,
        startedAt: lock.startedAt,
        ...(lock.generation !== undefined ? { generation: lock.generation } : {})
      },
      disposition
    });
    // Each outcome means something different, and only one of them leaves the
    // request genuinely open. Reporting them all as "stays open" told the
    // operator to expect a re-consumption that a consumed record can never get.
    if (stampResult === "already-consumed") {
      process.stderr.write(
        `[serai] fleet-conductor journaled the ${disposition} halt requested at ${control.halt.requestedAt}, `
        + "but another pass had already stamped it consumed; the halt is applied exactly once\n"
      );
    } else if (stampResult === "request-changed") {
      process.stderr.write(
        `[serai] fleet-conductor journaled the ${disposition} halt requested at ${control.halt.requestedAt}, `
        + "but the operator replaced it with a newer request before the stamp; the newer halt is consumed next tick\n"
      );
    } else if (stampResult === "absent") {
      process.stderr.write(
        `[serai] fleet-conductor journaled the ${disposition} halt requested at ${control.halt.requestedAt}, `
        + "but the control file was cleared before the stamp; the halt is already durable in the journal\n"
      );
    }
    return disposition === "obeyed";
  };

  const spawnLaneEvent = async (laneId: string, failureKind: "respawn-failed" | "throw" = "respawn-failed"): Promise<void> => {
    try {
      const persistedManifest = readFleetManifest(paths.manifestPath);
      const reconciledLane = persistedManifest.lanes.find((item) => item.laneId === laneId);
      const inspection = reconciledLane?.status === "spawned"
        ? inspectLaneProcess(reconciledLane)
        : undefined;
      if (reconciledLane?.status === "spawned" && inspection?.state === "owned") {
        manifest = {
          ...manifest,
          updatedAt: persistedManifest.updatedAt,
          lanes: manifest.lanes.map((lane) => lane.laneId === laneId ? reconciledLane : lane)
        };
        await applyEvent({ kind: "lane-spawned", at: reconciledLane.spawnedAt ?? now(), laneId, pid: reconciledLane.pid! });
        return;
      }
      if (inspection?.state === "unknown") {
        const failure = `lane ${laneId} spawn withheld: ownership unknown (${inspection.detail})`;
        if (failureKind === "throw") throw new Error(failure);
        process.stderr.write(`[serai] fleet-conductor ${failure}\n`);
        return;
      }
      if (!ownsForEffect(`spawn-lane ${laneId}`)) return;
      manifest = spawnLane(manifest, laneId);
      const lane = manifest.lanes.find((item) => item.laneId === laneId);
      if (lane?.status !== "spawned" || !lane.pid) {
        const failure = lane?.failure?.message ?? `lane ${laneId} did not return spawned status with a pid`;
        if (failureKind === "throw") throw new Error(failure);
        await applyEvent({ kind: "respawn-failed", at: now(), laneId, error: failure });
        return;
      }
      await applyEvent({ kind: "lane-spawned", at: now(), laneId, pid: lane?.pid });
    } catch (error) {
      if (failureKind === "throw") throw error;
      await applyEvent({ kind: "respawn-failed", at: now(), laneId, error: errMsg(error) });
    }
  };

  const spawnQueuedLanes = async (): Promise<void> => {
    if (!state || stopped || options.program || state.phase !== "running") return;
    let active = activeLocalLaneCount(state);
    const capacity = reevaluateFleetRuntimeCapacity({
      baseline: manifest.resourceBudget,
      resources: sampleResources(),
      activeLocalLanes: active,
      policyMaxConcurrent: options.policy.maxConcurrentLanes,
      state: capacityState
    });
    capacityState = capacity.state;
    const maxConcurrentLanes = capacity.limit;
    if (maxConcurrentLanes < 1) return;
    for (const lane of manifest.lanes) {
      if (active >= maxConcurrentLanes || stopped) return;
      if (!((lane.status === "planned" || lane.status === "delegated") && !lane.pid)) continue;
      await spawnLaneEvent(lane.laneId);
      active = activeLocalLaneCount(state);
      if (!heartbeat()) return;
    }
  };

  // Launch-without-provision rake: a fresh `fleet run` whose lanes were never
  // provisioned spawns straight into worktree-missing and quarantines EVERY lane on
  // a predictable precondition. Refuse (or provision) before the first spawn instead.
  const ensureSpawnableLaneWorktrees = (): void => {
    for (const lane of manifest.lanes) {
      if (!(lane.status === "planned" || lane.status === "delegated")) continue;
      if (lane.pid) {
        const inspection = inspectLaneProcess(lane);
        if (inspection.state === "owned") continue;
        if (inspection.state === "unknown") {
          throw new Error(
            `fleet lane ${lane.laneId} process ownership is unknown (${inspection.detail}); refusing worktree provisioning or spawn`
          );
        }
      }
      if (!laneWorktreeMissing(lane)) continue;
      const remedy = lane.setupCommands[0]
        ? `create it with \`${lane.setupCommands[0]}\`, or re-run \`hub fleet launch --provision\``
        : "re-run `hub fleet launch --provision`";
      if (provisionMissingWorktrees && lane.setupCommands.length > 0) {
        try {
          provisionLaneWorktree(lane);
          const nodeRuntime = lane.nodeRuntime;
          if (nodeRuntime) {
            // Patch only this lane's runtime into the on-disk manifest, under the manifest
            // mutation lock, instead of overwriting it with the in-memory copy.
            manifest = mutateFleetManifest(paths.manifestPath, (current) => ({
              ...current,
              lanes: current.lanes.map((item) => item.laneId === lane.laneId ? { ...item, nodeRuntime } : item)
            }));
          }
        } catch (error) {
          throw new Error(
            `fleet lane ${lane.laneId} worktree missing at ${lane.worktreePath} and auto-provision failed: ${errMsg(error)}. Provision it manually: ${remedy}.`
          );
        }
        if (laneWorktreeMissing(lane)) {
          throw new Error(
            `fleet lane ${lane.laneId} worktree still missing at ${lane.worktreePath} after provisioning. Provision it manually: ${remedy}.`
          );
        }
      } else {
        throw new Error(
          `fleet lane ${lane.laneId} cannot spawn: worktree missing at ${lane.worktreePath}. No silent quarantine on a missing worktree — provision first: ${remedy}.`
        );
      }
    }
  };

  const laneProcessBlocksHalt = (laneState: ConductorLaneState): boolean => {
    const manifestLane = manifest.lanes.find((lane) => lane.laneId === laneState.laneId);
    if (!manifestLane) return false;
    const state = inspectLaneProcess(manifestLane).state;
    return state === "owned" || state === "unknown";
  };

  // Halt-hang rake: `fleet halt` on a fleet whose lanes never spawned (or all died)
  // parks forever in "halting" — the reducer only finishes when every lane is settled
  // or quarantined, but a lane awaiting a hub task that will never settle is neither.
  // When no lane process is live, quarantine the stuck lanes so the halt resolves now.
  const maybeFastHaltFinish = async (): Promise<void> => {
    if (!state || stopped || state.phase !== "halting") return;
    const nonTerminal = Object.values(state.lanes).filter(
      (lane) => lane.status !== "settled" && lane.status !== "quarantined"
    );
    if (nonTerminal.length === 0) return;
    // spawn-pending (respawn in flight) and settling-gate (gate running) carry their
    // own resolution — never preempt an in-flight transition.
    if (nonTerminal.some((lane) => lane.status === "spawn-pending" || lane.status === "settling-gate")) return;
    // Everything left is delegated (never spawned) or spawned-but-dead. With no live
    // process the hub tasks can't settle — quarantine them so "halting" doesn't hang.
    if (nonTerminal.some(laneProcessBlocksHalt)) return;
    for (const laneState of nonTerminal) {
      if (stopped) return;
      await applyEvent({
        kind: "respawn-failed",
        at: now(),
        laneId: laneState.laneId,
        error: "halt requested with no live lane process"
      });
    }
  };

  const waitForLaneTerminal = async (laneId: string): Promise<void> => {
    const status = state?.lanes[laneId]?.status;
    if (status === "settled" || status === "quarantined") return;
    await new Promise<void>((resolve) => {
      const waiters = terminalWaiters.get(laneId) ?? [];
      waiters.push(resolve);
      terminalWaiters.set(laneId, waiters);
      resolveTerminalWaiters();
    });
  };

  const loadProgramModule = async (run: ConductorProgramRun): Promise<FleetProgramModule> => {
    if (options.program?.module) return options.program.module;
    const module = await import(pathToFileURL(run.programPath).href) as Partial<FleetProgramModule> & { default?: unknown };
    if (typeof module.default !== "function") throw new Error(`fleet program ${run.programPath} does not export a default async function`);
    return module as FleetProgramModule;
  };

  const applyProgramLifecycleEventWithRetry = async (event: ConductorEvent): Promise<void> => {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        await applyEvent(event);
        return;
      } catch (error) {
        process.stderr.write(
          `[serai] fleet-program lifecycle event ${event.kind} failed (attempt ${attempt}/3): ${errMsg(error)}\n`
        );
        if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 2_000));
      }
    }
  };

  const startProgramRunner = (run: ConductorProgramRun): void => {
    const cache = buildProgramCallCache(readConductorJournalLines(paths.journalPath));
    for (const warning of cache.warnings) process.stderr.write(`[serai] fleet-program cache warning: ${warning}\n`);
    void (async () => {
      try {
        const module = await loadProgramModule(run);
        const hooks = buildFleetProgramHooks({
          store: options.store,
          group,
          manifestPath: paths.manifestPath,
          run,
          getManifest: () => manifest,
          setManifest: (next) => {
            manifest = next;
          },
          // The host's hook is Promise<void>, so a WITHHELD append has to become
          // a rejection or it reads as a durable write. fleet-program.ts marks
          // `escalationDelivered` on resolution alone: a silently-withheld
          // program-escalated would skip its own retry, leave programDone unset,
          // and make the fleet un-finishable for the takeover generation.
          applyEvent: async (event) => {
            const appended = await applyEvent(event);
            if (!appended) {
              throw new Error(
                `conductor withheld the ${event.kind} journal append (ownership lost or daemon stopping)`
              );
            }
          },
          getState: () => {
            if (!state) throw new Error("fleet program requested state before conductor startup");
            return state;
          },
          snapshot: () => options.store.snapshot(),
          journal: (entry) => {
            // Program calls treat this append as their durable "started" barrier. A
            // silent no-op lets the detached old generation continue into delegation
            // and manifest mutation after a takeover, while the new generation has no
            // call record to reattach to. Reject synchronously so no code after the
            // missing barrier can produce an effect under the old owner.
            assertOwnsForEffect(`program-journal ${entry.kind}`);
            appendBoundedConductorJournalEntry(paths.journalPath, entry);
          },
          now,
          assertOwnershipForEffect: assertOwnsForEffect,
          spawnLane: async (laneId) => spawnLaneEvent(laneId, "throw"),
          waitForLaneTerminal,
          provisionLane: options.provisionLane,
          // The conductor adds no shell executor of ITS own — an ungoverned
          // shell under the daemon environment is a tool surface, and that
          // surface only returns through the governed host-command design.
          //
          // The ownership guard is UNCONDITIONAL, though. Making it conditional
          // on an injection left the real production path — the program host's
          // own defaultRunCommand, reached when nothing is injected — running
          // gate commands with no at-effect-time ownership check at all, which
          // is precisely the case a takeover has to stop. Guard first, then
          // delegate to the injected executor if there is one and to the host's
          // default if there is not.
          runShellCommand: async (
            command: string,
            opts: { cwd?: string; timeoutMs: number }
          ): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
            assertOwnsForEffect("program shell effect");
            return options.runShellCommand
              ? await options.runShellCommand(command, opts)
              : await defaultRunCommand(command, opts);
          }
        });
        const outcome = await runFleetProgram({
          module,
          programPath: run.programPath,
          hooks,
          cache,
          ...(options.program?.args !== undefined ? { args: options.program.args } : {}),
          group: {
            fanOutGroupId: group.fanOutGroupId,
            workspaceId: group.workspaceId,
            ...(group.projectId ? { projectId: group.projectId } : {}),
            actorId: group.actorId
          },
          budget: options.program?.budget ?? {
            recommendedMaxConcurrent: manifest.resourceBudget.recommendedMaxConcurrent,
            profile: manifest.resourceBudget.profile
          },
          repoRoot: run.repoRoot,
          baseCommit: run.baseCommit,
          worktreePathForLane: (laneId) => manifest.lanes.find((item) => item.laneId === laneId)?.worktreePath,
          defaults: {
            ...(run.category ? { category: run.category } : {}),
            ...(run.assignedActor ? { assignedActor: run.assignedActor } : {})
          },
          onLog: (line) => process.stderr.write(`[serai] fleet-program: ${line}\n`),
          ...(manifest.parentRunId ? { parentRunId: manifest.parentRunId } : {})
        });
        process.stderr.write(
          `[serai] fleet-program finished ${run.programPath} (${outcome.outcome}${outcome.escalationReason ? `: ${outcome.escalationReason}` : ""})\n`
        );
        // Belt over the runner's suspenders: the fleet can only finish once the
        // reducer saw the program end — reconcile if any lifecycle write was lost.
        if (!stopped && state?.mode === "program" && state.programDone !== true) {
          await applyProgramLifecycleEventWithRetry(
            outcome.outcome === "escalated"
              ? { kind: "program-escalated", at: now(), reason: outcome.escalationReason ?? "program escalated" }
              : { kind: "program-finished", at: now() }
          );
        }
      } catch (error) {
        if (stopped) return;
        const message = errMsg(error);
        process.stderr.write(`[serai] fleet-program runner failed: ${message}\n`);
        await applyProgramLifecycleEventWithRetry({ kind: "program-escalated", at: now(), reason: message });
      }
    })();
  };

  const executeEffect = async (effect: ConductorEffect): Promise<void> => {
    if (effect.kind === "terminate-lane") {
      await terminateLaneEffect(effect.laneId);
      return;
    }
    const effectAt = now();
    appendEffect(paths.journalPath, effectAt, effect);
    try {
      switch (effect.kind) {
        case "answer-question": {
          if (!ownsForEffect(`answer-question ${effect.messageId}`)) return;
          options.store.answerDelegationQuestion({
            workspaceId: group.workspaceId,
            projectId: group.projectId,
            actorId: group.actorId,
            surface: group.surface as AgentSurface,
            messageId: effect.messageId,
            answer: effect.answer,
            ownerOverride: true,
            reason: "fleet-conductor declared answer table"
          });
          // Durability is proven at flush, not here: the store defers persist
          // failures. answer-posted lands only after the cycle's flush succeeds
          // (drainAnswersAwaitingFlush) so replay never believes a lost answer.
          appendEffectResult(paths.journalPath, now(), effect.kind, true, "awaiting flush");
          answersAwaitingFlush.push({ messageId: effect.messageId });
          break;
        }
        case "respawn-lane": {
          const laneState = state?.lanes[effect.laneId];
          if (!laneState) {
            appendEffectResult(paths.journalPath, now(), effect.kind, false, "lane state missing");
            break;
          }
          const durable = await checkDurableTaskTerminal(laneState.taskId);
          if (durable.state === "terminal") {
            appendEffectResult(paths.journalPath, now(), effect.kind, true, `terminal ${durable.runStatus}; respawn skipped`);
            await recordTerminalStallSkip(durable, "respawn");
            break;
          }
          if (durable.state === "unavailable") {
            appendEffectResult(paths.journalPath, now(), effect.kind, false, `task check unavailable; respawn deferred: ${durable.reason}`);
            await applyEvent({ kind: "respawn-deferred", at: now(), laneId: effect.laneId, reason: durable.reason });
            break;
          }
          const termination = await terminateLaneEffect(effect.laneId);
          if (stopped) return;
          if (!termination.safeToProceed) {
            const failure = `lane process termination failed; respawn suppressed: ${termination.detail}`;
            appendEffectResult(paths.journalPath, now(), effect.kind, false, failure);
            await applyEvent({ kind: "respawn-deferred", at: now(), laneId: effect.laneId, reason: failure });
            break;
          }
          const afterTermination = await checkDurableTaskTerminal(laneState.taskId);
          if (afterTermination.state === "terminal") {
            appendEffectResult(
              paths.journalPath,
              now(),
              effect.kind,
              true,
              `terminal ${afterTermination.runStatus} after termination; respawn skipped`
            );
            await recordTerminalStallSkip(afterTermination, "respawn");
            break;
          }
          if (afterTermination.state === "unavailable") {
            const failure = `post-termination task check unavailable; respawn deferred: ${afterTermination.reason}`;
            appendEffectResult(paths.journalPath, now(), effect.kind, false, failure);
            await applyEvent({ kind: "respawn-deferred", at: now(), laneId: effect.laneId, reason: failure });
            break;
          }
          if (!ownsForEffect(`respawn-lane ${effect.laneId}`)) return;
          manifest = spawnLane(manifest, effect.laneId);
          const lane = manifest.lanes.find((item) => item.laneId === effect.laneId);
          if (lane?.status !== "spawned" || !lane.pid) {
            const failure = lane?.failure?.message ?? `lane ${effect.laneId} did not return spawned status with a pid`;
            appendEffectResult(paths.journalPath, now(), effect.kind, false, failure);
            await applyEvent({ kind: "respawn-failed", at: now(), laneId: effect.laneId, error: failure });
            break;
          }
          appendEffectResult(paths.journalPath, now(), effect.kind, true);
          await applyEvent({ kind: "lane-spawned", at: now(), laneId: effect.laneId, pid: lane?.pid });
          break;
        }
        case "run-gate": {
          const result = await gateScheduler.run(async () => {
            if (!ownsForEffect(`run-gate ${effect.laneId}`)) return undefined;
            await applyEvent({ kind: "gate-started", at: now(), laneId: effect.laneId });
            if (stopped) return undefined;
            const nodeRuntime = manifest.lanes.find((lane) => lane.laneId === effect.laneId)?.nodeRuntime;
            // A lane provisioned before runtimes were recorded keeps the exact legacy call.
            return nodeRuntime
              ? await runLaneGate(effect.command, effect.worktreePath, runGateTimeoutMs(effect), nodeRuntime)
              : await runLaneGate(effect.command, effect.worktreePath, runGateTimeoutMs(effect));
          });
          if (!result || stopped) return;
          appendEffectResult(paths.journalPath, now(), effect.kind, true, `exitCode=${result.exitCode}${gateWarningDetail(result)}`);
          await applyEvent({
            kind: "gate-finished",
            at: now(),
            laneId: effect.laneId,
            exitCode: result.exitCode,
            ...(result.exitCode !== 0 && result.outputTail ? { outputTail: result.outputTail } : {})
          });
          break;
        }
        case "record-checkpoint": {
          try {
            if (group.parentRunId) {
              if (!ownsForEffect("record-checkpoint")) return;
              options.store.recordRunEvent({
                workspaceId: group.workspaceId,
                projectId: group.projectId,
                runId: group.parentRunId,
                actorId: group.actorId,
                surface: group.surface as AgentSurface,
                eventType: "CheckpointWritten",
                status: "running",
                title: effect.summary,
                safePayload: effect.body,
                occurredAt: now(),
                idempotencyKey: `fleet-conductor:${group.fanOutGroupId}:${effect.summary}`
              });
            }
            appendEffectResult(paths.journalPath, now(), effect.kind, true);
          } catch (error) {
            appendEffectResult(paths.journalPath, now(), effect.kind, false, errMsg(error));
          }
          break;
        }
        case "emit-attention":
          appendEffectResult(paths.journalPath, now(), effect.kind, true);
          break;
        case "finish":
          {
            // Required finish-time retry. In the normal path this is an idempotent
            // no-op; after a transient per-lane projection failure it closes the
            // journal-to-manifest gap before the conductor declares completion.
            persistSettlementProjection();
            const unintegrated = effect.outcome === "completed" && state
              ? collectUnintegratedFleetLanes(manifest, state)
              : [];
            if (unintegrated.length > 0) {
              const attentionAt = now();
              const itemId = `completed-but-unintegrated:${group.fanOutGroupId}`;
              const body = {
                kind: "completed-but-unintegrated",
                fanOutGroupId: group.fanOutGroupId,
                lanes: unintegrated
              };
              await applyEvent({
                kind: "attention-raised",
                at: attentionAt,
                attentionKind: "completed-but-unintegrated",
                subject: group.fanOutGroupId,
                summary: `${unintegrated.length} writable lane(s) completed with commits not reachable from origin/main.`
              });
              appendEffect(paths.journalPath, attentionAt, {
                kind: "record-checkpoint",
                summary: "completed-but-unintegrated",
                body
              });
              appendEffectResult(paths.journalPath, attentionAt, "record-checkpoint", true, JSON.stringify(body));
              process.stdout.write([
                `[serai] ATTENTION ${itemId}: ${unintegrated.length} writable lane(s) completed with commits not reachable from origin/main.`,
                ...unintegrated.flatMap((lane) => [
                  `- ${lane.laneId} -> ${lane.commits.join(", ")}`,
                  `  ${lane.commands.rebase}`,
                  `  ${lane.commands.fastForward}`
                ]),
                ""
              ].join("\n"));
            }
            const inspections = manifest.lanes.map((lane) => ({ lane, inspection: inspectLaneProcess(lane) }));
            const unknownOwnership = inspections.filter(({ inspection }) => inspection.state === "unknown");
            const alreadyExited = inspections
              .filter(({ inspection }) => inspection.state === "dead" || inspection.state === "foreign")
              .map(({ lane }) => lane);
            const owned = inspections
              .filter(({ inspection }) => inspection.state === "owned")
              .map(({ lane }) => lane);
            const selected = await autonomousCleanupSelection(owned, journalContainsOperatorHalt());
            if (!ownsForEffect("finish-cleanup")) return;
            const collectable = [...alreadyExited, ...selected.terminable];
            for (const lane of collectable) await recordLaneMetricsAtReap(lane);
            if (collectable.length > 0) await options.store.flush?.();
            const cleanup = terminateLaneProcesses(selected.terminable);
            const counts: FinishCleanupCounts = {
              termSignaled: cleanup.termSignaled,
              killSignaled: cleanup.killSignaled,
              survivors: cleanup.survivors,
              unknown: unknownOwnership.length,
              dirty: selected.withheldDirty.length
            };
            if (selected.withheldWriting.length > 0) {
              beginFinishDrain(effect.outcome, selected.withheldWriting, selected.writingLogBytes, counts);
            } else {
              const pendingCleanup = counts.survivors + counts.unknown + counts.dirty;
              appendEffectResult(
                paths.journalPath,
                now(),
                effect.kind,
                pendingCleanup === 0,
                finishCleanupDetail(counts, 0)
              );
              if (pendingCleanup === 0) {
                // Parent settlement belongs after lane cleanup, never before it.
                if (ownsForEffect("settle-parent-run-after-cleanup")) settleParentRunAtFinish();
                await options.store.flush?.();
                stop({ outcome: effect.outcome });
                return;
              }
              process.stderr.write(
                `[serai] fleet-conductor cleanup incomplete: ${counts.survivors} lane process(es) survived, ` +
                `${counts.unknown} have unknown ownership, ${counts.dirty} have uncommitted work, ` +
                `and 0 are still writing; terminal outcome withheld\n`
              );
              stop({ interrupted: true, cleanupPendingSurvivors: pendingCleanup });
            }
          }
          break;
      }
    } catch (error) {
      appendEffectResult(paths.journalPath, now(), effect.kind, false, errMsg(error));
      if (effect.kind === "answer-question") {
        await applyEvent({ kind: "answer-failed", at: now(), messageId: effect.messageId, error: errMsg(error) });
      } else if (effect.kind === "respawn-lane") {
        await applyEvent({ kind: "respawn-failed", at: now(), laneId: effect.laneId, error: errMsg(error) });
      } else if (effect.kind === "run-gate") {
        const outputTail = gateOutputTailFromText(`[gate runner error] ${errMsg(error)}`);
        await applyEvent({
          kind: "gate-finished",
          at: now(),
          laneId: effect.laneId,
          exitCode: 124,
          ...(outputTail ? { outputTail } : {})
        });
      } else if (effect.kind === "finish") {
        // The terminal journal is durable, but the collect-facing projection is
        // not. Exit interrupted so an explicit resume replays the journal into the
        // manifest instead of leaving a finished in-memory daemon wedged forever.
        stop({ interrupted: true });
      }
    }
  };

  const runCycle = async (): Promise<void> => {
    if (stopped || !state) return;
    if (cycleRunning) {
      rerunRequested = true;
      return;
    }
    cycleRunning = true;
    hubReportedStallsThisCycle = new Set<string>();
    try {
      await consumeControl();
      if (stopped) return;
      await options.refreshForPoll();
      let dataset = options.store.snapshot();
      const continuitySignal = group.parentRunId
        ? computeDelegationWatchSignal(dataset, {
            workspaceId: group.workspaceId,
            projectId: group.projectId,
            actorId: group.actorId,
            runId: group.parentRunId,
            sinceSequence: parentRunSinceSequence,
            now: now()
          })
        : undefined;
      const resyncRequired = continuitySignal?.resyncRequired === true;
      if (resyncRequired) {
        dataset = await rederiveFleetLaneDatasetFromTaskStatus({
          store: options.store,
          dataset,
          workspaceId: group.workspaceId,
          projectId: group.projectId,
          taskIds: manifest.lanes.flatMap((lane) => lane.taskId ? [lane.taskId] : [])
        });
        process.stderr.write(
          `[resync] fleet run ${group.parentRunId}: hydration window broke event continuity; lane state re-derived from task-status\n`
        );
      }
      // Durable task rows are authoritative independently of the watch cursor.
      // A completion can land behind sinceTime or while a realtime nudge is
      // coalesced; every successful refresh must still journal terminal truth.
      await reconcileTerminalTasksFromDataset(dataset);
      if (stopped) return;
      if (continuitySignal?.latestSequence !== undefined) {
        parentRunSinceSequence = continuitySignal.latestSequence;
      }
      const ownedTaskIds = manifestTaskIds(manifest);
      const signal = computeDelegationWatchSignal(dataset, {
        workspaceId: group.workspaceId,
        projectId: group.projectId,
        actorId: group.actorId,
        sinceTime: state.sinceTime,
        checkinTimeoutMinutes: options.policy.checkinTimeoutMinutes,
        silenceTimeoutMinutes: options.policy.silenceTimeoutMinutes,
        now: now()
      });
      // The all-tasks tick carries per-run window integrity alongside the time
      // cursor. A lane run whose bounds PROVE a gap (absent window, suffix
      // starting past cursor+1, or a suffix short of durable lastSequence) has
      // events this snapshot can never show, so its lane state cannot be
      // trusted from the delta. Re-hydrate that run's bounded suffix and
      // re-derive its lanes from authoritative task-status — the same recovery
      // the parent-run cursor already uses, scoped to the runs that proved loss.
      // Bounded: only lane runs, at most one refresh per run per tick.
      // Suppressed runs are skipped: `maxPresentSequence < lastSequence` also
      // fires on routine read skew (the run row and its events are two separate
      // queries with no snapshot isolation between them), so an unthrottled
      // repair would re-fire every single tick on a permanently-"gapped" run.
      const gapRunIds = laneRunIdsRequiringResync(signal.runBounds, manifest)
        .filter((runId) => laneRunResyncAllowedAt(runId) <= Date.parse(now()));
      if (gapRunIds.length > 0) {
        const repaired: UUID[] = [];
        for (const runId of gapRunIds) {
          if (stopped) return;
          // One failing lane run must never starve the tick: pending questions,
          // completions, the answer flush and lane spawning all still have to
          // run. A failed repair is simply not credited, so its backoff holds
          // and the next tick retries it.
          try {
            await options.refreshForPoll({ runId, sinceSequence: signal.runBounds![runId]!.sinceSequence });
            repaired.push(runId);
          } catch (error) {
            process.stderr.write(
              `[serai] fleet-conductor lane-run resync failed for ${runId} (retrying after backoff): ${errMsg(error)}\n`
            );
          }
          noteLaneRunResyncAttempt(runId, repaired.includes(runId));
        }
        const gapTaskIds = manifest.lanes.flatMap(
          (lane) => lane.runId && lane.taskId && repaired.includes(lane.runId) ? [lane.taskId] : []
        );
        if (gapTaskIds.length > 0) {
          try {
            dataset = await rederiveFleetLaneDatasetFromTaskStatus({
              store: options.store,
              dataset: options.store.snapshot(),
              workspaceId: group.workspaceId,
              projectId: group.projectId,
              taskIds: gapTaskIds
            });
            await reconcileTerminalTasksFromDataset(dataset);
          } catch (error) {
            process.stderr.write(
              `[serai] fleet-conductor lane-run re-derivation failed (retrying next tick): ${errMsg(error)}\n`
            );
          }
          if (stopped) return;
        }
      }
      for (const message of signal.pendingQuestions) {
        if (!ownedTaskIds.has(message.taskId)) continue;
        await applyEvent({
          kind: "question",
          at: message.createdAt,
          taskId: message.taskId,
          messageId: message.id,
          body: message.body.trim(),
          options: message.options,
          proposedDefault: message.proposedDefault,
          expiresAt: message.expiresAt
        });
      }
      if (!resyncRequired) {
        for (const completion of signal.completions) {
          if (!ownedTaskIds.has(completion.id)) continue;
          const observedEvent: Extract<ConductorEvent, { kind: "completion" }> = {
            kind: "completion",
            at: completion.completedAt ?? completion.cancelledAt ?? now(),
            taskId: completion.id,
            runStatus: completion.status as TerminalWorkflowTaskStatus,
            safeResult: completion.safeResult,
            resultReceiptId: completion.resultReceiptId
          };
          const terminalTask = dataset.workflowTasks.find((task) => task.id === completion.id);
          const event = terminalTask ? completionEventForTask(terminalTask) ?? observedEvent : observedEvent;
          await applyEvent(event);
        }
        for (const stall of signal.stalledTasks) {
          if (!ownedTaskIds.has(stall.taskId)) continue;
          hubReportedStallsThisCycle.add(stall.taskId);
          await applyVerifiedStall({
            kind: "stall",
            at: now(),
            taskId: stall.taskId,
            stallKind: stall.kind,
            stalledSince: stall.stalledSince
          });
        }
      }
      for (const messageId of openQuestionMessageIds(state)) {
        const message = readDelegationMessageFromDataset(dataset, {
          workspaceId: group.workspaceId,
          projectId: group.projectId,
          messageId,
          now: now()
        });
        if (message && message.status !== "pending") {
          await applyEvent({ kind: "question-resolved", at: message.resolvedAt ?? message.updatedAt ?? now(), messageId });
        }
      }
      if (signal.latestTime && signal.latestTime !== state.sinceTime) {
        await applyEvent({ kind: "cursor-advanced", at: now(), sinceTime: signal.latestTime });
      }
      await options.store.flush?.();
      const confirmed = answersAwaitingFlush;
      answersAwaitingFlush = [];
      for (const pending of confirmed) {
        await applyEvent({ kind: "answer-posted", at: now(), messageId: pending.messageId });
      }
      await spawnQueuedLanes();
      await maybeFastHaltFinish();
    } catch (error) {
      // Transient hub failures (hydration timeouts under fleet load) must not kill
      // the daemon: the poll fallback retries the whole cycle on the next tick.
      process.stderr.write(`[serai] fleet-conductor cycle failed (retrying next tick): ${errMsg(error)}\n`);
      const unconfirmed = answersAwaitingFlush;
      answersAwaitingFlush = [];
      for (const pending of unconfirmed) {
        await applyEvent({ kind: "answer-failed", at: now(), messageId: pending.messageId, error: errMsg(error) });
      }
    } finally {
      heartbeat();
      cycleRunning = false;
      if (rerunRequested && !stopped) {
        rerunRequested = false;
        scheduleCycle(0);
      }
    }
  };

  const runLivenessPass = async (): Promise<void> => {
    if (stopped || !state) return;
    try {
    const dataset: HubDataset = options.store.snapshot();
    const checkIns = latestFleetCheckIns(dataset.runEvents);
    const tasksById = new Map(dataset.workflowTasks.map((task) => [task.id, task]));
    // Every log size this pass reads, written back to the manifest at the end so
    // the NEXT observation (and the next conductor generation) measures a real
    // delta instead of re-reading a spawn-time baseline as growth.
    const sampledLogBytes = new Map<string, { logBytes: number; observedAt: string }>();
    for (const laneState of Object.values(state.lanes)) {
      if (laneState.status !== "spawned") continue;
      const manifestLane = manifest.lanes.find((lane) => lane.laneId === laneState.laneId);
      if (!manifestLane?.taskId) continue;
      const checkedAt = now();
      const spawnedAt = laneState.spawnedAt;
      const task = tasksById.get(manifestLane.taskId);
      const taskStatus = task?.status;
      const terminalTask = taskStatus !== undefined && TERMINAL_WORKFLOW_TASK_STATUSES.has(taskStatus as TerminalWorkflowTaskStatus);
      if (terminalTask) continue;
      const limitMinutes = options.policy.maxLaneMinutes;
      if (spawnedAt !== undefined && limitMinutes !== undefined && hasFleetLaneExceededRuntimeCeiling({
        checkedAt,
        spawnedAt,
        maxLaneMinutes: limitMinutes
      })) {
        if (state.lanes[laneState.laneId]?.status !== "spawned") continue;
        await applyVerifiedOverrun({
          kind: "lane-overrun",
          at: checkedAt,
          taskId: manifestLane.taskId,
          laneId: laneState.laneId,
          spawnedAt,
          limitMinutes
        });
        continue;
      }
      // Sample the log before any silence-derived kill test. The never-checked-in
      // branch below used to `continue` past this block entirely, so a lane writing
      // megabytes was quarantined for hub silence with its own growth never read.
      let logWatchdogStalled = false;
      const processExited = laneProcessExited(manifestLane);
      const logWatchdog = laneLogWatchdog.sampleForLiveness(
        manifestLane,
        laneState.laneId,
        spawnedAt,
        checkedAt,
        processExited,
        laneState.readOnly
      );
      if (logWatchdog.sampled) sampledLogBytes.set(laneState.laneId, logWatchdog.sampled);
      logWatchdogStalled = logWatchdog.stalled;
      const lastHubCheckInAt = checkIns.get(manifestLane.taskId);
      // A hub stall handled earlier in this cycle suppresses duplicate
      // silence-derived actions, but it must not suppress the local observation
      // above or a matured log-watchdog stall below.
      if (logWatchdogStalled) {
        if (state.lanes[laneState.laneId]?.status !== "spawned") continue;
        await applyVerifiedStall({
          kind: "stall",
          at: checkedAt,
          taskId: manifestLane.taskId,
          stallKind: "silent",
          stalledSince: logWatchdog.unchangedSince ?? checkedAt
        });
        continue;
      }
      if (hubReportedStallsThisCycle.has(manifestLane.taskId)) continue;
      // The hub watch treats any delegate-authored run event as contact. A
      // SessionStart/checkpoint can therefore suppress its never-checked-in
      // report even when the delegate never posted a progress/check-in note.
      if (hasFleetLaneMissedInitialCheckIn({
        checkedAt,
        spawnedAt,
        lastHubCheckInAt,
        checkinTimeoutMinutes: options.policy.checkinTimeoutMinutes
      })) {
        if (state.lanes[laneState.laneId]?.status !== "spawned") continue;
        await applyVerifiedStall({
          kind: "stall",
          at: checkedAt,
          taskId: manifestLane.taskId,
          stallKind: "never-checked-in",
          stalledSince: new Date(Date.parse(spawnedAt!) + options.policy.checkinTimeoutMinutes * 60_000).toISOString()
        });
        continue;
      }
      const liveness = classifyFleetLaneLiveness({
        lane: manifestLane,
        nowMs: Date.parse(checkedAt),
        lastHubCheckInAt,
        staleMinutes: options.policy.checkinTimeoutMinutes,
        taskStatus,
        worktreeDirty: laneWorktreeDirty(manifestLane)
      });
      if (liveness.state === "suspect") {
        await emitLaneSafetyAttention(
          "lane-liveness-suspect",
          manifestLane,
          "lane liveness is suspect; autonomous kill suppressed",
          { reason: liveness.reason, logGrowthBytes: liveness.logGrowthBytes, worktreeDirty: liveness.worktreeDirty }
        );
        continue;
      }
      if (!liveness.dead) continue;
      if (state.lanes[laneState.laneId]?.status !== "spawned") continue;
      await applyVerifiedStall({
        kind: "stall",
        at: now(),
        taskId: manifestLane.taskId,
        stallKind: "silent",
        stalledSince: now()
      });
    }
    laneLogWatchdog.persist(sampledLogBytes);
    } catch (error) {
      process.stderr.write(`[serai] fleet-conductor liveness pass failed (retrying next interval): ${errMsg(error)}\n`);
    }
  };

  /**
   * BL-1743 fix 1 — the poll-fallback finish.
   *
   * The finish decision used to depend entirely on completion EVENTS reaching the
   * reducer: the hub watch's completions list, or terminal task rows present in a
   * hydrated snapshot. Both are windowed. On 2026-08-14 the store flapped
   * `backend_unavailable` across the window in which all six lanes settled, the
   * completions never reached the journal, and the conductor watched a finished
   * fleet for 19 hours.
   *
   * This reconcile asks the durable question directly instead: point-read every
   * manifest lane's task. When ALL of them are terminal it folds the authoritative
   * completions into the reducer, which runs the EXISTING finish sequence (gates,
   * finish effect, residual TERM→KILL, pidfile release). Nothing here invents a
   * terminal state: a single non-terminal or unavailable lane aborts the pass.
   */
  let allTerminalReconcileNoticed = false;
  let finishBlockedNoticed: string | undefined;
  // One pass at a time. Against exactly the store this exists to survive — a
  // flapping backend where each point read can take tens of seconds — overlapping
  // ticks would stack N reads per lane and turn the repair into the load.
  let reconcileRunning = false;
  const reconcileFinishFromTaskTerminality = async (): Promise<void> => {
    if (!state || stopped || reconcileRunning) return;
    if (state.phase !== "running" && state.phase !== "halting") return;
    const lanes = manifest.lanes.filter((lane): lane is FleetManifest["lanes"][number] & { taskId: string } =>
      typeof lane.taskId === "string" && lane.taskId.length > 0);
    if (lanes.length === 0) return;
    reconcileRunning = true;
    try {
      await reconcileFinishFromTerminalLanes(lanes);
    } finally {
      reconcileRunning = false;
    }
  };

  const reconcileFinishFromTerminalLanes = async (
    lanes: ReadonlyArray<FleetManifest["lanes"][number] & { taskId: string }>
  ): Promise<void> => {
    if (!state || stopped) return;
    const terminal: Array<{ lane: typeof lanes[number]; check: Extract<DurableTaskCheck, { state: "terminal" }> }> = [];
    const pending: string[] = [];
    for (const lane of lanes) {
      if (stopped || !state) return;
      const check = await checkDurableTaskTerminal(lane.taskId as UUID);
      if (check.state === "terminal") {
        terminal.push({ lane, check });
        continue;
      }
      pending.push(
        check.state === "unavailable"
          ? `${lane.laneId}=unavailable(${check.reason})`
          : `${lane.laneId}=non-terminal`
      );
    }
    if (pending.length > 0) {
      // Not all terminal: nothing to decide. Re-arm the notices so a later
      // all-terminal observation is journaled again instead of being swallowed.
      allTerminalReconcileNoticed = false;
      finishBlockedNoticed = undefined;
      return;
    }
    if (!allTerminalReconcileNoticed) {
      allTerminalReconcileNoticed = true;
      recordGroupCheckpoint(
        "all-tasks-terminal-reconciled",
        {
          kind: "all-tasks-terminal-reconciled",
          detectedBy: "poll-fallback-reconcile",
          lanes: terminal.map(({ lane, check }) => ({
            laneId: lane.laneId,
            taskId: lane.taskId,
            runStatus: check.runStatus
          }))
        },
        String(generation)
      );
      process.stdout.write(
        `[serai] fleet-conductor reconcile: all ${terminal.length} lane task(s) are terminal; driving the finish sequence\n`
      );
    }
    for (const { check } of terminal) {
      if (stopped || !state) return;
      const completion = completionEventForTask(check.task);
      if (completion) await applyEvent(completion);
    }
    if (!state || stopped) return;
    // `outcome` is set exactly when the reducer finished the fleet (phase
    // "finished"); reading it instead of the phase also sidesteps a stale
    // narrowing — `state` was reassigned by every applyEvent above.
    if (state.outcome !== undefined) return;
    // Every task is terminal and the reducer still will not finish: something
    // local is holding the fleet open (an in-flight gate, a program that has not
    // returned). Say so once, loudly, with the blocking lanes named — a silent
    // wait here is exactly the failure this reconcile exists to end.
    const blocking = Object.values(state.lanes)
      .filter((lane) => lane.status !== "settled" && lane.status !== "quarantined")
      .map((lane) => `${lane.laneId}=${lane.status}`)
      .sort();
    const signature = `${state.phase}|${state.mode}|${state.programDone === true}|${blocking.join(",")}`;
    if (finishBlockedNoticed === signature) return;
    finishBlockedNoticed = signature;
    recordGroupCheckpoint(
      "all-tasks-terminal-finish-blocked",
      {
        kind: "all-tasks-terminal-finish-blocked",
        phase: state.phase,
        mode: state.mode,
        ...(state.mode === "program" ? { programDone: state.programDone === true } : {}),
        blockingLanes: blocking
      },
      `${generation}:${signature}`
    );
    process.stderr.write(
      `[serai] fleet-conductor: every lane task is terminal but the fleet cannot finish yet (${
        blocking.length > 0 ? blocking.join(", ") : `phase=${state.phase}`
      })\n`
    );
  };

  /**
   * BL-1743 fix 4 — the absolute runtime ceiling.
   *
   * Nothing bounded conductor runtime before this (kill-switch audit 07-19), so a
   * conductor deceived about lane state simply kept supervising. On expiry: one
   * loud checkpoint naming every non-terminal lane, a journaled halt so the fleet
   * has a terminal disposition, then termination + quarantine of the residue so
   * the existing finish sequence can complete and release the pidfile.
   */
  let runtimeCeilingEnforced = false;
  const enforceConductorRuntimeCeiling = async (): Promise<void> => {
    if (!state || stopped || runtimeCeilingEnforced) return;
    if (state.phase === "finished") return;
    const startedAtMs = Date.parse(lock.startedAt);
    const nowMs = Date.parse(now());
    if (!Number.isFinite(startedAtMs) || !Number.isFinite(nowMs)) return;
    const elapsedMs = nowMs - startedAtMs;
    if (elapsedMs < maxConductorMs) return;
    runtimeCeilingEnforced = true;
    const nonTerminal = Object.values(state.lanes).filter(
      (lane) => lane.status !== "settled" && lane.status !== "quarantined"
    );
    const hours = maxConductorMs / (60 * 60 * 1_000);
    const reason = `conductor max runtime exceeded (${hours}h)`;
    recordGroupCheckpoint(
      "conductor-max-runtime-exceeded",
      {
        kind: "conductor-max-runtime-exceeded",
        maxConductorHours: hours,
        generation,
        startedAt: lock.startedAt,
        elapsedMs,
        nonTerminalLanes: nonTerminal.map((lane) => ({
          laneId: lane.laneId,
          taskId: lane.taskId,
          status: lane.status,
          worktreePath: manifest.lanes.find((item) => item.laneId === lane.laneId)?.worktreePath
        }))
      },
      String(generation)
    );
    process.stderr.write(
      `[serai] fleet-conductor ${reason} after ${elapsedMs}ms; halting with ${nonTerminal.length} non-terminal lane(s)`
      + `${nonTerminal.length > 0 ? `: ${nonTerminal.map((lane) => `${lane.laneId}=${lane.status}`).join(", ")}` : ""}\n`
    );
    await applyEvent({ kind: "halt-requested", at: now(), reason });
    for (const laneState of nonTerminal) {
      if (stopped || !state) return;
      if (state.lanes[laneState.laneId]?.status === "settled") continue;
      if (state.lanes[laneState.laneId]?.status === "quarantined") continue;
      await terminateLaneEffect(laneState.laneId);
      if (stopped || !state) return;
      // The halt phase only finishes over terminal lanes. `respawn-failed` is the
      // existing "this lane cannot continue" quarantine event (the same one the
      // fast-halt path uses); the ceiling reuses it rather than minting a verb.
      await applyEvent({
        kind: "respawn-failed",
        at: now(),
        laneId: laneState.laneId,
        error: reason
      });
    }
  };

  function scheduleCycle(delayMs: number): void {
    if (stopped) return;
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined;
      void runCycle();
    }, Math.max(0, delayMs));
    debounceTimer.unref?.();
  }

  const subscribeRealtime = (): void => {
    if (!realtimeClient) return;
    try {
      channel = realtimeClient
        .channel(`hub:workspace:${group.workspaceId}`, { config: { private: true } })
        .on("broadcast", { event: HUB_SYNC_EVENT }, (message) => {
          const payload = message.payload;
          const table = payload && typeof payload === "object" && !Array.isArray(payload)
            ? (payload as { table?: unknown }).table
            : undefined;
          if (typeof table === "string" && REALTIME_TABLES.has(table)) scheduleCycle(debounceMs);
        })
        .subscribe((status) => {
          if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
            process.stderr.write(`[serai] fleet-conductor realtime ${status}; poll fallback remains active\n`);
          }
        });
    } catch (error) {
      process.stderr.write(`[serai] fleet-conductor realtime subscribe failed: ${errMsg(error)}\n`);
    }
  };

  try {
    // Install before STEP-0: a real baseline gate is already an owned detached process.
    process.on("SIGINT", onInterrupt);
    process.on("SIGTERM", onInterrupt);
    // Startup gate baselines and the first cycle can take minutes. Keep the
    // pidfile fresh throughout those awaits so attend sees a live conductor.
    heartbeatTimer = setInterval(heartbeat, heartbeatMs);
    heartbeatTimer.unref?.();
    if (options.resume) {
      if (startupDecision.kind !== "work-resume") throw new Error(`unexpected resume startup class ${startupDecision.kind}`);
      const resumedState = startupDecision.replay.state!;
      state = resumedState;
      if (!ownsForEffect("journal-generation")) {
        return { interrupted: true, journalPath: paths.journalPath };
      }
      // Fresh generation 1 is already a fact on the meta line. Every resume
      // writes its own identity before reconciliation or program effects, so a
      // later resume advances from durable history instead of reusing 2.
      appendConductorGenerationIdentity(paths.journalPath, generation, lock.startedAt);
      const programRun = !stopped && resumedState.mode === "program"
        ? (options.program?.run ?? readConductorProgramRun(paths.programRunPath))
        : undefined;
      if (!stopped && resumedState.mode === "program" && !programRun) {
        throw new Error(`cannot resume fleet program — missing program run artifact at ${paths.programRunPath}`);
      }
      await recordGateBaselines();
      // Registration can be PARTIAL: a chunked lanes-registered torn by a hard
      // crash mid-append, or any journal written before a lane joined the
      // manifest. lanes-registered is fresh-start-only and the loop below walks
      // journal state, not the manifest, so an unregistered lane would never be
      // registered, never spawn, and maybeFinish would complete the fleet on
      // the subset — silently dropping work. Reconcile against the manifest
      // first; lanes-added is additive and ignores lanes already present.
      const registeredLaneIds = new Set(Object.keys(state.lanes));
      const unregisteredLanes = manifest.lanes.filter(
        (lane) => Boolean(lane.taskId) && !registeredLaneIds.has(lane.laneId)
      );
      if (unregisteredLanes.length > 0 && !stopped) {
        process.stderr.write(
          `[serai] fleet-conductor resume: ${unregisteredLanes.length} manifest lane(s) absent from the journal `
          + `(${unregisteredLanes.map((lane) => lane.laneId).join(", ")}); registering them before driving\n`
        );
        await applyEvent({ kind: "lanes-added", at: now(), lanes: laneSeeds({ ...manifest, lanes: unregisteredLanes }) });
      }
      for (const laneState of Object.values(state?.lanes ?? {})) {
        const lane = manifest.lanes.find((item) => item.laneId === laneState.laneId);
        const manifestShowsUnjournaledSpawn =
          laneState.status === "delegated" && lane?.status === "spawned" && lane.pid !== undefined;
        if (laneState.status !== "spawn-pending" && !manifestShowsUnjournaledSpawn) continue;
        const inspection = lane
          ? inspectLaneProcess(lane)
          : { state: "dead", detail: "lane is absent from the manifest" } satisfies FleetLaneProcessInspection;
        if (inspection.state === "dead" || inspection.state === "foreign") {
          await spawnLaneEvent(laneState.laneId);
        } else if (inspection.state === "owned") {
          // The crash landed between the spawn and its journal line: the process
          // is owned, so reconcile the missing lane-spawned from the proof.
          await applyEvent({
            kind: "lane-spawned",
            at: lane?.spawnedAt ?? laneState.spawnedAt ?? now(),
            laneId: laneState.laneId,
            pid: lane?.pid
          });
        } else {
          await applyEvent({
            kind: "respawn-deferred",
            at: now(),
            laneId: laneState.laneId,
            reason: `lane process ownership is unknown (${inspection.detail})`
          });
        }
        if (!heartbeat()) break;
      }
      if (programRun && !stopped) startProgramRunner(programRun);
    } else {
      if (startupDecision.kind !== "work-fresh") throw new Error(`unexpected fresh startup class ${startupDecision.kind}`);
      // Un-quarantine reset: a prior run's worktree-missing/base-mismatch failures
      // are stored as status:"failed" in the manifest; clear them back to spawnable
      // so this run retries them once their worktree is corrected (spawn preflight
      // re-verifies both conditions before any process starts).
      let worktreeReset: ReturnType<typeof resetRecoverableWorktreeLanes> = {
        manifest,
        reset: []
      };
      if (!ownsForEffect("fresh-start manifest reset")) {
        return { interrupted: true, journalPath: paths.journalPath };
      }
      manifest = mutateFleetManifest(paths.manifestPath, (currentManifest) => {
        worktreeReset = resetRecoverableWorktreeLanes(currentManifest);
        return worktreeReset.manifest;
      });
      if (worktreeReset.reset.length > 0) {
        process.stderr.write(
          `[serai] fleet-conductor reset recoverable worktree failures to spawnable: ${worktreeReset.reset.join(", ")}\n`
        );
      }
      // Provision-or-refuse missing worktrees BEFORE the meta line is written, so a
      // refusal leaves no journal to block a corrected re-run. Program lanes create
      // their worktrees on demand in the runner, so this guard is policy-path only.
      if (!options.program) ensureSpawnableLaneWorktrees();
      state = createInitialConductorState(group);
      if (!ownsForEffect("journal-meta")) {
        return { interrupted: true, journalPath: paths.journalPath };
      }
      appendConductorJournalEntry(paths.journalPath, {
        v: 1,
        kind: "meta",
        at: now(),
        generation,
        group,
        policy: options.policy,
        manifestPath: paths.manifestPath
      });
      // STEP-0: establish the untouched-checkout red set before any local lane
      // process starts. The result is an event, so a crash/resume compares
      // against the same durable baseline rather than silently re-sampling it.
      await recordGateBaselines();
      if (options.program) {
        await applyEvent({ kind: "program-declared", at: now(), programPath: options.program.run.programPath });
      }
      await applyEvent({ kind: "lanes-registered", at: now(), lanes: laneSeeds(manifest) });
      if (options.program) {
        // Program lanes are spawned by the runner, but a manifest can already
        // carry spawned lanes (defensive symmetry with the policy path). Merely
        // reconcile them here; every later signal, respawn, and finish decision
        // still requires a fresh ownership inspection.
        for (const lane of manifest.lanes) {
          if (lane.status === "spawned" && lane.pid) {
            await applyEvent({ kind: "lane-spawned", at: lane.spawnedAt ?? now(), laneId: lane.laneId, pid: lane.pid });
            if (!heartbeat()) break;
          }
        }
        if (!stopped) startProgramRunner(options.program.run);
      } else {
        for (const lane of manifest.lanes) {
          if (lane.status === "spawned" && lane.pid) {
            await applyEvent({ kind: "lane-spawned", at: lane.spawnedAt ?? now(), laneId: lane.laneId, pid: lane.pid });
          }
          if (!heartbeat()) break;
        }
        await spawnQueuedLanes();
      }
      try {
        await options.store.flush?.();
      } catch (error) {
        // Same containment as the cycle: startup flush failure must not abort the
        // daemon — enqueued writes retry on the next cycle's flush.
        process.stderr.write(`[serai] fleet-conductor startup flush failed (retrying next cycle): ${errMsg(error)}\n`);
      }
    }

    if (stopped) {
      await done;
      return {
        ...(finishOutcome ? { outcome: finishOutcome } : {}),
        ...(interrupted ? { interrupted: true } : {}),
        ...(cleanupPendingSurvivors !== undefined ? { cleanupPendingSurvivors } : {}),
        journalPath: paths.journalPath
      };
    }

    subscribeRealtime();
    // Control consumption is a local-fs lane of its own. It must not queue
    // behind a saturated hub refresh, including the initial refresh.
    controlTimer = setInterval(() => {
      void consumeControl().then((consumed) => {
        if (consumed && !stopped) scheduleCycle(0);
      }).catch((error) => {
        process.stderr.write(`[serai] fleet-conductor control poll failed (retrying next interval): ${errMsg(error)}\n`);
      });
    }, controlPollMs);
    controlTimer.unref?.();
    await runCycle();
    if (!stopped) {
      pollTimer = setInterval(() => scheduleCycle(0), pollFallbackMs);
      livenessTimer = setInterval(() => void runLivenessPass(), livenessMs);
      // Own lane, own cadence: the terminality reconcile and the runtime ceiling
      // must not queue behind a saturated hub refresh — a wedged cycle is exactly
      // the state they exist to escape.
      reconcileTimer = setInterval(() => {
        void (async () => {
          await enforceConductorRuntimeCeiling();
          await reconcileFinishFromTaskTerminality();
        })().catch((error) => {
          process.stderr.write(
            `[serai] fleet-conductor finish reconcile failed (retrying next interval): ${errMsg(error)}\n`
          );
        });
      }, finishReconcileMs);
      livenessTimer.unref?.();
      reconcileTimer.unref?.();
    }
    await done;
    return {
      ...(finishOutcome ? { outcome: finishOutcome } : {}),
      ...(interrupted ? { interrupted: true } : {}),
      ...(cleanupPendingSurvivors !== undefined ? { cleanupPendingSurvivors } : {}),
      journalPath: paths.journalPath
    };
  } catch (error) {
    stopped = true;
    await cleanup();
    throw error;
  }
}
