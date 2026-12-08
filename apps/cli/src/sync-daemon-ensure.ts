import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  isDaemonLive,
  isDaemonPushProgressStale,
  isSyncScopeRegistrationFresh,
  outboxPendingDepth,
  readDaemonPidRecord,
  removeLockFileIfStale,
  SYNC_DAEMON_MIRROR_PROTOCOL,
  upsertSyncScope,
  type AgentSurface,
  type SyncScope
} from "@serai/core/hook";
import { daemonLogPath, daemonPidfilePath, syncScopeRegistryPath } from "./agent-config.js";
import { resolveHubSpawnParts } from "./hub-invocation.js";

/** The pidfile record `readDaemonPidRecord` returns. */
type DaemonPidRecord = NonNullable<ReturnType<typeof readDaemonPidRecord>>;

export interface EnsureSyncDaemonInput {
  surface: AgentSurface;
  scope: SyncScope;
  homeDir?: string;
  now?: Date;
  /** Injectable for tests so we never fork a real process. */
  spawnDaemon?: (surface: AgentSurface, homeDir: string) => void;
  /** Injectable for tests so we never signal a real pid. Default: SIGTERM. */
  terminateDaemon?: (pid: number) => void;
  /** Injectable for tests so wedge recovery never reaches a real backend. */
  probeBackend?: () => Promise<boolean>;
}

export interface EnsureSyncDaemonResult {
  registered: boolean;
  daemonLive: boolean;
  spawned: boolean;
  /** A push-wedged daemon (fresh heartbeat, stale push, nonempty outbox) was replaced. */
  replacedWedged?: boolean;
  /**
   * LOAD-REGRESSION-0925 review F4: a live daemon running code older than
   * `SYNC_DAEMON_MIRROR_PROTOCOL` (it drains without the closeout session-row sidecar) was replaced.
   */
  replacedOutdated?: boolean;
  /**
   * `demo-scope-refused`: a demo-fixture scope (`ws_demo`) targeted a cache dir already bound to a
   * real scope. upsertSyncScope keeps the real registration, so nothing was registered, and this
   * caller must not spawn or replace the daemon that serves the real scope (A77).
   */
  skippedReason?: "backend-unreachable" | "cooldown" | "demo-scope-refused" | "raced";
}

export const DEFAULT_SYNC_DAEMON_SUPABASE_TIMEOUT_MS = 15_000;
export const DEFAULT_SYNC_DAEMON_BACKEND_PROBE_TIMEOUT_MS = 1_500;
export const DEFAULT_SYNC_DAEMON_WEDGE_COOLDOWN_MS = 10 * 60_000;
export const DEFAULT_SYNC_DAEMON_BACKEND_COOLDOWN_MS = 60_000;
export const SYNC_DAEMON_SPAWN_WINDOW_MS = 60_000;
export const SYNC_DAEMON_SPAWN_LIMIT = 3;
export const SYNC_DAEMON_REPLACEMENT_STAMP_FILE = "serai-sync.replace-cooldown.json";

interface SyncDaemonReplacementStamp {
  lastWedgeReplacementAt?: string;
  lastBackendUnreachableAt?: string;
  spawnTimestamps: string[];
  /** Set only in memory: the stamp was present but could not be classified. Never written out. */
  unreadable?: true;
}

type SpawnStampLock =
  | { status: "acquired"; fd: number; path: string }
  | { status: "busy" }
  | { status: "unavailable" };

/**
 * Should this caller ensure a sync daemon at all?
 *
 * Lives here (not in a handler) because BOTH entry points must consult it: the cold
 * `session-start` path and the hot per-hook path in `harness-hook-core.ts`. It used to be
 * exported from `handlers/session.ts` and wired at exactly one call site, so the hook path
 * spawned daemons unguarded — a bench harness that sets a throwaway `HOME` then deletes it
 * left two daemons wedged for three days pointing at a home that no longer existed
 * (2026-07-30 → 2026-08-03). `handlers/session.ts` re-exports this for its existing callers;
 * it cannot import it directly from here in the other direction without a module cycle.
 */
export function shouldEnsureSessionSyncDaemon(input: {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}): boolean {
  return syncDaemonSupervisionRefusal(input) === undefined;
}

/**
 * Why this process refuses to supervise a sync daemon, or `undefined` when it supervises one.
 * The single source of {@link shouldEnsureSessionSyncDaemon}'s answer, split out so status and
 * hook notes can name the reason:
 * - `env-opt-out`: `SERAI_SYNC_DAEMON=0`. Meant for bench and test harnesses. A long-lived agent
 *   session can inherit it by accident: on 2026-09-23 a temporary `env` entry in
 *   ~/.claude/settings.json reached every running Claude Code session and stayed in their process
 *   environment after the entry was removed. Those sessions kept queueing writes without ever
 *   registering their scope or restarting the daemon (SYNCDAEMON-0924-IDLE).
 * - `store-path`: a `SERAI_STORE_PATH` JSONL/SQLite store has no mirror outbox for a daemon to drain.
 * - `bench-home`: HOME is a throwaway `serai-bench-home-*` directory that its harness deletes.
 */
export function syncDaemonSupervisionRefusal(input: {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}): "env-opt-out" | "store-path" | "bench-home" | undefined {
  const env = input.env ?? process.env;
  const explicit = env.SERAI_SYNC_DAEMON?.trim();
  if (env.SERAI_STORE_MODE === "sqlite") return "store-path";
  if (explicit === "1") return undefined;
  if (explicit === "0") return "env-opt-out";
  if (env.SERAI_STORE_PATH?.trim()) return "store-path";
  return isBenchHome(input.homeDir) ? "bench-home" : undefined;
}

function isBenchHome(homeDir: string | undefined): boolean {
  return Boolean(homeDir?.split(/[\\/]/).pop()?.startsWith("serai-bench-home-"));
}

/**
 * What the unsupervised-outbox note tells an agent to run. `SERAI_SYNC_DAEMON=1` overrides the
 * inherited opt-out for this one process. The ensure form registers the repo's scope and starts
 * (or replaces a wedged) daemon detached, so it returns promptly. The bare `hub sync-daemon`
 * serves only already-registered scopes and runs in the foreground, so it is not a remedy.
 */
export const UNSUPERVISED_OUTBOX_REMEDY = "SERAI_SYNC_DAEMON=1 hub sync-daemon --ensure --json";

/** Hot hooks repeat the unsupervised-outbox note at most this often per cache dir. */
export const UNSUPERVISED_OUTBOX_NOTE_INTERVAL_MS = 10 * 60_000;
export const UNSUPERVISED_OUTBOX_NOTE_STAMP_FILE = "serai-sync.unsupervised-note.json";

/**
 * The note for a process that opted out of daemon supervision with `SERAI_SYNC_DAEMON=0` while its
 * scope's outbox holds queued records that nothing drains: no live daemon, a live daemon without
 * this scope registered, or a live daemon that is push-wedged (fresh heartbeat, no push progress
 * for DEFAULT_DAEMON_PUSH_WEDGE_MS). `undefined` when supervision is on, when the refusal is a
 * bench/store harness rather than the env opt-out, or when the queue is empty or being drained.
 *
 * File reads only (pidfile, registry, outbox sidecars); no network, no spawn, no write.
 */
export function describeUnsupervisedOutbox(input: {
  scope: SyncScope;
  homeDir: string;
  env?: NodeJS.ProcessEnv;
  now?: Date;
}): string | undefined {
  if (syncDaemonSupervisionRefusal({ env: input.env, homeDir: input.homeDir }) !== "env-opt-out") return undefined;
  if (isBenchHome(input.homeDir)) return undefined;
  let queued: number;
  try {
    queued = outboxPendingDepth(input.scope.cacheDir);
  } catch {
    return undefined;
  }
  if (queued <= 0) return undefined;
  const now = input.now ?? new Date();
  const daemonLive = isDaemonLive(daemonPidfilePath(input.homeDir), now);
  // An unbounded freshness window turns the hot-path probe into "this exact scope is registered".
  const registered = isSyncScopeRegistrationFresh(
    syncScopeRegistryPath(input.homeDir),
    input.scope,
    now,
    Number.POSITIVE_INFINITY
  );
  // A live, registered daemon can still be push-wedged: its heartbeat stays fresh while a cycle
  // hangs. Supervising hooks replace such a daemon; this process never will, so say so.
  const wedged = daemonLive && registered && isDaemonPushProgressStale(daemonPidfilePath(input.homeDir), now);
  if (daemonLive && registered && !wedged) return undefined;
  const reason = !daemonLive
    ? "no sync daemon is running"
    : !registered
      ? "the running sync daemon does not have this repo registered"
      : "the running sync daemon has pushed nothing for over 30 minutes (wedged)";
  return `Serai sync: ${queued} queued write(s) in ${input.scope.cacheDir} are not reaching the hub because ${reason}, ` +
    "and SERAI_SYNC_DAEMON=0 in this process stops it from starting or registering one. " +
    `To register this repo and start the daemon in the background, run \`${UNSUPERVISED_OUTBOX_REMEDY}\` once here; ` +
    "for a lasting fix, ask the operator to restart this session without SERAI_SYNC_DAEMON.";
}

/**
 * {@link describeUnsupervisedOutbox}, rate-limited for hot hooks to one note per cache dir per
 * {@link UNSUPERVISED_OUTBOX_NOTE_INTERVAL_MS}. The stamp is written only when a note is returned,
 * so a healthy or opted-in process never writes it.
 */
export function takeUnsupervisedOutboxNote(input: {
  scope: SyncScope;
  homeDir: string;
  env?: NodeJS.ProcessEnv;
  now?: Date;
}): string | undefined {
  const note = describeUnsupervisedOutbox(input);
  if (!note) return undefined;
  const now = input.now ?? new Date();
  const stampPath = join(dirname(daemonPidfilePath(input.homeDir)), UNSUPERVISED_OUTBOX_NOTE_STAMP_FILE);
  let stamps: Record<string, string> = {};
  try {
    const parsed = JSON.parse(readFileSync(stampPath, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) stamps = parsed as Record<string, string>;
  } catch {
    // missing or corrupt: note now and rewrite it
  }
  const last = Date.parse(stamps[input.scope.cacheDir] ?? "");
  if (Number.isFinite(last) && now.getTime() - last >= 0 && now.getTime() - last < UNSUPERVISED_OUTBOX_NOTE_INTERVAL_MS) {
    return undefined;
  }
  writePrivateJsonAtomic(stampPath, { ...stamps, [input.scope.cacheDir]: now.toISOString() });
  return note;
}

/**
 * Publish a private file durably: a `uuid` staging path so a crashed writer's leftover can never
 * be reopened (and truncated) by a later process that reuses the pid, `wx` so that path is refused
 * outright, and an `fsync` BEFORE the rename.
 *
 * `renameSync` is atomic against a process crash but not against power loss, and the rename itself
 * is journaled, so a rename without a flush can leave the NAME present with no CONTENT. For a file
 * whose only job is to record what the machine has already spent, that state reads as "nothing
 * spent" and the containment silently disappears.
 */
function writePrivateFileDurably(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const staging = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    // `wx` is a WRITE handle, so the flush works on Windows without the `fileFsyncOpenFlag` dance
    // that re-opening an existing file read-only needs. Nothing to seek on: it is fsync or nothing.
    const fd = openSync(staging, "wx", 0o600);
    try {
      writeFileSync(fd, content, "utf8");
      // The flush hardens the publish; it is not a precondition for it. A filesystem that refuses
      // fsync (some network and FUSE mounts answer EINVAL/ENOTSUP) must still get its stamp: a
      // spawn that could never be recorded would be a spawn that is never contained.
      try { fsyncSync(fd); } catch { /* publish unflushed rather than not at all */ }
    } finally {
      closeSync(fd);
    }
    renameSync(staging, path);
  } finally {
    // Best-effort cleanup of a uniquely named staging file; never mask the original failure.
    try { rmSync(staging, { force: true }); } catch { /* already renamed, or never created */ }
  }
}

/** Best-effort atomic JSON write for local note state; a failure must never fail a hook. */
function writePrivateJsonAtomic(path: string, value: unknown): void {
  try {
    writePrivateFileDurably(path, `${JSON.stringify(value)}\n`);
  } catch {
    // Best effort: this is a rate-limiter for an operator-facing note, and a hook must never fail.
  }
}

export function resolveSyncDaemonSupabaseTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.SERAI_SYNC_DAEMON_SUPABASE_TIMEOUT_MS?.trim());
  return Number.isFinite(parsed) && parsed > 0
    ? Math.floor(parsed)
    : DEFAULT_SYNC_DAEMON_SUPABASE_TIMEOUT_MS;
}

export function buildSyncDaemonSpawnEnv(parentEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...parentEnv };
  if (env.SERAI_STORE_MODE !== "sqlite") delete env.SERAI_STORE_MODE;
  env.SERAI_SUPABASE_TIMEOUT_MS = String(resolveSyncDaemonSupabaseTimeoutMs(parentEnv));
  return env;
}

export function applyDirectSyncDaemonSupabaseTimeoutEnv(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv
): void {
  if (!argv.includes("sync-daemon") || env.SERAI_SUPABASE_TIMEOUT_MS?.trim()) return;
  env.SERAI_SUPABASE_TIMEOUT_MS = String(resolveSyncDaemonSupabaseTimeoutMs(env));
}

export function resolveSyncDaemonWedgeCooldownMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SERAI_SYNC_WEDGE_COOLDOWN_MS?.trim();
  const parsed = raw === undefined || raw === "" ? Number.NaN : Number(raw);
  return Number.isFinite(parsed) && parsed >= 0
    ? Math.floor(parsed)
    : DEFAULT_SYNC_DAEMON_WEDGE_COOLDOWN_MS;
}

export function syncDaemonReplacementStampPath(homeDir: string): string {
  return join(dirname(daemonPidfilePath(homeDir)), SYNC_DAEMON_REPLACEMENT_STAMP_FILE);
}

export async function probeSyncDaemonBackendReachable(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = globalThis.fetch
): Promise<boolean> {
  const baseUrl = env.SUPABASE_URL?.trim() || env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  if (!baseUrl || typeof fetchImpl !== "function") return false;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), DEFAULT_SYNC_DAEMON_BACKEND_PROBE_TIMEOUT_MS);
  timeout.unref?.();
  try {
    // Any HTTP response proves the backend is reachable; fetch rejects only for
    // transport failures (including the AbortController deadline).
    await fetchImpl(`${baseUrl.replace(/\/+$/, "")}/auth/v1/health`, {
      method: "GET",
      signal: controller.signal
    });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Upsert `scope` and report whether this exact scope is now the registration for its cache dir. The
 * registry keeps a real binding when a demo-fixture scope targets the same cache dir, and that case
 * returns false.
 */
function registerSyncScope(registryPath: string, scope: SyncScope, now: Date): boolean {
  return upsertSyncScope(registryPath, scope, now).scopes.some((entry) =>
    entry.cacheDir === scope.cacheDir &&
    entry.workspaceId === scope.workspaceId &&
    entry.projectId === scope.projectId
  );
}

/**
 * Hook-side daemon supervision only. The daemon loop itself imports Supabase,
 * but per-tool hooks only need to register their scope and spawn the CLI command
 * if no live daemon owns the pidfile.
 */
export async function ensureSyncDaemon(input: EnsureSyncDaemonInput): Promise<EnsureSyncDaemonResult> {
  const homeDir = input.homeDir ?? homedir();
  const now = input.now ?? new Date();
  const registryPath = syncScopeRegistryPath(homeDir);
  const pidPath = daemonPidfilePath(homeDir);
  const refused = (): EnsureSyncDaemonResult => ({
    registered: false,
    daemonLive: isDaemonLive(pidPath, now),
    spawned: false,
    skippedReason: "demo-scope-refused"
  });

  // Honest-heartbeat wedge recovery. A daemon can beat its pidfile fresh while draining
  // NOTHING for days (the Jul 14 zombie). A plain isDaemonLive probe cannot see that, so
  // it would keep backing off and the outbox would grow to its cap. When the last
  // successful push is stale AND this scope's outbox actually has pending work, treat the
  // holder as wedged: register, kill it, drop its pidfile, and respawn a fresh daemon.
  if (isDaemonPushProgressStale(pidPath, now) && scopeOutboxHasPending(input.scope)) {
    // A refused demo scope must never kill the daemon that serves the cache dir's real scope.
    if (!registerSyncScope(registryPath, input.scope, now)) return refused();
    if (!await probeBackendWithCooldown(homeDir, now, input.probeBackend)) {
      return {
        registered: true,
        daemonLive: isDaemonLive(pidPath, now),
        spawned: false,
        replacedWedged: false,
        skippedReason: "backend-unreachable"
      };
    }

    const spawned = runContainedSpawn({
      homeDir,
      now,
      wedgeReplacement: true,
      action: () => {
        replaceWedgedDaemon(pidPath, input.terminateDaemon);
        (input.spawnDaemon ?? spawnSyncDaemonDetached)(input.surface, homeDir);
      }
    });
    if (!spawned) {
      return {
        registered: true,
        daemonLive: isDaemonLive(pidPath, now),
        spawned: false,
        skippedReason: "cooldown"
      };
    }
    return { registered: true, daemonLive: false, spawned: true, replacedWedged: true };
  }

  // Review F4: a daemon still running a build older than the current mirror drain protocol makes
  // every mirror closeout read incomplete (no observed evidence) until it restarts, and it may live
  // for days. Replace it through the same contained path as a wedge, under the same cooldown, which
  // is checked BEFORE the backend probe so a hook never pays that probe while cooling down.
  const outdatedHolder = outdatedDaemonHolder(pidPath, now);
  if (outdatedHolder && !wedgeReplacementCoolingDown(homeDir, now)) {
    if (!registerSyncScope(registryPath, input.scope, now)) return refused();
    if (!await probeBackendWithCooldown(homeDir, now, input.probeBackend)) {
      return { registered: true, daemonLive: true, spawned: false, skippedReason: "backend-unreachable" };
    }
    // Delta review D1: the probe awaits, and a current daemon can take the pidfile meanwhile
    // (`hub update`, a self-handover, a cold start). Act only on the exact holder judged outdated.
    let raced = false;
    const replaced = runContainedSpawn({
      homeDir,
      now,
      wedgeReplacement: true,
      action: () => {
        if (!outdatedDaemonHolder(pidPath, now) || !replaceDaemonHolder(pidPath, outdatedHolder, input.terminateDaemon)) {
          raced = true;
          return false;
        }
        (input.spawnDaemon ?? spawnSyncDaemonDetached)(input.surface, homeDir);
        return true;
      }
    });
    if (raced) {
      return { registered: true, daemonLive: isDaemonLive(pidPath, now), spawned: false, skippedReason: "raced" };
    }
    if (!replaced) {
      return { registered: true, daemonLive: isDaemonLive(pidPath, now), spawned: false, skippedReason: "cooldown" };
    }
    return { registered: true, daemonLive: false, spawned: true, replacedOutdated: true };
  }

  if (isDaemonLive(pidPath, now) && isSyncScopeRegistrationFresh(registryPath, input.scope, now)) {
    return { registered: true, daemonLive: true, spawned: false };
  }
  if (!registerSyncScope(registryPath, input.scope, now)) return refused();
  if (isDaemonLive(pidPath, now)) {
    return { registered: true, daemonLive: true, spawned: false };
  }

  // Production cold starts must prove the backend is reachable before forking. Tests that
  // inject only a spawn seam retain the legacy no-network path; an explicit probe exercises
  // the production contract without ever reaching a real backend.
  const coldStartProbe = input.probeBackend ?? (input.spawnDaemon ? undefined : probeSyncDaemonBackendReachable);
  if (coldStartProbe) {
    const outcome = await runContainedColdStart({
      homeDir,
      now,
      probeBackend: coldStartProbe,
      action: () => (input.spawnDaemon ?? spawnSyncDaemonDetached)(input.surface, homeDir)
    });
    if (outcome !== "spawned") {
      return {
        registered: true,
        daemonLive: isDaemonLive(pidPath, now),
        spawned: false,
        skippedReason: outcome
      };
    }
    return { registered: true, daemonLive: false, spawned: true };
  }

  const spawned = runContainedSpawn({
    homeDir,
    now,
    wedgeReplacement: false,
    action: () => (input.spawnDaemon ?? spawnSyncDaemonDetached)(input.surface, homeDir)
  });
  if (!spawned) {
    return {
      registered: true,
      daemonLive: isDaemonLive(pidPath, now),
      spawned: false,
      skippedReason: "cooldown"
    };
  }
  return { registered: true, daemonLive: false, spawned: true };
}

/**
 * A live daemon, not this process, whose pidfile names a mirror protocol older than this build's,
 * or `undefined`. A holder that predates the stamp carries none and counts as protocol 0.
 */
function outdatedDaemonHolder(pidPath: string, now: Date): DaemonPidRecord | undefined {
  const record = readDaemonPidRecord(pidPath);
  if (!record || record.pid === process.pid) return undefined;
  if ((record.mirrorProtocol ?? 0) >= SYNC_DAEMON_MIRROR_PROTOCOL) return undefined;
  return isDaemonLive(pidPath, now) ? record : undefined;
}

/** The same pidfile generation: pid, start, protocol and build all unchanged. */
function sameDaemonHolder(left: DaemonPidRecord | undefined, right: DaemonPidRecord): boolean {
  return left !== undefined &&
    left.pid === right.pid &&
    left.startedAt === right.startedAt &&
    left.mirrorProtocol === right.mirrorProtocol &&
    left.build === right.build;
}

/**
 * Delta review D1: signal and unlink the pidfile only while it still names `expected`, re-read at
 * the moment of acting (inside the contained spawn's stamp lock, after any awaited probe). Returns
 * false, touching nothing, when another daemon has taken the pidfile since `expected` was read.
 */
function replaceDaemonHolder(
  pidPath: string,
  expected: DaemonPidRecord,
  terminate: ((pid: number) => void) | undefined
): boolean {
  if (!sameDaemonHolder(readDaemonPidRecord(pidPath), expected)) return false;
  try {
    (terminate ?? ((pid: number) => process.kill(pid, "SIGTERM")))(expected.pid);
  } catch {
    // already gone or not ours to signal; dropping its pidfile below still frees the lock
  }
  if (sameDaemonHolder(readDaemonPidRecord(pidPath), expected)) {
    try {
      rmSync(pidPath, { force: true });
    } catch {
      // best-effort; a racing hook may have already reclaimed it
    }
  }
  return true;
}

/**
 * LOADREG-D6. The wedge and outdated-holder branches probe the backend before replacing a live
 * daemon. Without a cooldown an unreachable backend cost every hook fire a full probe deadline
 * (up to 1.5 s), which the cold-start path already avoids. A failed probe is recorded in the same
 * `lastBackendUnreachableAt` stamp field the cold start writes, and both branches skip their probe
 * (answering unreachable) inside {@link DEFAULT_SYNC_DAEMON_BACKEND_COOLDOWN_MS} of it. A successful
 * spawn rewrites the stamp without the field, so it clears.
 */
async function probeBackendWithCooldown(
  homeDir: string,
  now: Date,
  probe: (() => Promise<boolean>) | undefined
): Promise<boolean> {
  const stampPath = syncDaemonReplacementStampPath(homeDir);
  if (backendUnreachableCoolingDown(readReplacementStamp(stampPath), now.getTime())) return false;
  let reachable = false;
  try {
    reachable = await (probe ?? probeSyncDaemonBackendReachable)();
  } catch {
    reachable = false;
  }
  if (!reachable) recordBackendUnreachable(stampPath, now);
  return reachable;
}

function backendUnreachableCoolingDown(stamp: SyncDaemonReplacementStamp, nowMs: number): boolean {
  const last = stamp.lastBackendUnreachableAt ? Date.parse(stamp.lastBackendUnreachableAt) : Number.NaN;
  return Number.isFinite(last) && nowMs - last >= 0 && nowMs - last < DEFAULT_SYNC_DAEMON_BACKEND_COOLDOWN_MS;
}

/** Read-modify-write under the spawn-stamp lock; a busy lock skips the write (best-effort). */
function recordBackendUnreachable(stampPath: string, now: Date): void {
  const lock = acquireSpawnStampLock(stampPath, now.getTime());
  if (lock.status === "busy") return;
  try {
    // An unreadable stamp is never laundered into an empty readable one by this write: it becomes
    // a spent window that also carries the failed probe.
    const stamp = readReplacementStamp(stampPath);
    writeReplacementStamp(stampPath, {
      ...(stamp.unreadable ? spentWindowStamp(now.getTime()) : stamp),
      lastBackendUnreachableAt: now.toISOString()
    });
  } finally {
    releaseSpawnStampLock(lock);
  }
}

function wedgeReplacementCoolingDown(homeDir: string, now: Date): boolean {
  const last = Date.parse(readReplacementStamp(syncDaemonReplacementStampPath(homeDir)).lastWedgeReplacementAt ?? "");
  return Number.isFinite(last) && now.getTime() - last < resolveSyncDaemonWedgeCooldownMs();
}

export interface RestartSyncDaemonInput {
  surface: AgentSurface;
  homeDir?: string;
  now?: Date;
  env?: NodeJS.ProcessEnv;
  /**
   * Delta review D2: the build stamp of the code this update installed
   * (`computeSyncDaemonBuildStamp`). A live daemon on the current protocol is restarted only when
   * its recorded build differs; without a stamp only an outdated protocol restarts it.
   */
  currentBuild?: string;
  spawnDaemon?: (surface: AgentSurface, homeDir: string) => void;
  terminateDaemon?: (pid: number) => void;
  probeBackend?: () => Promise<boolean>;
}

export interface RestartSyncDaemonResult {
  restarted: boolean;
  reason: "unsupervised" | "not-running" | "self" | "unchanged" | "backend-unreachable" | "raced" | "spawn-limit" | "restarted";
}

/**
 * Review F4: `hub update` restarts a live sync daemon so it runs the build that was just installed.
 * Only a live daemon is replaced (an update never starts one where none ran), never this process,
 * never from a process that refuses daemon supervision (`SERAI_SYNC_DAEMON=0`, a store-path or bench
 * home), only after the backend probe, and through the contained spawn (its spawn-rate limit
 * applies; the wedge cooldown does not, since an operator asked for it).
 */
export async function restartSyncDaemonAfterUpdate(input: RestartSyncDaemonInput): Promise<RestartSyncDaemonResult> {
  const homeDir = input.homeDir ?? homedir();
  const now = input.now ?? new Date();
  if (syncDaemonSupervisionRefusal({ env: input.env, homeDir }) !== undefined) return { restarted: false, reason: "unsupervised" };
  const pidPath = daemonPidfilePath(homeDir);
  const record = readDaemonPidRecord(pidPath);
  if (!record || !isDaemonLive(pidPath, now)) return { restarted: false, reason: "not-running" };
  if (record.pid === process.pid) return { restarted: false, reason: "self" };
  const outdatedProtocol = (record.mirrorProtocol ?? 0) < SYNC_DAEMON_MIRROR_PROTOCOL;
  const buildChanged = input.currentBuild !== undefined && record.build !== input.currentBuild;
  if (!outdatedProtocol && !buildChanged) return { restarted: false, reason: "unchanged" };
  let backendReachable = false;
  try {
    backendReachable = await (input.probeBackend ?? probeSyncDaemonBackendReachable)();
  } catch {
    backendReachable = false;
  }
  if (!backendReachable) return { restarted: false, reason: "backend-unreachable" };
  let raced = false;
  const restarted = runContainedSpawn({
    homeDir,
    now,
    wedgeReplacement: false,
    action: () => {
      // Delta review D1: never the daemon that took the pidfile during the probe.
      if (!replaceDaemonHolder(pidPath, record, input.terminateDaemon)) {
        raced = true;
        return false;
      }
      (input.spawnDaemon ?? spawnSyncDaemonDetached)(input.surface, homeDir);
      return true;
    }
  });
  if (raced) return { restarted: false, reason: "raced" };
  return restarted ? { restarted: true, reason: "restarted" } : { restarted: false, reason: "spawn-limit" };
}

/** Why a successor spawn would be refused right now (LOADREG-D3/D4). */
export type SyncDaemonSuccessorRefusal =
  | { kind: "unsupervised"; reason: "env-opt-out" | "store-path" | "bench-home" }
  | { kind: "spawn-limit" }
  | { kind: "stamp-unreadable" }
  | { kind: "stamp-lock-busy" };

export function describeSyncDaemonSuccessorRefusal(refusal: SyncDaemonSuccessorRefusal): string {
  switch (refusal.kind) {
    case "unsupervised":
      return `daemon supervision refused: ${refusal.reason}`;
    case "spawn-limit":
      return `spawn window: ${SYNC_DAEMON_SPAWN_LIMIT} spawns in ${SYNC_DAEMON_SPAWN_WINDOW_MS}ms`;
    case "stamp-unreadable":
      return "spawn containment stamp is unreadable; refusing rather than respawning without bound";
    case "stamp-lock-busy":
      return "spawn stamp lock busy";
  }
}

/**
 * LOADREG-D3/D4. Dry run of {@link respawnSyncDaemonAfterBuildChange}: the refusal it would hit now,
 * or `undefined` when it would spawn. Reads the replacement stamp under the spawn-stamp lock and
 * writes nothing, except that an unreadable stamp is replaced by a spent window (see
 * {@link quarantineUnreadableStamp}). A daemon about to hand over asks first, so a refused successor never leaves the
 * host without a daemon: it keeps running on its old build and asks again after its next cycle.
 */
export function syncDaemonSuccessorSpawnRefusal(input: {
  homeDir: string;
  now?: Date;
  env?: NodeJS.ProcessEnv;
}): SyncDaemonSuccessorRefusal | undefined {
  const unsupervised = syncDaemonSupervisionRefusal({ env: input.env ?? process.env, homeDir: input.homeDir });
  if (unsupervised) return { kind: "unsupervised", reason: unsupervised };
  const nowMs = (input.now ?? new Date()).getTime();
  const stampPath = syncDaemonReplacementStampPath(input.homeDir);
  const lock = acquireSpawnStampLock(stampPath, nowMs);
  if (lock.status === "busy") return { kind: "stamp-lock-busy" };
  try {
    const stamp = readReplacementStamp(stampPath);
    const refusal = spawnWindowRefusal(stamp, nowMs);
    // The one write this dry run makes. A handing-over daemon asks here first and only calls the
    // spawner once this answers "would spawn", so if the unreadable stamp were left in place the
    // refusal would never clear and the daemon would stay on its old build for good.
    if (refusal?.kind === "stamp-unreadable") quarantineUnreadableStamp(stampPath, nowMs);
    return refusal;
  } finally {
    releaseSpawnStampLock(lock);
  }
}

/** The one place a stamp turns into a refusal, so the dry check and the spawner cannot diverge. */
function spawnWindowRefusal(stamp: SyncDaemonReplacementStamp, nowMs: number): SyncDaemonSuccessorRefusal | undefined {
  if (stamp.unreadable) return { kind: "stamp-unreadable" };
  return recentSpawnTimestamps(stamp, nowMs).length >= SYNC_DAEMON_SPAWN_LIMIT
    ? { kind: "spawn-limit" }
    : undefined;
}

function recentSpawnTimestamps(stamp: SyncDaemonReplacementStamp, nowMs: number): string[] {
  return stamp.spawnTimestamps.filter((value) => {
    const timestamp = Date.parse(value);
    return Number.isFinite(timestamp) && nowMs - timestamp < SYNC_DAEMON_SPAWN_WINDOW_MS;
  });
}

/**
 * Review F4: the successor spawn of a daemon that handed over after its build changed, and of a
 * cycle-watchdog stop. The caller has already released the pidfile. Contained by the same
 * spawn-rate limit as every other spawn. LOADREG-D4: a daemon whose own process refuses daemon
 * supervision (`SERAI_SYNC_DAEMON=0`, a store-path store, a `serai-bench-home-*` HOME) spawns no
 * successor, so a hand-started bench daemon never respawns into its throwaway HOME.
 */
export function respawnSyncDaemonAfterBuildChange(input: {
  surface: AgentSurface;
  homeDir: string;
  now?: Date;
  env?: NodeJS.ProcessEnv;
  spawnDaemon?: (surface: AgentSurface, homeDir: string) => void;
}): boolean {
  if (syncDaemonSupervisionRefusal({ env: input.env ?? process.env, homeDir: input.homeDir }) !== undefined) return false;
  return runContainedSpawn({
    homeDir: input.homeDir,
    now: input.now ?? new Date(),
    wedgeReplacement: false,
    action: () => (input.spawnDaemon ?? spawnSyncDaemonDetached)(input.surface, input.homeDir)
  });
}

function scopeOutboxHasPending(scope: SyncScope): boolean {
  try {
    return outboxPendingDepth(scope.cacheDir) > 0;
  } catch {
    // Never kill a live daemon on an unreadable depth: only replace on a proven backlog.
    return false;
  }
}

/**
 * Signal the wedged holder (best-effort) and unlink its pidfile so the respawned daemon
 * can acquire the O_EXCL lock. If the old process is truly stuck and survives the signal
 * it now owns no pidfile, so its next heartbeat sees a live foreign owner and yields
 * (single-flight preserved). Removing the pidfile is safe: acquireDaemonLock re-creates it.
 */
function replaceWedgedDaemon(pidPath: string, terminate: ((pid: number) => void) | undefined): void {
  const record = readDaemonPidRecord(pidPath);
  if (record && record.pid > 0) {
    try {
      (terminate ?? ((pid: number) => process.kill(pid, "SIGTERM")))(record.pid);
    } catch {
      // already gone or not ours to signal; dropping the pidfile below still frees the lock
    }
  }
  try {
    rmSync(pidPath, { force: true });
  } catch {
    // best-effort; a racing hook may have already reclaimed it
  }
}

function runContainedSpawn(input: {
  homeDir: string;
  now: Date;
  wedgeReplacement: boolean;
  /** Returning `false` declines under the lock: nothing is spawned and the stamp is not written. */
  action: () => void | boolean;
}): boolean {
  const stampPath = syncDaemonReplacementStampPath(input.homeDir);
  const lock = acquireSpawnStampLock(stampPath, input.now.getTime());
  if (lock.status === "busy") return false;

  try {
    const stamp = readReplacementStamp(stampPath);
    const nowMs = input.now.getTime();
    const recentSpawns = recentSpawnTimestamps(stamp, nowMs);
    if (recentSpawns.length >= SYNC_DAEMON_SPAWN_LIMIT) return false;
    // An unreadable stamp refuses a SUCCESSOR but never a wedge replacement. A successor here is
    // the crash-loop case the limit exists to bound, and "nothing recorded" would read as "nothing
    // spent". A wedge replacement is the opposite: a corrupt file must not be able to pin a hung
    // daemon to the host forever, so that path keeps its fail-open behaviour (pinned by
    // "fails open when the replacement stamp is corrupt").
    if (!input.wedgeReplacement && spawnWindowRefusal(stamp, nowMs)?.kind === "stamp-unreadable") {
      quarantineUnreadableStamp(stampPath, nowMs);
      return false;
    }

    if (input.wedgeReplacement && stamp.lastWedgeReplacementAt) {
      const lastReplacementMs = Date.parse(stamp.lastWedgeReplacementAt);
      if (
        Number.isFinite(lastReplacementMs)
        && nowMs - lastReplacementMs < resolveSyncDaemonWedgeCooldownMs()
      ) {
        return false;
      }
    }

    if (input.action() === false) return false;
    const timestamp = input.now.toISOString();
    writeReplacementStamp(stampPath, {
      lastWedgeReplacementAt: input.wedgeReplacement
        ? timestamp
        : stamp.lastWedgeReplacementAt,
      spawnTimestamps: [...recentSpawns, timestamp]
    });
    return true;
  } finally {
    releaseSpawnStampLock(lock);
  }
}

async function runContainedColdStart(input: {
  homeDir: string;
  now: Date;
  probeBackend: () => Promise<boolean>;
  action: () => void;
}): Promise<"spawned" | "backend-unreachable" | "cooldown"> {
  const stampPath = syncDaemonReplacementStampPath(input.homeDir);
  const lock = acquireSpawnStampLock(stampPath, input.now.getTime());
  if (lock.status === "busy") return "cooldown";

  try {
    const stamp = readReplacementStamp(stampPath);
    const nowMs = input.now.getTime();
    // A corrupt stamp is a full cooldown here too: this path also spawns a daemon, so treating the
    // unreadable stamp as "nothing recent" would be the same unbounded cold-start loop.
    if (stamp.unreadable) {
      quarantineUnreadableStamp(stampPath, nowMs);
      return "cooldown";
    }
    const recentSpawns = stamp.spawnTimestamps.filter((value) => {
      const timestamp = Date.parse(value);
      return Number.isFinite(timestamp) && nowMs - timestamp < DEFAULT_SYNC_DAEMON_BACKEND_COOLDOWN_MS;
    });
    const lastUnreachableMs = stamp.lastBackendUnreachableAt
      ? Date.parse(stamp.lastBackendUnreachableAt)
      : Number.NaN;
    if (
      (Number.isFinite(lastUnreachableMs) && nowMs - lastUnreachableMs < DEFAULT_SYNC_DAEMON_BACKEND_COOLDOWN_MS)
      || recentSpawns.length > 0
    ) {
      return "cooldown";
    }

    let backendReachable = false;
    try {
      backendReachable = await input.probeBackend();
    } catch {
      backendReachable = false;
    }
    if (!backendReachable) {
      writeReplacementStamp(stampPath, {
        lastWedgeReplacementAt: stamp.lastWedgeReplacementAt,
        lastBackendUnreachableAt: input.now.toISOString(),
        spawnTimestamps: recentSpawns
      });
      return "backend-unreachable";
    }

    input.action();
    writeReplacementStamp(stampPath, {
      lastWedgeReplacementAt: stamp.lastWedgeReplacementAt,
      spawnTimestamps: [...recentSpawns, input.now.toISOString()]
    });
    return "spawned";
  } finally {
    releaseSpawnStampLock(lock);
  }
}

/**
 * The in-memory shape of a stamp that is present but unreadable. It carries the marker rather than
 * synthetic timestamps so the wedge-replacement cooldown is not accidentally armed; the
 * `stamp-unreadable` refusal reads the marker, and the refusing path replaces the file with a spent
 * window ({@link quarantineUnreadableStamp}).
 */
const UNREADABLE_REPLACEMENT_STAMP: SyncDaemonReplacementStamp = {
  unreadable: true,
  spawnTimestamps: []
};

/** A healthy stamp is a few timestamps; anything far larger is not one and is not read into a hook. */
const SYNC_DAEMON_REPLACEMENT_STAMP_MAX_BYTES = 64 * 1024;

/** A stamp whose whole spawn budget was spent at `nowMs`. */
function spentWindowStamp(nowMs: number): SyncDaemonReplacementStamp {
  const timestamp = new Date(nowMs).toISOString();
  return { spawnTimestamps: Array.from({ length: SYNC_DAEMON_SPAWN_LIMIT }, () => timestamp) };
}

/**
 * Replace an unreadable stamp with a spent window dated now. The refusal that found it stays a
 * refusal, and every non-wedge spawn path keeps refusing for one full window, but the refusal now
 * expires. Left in place, the unreadable file would refuse the successor, the cold start and
 * `hub update` on every call with nothing ever rewriting it: a host with no daemon would stay
 * without one until someone deleted the file by hand. Best-effort like every stamp write; a stamp
 * that cannot be replaced (the path is a directory, the directory is read-only) keeps refusing.
 */
function quarantineUnreadableStamp(stampPath: string, nowMs: number): void {
  writeReplacementStamp(stampPath, spentWindowStamp(nowMs));
}

function isStampTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function readReplacementStamp(path: string): SyncDaemonReplacementStamp {
  let raw: string;
  try {
    // The writer only ever publishes a small regular file by rename. A symlink, directory, FIFO or
    // device at this name is not a stamp, and reading through one could block the hook or read a
    // file somebody else chose; the quarantine's rename replaces the link itself, never its target.
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > SYNC_DAEMON_REPLACEMENT_STAMP_MAX_BYTES) return UNREADABLE_REPLACEMENT_STAMP;
    raw = readFileSync(path, "utf8");
  } catch (error) {
    // Only ABSENT is first run: a host that has never spawned a daemon has spent no budget, so the
    // successor must be allowed. A stamp that exists but cannot be opened (EACCES, EISDIR, ELOOP,
    // EIO) is spent budget this process cannot see, which is the unreadable case, not the empty one.
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { spawnTimestamps: [] }
      : UNREADABLE_REPLACEMENT_STAMP;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return UNREADABLE_REPLACEMENT_STAMP;
    }
    const record = parsed as Record<string, unknown>;
    // Wrong-typed is corrupt too. Every writer since the stamp was introduced emits
    // `spawnTimestamps` as an array of ISO strings, so a missing key, a non-array, or an entry that
    // is not a timestamp is lost budget; dropping such entries would silently refund it.
    if (
      !Array.isArray(record.spawnTimestamps)
      || !record.spawnTimestamps.every(isStampTimestamp)
      || (record.lastWedgeReplacementAt !== undefined && !isStampTimestamp(record.lastWedgeReplacementAt))
      || (record.lastBackendUnreachableAt !== undefined && !isStampTimestamp(record.lastBackendUnreachableAt))
    ) {
      return UNREADABLE_REPLACEMENT_STAMP;
    }
    return {
      lastWedgeReplacementAt: record.lastWedgeReplacementAt as string | undefined,
      lastBackendUnreachableAt: record.lastBackendUnreachableAt as string | undefined,
      spawnTimestamps: record.spawnTimestamps as string[]
    };
  } catch {
    // PRESENT BUT UNREADABLE is corruption, not first run. For a SUCCESSOR this stamp is the whole
    // spawn containment, and reading it as "nothing spent" turns a lost write into the unbounded
    // respawn storm the limit exists to prevent. It therefore reports `stamp-unreadable`.
    return UNREADABLE_REPLACEMENT_STAMP;
  }
}

function writeReplacementStamp(path: string, stamp: SyncDaemonReplacementStamp): void {
  try {
    // Durable: the rename is journaled but the bytes are not, so a renameSync alone can leave a
    // NAMED stamp with no CONTENT — which readReplacementStamp now treats as a full window. The
    // staging path also carries a uuid so a crashed writer's leftover cannot be reopened by a later
    // process that reuses the pid, and `wx` refuses that path instead of truncating it.
    // Named fields only, so the in-memory `unreadable` marker cannot reach the file by any caller.
    writePrivateFileDurably(path, `${JSON.stringify({
      lastWedgeReplacementAt: stamp.lastWedgeReplacementAt,
      lastBackendUnreachableAt: stamp.lastBackendUnreachableAt,
      spawnTimestamps: stamp.spawnTimestamps
    })}\n`);
  } catch {
    // Best-effort local containment state must never fail a hook after it spawned.
  }
}

function acquireSpawnStampLock(stampPath: string, nowMs: number): SpawnStampLock {
  const path = `${stampPath}.lock`;
  try {
    mkdirSync(dirname(path), { recursive: true });
  } catch {
    return { status: "unavailable" };
  }

  const tryAcquire = (): SpawnStampLock => {
    try {
      return { status: "acquired", fd: openSync(path, "wx", 0o600), path };
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EEXIST"
        ? { status: "busy" }
        : { status: "unavailable" };
    }
  };

  const first = tryAcquire();
  if (first.status !== "busy") return first;
  // Only the caller that removed the stale lockfile (or found it already gone) retries: a second
  // hook that judged the same stale file must not remove the lock the first has just re-created.
  let removal: ReturnType<typeof removeLockFileIfStale>;
  try {
    removal = removeLockFileIfStale(path, (_path, mtimeMs) => nowMs - mtimeMs >= SYNC_DAEMON_SPAWN_WINDOW_MS);
  } catch {
    return first;
  }
  return removal === "removed" || removal === "gone" ? tryAcquire() : first;
}

function releaseSpawnStampLock(lock: SpawnStampLock): void {
  if (lock.status !== "acquired") return;
  try {
    closeSync(lock.fd);
  } catch {
    // already closed
  }
  try {
    rmSync(lock.path, { force: true });
  } catch {
    // best-effort; stale locks are reclaimed after the spawn window
  }
}

function spawnSyncDaemonDetached(surface: AgentSurface, homeDir: string): void {
  const { command, args } = resolveHubSpawnParts();
  const env = buildSyncDaemonSpawnEnv();
  let logFd: number | undefined;
  try {
    const logPath = daemonLogPath(homeDir);
    mkdirSync(dirname(logPath), { recursive: true });
    logFd = openSync(logPath, "a");
  } catch {
    logFd = undefined;
  }
  const child = spawn(command, [...args, "sync-daemon", "--surface", surface, "--homeDir", homeDir], {
    detached: true,
    stdio: logFd === undefined ? "ignore" : ["ignore", logFd, logFd],
    env
  });
  child.unref();
  if (logFd !== undefined) {
    try {
      closeSync(logFd);
    } catch {
      // fd already closed by the child
    }
  }
}
