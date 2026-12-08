import { spawn } from "node:child_process";
import { closeSync, constants as fsConstants, existsSync, mkdirSync, openSync } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import type {
  AgentSurface,
  ConductorEvent,
  ConductorGroupRef,
  ConductorJournalEntry,
  ConductorLaneSeed,
  ConductorState,
  HubDataset,
  HubStore,
  UUID
} from "@serai/core";
import { buildSafeEnvelope, delegateBatchViaStore, fleetLaneRoleIsReadOnly, hashProgramCallSpec, parseProviderAdapter } from "@serai/core";
import {
  buildFleetHostInspectionEnv,
  buildFleetHostUtilityEnv,
  buildFleetManifest,
  buildFleetLocalPlan,
  cleanupFleetHostInspectionDirs,
  mutateFleetManifest,
  finalizeReservedFleetLanes,
  readFleetManifest,
  releaseReservedFleetLanes,
  provisionFleetLaneContractDirectories,
  resolveFleetLaneSpawnTarget,
  type FleetManifest
} from "./fleet-supervisor.js";
import type {
  FleetProgramDelegationBinding,
  FleetProgramDelegationSeed,
  FleetProgramHooks,
  FleetProgramReportSpec
} from "./fleet-program-contract.js";
import { getLaneProviderAdapter, resolveLaneAssignedSurface } from "./fleet-provider-adapters.js";
import { buildFleetShellEnv, FLEET_POSIX_SHELL } from "./fleet-shell.js";
import {
  assertProgramReportData,
  MAX_PROGRAM_REPORT_BYTES
} from "./fleet-program-contract.js";
import type { ConductorProgramRun } from "./fleet-conductor-contract.js";
import {
  publishAnchoredProgramReport,
  type ProgramReportPublicationHooks
} from "./fleet-report-publication.js";

const FLEET_CATEGORIES = new Set(["quick", "standard", "deep", "gate"]);
const CAPTURE_LIMIT_BYTES = 256 * 1024;
const SPAWN_STAGGER_MS = 3_000;
const MAX_PINNED_LANE_COMMITS = 256;
const PROTECTED_LANE_PATHS = [
  ".serai",
  ".github/workflows",
  "docs/deploy.md",
  "infra",
  "supabase/migrations"
];
const PROGRAM_REPORT_EVENT_STATUSES = new Set([
  "blocked",
  "cancelled",
  "completed",
  "degraded",
  "failed",
  "partial",
  "passed",
  "recorded",
  "skipped",
  "succeeded",
  "supervised-dry-run",
  "warning"
]);

export interface BuildFleetProgramHooksInput {
  store: HubStore & { flush?(): Promise<void> };
  group: ConductorGroupRef;
  manifestPath: string;
  run: ConductorProgramRun;
  getManifest: () => FleetManifest;
  setManifest: (manifest: FleetManifest) => void;
  applyEvent: (event: ConductorEvent) => Promise<void>;
  getState: () => ConductorState;
  snapshot: () => HubDataset;
  journal: (entry: ConductorJournalEntry) => void;
  now: () => string;
  /** Production conductor assertion immediately before each durable host effect. */
  assertOwnershipForEffect?: (effectLabel: string) => void;
  spawnLane: (laneId: string) => Promise<void>;
  waitForLaneTerminal: (laneId: string) => Promise<void>;
  provisionLane?: (manifest: FleetManifest, laneId: string) => Promise<{ exitCode: number }>;
  runShellCommand?: (command: string, opts: { cwd?: string; timeoutMs: number }) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

function validFleetCategory(category: string | undefined): "quick" | "standard" | "deep" | "gate" {
  return FLEET_CATEGORIES.has(category ?? "") ? category as "quick" | "standard" | "deep" | "gate" : "standard";
}

function conductorSeedForProgramLane(seed: FleetProgramDelegationSeed, binding: FleetProgramDelegationBinding): ConductorLaneSeed {
  return {
    laneId: binding.laneId,
    taskId: binding.taskId as UUID,
    runId: binding.runId as UUID | undefined,
    readOnly: fleetLaneRoleIsReadOnly(seed.spec.role) === true,
    programPhase: seed.programPhase,
    answers: seed.spec.answers,
    gate: seed.spec.gate
  };
}

export async function defaultProvisionLane(manifest: FleetManifest, laneId: string, repoRoot: string, manifestPath: string): Promise<{ exitCode: number }> {
  const lane = manifest.lanes.find((item) => item.laneId === laneId);
  if (!lane) throw new Error(`program hook cannot provision unknown lane ${laneId}`);
  // Idempotent re-provision (crash-resume path): the worktree already exists, so
  // re-running `git worktree add` would fail; installs/builds are safe to repeat.
  const setupCommands = existsSync(lane.worktreePath)
    ? lane.setupCommands.filter((command) => !command.includes("git worktree add"))
    : lane.setupCommands;
  if (existsSync(lane.worktreePath)) {
    provisionFleetLaneContractDirectories(repoRoot, lane.worktreePath, {
      report: (message) => console.warn(message)
    });
  }
  if (setupCommands.length === 0) return { exitCode: 0 };
  return await new Promise((resolve) => {
    const logPath = join(dirname(manifestPath), `provision-${laneId}.log`);
    mkdirSync(dirname(logPath), { recursive: true });
    const fd = openSync(logPath, "a");
    // Non-login (B-SEC-LANE-LOGIN-SHELL): HOME here is <repoRoot>/.serai/lane-home, which must
    // never contribute startup files; PATH comes from the operator's login shell instead.
    const child = spawn(FLEET_POSIX_SHELL, ["-c", setupCommands.join(" && ")], {
      cwd: repoRoot,
      env: buildFleetShellEnv(buildFleetHostUtilityEnv(process.env, repoRoot), { untrustedRoots: [lane.worktreePath] }),
      stdio: ["ignore", fd, fd]
    });
    let settled = false;
    const finish = (exitCode: number): void => {
      if (settled) return;
      settled = true;
      try {
        closeSync(fd);
      } catch {
        // child may already own it
      }
      if (exitCode === 0 && existsSync(lane.worktreePath)) {
        try {
          provisionFleetLaneContractDirectories(repoRoot, lane.worktreePath, {
            report: (message) => console.warn(message)
          });
        } catch (error) {
          console.warn(`fleet lane contract provisioning failed: ${error instanceof Error ? error.message : String(error)}`);
          resolve({ exitCode: 1 });
          return;
        }
      }
      resolve({ exitCode });
    };
    child.once("exit", (code) => finish(typeof code === "number" ? code : 1));
    child.once("error", () => finish(1));
  });
}

function appendChunk(current: string, chunk: Buffer): string {
  if (current.length >= CAPTURE_LIMIT_BYTES) return current;
  const next = current + chunk.toString("utf8");
  return next.length > CAPTURE_LIMIT_BYTES ? next.slice(0, CAPTURE_LIMIT_BYTES) : next;
}

async function defaultRunProcess(
  command: string,
  args: string[],
  /**
   * `readOnlyCwd` marks a child that must not write inside `cwd`: its scoped HOME
   * and TMPDIR move out of the worktree so an inspection cannot dirty its subject.
   * `shell` marks a fleet shell child: startup-file variables removed and PATH from the
   * operator's login shell (`buildFleetShellEnv`), since its scoped HOME is lane-writable.
   */
  opts: { cwd?: string; timeoutMs: number; readOnlyCwd?: boolean; shell?: boolean }
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return await new Promise((resolve) => {
    const childEnv = opts.readOnlyCwd
      ? buildFleetHostInspectionEnv(process.env, opts.cwd)
      : buildFleetHostUtilityEnv(process.env, opts.cwd);
    // detached => own process group, so a timeout can kill the whole process tree.
    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: opts.shell
        ? buildFleetShellEnv(childEnv, { untrustedRoots: [opts.cwd ?? process.cwd()] })
        : childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // process may have exited
        }
      }
      resolve({ exitCode: 124, stdout, stderr });
    }, opts.timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = appendChunk(stdout, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = appendChunk(stderr, chunk);
    });
    child.once("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode: typeof code === "number" ? code : 1, stdout, stderr });
    });
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stderr = appendChunk(stderr, Buffer.from(error.message));
      resolve({ exitCode: 1, stdout, stderr });
    });
  });
}

/**
 * The host's own gate-command executor, used when no executor is injected.
 * Exported so the conductor can route it through its at-effect-time ownership
 * guard: leaving this path unguarded meant the real production case ran gate
 * commands with no takeover check at all.
 */
export async function defaultRunCommand(command: string, opts: { cwd?: string; timeoutMs: number }): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  // Non-login (B-SEC-LANE-LOGIN-SHELL): a lane gate runs with HOME in the lane's own lane-home.
  return await defaultRunProcess(FLEET_POSIX_SHELL, ["-c", command], { ...opts, shell: true });
}

export async function defaultInspectLaneCommits(input: {
  laneId: string;
  worktreePath: string;
  baseCommit: string;
  claims: string[];
}): Promise<{ headSha: string; commits: string[] }> {
  try {
    return await inspectLaneCommits(input);
  } finally {
    // The out-of-tree scratch space exists only for the children above, all of which have
    // exited by now. Best effort on purpose: a failed cleanup must never replace the
    // inspection's own verdict (clean/dirty, ancestry, claims) with a temp-dir error.
    try {
      cleanupFleetHostInspectionDirs(input.worktreePath);
    } catch {
      // leave the scratch directory behind rather than mask the real result
    }
  }
}

async function inspectLaneCommits(input: {
  laneId: string;
  worktreePath: string;
  baseCommit: string;
  claims: string[];
}): Promise<{ headSha: string; commits: string[] }> {
  // Read-only: the cleanliness verdict must not be contaminated by this call's own
  // side effects, so every child here runs with an out-of-tree HOME and TMPDIR.
  const opts = { cwd: input.worktreePath, timeoutMs: 60_000, readOnlyCwd: true };
  const dirty = await defaultRunProcess(
    "git",
    ["--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=all"],
    opts
  );
  if (dirty.exitCode !== 0 || dirty.stdout.trim()) {
    throw new Error(
      `cannot pin lane ${input.laneId}: worktree ${dirty.exitCode === 0 ? "is not clean" : "cleanliness check failed"}`
    );
  }
  const head = await defaultRunProcess("git", ["rev-parse", "HEAD"], opts);
  if (head.exitCode !== 0) {
    throw new Error(`cannot pin lane ${input.laneId} head: ${head.stderr.trim() || `exit ${head.exitCode}`}`);
  }
  const headSha = head.stdout.trim();
  const ancestry = await defaultRunProcess(
    "git",
    ["merge-base", "--is-ancestor", input.baseCommit, headSha],
    opts
  );
  if (ancestry.exitCode !== 0) {
    throw new Error(`cannot pin lane ${input.laneId}: HEAD is not descended from the fleet base`);
  }
  const countResult = await defaultRunProcess(
    "git",
    ["rev-list", "--count", `${input.baseCommit}..${headSha}`],
    opts
  );
  const countText = countResult.stdout.trim();
  const commitCount = /^(0|[1-9][0-9]*)$/.test(countText)
    ? Number.parseInt(countText, 10)
    : Number.NaN;
  if (
    countResult.exitCode !== 0 ||
    !Number.isSafeInteger(commitCount) ||
    commitCount < 0 ||
    commitCount > MAX_PINNED_LANE_COMMITS
  ) {
    throw new Error(
      `cannot pin lane ${input.laneId}: commit count must be between 0 and ${MAX_PINNED_LANE_COMMITS}`
    );
  }
  const merges = await defaultRunProcess(
    "git",
    ["rev-list", "--merges", `${input.baseCommit}..${headSha}`],
    opts
  );
  if (merges.exitCode !== 0 || merges.stdout.trim()) {
    throw new Error(`cannot pin lane ${input.laneId}: lane history must be linear with no merge commits`);
  }
  const log = await defaultRunProcess(
    "git",
    ["log", "--reverse", "--format=%H", `${input.baseCommit}..${headSha}`],
    opts
  );
  if (log.exitCode !== 0) {
    throw new Error(`cannot pin lane ${input.laneId} commits: ${log.stderr.trim() || `exit ${log.exitCode}`}`);
  }
  const commits = log.stdout.split(/\s+/).map((item) => item.trim()).filter(Boolean);
  if (commits.length !== commitCount) {
    throw new Error(`cannot pin lane ${input.laneId}: bounded commit count changed during inspection`);
  }
  const changed = await defaultRunProcess(
    "git",
    ["diff", "--name-status", "-z", "--find-renames", `${input.baseCommit}..${headSha}`, "--"],
    opts
  );
  if (changed.exitCode !== 0) {
    throw new Error(
      `cannot pin lane ${input.laneId} changed paths: ${changed.stderr.trim() || `exit ${changed.exitCode}`}`
    );
  }
  assertChangedPathsWithinClaims(input.laneId, changed.stdout, input.claims);
  return {
    headSha,
    commits
  };
}

function assertChangedPathsWithinClaims(laneId: string, nameStatus: string, claims: string[]): void {
  const normalizedClaims = claims.map((claim) => parseStrictLaneClaim(laneId, claim));
  const fields = nameStatus.split("\0");
  if (fields.at(-1) === "") fields.pop();
  for (let index = 0; index < fields.length;) {
    const status = fields[index++] ?? "";
    if (!/^[ACDMRTUXB][0-9]*$/.test(status)) {
      throw new Error(`cannot pin lane ${laneId}: malformed changed-path status`);
    }
    const pathCount = status.startsWith("R") || status.startsWith("C") ? 2 : 1;
    if (index + pathCount > fields.length) {
      throw new Error(`cannot pin lane ${laneId}: malformed changed-path record`);
    }
    for (let pathIndex = 0; pathIndex < pathCount; pathIndex += 1) {
      const path = fields[index++]!;
      assertSafeRepoPath(laneId, path);
      if (isProtectedLanePath(path)) {
        throw new Error(`cannot pin lane ${laneId}: committed protected path ${path}`);
      }
      if (!normalizedClaims.some((claim) =>
        path === claim.base || (claim.recursive && path.startsWith(`${claim.base}/`))
      )) {
        throw new Error(`cannot pin lane ${laneId}: committed path outside its claims: ${path}`);
      }
    }
  }
}

function parseStrictLaneClaim(laneId: string, rawClaim: string): { base: string; recursive: boolean } {
  if (typeof rawClaim !== "string" || rawClaim !== rawClaim.trim()) {
    throw new Error(`cannot pin lane ${laneId}: invalid lane claim`);
  }
  const recursive = rawClaim.endsWith("/**");
  const base = recursive ? rawClaim.slice(0, -3) : rawClaim;
  if (
    !base ||
    rawClaim.includes("*") !== recursive ||
    (recursive && base.includes("*")) ||
    ["?", "[", "]", "{", "}", "(", ")", "!"].some((character) => rawClaim.includes(character))
  ) {
    throw new Error(`cannot pin lane ${laneId}: claims must be literal paths or end in /**`);
  }
  assertSafeRepoPath(laneId, base);
  return { base, recursive };
}

function assertSafeRepoPath(laneId: string, path: string): void {
  if (
    !path ||
    path.startsWith("/") ||
    path.includes("\\") ||
    path.includes("\0") ||
    path.split("/").some((segment) => !segment || segment === "." || segment === "..")
  ) {
    throw new Error(`cannot pin lane ${laneId}: unsafe committed path or claim`);
  }
}

function isProtectedLanePath(path: string): boolean {
  const lower = path.toLowerCase();
  if (lower === ".env" || lower.startsWith(".env.")) return true;
  if (lower.startsWith("scripts/deploy")) return true;
  return PROTECTED_LANE_PATHS.some((protectedPath) =>
    lower === protectedPath || lower.startsWith(`${protectedPath}/`)
  );
}

async function assertReportDirectoryIdentity(
  directory: string,
  expected: { dev: bigint; ino: bigint; uid: bigint }
): Promise<void> {
  const current = await lstat(directory, { bigint: true });
  if (
    !current.isDirectory() ||
    current.isSymbolicLink() ||
    current.dev !== expected.dev ||
    current.ino !== expected.ino ||
    current.uid !== expected.uid ||
    Number(current.mode & 0o777n) !== 0o700
  ) {
    throw new Error("fleet program reports directory changed during publication");
  }
}

function reportEventStatus(data: Record<string, unknown>): string {
  const candidate = typeof data.status === "string" ? data.status.trim().toLowerCase() : "";
  return PROGRAM_REPORT_EVENT_STATUSES.has(candidate) ? candidate : "recorded";
}

export async function publishProgramReport(
  manifestPath: string,
  spec: FleetProgramReportSpec,
  hooks?: ProgramReportPublicationHooks
): Promise<{ path: string }> {
  const name = spec.name.trim();
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) {
    throw new Error("fleet program report name must be a lowercase alphanumeric/dash slug");
  }
  assertProgramReportData(spec.data);
  const serialized = `${JSON.stringify(buildSafeEnvelope(spec.data), null, 2)}\n`;
  if (Buffer.byteLength(serialized, "utf8") > MAX_PROGRAM_REPORT_BYTES) {
    throw new Error(`fleet program report exceeds ${MAX_PROGRAM_REPORT_BYTES} UTF-8 bytes`);
  }

  const directory = join(dirname(manifestPath), "reports");
  try {
    await mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const directoryStats = await lstat(directory, { bigint: true });
  const expectedUid = process.getuid?.();
  if (!directoryStats.isDirectory() || directoryStats.isSymbolicLink()) {
    throw new Error("fleet program reports path must be a real directory, not a symlink");
  }
  if (
    expectedUid === undefined ||
    directoryStats.uid !== BigInt(expectedUid) ||
    Number(directoryStats.mode & 0o777n) !== 0o700
  ) {
    throw new Error("fleet program reports directory must be owned by this process with mode 0700");
  }
  const directoryHandle = await open(
    directory,
    fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW
  );
  const openedDirectoryStats = await directoryHandle.stat({ bigint: true });
  if (
    openedDirectoryStats.dev !== directoryStats.dev ||
    openedDirectoryStats.ino !== directoryStats.ino ||
    openedDirectoryStats.uid !== directoryStats.uid
  ) {
    await directoryHandle.close();
    throw new Error("fleet program reports directory changed while establishing its anchor");
  }
  const path = join(directory, `${name}.json`);
  try {
    await assertReportDirectoryIdentity(directory, openedDirectoryStats);
    await publishAnchoredProgramReport({
      directory,
      expected: openedDirectoryStats,
      name,
      serialized,
      ...(hooks ? { hooks } : {})
    });
    await directoryHandle.sync();
    await assertReportDirectoryIdentity(directory, openedDirectoryStats);
    return { path };
  } finally {
    await directoryHandle.close();
  }
}

export async function flushWithRetry(
  store: { flush?(): Promise<void> },
  label: string,
  attempts = 3,
  backoffMs = 5_000,
  beforeEffect?: () => void
): Promise<void> {
  // SupabaseHubStore defers persist failures to flush and keeps the queue on
  // failure, so a failed flush is retryable — and the transient hydration/write
  // burst class (TimeoutError) is exactly what lands here.
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    beforeEffect?.();
    try {
      await store.flush?.();
      return;
    } catch (error) {
      if (attempt === attempts) throw error;
      process.stderr.write(
        `[serai] fleet-program ${label} flush failed (attempt ${attempt}/${attempts}, retrying): ${error instanceof Error ? error.message : String(error)}\n`
      );
      await new Promise((resolveWait) => {
        const timer = setTimeout(resolveWait, backoffMs);
        (timer as { unref?: () => void }).unref?.();
      });
    }
  }
}

export function buildFleetProgramHooks(input: BuildFleetProgramHooksInput): FleetProgramHooks {
  let lastSpawnAt = 0;

  return {
    async delegateLanes(seeds, joinPolicy) {
      const manifest = input.getManifest();
      const laneInputs = seeds.map((seed) => {
        const lane = {
          idempotencyKey: `fleet-program:${input.group.fanOutGroupId}:call-${seed.callIndex}:${hashProgramCallSpec(seed.spec)}`,
          instructions: seed.spec.brief,
          assignedActorId: seed.spec.assignedActor ?? input.run.assignedActor ?? input.group.actorId,
          model: seed.spec.model,
          tier: seed.spec.tier,
          providerAdapter: seed.spec.providerAdapter,
          laneRole: seed.spec.role,
          fleetCategory: validFleetCategory(seed.spec.category ?? input.run.category),
          laneClaims: seed.spec.claims,
          ownershipBundles: seed.spec.ownershipBundles,
          metadata: {
            ...(seed.spec.metadata ?? {}),
            laneId: seed.spec.laneId,
            fleetSupervisor: {
              manifestPath: input.manifestPath,
              program: input.run.programPath
            }
          }
        };
        const spawnTarget = resolveFleetLaneSpawnTarget(lane, {
          model: input.run.defaultModel,
          tier: input.run.defaultTier,
          laneId: seed.spec.laneId,
          customSpawnTemplate: Boolean(input.run.spawnTemplate)
        });
        const provider = parseProviderAdapter(spawnTarget.providerAdapter).provider;
        const adapter = getLaneProviderAdapter(provider);
        return {
          ...lane,
          assignedSurface: resolveLaneAssignedSurface({
            adapter,
            laneId: seed.spec.laneId
          }) ?? manifest.surface as AgentSurface,
          providerAdapter: spawnTarget.providerAdapter
        };
      });
      const plan = {
        kind: "fleet-supervisor-plan.v1" as const,
        generatedAt: input.now(),
        profile: manifest.profile,
        laneCount: laneInputs.length,
        resourceBudget: manifest.resourceBudget,
        lanes: laneInputs.map((lane, index) => ({
          index,
          title: lane.instructions.replace(/\s+/g, " ").trim().slice(0, 80),
          laneRole: lane.laneRole,
          fleetCategory: lane.fleetCategory,
          assignedSurface: lane.assignedSurface,
          laneClaims: lane.laneClaims,
          readOnlyLikely: fleetLaneRoleIsReadOnly(lane.laneRole ?? "") === true,
          warnings: []
        })),
        waves: [],
        warnings: []
      };
      const renderLanes = (delegated?: Awaited<ReturnType<typeof delegateBatchViaStore>>) => {
        const localPlan = buildFleetLocalPlan({
          lanes: laneInputs,
          manifestPath: input.manifestPath,
          fleetDir: input.run.fleetDir,
          baseCommit: input.run.baseCommit,
          spawnTemplate: input.run.spawnTemplate,
          staggerMs: manifest.resourceBudget.launchStaggerMs,
          model: input.run.defaultModel,
          tier: input.run.defaultTier,
          repoRoot: input.run.repoRoot,
          delegatedTasks: delegated?.items
        });
        const rendered = buildFleetManifest({
          workspaceId: manifest.workspaceId,
          projectId: manifest.projectId,
          actorId: manifest.actorId,
          surface: manifest.surface,
          sessionId: manifest.sessionId,
          plan,
          lanes: laneInputs,
          manifestPath: input.manifestPath,
          delegated: { ...delegated, fanOutGroupId: input.group.fanOutGroupId, parentRun: delegated?.parentRun ?? (input.group.parentRunId ? { id: input.group.parentRunId } : undefined) },
          repoRoot: input.run.repoRoot,
          localPlan,
          now: input.now()
        });
        return { rendered, localPlan };
      };
      const planned = renderLanes();
      input.assertOwnershipForEffect?.("program-manifest-reserve");
      let offset = 0;
      let reservedLanes: FleetManifest["lanes"] = [];
      const reservation = mutateFleetManifest(input.manifestPath, (currentManifest) => {
        const laneIds = planned.rendered.lanes.map((lane) => lane.laneId);
        if (new Set(laneIds).size !== laneIds.length || laneIds.some((laneId) => currentManifest.lanes.some((lane) => lane.laneId === laneId))) {
          throw new Error("fleet program refused duplicate manifest lanes before delegation");
        }
        offset = currentManifest.lanes.length;
        reservedLanes = planned.rendered.lanes.map((lane) => ({
          ...lane, index: lane.index + offset,
          staggerOffsetMs: lane.staggerOffsetMs + offset * planned.localPlan.staggerMs
        }));
        return {
          ...currentManifest,
          updatedAt: input.now(),
          plan: { ...currentManifest.plan, laneCount: currentManifest.plan.laneCount + laneIds.length },
          lanes: [...currentManifest.lanes, ...reservedLanes]
        };
      });
      input.setManifest(reservation);
      // The manifest is LIVE while this batch awaits hub I/O: the conductor spawns and settles
      // earlier lanes and other batches reserve theirs. Only this batch's reserved lanes are
      // fenced; any failure before they are finalized rolls them back (when still untouched) so
      // the retry is not refused as a duplicate.
      let nextManifest: FleetManifest;
      let appended: FleetManifest["lanes"];
      let delegated: Awaited<ReturnType<typeof delegateBatchViaStore>>;
      try {
        input.assertOwnershipForEffect?.("program-delegation");
        delegated = await delegateBatchViaStore(
          input.store,
          {
            workspaceId: input.group.workspaceId,
            projectId: input.group.projectId,
            actorId: input.group.actorId,
            surface: input.group.surface as AgentSurface,
            ...(input.group.parentRunId ? { runId: input.group.parentRunId } : {}),
            fanOutGroupId: input.group.fanOutGroupId,
            joinPolicy: joinPolicy ?? "all",
            idempotencyKey: `fleet-program:${input.group.fanOutGroupId}:calls-${seeds.map((seed) => seed.callIndex).join("-")}`,
            items: laneInputs.map((lane) => ({
              instructions: lane.instructions,
              assignedActorId: lane.assignedActorId,
              assignedSurface: lane.assignedSurface as AgentSurface,
              providerAdapter: lane.providerAdapter,
              laneRole: lane.laneRole,
              fleetCategory: lane.fleetCategory,
              laneClaims: lane.laneClaims,
              metadata: lane.metadata,
              idempotencyKey: lane.idempotencyKey
            }))
          },
          {
            beforeEffect: () => input.assertOwnershipForEffect?.("program-delegation-commit")
          }
        );
        await flushWithRetry(
          input.store,
          "delegation",
          3,
          5_000,
          () => input.assertOwnershipForEffect?.("program-delegation-flush")
        );

        if (delegated.parentRun?.id && !input.group.parentRunId) input.group.parentRunId = delegated.parentRun.id as UUID;

        if (delegated.fanOutGroupId !== input.group.fanOutGroupId) {
          throw new Error("fleet program refused delegation replay for a different fan-out group; untouched reserved lanes are rolled back.");
        }
        const { rendered, localPlan } = renderLanes(delegated);
        input.assertOwnershipForEffect?.("program-manifest-append");
        appended = rendered.lanes.map((lane) => ({
          ...lane, index: lane.index + offset,
          staggerOffsetMs: lane.staggerOffsetMs + offset * localPlan.staggerMs
        }));
        const parentRunId = delegated.parentRun?.id ?? input.group.parentRunId;
        nextManifest = finalizeReservedFleetLanes(input.manifestPath, {
          fanOutGroupId: input.group.fanOutGroupId,
          reserved: reservedLanes,
          rendered: appended,
          patch: (current) => ({
            updatedAt: input.now(),
            parentRunId: current.parentRunId ?? parentRunId
          })
        });
      } catch (error) {
        // Undoing this batch's own untouched reservation is safe even after an ownership loss:
        // the lanes have no task and no process, and a successor's replay of the same call would
        // otherwise be refused as a duplicate.
        try {
          const released = releaseReservedFleetLanes(input.manifestPath, {
            fanOutGroupId: input.group.fanOutGroupId,
            reserved: reservedLanes,
            now: input.now()
          });
          if (released) input.setManifest(readFleetManifest(input.manifestPath));
        } catch {
          // Best effort: the original failure is what the program must see.
        }
        throw error;
      }
      input.setManifest(nextManifest);

      const bindings = appended.map((lane): FleetProgramDelegationBinding => ({
        laneId: lane.laneId,
        taskId: lane.taskId ?? "",
        runId: lane.runId
      }));
      await input.applyEvent({
        kind: "lanes-added",
        at: input.now(),
        lanes: seeds.map((seed, index) => conductorSeedForProgramLane(seed, bindings[index]!))
      });
      return { bindings, parentRunId: delegated.parentRun?.id };
    },

    async provisionLane(laneId) {
      input.assertOwnershipForEffect?.("program-provision");
      if (input.provisionLane) return await input.provisionLane(input.getManifest(), laneId);
      return await defaultProvisionLane(input.getManifest(), laneId, input.run.repoRoot, input.manifestPath);
    },

    async spawnLane(laneId) {
      const elapsed = Date.now() - lastSpawnAt;
      if (lastSpawnAt > 0 && elapsed < SPAWN_STAGGER_MS) {
        await new Promise((resolve) => setTimeout(resolve, SPAWN_STAGGER_MS - elapsed));
      }
      await input.spawnLane(laneId);
      lastSpawnAt = Date.now();
    },

    waitForLaneTerminal: input.waitForLaneTerminal,
    applyEvent: input.applyEvent,
    getState: input.getState,
    snapshot: input.snapshot,
    journal: input.journal,
    async runCommand(command, opts) {
      input.assertOwnershipForEffect?.("program-command");
      return input.runShellCommand
        ? await input.runShellCommand(command, opts)
        : await defaultRunCommand(command, opts);
    },
    inspectLaneCommits: defaultInspectLaneCommits,
    async publishReport(spec) {
      input.assertOwnershipForEffect?.("program-report");
      const report = await publishProgramReport(input.manifestPath, spec, {
        beforeCommit: () => input.assertOwnershipForEffect?.("program-report-commit")
      });
      let timelineRecorded = false;
      if (input.group.parentRunId) {
        try {
          input.assertOwnershipForEffect?.("program-report-timeline");
          const status = reportEventStatus(spec.data);
          input.store.recordRunEvent({
            workspaceId: input.group.workspaceId,
            projectId: input.group.projectId,
            runId: input.group.parentRunId,
            actorId: input.group.actorId,
            surface: input.group.surface as AgentSurface,
            eventType: "DelegationProgressNoted",
            status: "running",
            title: `Fleet program report ${spec.name}: ${status}`,
            safePayload: {
              reportName: spec.name,
              reportPath: relative(input.run.repoRoot, report.path),
              status
            },
            occurredAt: input.now(),
            idempotencyKey: `fleet-program-report:${input.group.fanOutGroupId}:${spec.name}:${status}`
          });
          await flushWithRetry(
            input.store,
            "report",
            3,
            5_000,
            () => input.assertOwnershipForEffect?.("program-report-timeline-flush")
          );
          timelineRecorded = true;
        } catch {
          // The mode-0600 local report is authoritative fallback. A run timeline
          // outage must not erase or misreport the already-persisted digest.
        }
      }
      return { ...report, timelineRecorded };
    },
    async joinFanout(joinInput) {
      input.assertOwnershipForEffect?.("program-join");
      const result = input.store.joinFanout({
        workspaceId: input.group.workspaceId,
        projectId: input.group.projectId,
        actorId: input.group.actorId,
        runId: joinInput.runId,
        fanOutGroupId: input.group.fanOutGroupId,
        joinPolicy: joinInput.joinPolicy,
        requireFleetVerification: joinInput.requireFleetVerification
      });
      await flushWithRetry(
        input.store,
        "join",
        3,
        5_000,
        () => input.assertOwnershipForEffect?.("program-join-flush")
      );
      return result;
    },
    now: input.now
  };
}
