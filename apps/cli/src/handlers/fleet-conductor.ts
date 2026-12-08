import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isDaemonLive } from "@serai/core/hook";
import { CliInputError } from "../cli-problem.js";
import {
  buildQuestionPacksForActor,
  computeFleetResourceBudget,
  hasSupabaseRuntimeEnv,
  parseConductorPolicy,
  readDelegationMessageFromStore,
  type AgentSurface,
  type ConductorLaneStatus,
  type DelegationAuthoritativeReadStore
} from "@serai/core";
import {
  buildConductorDaemonArgv,
  conductorLogPath,
  conductorPathsForGroup,
  conductorPathsForManifest,
  readConductorAttentionSnapshot,
  writeConductorProgramRun,
  writeConductorControl,
  type ConductorAttentionSnapshot
} from "../fleet-conductor-contract.js";
import {
  applyFleetOperatorAttestation,
  collectFleetSystemResources,
  inspectFleetConductor,
  mergeFleetSystemResources,
  readFleetManifest,
  mutateFleetManifest,
  createFleetManifest,
  type FleetManifest
} from "../fleet-supervisor.js";
import { resolveHubSpawnParts } from "../hub-invocation.js";
import { assertSurface } from "../cli-validators.js";
import { runTerminalConductorRequest } from "../fleet-conductor.js";

export type FleetConductorCommand = "fleet:run" | "fleet:attend" | "fleet:resume" | "fleet:halt";

export interface FleetConductorVerbInput {
  command: FleetConductorCommand;
  flags: Record<string, unknown>;
  workspaceId: string;
  projectId?: string;
  actorId?: string;
  spawnDaemon?: (argv: string[], logPath: string) => { pid?: number };
  pollIntervalMs?: number;
  /** Post-spawn pidfile confirmation window (test seam). */
  confirm?: { timeoutMs?: number; intervalMs?: number };
  /** Startup respawn budget for daemons that die before the pidfile (default 3). */
  spawnAttempts?: number;
  env?: NodeJS.ProcessEnv;
  /**
   * Read-only store used by `fleet attend` to point-read open questions (G152). Optional:
   * every other conductor verb is purely file-driven, and attend degrades to journal-only
   * suppression when it is absent.
   */
  store?: DelegationAuthoritativeReadStore;
  /** Floor between question-status sweeps in `fleet attend` (test seam; default 5s). */
  questionRecheckMs?: number;
}

function requireDurableStore(input: FleetConductorVerbInput): void {
  const env = input.env ?? process.env;
  if (
    hasSupabaseRuntimeEnv(env)
    || Boolean(env.SERAI_STORE_PATH)
    || env.SERAI_RUNTIME_MODE === "demo"
    || input.flags.allowLocalStore === true
  ) return;
  throw new Error(
    "fleet run/resume requires a durable store: set SUPABASE_URL or NEXT_PUBLIC_SUPABASE_URL with SUPABASE_SERVICE_ROLE_KEY, "
    + "or set SERAI_STORE_PATH; otherwise lanes would complete into an in-memory store and vanish. "
    + "Use --allowLocalStore to override intentionally."
  );
}

interface ConductorDaemonIdentity {
  actorId: string;
  surface: AgentSurface;
}

function requireConductorDaemonIdentity(input: FleetConductorVerbInput): ConductorDaemonIdentity {
  const actorId = input.actorId?.trim();
  if (!actorId) {
    throw new Error(
      `${input.command.replace(":", " ")} requires an authenticated actor; pass --actor or use a bound agent token/surface.`
    );
  }
  return {
    actorId,
    // The top-level CLI always normalizes the invoking surface into flags.
    // Keep the legacy direct-handler default intentional, but validate every
    // explicit or resolved value before it reaches the detached child.
    surface: assertSurface(String(input.flags.surface ?? "codex"))
  };
}

function requiredManifestPath(flags: Record<string, unknown>, command: FleetConductorCommand): string {
  const manifest = typeof flags.manifest === "string" ? flags.manifest.trim() : "";
  if (!manifest) throw new Error(`${command.replace(":", " ")} requires --manifest.`);
  return resolve(manifest);
}

function optionalPolicyPath(flags: Record<string, unknown>): string | undefined {
  const policy = typeof flags.policy === "string" ? flags.policy.trim() : "";
  return policy ? resolve(policy) : undefined;
}

function parseJsonFlag(value: unknown, label: string): unknown {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(String(value)) as unknown;
  } catch (error) {
    throw new CliInputError(`${label} must be valid JSON: ${error instanceof Error ? error.message : String(error)}`, "INVALID_TOOL_INPUT");
  }
}

function resolveGitCommit(cwd: string, rawRef: unknown): string {
  const ref = typeof rawRef === "string" ? rawRef.trim() : String(rawRef ?? "").trim();
  if (!ref || ref.includes("\0") || ref.includes("\n") || ref.includes("\r")) {
    throw new Error("fleet run --program base commit ref must resolve to a valid commit.");
  }
  const result = spawnSync(
    "git",
    ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
    { cwd, encoding: "utf8" }
  );
  const commit = typeof result.stdout === "string" ? result.stdout.trim() : "";
  if (result.status !== 0 || !/^[a-f0-9]{40}$/i.test(commit)) {
    throw new CliInputError(`fleet run --program base commit ref ${JSON.stringify(ref)} is not a valid commit.`, "INVALID_TOOL_INPUT");
  }
  return commit.toLowerCase();
}

function readAndValidatePolicy(policyPath: string | undefined): ReturnType<typeof parseConductorPolicy> {
  if (!policyPath) {
    return parseConductorPolicy({});
  }
  return parseConductorPolicy(JSON.parse(readFileSync(policyPath, "utf8")));
}

function parseTtlMs(flags: Record<string, unknown>): number {
  const raw = flags.ttlMinutes === undefined ? "60" : String(flags.ttlMinutes);
  const minutes = Number(raw);
  if (!Number.isFinite(minutes) || minutes < 0) throw new Error("--ttlMinutes must be a non-negative number.");
  return minutes * 60_000;
}

function parseSeenIds(flags: Record<string, unknown>): Set<string> {
  const raw = typeof flags.seen === "string" ? flags.seen : "";
  return new Set(raw.split(",").map((item) => item.trim()).filter(Boolean));
}

function laneSummary(snapshot: ConductorAttentionSnapshot): Record<ConductorLaneStatus, number> {
  const summary: Partial<Record<ConductorLaneStatus, number>> = {};
  for (const lane of Object.values(snapshot.state?.lanes ?? {})) {
    summary[lane.status] = (summary[lane.status] ?? 0) + 1;
  }
  return summary as Record<ConductorLaneStatus, number>;
}

/**
 * G152: `--seen` is a SUPPRESSION list, not just a wake-up filter. The loop used it only to
 * decide whether to stop polling and then echoed `openAttention` whole, so every item the
 * caller had already told us it had seen came back again. Filter it out of the payload too,
 * and drop anything the caller-supplied `resolved` set has proven terminal — the conductor
 * may not have journaled its `question-resolved` event yet.
 */
function attentionPayload(
  reason: "attention" | "conductor-dead" | "finished" | "timeout",
  snapshot: ConductorAttentionSnapshot,
  filter?: { seen?: Set<string>; resolvedMessageIds?: Set<string> },
  input?: FleetConductorVerbInput
): Record<string, unknown> {
  const seen = filter?.seen ?? new Set<string>();
  const resolvedMessageIds = filter?.resolvedMessageIds ?? new Set<string>();
  const openAttention = snapshot.openAttention.filter(
    (item) => !seen.has(item.id) && !(item.messageId && resolvedMessageIds.has(item.messageId))
  );
  const dataset = input?.store?.snapshot();
  return {
    reason,
    openAttention,
    suppressedAttention: snapshot.openAttention.filter((item) => seen.has(item.id) || Boolean(item.messageId && resolvedMessageIds.has(item.messageId))),
    ...(input && dataset ? { questionPacks: buildQuestionPacksForActor(dataset, {
      workspaceId: input.workspaceId, projectId: input.projectId, actorId: input.actorId, now: new Date().toISOString(),
      // Keep known packs even for explicitly suppressed items; answering still uses each ID.
      messages: dataset.delegationMessages.filter((message) => !resolvedMessageIds.has(message.id)
        && snapshot.openAttention.some((item) => item.messageId === message.id))
    }) } : {}),
    // Nothing is silently dropped: the caller can still tell "no open attention" from
    // "everything open was already seen or already answered".
    openAttentionSuppressed: snapshot.openAttention.length - openAttention.length,
    resolvedCount: snapshot.resolvedAttention.length,
    phase: snapshot.state?.phase,
    mode: snapshot.state?.mode,
    programPhase: snapshot.state?.programPhase,
    programOutcome: snapshot.state?.programOutcome,
    // How the fleet ended (or why it is halting): without these a `finished` wake cannot tell a
    // completed fleet from a halted one. Absent, not undefined, while the conductor has neither.
    ...(snapshot.state?.outcome !== undefined ? { outcome: snapshot.state.outcome } : {}),
    ...(snapshot.state?.haltReason !== undefined ? { haltReason: snapshot.state.haltReason } : {}),
    laneSummary: laneSummary(snapshot),
    warnings: snapshot.warnings
  };
}

function spawnConductorDetached(argv: string[], logPath: string): { pid?: number } {
  const { command, args } = resolveHubSpawnParts();
  mkdirSync(dirname(logPath), { recursive: true });
  const fd = openSync(logPath, "a");
  try {
    const child = spawn(command, [...args, ...argv], {
      detached: true,
      stdio: ["ignore", fd, fd]
    });
    child.unref();
    return { pid: child.pid };
  } finally {
    try {
      closeSync(fd);
    } catch {
      // The child may already own/close the fd; spawning still succeeded.
    }
  }
}

async function spawnConductorForeground(argv: string[]): Promise<{ started: true; foreground: true; exitCode: number | null }> {
  const { command, args } = resolveHubSpawnParts();
  const child = spawn(command, [...args, ...argv], { stdio: "inherit" });
  const exitCode = await new Promise<number | null>((resolveExit, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => resolveExit(code));
  });
  return { started: true, foreground: true, exitCode };
}

async function runProgram(input: FleetConductorVerbInput, identity: ConductorDaemonIdentity): Promise<unknown> {
  const rawProgram = typeof input.flags.program === "string" ? input.flags.program.trim() : "";
  if (!rawProgram) throw new Error("fleet run --program requires a program path.");
  const programPath = resolve(rawProgram);
  if (!existsSync(programPath)) throw new Error(`fleet program not found: ${programPath}`);

  const repoRoot = resolve(typeof input.flags.projectRoot === "string" ? input.flags.projectRoot : process.cwd());
  const fanOutGroupId = randomUUID();
  const paths = conductorPathsForGroup({
    cacheDir: join(repoRoot, ".serai", "cache"),
    fanOutGroupId
  });
  const resourceOverride = parseJsonFlag(input.flags.input, "--input");
  const resources = mergeFleetSystemResources(collectFleetSystemResources(), resourceOverride);
  const resourceBudget = computeFleetResourceBudget({
    profile: input.flags.profile ? String(input.flags.profile) : undefined,
    requestedLanes: 50,
    resources,
    maxConcurrentOverride: input.flags.maxConcurrent !== undefined ? Number(input.flags.maxConcurrent) : undefined
  });
  if (resourceBudget.blocked) {
    throw new Error(`fleet run --program blocked by resource governor: ${resourceBudget.warnings.join(" ")}`);
  }
  const now = new Date().toISOString();
  const baseCommit = resolveGitCommit(
    repoRoot,
    input.flags.baseCommit === undefined ? "HEAD" : input.flags.baseCommit
  );
  const manifest: FleetManifest = {
    schemaVersion: 1,
    kind: "serai-fleet-manifest",
    createdAt: now,
    updatedAt: now,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: assertSurface(String(input.flags.surface ?? "codex")),
    sessionId: input.flags.session ? String(input.flags.session) : process.env.SERAI_SESSION_ID,
    profile: resourceBudget.profile,
    fanOutGroupId,
    resourceBudget,
    plan: {
      kind: "fleet-supervisor-plan.v1",
      generatedAt: now,
      laneCount: 0,
      waves: [],
      warnings: []
    },
    lanes: []
  };
  createFleetManifest(paths.manifestPath, manifest);
  writeConductorProgramRun(paths.programRunPath, {
    programPath,
    ...(typeof input.flags.args === "string" ? { argsJson: input.flags.args } : {}),
    baseCommit,
    repoRoot,
    ...(typeof input.flags.model === "string" ? { defaultModel: input.flags.model } : {}),
    ...(typeof input.flags.reasoning === "string" ? { defaultTier: input.flags.reasoning } : {}),
    ...(typeof input.flags.fleetDir === "string" ? { fleetDir: input.flags.fleetDir } : {}),
    ...(typeof input.flags.spawnTemplate === "string" ? { spawnTemplate: input.flags.spawnTemplate } : {}),
    ...(typeof input.flags.category === "string" ? { category: input.flags.category } : {}),
    ...(typeof input.flags.assignedActor === "string" ? { assignedActor: input.flags.assignedActor } : {})
  });

  const policyPath = typeof input.flags.policy === "string" && input.flags.policy.trim() !== "" ? resolve(input.flags.policy) : undefined;
  const argv = buildConductorDaemonArgv({
    manifestPath: paths.manifestPath,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: identity.actorId,
    surface: identity.surface,
    ...(policyPath ? { policyPath } : {}),
    programPath
  });
  if (input.flags.foreground === true) return await spawnConductorForeground(argv);
  const logPath = conductorLogPath(paths.dir);
  const result = await spawnConductorDaemonConfirmed({
    argv,
    logPath,
    pidPath: paths.pidPath,
    ...(input.spawnDaemon ? { spawnDaemon: input.spawnDaemon } : {}),
    ...(input.confirm ? { confirm: input.confirm } : {}),
    ...(input.spawnAttempts !== undefined ? { attempts: input.spawnAttempts } : {})
  });
  if (!result.live) {
    return {
      started: false,
      fanOutGroupId,
      pid: result.pid,
      manifestPath: paths.manifestPath,
      programPath,
      logPath,
      reason: daemonStartFailureReason(result, logPath)
    };
  }
  return {
    started: true,
    fanOutGroupId,
    manifestPath: paths.manifestPath,
    programPath,
    budget: { recommendedMaxConcurrent: resourceBudget.recommendedMaxConcurrent, profile: resourceBudget.profile },
    pid: result.pid,
    spawnAttempts: result.attemptsUsed,
    logPath,
    attend: `hub fleet attend --manifest ${paths.manifestPath}`
  };
}

async function runOrResume(
  input: FleetConductorVerbInput,
  resume: boolean
): Promise<unknown> {
  const manifestPath = requiredManifestPath(input.flags, input.command);
  const manifest = readFleetManifest(manifestPath);
  if (input.flags.spawnTemplate !== undefined) {
    throw new Error("fleet run/resume --manifest cannot use --spawnTemplate: the manifest's rendered spawn commands are authoritative. Render a new manifest to change the template.");
  }
  const fanOutGroupId = manifest.fanOutGroupId?.trim();
  if (!fanOutGroupId) throw new Error("fleet conductor requires a fanOutGroupId; mint the batch first via fleet launch.");
  const paths = conductorPathsForManifest(manifestPath);
  if (resume && !existsSync(paths.journalPath)) {
    throw new Error(`nothing to resume — no conductor journal at ${paths.journalPath}`);
  }
  const policyPath = optionalPolicyPath(input.flags);
  const policy = readAndValidatePolicy(policyPath);
  if (!resume || policyPath || manifest.operatorAttestation) {
    mutateFleetManifest(manifestPath, (current) => applyFleetOperatorAttestation(current, policy.operatorAttestation));
  }
  if (resume) {
    const terminal = runTerminalConductorRequest({
      manifestPath,
      policy,
      cleanup: input.flags.cleanup === true
    });
    if (terminal) return terminal;
  }
  requireDurableStore(input);
  if (isDaemonLive(paths.pidPath)) {
    throw new Error(`fleet conductor already running for ${fanOutGroupId} (pid file ${paths.pidPath})`);
  }
  const identity = requireConductorDaemonIdentity(input);
  const argv = buildConductorDaemonArgv({
    manifestPath,
    policyPath,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: identity.actorId,
    surface: identity.surface,
    resume,
    cleanup: input.flags.cleanup === true
  });
  if (input.flags.foreground === true) return await spawnConductorForeground(argv);
  const logPath = conductorLogPath(paths.dir);
  // "started" is a claim about the DAEMON, not the spawn call: two racing run
  // invocations can both pass the isDaemonLive preflight, but only the child
  // that wins acquireDaemonLock lives. Confirm the pidfile turns live before
  // reporting success; a child that dies pre-pidfile (startup hydration
  // transients) is respawned, and a persistent death reports started:false.
  const result = await spawnConductorDaemonConfirmed({
    argv,
    logPath,
    pidPath: paths.pidPath,
    ...(input.spawnDaemon ? { spawnDaemon: input.spawnDaemon } : {}),
    ...(input.confirm ? { confirm: input.confirm } : {}),
    ...(input.spawnAttempts !== undefined ? { attempts: input.spawnAttempts } : {})
  });
  if (!result.live) {
    return {
      started: false,
      fanOutGroupId,
      pid: result.pid,
      journalPath: paths.journalPath,
      logPath,
      reason: daemonStartFailureReason(result, logPath)
    };
  }
  return {
    started: true,
    fanOutGroupId,
    pid: result.pid,
    spawnAttempts: result.attemptsUsed,
    journalPath: paths.journalPath,
    logPath,
    attend: `hub fleet attend --manifest ${manifestPath}`
  };
}

function processAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

type PidfileWaitOutcome = "live" | "child-died" | "timeout";

async function waitForLivePidfile(
  pidPath: string,
  confirm?: { timeoutMs?: number; intervalMs?: number },
  childPid?: number
): Promise<PidfileWaitOutcome> {
  // Daemon startup includes dispatch-time hub hydration, which routinely takes
  // 10-60s (and longer under transient bursts) — the confirmation window must
  // be hydration-scale. A dead child short-circuits the wait so callers can
  // respawn fast instead of sitting out the full window.
  const timeoutMs = confirm?.timeoutMs ?? 90_000;
  const intervalMs = confirm?.intervalMs ?? 500;
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (isDaemonLive(pidPath)) return "live";
    if (childPid !== undefined && !processAlive(childPid)) {
      return isDaemonLive(pidPath) ? "live" : "child-died";
    }
    if (Date.now() >= deadline) return "timeout";
    await new Promise((resolveWait) => {
      const timer = setTimeout(resolveWait, Math.min(intervalMs, Math.max(1, deadline - Date.now())));
      timer.unref?.();
    });
  }
}

interface DaemonSpawnResult {
  live: boolean;
  pid?: number;
  attemptsUsed: number;
  lastOutcome: PidfileWaitOutcome;
}

async function spawnConductorDaemonConfirmed(input: {
  argv: string[];
  logPath: string;
  pidPath: string;
  spawnDaemon?: (argv: string[], logPath: string) => { pid?: number };
  confirm?: { timeoutMs?: number; intervalMs?: number };
  attempts?: number;
}): Promise<DaemonSpawnResult> {
  // Startup deaths are dominated by transient hub-hydration failures (the
  // store_hydration_failed/TimeoutError burst class) — a dead child is worth
  // respawning. A TIMED-OUT child is still booting: never spawn a second
  // daemon next to it (the loser of the lock race would die confusingly).
  const attempts = Math.max(1, input.attempts ?? 3);
  let pid: number | undefined;
  let lastOutcome: PidfileWaitOutcome = "timeout";
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const child = (input.spawnDaemon ?? spawnConductorDetached)(input.argv, input.logPath);
    pid = child.pid;
    lastOutcome = await waitForLivePidfile(input.pidPath, input.confirm, child.pid);
    if (lastOutcome === "live") return { live: true, pid, attemptsUsed: attempt, lastOutcome };
    if (lastOutcome === "timeout") return { live: false, pid, attemptsUsed: attempt, lastOutcome };
  }
  return { live: false, pid, attemptsUsed: attempts, lastOutcome };
}

function daemonStartFailureReason(result: DaemonSpawnResult, logPath: string): string {
  return result.lastOutcome === "timeout"
    ? `conductor has not reported a live pidfile yet (still starting after the confirmation window) — it may come up; check ${logPath} and retry fleet attend, or another conductor may already hold this group`
    : `conductor died at startup ${result.attemptsUsed} time(s) — check ${logPath}; startup hydration transients respawn automatically, so repeated deaths point at bad policy/manifest/program input`;
}

interface InterruptWaiterState {
  value: boolean;
  waiters: Set<() => void>;
}

async function waitForPoll(ms: number, interrupted: InterruptWaiterState): Promise<"timer" | "interrupt"> {
  if (interrupted.value) return "interrupt";
  return await new Promise((resolveWait) => {
    let settled = false;
    const finish = (reason: "timer" | "interrupt"): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      interrupted.waiters.delete(wakeOnInterrupt);
      resolveWait(reason);
    };
    const wakeOnInterrupt = (): void => finish("interrupt");
    const timer = setTimeout(() => finish("timer"), ms);
    interrupted.waiters.add(wakeOnInterrupt);
    if (interrupted.value) finish("interrupt");
  });
}

const TERMINAL_QUESTION_STATUSES = new Set(["answered", "expired", "withdrawn", "acknowledged"]);
/**
 * Floor between question point-read sweeps. attend polls the journal every ~1s, but on a
 * Supabase-backed store each unresolved question costs a real round trip per sweep, so the
 * sweep is throttled well below the poll rate. A terminal status never reverts, so anything
 * already proven resolved is cached and never re-read.
 */
export const ATTEND_QUESTION_RECHECK_MS = 5_000;

/**
 * G152: accumulate the message ids among the open attention queue that are ALREADY in a
 * terminal status. The journal lags the store by up to one conductor poll, so this point read
 * is what keeps an answered-but-not-yet-observed question from being re-surfaced.
 * Best-effort by design: a store that is absent or transiently unavailable suppresses nothing.
 */
async function sweepResolvedOpenQuestions(
  input: FleetConductorVerbInput,
  snapshot: ConductorAttentionSnapshot,
  resolved: Set<string>
): Promise<void> {
  const store = input.store;
  if (!store) return;
  const messageIds = [...new Set(
    snapshot.openAttention
      .map((item) => item.messageId)
      .filter((id): id is string => Boolean(id) && !resolved.has(id as string))
  )];
  for (const messageId of messageIds) {
    try {
      const message = await readDelegationMessageFromStore(store, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        messageId,
        now: new Date().toISOString()
      });
      if (message && TERMINAL_QUESTION_STATUSES.has(message.status)) resolved.add(messageId);
    } catch {
      // A degraded/unavailable read must never break the attend loop: leaving the item
      // visible is the safe direction (the operator sees one extra prompt, not a miss).
    }
  }
}

async function attend(input: FleetConductorVerbInput): Promise<unknown> {
  const manifestPath = requiredManifestPath(input.flags, input.command);
  const manifest = readFleetManifest(manifestPath);
  const paths = conductorPathsForManifest(manifestPath);
  const ttlMs = parseTtlMs(input.flags);
  const seen = parseSeenIds(input.flags);
  const pollIntervalMs = input.pollIntervalMs ?? 1_000;
  // A terminal question status never reverts, so proven-resolved ids persist across ticks and
  // are never re-read; the sweep itself is throttled below the journal poll rate (G152).
  const resolvedMessageIds = new Set<string>();
  const questionRecheckMs = input.questionRecheckMs ?? ATTEND_QUESTION_RECHECK_MS;
  let lastQuestionSweepAtMs: number | undefined;
  const deadline = Date.now() + ttlMs;
  const waitingStartedAt = new Date().toISOString();
  const interrupted: InterruptWaiterState = { value: false, waiters: new Set() };
  const priorListeners = process.listeners("SIGINT");
  const onSigint = (): void => {
    interrupted.value = true;
    for (const wake of interrupted.waiters) wake();
  };
  process.removeAllListeners("SIGINT");
  process.on("SIGINT", onSigint);
  try {
    while (true) {
      const snapshot = readConductorAttentionSnapshot(paths.journalPath);
      // Point-read each open question BEFORE deciding to wake: a question the orchestrator
      // already answered stays "open" in the journal until the conductor's own poll observes
      // the terminal status and journals `question-resolved`. Without this, attend keeps
      // re-surfacing an answered question for a whole conductor poll interval (G152).
      // Throttled and cached — see ATTEND_QUESTION_RECHECK_MS.
      const nowMs = Date.now();
      if (lastQuestionSweepAtMs === undefined || nowMs - lastQuestionSweepAtMs >= questionRecheckMs) {
        lastQuestionSweepAtMs = nowMs;
        await sweepResolvedOpenQuestions(input, snapshot, resolvedMessageIds);
      }
      const filter = { seen, resolvedMessageIds };
      if (snapshot.finished) return attentionPayload("finished", snapshot, filter, input);
      if (snapshot.openAttention.some(
        (item) => !seen.has(item.id) && !(item.messageId && resolvedMessageIds.has(item.messageId))
      )) {
        return attentionPayload("attention", snapshot, filter, input);
      }
      const conductor = inspectFleetConductor({
        manifestPath,
        manifestUpdatedAt: manifest.updatedAt,
        missingSinceAt: waitingStartedAt
      });
      if (conductor.dead) {
        return { ...attentionPayload("conductor-dead", snapshot, filter, input), conductor };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return attentionPayload("timeout", snapshot, filter, input);
      const waited = await waitForPoll(Math.min(pollIntervalMs, remaining), interrupted);
      if (waited === "interrupt") return { reason: "interrupt" };
    }
  } finally {
    process.removeListener("SIGINT", onSigint);
    for (const listener of priorListeners) process.on("SIGINT", listener);
  }
}

function halt(input: FleetConductorVerbInput): Record<string, unknown> {
  const manifestPath = requiredManifestPath(input.flags, input.command);
  readFleetManifest(manifestPath);
  const paths = conductorPathsForManifest(manifestPath);
  if (input.flags.clear === true) {
    writeConductorControl(paths.controlPath, { v: 2 });
    return { cleared: true, controlPath: paths.controlPath };
  }
  const reason = typeof input.flags.reason === "string" ? input.flags.reason.trim() : "";
  if (!reason) throw new Error("fleet halt requires a non-empty --reason.");
  writeConductorControl(paths.controlPath, { v: 2, halt: { reason, requestedAt: new Date().toISOString() } });
  return {
    requested: true,
    reason,
    controlPath: paths.controlPath,
    note: "the conductor journals this halt before stamping the control record consumed, so a crash in that gap cannot lose it; live lanes settle first"
  };
}

export async function handleFleetConductorCommand(input: FleetConductorVerbInput): Promise<unknown> {
  if (input.command === "fleet:run" || input.command === "fleet:resume") requireDurableStore(input);
  switch (input.command) {
    case "fleet:run": {
      if (input.flags.program) return await runProgram(input, requireConductorDaemonIdentity(input));
      return await runOrResume(input, false);
    }
    case "fleet:resume":
      return await runOrResume(input, true);
    case "fleet:attend":
      return await attend(input);
    case "fleet:halt":
      return halt(input);
  }
}
