import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fsyncDirectory, removeLockFileIfStale, withPathLock } from "./file-lock.js";

// Machine-global supervision for the persistent local-first sync daemon (ADR
// adr-local-first-hook-sync-v1 §8, phase P2). One long-lived process per box
// multiplexes every enrolled (workspace, project) scope: it pulls fresh snapshots
// (cloud→local) and drains each scope's outbox (local→cloud). This module owns the
// PASSIVE on-disk supervision artifacts — a scope registry and a pidfile — plus the
// pure helpers a host drives. Per the core-stays-passive principle there are NO
// timers, sockets, or Supabase clients here; the CLI owns the loop, the Realtime
// subscription, and process spawning (the run-due-schedules precedent).

export const SYNC_REGISTRY_SCHEMA_VERSION = 1;
export const DEFAULT_SYNC_SCOPE_REFRESH_TTL_MS = 30_000;
export const SYNC_VERDICT_SCHEMA_VERSION = 1;
export const DEFAULT_SYNC_CRIT_REMINDER_MS = 6 * 60 * 60 * 1000;
const SYNC_VERDICT_FILE = "serai-sync.verdict.json";

export type SyncHealthVerdict = "ok" | "warn" | "crit";
export type SyncVerdictNotificationKind = "crit" | "crit-reminder" | "recovery";

export interface SyncVerdictScopeBasis {
  scopeKey: string;
  ackedSeq: number;
  lastPushedSeq: number;
}

export interface SyncVerdictBasis {
  ackedSeq: number;
  lastPushedSeq: number;
  evaluatedAt: string;
  /** Absent only on schema-v1 snapshots written before per-scope progress was recorded. */
  scopes?: SyncVerdictScopeBasis[];
}

export interface SyncVerdictObservation {
  verdict: SyncHealthVerdict;
  reasons: string[];
  outboxDepth: number;
  dlqCount: number;
  lastDrainProgressAt?: string;
  basis?: SyncVerdictBasis;
}

export interface SyncVerdictSnapshot extends SyncVerdictObservation {
  schemaVersion: typeof SYNC_VERDICT_SCHEMA_VERSION;
  evaluatedAt: string;
  lastNotificationAt?: string;
  lastNotificationKind?: SyncVerdictNotificationKind;
  lastCritNotificationAt?: string;
}

export interface RecordSyncVerdictInput {
  path: string;
  observation: SyncVerdictObservation;
  now?: Date;
  reminderMs?: number;
  emitWarRoomEvent?: (kind: SyncVerdictNotificationKind, snapshot: SyncVerdictSnapshot) => void;
  notifyDesktop?: (kind: SyncVerdictNotificationKind, snapshot: SyncVerdictSnapshot) => void;
}

export interface RecordSyncVerdictResult {
  snapshot: SyncVerdictSnapshot;
  notification?: SyncVerdictNotificationKind;
}

export function syncVerdictStatusPath(homeDir: string): string {
  return join(homeDir, ".serai", SYNC_VERDICT_FILE);
}

function normalizeVerdictSnapshot(value: unknown): SyncVerdictSnapshot | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Partial<SyncVerdictSnapshot>;
  if (candidate.schemaVersion !== SYNC_VERDICT_SCHEMA_VERSION) return undefined;
  if (candidate.verdict !== "ok" && candidate.verdict !== "warn" && candidate.verdict !== "crit") return undefined;
  if (!Array.isArray(candidate.reasons) || typeof candidate.evaluatedAt !== "string") return undefined;
  const basis = candidate.basis;
  const rawScopes = basis && typeof basis === "object"
    ? (basis as Partial<SyncVerdictBasis>).scopes
    : undefined;
  const normalizedScopes = rawScopes === undefined
    ? undefined
    : Array.isArray(rawScopes)
      ? rawScopes.map((scope) => {
          if (!scope || typeof scope !== "object") return undefined;
          const candidateScope = scope as Partial<SyncVerdictScopeBasis>;
          if (typeof candidateScope.scopeKey !== "string" || !candidateScope.scopeKey) return undefined;
          if (typeof candidateScope.ackedSeq !== "number" || !Number.isSafeInteger(candidateScope.ackedSeq) || candidateScope.ackedSeq < 0) return undefined;
          if (typeof candidateScope.lastPushedSeq !== "number" || !Number.isSafeInteger(candidateScope.lastPushedSeq) || candidateScope.lastPushedSeq < 0) return undefined;
          return {
            scopeKey: candidateScope.scopeKey,
            ackedSeq: candidateScope.ackedSeq,
            lastPushedSeq: candidateScope.lastPushedSeq
          };
        })
      : undefined;
  const normalizedBasis = basis
    && Number.isSafeInteger(basis.ackedSeq)
    && basis.ackedSeq >= 0
    && Number.isSafeInteger(basis.lastPushedSeq)
    && basis.lastPushedSeq >= 0
    && typeof basis.evaluatedAt === "string"
    && Number.isFinite(Date.parse(basis.evaluatedAt))
    && (rawScopes === undefined || (normalizedScopes !== undefined && normalizedScopes.every(Boolean)))
    ? {
        ackedSeq: basis.ackedSeq,
        lastPushedSeq: basis.lastPushedSeq,
        evaluatedAt: basis.evaluatedAt,
        ...(normalizedScopes ? { scopes: normalizedScopes as SyncVerdictScopeBasis[] } : {})
      }
    : undefined;
  return {
    schemaVersion: SYNC_VERDICT_SCHEMA_VERSION,
    verdict: candidate.verdict,
    reasons: candidate.reasons.filter((reason): reason is string => typeof reason === "string").slice(0, 3),
    outboxDepth: Number.isFinite(candidate.outboxDepth) ? Math.max(0, Number(candidate.outboxDepth)) : 0,
    dlqCount: Number.isFinite(candidate.dlqCount) ? Math.max(0, Number(candidate.dlqCount)) : 0,
    evaluatedAt: candidate.evaluatedAt,
    ...(normalizedBasis ? { basis: normalizedBasis } : {}),
    ...(typeof candidate.lastDrainProgressAt === "string" ? { lastDrainProgressAt: candidate.lastDrainProgressAt } : {}),
    ...(typeof candidate.lastNotificationAt === "string" ? { lastNotificationAt: candidate.lastNotificationAt } : {}),
    ...(candidate.lastNotificationKind === "crit" || candidate.lastNotificationKind === "crit-reminder" || candidate.lastNotificationKind === "recovery"
      ? { lastNotificationKind: candidate.lastNotificationKind }
      : {}),
    ...(typeof candidate.lastCritNotificationAt === "string" ? { lastCritNotificationAt: candidate.lastCritNotificationAt } : {})
  };
}

export function readSyncVerdictSnapshot(path: string): SyncVerdictSnapshot | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return normalizeVerdictSnapshot(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return undefined;
  }
}

/** Remove a staging file this process created; a failed cleanup never masks the write's own error. */
function discardStagingFile(tmp: string): void {
  try {
    unlinkSync(tmp);
  } catch {
    // already renamed into place, or never created
  }
}

/**
 * Publish one cycle's verdict. Not flushed: this runs on every daemon cycle, and the snapshot is
 * re-computed from the live outboxes by the next one. It may be lost or torn when the machine goes down mid-write; the
 * reader then answers "no previous verdict", and what that costs is the notification history
 * only: a box that was already `crit` announces `crit` once more instead of waiting out the
 * reminder interval, and a box that recovered while the file was unreadable sends no `recovery`
 * line. The verdict itself is never wrong for longer than one cycle.
 *
 * The staging name is unique per write and created exclusively, so a leftover from a crashed
 * writer is never reopened by a later process that happens to reuse the pid.
 */
function writeSyncVerdictSnapshot(path: string, snapshot: SyncVerdictSnapshot): void {
  mkdirSync(dirname(path), { recursive: true });
  withPathLock(path, () => {
    const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(snapshot), { flag: "wx" });
      renameSync(tmp, path);
    } catch (error) {
      discardStagingFile(tmp);
      throw error;
    }
  });
}

function notificationForVerdict(
  previous: SyncVerdictSnapshot | undefined,
  verdict: SyncHealthVerdict,
  nowMs: number,
  reminderMs: number
): SyncVerdictNotificationKind | undefined {
  if (verdict === "crit") {
    if (previous?.verdict !== "crit") return "crit";
    const lastCrit = previous.lastCritNotificationAt ? Date.parse(previous.lastCritNotificationAt) : Number.NaN;
    if (!Number.isFinite(lastCrit) || nowMs - lastCrit >= reminderMs) return "crit-reminder";
    return undefined;
  }
  return previous?.verdict === "crit" ? "recovery" : undefined;
}

function assertValidSyncVerdictObservation(observation: SyncVerdictObservation): void {
  const validCount = (value: number) => Number.isSafeInteger(value) && value >= 0;
  if (!validCount(observation.outboxDepth) || !validCount(observation.dlqCount)) {
    throw new Error("Invalid sync observation: counters must be nonnegative finite safe integers.");
  }
  const basis = observation.basis;
  if (basis !== undefined && (
    !basis
    || !validCount(basis.ackedSeq)
    || !validCount(basis.lastPushedSeq)
    || typeof basis.evaluatedAt !== "string"
    || !Number.isFinite(Date.parse(basis.evaluatedAt))
    || (basis.scopes !== undefined && (!Array.isArray(basis.scopes) || basis.scopes.some((scope) =>
      !scope || typeof scope.scopeKey !== "string" || !scope.scopeKey
      || !validCount(scope.ackedSeq) || !validCount(scope.lastPushedSeq))))
  )) {
    throw new Error("Invalid sync observation: progress basis must contain valid counters and evaluation time.");
  }
}

/** Persist one cycle's aggregate health and dispatch transition signals best-effort. */
export function recordSyncVerdict(input: RecordSyncVerdictInput): RecordSyncVerdictResult {
  // Refuse unavailable measurements before persisting or announcing recovery.
  assertValidSyncVerdictObservation(input.observation);
  const previous = readSyncVerdictSnapshot(input.path);
  const now = input.now ?? new Date();
  const notification = notificationForVerdict(
    previous,
    input.observation.verdict,
    now.getTime(),
    input.reminderMs ?? DEFAULT_SYNC_CRIT_REMINDER_MS
  );
  const notifiedAt = now.toISOString();
  const snapshot: SyncVerdictSnapshot = {
    schemaVersion: SYNC_VERDICT_SCHEMA_VERSION,
    verdict: input.observation.verdict,
    reasons: input.observation.reasons.slice(0, 3),
    outboxDepth: Math.max(0, input.observation.outboxDepth),
    dlqCount: Math.max(0, input.observation.dlqCount),
    evaluatedAt: notifiedAt,
    ...(input.observation.basis ? {
      basis: {
        ackedSeq: Math.max(0, input.observation.basis.ackedSeq),
        lastPushedSeq: Math.max(0, input.observation.basis.lastPushedSeq),
        evaluatedAt: input.observation.basis.evaluatedAt,
        ...(input.observation.basis.scopes ? {
          scopes: input.observation.basis.scopes.map((scope) => ({
            scopeKey: scope.scopeKey,
            ackedSeq: Math.max(0, scope.ackedSeq),
            lastPushedSeq: Math.max(0, scope.lastPushedSeq)
          }))
        } : {})
      }
    } : {}),
    ...(input.observation.lastDrainProgressAt ? { lastDrainProgressAt: input.observation.lastDrainProgressAt } : {}),
    ...(notification ? { lastNotificationAt: notifiedAt, lastNotificationKind: notification } : previous?.lastNotificationAt
      ? { lastNotificationAt: previous.lastNotificationAt, ...(previous.lastNotificationKind ? { lastNotificationKind: previous.lastNotificationKind } : {}) }
      : {}),
    ...(notification === "crit" || notification === "crit-reminder"
      ? { lastCritNotificationAt: notifiedAt }
      : previous?.lastCritNotificationAt ? { lastCritNotificationAt: previous.lastCritNotificationAt } : {})
  };
  writeSyncVerdictSnapshot(input.path, snapshot);
  if (notification) {
    try {
      input.emitWarRoomEvent?.(notification, snapshot);
    } catch {
      // transition signaling is observe-only and must never fail a sync cycle
    }
    try {
      input.notifyDesktop?.(notification, snapshot);
    } catch {
      // local notification is best-effort (including missing osascript)
    }
  }
  return notification ? { snapshot, notification } : { snapshot };
}

// A daemon whose pidfile heartbeat is older than this is treated as wedged/dead
// and reclaimable, even if its pid still resolves (guards pid reuse + hangs).
//
// LIVENESS INVARIANT (do not break): the daemon host MUST refresh the heartbeat on
// an INDEPENDENT interval — decoupled from its work-cycle cadence — that is
// comfortably shorter than this TTL, so a healthy-but-idle or mid-slow-cycle daemon
// never reads stale and never gets reclaimed out from under itself. The host's
// beat interval is `DEFAULT_HEARTBEAT_INTERVAL_MS` (30s in apps/cli/src/sync-daemon.ts),
// which sits well under this 90s TTL: ~3 beats fit inside the window, so several
// consecutive missed beats are tolerated before a still-running daemon is declared
// dead. Binding the heartbeat to the (unbounded, degradation-stretched) work cycle
// instead — the 2026-07-04 bug — opens a reclaim window every cycle and multiplies
// daemons. A genuinely crashed daemon writes no beats at all, so it still ages past
// this TTL and is correctly taken over (single-flight preserved; liveness is finite).
export const DEFAULT_HEARTBEAT_TTL_MS = 90_000;

// A daemon whose HEARTBEAT is fresh but whose last SUCCESSFUL PUSH is older than this
// — while its outbox is nonempty — is push-wedged: it is alive and beating, yet it has
// drained nothing for too long. This is exactly the Jul 14 failure the plain heartbeat
// could not see (the zombie kept beating for 4 days while pushing zero). Callers combine
// this with a nonempty-outbox check before declaring the daemon wedged and replacing it.
export const DEFAULT_DAEMON_PUSH_WEDGE_MS = 30 * 60 * 1000;

// --- scope registry (~/.serai/serai-sync.scopes.json) ----------------------

/**
 * One scope the daemon maintains: an in-repo cache dir bound to exactly one
 * (workspace, project). `cacheDir` is the identity — each repo binding resolves to
 * exactly one cache dir, so it dedupes registrations across repeated hooks.
 */
export interface SyncScope {
  cacheDir: string;
  workspaceId: string;
  projectId?: string;
}

export interface SyncScopeRegistryEntry extends SyncScope {
  /**
   * Last time a process with daemon supervision enabled touched this registration (a hook,
   * session-start, or the daemon restoring a scope it pruned). Not every write refreshes it: a
   * `SERAI_SYNC_DAEMON=0` process queues writes without touching it, so hosts prune on this age
   * only when the scope's outbox has no queued or recent work.
   */
  lastSeenAt: string;
}

export interface SyncScopeRegistry {
  schemaVersion: number;
  scopes: SyncScopeRegistryEntry[];
}

function emptyRegistry(): SyncScopeRegistry {
  return { schemaVersion: SYNC_REGISTRY_SCHEMA_VERSION, scopes: [] };
}

function normalizeEntry(value: unknown): SyncScopeRegistryEntry | undefined {
  if (!value || typeof value !== "object") return undefined;
  const entry = value as Partial<SyncScopeRegistryEntry>;
  if (typeof entry.cacheDir !== "string" || !entry.cacheDir) return undefined;
  if (typeof entry.workspaceId !== "string" || !entry.workspaceId) return undefined;
  return {
    cacheDir: entry.cacheDir,
    workspaceId: entry.workspaceId,
    projectId: typeof entry.projectId === "string" && entry.projectId ? entry.projectId : undefined,
    lastSeenAt: typeof entry.lastSeenAt === "string" ? entry.lastSeenAt : new Date(0).toISOString()
  };
}

type RegistryFileRead =
  | { state: "absent" }
  | { state: "unreadable" }
  | { state: "ok"; registry: SyncScopeRegistry };

/**
 * Read one registry document and say which of three things it is. `unreadable` is a file that is
 * there but is not a JSON object: the state a machine going down mid-write leaves (a name with no
 * content, or content cut short). A whole document of another schema version is a deliberate
 * reset, not damage, and reads as an empty registry.
 */
function readRegistryFile(path: string): RegistryFileRead {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    return (error as { code?: string }).code === "ENOENT" ? { state: "absent" } : { state: "unreadable" };
  }
  let parsed: Partial<SyncScopeRegistry> | null;
  try {
    parsed = JSON.parse(text) as Partial<SyncScopeRegistry> | null;
  } catch {
    return { state: "unreadable" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { state: "unreadable" };
  if (parsed.schemaVersion !== SYNC_REGISTRY_SCHEMA_VERSION || !Array.isArray(parsed.scopes)) {
    return { state: "ok", registry: emptyRegistry() };
  }
  const scopes: SyncScopeRegistryEntry[] = [];
  for (const raw of parsed.scopes) {
    const entry = normalizeEntry(raw);
    if (entry) scopes.push(entry);
  }
  return { state: "ok", registry: { schemaVersion: SYNC_REGISTRY_SCHEMA_VERSION, scopes } };
}

/** The flushed copy of the registry's membership; see {@link keepLastGoodMembership}. */
function registryLastGoodPath(path: string): string {
  return `${path}.last-good`;
}

/**
 * The registered scopes. An absent registry is empty. A registry that is present but unreadable
 * is NOT read as empty: that would drop every scope at once, and the daemon would stop visiting
 * outboxes that still hold queued writes until each repository happened to be used again. It
 * answers the last flushed membership instead ({@link keepLastGoodMembership}), and is empty only
 * when that copy is missing or unreadable too.
 */
export function readSyncScopeRegistry(path: string): SyncScopeRegistry {
  const primary = readRegistryFile(path);
  if (primary.state === "ok") return primary.registry;
  if (primary.state === "absent") return emptyRegistry();
  const lastGood = readRegistryFile(registryLastGoodPath(path));
  return lastGood.state === "ok" ? lastGood.registry : emptyRegistry();
}

function registryMembershipKey(registry: SyncScopeRegistry): string {
  return registry.scopes
    .map((entry) => JSON.stringify([entry.cacheDir, entry.workspaceId, entry.projectId ?? null]))
    .sort()
    .join("\n");
}

/**
 * Keep a flushed copy of WHICH scopes are registered, beside the registry.
 *
 * The registry itself is rewritten on a hook's latency budget every time a registration is
 * refreshed, so it is not flushed and a machine going down can leave it unreadable. What must
 * survive that is the membership, not the timestamps, and the membership changes rarely (a
 * repository is first used, rebound, pruned or restored). So this copy is rewritten only when the
 * set of (cache dir, workspace, project) differs from what it holds, and that write is flushed
 * before its rename. A refresh that only moves `lastSeenAt` costs one small read here.
 *
 * Written before the registry: a crash between the two leaves a copy that is one change ahead,
 * never one that still names a binding the registry has since replaced. If the copy cannot be
 * written it is removed, because a stale one could bring a replaced binding back.
 */
function keepLastGoodMembership(path: string, registry: SyncScopeRegistry): void {
  const lastGoodPath = registryLastGoodPath(path);
  const kept = readRegistryFile(lastGoodPath);
  if (kept.state === "ok" && registryMembershipKey(kept.registry) === registryMembershipKey(registry)) return;
  const tmp = `${lastGoodPath}.${process.pid}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(tmp, "wx");
    writeFileSync(fd, JSON.stringify(registry));
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, lastGoodPath);
  } catch {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* nothing left to release */ }
    }
    discardStagingFile(tmp);
    discardStagingFile(lastGoodPath);
    return;
  }
  try {
    fsyncDirectory(dirname(lastGoodPath));
  } catch {
    // The copy's content is whole; a directory that cannot be flushed only risks the older copy.
  }
}

/**
 * Replace the scope registry. Not flushed: hooks register through here on their latency budget.
 * The registry may be lost or torn when the machine goes down mid-write. What that costs is
 * bounded by {@link keepLastGoodMembership}: the reader falls back to the flushed membership, so
 * every scope registered before the final change is still visited and its queued outbox writes
 * still drain. Only `lastSeenAt` values are stale (a scope with no queued work is then pruned as
 * idle and registers again on its next hook), and the registry self-heals on the next
 * registration, which rewrites it whole. No scope is ever synced under another scope's identity.
 *
 * The staging name is unique per write and created exclusively, so a leftover from a crashed
 * writer is never reopened by a later process that happens to reuse the pid.
 */
function writeRegistryAtomic(path: string, registry: SyncScopeRegistry): void {
  mkdirSync(dirname(path), { recursive: true });
  keepLastGoodMembership(path, registry);
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(registry), { flag: "wx" });
    renameSync(tmp, path);
  } catch (error) {
    discardStagingFile(tmp);
    throw error;
  }
}

export function writeSyncScopeRegistry(path: string, registry: SyncScopeRegistry): void {
  withPathLock(path, () => writeRegistryAtomic(path, registry));
}

// Workspace ids that exist only in the demo fixture dataset (fixtures/identity-seed.ts). Every
// fixture project belongs to one of these workspaces, so a fixture (workspace, project) pair is
// exactly "a fixture workspace". A test pins this against createDemoDataset().
const DEMO_FIXTURE_WORKSPACE_IDS: ReadonlySet<string> = new Set(["ws_demo"]);

/**
 * True when a sync scope names a demo fixture workspace, with or without a project. Such a scope can
 * never sync against a real backend (`Workspace not found for SupabaseHubStore: ws_demo`). It reaches
 * a host registry only from a demo-mode process, such as a test or a fixture smoke (backlog A77).
 *
 * The match is on the workspace, never on a project id alone. `proj_serai` and `proj_avenoxos` also
 * normalize to the real project slugs `serai` and `avenoxos` (supabase/runtime-config.ts), so a real
 * workspace uuid paired with one of them is a live binding and must keep syncing.
 */
export function isDemoFixtureSyncScope(scope: Pick<SyncScope, "workspaceId" | "projectId">): boolean {
  return DEMO_FIXTURE_WORKSPACE_IDS.has(scope.workspaceId);
}

/**
 * Insert or refresh `scope` (keyed by cacheDir), bumping `lastSeenAt`. File-locked
 * read-modify-write so concurrent hooks across repos never clobber each other's
 * registration. Returns the registry as written.
 *
 * A demo-fixture scope never displaces a real registration for the same cache dir; the real
 * entry is left untouched. On 2026-09-23 an in-process test session-start registered
 * `ws_demo/proj_serai` for the main checkout's cache dir in the operator's registry. The live
 * daemon then refreshed the demo scope and failed for an hour while the snapshot went stale (A77).
 */
export function upsertSyncScope(path: string, scope: SyncScope, now: Date = new Date()): SyncScopeRegistry {
  mkdirSync(dirname(path), { recursive: true });
  return withPathLock(path, () => {
    const current = readSyncScopeRegistry(path);
    const existing = current.scopes.find((entry) => entry.cacheDir === scope.cacheDir);
    if (existing && isDemoFixtureSyncScope(scope) && !isDemoFixtureSyncScope(existing)) return current;
    const next = current.scopes.filter((entry) => entry.cacheDir !== scope.cacheDir);
    next.push({
      cacheDir: scope.cacheDir,
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      lastSeenAt: now.toISOString()
    });
    const registry: SyncScopeRegistry = { schemaVersion: SYNC_REGISTRY_SCHEMA_VERSION, scopes: next };
    writeRegistryAtomic(path, registry);
    return registry;
  });
}

/**
 * Drop every registration matching `predicate` in one file-locked read-modify-write, so a hook
 * registering another scope at the same moment is never clobbered. Returns the registry as it
 * stands afterwards; the file is not rewritten when nothing matched.
 */
export function removeSyncScopes(
  path: string,
  predicate: (entry: SyncScopeRegistryEntry) => boolean
): SyncScopeRegistry {
  if (!existsSync(path)) return emptyRegistry();
  return withPathLock(path, () => {
    const current = readSyncScopeRegistry(path);
    const scopes = current.scopes.filter((entry) => !predicate(entry));
    if (scopes.length === current.scopes.length) return current;
    const registry: SyncScopeRegistry = { schemaVersion: SYNC_REGISTRY_SCHEMA_VERSION, scopes };
    writeRegistryAtomic(path, registry);
    return registry;
  });
}

function sameRegisteredScope(entry: SyncScopeRegistryEntry, scope: SyncScope): boolean {
  return entry.cacheDir === scope.cacheDir && entry.workspaceId === scope.workspaceId && entry.projectId === scope.projectId;
}

/**
 * Fast read-only probe for hook hot paths: true when this exact scope is already
 * in the registry and its last hook touch is recent enough that a live daemon
 * does not need another locked registry rewrite.
 */
export function isSyncScopeRegistrationFresh(
  path: string,
  scope: SyncScope,
  now: Date = new Date(),
  maxAgeMs: number = DEFAULT_SYNC_SCOPE_REFRESH_TTL_MS
): boolean {
  // The registry file itself, never the last-good fallback: an unreadable registry is not fresh,
  // so the hook that finds it registers again and that write makes the file whole.
  const primary = readRegistryFile(path);
  if (primary.state !== "ok") return false;
  const entry = primary.registry.scopes.find((candidate) => candidate.cacheDir === scope.cacheDir);
  if (!entry || !sameRegisteredScope(entry, scope)) return false;
  const seen = Date.parse(entry.lastSeenAt);
  return Number.isFinite(seen) && now.getTime() - seen <= maxAgeMs;
}

export interface PruneStaleSyncScopesOptions {
  /**
   * Host probe for work the registration timestamp cannot see. A scope whose `lastSeenAt` is
   * stale is still kept while this returns true, typically because its outbox holds pending
   * records or was drained recently.
   */
  isActive?: (entry: SyncScopeRegistryEntry) => boolean;
}

/**
 * Drop scopes whose registration is older than `maxAgeMs` and that the host's `isActive` probe
 * does not vouch for. Pure: returns the filtered registry; the caller persists it. An unparseable
 * `lastSeenAt` counts as stale, so a corrupt entry cannot keep the daemon awake on its own.
 *
 * `lastSeenAt` records the last time a process that supervises the daemon touched the scope, not
 * the last write. A process started with `SERAI_SYNC_DAEMON=0` keeps appending to the scope's
 * outbox without ever refreshing the registration. On 2026-09-24 a daemon pruned a busy scope by
 * age alone and then idled out, stranding 1,454 queued writes for 4.7 h. Hosts pass `isActive`
 * so that queued work, not only a hook touch, keeps a scope alive.
 */
export function pruneStaleSyncScopes(
  registry: SyncScopeRegistry,
  now: Date,
  maxAgeMs: number,
  options: PruneStaleSyncScopesOptions = {}
): SyncScopeRegistry {
  const cutoff = now.getTime() - maxAgeMs;
  const scopes = registry.scopes.filter((entry) => {
    const seen = Date.parse(entry.lastSeenAt);
    if (Number.isFinite(seen) && seen >= cutoff) return true;
    return options.isActive?.(entry) === true;
  });
  return { schemaVersion: SYNC_REGISTRY_SCHEMA_VERSION, scopes };
}

/**
 * Group scopes by workspace so the daemon pulls each workspace once (refresh is
 * workspace-wide; project filtering is the per-snapshot projection) and persists
 * every project's projection from that single pull. Insertion order is preserved.
 */
export function groupScopesByWorkspace(scopes: readonly SyncScope[]): Map<string, SyncScope[]> {
  const grouped = new Map<string, SyncScope[]>();
  for (const scope of scopes) {
    const list = grouped.get(scope.workspaceId);
    if (list) list.push(scope);
    else grouped.set(scope.workspaceId, [scope]);
  }
  return grouped;
}

// --- pidfile single-flight (~/.serai/serai-sync.pid) -----------------------

/**
 * LOAD-REGRESSION-0925 review F4: the mirror drain protocol a daemon's code speaks, stamped into
 * its pidfile by {@link acquireDaemonLock}. Bump it whenever hooks start to depend on a new
 * drain-side contract, so the ensure path can replace a live daemon still running older code.
 *   1 — the drain writes `closeout-session-rows.json` with its seq watermark.
 */
export const SYNC_DAEMON_MIRROR_PROTOCOL = 1;

export interface DaemonPidRecord {
  pid: number;
  startedAt: string;
  heartbeatAt: string;
  /** {@link SYNC_DAEMON_MIRROR_PROTOCOL} of the holder's code; absent for a daemon that predates it. */
  mirrorProtocol?: number;
  /** Build stamp of the installed CLI/core the holder booted from (diagnostic; never ownership proof). */
  build?: string;
  /** Human-legible daemon generation label. Never used as the ownership proof. */
  generation?: number;
  /**
   * Last time a cycle made real push PROGRESS — it pushed operations OR verified every
   * scope's outbox was already empty. Advanced ONLY on progress, never on a bare
   * liveness beat, so a daemon that beats but drains nothing lets this go stale. Absent
   * until the first progress cycle (baseline against `startedAt` until then).
   */
  lastSuccessfulPushAt?: string;
}

export interface DaemonLockHandle {
  pidPath: string;
  pid: number;
  startedAt: string;
  generation?: number;
}

export type DaemonOwnership = "held" | "taken-over" | "absent";

/**
 * Probe pid liveness without signalling. `process.kill(pid, 0)` throws `ESRCH`
 * when the process is gone and `EPERM` when it is alive but owned by another user
 * (still alive). A non-positive pid is never alive.
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === "EPERM";
  }
}

export function readDaemonPidRecord(pidPath: string): DaemonPidRecord | undefined {
  if (!existsSync(pidPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(pidPath, "utf8")) as Partial<DaemonPidRecord> | null;
    if (!parsed || typeof parsed.pid !== "number") return undefined;
    return {
      pid: parsed.pid,
      startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
      heartbeatAt: typeof parsed.heartbeatAt === "string" ? parsed.heartbeatAt : "",
      ...(typeof parsed.generation === "number" && Number.isSafeInteger(parsed.generation) && parsed.generation > 0
        ? { generation: parsed.generation }
        : {}),
      ...(typeof parsed.mirrorProtocol === "number" && Number.isSafeInteger(parsed.mirrorProtocol)
        ? { mirrorProtocol: parsed.mirrorProtocol }
        : {}),
      ...(typeof parsed.build === "string" && parsed.build.length > 0 ? { build: parsed.build } : {}),
      ...(typeof parsed.lastSuccessfulPushAt === "string" ? { lastSuccessfulPushAt: parsed.lastSuccessfulPushAt } : {})
    };
  } catch {
    return undefined;
  }
}

/**
 * Age of the daemon's last successful push, in ms. Falls back to `startedAt` when no
 * progress has been recorded yet (a fresh daemon that has never pushed is measured from
 * boot). `undefined` when neither timestamp is parseable.
 */
export function daemonPushProgressAgeMs(record: DaemonPidRecord, now: Date = new Date()): number | undefined {
  const baseline = Date.parse(record.lastSuccessfulPushAt ?? record.startedAt);
  return Number.isFinite(baseline) ? Math.max(0, now.getTime() - baseline) : undefined;
}

/**
 * True when the daemon is LIVE (pid running + heartbeat fresh) yet its last successful
 * push is older than `pushWedgeMs` — the honest-heartbeat wedge signal the plain
 * liveness probe misses. Callers MUST additionally confirm the outbox is nonempty
 * before acting: a stale push age with an empty queue is just an idle daemon, not a
 * wedge (the daemon marks empty-queue verification as progress, so a healthy idle
 * daemon never trips this anyway).
 */
export function isDaemonPushProgressStale(
  pidPath: string,
  now: Date = new Date(),
  pushWedgeMs: number = DEFAULT_DAEMON_PUSH_WEDGE_MS,
  heartbeatTtlMs: number = DEFAULT_HEARTBEAT_TTL_MS
): boolean {
  if (!isDaemonLive(pidPath, now, heartbeatTtlMs)) return false;
  const record = readDaemonPidRecord(pidPath);
  if (!record) return false;
  const ageMs = daemonPushProgressAgeMs(record, now);
  return ageMs !== undefined && ageMs > pushWedgeMs;
}

/**
 * A daemon is live when its pid is running AND its heartbeat is fresh (it rewrites
 * the pidfile each cycle). A running pid with a stale heartbeat is a wedged or
 * pid-reused holder and is reclaimable. A pidfile with no heartbeat yet (between
 * acquire and the first cycle) counts as live so a racing acquirer backs off.
 */
export function isDaemonLive(pidPath: string, now: Date = new Date(), heartbeatTtlMs: number = DEFAULT_HEARTBEAT_TTL_MS): boolean {
  const record = readDaemonPidRecord(pidPath);
  if (!record) return false;
  if (!isProcessAlive(record.pid)) return false;
  const beat = Date.parse(record.heartbeatAt);
  if (!Number.isFinite(beat)) return record.heartbeatAt === "";
  return now.getTime() - beat <= heartbeatTtlMs;
}

function writePidfileExclusive(
  pidPath: string,
  now: Date,
  options: { generation?: number; build?: string } = {}
): DaemonLockHandle {
  const startedAt = now.toISOString();
  const generation = options.generation;
  const record: DaemonPidRecord = {
    pid: process.pid,
    startedAt,
    heartbeatAt: startedAt,
    ...(generation !== undefined ? { generation } : {}),
    mirrorProtocol: SYNC_DAEMON_MIRROR_PROTOCOL,
    ...(options.build ? { build: options.build } : {})
  };
  const fd = openSync(pidPath, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(record));
  } finally {
    closeSync(fd);
  }
  return { pidPath, pid: process.pid, startedAt, ...(generation !== undefined ? { generation } : {}) };
}

/**
 * Acquire the machine-global daemon pidfile (`O_EXCL`). Returns a handle on
 * success, or `undefined` when a LIVE daemon already holds it (single-flight: the
 * second daemon exits). A dead/stale holder is reclaimed. The acquirer MUST call
 * {@link writeDaemonHeartbeat} each cycle and {@link releaseDaemonLock} on exit.
 */
export function acquireDaemonLock(
  pidPath: string,
  now: Date = new Date(),
  options: { generation?: number; build?: string } = {}
): DaemonLockHandle | undefined {
  mkdirSync(dirname(pidPath), { recursive: true, mode: 0o700 });
  try {
    return writePidfileExclusive(pidPath, now, options);
  } catch (error) {
    if ((error as { code?: string }).code !== "EEXIST") throw error;
  }
  // Conditional removal: a second acquirer that judged the same dead holder must not unlink the
  // pidfile the first one has just re-created, or both would run as "the" daemon until a beat.
  removeLockFileIfStale(pidPath, (path) => !isDaemonLive(path, now));
  try {
    return writePidfileExclusive(pidPath, now, options);
  } catch {
    return undefined; // another daemon won the reclaim
  }
}

/**
 * Outcome of a heartbeat refresh, so a host can react to a lost lock:
 * - `written`    — we still own the pidfile; a fresh heartbeat was persisted.
 * - `taken-over` — a DIFFERENT, still-LIVE pid now owns the pidfile: a newcomer
 *                  reclaimed our (stale) lock while we ran. The caller must shut this
 *                  now-redundant daemon down instead of double-driving the cloud.
 * - `absent`     — the pidfile is missing, or held by a dead/mismatched record that
 *                  is not a live foreign owner. We did NOT write (never clobber a
 *                  reclaimer's file); no live takeover was observed this beat.
 */
export type WriteDaemonHeartbeatResult = "written" | "taken-over" | "absent";

function classifyDaemonOwnership(
  record: DaemonPidRecord | undefined,
  startedAt: string,
  pid: number
): DaemonOwnership {
  if (!record) return "absent";
  if (record.pid === pid && record.startedAt === startedAt) return "held";
  return record.pid !== pid && isProcessAlive(record.pid) ? "taken-over" : "absent";
}

/** Read-only proof that the caller still owns the pidfile generation. */
export function assertDaemonOwnership(
  pidPath: string,
  startedAt: string,
  pid: number = process.pid
): DaemonOwnership {
  return classifyDaemonOwnership(readDaemonPidRecord(pidPath), startedAt, pid);
}

/**
 * Rewrite the pidfile with a fresh heartbeat (atomic temp + rename) IFF we still own
 * it, self-checking ownership on the way and REPORTING the outcome. Called on the
 * host's independent heartbeat interval (see {@link DEFAULT_HEARTBEAT_TTL_MS}) so
 * {@link isDaemonLive} distinguishes a ticking daemon from a wedged one and a hook
 * knows whether to respawn. If a live newcomer has reclaimed the lock (stale takeover)
 * this returns `taken-over` so the host yields — closing the "loses ownership but
 * cycles forever alongside the new owner" leak that piled up daemons on 2026-07-04.
 */
export interface RefreshDaemonHeartbeatOptions {
  /**
   * Mark this beat as real push PROGRESS: stamp `lastSuccessfulPushAt = now`. Set ONLY
   * when the cycle actually pushed operations or verified every outbox empty. A plain
   * liveness beat (default) preserves the prior `lastSuccessfulPushAt` so a beating-but-
   * draining-nothing daemon lets its push age go stale (the honest-heartbeat signal).
   */
  markPushProgress?: boolean;
}

/**
 * See the contract above {@link RefreshDaemonHeartbeatOptions}. Loss semantics of the write: the
 * beat is not flushed (it repeats on the heartbeat interval), so a machine that goes down
 * mid-beat may leave the pidfile lost or torn. That is safe to lose: the daemon that wrote it died with the machine, an
 * unreadable pidfile reads as "no live daemon" ({@link isDaemonLive} is false), and the next
 * acquirer reclaims the file and starts a fresh generation. The only state that does not come
 * back is `lastSuccessfulPushAt`, which the new daemon measures from its own start.
 *
 * The staging name is unique per beat and created exclusively, so a leftover from a crashed
 * daemon is never reopened by a later process that happens to reuse the pid.
 */
export function refreshDaemonHeartbeat(
  pidPath: string,
  startedAt: string,
  now: Date = new Date(),
  options: RefreshDaemonHeartbeatOptions = {}
): WriteDaemonHeartbeatResult {
  const current = readDaemonPidRecord(pidPath);
  const ownership = classifyDaemonOwnership(current, startedAt, process.pid);
  if (ownership !== "held") return ownership;
  if (!current) return "absent";
  const lastSuccessfulPushAt = options.markPushProgress ? now.toISOString() : current.lastSuccessfulPushAt;
  const record: DaemonPidRecord = {
    pid: process.pid,
    startedAt,
    heartbeatAt: now.toISOString(),
    ...(current.generation !== undefined ? { generation: current.generation } : {}),
    ...(current.mirrorProtocol !== undefined ? { mirrorProtocol: current.mirrorProtocol } : {}),
    ...(current.build !== undefined ? { build: current.build } : {}),
    ...(lastSuccessfulPushAt ? { lastSuccessfulPushAt } : {})
  };
  const tmp = `${pidPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(record), { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(tmp, pidPath);
  } catch (error) {
    discardStagingFile(tmp);
    throw error;
  }
  return "written";
}

/**
 * Void wrapper over {@link refreshDaemonHeartbeat} for callers that only need the
 * write and don't act on the ownership outcome (e.g. the fleet conductor, which owns a
 * dedicated pidfile). Same write-only-if-owned + never-clobber-a-reclaimer semantics.
 */
export function writeDaemonHeartbeat(pidPath: string, startedAt: string, now: Date = new Date()): void {
  refreshDaemonHeartbeat(pidPath, startedAt, now);
}

/** Release the pidfile only when both pid and incarnation discriminator still match. */
export function releaseDaemonLock(pidPath: string, startedAt: string): void {
  const record = readDaemonPidRecord(pidPath);
  if (!record || record.pid !== process.pid || record.startedAt !== startedAt) return;
  try {
    unlinkSync(pidPath);
  } catch {
    // already gone
  }
}
