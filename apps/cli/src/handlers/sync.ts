import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  acknowledgeOutboxDlqLoss,
  isAgentSurface,
  DEFAULT_HEARTBEAT_TTL_MS,
  compactOutboxThroughHighWater,
  daemonPushProgressAgeMs,
  isDaemonLive,
  describeEmbeddingCacheSyncIssue,
  drainAndPersistMirror,
  embeddingCacheManifestPath,
  outboxCapBytes,
  outboxPendingDepth,
  pruneStaleSyncScopes,
  readDaemonPidRecord,
  readEmbeddingCacheSyncedAt,
  readEmbeddingCacheSyncState,
  readOutboxDlqStats,
  readOutboxRecords,
  readOutboxRetryState,
  readSyncScopeRegistry,
  readSyncState,
  readSyncVerdictSnapshot,
  summarizeFailureSearchOutboxDeadLetters,
  summarizeFailureSearchOutboxQuarantine,
  recordSyncVerdict,
  snapshotProcessFacetFreshnessTelemetry,
  syncVerdictStatusPath,
  syncLockPath,
  tryWithPathLockAsync,
  writeSyncScopeRegistry,
  type HubStore,
  type SyncScope,
  type SyncVerdictBasis,
  type SyncVerdictNotificationKind,
  type SyncVerdictSnapshot,
  type UUID
} from "@serai/core";
import type { AgentSurface } from "@serai/core/hook";
import { resolveCommandSurface } from "../surface-resolution.js";
import { daemonPidfilePath, resolveSeraiCacheDir, syncScopeRegistryPath } from "../agent-config.js";
import {
  DEFAULT_SYNC_DAEMON_CYCLE_INTERVAL_MS,
  readSkillWatchState,
  resolveSkillWatchStatus,
  runSyncDaemon,
  syncDaemonCadences,
  syncScopeHasOutboxWork,
  type SkillWatchState
} from "../sync-daemon.js";
import { AUTO_REDRIVE_ERROR_KIND, handleRedriveDlqCommand } from "./sync-triage.js";
import { ensureSyncDaemon, syncDaemonSupervisionRefusal, type EnsureSyncDaemonResult } from "../sync-daemon-ensure.js";
import { embeddingSyncDiagnosticSummary, type EmbeddingSyncOutcome } from "../embedding-sync.js";

export interface SyncTickCommandInput {
  runtimeStore: HubStore;
  flushRuntimeStore: () => Promise<void>;
  workspaceId: UUID;
  projectId?: UUID;
  cwd?: string;
  embeddingSync?: (scope: SyncScope) => Promise<EmbeddingSyncOutcome>;
}

function errMsg(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function handleSyncTickCommand(input: SyncTickCommandInput): Promise<unknown> {
  const { runtimeStore, flushRuntimeStore, workspaceId, projectId } = input;
  // Background drain + pull spawned detached by a local-first hook. Runs on the
  // network store and single-flights on a lockfile so concurrent hooks never pile
  // up redundant Supabase round-trips.
  const mirrorDir = resolveSeraiCacheDir(input.cwd ?? process.cwd());
  if (!mirrorDir) return { synced: false, reason: "no-cache-dir" };
  const outcome = await tryWithPathLockAsync(syncLockPath(mirrorDir), async () => {
    // Scope resolution above did a full hydration (sync-tick has no facet diet),
    // so the snapshot is complete. drainAndPersistMirror persists it for the next
    // hook to read only up to what the backend acknowledged: the whole drain when it
    // succeeded, else the last acknowledged batch; a deferred (failed-flush) batch
    // leaves optimistic, un-flushed rows in the in-memory store, so persisting those
    // would publish them as durable. sync-tick is a one-shot detached process that
    // exits after the run, so the stale in-memory rows never reach a later persist.
    const { drained, persisted } = await drainAndPersistMirror(
      mirrorDir,
      runtimeStore,
      () => flushRuntimeStore(),
      { workspaceId, projectId }
    );
    let embeddings: EmbeddingSyncOutcome | undefined;
    let embeddingError: string | undefined;
    if (input.embeddingSync) {
      try {
        embeddings = await input.embeddingSync({ cacheDir: mirrorDir, workspaceId, projectId });
      } catch (error) {
        embeddingError = errMsg(error);
      }
    }
    const embeddingDiagnostics = embeddingSyncDiagnosticSummary(embeddings);
    return {
      drained,
      syncedAt: persisted?.syncedAt,
      ...(embeddings ? { embeddings } : {}),
      ...(embeddingDiagnostics ? { embeddingDiagnostics } : {}),
      ...(embeddingError ? { embeddingError } : {})
    };
  });
  return outcome ? { synced: true, ...outcome } : { synced: false, reason: "locked" };
}

export interface SyncDaemonCommandInput {
  flags: Record<string, unknown>;
  env?: NodeJS.ProcessEnv;
}

export interface SyncDaemonEnsureCommandInput {
  flags: Record<string, unknown>;
  workspaceId: UUID;
  projectId?: UUID;
  surface: AgentSurface;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  ensure?: typeof ensureSyncDaemon;
}

type SyncDaemonEnsureSkip = Omit<EnsureSyncDaemonResult, "skippedReason">;

export type SyncDaemonEnsureCommandResult =
  | EnsureSyncDaemonResult
  | (SyncDaemonEnsureSkip & { skippedReason: "no-cache-dir" })
  | (SyncDaemonEnsureSkip & {
      skippedReason: "supervision-refused";
      refusal: NonNullable<ReturnType<typeof syncDaemonSupervisionRefusal>>;
      hint: string;
    });

const SYNC_DAEMON_ENSURE_REFUSAL_HINTS: Record<NonNullable<ReturnType<typeof syncDaemonSupervisionRefusal>>, string> = {
  "env-opt-out": "SERAI_SYNC_DAEMON=0 is set in this process, so no daemon was registered or started. Run `SERAI_SYNC_DAEMON=1 hub sync-daemon --ensure` to override it for one command.",
  "store-path": "SERAI_STORE_PATH selects a local file store, which has no mirror outbox for a daemon to drain; nothing was registered or started.",
  "bench-home": "The home directory is a throwaway serai-bench-home-* directory; nothing was registered or started."
};

/**
 * Register this repository's scope and supervise the detached daemon without entering its loop.
 *
 * Same supervision rule as the session-start and hook entry points (`syncDaemonSupervisionRefusal`):
 * a process that opted out, runs on a local file store, or lives in a bench home starts nothing.
 * Duplicate, stale-pidfile and race handling all stay inside `ensureSyncDaemon`, and the process it
 * starts is the one `spawnSyncDaemonDetached` starts for every other caller.
 */
export async function handleSyncDaemonEnsureCommand(
  input: SyncDaemonEnsureCommandInput
): Promise<SyncDaemonEnsureCommandResult> {
  const projectRoot = input.flags.projectRoot ? String(input.flags.projectRoot) : input.cwd ?? process.cwd();
  const cacheDir = resolveSeraiCacheDir(projectRoot);
  if (!cacheDir) {
    return { registered: false, daemonLive: false, spawned: false, skippedReason: "no-cache-dir" };
  }
  const homeDir = input.flags.homeDir ? String(input.flags.homeDir) : undefined;
  const supervisionHome = homeDir ?? homedir();
  const refusal = syncDaemonSupervisionRefusal({ env: input.env ?? process.env, homeDir: supervisionHome });
  if (refusal) {
    return {
      registered: false,
      daemonLive: isDaemonLive(daemonPidfilePath(supervisionHome), new Date()),
      spawned: false,
      skippedReason: "supervision-refused",
      refusal,
      hint: SYNC_DAEMON_ENSURE_REFUSAL_HINTS[refusal]
    };
  }
  return (input.ensure ?? ensureSyncDaemon)({
    surface: input.surface,
    homeDir,
    scope: { cacheDir, workspaceId: input.workspaceId, projectId: input.projectId }
  });
}

export async function handleSyncDaemonCommand(input: SyncDaemonCommandInput): Promise<unknown> {
  // Persistent local-first sync daemon (P2): one long-lived process per box that
  // multiplexes every enrolled scope from the machine-global registry: Realtime
  // pull + outbox drain, off the hook hot path. Single-flighted on a pidfile and
  // spawned detached by hooks via ensureSyncDaemon. Runs on the network store
  // (the spawner cleared SERAI_STORE_MODE) and blocks until a signal or an
  // idle-exit, so the process stays alive.
  const home = input.flags.homeDir ? String(input.flags.homeDir) : homedir();
  // SERAI_SYNC_KEEPALIVE (set by the launchd/systemd wrapper) keeps a supervised
  // daemon up; the hook-spawned daemon keeps the default idle-exit so it does not
  // linger after the operator stops working. Only a hook or session-start with daemon
  // supervision enabled respawns it; a process with SERAI_SYNC_DAEMON=0 never does.
  const keepAlive = Boolean((input.env ?? process.env).SERAI_SYNC_KEEPALIVE?.trim());
  return runSyncDaemon({
    ...syncDaemonCadences(input.env ?? process.env),
    homeDir: home,
    surface: resolveCommandSurface({
      explicitSurface: typeof input.flags.surface === "string" && isAgentSurface(input.flags.surface)
        ? input.flags.surface : undefined,
      env: input.env
    }).surface,
    idleExitCycles: keepAlive ? Number.POSITIVE_INFINITY : undefined,
    onCycle: async ({ store, outcome }) => {
      if (outcome.scopes <= 0) return;
      const status = persistPushVisibleVerdict(home, store);
      await autoRedriveCapacitySpills({
        home,
        scopes: status.scopes,
        log: (line) => process.stderr.write(`[serai] ${line}\n`)
      });
    }
  });
}

/** Only redrive into an outbox with real headroom, or the requeue just spills straight back. */
const AUTO_REDRIVE_MAX_CAP_FRACTION = 0.5;
/** Per-cacheDir floor between unattended redrives; a full DLQ scan is not cheap. */
const AUTO_REDRIVE_COOLDOWN_MS = 15 * 60 * 1000;
const lastAutoRedriveAt = new Map<string, number>();

/**
 * Drain recoverable cap-spills back into the outbox without waiting for a human.
 *
 * A `capacity` dead letter never failed a push — it was evicted only because the outbox hit its
 * byte cap — so leaving it parked behind a manual verb turns a self-healing condition into a crit
 * that re-nags every 6h until someone notices (2026-07-19 → 2026-07-25: 10,265 records, nobody
 * noticed). Genuinely terminal kinds are excluded so this can never churn a poison record, and the
 * headroom + cooldown guards keep a requeue from re-spilling in a loop.
 */
export async function autoRedriveCapacitySpills(input: {
  home: string;
  scopes: SyncHealthAssessment["scopes"];
  now?: Date;
  redrive?: typeof handleRedriveDlqCommand;
  log?: (line: string) => void;
}): Promise<Array<{ cacheDir: string; requeued: number }>> {
  const now = input.now ?? new Date();
  const redrive = input.redrive ?? handleRedriveDlqCommand;
  const drained: Array<{ cacheDir: string; requeued: number }> = [];
  for (const scope of input.scopes) {
    if (scope.registryStatus !== "active") continue;
    const spilled = scope.outbox.dlqByErrorKind[AUTO_REDRIVE_ERROR_KIND] ?? 0;
    if (spilled <= 0) continue;
    if (scope.outbox.capFraction >= AUTO_REDRIVE_MAX_CAP_FRACTION) {
      input.log?.(`auto-redrive deferred for ${scope.cacheDir}: outbox at ${Math.round(scope.outbox.capFraction * 100)}% of cap`);
      continue;
    }
    const last = lastAutoRedriveAt.get(scope.cacheDir);
    if (last !== undefined && now.getTime() - last < AUTO_REDRIVE_COOLDOWN_MS) continue;
    lastAutoRedriveAt.set(scope.cacheDir, now.getTime());
    try {
      // `force` is ours to pass: we ARE the daemon the live-daemon guard protects against, and
      // the cycle that just finished still holds single-flight while this runs.
      const result = await redrive({
        flags: {
          apply: true,
          force: true,
          cacheDir: scope.cacheDir,
          homeDir: input.home,
          errorKind: AUTO_REDRIVE_ERROR_KIND
        },
        now
      });
      drained.push({ cacheDir: scope.cacheDir, requeued: result.requeued });
      input.log?.(`auto-redrive ${scope.cacheDir}: requeued ${result.requeued}, skipped ${result.skipped}, archived ${result.archived}`);
    } catch (error) {
      input.log?.(`auto-redrive failed for ${scope.cacheDir}: ${errMsg(error)}`);
    }
  }
  return drained;
}

export interface SyncStatusCommandInput {
  flags: Record<string, unknown>;
  now?: Date;
  env?: NodeJS.ProcessEnv;
  /**
   * Judge the calling process too: report its own `SERAI_SYNC_DAEMON=0` opt-out and an outbox under
   * `cwd` whose scope nobody registered. Only the operator-facing `hub sync-status` and `hub doctor`
   * pass this. The daemon's own verdict must not blame itself, and handler-level callers stay
   * independent of the directory they happen to run in.
   */
  probeCaller?: boolean;
  /** Repository directory whose cache dir the caller probe inspects. Default `process.cwd()`. */
  cwd?: string;
  /** Test seam for the desktop channel. Still subject to `shouldNotifyDesktop`. */
  notifyDesktop?: (kind: SyncVerdictNotificationKind, snapshot: SyncVerdictSnapshot) => void;
}

type SyncHealthVerdict = "ok" | "warn" | "crit";
/**
 * `draining` is a read-side verdict only: the registration is old enough to read stale or dead, but
 * the outbox still has queued or recently drained work, so the daemon is keeping the scope. It
 * never changes `lastSeenAt`, which stays a record of session presence.
 */
type RegistryScopeStatus = "active" | "draining" | "stale" | "dead";
type RegisteredSyncScope = SyncScope & { lastSeenAt: string };

interface SyncHealthFinding {
  verdict: SyncHealthVerdict;
  reason: string;
}

export interface SyncHealth {
  verdict: SyncHealthVerdict;
  reasons: string[];
}

interface SyncStatusScopePayload {
  cacheDir: string;
  workspaceId: string;
  projectId?: string;
  lastSeenAt: string;
  registryStatus: RegistryScopeStatus;
  lastSeenAgeMs?: number;
  snapshotPath: string;
  snapshotExists: boolean;
  snapshotSyncedAt?: string;
  snapshotAgeMs?: number;
  snapshotMtimeAgeMs?: number;
  lastCycleStartedAt?: string;
  lastCycleStartedAgeMs?: number;
  lastCycleCompletedAt?: string;
  lastCycleCompletedAgeMs?: number;
  cyclePending: boolean;
  lastSuccessAt?: string;
  lastSuccessAgeMs?: number;
  lastError?: string;
  consecutiveErrors: number;
  outboxDepth: number;
  outboxDepthExact: boolean;
  outbox: {
    depth: number;
    lastPushedSeq: number;
    legacy: { exists: boolean; bytes: number };
    segments: { count: number; bytes: number };
    totalBytes: number;
    firstPending?: { seq: number; method: string; createdAt: string };
    firstPendingUnknown?: true;
    inspectionByteBudget?: number;
    inspectionBytesConsumed?: number;
    dlqCount: number;
    dlqBytes: number;
    dlqGenerations: number;
    /** DLQ population split by errorKind. "capacity" = recoverable cap-spills (redrivable),
     * kept out of any "permanent failure" total. */
    dlqByErrorKind: Record<string, number>;
    /** Total outbox bytes as a fraction of the byte cap; >= 0.9 is a hard crit. */
    capFraction: number;
    dlqLoss?: {
      droppedGenerations: number;
      droppedCount: number;
      droppedSeqRange?: { first: number; last: number };
      at: string;
      acknowledgedAt?: string;
    };
    retryEntries: Array<{
      seq: number;
      method: string;
      classification: string;
      attempts: number;
      lastError: string;
      lastAttemptAt: string;
    }>;
  };
  failureSearchDeadLetters: {
    count: number;
    byErrorKind: Record<string, number>;
    malformed: number;
    unreadable: boolean;
  };
  failureSearchQuarantine: { count: number; unreadable: boolean };
  drain: {
    lastAttemptAt?: string;
    lastAttemptAgeMs?: number;
    lastProgressAt?: string;
    lastProgressAgeMs?: number;
    classification?: string;
    ackedSeq?: number;
    pushed?: number;
    skipped?: number;
    skippedByReason?: Record<string, number>;
    flushBatchSize?: number;
    dlqGrowth?: number;
    firstBlocked?: {
      seq: number;
      method: string;
      classification: string;
      attempts?: number;
      error: string;
    };
    errors: Array<{ seq: number; method: string; error: string }>;
  };
  embeddingCacheSyncedAt?: string;
  embeddingCacheAgeMs?: number;
  embeddingCacheIssue?: string;
  health: SyncHealth;
}

export interface SyncHealthAssessment {
  health: SyncHealth & {
    counts: { ok: number; warn: number; crit: number };
  };
  daemon: SyncStatusPayload["daemon"];
  registry: SyncStatusPayload["registry"];
  scopes: SyncStatusScopePayload[];
}

interface SyncStatusPayload {
  generatedAt: string;
  network: "not-used";
  health: SyncHealth & {
    counts: { ok: number; warn: number; crit: number };
  };
  daemon: {
    pidPath: string;
    pid?: number;
    startedAt?: string;
    heartbeatAt?: string;
    heartbeatAgeMs?: number;
    stale: boolean;
    /** Last time the daemon actually pushed (or verified queue-empty); the honest-heartbeat
     * signal the plain heartbeat lacked during the Jul 14 outage. */
    lastSuccessfulPushAt?: string;
    lastSuccessfulPushAgeMs?: number;
    /** Fresh heartbeat but push-progress stale past the crit threshold while work is pending. */
    pushWedged: boolean;
    /**
     * W1-C: the personal-tree skill watcher (`~/.agents/skills`) this daemon runs, plus the last
     * skill cycle it completed. `status` is cross-checked against daemon liveness, so an orphaned
     * state file left by a crash reads `off` rather than claiming to be watching.
     */
    skillWatch: {
      status: "watching" | "polling" | "off";
      root?: string;
      detail?: string;
      updatedAt?: string;
      lastCycle?: SkillWatchState["lastCycle"];
    };
  };
  registry: {
    path: string;
    scopeCount: number;
  };
  freshnessTelemetry: {
    scope: "process-local";
    snapshot: ReturnType<typeof snapshotProcessFacetFreshnessTelemetry>;
  };
  pushState: {
    path: string;
    persisted?: ReturnType<typeof readSyncVerdictSnapshot>;
    refreshed?: ReturnType<typeof readSyncVerdictSnapshot>;
    record?: SyncStatusSignalRecord;
    notification?: SyncVerdictNotificationKind;
    verdict: SyncHealthVerdict | "unknown" | "unknown-stale";
    reasons: string[];
    outboxDepth: number;
    dlqCount: number;
    stale: boolean;
    staleReason?: "basis-missing" | "evaluated-at-expired" | "evaluated-at-invalid" | "last-pushed-seq-advanced";
    basisShape?: "aggregate-only" | "per-scope";
    agreesWithPull: boolean;
  };
  scopes: SyncStatusScopePayload[];
}

export interface CacheDoctorCommandInput {
  flags: Record<string, unknown>;
  now?: Date;
  cwd?: string;
}

interface CacheDoctorFix {
  action: "prune-stale-registry-scope" | "prune-missing-cachedir-scope" | "compact-outbox-through-high-water";
  target: string;
  applied: boolean;
  reason: string;
  details?: Record<string, unknown>;
}

const SCOPE_STALE_MS = 60 * 60 * 1000;
const SCOPE_DEAD_MS = 7 * 24 * 60 * 60 * 1000;
const CYCLE_PENDING_WARN_MS = 5 * 60 * 1000;
const CYCLE_PENDING_CRIT_MS = 30 * 60 * 1000;
const SNAPSHOT_WARN_MS = 60 * 60 * 1000;
const SNAPSHOT_CRIT_MS = 24 * 60 * 60 * 1000;
const LAST_SUCCESS_WARN_MS = 15 * 60 * 1000;
const LAST_SUCCESS_CRIT_MS = 2 * 60 * 60 * 1000;
const EMBEDDING_WARN_MS = 24 * 60 * 60 * 1000;
const EMBEDDING_CRIT_MS = 48 * 60 * 60 * 1000;
const OUTBOX_DEPTH_WARN = 1_000;
const OUTBOX_DEPTH_CRIT = 10_000;
const OUTBOX_PROGRESS_WARN_MS = 5 * 60 * 1000;
const OUTBOX_PROGRESS_CRIT_MS = 30 * 60 * 1000;
const CACHE_DOCTOR_STALE_SCOPE_MS = 60 * 60 * 1000;
const JSON_HEADER_BYTES = 4 * 1024;
const OUTBOX_HEADER_BYTES = 64 * 1024;

const HEALTH_RANK: Record<SyncHealthVerdict, number> = { ok: 0, warn: 1, crit: 2 };

function noteFinding(findings: SyncHealthFinding[], verdict: SyncHealthVerdict, reason: string): void {
  findings.push({ verdict, reason });
}

// Reasons are surfaced severity-first (stable within a rank) so the single line every
// consumer shows — the desktop notification body, the war-room payload, the joined scope
// summary — is the reason the verdict is what it is. Findings arrive in collection order
// (daemon-level first), which used to headline a cosmetic "pidfile absent" warn on an alert
// that was actually critical because of a DLQ cap spill three reasons down.
function resolveHealth(findings: SyncHealthFinding[]): SyncHealth {
  let verdict: SyncHealthVerdict = "ok";
  for (const finding of findings) {
    if (HEALTH_RANK[finding.verdict] > HEALTH_RANK[verdict]) verdict = finding.verdict;
  }
  // Array.prototype.sort is stable, so equal-rank findings keep their collection order.
  const ranked = [...findings].sort((left, right) => HEALTH_RANK[right.verdict] - HEALTH_RANK[left.verdict]);
  return { verdict, reasons: ranked.map((finding) => finding.reason) };
}

function newestIso(values: Array<string | undefined>): string | undefined {
  return values
    .filter((value): value is string => typeof value === "string" && Number.isFinite(Date.parse(value)))
    .sort((left, right) => Date.parse(right) - Date.parse(left))[0];
}

/** Compact durable sync signal consumed by the operator attention layer. */
export interface SyncStatusSignalRecord {
  verdict: SyncHealthVerdict;
  topReasons: string[];
  outboxDepth: number;
  dlqDepth: number;
  lastDrainProgressAt: string | null;
  computedAt: string;
  basis?: SyncVerdictBasis;
}

export function buildSyncStatusSignalRecord(
  assessment: SyncHealthAssessment,
  computedAt: string
): SyncStatusSignalRecord {
  return {
    verdict: assessment.health.verdict,
    topReasons: assessment.health.reasons.slice(0, 3),
    outboxDepth: assessment.scopes.reduce((total, scope) => total + scope.outboxDepth, 0),
    dlqDepth: assessment.scopes.reduce((total, scope) => total + scope.outbox.dlqCount, 0),
    lastDrainProgressAt: newestIso(assessment.scopes.map((scope) => scope.drain.lastProgressAt)) ?? null,
    computedAt,
    basis: {
      ackedSeq: Math.max(0, ...assessment.scopes.map((scope) => scope.drain.ackedSeq ?? 0)),
      lastPushedSeq: Math.max(0, ...assessment.scopes.map((scope) => scope.outbox.lastPushedSeq)),
      evaluatedAt: computedAt,
      // SyncScope declares cacheDir as the registry identity, and assessSyncHealth
      // preserves that exact identity on every returned scope.
      scopes: assessment.scopes.map((scope) => ({
        scopeKey: scope.cacheDir,
        ackedSeq: Math.max(0, scope.drain.ackedSeq ?? 0),
        lastPushedSeq: Math.max(0, scope.outbox.lastPushedSeq)
      }))
    }
  };
}

function signalRecordFromSnapshot(snapshot: SyncVerdictSnapshot): SyncStatusSignalRecord {
  return {
    verdict: snapshot.verdict,
    topReasons: snapshot.reasons.slice(0, 3),
    outboxDepth: snapshot.outboxDepth,
    dlqDepth: snapshot.dlqCount,
    lastDrainProgressAt: snapshot.lastDrainProgressAt ?? null,
    computedAt: snapshot.evaluatedAt,
    ...(snapshot.basis ? { basis: snapshot.basis } : {})
  };
}

export function recordSyncStatusSignal(input: {
  home: string;
  signal: SyncStatusSignalRecord;
  now?: Date;
  emitWarRoomEvent?: (kind: SyncVerdictNotificationKind, snapshot: SyncVerdictSnapshot) => void;
  notifyDesktop?: (kind: SyncVerdictNotificationKind, snapshot: SyncVerdictSnapshot) => void;
}): { record: SyncStatusSignalRecord; snapshot: SyncVerdictSnapshot; notification?: SyncVerdictNotificationKind } {
  const result = recordSyncVerdict({
    path: syncVerdictStatusPath(input.home),
    now: input.now,
    observation: {
      verdict: input.signal.verdict,
      reasons: input.signal.topReasons.slice(0, 3),
      outboxDepth: input.signal.outboxDepth,
      dlqCount: input.signal.dlqDepth,
      basis: input.signal.basis ?? {
        ackedSeq: 0,
        lastPushedSeq: 0,
        evaluatedAt: input.signal.computedAt
      },
      ...(input.signal.lastDrainProgressAt ? { lastDrainProgressAt: input.signal.lastDrainProgressAt } : {})
    },
    ...(input.emitWarRoomEvent ? { emitWarRoomEvent: input.emitWarRoomEvent } : {}),
    ...(input.notifyDesktop ? { notifyDesktop: input.notifyDesktop } : {})
  });
  return {
    record: signalRecordFromSnapshot(result.snapshot),
    snapshot: result.snapshot,
    ...(result.notification ? { notification: result.notification } : {})
  };
}

/**
 * A desktop notification is addressed to the human sitting at THIS machine, so it may only be
 * raised by a run that owns this machine's home. Anything driving a throwaway home — the vitest
 * suite, a bench cell, a worktree lane — produces fixture-shaped verdicts ("outbox 3, DLQ 0")
 * that are indistinguishable from a real incident once they land in Notification Center, and it
 * has no standing to interrupt the operator at all. `SERAI_DESKTOP_NOTIFY=0` silences the channel
 * outright; `=1` forces it on for a supervised daemon launched under a different HOME.
 */
export function shouldNotifyDesktop(input: {
  home: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): boolean {
  if ((input.platform ?? process.platform) !== "darwin") return false;
  const toggle = (input.env ?? process.env).SERAI_DESKTOP_NOTIFY?.trim().toLowerCase();
  if (toggle === "0" || toggle === "false" || toggle === "off") return false;
  if (toggle === "1" || toggle === "true" || toggle === "on") return true;
  return resolve(input.home) === resolve(homedir());
}

/** Title + body for one verdict transition. Pure so the copy itself is pinned by tests. */
export function syncVerdictNotificationText(
  kind: SyncVerdictNotificationKind,
  snapshot: { outboxDepth: number; dlqCount: number; reasons: string[] }
): { title: string; message: string } {
  // Recovery states its own outcome: `reasons` holds whatever findings survive at recovery
  // time (warns, typically), and echoing one of those under a "recovered" title reads as a
  // fresh problem rather than a resolution. On a crit, `reasons` is severity-ordered, so
  // reasons[0] is the reason the verdict is critical.
  const headline = kind === "recovery"
    ? "sync health returned to normal"
    : snapshot.reasons[0] ?? "sync health is critical";
  return {
    title: kind === "recovery" ? "Serai sync recovered" : "Serai sync critical",
    message: `${headline} (outbox ${snapshot.outboxDepth}, DLQ ${snapshot.dlqCount})`
  };
}

function notifySyncVerdictDesktop(kind: "crit" | "crit-reminder" | "recovery", snapshot: {
  outboxDepth: number;
  dlqCount: number;
  reasons: string[];
}): void {
  if (process.platform !== "darwin") return;
  const { title, message } = syncVerdictNotificationText(kind, snapshot);
  const child = spawn("osascript", ["-e", `display notification ${JSON.stringify(message)} with title ${JSON.stringify(title)}`], {
    detached: true,
    stdio: "ignore"
  });
  child.on("error", () => undefined);
  child.unref();
}

/** The desktop channel for `home`, or `undefined` when this run has no standing to interrupt. */
function desktopNotifierFor(
  home: string,
  env?: NodeJS.ProcessEnv
): typeof notifySyncVerdictDesktop | undefined {
  return shouldNotifyDesktop({ home, ...(env ? { env } : {}) }) ? notifySyncVerdictDesktop : undefined;
}

/**
 * The war-room level table (packages/core/src/war-room.ts classifyWarRoomExecutionLogLevel)
 * classifies on `status` / `decision` and has never read `verdict`, so a `crit` sync verdict
 * rendered at `info` beside routine chatter. A sync verdict is a SEVERITY, not a workflow status:
 * nothing is `blocked` or `failed` when the drain is merely behind, and fabricating one of those
 * strings would also collapse `crit` and `warn` onto the same rendered level. The table's FIRST
 * rule honours an explicit `logLevel` exactly so an emitter can state its own severity — so state
 * it, and leave `verdict` where it was for the readers that already parse it.
 */
export function syncHealthWarRoomLogLevel(verdict: SyncHealthVerdict): "error" | "warn" | undefined {
  // `ok` gets nothing: the derived level for a payload the table cannot classify is `info`, which
  // is exactly right for the healthy twin.
  if (verdict === "crit") return "error";
  if (verdict === "warn") return "warn";
  return undefined;
}

/**
 * Broadcast one sync-health verdict transition to every distinct project scope on this machine.
 * Extracted from persistPushVisibleVerdict so the payload it builds is testable directly instead
 * of only through a machine-shaped fixture.
 */
export function emitSyncHealthWarRoomEvents(
  store: HubStore,
  status: SyncStatusPayload,
  kind: SyncVerdictNotificationKind,
  snapshot: SyncVerdictSnapshot
): void {
  const seen = new Set<string>();
  const logLevel = syncHealthWarRoomLogLevel(snapshot.verdict);
  for (const scope of status.scopes) {
    if (!scope.projectId) continue;
    const scopeKey = `${scope.workspaceId}/${scope.projectId}`;
    if (seen.has(scopeKey)) continue;
    seen.add(scopeKey);
    try {
      store.emitWarRoomEvent({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        surface: "cli",
        eventType: "workflow_state_changed",
        title: kind === "recovery" ? "Sync health recovered" : "Sync health critical",
        safePayload: {
          kind: "sync-health-verdict",
          notification: kind,
          verdict: snapshot.verdict,
          ...(logLevel ? { logLevel } : {}),
          reasons: snapshot.reasons,
          outboxDepth: snapshot.outboxDepth,
          dlqCount: snapshot.dlqCount,
          lastDrainProgressAt: snapshot.lastDrainProgressAt
        },
        idempotencyKey: `sync-health:${kind}:${snapshot.lastNotificationAt ?? snapshot.evaluatedAt}`
      });
    } catch {
      // one unavailable project must not suppress the remaining best-effort emits
    }
  }
}

export function persistPushVisibleVerdict(
  home: string,
  store: HubStore,
  notifyDesktop: typeof notifySyncVerdictDesktop | undefined = desktopNotifierFor(home)
): SyncStatusPayload {
  const now = new Date();
  const status = buildSyncStatusPayload({ flags: { homeDir: home }, now });
  const signal = buildSyncStatusSignalRecord(status, now.toISOString());
  recordSyncStatusSignal({
    home,
    now,
    signal,
    emitWarRoomEvent: (kind, snapshot) => emitSyncHealthWarRoomEvents(store, status, kind, snapshot),
    ...(notifyDesktop ? { notifyDesktop } : {})
  });
  return status;
}

function scopeRegistryStatus(cacheDir: string, lastSeenAgeMs: number | undefined, now: Date): RegistryScopeStatus {
  if (!existsSync(cacheDir)) return "dead";
  if (lastSeenAgeMs !== undefined && lastSeenAgeMs <= SCOPE_STALE_MS) return "active";
  // Same rule the daemon and cache-doctor use to keep a scope whose registration is old: work that
  // is queued and still moving, or drained inside the stale window. Stalled work does not count.
  if (syncScopeHasOutboxWork({ cacheDir }, now, SCOPE_STALE_MS)) return "draining";
  return lastSeenAgeMs === undefined || lastSeenAgeMs > SCOPE_DEAD_MS ? "dead" : "stale";
}

function addAgeFinding(
  findings: SyncHealthFinding[],
  input: { ageMs: number | undefined; missingReason?: string; warnMs: number; critMs: number; label: string }
): void {
  if (input.ageMs === undefined) {
    if (input.missingReason) noteFinding(findings, "warn", input.missingReason);
    return;
  }
  if (input.ageMs > input.critMs) {
    noteFinding(findings, "crit", `${input.label} age ${input.ageMs}ms exceeds ${input.critMs}ms`);
  } else if (input.ageMs > input.warnMs) {
    noteFinding(findings, "warn", `${input.label} age ${input.ageMs}ms exceeds ${input.warnMs}ms`);
  }
}

interface OutboxSegmentMetadata {
  startSeq: number;
  file: string;
  path: string;
  bytes: number;
}

interface LegacyOutboxMetadata {
  path: string;
  exists: boolean;
  bytes: number;
}

interface CheapOutboxRecord {
  seq: number;
  method: string;
  createdAt: string;
}

interface QueueInspectionBudget {
  limit: number;
  consumed: number;
}

interface OutboxScanResult {
  complete: boolean;
  matched: boolean;
}

interface OutboxHighWaterScanResult {
  highWater: number;
  complete: boolean;
}

export const DEFAULT_SYNC_STATUS_BYTE_BUDGET = 4 * 1024 * 1024;

function readBoundedPrefix(path: string, maxBytes: number): string | undefined {
  if (!existsSync(path)) return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buffer = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function readHeaderSyncedAt(path: string, bodyKey: "dataset" | "vectors"): string | undefined {
  const prefix = readBoundedPrefix(path, JSON_HEADER_BYTES);
  if (!prefix) return undefined;
  const bodyOffset = prefix.indexOf(`"${bodyKey}"`);
  if (bodyOffset < 0) return undefined;
  const match = /"syncedAt"\s*:\s*"([^"\\]+)"/.exec(prefix.slice(0, bodyOffset));
  if (!match || !Number.isFinite(Date.parse(match[1]!))) return undefined;
  return match[1];
}

function fileMtime(path: string): Date | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return statSync(path).mtime;
  } catch {
    return undefined;
  }
}

function listOutboxSegmentMetadata(cacheDir: string): OutboxSegmentMetadata[] {
  const dir = join(cacheDir, "outbox.segments");
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir)
      .flatMap((file) => {
        const match = /^(\d{20})\.jsonl$/.exec(file);
        const startSeq = match ? Number(match[1]) : 0;
        if (!Number.isSafeInteger(startSeq) || startSeq < 1) return [];
        const path = join(dir, file);
        try {
          return [{ startSeq, file, path, bytes: statSync(path).size }];
        } catch {
          return [{ startSeq, file, path, bytes: 0 }];
        }
      })
      .sort((left, right) => left.startSeq - right.startSeq);
  } catch {
    return [];
  }
}

function legacyOutboxMetadata(cacheDir: string): LegacyOutboxMetadata {
  const path = join(cacheDir, "outbox.jsonl");
  if (!existsSync(path)) return { path, exists: false, bytes: 0 };
  try {
    return { path, exists: true, bytes: statSync(path).size };
  } catch {
    return { path, exists: true, bytes: 0 };
  }
}

function parseCheapOutboxRecord(line: string): CheapOutboxRecord | undefined {
  try {
    const record = JSON.parse(line) as Partial<CheapOutboxRecord> | null;
    if (!record || !Number.isSafeInteger(record.seq) || typeof record.method !== "string" || typeof record.createdAt !== "string") {
      return undefined;
    }
    return { seq: record.seq!, method: record.method, createdAt: record.createdAt };
  } catch {
    return undefined;
  }
}

function scanOutboxLines(
  path: string,
  visit: (line: string) => boolean,
  budget: QueueInspectionBudget
): OutboxScanResult {
  if (!existsSync(path)) return { complete: true, matched: false };
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buffer = Buffer.allocUnsafe(OUTBOX_HEADER_BYTES);
    const decoder = new StringDecoder("utf8");
    let position = 0;
    let carry = "";
    while (true) {
      const remaining = budget.limit - budget.consumed;
      if (remaining <= 0) return { complete: false, matched: false };
      const requested = Math.min(buffer.length, remaining);
      const bytesRead = readSync(fd, buffer, 0, requested, position);
      if (bytesRead === 0) break;
      budget.consumed += bytesRead;
      position += bytesRead;
      const lines = `${carry}${decoder.write(buffer.subarray(0, bytesRead))}`.split("\n");
      carry = lines.pop() ?? "";
      for (const line of lines) if (visit(line)) return { complete: true, matched: true };
    }
    carry += decoder.end();
    if (carry && visit(carry)) return { complete: true, matched: true };
    return { complete: true, matched: false };
  } catch {
    return { complete: false, matched: false };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function findFirstOutboxRecordAfter(
  path: string,
  afterSeq: number,
  budget: QueueInspectionBudget
): { record?: CheapOutboxRecord; complete: boolean } {
  let first: CheapOutboxRecord | undefined;
  const scan = scanOutboxLines(path, (line) => {
    const record = line ? parseCheapOutboxRecord(line) : undefined;
    if (!record || record.seq <= afterSeq) return false;
    first = record;
    return true;
  }, budget);
  return { ...(first ? { record: first } : {}), complete: scan.complete };
}

function readOutboxNextSeq(cacheDir: string): number | undefined {
  const prefix = readBoundedPrefix(join(cacheDir, "outbox.seq.json"), JSON_HEADER_BYTES);
  if (!prefix) return undefined;
  try {
    const parsed = JSON.parse(prefix) as { schemaVersion?: unknown; nextSeq?: unknown };
    return (parsed.schemaVersion === 1 || parsed.schemaVersion === 2) &&
      Number.isSafeInteger(parsed.nextSeq) && Number(parsed.nextSeq) >= 1
      ? Number(parsed.nextSeq)
      : undefined;
  } catch {
    return undefined;
  }
}

function fallbackOutboxHighWater(
  legacy: LegacyOutboxMetadata,
  segments: OutboxSegmentMetadata[],
  budget: QueueInspectionBudget
): OutboxHighWaterScanResult {
  const last = segments.at(-1);
  const candidates = [
    ...(legacy.exists ? [{ path: legacy.path, startSeq: 0 }] : []),
    ...(last ? [{ path: last.path, startSeq: last.startSeq }] : [])
  ];
  let highWater = 0;
  let complete = true;
  for (const candidate of candidates) {
    const scanned = fallbackOutboxFileHighWater(candidate.path, candidate.startSeq, budget);
    highWater = Math.max(highWater, scanned.highWater);
    complete = complete && scanned.complete;
  }
  return { highWater, complete };
}

function fallbackOutboxFileHighWater(
  path: string,
  startSeq: number,
  budget: QueueInspectionBudget
): OutboxHighWaterScanResult {
  let lineCount = 0;
  let highestParsed = 0;
  const scanned = scanOutboxLines(path, (line) => {
    if (!line) return false;
    lineCount += 1;
    const record = parseCheapOutboxRecord(line);
    if (record && record.seq > highestParsed) highestParsed = record.seq;
    return false;
  }, budget);
  if (!scanned.complete) return { highWater: Math.max(startSeq, highestParsed), complete: false };
  // Invalid/torn lines still occupy possible sequence slots. Counting them keeps
  // this conservative: the fallback is explicitly an upper bound, never exact.
  const lineCountBound = startSeq > 0 ? startSeq + Math.max(0, lineCount - 1) : lineCount;
  return { highWater: Math.max(startSeq, highestParsed, lineCountBound), complete: true };
}

function findFirstPending(
  legacy: LegacyOutboxMetadata,
  segments: OutboxSegmentMetadata[],
  lastPushedSeq: number,
  budget: QueueInspectionBudget
): { record?: CheapOutboxRecord; unknown: boolean } {
  const legacyResult = legacy.exists
    ? findFirstOutboxRecordAfter(legacy.path, lastPushedSeq, budget)
    : { complete: true };
  let first = legacyResult.record;
  let complete = legacyResult.complete;
  for (const [index, segment] of segments.entries()) {
    if (first?.seq === lastPushedSeq + 1) break;
    if (first && segment.startSeq >= first.seq) break;
    const next = segments[index + 1];
    if (next && next.startSeq <= lastPushedSeq + 1) continue;
    const candidate = findFirstOutboxRecordAfter(segment.path, lastPushedSeq, budget);
    complete = complete && candidate.complete;
    if (candidate.record && (!first || candidate.record.seq < first.seq)) first = candidate.record;
    if (!candidate.complete && !candidate.record) break;
  }
  return {
    ...(first ? { record: first } : {}),
    unknown: !complete && first?.seq !== lastPushedSeq + 1
  };
}

function syncStatusByteBudget(env: NodeJS.ProcessEnv): number {
  const raw = env.SERAI_SYNC_STATUS_BYTE_BUDGET?.trim();
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_SYNC_STATUS_BYTE_BUDGET;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : DEFAULT_SYNC_STATUS_BYTE_BUDGET;
}

function buildScopeStatus(
  scope: RegisteredSyncScope,
  now: Date,
  inspectionBudget: QueueInspectionBudget
): SyncStatusScopePayload {
  const snapshotPath = join(scope.cacheDir, "snapshot.json");
  const state = readSyncState(scope.cacheDir);
  const snapshotMtime = fileMtime(snapshotPath);
  const snapshotSyncedAt = readHeaderSyncedAt(snapshotPath, "dataset") ?? snapshotMtime?.toISOString();
  // Sharded cache first (bounded manifest prefix); the legacy single file until it is migrated.
  const embeddingManifestPath = embeddingCacheManifestPath(scope.cacheDir);
  const embeddingPath = join(scope.cacheDir, "embeddings", "vectors.json");
  const embeddingSyncedAt = readEmbeddingCacheSyncedAt(scope.cacheDir)
    ?? readHeaderSyncedAt(embeddingPath, "vectors")
    ?? fileMtime(embeddingManifestPath)?.toISOString()
    ?? fileMtime(embeddingPath)?.toISOString();
  const legacy = legacyOutboxMetadata(scope.cacheDir);
  const segments = listOutboxSegmentMetadata(scope.cacheDir);
  const nextSeq = readOutboxNextSeq(scope.cacheDir);
  const fallbackHighWater = nextSeq === undefined
    ? fallbackOutboxHighWater(legacy, segments, inspectionBudget)
    : undefined;
  const outboxHighWater = nextSeq !== undefined
    ? nextSeq - 1
    : fallbackHighWater!.highWater;
  const outboxHighWaterKnown = nextSeq !== undefined || fallbackHighWater?.complete === true;
  const outboxDepth = Math.max(0, outboxHighWater - state.lastPushedSeq);
  // Primary sidecar v2 reserves seq before appending the body, and older queues
  // can also contain triaged gaps. Therefore a positive high-water span is only
  // a conservative upper bound; proving contiguity would require an O(queue)
  // scan on every supposedly cheap status read. Zero is exact only when the
  // recognized sidecar and pushed state agree on the same next sequence.
  const outboxDepthExact = nextSeq !== undefined && nextSeq === state.lastPushedSeq + 1;
  const dlq = readOutboxDlqStats(scope.cacheDir);
  const retryState = readOutboxRetryState(scope.cacheDir);
  const failureSearchDeadLetters = summarizeFailureSearchOutboxDeadLetters(scope.cacheDir);
  const failureSearchQuarantine = summarizeFailureSearchOutboxQuarantine(scope.cacheDir);
  const lastSeenAgeMs = isoAgeMs(scope.lastSeenAt, now);
  const snapshotAgeMs = isoAgeMs(snapshotSyncedAt, now);
  const lastCycleStartedMs = isoAgeMs(state.lastCycleStartedAt, now);
  const lastCycleCompletedMs = isoAgeMs(state.lastCycleCompletedAt, now);
  const lastSuccessAt = state.lastSuccessAt ?? state.lastSyncedAt;
  const lastSuccessAgeMs = isoAgeMs(lastSuccessAt, now);
  const lastDrainAttemptAgeMs = isoAgeMs(state.lastDrainAttemptAt, now);
  const lastDrainProgressAgeMs = isoAgeMs(state.lastDrainProgressAt, now);
  const cyclePending = Boolean(
    state.lastCycleStartedAt &&
    (!state.lastCycleCompletedAt || Date.parse(state.lastCycleStartedAt) > Date.parse(state.lastCycleCompletedAt))
  );
  const registryStatus = scopeRegistryStatus(scope.cacheDir, lastSeenAgeMs, now);
  const findings: SyncHealthFinding[] = [];

  switch (registryStatus) {
    case "dead":
      noteFinding(findings, "crit", existsSync(scope.cacheDir) ? "registry scope is dead" : "cache dir is missing");
      break;
    case "stale":
      noteFinding(findings, "warn", `registry scope stale for ${lastSeenAgeMs ?? "unknown"}ms`);
      break;
    case "draining":
    case "active":
      // No registration finding: the outbox findings below judge how the drain itself is going.
      break;
    default:
      registryStatus satisfies never;
  }
  if (!existsSync(snapshotPath)) noteFinding(findings, "crit", "snapshot cache is absent");
  addAgeFinding(findings, { ageMs: snapshotAgeMs, warnMs: SNAPSHOT_WARN_MS, critMs: SNAPSHOT_CRIT_MS, label: "snapshot", missingReason: "snapshot age unknown" });
  addAgeFinding(findings, { ageMs: lastSuccessAgeMs, warnMs: LAST_SUCCESS_WARN_MS, critMs: LAST_SUCCESS_CRIT_MS, label: "last successful sync", missingReason: "last successful sync absent" });
  addAgeFinding(findings, { ageMs: isoAgeMs(embeddingSyncedAt, now), warnMs: EMBEDDING_WARN_MS, critMs: EMBEDDING_CRIT_MS, label: "embedding cache", missingReason: "embedding cache absent" });
  const embeddingIssue = describeEmbeddingCacheSyncIssue(readEmbeddingCacheSyncState(scope.cacheDir));
  if (embeddingIssue) noteFinding(findings, "warn", embeddingIssue);
  if (cyclePending) {
    if (lastCycleStartedMs === undefined || lastCycleStartedMs > CYCLE_PENDING_CRIT_MS) {
      noteFinding(findings, "crit", `sync cycle pending for ${lastCycleStartedMs ?? "unknown"}ms`);
    } else if (lastCycleStartedMs > CYCLE_PENDING_WARN_MS) {
      noteFinding(findings, "warn", `sync cycle pending for ${lastCycleStartedMs}ms`);
    }
  }
  if ((state.consecutiveErrors ?? 0) >= 3) noteFinding(findings, "crit", `${state.consecutiveErrors} consecutive sync errors`);
  else if ((state.consecutiveErrors ?? 0) > 0) noteFinding(findings, "warn", `${state.consecutiveErrors} consecutive sync error(s)`);
  if (!outboxHighWaterKnown) {
    noteFinding(
      findings,
      "warn",
      `outbox depth unknown because the bounded fallback scan did not complete within ${inspectionBudget.limit} bytes`
    );
  }
  if (outboxDepth > OUTBOX_DEPTH_CRIT) noteFinding(findings, "crit", `outbox depth ${outboxDepth} exceeds ${OUTBOX_DEPTH_CRIT}`);
  else if (outboxDepth > OUTBOX_DEPTH_WARN) noteFinding(findings, "warn", `outbox depth ${outboxDepth} exceeds ${OUTBOX_DEPTH_WARN}`);
  if (outboxDepth > 0) {
    addAgeFinding(findings, {
      ageMs: lastDrainProgressAgeMs ?? lastDrainAttemptAgeMs,
      warnMs: OUTBOX_PROGRESS_WARN_MS,
      critMs: OUTBOX_PROGRESS_CRIT_MS,
      label: "outbox drain progress",
      missingReason: "outbox has pending records but no drain progress"
    });
  }
  if (state.outboxDrain?.classification === "flush-deferred" || state.outboxDrain?.classification === "replay-deferred") {
    noteFinding(findings, "crit", `outbox drain ${state.outboxDrain.classification}`);
  } else if (state.outboxDrain?.classification === "completed-with-errors") {
    noteFinding(findings, "warn", "outbox drain completed with errors");
  } else if (state.outboxDrain?.classification === "falling-behind") {
    noteFinding(findings, "warn", "outbox drain falling-behind");
  }
  if (state.outboxDrain?.firstBlocked) noteFinding(findings, "crit", `outbox blocked at seq ${state.outboxDrain.firstBlocked.seq}`);
  if ((state.outboxDrain?.dlqGrowth ?? 0) > 0) noteFinding(findings, "warn", `outbox DLQ grew by ${state.outboxDrain!.dlqGrowth}`);
  if ((dlq.loss?.droppedGenerations ?? 0) > 0) {
    if (dlq.loss?.acknowledgedAt) {
      noteFinding(findings, "ok", `outbox DLQ drop acknowledged (${dlq.loss.droppedGenerations} generation(s))`);
    } else {
      noteFinding(findings, "warn", `outbox DLQ dropped ${dlq.loss!.droppedGenerations} generation(s)`);
    }
  }
  if (retryState.entries.length > 0) noteFinding(findings, "crit", `${retryState.entries.length} outbox retry record(s) pending`);
  if (failureSearchDeadLetters.unreadable) noteFinding(findings, "warn", "failure-search dead-letter file is unreadable");
  else if (failureSearchDeadLetters.count > 0) noteFinding(findings, "warn", `${failureSearchDeadLetters.count} failure-search dead letter(s) (permanent or attempts exhausted)`);
  if (failureSearchDeadLetters.malformed > 0) noteFinding(findings, "warn", `${failureSearchDeadLetters.malformed} malformed failure-search dead-letter line(s)`);
  if (failureSearchQuarantine.unreadable) noteFinding(findings, "warn", "failure-search quarantine file is unreadable");
  else if (failureSearchQuarantine.count > 0) noteFinding(findings, "warn", `${failureSearchQuarantine.count} unclassifiable failure-search line(s) quarantined`);
  // The Jul 14 signature: appends spilling to the DLQ because the outbox hit its cap.
  // These are recoverable, but a nonzero count means the queue is at its ceiling and
  // silently shedding writes — a hard crit that must never sit invisible again.
  const capacitySpilled = dlq.byErrorKind.capacity ?? 0;
  if (capacitySpilled > 0) {
    noteFinding(findings, "crit", `${capacitySpilled} record(s) spilled to the DLQ at the outbox cap — recover with 'hub cache:redrive-dlq'`);
  }

  const firstPending = outboxDepth > 0 || !outboxHighWaterKnown
    ? findFirstPending(legacy, segments, state.lastPushedSeq, inspectionBudget)
    : { unknown: false };
  const segmentBytes = segments.reduce((total, segment) => total + segment.bytes, 0);
  const totalBytes = legacy.bytes + segmentBytes;
  const capBytes = outboxCapBytes();
  const capFraction = capBytes > 0 ? totalBytes / capBytes : 0;
  // Approaching the byte cap: past 90% new appends are about to spill. Crit before that
  // happens so the operator can drain/redrive rather than discover the loss days later.
  if (capFraction >= 0.9) {
    noteFinding(findings, "crit", `outbox at ${Math.round(capFraction * 100)}% of its ${capBytes}-byte cap`);
  } else if (capFraction >= 0.75) {
    noteFinding(findings, "warn", `outbox at ${Math.round(capFraction * 100)}% of its ${capBytes}-byte cap`);
  }
  return {
    cacheDir: scope.cacheDir,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    lastSeenAt: scope.lastSeenAt,
    registryStatus,
    lastSeenAgeMs,
    snapshotPath,
    snapshotExists: existsSync(snapshotPath),
    snapshotSyncedAt,
    snapshotAgeMs,
    snapshotMtimeAgeMs: fileAgeMs(snapshotPath, now),
    lastCycleStartedAt: state.lastCycleStartedAt,
    lastCycleStartedAgeMs: lastCycleStartedMs,
    lastCycleCompletedAt: state.lastCycleCompletedAt,
    lastCycleCompletedAgeMs: lastCycleCompletedMs,
    cyclePending,
    lastSuccessAt,
    lastSuccessAgeMs,
    lastError: state.lastError,
    consecutiveErrors: state.consecutiveErrors ?? 0,
    outboxDepth,
    outboxDepthExact,
    outbox: {
      depth: outboxDepth,
      lastPushedSeq: state.lastPushedSeq,
      legacy: { exists: legacy.exists, bytes: legacy.bytes },
      segments: {
        count: segments.length,
        bytes: segmentBytes
      },
      totalBytes,
      capFraction,
      ...(firstPending.record ? {
        firstPending: {
          seq: firstPending.record.seq,
          method: firstPending.record.method,
          createdAt: firstPending.record.createdAt
        }
      } : {}),
      ...(firstPending.unknown ? {
        firstPendingUnknown: true as const,
        inspectionByteBudget: inspectionBudget.limit,
        inspectionBytesConsumed: inspectionBudget.consumed
      } : {}),
      dlqCount: dlq.count,
      dlqBytes: dlq.bytes,
      dlqGenerations: dlq.generations,
      dlqByErrorKind: dlq.byErrorKind,
      ...(dlq.loss ? {
        dlqLoss: {
          droppedGenerations: dlq.loss.droppedGenerations,
          droppedCount: dlq.loss.droppedCount,
          ...(dlq.loss.droppedSeqRange ? { droppedSeqRange: dlq.loss.droppedSeqRange } : {}),
          at: dlq.loss.at,
          ...(dlq.loss.acknowledgedAt ? { acknowledgedAt: dlq.loss.acknowledgedAt } : {})
        }
      } : {}),
      retryEntries: retryState.entries.slice(0, 5).map((entry) => ({
        seq: entry.seq,
        method: entry.method,
        classification: entry.classification,
        attempts: entry.attempts,
        lastError: entry.lastError,
        lastAttemptAt: entry.lastAttemptAt
      }))
    },
    failureSearchDeadLetters: {
      count: failureSearchDeadLetters.count,
      byErrorKind: failureSearchDeadLetters.byErrorKind,
      malformed: failureSearchDeadLetters.malformed,
      unreadable: failureSearchDeadLetters.unreadable
    },
    failureSearchQuarantine,
    drain: {
      lastAttemptAt: state.lastDrainAttemptAt,
      lastAttemptAgeMs: lastDrainAttemptAgeMs,
      lastProgressAt: state.lastDrainProgressAt,
      lastProgressAgeMs: lastDrainProgressAgeMs,
      classification: state.outboxDrain?.classification,
      ackedSeq: state.outboxDrain?.ackedSeq,
      pushed: state.outboxDrain?.pushed,
      skipped: state.outboxDrain?.skipped,
      skippedByReason: state.outboxDrain?.skippedByReason,
      flushBatchSize: state.outboxDrain?.flushBatchSize,
      dlqGrowth: state.outboxDrain?.dlqGrowth,
      firstBlocked: state.outboxDrain?.firstBlocked,
      errors: state.outboxDrain?.errors ?? []
    },
    embeddingCacheSyncedAt: embeddingSyncedAt,
    embeddingCacheAgeMs: isoAgeMs(embeddingSyncedAt, now),
    ...(embeddingIssue ? { embeddingCacheIssue: embeddingIssue } : {}),
    health: resolveHealth(findings)
  };
}

export function handleAcknowledgeDlqLossCommand(input: {
  flags: Record<string, unknown>;
  now?: Date;
}): unknown {
  const explicitCacheDir = typeof input.flags.cacheDir === "string" && input.flags.cacheDir.trim()
    ? resolve(input.flags.cacheDir)
    : undefined;
  const cacheDir = explicitCacheDir ?? resolveSeraiCacheDir(process.cwd());
  if (!cacheDir) {
    return { acknowledged: false, reason: "no-cache-dir" };
  }
  const acknowledgedAt = (input.now ?? new Date()).toISOString();
  const loss = acknowledgeOutboxDlqLoss(cacheDir, acknowledgedAt);
  if (!loss) {
    return { acknowledged: false, cacheDir, reason: "no-recorded-dlq-loss" };
  }
  return { acknowledged: true, cacheDir, loss };
}

export function assessSyncHealth(input: SyncStatusCommandInput): SyncHealthAssessment {
  const home = input.flags.homeDir ? String(input.flags.homeDir) : homedir();
  const now = input.now ?? new Date();
  const registryPath = syncScopeRegistryPath(home);
  const pidPath = daemonPidfilePath(home);
  const pid = readDaemonPidRecord(pidPath);
  const registry = readSyncScopeRegistry(registryPath);
  const heartbeatAgeMs = isoAgeMs(pid?.heartbeatAt, now);
  const daemonFindings: SyncHealthFinding[] = [];
  if (!pid) {
    noteFinding(daemonFindings, "warn", "sync daemon pidfile absent");
  } else if (heartbeatAgeMs === undefined) {
    noteFinding(daemonFindings, "warn", "sync daemon heartbeat absent");
  } else if (heartbeatAgeMs > DEFAULT_HEARTBEAT_TTL_MS * 2) {
    noteFinding(daemonFindings, "crit", `sync daemon heartbeat stale for ${heartbeatAgeMs}ms`);
  } else if (heartbeatAgeMs > DEFAULT_HEARTBEAT_TTL_MS) {
    noteFinding(daemonFindings, "warn", `sync daemon heartbeat stale for ${heartbeatAgeMs}ms`);
  }
  if (registry.scopes.length === 0) noteFinding(daemonFindings, "warn", "sync scope registry is empty");

  // W1-C: the skill watcher is daemon-owned state, so read it beside the pidfile — and resolve
  // its status through daemon liveness so a stale record from a crashed daemon cannot claim to be
  // watching. Reported, never a health finding: a home with no personal skills is not unhealthy.
  const skillWatchRecord = readSkillWatchState(home);
  const skillWatchStatus = resolveSkillWatchStatus(home, now);

  const inspectionBudget: QueueInspectionBudget = {
    limit: syncStatusByteBudget(input.env ?? process.env),
    consumed: 0
  };
  const scopes = registry.scopes.map((scope) => buildScopeStatus(scope, now, inspectionBudget));

  // Honest-heartbeat verdict at the daemon level: a fresh pidfile heartbeat is NOT proof
  // of progress. Cross it with the aggregate outbox depth — a daemon that has pushed
  // nothing for too long while operations are pending is wedged, exactly what beat for 4
  // days unnoticed on Jul 14.
  const aggregateOutboxDepth = scopes.reduce((total, scope) => total + scope.outboxDepth, 0);
  const lastSuccessfulPushAt = pid?.lastSuccessfulPushAt;
  const lastSuccessfulPushAgeMs = pid ? daemonPushProgressAgeMs(pid, now) : undefined;
  const pushWedged = Boolean(
    pid && aggregateOutboxDepth > 0 && lastSuccessfulPushAgeMs !== undefined && lastSuccessfulPushAgeMs > OUTBOX_PROGRESS_CRIT_MS
  );
  if (pid && aggregateOutboxDepth > 0 && lastSuccessfulPushAgeMs !== undefined) {
    if (lastSuccessfulPushAgeMs > OUTBOX_PROGRESS_CRIT_MS) {
      noteFinding(daemonFindings, "crit", `sync daemon made no push progress for ${lastSuccessfulPushAgeMs}ms while ${aggregateOutboxDepth} operation(s) are pending (wedged)`);
    } else if (lastSuccessfulPushAgeMs > OUTBOX_PROGRESS_WARN_MS) {
      noteFinding(daemonFindings, "warn", `sync daemon push progress stale for ${lastSuccessfulPushAgeMs}ms with ${aggregateOutboxDepth} operation(s) pending`);
    }
  }

  // SYNCDAEMON-0924-IDLE: the daemon idled out, every hooking session carried SERAI_SYNC_DAEMON=0,
  // and 1,454 writes queued for 4.7 h while this command only warned "pidfile absent" and
  // "registry is empty", because an unregistered outbox was invisible to it.
  const daemonLive = isDaemonLive(pidPath, now);
  const unregisteredBacklog = input.probeCaller ? unregisteredCallerBacklog(input.cwd, registry.scopes) : undefined;
  const queuedTotal = aggregateOutboxDepth + (unregisteredBacklog?.depth ?? 0);
  const callerOptedOut = input.probeCaller === true
    && syncDaemonSupervisionRefusal({ env: input.env ?? process.env, homeDir: home }) === "env-opt-out";
  if (unregisteredBacklog) {
    noteFinding(
      daemonFindings,
      "crit",
      `outbox ${unregisteredBacklog.cacheDir} has ${unregisteredBacklog.depth} queued operation(s) but its scope is not registered with the sync daemon, so nothing drains it`
    );
  }
  if (!daemonLive && queuedTotal > 0) {
    noteFinding(
      daemonFindings,
      "crit",
      `sync daemon is not running while ${queuedTotal} outbox operation(s) are queued` +
        (callerOptedOut ? "; SERAI_SYNC_DAEMON=0 in this process stops its hooks and session-start from restarting it" : "")
    );
  } else if (callerOptedOut && queuedTotal > 0) {
    noteFinding(
      daemonFindings,
      "warn",
      `daemon supervision is disabled in this process by SERAI_SYNC_DAEMON=0 while ${queuedTotal} outbox operation(s) are queued; ` +
        "they drain only while a daemon started elsewhere keeps this scope registered"
    );
  }

  const counts = { ok: 0, warn: 0, crit: 0 };
  const aggregateFindings = [...daemonFindings];
  for (const scope of scopes) {
    counts[scope.health.verdict] += 1;
    if (scope.health.verdict !== "ok") {
      const prefix = `${scope.registryStatus} scope ${scope.cacheDir}`;
      const reason = scope.health.reasons.slice(0, 3).join("; ");
      noteFinding(aggregateFindings, scope.health.verdict, reason ? `${prefix}: ${reason}` : prefix);
    }
  }
  const health = resolveHealth(aggregateFindings);
  return {
    health: { ...health, counts },
    daemon: {
      pidPath,
      pid: pid?.pid,
      startedAt: pid?.startedAt,
      heartbeatAt: pid?.heartbeatAt,
      heartbeatAgeMs,
      stale: Boolean(!pid || heartbeatAgeMs === undefined || heartbeatAgeMs > DEFAULT_HEARTBEAT_TTL_MS),
      ...(lastSuccessfulPushAt ? { lastSuccessfulPushAt } : {}),
      ...(lastSuccessfulPushAgeMs !== undefined ? { lastSuccessfulPushAgeMs } : {}),
      pushWedged,
      skillWatch: {
        status: skillWatchStatus,
        ...(skillWatchRecord?.root ? { root: skillWatchRecord.root } : {}),
        ...(skillWatchRecord?.detail ? { detail: skillWatchRecord.detail } : {}),
        ...(skillWatchRecord?.updatedAt ? { updatedAt: skillWatchRecord.updatedAt } : {}),
        ...(skillWatchRecord?.lastCycle ? { lastCycle: skillWatchRecord.lastCycle } : {})
      }
    },
    registry: {
      path: registryPath,
      scopeCount: registry.scopes.length
    },
    scopes
  };
}

/**
 * The calling repository's outbox backlog when no registry entry covers its cache dir, else
 * `undefined`. File reads only: the cache-dir walk plus the outbox sidecars.
 */
function unregisteredCallerBacklog(
  cwd: string | undefined,
  scopes: readonly RegisteredSyncScope[]
): { cacheDir: string; depth: number } | undefined {
  const cacheDir = resolveSeraiCacheDir(cwd ?? process.cwd());
  if (!cacheDir || !existsSync(cacheDir)) return undefined;
  // Real paths, so a registration made through one spelling of a symlinked path (/tmp vs
  // /private/tmp) still covers the caller's other spelling.
  const callerCacheDir = realPathOrResolved(cacheDir);
  if (scopes.some((scope) => realPathOrResolved(scope.cacheDir) === callerCacheDir)) return undefined;
  let depth: number;
  try {
    depth = outboxPendingDepth(cacheDir);
  } catch {
    return undefined;
  }
  return depth > 0 ? { cacheDir, depth } : undefined;
}

function realPathOrResolved(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function buildSyncStatusPayload(input: SyncStatusCommandInput): SyncStatusPayload {
  const home = input.flags.homeDir ? String(input.flags.homeDir) : homedir();
  const now = input.now ?? new Date();
  const assessment = assessSyncHealth({ ...input, now });
  const verdictPath = syncVerdictStatusPath(home);
  const persistedVerdict = readSyncVerdictSnapshot(verdictPath);
  const liveOutboxDepth = assessment.scopes.reduce((total, scope) => total + scope.outbox.depth, 0);
  const liveDlqCount = assessment.scopes.reduce((total, scope) => total + scope.outbox.dlqCount, 0);
  const liveLastPushedSeq = Math.max(0, ...assessment.scopes.map((scope) => scope.outbox.lastPushedSeq));
  const basisShape = persistedVerdict?.basis
    ? persistedVerdict.basis.scopes === undefined ? "aggregate-only" as const : "per-scope" as const
    : undefined;
  const persistedEvaluatedAt = persistedVerdict?.basis?.evaluatedAt;
  const persistedEvaluatedMs = persistedEvaluatedAt ? Date.parse(persistedEvaluatedAt) : Number.NaN;
  const perScopePushAdvanced = persistedVerdict?.basis?.scopes?.some((persistedScope) => {
    const liveScope = assessment.scopes.find((scope) => scope.cacheDir === persistedScope.scopeKey);
    return Boolean(liveScope && liveScope.outbox.lastPushedSeq > persistedScope.lastPushedSeq);
  }) ?? false;
  const unrecordedScopeHasProgress = persistedVerdict?.basis?.scopes !== undefined
    && assessment.scopes.some((liveScope) => (
      liveScope.outbox.lastPushedSeq > 0
      && !persistedVerdict.basis!.scopes!.some((scope) => scope.scopeKey === liveScope.cacheDir)
    ));
  const pushAdvanced = basisShape === "per-scope"
    ? perScopePushAdvanced || unrecordedScopeHasProgress
    : basisShape === "aggregate-only"
      ? liveLastPushedSeq > persistedVerdict!.basis!.lastPushedSeq
      : false;
  const staleReason = !persistedVerdict
    ? undefined
    : !persistedVerdict.basis
      ? "basis-missing" as const
      : !Number.isFinite(persistedEvaluatedMs)
        ? "evaluated-at-invalid" as const
        : now.getTime() - persistedEvaluatedMs > 2 * DEFAULT_SYNC_DAEMON_CYCLE_INTERVAL_MS
          ? "evaluated-at-expired" as const
          : pushAdvanced
          ? "last-pushed-seq-advanced" as const
          : undefined;
  const stale = staleReason !== undefined;
  return {
    generatedAt: now.toISOString(),
    network: "not-used",
    health: assessment.health,
    daemon: assessment.daemon,
    registry: assessment.registry,
    freshnessTelemetry: {
      scope: "process-local",
      snapshot: snapshotProcessFacetFreshnessTelemetry()
    },
    pushState: {
      path: verdictPath,
      ...(persistedVerdict ? { persisted: persistedVerdict } : {}),
      verdict: stale ? "unknown-stale" : persistedVerdict?.verdict ?? "unknown",
      reasons: stale ? [] : persistedVerdict?.reasons ?? [],
      outboxDepth: stale || !persistedVerdict ? liveOutboxDepth : persistedVerdict.outboxDepth,
      dlqCount: stale || !persistedVerdict ? liveDlqCount : persistedVerdict.dlqCount,
      stale,
      ...(staleReason ? { staleReason } : {}),
      ...(basisShape ? { basisShape } : {}),
      agreesWithPull: !stale && persistedVerdict?.verdict === assessment.health.verdict
    },
    scopes: assessment.scopes
  };
}

function sameScopeIdentity(left: RegisteredSyncScope, right: RegisteredSyncScope): boolean {
  return left.cacheDir === right.cacheDir && left.workspaceId === right.workspaceId && left.projectId === right.projectId;
}

function planOutboxCompaction(scope: RegisteredSyncScope): { compactableRecords: number; lastPushedSeq: number } | undefined {
  const state = readSyncState(scope.cacheDir);
  if (state.lastPushedSeq < 1) return undefined;
  const compactableRecords = readOutboxRecords(scope.cacheDir, 0)
    .filter((record) => record.seq <= state.lastPushedSeq)
    .length;
  return compactableRecords > 0 ? { compactableRecords, lastPushedSeq: state.lastPushedSeq } : undefined;
}

function fileAgeMs(path: string, now: Date): number | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return Math.max(0, now.getTime() - statSync(path).mtime.getTime());
  } catch {
    return undefined;
  }
}

function isoAgeMs(value: string | undefined, now: Date): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? Math.max(0, now.getTime() - parsed) : undefined;
}

export function handleSyncStatusCommand(input: SyncStatusCommandInput): unknown {
  const home = input.flags.homeDir ? String(input.flags.homeDir) : homedir();
  const now = input.now ?? new Date();
  const payload = buildSyncStatusPayload({ ...input, now });
  const notifyDesktop = shouldNotifyDesktop({ home, ...(input.env ? { env: input.env } : {}) })
    ? input.notifyDesktop ?? notifySyncVerdictDesktop
    : undefined;
  const persisted = recordSyncStatusSignal({
    home,
    now,
    signal: buildSyncStatusSignalRecord(payload, now.toISOString()),
    ...(notifyDesktop ? { notifyDesktop } : {})
  });
  const hadPersistedVerdict = payload.pushState.persisted !== undefined;
  return {
    ...payload,
    pushState: {
      ...payload.pushState,
      ...(hadPersistedVerdict ? { refreshed: persisted.snapshot } : { persisted: persisted.snapshot }),
      record: persisted.record,
      ...(persisted.notification ? { notification: persisted.notification } : {}),
      agreesWithPull: hadPersistedVerdict ? payload.pushState.agreesWithPull : true
    }
  };
}

export function handleCacheDoctorCommand(input: CacheDoctorCommandInput): unknown {
  const home = input.flags.homeDir ? String(input.flags.homeDir) : homedir();
  const cwd = input.cwd ?? (input.flags.projectRoot ? String(input.flags.projectRoot) : process.cwd());
  const now = input.now ?? new Date();
  const registryPath = syncScopeRegistryPath(home);
  const registry = readSyncScopeRegistry(registryPath);
  const missingCacheDirScopes = registry.scopes.filter((scope) => !existsSync(scope.cacheDir));
  const existingRegistry = {
    ...registry,
    scopes: registry.scopes.filter((scope) => existsSync(scope.cacheDir))
  };
  // Same rule as the daemon: an old registration alone never drops a scope with queued or recent
  // outbox work, since a SERAI_SYNC_DAEMON=0 writer never refreshes it.
  const prunedRegistry = pruneStaleSyncScopes(existingRegistry, now, CACHE_DOCTOR_STALE_SCOPE_MS, {
    isActive: (entry) => syncScopeHasOutboxWork(entry, now, CACHE_DOCTOR_STALE_SCOPE_MS)
  });
  const applyFixes = input.flags.fix === true && input.flags.dryRun !== true;
  const fixes: CacheDoctorFix[] = [];

  for (const scope of missingCacheDirScopes) {
    fixes.push({
      action: "prune-missing-cachedir-scope",
      target: scope.cacheDir,
      applied: applyFixes,
      reason: "cacheDir no longer exists on disk",
      details: { workspaceId: scope.workspaceId, projectId: scope.projectId }
    });
  }

  const staleScopes = existingRegistry.scopes.filter((scope) => !prunedRegistry.scopes.some((candidate) => sameScopeIdentity(scope, candidate)));
  for (const scope of staleScopes) {
    fixes.push({
      action: "prune-stale-registry-scope",
      target: scope.cacheDir,
      applied: applyFixes,
      reason: `lastSeenAt ${scope.lastSeenAt} is older than ${CACHE_DOCTOR_STALE_SCOPE_MS}ms and the outbox has no queued or recent work`,
      details: { workspaceId: scope.workspaceId, projectId: scope.projectId }
    });
  }
  if (applyFixes && (missingCacheDirScopes.length > 0 || staleScopes.length > 0)) {
    writeSyncScopeRegistry(registryPath, prunedRegistry);
  }

  const compactionScopes = applyFixes ? prunedRegistry.scopes : existingRegistry.scopes;
  for (const scope of compactionScopes) {
    const plan = planOutboxCompaction(scope);
    if (!plan) continue;
    const details: Record<string, unknown> = {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      compactableRecords: plan.compactableRecords,
      lastPushedSeq: plan.lastPushedSeq
    };
    if (applyFixes) {
      details.result = compactOutboxThroughHighWater(scope.cacheDir);
    }
    fixes.push({
      action: "compact-outbox-through-high-water",
      target: scope.cacheDir,
      applied: applyFixes,
      reason: "drop only outbox records already covered by sync.state.json lastPushedSeq",
      details
    });
  }

  const status = buildSyncStatusPayload({ flags: input.flags, now });
  const currentCacheDir = resolveSeraiCacheDir(cwd);
  return {
    generatedAt: now.toISOString(),
    mode: applyFixes ? "fix" : "dry-run",
    currentCacheDir,
    registry: {
      path: registryPath,
      beforeScopeCount: registry.scopes.length,
      afterScopeCount: status.registry.scopeCount,
      staleScopeCount: staleScopes.length,
      missingCacheDirScopeCount: missingCacheDirScopes.length
    },
    health: status.health,
    fixes,
    status
  };
}
