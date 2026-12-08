import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import type { Stats } from "node:fs";
import nativePath, { basename, dirname, join, relative, resolve, sep } from "node:path";
import {
  applyLocalCacheLifecyclePlan,
  appendExactLifecycleReceipt,
  appendMetricSnapshots,
  assertLifecycleReceiptIdempotencyKeyAvailable,
  assertLocalCacheLifecyclePlan,
  buildLocalCacheLifecyclePlan,
  createReceipt,
  localCacheArtifactKinds,
  sha256,
  type HubStore,
  type LocalCacheArtifact,
  type LocalCacheArtifactKind,
  type LocalCacheGuardEvidence,
  type LocalCacheLifecycleExecution,
  type LocalCacheLifecyclePlan,
  type LocalCacheSnapshot,
  type UUID
} from "@serai/core";

const HOUR_MS = 3_600_000;
const FLEET_HOT_WINDOW_HOURS = 24;
const LOG_HOT_WINDOW_HOURS = 14 * 24;
const ARCHIVE_HOT_WINDOW_HOURS = 7 * 24;

interface FleetManifestLaneShape {
  status?: unknown;
  pid?: unknown;
  pidfilePath?: unknown;
  worktreePath?: unknown;
}

interface FleetManifestShape {
  lanes?: unknown;
}

export interface LocalCacheHostDependencies {
  isProcessAlive?: (pid: number) => LocalCacheGuardEvidence;
  git?: (cwd: string, args: string[]) => string | undefined;
  lstat?: (path: string) => Stats;
  readdir?: (path: string) => string[];
}

export interface LocalCacheLifecycleCommandInput {
  command: string;
  flags: Record<string, unknown>;
  cwd?: string;
  now?: Date;
  dependencies?: LocalCacheHostDependencies;
  runtimeStore?: HubStore;
  workspaceId?: UUID;
  projectId?: UUID;
  actorId?: UUID;
}

function recordLocalCacheLifecycle(
  input: LocalCacheLifecycleCommandInput,
  plan: LocalCacheLifecyclePlan,
  operation: "inspect" | "status" | "plan" | "apply",
  execution?: LocalCacheLifecycleExecution
): void {
  if (!input.runtimeStore || !input.workspaceId || !input.actorId) return;
  const unresolvedDlq = plan.items.filter((item) =>
    item.artifact.kind === "dlq" &&
    (item.artifact.guards.dlqTerminal !== true || item.artifact.guards.deliveryAcknowledged !== true)
  ).length;
  appendMetricSnapshots(
    input.runtimeStore,
    { workspaceId: input.workspaceId, projectId: input.projectId },
    [
      { metricKey: "lifecycle.host.total_bytes", value: plan.totalBytes, window: "point", runRef: plan.id, recordedAt: plan.createdAt },
      { metricKey: "lifecycle.host.budget_bytes", value: plan.budgetBytes, window: "point", runRef: plan.id, recordedAt: plan.createdAt },
      { metricKey: "lifecycle.host.eligible_bytes", value: plan.totals.eligibleBytes, window: "point", runRef: plan.id, recordedAt: plan.createdAt },
      { metricKey: "lifecycle.host.blocked_bytes", value: plan.totals.blockedBytes, window: "point", runRef: plan.id, recordedAt: plan.createdAt },
      { metricKey: "lifecycle.host.unresolved_dlq", value: unresolvedDlq, window: "point", runRef: plan.id, recordedAt: plan.createdAt }
    ]
  );
  const safeResult = {
    operation,
    planId: plan.id,
    planHash: plan.hash,
    policyVersion: plan.policyVersion,
    policyHash: plan.policyHash,
    totalBytes: plan.totalBytes,
    budgetBytes: plan.budgetBytes,
    eligibleBytes: plan.totals.eligibleBytes,
    blockedBytes: plan.totals.blockedBytes,
    unresolvedDlq,
    executionTotals: execution?.totals
  };
  const expected = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: `hub_local_cache_lifecycle_${operation}`,
    riskLevel: operation === "apply" ? "destructive" : "read",
    status: execution?.totals.failed ? "failed" : operation === "apply" ? "executed" : "planned",
    idempotencyKey: `local-cache-lifecycle:${operation}:${plan.id}:${plan.hash}`,
    input: {
      operation,
      planId: plan.id,
      planHash: plan.hash,
      policyVersion: plan.policyVersion,
      policyHash: plan.policyHash
    },
    outputHash: sha256(safeResult),
    metadata: {
      policyVersion: plan.policyVersion,
      policyHash: plan.policyHash,
      localCacheLifecycle: safeResult,
      localPathsPersisted: false
    }
  });
  appendExactLifecycleReceipt(
    input.runtimeStore,
    expected,
    `Local cache lifecycle ${operation}`
  );
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function defaultProcessAlive(pid: number): LocalCacheGuardEvidence {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error
      ? String((error as { code?: unknown }).code)
      : undefined;
    if (code === "ESRCH") return false;
    return "unknown";
  }
}

function defaultGit(cwd: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
  } catch {
    return undefined;
  }
}

function parsePositiveInteger(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive safe integer.`);
  }
  return parsed;
}

function cacheRootFrom(input: Pick<LocalCacheLifecycleCommandInput, "flags" | "cwd">): string {
  const cwd = input.cwd ?? process.cwd();
  const requested = typeof input.flags.cacheDir === "string"
    ? input.flags.cacheDir
    : join(typeof input.flags.projectRoot === "string" ? input.flags.projectRoot : cwd, ".serai", "cache");
  return resolve(requested);
}

/**
 * Does `rel`, a `relative(cacheRoot, target)` answer, name a target outside the cache root?
 *
 * Under the Windows grammar `relative()` answers with an ABSOLUTE path when the target sits on a
 * different drive or share than the root. That answer does not start with `..`, so it is
 * recognised through `isAbsolute`. `pathApi` is a test seam; every production caller omits it.
 */
export function relativePathLeavesCacheRoot(
  rel: string,
  pathApi: Pick<typeof nativePath, "isAbsolute" | "sep"> = nativePath
): boolean {
  return rel === ".." || rel.startsWith(`..${pathApi.sep}`) || pathApi.isAbsolute(rel);
}

function assertInsideCacheRoot(cacheRoot: string, path: string): void {
  const rel = relative(cacheRoot, resolve(path));
  if (!rel || relativePathLeavesCacheRoot(rel) || resolve(path) === cacheRoot) {
    throw new Error("Refusing lifecycle action outside or at cache root.");
  }
}

interface PathStats {
  bytes: number;
  modifiedAtMs: number;
  containsSymlink: boolean;
}

function pathStats(path: string, dependencies: Required<LocalCacheHostDependencies>): PathStats {
  const entry = dependencies.lstat(path);
  if (entry.isSymbolicLink()) {
    return { bytes: entry.size, modifiedAtMs: entry.mtimeMs, containsSymlink: true };
  }
  if (!entry.isDirectory()) {
    return { bytes: entry.size, modifiedAtMs: entry.mtimeMs, containsSymlink: false };
  }
  let bytes = entry.size;
  let modifiedAtMs = entry.mtimeMs;
  let containsSymlink = false;
  for (const child of dependencies.readdir(path)) {
    const stats = pathStats(join(path, child), dependencies);
    bytes += stats.bytes;
    modifiedAtMs = Math.max(modifiedAtMs, stats.modifiedAtMs);
    containsSymlink ||= stats.containsSymlink;
  }
  return { bytes, modifiedAtMs, containsSymlink };
}

function classifyRelativeFile(path: string): LocalCacheArtifactKind {
  const normalized = path.split(sep).join("/");
  if (normalized.startsWith("fleets/")) {
    if (normalized.includes("/worktrees/")) return "worktree";
    if (
      normalized.includes("/logs/") ||
      normalized.endsWith(".log") ||
      normalized.endsWith(".out.log") ||
      normalized.endsWith(".err.log") ||
      normalized.includes("journal")
    ) return "log";
    return "fleet";
  }
  if (normalized === "snapshot.json") return "snapshot";
  if (normalized.startsWith("embeddings/")) return "embedding";
  if (normalized.startsWith("harness/")) return "harness";
  if (normalized.startsWith("outbox.archive/") || normalized.includes(".redriven-")) return "archive";
  if (normalized.includes("dlq")) return "dlq";
  if (normalized.startsWith("outbox")) return "outbox";
  return "other";
}

function emptyBytesByKind(): Record<LocalCacheArtifactKind, number> {
  return Object.fromEntries(localCacheArtifactKinds.map((kind) => [kind, 0])) as Record<
    LocalCacheArtifactKind,
    number
  >;
}

function inventoryFiles(cacheRoot: string, dependencies: Required<LocalCacheHostDependencies>): {
  totalBytes: number;
  bytesByKind: Record<LocalCacheArtifactKind, number>;
  fleetStats: Map<string, PathStats>;
} {
  const bytesByKind = emptyBytesByKind();
  const fleetStats = new Map<string, PathStats>();
  const fleetRoot = join(cacheRoot, "fleets");
  let totalBytes = 0;
  const visit = (path: string): PathStats => {
    const entry = dependencies.lstat(path);
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      const aggregate: PathStats = {
        bytes: entry.size,
        modifiedAtMs: entry.mtimeMs,
        containsSymlink: false
      };
      for (const child of dependencies.readdir(path)) {
        const childStats = visit(join(path, child));
        aggregate.bytes += childStats.bytes;
        aggregate.modifiedAtMs = Math.max(aggregate.modifiedAtMs, childStats.modifiedAtMs);
        aggregate.containsSymlink ||= childStats.containsSymlink;
      }
      if (dirname(path) === fleetRoot) fleetStats.set(path, aggregate);
      return aggregate;
    }
    const bytes = entry.size;
    totalBytes += bytes;
    bytesByKind[classifyRelativeFile(relative(cacheRoot, path))] += bytes;
    return { bytes, modifiedAtMs: entry.mtimeMs, containsSymlink: entry.isSymbolicLink() };
  };
  if (existsSync(cacheRoot)) {
    for (const child of dependencies.readdir(cacheRoot)) visit(join(cacheRoot, child));
  }
  return { totalBytes, bytesByKind, fleetStats };
}

function manifestLanes(manifest: unknown): FleetManifestLaneShape[] | undefined {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return undefined;
  const lanes = (manifest as FleetManifestShape).lanes;
  if (!Array.isArray(lanes)) return undefined;
  if (!lanes.every((lane) => lane && typeof lane === "object" && !Array.isArray(lane))) return undefined;
  return lanes as FleetManifestLaneShape[];
}

function processAbsentForFleet(
  fleetDir: string,
  lanes: FleetManifestLaneShape[] | undefined,
  isProcessAlive: (pid: number) => LocalCacheGuardEvidence
): LocalCacheGuardEvidence {
  const pids: number[] = [];
  let malformed = false;
  const pidPaths = [join(fleetDir, "conductor.pid")];
  for (const lane of lanes ?? []) {
    if (typeof lane.pid === "number" && Number.isSafeInteger(lane.pid) && lane.pid > 0) pids.push(lane.pid);
    else if (lane.pid !== undefined) malformed = true;
    if (typeof lane.pidfilePath === "string") pidPaths.push(lane.pidfilePath);
  }
  for (const pidPath of pidPaths) {
    if (!existsSync(pidPath)) continue;
    const parsed = Number(readFileSync(pidPath, "utf8").trim().split(/\s+/)[0]);
    if (Number.isSafeInteger(parsed) && parsed > 0) pids.push(parsed);
    else malformed = true;
  }
  if (malformed) return "unknown";
  for (const pid of pids) {
    const alive = isProcessAlive(pid);
    if (alive === true) return false;
    if (alive === "unknown") return "unknown";
  }
  return true;
}

function worktreeGuards(
  lanes: FleetManifestLaneShape[] | undefined,
  git: (cwd: string, args: string[]) => string | undefined
): { worktreeClean: LocalCacheGuardEvidence; commitsDurable: LocalCacheGuardEvidence } {
  const paths = (lanes ?? [])
    .map((lane) => typeof lane.worktreePath === "string" ? resolve(lane.worktreePath) : undefined)
    .filter((path): path is string => Boolean(path && existsSync(path)));
  if (paths.length === 0) return { worktreeClean: true, commitsDurable: true };
  let clean: LocalCacheGuardEvidence = true;
  let durable: LocalCacheGuardEvidence = true;
  for (const path of paths) {
    const status = git(path, ["status", "--porcelain=v1", "--untracked-files=all"]);
    if (status === undefined) clean = "unknown";
    else if (status.length > 0) clean = false;
    const remoteRefs = git(path, ["branch", "-r", "--contains", "HEAD", "--format=%(refname)"]);
    if (remoteRefs === undefined) durable = "unknown";
    else if (remoteRefs.length === 0) durable = false;
  }
  return { worktreeClean: clean, commitsDurable: durable };
}

function fleetArtifact(
  fleetDir: string,
  stats: PathStats,
  now: Date,
  dependencies: Required<LocalCacheHostDependencies>
): LocalCacheArtifact {
  const manifest = readJson(join(fleetDir, "manifest.json"));
  const lanes = manifestLanes(manifest);
  const terminal = lanes === undefined || lanes.length === 0
    ? "unknown"
    : lanes.every((lane) => lane.status === "completed" || lane.status === "failed");
  const processAbsent = processAbsentForFleet(fleetDir, lanes, dependencies.isProcessAlive);
  const recentHeartbeat = now.getTime() - stats.modifiedAtMs < HOUR_MS;
  const worktrees = worktreeGuards(lanes, dependencies.git);
  const hasHold = [".lifecycle-hold", ".lifecycle-hold.json"].some((name) => existsSync(join(fleetDir, name)));
  return {
    id: `fleet:${basename(fleetDir)}`,
    kind: "fleet",
    path: resolve(fleetDir),
    bytes: stats.bytes,
    modifiedAt: new Date(stats.modifiedAtMs).toISOString(),
    hotWindowHours: FLEET_HOT_WINDOW_HOURS,
    guards: {
      terminal,
      processAbsent,
      noLiveLease: terminal === true ? true : terminal === false ? false : "unknown",
      noRecentHeartbeat: !recentHeartbeat,
      ...worktrees,
      deliveryAcknowledged: true,
      dlqTerminal: true,
      noHold: !hasHold && !stats.containsSymlink
    },
    metadata: {
      laneCount: lanes?.length,
      containsSymlink: stats.containsSymlink
    }
  };
}

function standaloneArtifact(
  path: string,
  kind: LocalCacheArtifactKind,
  hotWindowHours: number,
  dependencies: Required<LocalCacheHostDependencies>
): LocalCacheArtifact {
  const stats = pathStats(path, dependencies);
  const name = basename(path);
  const acknowledged = /\.(?:dropped|redriven|acked|delivered)[.-]/i.test(name) && !/quarantine/i.test(name);
  const held = existsSync(`${path}.hold`);
  const guards: LocalCacheArtifact["guards"] = {
    noHold: !held && !stats.containsSymlink
  };
  if (kind === "archive") guards.deliveryAcknowledged = acknowledged;
  if (kind === "dlq") {
    guards.deliveryAcknowledged = acknowledged;
    guards.dlqTerminal = acknowledged;
  }
  if (kind === "outbox") guards.deliveryAcknowledged = false;
  if (kind === "snapshot" || kind === "embedding") {
    guards.rebuildable = true;
    guards.notCurrentGeneration = false;
  }
  if (kind === "harness") {
    guards.processAbsent = "unknown";
    guards.noRecentHeartbeat = "unknown";
  }
  return {
    id: `${kind}:${name}`,
    kind,
    path: resolve(path),
    bytes: stats.bytes,
    modifiedAt: new Date(stats.modifiedAtMs).toISOString(),
    hotWindowHours,
    guards,
    metadata: { containsSymlink: stats.containsSymlink }
  };
}

export function inspectLocalCacheLifecycle(
  cacheRootInput: string,
  input: { now?: Date; dependencies?: LocalCacheHostDependencies } = {}
): LocalCacheSnapshot {
  const cacheRoot = resolve(cacheRootInput);
  const now = input.now ?? new Date();
  const dependencies: Required<LocalCacheHostDependencies> = {
    isProcessAlive: input.dependencies?.isProcessAlive ?? defaultProcessAlive,
    git: input.dependencies?.git ?? defaultGit,
    lstat: input.dependencies?.lstat ?? lstatSync,
    readdir: input.dependencies?.readdir ?? ((path) => readdirSync(path))
  };
  if (!existsSync(cacheRoot)) {
    return {
      cacheRoot,
      inspectedAt: now.toISOString(),
      totalBytes: 0,
      bytesByKind: emptyBytesByKind(),
      artifacts: []
    };
  }
  if (!statSync(cacheRoot).isDirectory()) throw new Error("Local cache root is not a directory.");
  const inventory = inventoryFiles(cacheRoot, dependencies);
  const artifacts: LocalCacheArtifact[] = [];
  const fleetRoot = join(cacheRoot, "fleets");
  if (existsSync(fleetRoot)) {
    for (const name of readdirSync(fleetRoot).sort()) {
      const path = join(fleetRoot, name);
      // The inventory walk does not descend a symlinked `fleets` root, so its children are absent
      // from the map; they are still fleet directories and keep their fleet guards.
      const stats = inventory.fleetStats.get(path)
        ?? (lstatSync(path).isDirectory() ? pathStats(path, dependencies) : undefined);
      if (stats) {
        artifacts.push(fleetArtifact(path, stats, now, dependencies));
      } else {
        artifacts.push(standaloneArtifact(path, "other", LOG_HOT_WINDOW_HOURS, dependencies));
      }
    }
  }

  const archiveRoot = join(cacheRoot, "outbox.archive");
  if (existsSync(archiveRoot)) {
    for (const name of readdirSync(archiveRoot).sort()) {
      artifacts.push(standaloneArtifact(join(archiveRoot, name), "archive", ARCHIVE_HOT_WINDOW_HOURS, dependencies));
    }
  }
  for (const name of readdirSync(cacheRoot).sort()) {
    const path = join(cacheRoot, name);
    if (name === "fleets" || name === "outbox.archive" || name === "lifecycle-plans") continue;
    if (name === "snapshot.json") artifacts.push(standaloneArtifact(path, "snapshot", 24, dependencies));
    else if (name === "embeddings") artifacts.push(standaloneArtifact(path, "embedding", 30 * 24, dependencies));
    else if (name === "harness") artifacts.push(standaloneArtifact(path, "harness", 7 * 24, dependencies));
    else if (name.includes(".redriven-")) artifacts.push(standaloneArtifact(path, "archive", ARCHIVE_HOT_WINDOW_HOURS, dependencies));
    else if (name.includes("dlq")) artifacts.push(standaloneArtifact(path, "dlq", ARCHIVE_HOT_WINDOW_HOURS, dependencies));
    else if (name.startsWith("outbox")) artifacts.push(standaloneArtifact(path, "outbox", ARCHIVE_HOT_WINDOW_HOURS, dependencies));
  }
  return {
    cacheRoot,
    inspectedAt: now.toISOString(),
    totalBytes: inventory.totalBytes,
    bytesByKind: inventory.bytesByKind,
    artifacts
  };
}

export function defaultLocalCachePlanPath(cacheRoot: string, planId: string): string {
  return join(cacheRoot, "lifecycle-plans", `${planId}.json`);
}

/**
 * Persist a plan for a later `apply`. Not flushed, and safe to lose: a plan is a short-lived
 * proposal (it expires within minutes) that planning again rebuilds from the cache as it then
 * stands. Losing it never removes or keeps anything by itself, because `apply` deletes only
 * what a readable plan lists, and only when that plan still carries the hash the operator
 * passes: {@link readLocalCachePlan} throws on a plan that is missing or cut short, and the
 * hash check refuses any other content.
 *
 * The staging name is unique per write and created exclusively, so a leftover from an earlier
 * planner with the same process id is never reopened.
 */
export function writeLocalCachePlan(path: string, plan: LocalCacheLifecyclePlan): void {
  const target = resolve(path);
  mkdirSync(dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(plan, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    chmodSync(temporary, 0o600);
    renameSync(temporary, target);
  } finally {
    // A no-op after a successful rename; otherwise it removes only this write's own file.
    rmSync(temporary, { force: true });
  }
}

export function readLocalCachePlan(path: string): LocalCacheLifecyclePlan {
  const parsed = readJson(resolve(path));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid local cache lifecycle plan.");
  }
  return parsed as LocalCacheLifecyclePlan;
}

function hostAdapter(
  cacheRoot: string,
  now: Date,
  dependencies?: LocalCacheHostDependencies
): Parameters<typeof applyLocalCacheLifecyclePlan>[0] {
  const inspectSnapshot = (): LocalCacheSnapshot =>
    inspectLocalCacheLifecycle(cacheRoot, { now, dependencies });
  return {
    inspect: (path) => inspectSnapshot().artifacts.find((artifact) => artifact.path === resolve(path)),
    remove: (path) => {
      const target = resolve(path);
      assertInsideCacheRoot(cacheRoot, target);
      if (!existsSync(target)) return;
      const realRoot = realpathSync(cacheRoot);
      const realParent = realpathSync(dirname(target));
      const parentRelative = relative(realRoot, realParent);
      if (relativePathLeavesCacheRoot(parentRelative)) {
        throw new Error("Refusing lifecycle action through a path outside cache root.");
      }
      if (lstatSync(target).isSymbolicLink()) {
        throw new Error("Refusing lifecycle deletion of symlink target.");
      }
      rmSync(target, { recursive: true, force: false });
    }
  };
}

export async function handleLocalCacheLifecycleCommand(
  input: LocalCacheLifecycleCommandInput
): Promise<Record<string, unknown>> {
  const cacheRoot = cacheRootFrom(input);
  const now = input.now ?? new Date();
  if (input.command === "cache:lifecycle-inspect" || input.command === "cache:lifecycle-status") {
    const snapshot = inspectLocalCacheLifecycle(cacheRoot, {
      now,
      dependencies: input.dependencies
    });
    const plan = buildLocalCacheLifecyclePlan(snapshot, {
      planId: "inspection",
      createdAt: now.toISOString(),
      budgetBytes: parsePositiveInteger(input.flags.cacheBudgetBytes, "--cacheBudgetBytes")
    });
    recordLocalCacheLifecycle(
      input,
      plan,
      input.command === "cache:lifecycle-inspect" ? "inspect" : "status"
    );
    return {
      command: input.command,
      cacheRoot,
      inspectedAt: snapshot.inspectedAt,
      totalBytes: snapshot.totalBytes,
      bytesByKind: snapshot.bytesByKind,
      budgetBytes: plan.budgetBytes,
      overBudgetBytes: plan.overBudgetBytes,
      totals: plan.totals,
      items: plan.items
    };
  }
  if (input.command === "cache:lifecycle-plan") {
    const snapshot = inspectLocalCacheLifecycle(cacheRoot, {
      now,
      dependencies: input.dependencies
    });
    const plan = buildLocalCacheLifecyclePlan(snapshot, {
      createdAt: now.toISOString(),
      expiresInMinutes: parsePositiveInteger(input.flags.expiresInMinutes, "--expiresInMinutes"),
      budgetBytes: parsePositiveInteger(input.flags.cacheBudgetBytes, "--cacheBudgetBytes")
    });
    const planPath = typeof input.flags.file === "string"
      ? resolve(input.flags.file)
      : defaultLocalCachePlanPath(cacheRoot, plan.id);
    assertInsideCacheRoot(cacheRoot, planPath);
    writeLocalCachePlan(planPath, plan);
    recordLocalCacheLifecycle(input, plan, "plan");
    return { command: input.command, mode: "plan", planPath, plan };
  }
  if (input.command === "cache:lifecycle-apply") {
    if (input.flags.apply !== true) {
      throw new Error("cache lifecycle-apply requires --apply.");
    }
    const planPath = typeof input.flags.file === "string" ? resolve(input.flags.file) : undefined;
    const planHash = typeof input.flags.planHash === "string" ? input.flags.planHash : undefined;
    if (!planPath || !planHash) {
      throw new Error("cache lifecycle-apply requires --file and --planHash.");
    }
    assertInsideCacheRoot(cacheRoot, planPath);
    const plan = readLocalCachePlan(planPath);
    if (resolve(plan.cacheRoot) !== cacheRoot) {
      throw new Error("Local cache plan root mismatch.");
    }
    assertLocalCacheLifecyclePlan(plan, now.toISOString());
    if (input.runtimeStore && input.workspaceId && input.actorId) {
      await assertLifecycleReceiptIdempotencyKeyAvailable(input.runtimeStore, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        sessionId: undefined,
        idempotencyKey: `local-cache-lifecycle:apply:${plan.id}:${plan.hash}`
      }, "Local cache lifecycle apply");
    }
    const execution = await applyLocalCacheLifecyclePlan(
      hostAdapter(cacheRoot, now, input.dependencies),
      plan,
      { planHash, now: now.toISOString() }
    );
    recordLocalCacheLifecycle(input, plan, "apply", execution);
    return { command: input.command, mode: "apply", planPath, execution };
  }
  throw new Error(`Unsupported local cache lifecycle command: ${input.command}.`);
}
