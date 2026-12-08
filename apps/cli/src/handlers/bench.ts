import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, win32 as win32Path } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

import type {
  FrontendBenchmarkRunResult,
  FrontendCacheMode,
  FrontendProfileName,
  FrontendScenarioPayload,
  L2ArmId,
  L2ArmTuningOverrideMetadata,
  L2BatteryDigestVerification,
  L2MeasuredSetup,
  L2RunReport,
  L2RunCellsOptions
} from "@serai/bench";
import {
  buildLatencyReport,
  appendMetricSnapshots,
  applyTuningOverrides,
  backfillRetrievalEmbeddings,
  createReceipt,
  currentLatencyTracer,
  DEFAULT_TUNING,
  DEFAULT_TUNING_VERSION,
  hasSupabaseRuntimeEnv,
  isProcessAlive,
  readDaemonPidRecord,
  sha256,
  type BenchExperimentEventRecord,
  type BenchTraceDecisionKind,
  type HubStore,
  type LatencySpanRecord,
  type MetricSnapshotInput,
  type UUID
} from "@serai/core";
import type { RefreshableHydrationStore } from "@serai/core";
import {
  L2_BENCH_SCOPES,
  ensureL2CellProjects,
  l2BenchActorId,
  l2BenchWorkspaceId,
  l2CellProjectId,
  seedL2Workspace,
  type L2SeedStore
} from "../bench/l2-seed.js";
import { assertL2LiveCellEnv, captureL2RunnerEnv } from "../bench/l2-bootstrap-env.js";
import {
  assertL2ArmTuningSelected,
  loadL2ArmTuningConfig,
  preflightL2ArmTunings,
  resolveBenchRunTuning,
  resolveL2RunTuningStamp
} from "../bench/l2-arm-tuning.js";
import { installL2ScratchHarness } from "../bench/l2-scratch-home.js";
import {
  createCliL2CellBootstrapper,
  findL2BenchSeedMismatches,
  parseL2FrameReportArm,
  readL2WorkspaceHarnessProfiles,
  runL2CellsAfterSeedVerification,
  runL2FrameReport,
  verifyL2BenchSeedContent
} from "../bench/l2-frame-report.js";
import {
  loadL2FrameCorpusIdentity,
  runL2PairedBattery
} from "../bench/l2-paired-battery.js";
import {
  loadL2KnobSweepGrid,
  runL2KnobSweep
} from "../bench/l2-knob-sweep.js";
import {
  assertBenchmarkSuite,
  buildLatencyBenchRunReport,
  captureLatencyBenchScenario,
  codeVersionFromLatencySpans,
  type LatencyBenchScenarioPayload,
  standardLatencyBenchScenarios,
  warmStandardLatencyBenchSuite
} from "../bench/latency.js";
import {
  defaultBenchCorpusDir,
  defaultL2BatteryDir,
  writeComparatorArtifact,
  metricSnapshotInputsFromL2Contrast,
  metricSnapshotInputsFromL2Report,
  buildL2MeasuredSetup,
  codeVersionFromL2ExperimentEvents,
  measuredSetupFromL2ExperimentEvents,
  loadBenchModule,
  loadL2BatteryWithManifestForCli,
  parseL2Arms,
  rebuildL2ArmTuningOverridesFromEvents,
  rebuildL2CellsFromEvents,
  resolveBenchCodeVersion,
  isDefaultBenchCorpusDir,
  resolveL2RunCodeVersion,
  summarizeBenchCounts,
  summarizeBenchOutcomeIds,
  summarizeBenchRows,
  type BenchRunPayload
} from "../bench/run.js";
import { defaultRepoRoot } from "../onboard.js";
import { assertSurface, parseRecordPayload } from "../cli-validators.js";
import { daemonPidfilePath } from "../agent-config.js";

/**
 * Default report location `<repoRoot>/reports/<prefix>-<runId>.json`. The run id is operator input, so it is
 * flattened with the same `[^A-Za-z0-9._-]` -> `_` rule the L2 orchestrator applies to its work root; a
 * separator or `..` segment can no longer move the file out of `reports/`. The run id itself (receipts,
 * experiment events) is left untouched, only the file name is derived from the sanitized form.
 */
export function defaultBenchReportPath(repoRoot: string, prefix: "bench-l2" | "bench-frontend", runId: string): string {
  return resolve(repoRoot, "reports", `${prefix}-${benchRunIdFileSegment(runId)}.json`);
}

/**
 * `mkdtemp` prefix for a run's fresh cell home under `base` (the OS temp directory). The run id is
 * flattened by the same rule as the report file name, so the home is always created directly in `base`.
 */
export function benchCellHomePrefix(base: string, runId: string): string {
  return join(base, `serai-bench-home-${benchRunIdFileSegment(runId)}-`);
}

function benchRunIdFileSegment(runId: string): string {
  return runId.replace(/[^A-Za-z0-9._-]/g, "_");
}

/**
 * Options for the certifying CLI path, independent of library delivery defaults. `bench-l2 run`
 * pins both delivery axes rather than inheriting them: no seed rescue (W-37-9) and the shipping
 * SessionStart render (HUBREV-P1).
 */
export function buildL2RunCellsOptions(input: Omit<L2RunCellsOptions, "seedDelivery" | "capsuleRenderer" | "contextDeliveryModel">): L2RunCellsOptions {
  return { ...input, seedDelivery: "shipping", capsuleRenderer: "shipping", contextDeliveryModel: "session-start-argv" };
}

export interface BenchCommandInput {
  command: string;
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  argv: readonly string[];
  flushRuntimeStore: () => Promise<void>;
  backfillRetrievalEmbeddingsFn?: typeof backfillRetrievalEmbeddings;
  runL2FrameReportFn?: typeof runL2FrameReport;
  runL2KnobSweepFn?: typeof runL2KnobSweep;
  runL2PairedBatteryFn?: typeof runL2PairedBattery;
  requireActorForCommand: (actorId: string, command: string) => string;
  l2Defaults: {
    reps: number;
    concurrency: number;
    agent: {
      model: string;
      reasoningEffort: string;
    };
  };
}

export {
  findL2BenchSeedMismatches,
  runL2CellsAfterSeedVerification,
  verifyL2BenchSeedContent
};

const UUID_TEXT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** `hub bench-traces` row caps. The store enforces its own 1000-row ceiling; this names ours. */
export const BENCH_TRACES_DEFAULT_ROWS = 50;
export const BENCH_TRACES_MAX_ROWS = 500;

const BENCH_TRACE_DECISION_KINDS = [
  "retrieval.rank",
  "frame.compile",
  "hints.skills",
  "hints.tools",
  "hook.decision",
  "context.output"
] as const;

/**
 * `--limit` of the span reports. Same rule as `bench-traces`: a provided value must be a positive
 * number, instead of reaching the store, which reads a negative as zero rows and a non-number as its
 * default page.
 */
function benchSpanReportLimit(command: string, value: unknown, argv: readonly string[], fallback: number): number {
  const provided = argv.some((arg) => arg === "--limit" || arg.startsWith("--limit="));
  if (!provided) return fallback;
  const limit = Number(value);
  if (!Number.isFinite(limit) || limit < 1) throw new Error(`${command} --limit must be a positive integer.`);
  return limit;
}

function assertBenchTraceDecisionKind(value: string): BenchTraceDecisionKind {
  if ((BENCH_TRACE_DECISION_KINDS as readonly string[]).includes(value)) return value as BenchTraceDecisionKind;
  throw new Error(
    `Unknown bench trace decisionKind "${value}". Expected one of: ${BENCH_TRACE_DECISION_KINDS.join(", ")}.`
  );
}

function resolveL2ReplayBatteryDigest(
  events: readonly BenchExperimentEventRecord[],
  localDigest: string
): { batteryDigest: string; verification: L2BatteryDigestVerification; warning?: string } {
  const storedDigests = events.flatMap((event) => {
    const value = event.metadata?.batteryDigest;
    return typeof value === "string" && value.length > 0 ? [value] : [];
  });
  const uniqueStoredDigests = [...new Set(storedDigests)].sort();
  const base = {
    localDigest,
    storedEventCount: storedDigests.length,
    eventCount: events.length
  };

  if (events.length === 0) {
    const note = "digest unverified: run has no stored experiment events";
    return { batteryDigest: localDigest, verification: { ...base, status: "unverified", note }, warning: note };
  }
  if (uniqueStoredDigests.length === 0) {
    const note = "digest unverified: pre-digest run";
    return { batteryDigest: localDigest, verification: { ...base, status: "unverified", note }, warning: note };
  }
  if (uniqueStoredDigests.length > 1) {
    const displayed = uniqueStoredDigests.slice(0, 3).join(", ");
    const suffix = uniqueStoredDigests.length > 3 ? `, +${uniqueStoredDigests.length - 3} more` : "";
    const note = `battery digest mismatch: stored experiment events carry conflicting digests (${displayed}${suffix})`;
    return {
      batteryDigest: "mixed",
      verification: { ...base, status: "mismatch", note, storedDigest: "mixed" },
      warning: note
    };
  }

  const storedDigest = uniqueStoredDigests[0]!;
  if (storedDigests.length !== events.length) {
    const note = `digest unverified: only ${storedDigests.length}/${events.length} stored experiment events carry a battery content digest`;
    return {
      batteryDigest: storedDigest,
      verification: { ...base, status: "unverified", note, storedDigest },
      warning: note
    };
  }
  if (storedDigest !== localDigest) {
    const note = `battery digest mismatch: stored ${storedDigest}; local --battery ${localDigest}`;
    return {
      batteryDigest: storedDigest,
      verification: { ...base, status: "mismatch", note, storedDigest },
      warning: note
    };
  }

  return {
    batteryDigest: storedDigest,
    verification: {
      ...base,
      status: "verified",
      note: "battery digest verified: stored experiment events match local --battery content",
      storedDigest
    }
  };
}

type BenchHomePreserved = {
  pid: number;
  homeDir: string;
  reason: "argv-unreadable";
  /** Why the default reader abstained; absent when an injected `commandForPid` answered. */
  abstained?: ProcessCommandAbstention;
};

type BenchDaemonReapDeps = {
  commandForPid?: (pid: number) => string | undefined;
  isAlive?: (pid: number) => boolean;
  signal?: (pid: number, signal: NodeJS.Signals) => void;
  sleep?: (ms: number) => Promise<void>;
  removeHome?: (homeDir: string) => void;
  /**
   * Called instead of `removeHome` when a live daemon's home is deliberately kept because its argv
   * could not be read (#431). Without this the preservation is a silent, unattributable skip; a
   * caller that must account for the leftover home needs the fact.
   * Defaults to one stderr line naming the home and the pid (never the command line).
   */
  onHomePreserved?: (info: BenchHomePreserved) => void;
  termGraceMs?: number;
  pollMs?: number;
};

export async function proposeEligibleL2Promotion(
  store: HubStore,
  report: L2RunReport
): Promise<L2RunReport> {
  if (!report.promotion?.eligible || report.promotionActuator.status !== "eligible-for-proposal") {
    return report;
  }

  const candidateWorkspaceId = l2BenchWorkspaceId("hub-candidate");
  const incumbentWorkspaceId = l2BenchWorkspaceId("hub-incumbent");
  const candidateOverride = await store.getActiveWorkspaceTuningOverride(candidateWorkspaceId);
  if (!candidateOverride) {
    return {
      ...report,
      promotionActuator: {
        ...report.promotionActuator,
        status: "not-applicable",
        reason: "Candidate evidence passed, but the candidate workspace has no active override to promote."
      }
    };
  }
  const activeCandidateTuningVersion = `${DEFAULT_TUNING_VERSION}+ws.${candidateOverride.revision}`;
  const evidencedCandidateTuningVersion = report.tuningVersions["hub-candidate"];
  if (evidencedCandidateTuningVersion !== activeCandidateTuningVersion) {
    return {
      ...report,
      promotionActuator: {
        ...report.promotionActuator,
        status: "not-applicable",
        reason: `Candidate tuning changed after the run (evidence=${evidencedCandidateTuningVersion ?? "missing"}; active=${activeCandidateTuningVersion}); rerun L2 before proposing.`
      }
    };
  }

  const proposalReason = `L2 promotion ${report.runId} from candidate override ${candidateOverride.id}.`;
  const proposedRows = await store.listWorkspaceTuningOverrides({
    workspaceId: incumbentWorkspaceId,
    status: ["proposed"],
    limit: 100
  });
  const existing = proposedRows.find((row) =>
    row.reason === proposalReason &&
    row.approvalId &&
    sha256(row.values) === sha256(candidateOverride.values));
  const proposal = existing
    ? {
        override: existing,
        approval: { id: existing.approvalId! }
      }
    : await store.proposeWorkspaceTuningOverride({
        workspaceId: incumbentWorkspaceId,
        actorId: l2BenchActorId("hub-incumbent"),
        surface: "codex",
        runId: report.runId,
        values: candidateOverride.values,
        reason: proposalReason
      });

  return {
    ...report,
    promotionActuator: {
      ...report.promotionActuator,
      status: "pending-approval",
      reason: existing
        ? "Reused the existing approval-gated incumbent proposal for this candidate report."
        : "Copied the active candidate override into an incumbent proposal; activation still requires human approval.",
      proposal: {
        workspaceId: incumbentWorkspaceId,
        revisionId: proposal.override.id,
        approvalId: proposal.approval.id
      }
    }
  };
}

/**
 * Why a live process's argv could not be read. `undefined` when it WAS read.
 *
 * POSIX reads it with `ps -p <pid> -o command=`. No `ps` reachable on Windows supports `-o`
 * (#420), so Windows reads it from CIM instead: `Get-CimInstance Win32_Process` is the only
 * built-in that returns a command line there (`tasklist` reports the image name only and `wmic`
 * is absent on Windows 11 24H2+). The contributor measured that read at ~500 ms per call (~1.4 s
 * cold) on Windows 11 / Node 24; the timings are not reproduced by a test. This reader pays it
 * because its one caller, the bench run-home reaper, asks once per run teardown and only when a
 * pidfile pid is alive. The fleet lane inspection is a different reader and still abstains on
 * Windows: there the same read would sit on a per-lane, per-sweep path (#433).
 *
 * `ps-rejected` also covers a pid that exited between the liveness check and this read: `ps -p`
 * exits non-zero for a pid it cannot find. `cim-empty` covers the same race on Windows, and a
 * process whose command line the caller may not read.
 */
export type ProcessCommandAbstention =
  | "ps-unavailable"
  | "ps-rejected"
  | "ps-empty"
  | "cim-unavailable"
  | "cim-rejected"
  | "cim-empty";

type ProcessCommandSpawnResult = { error?: Error; status: number | null; stdout: string };

export interface ProcessCommandReadDeps {
  /** Host platform; defaults to `process.platform`. A seam so the Windows branch is testable anywhere. */
  platform?: NodeJS.Platform;
  run?: (executable: string, args: readonly string[]) => ProcessCommandSpawnResult;
  env?: NodeJS.ProcessEnv;
}

const PROCESS_COMMAND_READ_TIMEOUT_MS = 15_000;

function runProcessCommandReader(executable: string, args: readonly string[]): ProcessCommandSpawnResult {
  const result = spawnSync(executable, [...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
    timeout: PROCESS_COMMAND_READ_TIMEOUT_MS
  });
  return { error: result.error, status: result.status, stdout: typeof result.stdout === "string" ? result.stdout : "" };
}

/** Windows PowerShell by absolute path, so a directory earlier on PATH cannot stand in for it. */
function windowsPowerShellExecutable(env: NodeJS.ProcessEnv): string {
  // A relative value would resolve against the working directory, so only an absolute one is used.
  const systemRoot = [env.SystemRoot, env.SYSTEMROOT]
    .map((value) => value?.trim() ?? "")
    .find((value) => win32Path.isAbsolute(value)) ?? "C:\\Windows";
  return win32Path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

/**
 * The command line travels as base64 of its UTF-8 bytes. PowerShell writes a pipe in the console
 * code page, which would turn a non-ASCII run home into different characters; a command line that
 * is readable but altered would then look like another process's, and the caller would delete the
 * home of a daemon that is still running.
 */
function windowsProcessCommandScript(pid: number): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    `$p = Get-CimInstance -ClassName Win32_Process -Filter 'ProcessId = ${pid}'`,
    "if ($p -and $p.CommandLine) { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$p.CommandLine)) }"
  ].join("; ");
}

function readWindowsProcessCommandLine(
  pid: number,
  run: NonNullable<ProcessCommandReadDeps["run"]>,
  env: NodeJS.ProcessEnv
): { command?: string; abstained?: ProcessCommandAbstention } {
  let result: ProcessCommandSpawnResult;
  try {
    result = run(windowsPowerShellExecutable(env), [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", windowsProcessCommandScript(pid)
    ]);
  } catch {
    return { abstained: "cim-unavailable" };
  }
  if (result.error) return { abstained: "cim-unavailable" };
  if (result.status !== 0) return { abstained: "cim-rejected" };
  const encoded = result.stdout.trim();
  if (!encoded) return { abstained: "cim-empty" };
  // Anything but one clean base64 token is not an answer this reader can vouch for.
  if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return { abstained: "cim-rejected" };
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.toString("base64") !== encoded) return { abstained: "cim-rejected" };
  let command: string;
  try {
    command = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim();
  } catch {
    return { abstained: "cim-rejected" };
  }
  return command ? { command } : { abstained: "cim-empty" };
}

export function readProcessCommandLine(
  pid: number,
  deps: ProcessCommandReadDeps = {}
): { command?: string; abstained?: ProcessCommandAbstention } {
  const windows = (deps.platform ?? process.platform) === "win32";
  // The pid is interpolated into the CIM filter below; only a plain positive integer may get there.
  if (!Number.isSafeInteger(pid) || pid <= 0) return { abstained: windows ? "cim-rejected" : "ps-rejected" };
  const run = deps.run ?? runProcessCommandReader;
  if (windows) return readWindowsProcessCommandLine(pid, run, deps.env ?? process.env);
  let result: ProcessCommandSpawnResult;
  try {
    result = run("ps", ["-p", String(pid), "-o", "command="]);
  } catch {
    return { abstained: "ps-unavailable" };
  }
  if (result.error) return { abstained: "ps-unavailable" };
  if (result.status !== 0) return { abstained: "ps-rejected" };
  const command = result.stdout.trim();
  return command ? { command } : { abstained: "ps-empty" };
}

function reportPreservedBenchHome(info: BenchHomePreserved): void {
  process.stderr.write(
    `bench: kept run home ${info.homeDir}: sync daemon pid ${info.pid} is alive and its command line `
    + `could not be read (${info.abstained ?? "unreadable"}). Remove the directory once that process has exited.\n`
  );
}

/** Whether a command line is a `sync-daemon` whose home is `homeDir`; shared with `hub doctor --reap`. */
export function isOwnedBenchDaemonCommand(command: string | undefined, homeDir: string): boolean {
  if (!command) return false;
  // ps exposes a command string rather than argv. Accept only complete, unambiguous tokens;
  // a home appearing in another argument (or as a prefix) is never an ownership witness.
  const tokens: string[] = [];
  let current = "";
  let tokenStarted = false;
  let quote: "'" | '"' | undefined;
  for (const character of command.trim()) {
    if (quote) {
      if (character === quote) quote = undefined;
      else current += character;
    } else if (character === "'" || character === '"') {
      quote = character;
      tokenStarted = true;
    } else if (/\s/.test(character)) {
      if (tokenStarted) tokens.push(current);
      current = "";
      tokenStarted = false;
    } else {
      current += character;
      tokenStarted = true;
    }
  }
  if (quote) return false;
  if (tokenStarted) tokens.push(current);
  if (!tokens.includes("sync-daemon")) return false;
  const homes: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const argument = tokens[index]!;
    if (argument === "--homeDir") homes.push(tokens[++index] ?? "");
    else if (argument.startsWith("--homeDir=")) homes.push(argument.slice("--homeDir=".length));
  }
  if (homes.length !== 1) return false;
  const commandHome = homes[0]!;
  if (!isAbsolute(commandHome) || !isAbsolute(homeDir)) return false;
  // Canonical equality preserves /tmp versus /private/tmp and explicit directory aliases.
  try {
    return realpathSync(commandHome) === realpathSync(homeDir);
  } catch {
    return false;
  }
}

async function waitForProcessExit(
  pid: number,
  isAlive: (pid: number) => boolean,
  sleep: (ms: number) => Promise<void>,
  graceMs: number,
  pollMs: number
): Promise<boolean> {
  const attempts = Math.max(1, Math.ceil(graceMs / pollMs));
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (!isAlive(pid)) return true;
    await sleep(pollMs);
  }
  return !isAlive(pid);
}

/** Reap only the daemon whose pidfile and command line both identify this bench run home. */
export async function reapBenchDaemonHome(homeDir: string, deps: BenchDaemonReapDeps = {}): Promise<void> {
  const isAlive = deps.isAlive ?? isProcessAlive;
  const signal = deps.signal ?? ((pid, sig) => process.kill(pid, sig));
  const sleep = deps.sleep ?? (async (ms) => await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, ms)));
  const removeHome = deps.removeHome ?? ((path) => rmSync(path, { recursive: true, force: true }));
  const pollMs = deps.pollMs ?? 50;
  const termGraceMs = deps.termGraceMs ?? 2_000;
  // A live process this reaper could not prove it owns may still be running out of this directory,
  // so the home must outlive this call. Deleting it is the one outcome the ownership fence exists
  // to prevent, and the fence's own refusal must not be undone by the cleanup that follows it.
  let daemonStillRunning = false;
  try {
    const record = readDaemonPidRecord(daemonPidfilePath(homeDir));
    if (!record || !isAlive(record.pid)) return;
    const read = deps.commandForPid ? { command: deps.commandForPid(record.pid) } : readProcessCommandLine(record.pid);
    const command = read.command;
    if (!command) {
      // An unreadable command line is also what a pid that exited during the read looks like
      // (`ps-rejected`, `cim-empty`). A dead daemon holds nothing, so that home is removed.
      if (!isAlive(record.pid)) return;
      (deps.onHomePreserved ?? reportPreservedBenchHome)({
        pid: record.pid,
        homeDir,
        reason: "argv-unreadable",
        ...("abstained" in read && read.abstained ? { abstained: read.abstained } : {})
      });
      // Unreadable is not disproved: the read can fail for a daemon that is alive and ours (no
      // reader on this host, a failed or timed-out query, a withheld command line). Its home may
      // still be its home, so keep it -- deleting it is the outcome the fence prevents.
      daemonStillRunning = true;
      return;
    }
    // Readable and it does not name this run: the pid was reused, so the home is this run's own
    // garbage and still gets cleaned.
    if (!isOwnedBenchDaemonCommand(command, homeDir)) return;
    signal(record.pid, "SIGTERM");
    if (await waitForProcessExit(record.pid, isAlive, sleep, termGraceMs, pollMs)) return;
    signal(record.pid, "SIGKILL");
    if (!(await waitForProcessExit(record.pid, isAlive, sleep, termGraceMs, pollMs))) {
      // Survived SIGKILL: it is still running, so its home is still its home.
      daemonStillRunning = true;
      throw new Error(`Bench sync daemon ${record.pid} did not exit after SIGKILL.`);
    }
  } finally {
    if (!daemonStillRunning) removeHome(homeDir);
  }
}

export async function withBenchDaemonHome<T>(
  homeDir: string,
  run: () => Promise<T>,
  deps: BenchDaemonReapDeps = {}
): Promise<T> {
  try {
    return await run();
  } finally {
    await reapBenchDaemonHome(homeDir, deps);
  }
}

function benchRunMetadata(runId: string): { runId?: string; runLabel?: string } {
  return UUID_TEXT_RE.test(runId) ? { runId } : { runLabel: runId };
}

function appendMissingL2MetricSnapshots(
  runtimeStore: HubStore,
  scope: { workspaceId: UUID; projectId?: UUID },
  runId: string,
  metricInputs: readonly MetricSnapshotInput[]
) {
  const existingMetricKeys = new Set(
    runtimeStore.snapshot().metricSnapshots
      .filter((snapshot) => snapshot.runRef === runId)
      .map((snapshot) => JSON.stringify([snapshot.metricKey, snapshot.dims]))
  );
  return appendMetricSnapshots(
    runtimeStore,
    scope,
    metricInputs.filter((row) => !existingMetricKeys.has(JSON.stringify([row.metricKey, row.dims ?? {}])))
  );
}

function parseFrontendWebMode(value: unknown): "dev" | "build" {
  const raw = String(value ?? "dev").trim();
  if (raw === "dev" || raw === "build") return raw;
  throw new Error("frontend --webMode must be 'dev' or 'build'.");
}

function parseFrontendCacheModes(value: unknown): FrontendCacheMode[] {
  const raw = String(value ?? "cold,warm").trim();
  if (raw === "cold-only") return ["cold"];
  if (raw === "warm-only") return ["warm"];
  const modes = raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const parsed = modes.map((mode) => {
    if (mode === "cold" || mode === "warm") return mode;
    throw new Error("frontend --cacheMode must contain only cold and/or warm.");
  });
  return parsed.length > 0 ? parsed : ["cold", "warm"];
}

function parseFrontendViewport(value: unknown): { width: number; height: number } {
  const raw = String(value ?? "1440x1000").trim();
  const match = /^(\d{3,5})x(\d{3,5})$/.exec(raw);
  if (!match) throw new Error("frontend --viewport must use WIDTHxHEIGHT, e.g. 1440x1000.");
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 320 || height < 320) {
    throw new Error("frontend --viewport dimensions must be finite and at least 320.");
  }
  return { width, height };
}

function parseFrontendProfiles(value: unknown): FrontendProfileName[] | undefined {
  if (value === undefined || value === null) return undefined;
  const allowed: FrontendProfileName[] = ["desktop", "mobile", "reduced-motion", "throttled"];
  const raw = String(value).trim();
  const requested = raw === "all" ? allowed : raw.split(",").map((item) => item.trim()).filter(Boolean);
  const profiles = requested.map((profile) => {
    if ((allowed as string[]).includes(profile)) return profile as FrontendProfileName;
    throw new Error("frontend --profiles must contain desktop, mobile, reduced-motion, throttled, or all.");
  });
  return profiles.length > 0 ? [...new Set(profiles)] : undefined;
}

function frontendOutputPayload(result: FrontendBenchmarkRunResult): Omit<FrontendBenchmarkRunResult, "spans"> {
  const { spans: _spans, ...payload } = result;
  return payload;
}

export async function handleBenchCommand(input: BenchCommandInput): Promise<unknown> {
  const {
    command,
    flags,
    runtimeStore,
    workspaceId,
    projectId,
    actorId,
    argv,
    flushRuntimeStore,
    backfillRetrievalEmbeddingsFn = backfillRetrievalEmbeddings,
    runL2FrameReportFn = runL2FrameReport,
    runL2KnobSweepFn = runL2KnobSweep,
    runL2PairedBatteryFn = runL2PairedBattery,
    requireActorForCommand
  } = input;
  const CLI_L2_DEFAULT_REPS = input.l2Defaults.reps;
  const CLI_L2_DEFAULT_CONCURRENCY = input.l2Defaults.concurrency;
  const CLI_L2_DEFAULT_AGENT = input.l2Defaults.agent;

  if (command === "bench-run") {
    const {
      BENCH_PUBLIC_CORPUS_AGGREGATE_FLOOR,
      createL0CycleComparator,
      cycleComparatorExitCode,
      loadCorpusDir,
      resolveCandidateDescriptor,
      runCorpus,
      runCorpusPair,
      runRegisteredL0Contrasts,
      withL0DiagnosticContrasts
    } = await loadBenchModule();
    const startedAt = new Date();
    const scoredAt = startedAt.toISOString();
    const corpusDir = resolve(flags.corpus ? String(flags.corpus) : defaultBenchCorpusDir());
    const corpusExists = existsSync(corpusDir);
    if (!corpusExists && !flags.candidateOverride) throw new Error(`Corpus dir not found: ${corpusDir}`);
    const scenarios = corpusExists ? loadCorpusDir(corpusDir) : [];
    // Existing registered subsystem probes accompany the public run. A custom corpus remains
    // explicitly partial; its own scalar/comparator contract is unchanged.
    const registeredContrasts = isDefaultBenchCorpusDir(corpusDir) ? await runRegisteredL0Contrasts(defaultRepoRoot()) : undefined;
    if (flags.candidateOverride) {
      const overrideValues = parseRecordPayload(flags.candidateOverride, "--candidateOverride");
      if (!overrideValues) throw new Error("--candidateOverride must be a JSON object.");
      const candidateTuning = applyTuningOverrides(DEFAULT_TUNING, overrideValues, 0);
      const candidateDescriptor = resolveCandidateDescriptor({
        tuningVersion: candidateTuning.tuningVersion,
        overrideValues,
        codeVersion: resolveBenchCodeVersion(defaultRepoRoot())
      });
      const pair = runCorpusPair(scenarios, { candidateTuning, candidateDescriptor });
      if (registeredContrasts) for (const arm of [pair.incumbent, pair.candidate]) {
        if (arm.diagnosticCoverage) arm.diagnosticCoverage = withL0DiagnosticContrasts(arm.diagnosticCoverage, registeredContrasts.report, registeredContrasts.scenarioContracts);
      }
      const diagnosticCoverage = pair.candidate.diagnosticCoverage;
      const cycleId = flags.cycleId
        ? String(flags.cycleId)
        : `standalone-${pair.candidateHash.slice(0, 12)}`;
      const comparator = createL0CycleComparator({
        cycleId,
        manifestHash: candidateDescriptor.overrideHash,
        pair
      });
      if (flags.out && !flags.cycleId) {
        throw new Error("--cycleId is required with --out in bench-run candidate comparator mode.");
      }
      const comparatorArtifact = flags.out
        ? writeComparatorArtifact(String(flags.out), comparator)
        : undefined;
      const rows = summarizeBenchRows(pair.candidate);
      const counts = summarizeBenchCounts(pair.candidate);
      // Same meaning as the corpus path: a pinned shortfall the candidate leaves open is not a
      // failure, and a candidate arm reports known-gap breaches without enforcing them.
      const { failedScenarioIds, expectedShortfallIds, knownGapBreachIds } = summarizeBenchOutcomeIds(pair.candidate);
      const receipt = runtimeStore.appendReceipt(createReceipt({
        workspaceId,
        projectId,
        actorId,
        sessionId: flags.session ? String(flags.session) : undefined,
        toolName: "hub_bench_run",
        riskLevel: "read",
        status: "executed",
        input: { corpusDir, candidateHash: pair.candidateHash },
        outputHash: sha256({ candidateHash: pair.candidateHash, delta: pair.delta, byteStable: pair.byteStable, diagnosticCoverage }),
        metadata: {
          corpusDir,
          scenarioCount: scenarios.length,
          candidateHash: pair.candidateHash,
          compositeDelta: pair.delta.compositeDelta,
          diagnosticCoverageStatus: diagnosticCoverage?.admission.status ?? "INCOMPLETE",
          diagnosticEvidenceSha256: diagnosticCoverage?.evidenceSha256 ?? null,
          diagnosticClaims: diagnosticCoverage?.admission ?? null,
          failedScenarioIds,
          expectedShortfallIds,
          knownGapBreachIds
        }
      }));
      process.exitCode = cycleComparatorExitCode(comparator.verdict);
      return {
        ...pair,
        diagnosticCoverage,
        comparator,
        ...(comparatorArtifact ? { comparatorArtifact } : {}),
        results: pair.candidate.results,
        composite: pair.candidate.composite,
        passed: pair.candidate.passed,
        knownGapCount: pair.candidate.knownGapCount,
        scoredAt: pair.candidate.scoredAt,
        codeVersion: pair.candidate.codeVersion,
        rows,
        counts,
        corpusDir,
        receipt,
        determinism: {
          scoredAt: pair.candidate.scoredAt,
          coreClock: "scenario.dataset.nowIso",
          note: "incumbent and candidate primary corpus run twice against one frozen corpus; byteStable records equality of their artifact hashes; shared fixed-registry contrasts execute once and enrich both identical copies"
        }
      };
    }
    // The public corpus declares an aggregate floor (the frozen SystemEval l0_composite floor,
    // whose harness is bench-run): its run is red below it even when every scenario clears its
    // own minScore. Other corpora declare none.
    const aggregateFloor = isDefaultBenchCorpusDir(corpusDir) ? BENCH_PUBLIC_CORPUS_AGGREGATE_FLOOR : undefined;
    const result = runCorpus(scenarios, { scoredAt, ...(aggregateFloor === undefined ? {} : { aggregateFloor }) });
    if (registeredContrasts && result.diagnosticCoverage) result.diagnosticCoverage = withL0DiagnosticContrasts(result.diagnosticCoverage, registeredContrasts.report, registeredContrasts.scenarioContracts);
    const rows = summarizeBenchRows(result);
    const counts = summarizeBenchCounts(result);
    const { failedScenarioIds, expectedShortfallIds, knownGapBreachIds } = summarizeBenchOutcomeIds(result);
    const receipt = runtimeStore.appendReceipt(createReceipt({
      workspaceId,
      projectId,
      actorId,
      sessionId: flags.session ? String(flags.session) : undefined,
      toolName: "hub_bench_run",
      riskLevel: "read",
      status: "executed",
      input: { corpusDir },
      outputHash: sha256({ composite: result.composite, counts, failedScenarioIds, diagnosticCoverage: result.diagnosticCoverage }),
      metadata: {
        corpusDir,
        scenarioCount: scenarios.length,
        composite: result.composite,
        status: result.status,
        scoredScenarioCount: result.scoredScenarioCount,
        knownGapCount: result.knownGapCount,
        expectedShortfallCount: result.knownGaps.expectedShortfallCount,
        aggregateFloorMet: result.aggregateFloor?.met ?? null,
        diagnosticCoverageStatus: result.diagnosticCoverage?.admission.status ?? "INCOMPLETE",
        failedScenarioIds,
        expectedShortfallIds,
        knownGapBreachIds
      }
    }));
    // A corpus that scored nothing (empty, or every scenario a known gap) must not exit 0:
    // it measured nothing. Reuses the comparator lane's insufficient-data code (W-37-1).
    process.exitCode = result.status === "INSUFFICIENT_COVERAGE"
      ? cycleComparatorExitCode("insufficient-data")
      : !result.passed || result.diagnosticCoverage?.admission.status === "FAIL" ? 1
        : registeredContrasts && result.diagnosticCoverage?.admission.status !== "COMPLETE" ? cycleComparatorExitCode("insufficient-data") : 0;
    return {
      ...result,
      rows,
      counts,
      corpusDir,
      receipt,
      determinism: {
        scoredAt,
        coreClock: "scenario.dataset.nowIso",
        note: "each corpus scenario freezes Date.now() and no-arg new Date() to its dataset.nowIso while building and rebuilding frames"
      }
    } satisfies BenchRunPayload;
  }

  if (command === "bench-l2") {
    return {
      commands: [
        "bench-l2 seed",
        "bench-l2 run",
        "bench-l2 report",
        "bench-l2 promotion-record",
        "bench-l2 frame-report",
        "bench-l2 knob-sweep",
        "bench-l2 paired-battery"
      ],
      defaults: {
        dryRun: true,
        arms: "off,incumbent",
        reps: CLI_L2_DEFAULT_REPS,
        concurrency: CLI_L2_DEFAULT_CONCURRENCY,
        model: CLI_L2_DEFAULT_AGENT.model,
        reasoningEffort: CLI_L2_DEFAULT_AGENT.reasoningEffort
      }
    };
  }

  if (command === "bench-l2:promotion-record" || command === "bench-l2-promotion-record") {
    if (!flags.file) throw new Error("bench-l2 promotion-record requires --file with the joined evidence input JSON.");
    const inputPath = resolve(defaultRepoRoot(), String(flags.file));
    const parsed = JSON.parse(readFileSync(inputPath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
      !("l2Report" in parsed) || !parsed.l2Report || typeof parsed.l2Report !== "object" || Array.isArray(parsed.l2Report)) {
      throw new Error("bench-l2 promotion-record input must be an object with an l2Report object.");
    }
    const { buildPromotionRecord } = await loadBenchModule();
    const record = buildPromotionRecord(parsed as Parameters<typeof buildPromotionRecord>[0]);
    const reportPath = flags.reportPath ? resolve(defaultRepoRoot(), String(flags.reportPath)) : undefined;
    if (reportPath) {
      mkdirSync(dirname(reportPath), { recursive: true });
      writeFileSync(reportPath, `${JSON.stringify(record, null, 2)}\n`, "utf8");
    }
    return {
      kind: "bench-l2-promotion-record",
      inputPath,
      reportPath,
      record
    };
  }

  if (command === "bench-l2:knob-sweep" || command === "bench-l2-knob-sweep") {
    const repoRoot = defaultRepoRoot();
    const batteryDir = resolve(flags.battery ? String(flags.battery) : defaultL2BatteryDir());
    if (!flags.file) throw new Error("bench-l2 knob-sweep requires --file with a declared knob grid.");
    const grid = loadL2KnobSweepGrid(String(flags.file), repoRoot);
    const seed = Number(flags.seed);
    const corpus = await loadL2FrameCorpusIdentity(batteryDir);
    if (!flags.live) {
      return {
        mode: "dry-run",
        live: false,
        batteryDir,
        battery: {
          version: corpus.version,
          corpusHash: corpus.corpusHash,
          taskCount: corpus.taskIds.length
        },
        seed,
        gridHash: grid.gridHash,
        points: grid.points
      };
    }
    const missingActivations = grid.points
      .filter((point) => !point.activation)
      .map((point) => point.overrideHash);
    if (missingActivations.length > 0) {
      throw new Error(
        `bench-l2 knob-sweep live run requires pre-approved activations for every override hash: ${missingActivations.join(", ")}`
      );
    }
    const tuningActorId = requireActorForCommand(actorId, command);
    const tuningWorkspaceId = l2BenchWorkspaceId("hub-candidate");
    const expectedTuningActorId = l2BenchActorId("hub-candidate");
    if (workspaceId !== tuningWorkspaceId || tuningActorId !== expectedTuningActorId) {
      throw new Error(
        `bench-l2 knob-sweep live activation requires the seeded candidate scope `
        + `(workspace ${tuningWorkspaceId}, actor ${expectedTuningActorId}).`
      );
    }
    const surface = assertSurface(String(flags.surface));
    const outPath = flags.out ? resolve(repoRoot, String(flags.out)) : undefined;
    const frameHomeDir = join(tmpdir(), `serai-bench-frame-sweep-home-${process.pid}-${Date.now()}`);
    mkdirSync(frameHomeDir, { recursive: true });
    return await withBenchDaemonHome(frameHomeDir, async () =>
      await runL2KnobSweepFn({
        runtimeStore,
        flushRuntimeStore,
        batteryDir,
        surface,
        repoRoot,
        cliEntry: resolve(repoRoot, "apps", "cli", "src", "index.ts"),
        homeDir: frameHomeDir,
        grid,
        seed,
        outPath,
        concurrency: Number(flags.concurrency),
        loadCorpusIdentity: async () => corpus,
        activatePoint: async (point) => {
          const activation = point.activation!;
          await runtimeStore.activateWorkspaceTuningOverride({
            workspaceId: tuningWorkspaceId,
            actorId: tuningActorId,
            revisionId: activation.revisionId,
            approvalId: activation.approvalId,
            sessionId: point.pointId
          });
          await flushRuntimeStore();
        }
      })
    );
  }

  if (command === "bench-l2:paired-battery" || command === "bench-l2-paired-battery") {
    const repoRoot = defaultRepoRoot();
    if (!flags.baselineReport || !flags.frameReport) {
      throw new Error("bench-l2 paired-battery requires --baselineReport and --frameReport.");
    }
    return await runL2PairedBatteryFn({
      batteryDir: resolve(flags.battery ? String(flags.battery) : defaultL2BatteryDir()),
      baselineReportPath: resolve(repoRoot, String(flags.baselineReport)),
      frameReportPath: resolve(repoRoot, String(flags.frameReport)),
      outPath: flags.out ? resolve(repoRoot, String(flags.out)) : undefined
    });
  }

  if (command === "bench-l2:frame-report" || command === "bench-l2-frame-report") {
    const repoRoot = defaultRepoRoot();
    const batteryDir = resolve(
      flags.battery
        ? String(flags.battery)
        : join(repoRoot, "packages", "bench", "battery", "v10")
    );
    const arm = parseL2FrameReportArm(flags.arm);
    const armTuningOverrides = flags.file
      ? loadL2ArmTuningConfig(String(flags.file), repoRoot)
      : {};
    assertL2ArmTuningSelected([arm], armTuningOverrides);
    const outPath = flags.out ? resolve(repoRoot, String(flags.out)) : undefined;
    const frameHomeDir = join(tmpdir(), `serai-bench-frame-home-${process.pid}-${Date.now()}`);
    mkdirSync(frameHomeDir, { recursive: true });
    return await withBenchDaemonHome(frameHomeDir, async () =>
      await runL2FrameReportFn({
        runtimeStore,
        flushRuntimeStore,
        batteryDir,
        arm,
        surface: assertSurface(String(flags.surface)),
        repoRoot,
        cliEntry: resolve(repoRoot, "apps", "cli", "src", "index.ts"),
        homeDir: frameHomeDir,
        outPath,
        armTuningOverrides
      })
    );
  }

  if (command === "bench-l2:seed" || command === "bench-l2-seed") {
    const now = new Date().toISOString();
    const batteryDir = resolve(flags.battery ? String(flags.battery) : defaultL2BatteryDir());
    const { tasks, manifest: batteryManifest } = await loadL2BatteryWithManifestForCli(batteryDir);
    const batteryVersion = batteryManifest.name;
    const batteryDigest = batteryManifest.digest.slice(0, 12);
    // The bench workspaces are created under the owner of the workspace the seed was invoked
    // from. The seed does not create that workspace, so an absent row is an error, never a
    // fixture owner.
    const ownerId = runtimeStore.snapshot().workspaces.find((workspace) => workspace.id === workspaceId)?.ownerId;
    if (!ownerId) {
      throw new Error(
        `bench-l2:seed cannot resolve the owner of workspace ${workspaceId}: the workspace row is not in the runtime store. ` +
        "Run it from a repo bound to that workspace (or pass --workspace for one this actor can read); the seed never invents an owner."
      );
    }
    const store = runtimeStore as unknown as L2SeedStore;
    const embeddingBackfill: Record<string, string> = {};
    // Per-workspace pipeline: hydrate -> seed -> flush -> backfill. Two live-hit
    // defects (2026-07-18) force this shape:
    // 1. A fresh CLI process has no bench-workspace rows in its dataset, so a re-seed
    //    used to re-insert existing documents under new ids and die on
    //    documents_global_source_idx. Hydrating the workspace facets first lets every
    //    upsert resolve the real row by natural key (sourceUri/slug) and update it.
    //    Facet refresh replaces collections per workspace, so each workspace must
    //    complete its whole pipeline before the next one hydrates.
    // 2. The eager embedding backfill used to fail the entire seed terminally on a
    //    transient provider/store blip even though every row had already flushed —
    //    and the missing embeddings then silently starved the bench frame (v10 rows
    //    invisible to retrieval; measured -19pp on a polluted index). Degrade to a
    //    named warning instead: rows are durable, embeddings can be re-seeded.
    const seedArmWorkspace = async (arm: "hub-incumbent" | "hub-candidate") => {
      if (hasSupabaseRuntimeEnv()) {
        await (runtimeStore as RefreshableHydrationStore).refresh?.(
          { workspaceId: l2BenchWorkspaceId(arm) },
          {
            sections: ["documents", "memory", "skills", "receipts"],
            transientRetry: { retries: 2, baseMs: 500, jitterMs: 250 }
          }
        );
      }
      const seeded = await seedL2Workspace(store, {
        workspaceId: l2BenchWorkspaceId(arm),
        slug: L2_BENCH_SCOPES[arm].slug,
        name: L2_BENCH_SCOPES[arm].name,
        ownerId,
        actorId: l2BenchActorId(arm),
        tasks,
        now
      });
      if (hasSupabaseRuntimeEnv()) {
        // Seed writes are queued by SupabaseHubStore. Persist them before deriving the
        // searchable-record source of truth, then eagerly reconcile this workspace so
        // cell 1 never observes the opportunistic read-repair window.
        await flushRuntimeStore();
        try {
          await backfillRetrievalEmbeddingsFn({
            store: runtimeStore,
            workspaceId: seeded.workspaceId,
            projectId: seeded.seedProjectId,
            actorId: seeded.actorId
          });
          embeddingBackfill[arm] = "ok";
        } catch (error) {
          embeddingBackfill[arm] = `degraded: ${error instanceof Error ? error.message : String(error)}`;
        }
      }
      return seeded;
    };
    const incumbent = await seedArmWorkspace("hub-incumbent");
    const candidate = await seedArmWorkspace("hub-candidate");
    let candidateOverride: unknown;
    if (flags.candidateOverride) {
      const values = parseRecordPayload(flags.candidateOverride, "--candidateOverride");
      if (!values) throw new Error("--candidateOverride must be a JSON object.");
      const proposed = await store.proposeWorkspaceTuningOverride({
        workspaceId: candidate.workspaceId,
        actorId: candidate.actorId,
        values,
        reason: "bench-l2 candidate override"
      });
      // Activation requires a decided approval; the seeder must not decide it
      // itself (reports/tuning-propagation-regression-lane-2026-07-10.md).
      candidateOverride = {
        status: "pending_approval",
        workspaceId: candidate.workspaceId,
        revisionId: proposed.override.id,
        approvalId: proposed.approval.id,
        next: `approve ${proposed.approval.id} via the approval surface, then run: tuning:activate --workspace ${candidate.workspaceId} --revisionId ${proposed.override.id} --approvalId ${proposed.approval.id}`
      };
    }
    // The weekly due-signal schedule is incidental to seeding. Its idempotent
    // re-create requires the ORIGINAL creation receipt to be hydrated, but a
    // schedule older than the seed diet's receipt window fails that lookup
    // spuriously ("missing its creation receipt", live-hit 2026-07-11) — the
    // records themselves seed fine, so degrade to schedule: null instead of
    // failing the whole seed.
    let schedule: unknown = null;
    let scheduleNote: string | undefined;
    try {
      schedule = store.createWorkflowSchedule({
        workspaceId,
        projectId,
        actorId: actorId ?? incumbent.actorId,
        surface: assertSurface(String(flags.surface)),
        name: "bench-l2-weekly",
        description: "Surfaces the weekly stable longitudinal L2 due signal; execution remains operator-initiated via bench-l2 run --live.",
        targetKind: "tool",
        targetToolName: "bench-l2-run",
        toolInput: {
          command: `bench-l2 run --live --battery ${batteryDir}`,
          battery: batteryDir,
          arms: String(flags.arms),
          reps: Number(flags.reps),
          seed: Number(flags.seed)
        },
        intervalMinutes: 7 * 24 * 60,
        nextRunAt: flags.nextRunAt ? String(flags.nextRunAt) : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
        idempotencyKey: "bench-l2-weekly",
        metadata: {
          bench: true,
          scheduleKind: "due-only",
          metricClass: "release",
          batteryVersion,
          batteryDigest: batteryManifest.digest
        }
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/missing its creation receipt/.test(message)) throw error;
      scheduleNote = `existing bench-l2-weekly schedule kept; its creation receipt predates the seed hydration window (${message})`;
    }
    return {
      batteryDir,
      batteryVersion,
      batteryDigest,
      taskCount: tasks.length,
      incumbent,
      candidate,
      candidateOverride,
      schedule,
      ...(Object.keys(embeddingBackfill).length ? { embeddingBackfill } : {}),
      ...(scheduleNote ? { scheduleNote } : {})
    };
  }

  if (command === "bench-l2:run" || command === "bench-l2-run") {
    const {
      appendL2ExperimentEvent,
      buildL2CoverageManifest,
      buildL2RunReport,
      createClaudeAdapter,
      createCodexAdapter,
      L2_AGENT_DEFAULTS,
      runL2Cells
    } = await loadBenchModule();
    const scoredAt = new Date().toISOString();
    const batteryDir = resolve(flags.battery ? String(flags.battery) : defaultL2BatteryDir());
    const arms = parseL2Arms(flags.arms);
    const armTuningOverrides = flags.file
      ? loadL2ArmTuningConfig(String(flags.file), defaultRepoRoot())
      : {};
    assertL2ArmTuningSelected(arms, armTuningOverrides);
    const reps = Number(flags.reps);
    const seed = Number(flags.seed);
    const concurrency = Number(flags.concurrency);
    if (!Number.isSafeInteger(reps) || reps <= 0) {
      throw Object.assign(new Error("bench-l2 run --reps must be a positive safe integer."), { code: "invalid_arguments" });
    }
    const adapterId = String(flags.adapter ?? "codex");
    if (adapterId !== "codex" && adapterId !== "claude") {
      throw new Error(`--adapter must be "codex" or "claude" (got "${adapterId}").`);
    }
    const resolvedModel = flags.model
      ? String(flags.model)
      : adapterId === "claude" ? "claude-opus-4-8" : L2_AGENT_DEFAULTS.model;
    const runId = flags.runId ? String(flags.runId) : `bench_l2_${sha256({ scoredAt, seed, arms, reps }).slice(0, 16)}`;
    const { tasks, manifest: batteryManifest } = await loadL2BatteryWithManifestForCli(batteryDir);
    const batteryVersion = batteryManifest.name;
    const batteryManifestDigest = batteryManifest.digest;
    const batteryDigest = batteryManifestDigest.slice(0, 12);
    const coverage = buildL2CoverageManifest({ batteryVersion, tasks });
    const plan = tasks.flatMap((task) =>
      arms.flatMap((arm) =>
        Array.from({ length: reps }, (_unused, rep) => ({
          cellId: `${runId}:${task.taskId}:${arm}:r${rep}`,
          taskId: task.taskId,
          arm,
          rep,
          projectId: arm === "hub-off" ? undefined : l2CellProjectId({ cellId: `${runId}:${task.taskId}:${arm}:r${rep}` })
        }))
      )
    );
    if (!flags.live) {
      return {
        mode: "dry-run",
        live: false,
        runId,
        batteryDir,
        batteryDigest,
        taskCount: tasks.length,
        cellCount: plan.length,
        arms,
        reps,
        seed,
        concurrency,
        adapter: adapterId,
        model: resolvedModel,
        reasoningEffort: adapterId === "claude" ? "n/a (claude default)" : L2_AGENT_DEFAULTS.reasoningEffort,
        armTuningOverrides,
        coverage,
        plan
      };
    }

    const workspaceByArm: Partial<Record<L2ArmId, string>> = {
      "hub-incumbent": l2BenchWorkspaceId("hub-incumbent"),
      "hub-candidate": l2BenchWorkspaceId("hub-candidate")
    };
    const actorByArm: Partial<Record<L2ArmId, string>> = {
      "hub-incumbent": l2BenchActorId("hub-incumbent"),
      "hub-candidate": l2BenchActorId("hub-candidate")
    };
    // Every hub arm's tuning is resolved (and an unreadable one refused) BEFORE any cell spends,
    // whether or not the arm declares an override; the post-run stamp is checked against this.
    const armTuningPreflight = await preflightL2ArmTunings(runtimeStore, { arms, workspaceByArm, declared: armTuningOverrides });
    const activeArmTuningOverrides: Partial<Record<L2ArmId, L2ArmTuningOverrideMetadata>> = armTuningPreflight.activeArmTuningOverrides;
    await ensureL2CellProjects(runtimeStore, plan, workspaceByArm, scoredAt);
    // Cells are separate processes hydrating from the backend: the per-cell project
    // rows must be durable before the first codex spawn, not at dispatch exit.
    await flushRuntimeStore();
    const repoRoot = defaultRepoRoot();
    // A run built from uncommitted edits records `<sha>+dirty`, which cannot certify (HUBREV-P1).
    const codeVersion = resolveL2RunCodeVersion(repoRoot);
    const cliEntry = resolve(repoRoot, "apps", "cli", "src", "index.ts");
    // Cell auth assembly. The operator's durable agent token (real ~/.serai) is bound
    // to the operator workspace and would conflict with every --workspace <bench> call,
    // so cells resolve agent config from a clean run-scoped homeDir instead and run
    // token-less: the arm env allowlist keeps every auth marker and secret out of the
    // cell, so hubTokenAuthIsRequired() is false there by construction.
    // One fresh home per invocation (HUBREV-P1 F8): a stage split across invocations under one
    // runId must not hand the second invocation a home the first one's cells already wrote to,
    // or the pinned measured setup differs between the two halves of one report.
    const cellHomeDir = mkdtempSync(benchCellHomePrefix(tmpdir(), runId));
    return await withBenchDaemonHome(cellHomeDir, async () => {
    // Capture the runner's resolved environment ONCE (Node already applied the
    // invoking command's --env-file). Cells receive this snapshot instead of
    // re-reading a per-worktree .env from disk.
    const capturedRunEnv = captureL2RunnerEnv(process.env);
    const hubfulArms = arms.filter((arm) => arm !== "hub-off");
    const liveSupabase = hasSupabaseRuntimeEnv();
    if (hubfulArms.length > 1) {
      throw new Error(
        "bench-l2 run currently supports one hubful arm per invocation: seed verification and cell scoping bind to a single hubful workspace. Run the arms as separate invocations."
      );
    }
    if (hubfulArms.length === 1 && liveSupabase) {
      // Env preflight beside the seed verifier: hubful cells no longer re-read a
      // per-worktree .env — the runner's captured environment is authoritative, so
      // verify the COMPLETE requirement set (Supabase pair, service-role key, hub
      // token secret, embedding key) before any agent spend and name what's missing
      // (160 cells wasted on worktree-dispatched v9calib-20260711 taught this).
      assertL2LiveCellEnv(capturedRunEnv);
    }
    // No cell hub token: the arm env allowlist (packages/bench/src/l2/arms.ts)
    // deliberately withholds SERAI_HUB_TOKEN_SECRET/SUPABASE_JWT_SECRET from cells,
    // so a minted SERAI_HUB_TOKEN is unverifiable inside the cell and every governed
    // cell call dies at "Cannot verify hub token" (live-hit, v10 smoke 2026-07-18).
    // Without a token AND without the secret, hubTokenAuthIsRequired() is false in
    // the cell env and session-start runs flag-scoped with the clean homeDir — the
    // documented cell mode. The old mint predates the env-capture allowlist, when
    // cells re-read .env from disk and saw the secret.
    const hubfulWorkspaceId = hubfulArms.length === 1 ? workspaceByArm[hubfulArms[0]!] : undefined;
    // HUBREV-P1 delta D1: hub cells run against a current install, not a bare home that every
    // SessionStart reports as a stale harness. Local-only; aborts before any agent spend.
    const scratchHarness = hubfulArms.length > 0
      ? installL2ScratchHarness({ homeDir: cellHomeDir, surface: String(flags.surface), repoRoot })
      : undefined;
    // HUBREV-P1 F8: pinned before any cell writes into the scratch home.
    let measuredSetup: L2MeasuredSetup | undefined;
    const result = await runL2CellsAfterSeedVerification({
      workspaceId: hubfulWorkspaceId ?? workspaceId,
      tasks,
      verify: hubfulWorkspaceId && liveSupabase ? verifyL2BenchSeedContent : undefined,
      ...(hubfulWorkspaceId && liveSupabase
        ? {
            harnessProfileCheck: {
              surface: String(flags.surface),
              projectId: plan.find((cell) => cell.projectId)?.projectId,
              readProfiles: readL2WorkspaceHarnessProfiles
            }
          }
        : {}),
      run: async (preflight) => {
        measuredSetup = buildL2MeasuredSetup({
          surface: String(flags.surface),
          ...(preflight.harnessProfile ? { harnessProfile: preflight.harnessProfile } : {}),
          ...(scratchHarness ? { harness: scratchHarness } : {}),
          homeDir: cellHomeDir
        });
        return await runL2Cells(buildL2RunCellsOptions({
        runId,
        batteryDir,
        tasks,
        arms,
        reps,
        seed,
        adapter: adapterId === "claude" ? createClaudeAdapter() : createCodexAdapter(),
        model: resolvedModel,
        concurrency,
        workspaceByArm,
        actorByArm,
        projectForCell: l2CellProjectId,
        cellBootstrapper: createCliL2CellBootstrapper({
          repoRoot,
          cliEntry,
          runtimeStore,
          armTuningOverrides: activeArmTuningOverrides
        }),
        tokenStore: runtimeStore,
        scope: {
          repoRoot,
          cliEntry,
          surface: String(flags.surface),
          homeDir: cellHomeDir,
          env: capturedRunEnv
        }
      }));
      }
    });
    // The outcomes in hand represent the full battery's agent spend; a single
    // transient Supabase timeout on one event write must not discard the run
    // (observed live 2026-07-10: the tail append threw after every cell had
    // completed). Retry each append through the transient class, then fail hard.
    // Same blast-radius logic as the append retries below: these two reads sit
    // between completed agent spend and event persistence, so a transient blip
    // here would discard the whole run's outcomes. The retry lives in
    // resolveBenchRunTuning and is keyed on the PROVENANCE status: the old
    // try/catch around resolveWorkspaceTuning was dead code (it never throws),
    // and a failed read was stamped as the default tuning the run never used.
    // A tuning that changed mid-run is refused rather than stamped. The refusal must not throw the
    // paid battery away (GPFW2-FU-L3): the outcomes go to the report path first, marked
    // invalid: true, with no experiment event, metric snapshot or receipt, and the error names it.
    const reportPath = flags.reportPath ? resolve(defaultRepoRoot(), String(flags.reportPath)) : defaultBenchReportPath(defaultRepoRoot(), "bench-l2", runId);
    let tuningStamp: Awaited<ReturnType<typeof resolveL2RunTuningStamp>>;
    try {
      tuningStamp = await resolveL2RunTuningStamp(runtimeStore, {
        arms,
        workspaceByArm,
        preflight: armTuningPreflight.provenance
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.startsWith("INVALID_EVIDENCE")) throw error;
      mkdirSync(dirname(reportPath), { recursive: true });
      writeFileSync(reportPath, `${JSON.stringify({
        invalid: true,
        invalidReason: message,
        runId,
        batteryVersion,
        batteryDigest: batteryManifestDigest,
        seed,
        reps,
        arms,
        scoredAt,
        codeVersion,
        adapter: adapterId,
        model: resolvedModel,
        armTuningOverrides: activeArmTuningOverrides,
        tuningPreflight: armTuningPreflight.provenance,
        ...(measuredSetup ? { measuredSetup } : {}),
        outcomes: result.outcomes
      }, null, 2)}\n`, "utf8");
      throw new Error(`${message} Report: ${reportPath}`);
    }
    const { tuningVersions, tuningProvenance } = tuningStamp;
    const expectedArmCells = Object.fromEntries(
      arms.map((arm) => [arm, tasks.length * reps])
    ) as Partial<Record<L2ArmId, number>>;
    const completedAt = new Date().toISOString();
    for (const outcome of result.outcomes) {
      let lastError: unknown;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          await appendL2ExperimentEvent(runtimeStore, {
            outcome,
            workspaceId,
            projectId,
            runId,
            adapter: adapterId,
            battery: batteryVersion,
            batteryDigest: batteryManifestDigest,
            seed,
            scorerVersion: "checker-v1",
            codeVersion,
            tuningVersion: outcome.arm === "hub-off" ? "off" : tuningVersions[outcome.arm]!,
            ...(tuningProvenance[outcome.arm] ? { tuningProvenance: tuningProvenance[outcome.arm] } : {}),
            armTuningOverride: activeArmTuningOverrides[outcome.arm],
            ...(measuredSetup ? { measuredSetup } : {}),
            expectedArmCells: expectedArmCells[outcome.arm]!,
            at: scoredAt,
            completedAt
          });
          lastError = undefined;
          break;
        } catch (error) {
          lastError = error;
          const message = error instanceof Error ? error.message : String(error);
          if (!/TimeoutError|store_hydration_failed|fetch failed|ECONNRESET|ETIMEDOUT/i.test(message)) throw error;
          await new Promise((resolveDelay) => setTimeout(resolveDelay, 2_000 * (attempt + 1)));
        }
      }
      if (lastError) throw lastError;
    }
    let report = buildL2RunReport({
      runId,
      batteryVersion,
      batteryDigest: batteryManifestDigest,
      seed,
      reps,
      arms,
      scoredAt,
      codeVersion,
      adapter: adapterId,
      runStatus: "completed",
      expectedArmCells,
      tuningVersions,
      armTuningOverrides: activeArmTuningOverrides,
      ...(measuredSetup ? { measuredSetup } : {}),
      cells: result.outcomes,
      tasks
    });
    if (flags.proposePromotion) report = await proposeEligibleL2Promotion(runtimeStore, report);
    const metricInputs = metricSnapshotInputsFromL2Report(report, adapterId, completedAt);
    const metricSnapshots = appendMissingL2MetricSnapshots(
      runtimeStore,
      { workspaceId, projectId },
      runId,
      metricInputs
    );
    mkdirSync(dirname(reportPath), { recursive: true });
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    const receipt = runtimeStore.appendReceipt(createReceipt({
      workspaceId,
      projectId,
      actorId,
      toolName: "hub_bench_l2_run",
      riskLevel: "external",
      status: "executed",
      input: {
        runId,
        batteryDir,
        batteryDigest: batteryManifestDigest,
        arms,
        reps,
        seed,
        concurrency,
        adapter: adapterId,
        model: resolvedModel,
        proposePromotion: Boolean(flags.proposePromotion),
        armTuningOverrides: activeArmTuningOverrides
      },
      outputHash: sha256({ runId, cellCount: result.outcomes.length, reportPath, metricSnapshotIds: metricSnapshots.map((snapshot) => snapshot.id) }),
      metadata: {
        ...benchRunMetadata(runId),
        batteryDir,
        arms,
        reps,
        seed,
        concurrency,
        adapter: adapterId,
        model: resolvedModel,
        armTuningOverrides: activeArmTuningOverrides,
        tuningVersions,
        tuningProvenance,
        batteryDigest: batteryManifestDigest,
        reportPath,
        metricSnapshotIds: metricSnapshots.map((snapshot) => snapshot.id),
        agentCost: report.agentCost,
        duration: report.duration,
        promotionActuator: report.promotionActuator
      }
    }));
    return { mode: "live", runId, batteryDigest, reportPath, report, receipt, metricSnapshots, adapter: adapterId, model: resolvedModel };
    });
  }

  if (command === "bench-l2:report" || command === "bench-l2-report") {
    const { buildL2RunReport } = await loadBenchModule();
    const runId = flags.runId ? String(flags.runId) : "";
    if (!runId) throw new Error("bench-l2 report requires --runId.");
    const batteryDir = resolve(flags.battery ? String(flags.battery) : defaultL2BatteryDir());
    const { tasks, manifest: batteryManifest } = await loadL2BatteryWithManifestForCli(batteryDir);
    const events = (await runtimeStore.listBenchExperimentEvents({ workspaceId, runId, limit: 10_000 })).filter((event) => event.runId === runId);
    const cells = rebuildL2CellsFromEvents(events, tasks);
    const armTuningOverrides = rebuildL2ArmTuningOverridesFromEvents(events);
    const arms = [...new Set(cells.map((cell) => cell.arm))];
    const reps = cells.reduce((max, cell) => Math.max(max, cell.rep + 1), 0);
    const seed = events[0]?.seed ? Number(events[0].seed) : Number(flags.seed);
    const reportBatteryVersion = batteryManifest.name;
    const replayBattery = resolveL2ReplayBatteryDigest(events, batteryManifest.digest);
    const adapters = new Set(events.map((event) => event.adapter.trim()).filter(Boolean));
    const scorerVersions = new Set(events.map((event) => event.scorerVersion.trim()).filter(Boolean));
    const seeds = new Set(events.map((event) => event.seed ?? ""));
    const expectedArmCells = Object.fromEntries(arms.map((arm) => {
      const values = new Set(events.filter((event) => event.arm === arm).map((event) => event.expectedArmCells));
      return [arm, values.size === 1 ? [...values][0] : -1];
    })) as Partial<Record<L2ArmId, number>>;
    const reconstructedAt = events.reduce((latest, event) => {
      const completedAt = event.completedAt || event.at;
      return completedAt > latest ? completedAt : latest;
    }, "") || new Date().toISOString();
    const completedCohort = events.length > 0 && replayBattery.verification.status === "verified" &&
      events.every((event) => event.runStatus === "completed") &&
      adapters.size === 1 && scorerVersions.size === 1 && seeds.size === 1 &&
      arms.every((arm) => expectedArmCells[arm] !== -1);
    const replayMeasuredSetup = measuredSetupFromL2ExperimentEvents(events);
    let report: L2RunReport = {
      ...buildL2RunReport({
        runId,
        batteryVersion: reportBatteryVersion,
        batteryDigest: replayBattery.batteryDigest,
        seed,
        reps,
        arms,
        scoredAt: reconstructedAt,
        codeVersion: codeVersionFromL2ExperimentEvents(events),
        adapter: adapters.size === 1 ? [...adapters][0] : adapters.size > 1 ? "mixed" : undefined,
        runStatus: completedCohort ? "completed" : events.some((event) => event.runStatus === "legacy") ? "legacy" : "mixed",
        expectedArmCells,
        tuningVersions: Object.fromEntries(
          [...new Set(events.map((event) => event.arm))].map((arm) => [
            arm,
            [...new Set(events.filter((event) => event.arm === arm).map((event) => event.tuningVersion))].join(",")
          ])
        ),
        armTuningOverrides,
        ...(replayMeasuredSetup ? { measuredSetup: replayMeasuredSetup } : {}),
        cells,
        tasks
      }),
      batteryDigestVerification: replayBattery.verification
    };
    if (flags.proposePromotion) report = await proposeEligibleL2Promotion(runtimeStore, report);
    const reportPath = flags.reportPath ? resolve(defaultRepoRoot(), String(flags.reportPath)) : undefined;
    if (reportPath) {
      mkdirSync(dirname(reportPath), { recursive: true });
      writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }
    if (!report.candidateDelta) {
      return {
        runId,
        eventCount: events.length,
        reportPath,
        report,
        ...(replayBattery.warning ? { warning: replayBattery.warning } : {}),
        persistence: {
          status: "skipped",
          snapshotCount: 0,
          notice: "Cross-arm persistence skipped because the report does not contain both hub-candidate and hub-incumbent arms."
        }
      };
    }
    if (!hasSupabaseRuntimeEnv()) {
      return {
        runId,
        eventCount: events.length,
        reportPath,
        report,
        ...(replayBattery.warning ? { warning: replayBattery.warning } : {}),
        persistence: {
          status: "skipped",
          snapshotCount: 0,
          notice: "Store environment unavailable; emitted the JSON-only report and skipped cross-arm metric snapshots and the reconstruction receipt."
        }
      };
    }
    const reportHash = sha256(report);
    const persistenceIdempotencyKey = `bench-l2-report:${sha256({
      runId,
      batteryDigest: report.batteryDigest
    })}`;
    const existingReceipt = runtimeStore.ensureReceiptLoadedByIdempotencyKey
      ? await runtimeStore.ensureReceiptLoadedByIdempotencyKey({
          workspaceId,
          projectId,
          actorId,
          idempotencyKey: persistenceIdempotencyKey
        })
      : runtimeStore.snapshot().receipts.find((receipt) =>
          receipt.workspaceId === workspaceId &&
          receipt.projectId === projectId &&
          receipt.actorId === actorId &&
          receipt.sessionId === undefined &&
          receipt.idempotencyKey === persistenceIdempotencyKey
        );
    if (existingReceipt) {
      const snapshotCount = typeof existingReceipt.metadata?.snapshotCount === "number"
        ? existingReceipt.metadata.snapshotCount
        : 0;
      return {
        runId,
        eventCount: events.length,
        reportPath,
        report,
        ...(replayBattery.warning ? { warning: replayBattery.warning } : {}),
        persistence: {
          status: "deduplicated",
          snapshotCount,
          receipt: existingReceipt,
          notice: "Cross-arm evidence was already persisted for this run and battery; no snapshots or receipt were duplicated."
        }
      };
    }
    const metricInputs = metricSnapshotInputsFromL2Contrast(
      report,
      "hub-candidate_vs_hub-incumbent",
      report.adapter ?? "unknown",
      reconstructedAt
    );
    const metricSnapshots = appendMissingL2MetricSnapshots(
      runtimeStore,
      { workspaceId, projectId },
      runId,
      metricInputs
    );
    const coveredArms = [...report.candidateDelta.arms];
    const receipt = runtimeStore.appendReceipt(createReceipt({
      workspaceId,
      projectId,
      actorId,
      toolName: "hub_bench_l2_report",
      riskLevel: "external",
      status: "executed",
      idempotencyKey: persistenceIdempotencyKey,
      input: {
        runId,
        battery: reportBatteryVersion,
        batteryDigest: report.batteryDigest,
        batteryDir,
        arms: coveredArms,
        proposePromotion: Boolean(flags.proposePromotion)
      },
      outputHash: reportHash,
      metadata: {
        ...benchRunMetadata(runId),
        battery: reportBatteryVersion,
        batteryDigest: report.batteryDigest,
        batteryDir,
        arms: coveredArms,
        ...(reportPath ? { reportPath } : {}),
        reportHash,
        snapshotCount: metricSnapshots.length,
        metricSnapshotIds: metricSnapshots.map((snapshot) => snapshot.id)
      }
    }));
    return {
      runId,
      eventCount: events.length,
      reportPath,
      report,
      ...(replayBattery.warning ? { warning: replayBattery.warning } : {}),
      persistence: {
        status: "persisted",
        snapshotCount: metricSnapshots.length,
        metricSnapshots,
        receipt,
        notice: `Persisted ${metricSnapshots.length} cross-arm metric snapshots and one reconstruction receipt.`
      }
    };
  }

  if (command === "bench-latency-run") {
    const { runFrontendBenchmark } = await loadBenchModule();
    const surface = assertSurface(String(flags.surface));
    const benchmarkActorId = requireActorForCommand(actorId, command);
    const suite = assertBenchmarkSuite(flags.suite);
    const reps = Math.max(1, Math.floor(Number(flags.reps ?? 1)));
    const startedAt = new Date().toISOString();
    const codeVersion = resolveBenchCodeVersion(defaultRepoRoot());
    const runId = flags.runId
      ? String(flags.runId)
      : `bench_latency_${sha256({ suite, startedAt, workspaceId, projectId, actorId: benchmarkActorId, surface, reps }).slice(0, 16)}`;
    // The standard scenarios run under this tuning and every span is stamped with its version, so
    // it resolves through the same provenance contract as the L2 stamp: a read that silently fell
    // back would publish the run under a configuration it never ran. It precedes the whole suite,
    // so refusing costs only a re-run. The frontend suite never reads tuning and does not resolve it.
    const tuningResolution = suite === "frontend" ? undefined : await resolveBenchRunTuning(runtimeStore, workspaceId);
    // Bind the actual starting workload and tuning without changing collection.
    // Runtime-backed inputs remain useful diagnostics; the release preset is demo.
    const measurementConfig = tuningResolution ? {
      version: "serai.standard-latency-inputs.v1",
      runtimeMode: process.env.SERAI_RUNTIME_MODE === "demo" ? "demo" : "runtime",
      datasetDigest: sha256(runtimeStore.snapshot()),
      tuningDigest: sha256(tuningResolution.tuning),
      warmupPasses: 1
    } : undefined;
    const scenarios = suite === "frontend" ? [] : standardLatencyBenchScenarios();
    const scenarioPayloads: Array<LatencyBenchScenarioPayload | FrontendScenarioPayload> = [];
    const allSpans: LatencySpanRecord[] = [];
    if (tuningResolution) {
      const { tuning } = tuningResolution;
      warmStandardLatencyBenchSuite({
        workspaceId,
        projectId,
        actorId: benchmarkActorId,
        surface,
        runId,
        suite,
        rep: -1,
        codeVersion,
        tuning
      });
      for (let rep = 0; rep < reps; rep += 1) {
        for (const scenario of scenarios) {
          const captured = await captureLatencyBenchScenario({
            workspaceId,
            projectId,
            actorId: benchmarkActorId,
            surface,
            runId,
            suite,
            rep,
            codeVersion,
            tuning
          }, scenario);
          scenarioPayloads.push(captured.payload);
          allSpans.push(...captured.spans);
        }
      }
    }
    let frontend: Omit<FrontendBenchmarkRunResult, "spans">["frontend"] | undefined;
    if (suite === "frontend" || suite === "full") {
      const frontendResult = await runFrontendBenchmark({
        repoRoot: defaultRepoRoot(),
        workspaceId,
        projectId,
        actorId: benchmarkActorId,
        surface,
        runId,
        reps,
        baseUrl: flags.baseUrl ? String(flags.baseUrl) : undefined,
        marketingUrl: flags.marketingUrl ? String(flags.marketingUrl) : undefined,
        browserPath: flags.browserPath ? String(flags.browserPath) : undefined,
        headless: flags.headful !== true,
        startWeb: flags.startWeb === true || !flags.baseUrl,
        port: Number(flags.port ?? 3091),
        routeLimit: flags.routeLimit ? Number(flags.routeLimit) : undefined,
        routeFilter: flags.routeFilter ? String(flags.routeFilter) : undefined,
        cacheModes: parseFrontendCacheModes(flags.cacheMode),
        viewport: parseFrontendViewport(flags.viewport),
        profiles: parseFrontendProfiles(flags.profiles),
        includeApiProbes: flags.noApiProbes !== true,
        apiProbeLimit: flags.apiProbeLimit ? Number(flags.apiProbeLimit) : undefined,
        webMode: parseFrontendWebMode(flags.webMode),
        codeVersion
      });
      scenarioPayloads.push(...frontendResult.scenarios);
      allSpans.push(...frontendResult.spans);
      frontend = frontendResult.frontend;
    }
    await runtimeStore.appendBenchLatencySpans(allSpans);
    const report = buildLatencyBenchRunReport(runId, allSpans);
    const failedScenarioCount = scenarioPayloads.filter((scenario) => scenario.status === "error").length;
    if (failedScenarioCount > 0) process.exitCode = 1;
    const reportPath = flags.reportPath ? resolve(defaultRepoRoot(), String(flags.reportPath)) : undefined;
    const receipt = runtimeStore.appendReceipt(createReceipt({
      workspaceId,
      projectId,
      actorId: benchmarkActorId,
      sessionId: runId,
      toolName: "hub_bench_latency_run",
      riskLevel: "read",
      status: failedScenarioCount > 0 ? "failed" : "executed",
      input: { suite, reps, runId },
      outputHash: sha256({ runId, spanCount: allSpans.length, failedScenarioCount, scenarioCount: scenarioPayloads.length }),
      metadata: {
        suite,
        ...benchRunMetadata(runId),
        reps,
        scenarioCount: scenarioPayloads.length,
        spanCount: allSpans.length,
        failedScenarioCount,
        reportPath,
        ...(tuningResolution ? { tuningProvenance: tuningResolution.provenance } : {})
      }
    }));
    const payload = {
      suite,
      runId,
      startedAt,
      codeVersion,
      ...(tuningResolution ? { tuningProvenance: tuningResolution.provenance } : {}),
      ...(measurementConfig ? { measurementConfig } : {}),
      workspaceId,
      projectId,
      actorId: benchmarkActorId,
      surface,
      reps,
      scenarioCount: scenarioPayloads.length,
      spanCount: allSpans.length,
      failedScenarioCount,
      scenarios: scenarioPayloads,
      ...(frontend ? { frontend } : {}),
      report,
      reportCommand: `hub bench-latency-report --session ${runId} --json`,
      reportPath,
      receipt
    };
    if (reportPath) {
      mkdirSync(dirname(reportPath), { recursive: true });
      writeFileSync(reportPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    }
    return payload;
  }

  if (command === "bench-frontend-run") {
    const { buildFrontendCoverageSummary, discoverFrontendApiProbes, discoverFrontendRoutes, runFrontendBenchmark } = await loadBenchModule();
    const surface = assertSurface(String(flags.surface));
    const benchmarkActorId = requireActorForCommand(actorId, command);
    const reps = Math.max(1, Math.floor(Number(flags.reps ?? 1)));
    const codeVersion = resolveBenchCodeVersion(defaultRepoRoot());
    const routes = discoverFrontendRoutes(defaultRepoRoot());
    const selectedRoutes = routes
      .filter((route) => !flags.routeFilter || route.path.includes(String(flags.routeFilter)) || route.id.includes(String(flags.routeFilter)))
      .slice(0, Number(flags.routeLimit) > 0 ? Number(flags.routeLimit) : routes.length);
    const profiles = parseFrontendProfiles(flags.profiles);
    const dryRunViewport = parseFrontendViewport(flags.viewport);
    const dryRunProfiles = (profiles ?? ["desktop" as FrontendProfileName]).map((name) => ({
      name,
      description: "Dry-run profile preview.",
      viewport: name === "mobile" || name === "throttled" ? { width: 390, height: 844 } : dryRunViewport,
      mobile: name === "mobile" || name === "throttled",
      deviceScaleFactor: name === "mobile" || name === "throttled" ? 3 : 1,
      ...(name === "reduced-motion" || name === "throttled" ? { reducedMotion: true } : {}),
      ...(name === "throttled" ? { cpuThrottleRate: 4 } : {})
    }));
    const apiProbes = flags.noApiProbes === true ? [] : discoverFrontendApiProbes(selectedRoutes, flags.apiProbeLimit ? Number(flags.apiProbeLimit) : undefined);
    if (flags.dryRun === true) {
      return {
        mode: "dry-run",
        suite: "frontend-ux",
        routeCount: selectedRoutes.length,
        apiProbeCount: apiProbes.length,
        routes: selectedRoutes,
        apiProbes,
        coverage: buildFrontendCoverageSummary({ routes: selectedRoutes, profiles: dryRunProfiles, apiProbeSpecs: apiProbes }),
        reps,
        profiles: profiles ?? ["desktop"],
        cacheModes: parseFrontendCacheModes(flags.cacheMode),
        startWeb: flags.startWeb === true || !flags.baseUrl,
        webMode: parseFrontendWebMode(flags.webMode)
      };
    }
    const startedAt = new Date().toISOString();
    const runId = flags.runId
      ? String(flags.runId)
      : `bench_frontend_${sha256({ startedAt, workspaceId, projectId, actorId: benchmarkActorId, surface, reps }).slice(0, 16)}`;
    const result = await runFrontendBenchmark({
      repoRoot: defaultRepoRoot(),
      workspaceId,
      projectId,
      actorId: benchmarkActorId,
      surface,
      runId,
      reps,
      baseUrl: flags.baseUrl ? String(flags.baseUrl) : undefined,
      marketingUrl: flags.marketingUrl ? String(flags.marketingUrl) : undefined,
      browserPath: flags.browserPath ? String(flags.browserPath) : undefined,
      headless: flags.headful !== true,
      startWeb: flags.startWeb === true || !flags.baseUrl,
      port: Number(flags.port ?? 3091),
      routeLimit: flags.routeLimit ? Number(flags.routeLimit) : undefined,
      routeFilter: flags.routeFilter ? String(flags.routeFilter) : undefined,
      cacheModes: parseFrontendCacheModes(flags.cacheMode),
      viewport: parseFrontendViewport(flags.viewport),
      profiles,
      includeApiProbes: flags.noApiProbes !== true,
      apiProbeLimit: flags.apiProbeLimit ? Number(flags.apiProbeLimit) : undefined,
      webMode: parseFrontendWebMode(flags.webMode),
      codeVersion
    });
    await runtimeStore.appendBenchLatencySpans(result.spans);
    const failedScenarioCount = result.failedScenarioCount;
    if (failedScenarioCount > 0) process.exitCode = 1;
    const reportPath = flags.reportPath
      ? resolve(defaultRepoRoot(), String(flags.reportPath))
      : defaultBenchReportPath(defaultRepoRoot(), "bench-frontend", result.runId);
    const receipt = runtimeStore.appendReceipt(createReceipt({
      workspaceId,
      projectId,
      actorId: benchmarkActorId,
      sessionId: result.runId,
      toolName: "hub_bench_frontend_run",
      riskLevel: "read",
      status: failedScenarioCount > 0 ? "failed" : "executed",
      input: {
        runId: result.runId,
        reps,
        routeCount: result.frontend.routeCount,
        cacheModes: parseFrontendCacheModes(flags.cacheMode),
        profiles: result.frontend.browser.profiles.map((profile) => profile.name),
        apiProbeCount: result.frontend.apiProbes.length
      },
      outputHash: sha256({
        runId: result.runId,
        spanCount: result.spanCount,
        failedScenarioCount,
        scenarioCount: result.scenarioCount
      }),
      metadata: {
        ...benchRunMetadata(result.runId),
        reps,
        scenarioCount: result.scenarioCount,
        spanCount: result.spanCount,
        failedScenarioCount,
        reportPath,
        profiles: result.frontend.browser.profiles.map((profile) => profile.name),
        apiProbeCount: result.frontend.apiProbes.length
      }
    }));
    const payload = {
      codeVersion,
      ...frontendOutputPayload(result),
      reportPath,
      receipt
    };
    mkdirSync(dirname(reportPath), { recursive: true });
    writeFileSync(reportPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    return payload;
  }

  if (command === "latency-report" || command === "bench-latency-report") {
    const spanLimit = benchSpanReportLimit(command, flags.limit, argv, 10_000);
    const spans = await runtimeStore.listBenchLatencySpans({
      workspaceId,
      projectId,
      traceId: flags.trace ? String(flags.trace) : undefined,
      sessionRef: flags.session ? String(flags.session) : undefined,
      since: flags.since ? String(flags.since) : undefined,
      limit: spanLimit
    });
    const report = flags.trace
      ? buildLatencyReport(spans)
      : buildLatencyBenchRunReport(flags.session ? String(flags.session) : "latency-query", spans);
    return {
      codeVersion: codeVersionFromLatencySpans(spans),
      filters: {
        workspaceId,
        projectId,
        traceId: flags.trace ? String(flags.trace) : undefined,
        sessionRef: flags.session ? String(flags.session) : undefined,
        since: flags.since ? String(flags.since) : undefined
      },
      spanCount: spans.length,
      report
    };
  }

  if (command === "bench-frontend-report") {
    const { buildFrontendLatencyReport } = await loadBenchModule();
    const spanLimit = benchSpanReportLimit(command, flags.limit, argv, 50_000);
    const runId = flags.session ? String(flags.session) : flags.runId ? String(flags.runId) : undefined;
    if (!runId) throw new Error("bench-frontend-report requires --session or --runId.");
    const spans = await runtimeStore.listBenchLatencySpans({
      workspaceId,
      projectId,
      sessionRef: runId,
      since: flags.since ? String(flags.since) : undefined,
      limit: spanLimit
    });
    const frontendSpans = spans.filter((span) =>
      span.unitName.startsWith("bench-frontend.") ||
      span.unitName.startsWith("frontend.") ||
      span.unitName.startsWith("browser.") ||
      span.unitName.startsWith("web-vital.")
    );
    return {
      codeVersion: codeVersionFromLatencySpans(frontendSpans),
      filters: {
        workspaceId,
        projectId,
        sessionRef: runId,
        since: flags.since ? String(flags.since) : undefined
      },
      spanCount: frontendSpans.length,
      report: buildFrontendLatencyReport(runId, frontendSpans)
    };
  }

  // G180: the only discoverable route to the bench_traces corpus was to guess provider access —
  // every other bench verb runs or reports a benchmark, and nothing listed the rows. This is the
  // canonical scoped read: a bounded projection (no payload blobs), capped by BENCH_TRACES_MAX_ROWS.
  if (command === "bench-traces") {
    const limitProvided = argv.some((arg) => arg === "--limit" || arg.startsWith("--limit="));
    const requestedLimit = limitProvided ? Number(flags.limit) : BENCH_TRACES_DEFAULT_ROWS;
    if (limitProvided && (!Number.isFinite(requestedLimit) || requestedLimit < 1)) {
      throw new Error("bench-traces --limit must be a positive integer.");
    }
    const limit = Math.min(BENCH_TRACES_MAX_ROWS, Math.floor(requestedLimit));
    const decisionKind = flags.decisionKind ? assertBenchTraceDecisionKind(String(flags.decisionKind)) : undefined;
    const fetchedTraces = await runtimeStore.listBenchTraces({
      workspaceId,
      projectId,
      sessionRef: flags.session ? String(flags.session) : undefined,
      decisionKind,
      since: flags.since ? String(flags.since) : undefined,
      // Fetch one sentinel row so an exactly-full page is distinguishable from
      // a page that actually omitted data (G180 review F3).
      limit: limit + 1
    });
    const traces = fetchedTraces.slice(0, limit);
    return {
      filters: {
        workspaceId,
        projectId,
        sessionRef: flags.session ? String(flags.session) : undefined,
        decisionKind,
        since: flags.since ? String(flags.since) : undefined
      },
      limit,
      maxRows: BENCH_TRACES_MAX_ROWS,
      traceCount: traces.length,
      truncated: fetchedTraces.length > limit,
      // Bounded public projection: record handle, decision metadata, and timing only.
      // Stable actor identity, unconstrained session correlation, payloads, and input
      // references stay in the store (G180 review F4).
      traces: traces.map((trace) => ({
        id: trace.id,
        at: trace.at,
        decisionKind: trace.decisionKind,
        surface: trace.surface,
        timingMs: trace.timingMs,
        tuningVersion: trace.tuningVersion,
        codeVersion: trace.codeVersion
      }))
    };
  }

  if (command === "bench-latency-overhead") {
    const requestedIterations = flags.limit !== undefined ? Number(flags.limit) : 1_000_000;
    if (!Number.isFinite(requestedIterations) || requestedIterations < 1) {
      throw new Error(`${command} --limit must be a positive integer.`);
    }
    const iterations = Math.floor(requestedIterations);
    let sink = 0;
    const baselineStart = performance.now();
    for (let i = 0; i < iterations; i += 1) sink += i & 1;
    const baselineMs = performance.now() - baselineStart;

    const disabledStart = performance.now();
    for (let i = 0; i < iterations; i += 1) {
      const span = currentLatencyTracer()?.startSpan({
        unitKind: "subsystem",
        unitName: "latency.disabled-overhead"
      });
      sink += i & 1;
      span?.end();
    }
    const disabledMs = performance.now() - disabledStart;
    const baselineNsPerOp = (baselineMs * 1_000_000) / iterations;
    const disabledNsPerOp = (disabledMs * 1_000_000) / iterations;
    return {
      iterations,
      baselineMs,
      disabledMs,
      baselineNsPerOp,
      disabledNsPerOp,
      deltaNsPerOp: disabledNsPerOp - baselineNsPerOp,
      deltaPercent: baselineNsPerOp > 0 ? ((disabledNsPerOp - baselineNsPerOp) / baselineNsPerOp) * 100 : 0,
      sink
    };
  }

  throw new Error(`Unsupported bench command: ${command}`);
}
