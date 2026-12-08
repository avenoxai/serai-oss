import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { countTokens } from "@serai/core";
import type { L2AgentAdapter, L2AgentRunResult, L2AgentRunSpec, L2ArmId, L2ArmSpec, L2CapsuleRenderer, L2CellAssignment, L2CellOutcome, L2CellPromptDelivery, L2CellSeedDelivery, L2CellSessionStartDelivery, L2CheckResult, L2ContextDeliveryModel, L2SeedDeliveryMode, L2TaskSpec } from "./types.js";
import { L2_AGENT_DEFAULTS, L2_DEFAULT_CAPSULE_RENDERER, L2_DEFAULT_CONCURRENCY, L2_DEFAULT_CONTEXT_DELIVERY_MODEL, L2_DEFAULT_SEED_DELIVERY, L2_MAX_INFRA_RETRIES } from "./types.js";
import { buildL2AgentRunSpec, type L2ArmScope } from "./arms.js";
import { buildL2CellOutcome } from "./collect.js";
import type { L2SetupContext } from "./battery.js";
import type { L2AgentUsage } from "./cost.js";
import { computeL2TokenAccounting, type L2TokenAccountingResult, type L2TokenTraceStore } from "./tokens.js";
import { observeGroundTruthRead } from "./ground-truth-read.js";
import { L2_PROMPT_FRAGMENT_REGISTRY, parseL2ArmSpec } from "./arm-specs.js";
import {
  initializeL2FidelityJudge,
  scoreL2Fidelity,
  type L2FidelityJudge,
  type L2InitializedFidelityJudge
} from "./fidelity-judge.js";

export type L2CheckerRunner = (task: L2TaskSpec, batteryDir: string, workdir: string) => Promise<L2CheckResult>;
export type L2TokenCounter = (input: {
  arm: L2ArmId;
  workspaceId: string;
  projectId?: string;
  sessionRef?: string;
  since: string;
  until: string;
}) => Promise<{ ktokInjectedUncached?: number; ktokInjectedCached?: number; traceRefs?: string[] }>;
export type L2CellBootstrapper = (input: {
  assignment: L2CellAssignment;
  task: L2TaskSpec;
  workspaceId: string;
  projectId?: string;
  actorId?: string;
  surface: string;
  homeDir?: string;
  runSpec: L2AgentRunSpec;
  startedAt: string;
  /** Which delivery lane this cell runs; see L2SeedDeliveryMode. */
  seedDelivery: L2SeedDeliveryMode;
  /** Which renderer produces the injected prefix; see L2CapsuleRenderer. */
  capsuleRenderer: L2CapsuleRenderer;
  /** Which host event sequence delivers task-aware context. */
  contextDeliveryModel?: L2ContextDeliveryModel;
}) => Promise<{
  promptPrefix?: string;
  /** The renderer that actually produced `promptPrefix`; recorded on the cell's promptDelivery. */
  capsuleRenderer?: L2CapsuleRenderer;
  /** How the installed SessionStart hook went (shipping lane); recorded on the cell's promptDelivery. */
  sessionStart?: L2CellSessionStartDelivery;
  evidence?: string[];
  deliveredContextTokens?: number;
  /**
   * What retrieval found versus what the agent read (W-37-9). Reporting it is
   * how a certifying run stays able to attribute a hub-arm result; omit it only
   * when the bootstrapper genuinely did not measure delivery.
   */
  seedDelivery?: L2CellSeedDelivery;
}>;

/**
 * Monotonic time source for the spawn-stagger gate. Injectable so the anti-thundering-herd
 * spacing is testable deterministically: a real `setTimeout` only ever fires LATE, never early,
 * so under parallel-suite event-loop starvation a slot that fires late followed by one that fires
 * on time compresses the *measured* gap below `staggerMs`. A virtual timer drives the reservation
 * arithmetic with no dependence on real-timer firing precision. Defaults to wall-clock `Date.now`
 * + a real `setTimeout` sleep — production behavior is unchanged when this is omitted.
 */
export interface L2SpawnTimer {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

export interface L2RunCellsOptions {
  runId: string;
  tasks: L2TaskSpec[];
  batteryDir: string;
  arms: L2ArmId[];
  /** Raw arm variant specs are parsed before any cell work or adapter call. */
  armSpecs?: Partial<Record<L2ArmId, unknown>>;
  reps: number;
  seed: number;
  adapter: L2AgentAdapter;
  workRoot?: string;
  /** Preserve an automatically allocated workRoot for post-run inspection. */
  preserveWorkRoot?: boolean;
  concurrency?: number;
  spawnStaggerMs?: number;
  spawnTimer?: L2SpawnTimer;
  clock?: () => string;
  checkerRunner?: L2CheckerRunner;
  cellBootstrapper?: L2CellBootstrapper;
  /**
   * Seed-delivery lane for hubful cells. Defaults to `shipping`: a certifying
   * run measures the retriever it ships, never a runner-rescued capsule.
   */
  seedDelivery?: L2SeedDeliveryMode;
  /**
   * Renderer for hubful cells' injected prefix. Defaults to `shipping`: a certifying
   * run hands the agent the SessionStart injection a real agent receives.
   */
  capsuleRenderer?: L2CapsuleRenderer;
  /** Defaults to the preregistered task-on-SessionStart model. */
  contextDeliveryModel?: L2ContextDeliveryModel;
  tokenCounter?: L2TokenCounter;
  tokenStore?: L2TokenTraceStore;
  workspaceByArm?: Partial<Record<L2ArmId, string>>;
  actorByArm?: Partial<Record<L2ArmId, string>>;
  projectForCell?: (assignment: L2CellAssignment) => string | undefined;
  scope?: Omit<L2ArmScope, "workspaceId" | "projectId" | "actorId">;
  model?: string;
  reasoningEffort?: string;
  /** Optional non-gating scorer. Initialization self-test runs before any adapter call. */
  fidelityJudge?: L2FidelityJudge;
}

export interface L2RunCellsResult {
  assignments: L2CellAssignment[];
  outcomes: L2CellOutcome[];
}

type PreparedL2CellAssignment = L2CellAssignment & {
  nonce: string;
  workdir?: string;
  materializeError?: unknown;
  materializeRetried?: boolean;
  siblingWorkdirs: string[];
};

function buildPreparedL2CellOutcome(
  input: Parameters<typeof buildL2CellOutcome>[0] & {
    assignment: PreparedL2CellAssignment;
    seedDelivery?: L2CellSeedDelivery;
    promptDelivery?: L2CellPromptDelivery;
  }
): L2CellOutcome {
  return {
    ...buildL2CellOutcome(input),
    nonce: input.assignment.nonce,
    // Conditional, never a zeroed placeholder: an absent key means nobody measured.
    ...(input.seedDelivery ? { seedDelivery: input.seedDelivery } : {}),
    ...(input.promptDelivery ? { promptDelivery: input.promptDelivery } : {})
  };
}

/**
 * Measure the first-turn prompt at the adapter boundary (HUBREV-P1): the exact
 * string the adapter is about to receive, split into the hub-injected prefix and
 * the whole prompt. Measured here rather than in the bootstrapper so hub-off and
 * hubful arms are sized by the same code on the same bytes.
 */
export function measureL2PromptDelivery(input: {
  prompt: string;
  injectedPrefix?: string;
  renderer?: L2CapsuleRenderer;
  sessionStart?: L2CellSessionStartDelivery;
}): L2CellPromptDelivery {
  const injected = input.injectedPrefix ?? "";
  // A SessionStart that ran and delivered nothing (a host timeout) is still an attempted hub
  // injection: the agent received exactly what a real one would, which is nothing.
  const attempted = injected.length > 0 || input.sessionStart !== undefined;
  return {
    // A bootstrapper that injected bytes without naming its renderer is recorded as such,
    // never credited with the certifying default.
    renderer: attempted ? input.renderer ?? "unreported" : "none",
    injectedChars: injected.length,
    injectedTokens: injected ? countTokens(injected, "mixed") : 0,
    promptChars: input.prompt.length,
    promptTokens: countTokens(input.prompt, "mixed"),
    ...(input.sessionStart ? { sessionStart: input.sessionStart } : {})
  };
}

export function mulberry32Local(seed: number): () => number {
  let value = seed >>> 0;
  return () => {
    value += 0x6d2b79f5;
    let next = value;
    next = Math.imul(next ^ (next >>> 15), next | 1);
    next ^= next + Math.imul(next ^ (next >>> 7), next | 61);
    return ((next ^ (next >>> 14)) >>> 0) / 4294967296;
  };
}

export function buildL2CellAssignments(input: { runId: string; tasks: L2TaskSpec[]; arms: L2ArmId[]; reps: number }): L2CellAssignment[] {
  if (!Number.isSafeInteger(input.reps) || input.reps <= 0) {
    throw new RangeError("L2 repetitions must be a positive safe integer.");
  }
  const cells: L2CellAssignment[] = [];
  for (const task of input.tasks) {
    for (const arm of input.arms) {
      for (let rep = 0; rep < input.reps; rep += 1) {
        cells.push({
          cellId: `${input.runId}:${task.taskId}:${arm}:r${rep}`,
          taskId: task.taskId,
          arm,
          rep
        });
      }
    }
  }
  return cells;
}

export async function shuffleL2Cells<T>(cells: T[], seed: number): Promise<T[]> {
  const random = await resolveMulberry32(seed);
  const shuffled = [...cells];
  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const target = Math.floor(random() * (index + 1));
    const current = shuffled[index];
    const swap = shuffled[target];
    if (current === undefined || swap === undefined) continue;
    shuffled[index] = swap;
    shuffled[target] = current;
  }
  return shuffled;
}

async function resolveMulberry32(seed: number): Promise<() => number> {
  try {
    const modulePath = "./stats.js";
    const mod = (await import(modulePath)) as { mulberry32?: (seed: number) => () => number };
    return mod.mulberry32?.(seed) ?? mulberry32Local(seed);
  } catch {
    return mulberry32Local(seed);
  }
}

async function defaultCheckerRunner(task: L2TaskSpec, batteryDir: string, workdir: string): Promise<L2CheckResult> {
  const modulePath = "./checkers.js";
  const mod = (await import(modulePath)) as { runL2TaskChecker: L2CheckerRunner };
  if (typeof mod.runL2TaskChecker !== "function") {
    throw new Error("l2 checkers module does not export runL2TaskChecker");
  }
  return await mod.runL2TaskChecker(task, batteryDir, workdir);
}

async function preloadDefaultCheckers(tasks: L2TaskSpec[], batteryDir: string): Promise<void> {
  // Warm BOTH lazy modules here, before workers exist: checkers.js is otherwise first
  // imported by whichever cells finish first — concurrently, with the same specifier,
  // through the same host loader the checker-path race went through.
  const checkersModulePath = "./checkers.js";
  await import(checkersModulePath);
  const modulePath = "./battery.js";
  const mod = (await import(modulePath)) as { preloadCheckers?: (tasks: L2TaskSpec[], batteryDir: string) => Promise<void> };
  await mod.preloadCheckers?.(tasks, batteryDir);
}

async function materializeWorkdir(
  task: L2TaskSpec,
  batteryDir: string,
  workRoot: string,
  setupContext: L2SetupContext
): Promise<string> {
  const taskDir = resolve(batteryDir, task.taskId);
  const fixtureDir = join(taskDir, "fixture");
  // Cell dir name is deliberately task-AGNOSTIC ("cell-"): a hub-off agent that can
  // list the shared tmp must not be able to find "its own task's sibling" by name and
  // read the answer the hub-incumbent cell wrote. Paired with the run-scoped workRoot
  // + the per-cell sandbox allow/deny (arms.ts), siblings are unreadable to hub-off.
  const workdir = mkdtempSync(join(workRoot, "cell-"));
  if (existsSync(fixtureDir)) cpSync(fixtureDir, workdir, { recursive: true });
  // setup.ts runs through the same import contract the battery integrity tests exercise
  // (export setup(workdir, ctx?)) — never a subshell, which resolved tools differently
  // than the test path and failed live while the suite stayed green.
  const modulePath = "./battery.js";
  const mod = (await import(modulePath)) as {
    resolveSetup?: (
      task: Pick<L2TaskSpec, "taskId">,
      batteryDir: string
    ) => Promise<((workdir: string, ctx?: L2SetupContext) => void | Promise<void>) | undefined>;
  };
  const setup = await mod.resolveSetup?.(task, batteryDir);
  if (setup) await setup(workdir, setupContext);
  return workdir;
}

function workdirTextSnapshot(dir: string): string {
  const parts: string[] = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      if (!entry.isFile()) continue;
      const stat = statSync(path);
      if (stat.size > 256_000) continue;
      try {
        parts.push(readFileSync(path, "utf8"));
      } catch {
        // Binary or unreadable file; marker grep is diagnostic only.
      }
    }
  };
  walk(dir);
  return parts.join("\n");
}

interface L2ArtifactFileSnapshot {
  digest: string;
  rendered: string;
}

function workdirArtifactSnapshot(dir: string): Map<string, L2ArtifactFileSnapshot> {
  const files = new Map<string, L2ArtifactFileSnapshot>();
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      if (!entry.isFile()) continue;
      const bytes = readFileSync(path);
      const relativePath = relative(dir, path);
      files.set(relativePath, {
        digest: createHash("sha256").update(bytes).digest("hex"),
        rendered: bytes.length <= 256_000 && !bytes.includes(0)
          ? bytes.toString("utf8")
          : `[binary or large artifact: ${bytes.length} bytes]`
      });
    }
  };
  walk(dir);
  return files;
}

function renderWorkdirArtifact(
  pristine: ReadonlyMap<string, L2ArtifactFileSnapshot>,
  workdir: string
): string {
  const current = workdirArtifactSnapshot(workdir);
  const paths = [...new Set([...pristine.keys(), ...current.keys()])].sort();
  const sections: string[] = [];
  for (const path of paths) {
    const before = pristine.get(path);
    const after = current.get(path);
    if (before?.digest === after?.digest) continue;
    if (!after) sections.push(`--- deleted: ${path} ---`);
    else sections.push(`--- ${before ? "modified" : "added"}: ${path} ---\n${after.rendered}`);
  }
  const artifact = sections.length > 0 ? sections.join("\n\n") : "[no materialized workdir changes]";
  const maxChars = 256_000;
  return artifact.length <= maxChars
    ? artifact
    : `${artifact.slice(0, maxChars)}\n\n[artifact truncated at ${maxChars} characters]`;
}

function markerUsed(task: L2TaskSpec, transcript: string, workdir: string): boolean {
  const haystack = `${transcript}\n${workdirTextSnapshot(workdir)}`;
  return task.markers.some((marker) => marker && haystack.includes(marker));
}

async function prepareL2CellWorkdirs(
  assignments: L2CellAssignment[],
  taskById: Map<string, L2TaskSpec>,
  batteryDir: string,
  workRoot: string
): Promise<PreparedL2CellAssignment[]> {
  const prepared: PreparedL2CellAssignment[] = [];
  for (const assignment of assignments) {
    const task = taskById.get(assignment.taskId);
    if (!task) throw new Error(`Unknown L2 task in assignment: ${assignment.taskId}`);
    const nonce = randomBytes(32).toString("hex");
    const setupContext: L2SetupContext = { ...assignment, nonce };
    let materializeError: unknown;
    for (let attempt = 0; attempt <= L2_MAX_INFRA_RETRIES; attempt += 1) {
      try {
        prepared.push({
          ...assignment,
          nonce,
          workdir: await materializeWorkdir(task, batteryDir, workRoot, setupContext),
          materializeRetried: attempt > 0,
          siblingWorkdirs: []
        });
        materializeError = undefined;
        break;
      } catch (error) {
        materializeError = error;
      }
    }
    if (materializeError) {
      prepared.push({ ...assignment, nonce, materializeError, materializeRetried: true, siblingWorkdirs: [] });
    }
  }
  const workdirs = prepared.flatMap((assignment) => assignment.workdir ? [assignment.workdir] : []);
  return prepared.map((assignment) => ({
    ...assignment,
    siblingWorkdirs: assignment.workdir ? workdirs.filter((workdir) => workdir !== assignment.workdir) : workdirs
  }));
}

async function runWithConcurrency<T, R>(items: T[], concurrency: number, worker: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      const item = items[index];
      if (item === undefined) continue;
      results[index] = await worker(item, index);
    }
  });
  await Promise.all(workers);
  return results;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// SERAI_L2_DEBUG=1: one stderr line per cell phase. The two aborted w0 batteries were
// diagnosed from the OUTSIDE (process tables, lsof) because the runner was silent about
// which await each worker was in; this makes the next stall self-locating.
const l2Debug = typeof process !== "undefined" && process.env.SERAI_L2_DEBUG === "1";

function debugLog(cellId: string, phase: string, detail?: string): void {
  if (!l2Debug) return;
  process.stderr.write(`[l2 ${new Date().toISOString()}] ${cellId} ${phase}${detail ? ` ${detail}` : ""}\n`);
}

function aggregateAgentUsage(attempts: readonly L2AgentUsage[]): L2AgentUsage | undefined {
  if (attempts.length === 0) return undefined;
  const sum = (field: "inputTokens" | "outputTokens" | "cachedInputTokens" | "costUsd") => {
    const values = attempts
      .map((usage) => usage[field])
      .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
    return values.length > 0 ? values.reduce((total, value) => total + value, 0) : undefined;
  };
  const attemptTotals = attempts
    .map((usage) => {
      if (typeof usage.totalTokens === "number" && Number.isFinite(usage.totalTokens)) return usage.totalTokens;
      const components = [usage.inputTokens, usage.outputTokens, usage.cachedInputTokens]
        .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
      return components.length > 0 ? components.reduce((total, value) => total + value, 0) : undefined;
    })
    .filter((value): value is number => value !== undefined);
  const inputTokens = sum("inputTokens");
  const outputTokens = sum("outputTokens");
  const cachedInputTokens = sum("cachedInputTokens");
  const costUsd = sum("costUsd");
  const totalTokens = attemptTotals.length > 0
    ? attemptTotals.reduce((total, value) => total + value, 0)
    : undefined;
  const source = [...attempts].reverse().find((usage) => usage.source !== "unavailable")?.source ?? "unavailable";
  return {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(totalTokens === undefined ? {} : { totalTokens }),
    ...(costUsd === undefined ? {} : { costUsd }),
    source
  };
}

export async function runL2Cells(options: L2RunCellsOptions): Promise<L2RunCellsResult> {
  const armSpecs = Object.fromEntries(
    options.arms.map((arm) => [arm, parseL2ArmSpec(options.armSpecs?.[arm], `L2 arm spec for "${arm}"`)])
  ) as Partial<Record<L2ArmId, L2ArmSpec>>;
  const fidelityJudge = options.fidelityJudge
    ? await initializeL2FidelityJudge(options.fidelityJudge)
    : undefined;
  // Run-scoped workRoot (not bare tmpdir): every cell dir lives under a single
  // per-run parent so the hub-off sandbox can deny that whole subtree (siblings)
  // while re-allowing each cell's own dir — without touching the system TMPDIR
  // claude needs for its own scratch. Bare tmpdir() leaked: hub-off cells read
  // sibling/leftover cell dirs holding the answer the hub-incumbent arm wrote.
  // An automatically allocated root is removed when the run ends, so it has to be a directory only
  // this invocation can own: mkdtemp creates a fresh one, where a path derived from the runId alone
  // could be an earlier or concurrent run's root (a runId can be reused) or, for a runId carrying
  // path separators, a directory outside the temp root. The runId stays in the name for the
  // operator; anything that is not a plain name character is replaced.
  const isAutoWorkRoot = options.workRoot === undefined;
  const workRoot = options.workRoot
    ?? mkdtempSync(join(tmpdir(), `serai-bench-run-${options.runId.replace(/[^A-Za-z0-9._-]/g, "_")}-`));
  if (!isAutoWorkRoot) mkdirSync(workRoot, { recursive: true });
  try {
    const checkerRunner = options.checkerRunner ?? defaultCheckerRunner;
    // Warm checker imports before any worker can race the ESM loader (see battery.ts).
    if (!options.checkerRunner) await preloadDefaultCheckers(options.tasks, options.batteryDir);
    const assignments = await shuffleL2Cells(
      buildL2CellAssignments({ runId: options.runId, tasks: options.tasks, arms: options.arms, reps: options.reps }).map((assignment) => ({
        ...assignment,
        projectId: assignment.arm === "hub-off" ? undefined : options.projectForCell?.(assignment)
      })),
      options.seed
    );
    const taskById = new Map(options.tasks.map((task) => [task.taskId, task]));
    const preparedAssignments = await prepareL2CellWorkdirs(assignments, taskById, options.batteryDir, workRoot);
    const staggerMs = options.spawnStaggerMs ?? 3000;
    const spawnTimer = options.spawnTimer ?? { now: () => Date.now(), sleep };
    // Anti-thundering-herd gate: consecutive spawns are at least staggerMs apart.
    // The reservation is synchronous (single-threaded between awaits), so concurrent
    // workers serialize on nextSpawnAt without sleeping longer than the gap requires —
    // a worker that picks up a cell after the fleet is already spread out spawns immediately.
    let nextSpawnAt = 0;
    const awaitSpawnSlot = async () => {
      if (staggerMs <= 0) return;
      const scheduled = Math.max(nextSpawnAt, spawnTimer.now());
      nextSpawnAt = scheduled + staggerMs;
      const wait = scheduled - spawnTimer.now();
      if (wait > 0) await spawnTimer.sleep(wait);
    };

    const outcomes = await runWithConcurrency(preparedAssignments, options.concurrency ?? L2_DEFAULT_CONCURRENCY, async (assignment) => {
      await awaitSpawnSlot();
      const task = taskById.get(assignment.taskId);
      if (!task) throw new Error(`Unknown L2 task in assignment: ${assignment.taskId}`);
      return await runOneCell(
        options,
        assignment,
        task,
        checkerRunner,
        workRoot,
        armSpecs[assignment.arm],
        fidelityJudge
      );
    });

    return { assignments, outcomes };
  } finally {
    if (isAutoWorkRoot && !options.preserveWorkRoot) {
      try { rmSync(workRoot, { recursive: true, force: true }); } catch { /* best-effort temp cleanup */ }
    }
  }
}

async function runOneCell(
  options: L2RunCellsOptions,
  assignment: PreparedL2CellAssignment,
  task: L2TaskSpec,
  checkerRunner: L2CheckerRunner,
  workRoot: string,
  armSpec: L2ArmSpec | undefined,
  fidelityJudge: L2InitializedFidelityJudge | undefined
): Promise<L2CellOutcome> {
  let retried = false;
  let infraError: unknown;
  const workdir = assignment.workdir;

  if (!workdir || assignment.materializeError) {
    retried = assignment.materializeRetried === true;
    const error = assignment.materializeError ?? new Error("missing materialized workdir");
    return buildPreparedL2CellOutcome({
      assignment,
      task,
      outcome: "infra-failure",
      success: false,
      durationMs: 0,
      retried,
      evidence: [`materialize failed: ${error instanceof Error ? error.message : String(error)}`]
    });
  }

  const workspaceId = assignment.arm === "hub-off" ? undefined : options.workspaceByArm?.[assignment.arm];
  const actorId = assignment.arm === "hub-off" ? undefined : options.actorByArm?.[assignment.arm];
  const pristineArtifact = workdirArtifactSnapshot(workdir);
  let accountingStartedAt: string | undefined;
  let accumulatedDurationMs = 0;
  const accumulatedUsage: L2AgentUsage[] = [];
  const accumulatedBootstrapEvidence: string[] = [];
  const accumulatedTranscripts: string[] = [];
  const deliveredContextTokensByBootstrap: number[] = [];
  // Last successful bootstrap wins: the capsule the agent actually read comes
  // from the attempt that reached the adapter.
  let seedDelivery: L2CellSeedDelivery | undefined;
  // What the adapter actually received on the attempt that reached it; absent until then.
  let promptDelivery: L2CellPromptDelivery | undefined;

  const finishInfraFailure = async (evidence: string, endedAt?: string): Promise<L2CellOutcome> => {
    const until = endedAt ?? options.clock?.() ?? new Date().toISOString();
    const token = accountingStartedAt
      ? await resolveCellTokens(
          options,
          assignment,
          workspaceId,
          accountingStartedAt,
          until,
          deliveredContextTokensByBootstrap
        )
      : {};
    return buildPreparedL2CellOutcome({
      assignment,
      task,
      outcome: "infra-failure",
      success: false,
      agentUsage: aggregateAgentUsage(accumulatedUsage),
      ktokInjectedUncached: token.ktokInjectedUncached,
      ktokInjectedCached: token.ktokInjectedCached,
      tokenAccounting: token.tokenAccounting,
      durationMs: accumulatedDurationMs,
      retried,
      evidence: [...accumulatedBootstrapEvidence, evidence],
      traceRefs: token.traceRefs,
      seedDelivery,
      promptDelivery
    });
  };

  for (let attempt = 0; attempt <= L2_MAX_INFRA_RETRIES; attempt += 1) {
    if (attempt > 0) retried = true;
    const startedAt = options.clock?.() ?? new Date().toISOString();
    accountingStartedAt ??= startedAt;
    let bootstrapEvidence: string[] = [];
    let deliveredContextTokens: number | undefined;
    let injectedPrefix: string | undefined;
    let injectedRenderer: L2CapsuleRenderer | undefined;
    let injectedSessionStart: L2CellSessionStartDelivery | undefined;
    let runSpec = buildL2AgentRunSpec({
      arm: assignment.arm,
      armSpec,
      task,
      workdir,
      timeoutMs: task.timeoutMinutes * 60_000,
      scope: {
        ...options.scope,
        workRoot,
        siblingWorkdirs: assignment.siblingWorkdirs,
        workspaceId,
        projectId: assignment.projectId,
        actorId,
        sessionRef: assignment.cellId
      },
      model: options.model ?? L2_AGENT_DEFAULTS.model,
      reasoningEffort: options.reasoningEffort ?? L2_AGENT_DEFAULTS.reasoningEffort
    });
    let result: L2AgentRunResult;

    if (assignment.arm !== "hub-off" && options.cellBootstrapper && workspaceId) {
      debugLog(assignment.cellId, "bootstrap:start");
      try {
        const bootstrap = await options.cellBootstrapper({
          assignment,
          task,
          workspaceId,
          projectId: assignment.projectId,
          actorId,
          surface: options.scope?.surface ?? "codex",
          homeDir: options.scope?.homeDir,
          runSpec,
          startedAt,
          seedDelivery: options.seedDelivery ?? L2_DEFAULT_SEED_DELIVERY,
          capsuleRenderer: options.capsuleRenderer ?? L2_DEFAULT_CAPSULE_RENDERER,
          contextDeliveryModel: options.contextDeliveryModel ?? L2_DEFAULT_CONTEXT_DELIVERY_MODEL
        });
        bootstrapEvidence = bootstrap.evidence ?? [];
        accumulatedBootstrapEvidence.push(...bootstrapEvidence);
        deliveredContextTokens = bootstrap.deliveredContextTokens;
        seedDelivery = bootstrap.seedDelivery;
        if (typeof deliveredContextTokens === "number") {
          deliveredContextTokensByBootstrap.push(deliveredContextTokens);
        }
        injectedSessionStart = bootstrap.sessionStart;
        if (bootstrap.sessionStart) injectedRenderer = bootstrap.capsuleRenderer;
        if (bootstrap.promptPrefix) {
          injectedPrefix = bootstrap.promptPrefix;
          injectedRenderer = bootstrap.capsuleRenderer;
          runSpec = { ...runSpec, prompt: `${bootstrap.promptPrefix}\n\n${runSpec.prompt}` };
        }
      } catch (error) {
        infraError = error;
        debugLog(assignment.cellId, "bootstrap:rejected", error instanceof Error ? error.message : String(error));
        if (attempt < L2_MAX_INFRA_RETRIES) continue;
        return await finishInfraFailure(`bootstrap failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      debugLog(assignment.cellId, "bootstrap:done");
    }

    promptDelivery = measureL2PromptDelivery({
      prompt: runSpec.prompt,
      injectedPrefix,
      renderer: injectedRenderer,
      ...(injectedSessionStart ? { sessionStart: injectedSessionStart } : {})
    });
    debugLog(assignment.cellId, "adapter.run:start");
    try {
      result = await options.adapter.run(runSpec);
    } catch (error) {
      infraError = error;
      debugLog(assignment.cellId, "adapter.run:rejected", error instanceof Error ? error.message : String(error));
      if (attempt < L2_MAX_INFRA_RETRIES) continue;
      return await finishInfraFailure(`adapter failed: ${error instanceof Error ? error.message : String(error)}`);
    }

    debugLog(assignment.cellId, "adapter.run:done", `exit=${result.exitCode} timedOut=${result.timedOut} durationMs=${result.durationMs}`);
    accumulatedDurationMs += result.durationMs;
    if (result.agentUsage) accumulatedUsage.push(result.agentUsage);
    accumulatedTranscripts.push(result.transcript);
    // A provider-side refusal (usage limit, auth expiry, capacity) means the agent
    // never worked the task; scoring the untouched fixture as a task "failure" would
    // poison the arm with dishonest zeros (observed live 2026-07-10: a codex usage
    // limit turned six cells into instant 2-3s "failures"). Classify as infra and
    // retry once like any other infra fault.
    const providerRefusal = detectProviderRefusal(result.transcript);
    if (providerRefusal) {
      infraError = new Error(providerRefusal);
      debugLog(assignment.cellId, "adapter.run:provider-refusal", providerRefusal);
      if (attempt < L2_MAX_INFRA_RETRIES) continue;
      const endedAt = options.clock?.() ?? new Date().toISOString();
      return await finishInfraFailure(`provider refusal: ${providerRefusal}`, endedAt);
    }
    const endedAt = options.clock?.() ?? new Date().toISOString();
    const check = result.timedOut ? { success: false, evidence: ["agent timed out"] } : await checkerRunner(task, options.batteryDir, workdir);
    debugLog(assignment.cellId, "checker:done", `success=${check.success}`);
    const token = await resolveCellTokens(
      options,
      assignment,
      workspaceId,
      accountingStartedAt,
      endedAt,
      deliveredContextTokensByBootstrap
    );
    debugLog(assignment.cellId, "tokens:done");
    const fragment = L2_PROMPT_FRAGMENT_REGISTRY[runSpec.promptFragment ?? "control"];
    const assistantOutput = result.output ?? result.transcript;
    const styleApplication = fragment.id === "control"
      ? undefined
      : {
          promptFragment: fragment.id,
          promptContainsFragment: fragment.text.length > 0 && runSpec.prompt.includes(fragment.text),
          outputMarkerObserved: Boolean(fragment.expectedOutputMarker && assistantOutput.includes(fragment.expectedOutputMarker)),
          applied: false
        };
    if (styleApplication) {
      styleApplication.applied =
        styleApplication.promptContainsFragment && styleApplication.outputMarkerObserved;
    }
    const fidelityJudgment = fidelityJudge && !result.timedOut && check.success
      ? await scoreL2Fidelity(fidelityJudge, task, renderWorkdirArtifact(pristineArtifact, workdir))
      : undefined;
    return buildPreparedL2CellOutcome({
      assignment,
      task,
      outcome: result.timedOut ? "timeout" : check.success ? "success" : "failure",
      success: !result.timedOut && check.success,
      markerUsed: markerUsed(task, accumulatedTranscripts.join("\n"), workdir),
      groundTruthReadObserved: observeGroundTruthRead({
        transcript: accumulatedTranscripts.join("\n"),
        groundTruthFiles: task.groundTruthFiles
      }),
      agentUsage: aggregateAgentUsage(accumulatedUsage),
      styleApplication,
      fidelityJudge: fidelityJudgment,
      ktokInjectedUncached: token.ktokInjectedUncached,
      ktokInjectedCached: token.ktokInjectedCached,
      tokenAccounting: token.tokenAccounting,
      durationMs: accumulatedDurationMs,
      retried,
      evidence: [...accumulatedBootstrapEvidence, ...check.evidence],
      traceRefs: token.traceRefs,
      seedDelivery,
      promptDelivery
    });
  }

  return buildPreparedL2CellOutcome({
    assignment,
    task,
    outcome: "infra-failure",
    success: false,
    durationMs: 0,
    retried,
    evidence: [`adapter failed: ${infraError instanceof Error ? infraError.message : String(infraError)}`],
    seedDelivery,
    promptDelivery
  });
}

/**
 * Provider-refusal signatures that mean the agent process was denied service
 * before doing any work. Matched against the raw transcript; keep the patterns
 * narrow (an agent legitimately *discussing* rate limits in prose is unlikely to
 * emit these exact CLI error shapes).
 */
const PROVIDER_REFUSAL_PATTERNS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /ERROR: You've hit your usage limit/i, label: "codex usage limit" },
  { pattern: /(?:^|\n)\s*(?:API )?Error:.*(?:rate limit|overloaded|usage limit|quota exceeded)/i, label: "provider rate/usage limit" },
  { pattern: /Credit balance is too low/i, label: "provider credit exhaustion" },
  { pattern: /(?:^|\n)\s*(?:API )?Error:.*(?:401|403).*(?:unauthorized|forbidden|authentication)/i, label: "provider auth refusal" }
];

export function detectProviderRefusal(transcript: string): string | undefined {
  for (const { pattern, label } of PROVIDER_REFUSAL_PATTERNS) {
    const match = transcript.match(pattern);
    if (match) return `${label}: ${match[0].trim().slice(0, 200)}`;
  }
  return undefined;
}

async function resolveCellTokens(
  options: L2RunCellsOptions,
  assignment: L2CellAssignment,
  workspaceId: string | undefined,
  since: string,
  until: string,
  deliveredContextTokensByBootstrap: readonly number[]
): Promise<{
  ktokInjectedUncached?: number;
  ktokInjectedCached?: number;
  traceRefs?: string[];
  tokenAccounting?: L2CellOutcome["tokenAccounting"];
}> {
  if (assignment.arm === "hub-off") return { ktokInjectedUncached: 0, ktokInjectedCached: 0, traceRefs: [] };
  if (!workspaceId) return {};
  const joinDeliveredBootstrap = (
    token: Partial<L2TokenAccountingResult>
  ) => {
    if (deliveredContextTokensByBootstrap.length === 0) {
      return {
        ...token,
        tokenAccounting: {
          completeness: token.tokenSource === "estimate" ? "estimated" as const : "complete" as const,
          method: "store-only" as const,
          storeObservedKtokUncached: token.ktokInjectedUncached,
          storeObservedKtokCached: token.ktokInjectedCached
        }
      };
    }
    const bootstrapDeliveredKtok = deliveredContextTokensByBootstrap.reduce((sum, value) => sum + value, 0) / 1000;
    const breakdown = token.deliveredBreakdown;
    if (
      token.tokenSource === "delivered" &&
      breakdown?.bootstrap.complete &&
      breakdown.postBootstrap.complete &&
      breakdown.bootstrap.outputCount === deliveredContextTokensByBootstrap.length &&
      breakdown.bootstrapCacheDisposition.length === deliveredContextTokensByBootstrap.length
    ) {
      let bootstrapUncached = 0;
      let bootstrapCached = 0;
      for (const [index, deliveredTokens] of deliveredContextTokensByBootstrap.entries()) {
        if (breakdown.bootstrapCacheDisposition[index] === "cached") bootstrapCached += deliveredTokens / 1000;
        else bootstrapUncached += deliveredTokens / 1000;
      }
      const postUncached = breakdown.postBootstrap.ktokInjectedUncached ?? 0;
      const postCached = breakdown.postBootstrap.ktokInjectedCached ?? 0;
      return {
        ...token,
        ktokInjectedUncached: bootstrapUncached + postUncached,
        ktokInjectedCached: bootstrapCached + postCached,
        tokenAccounting: {
          completeness: "complete" as const,
          method: "delivered-bootstrap-plus-store-post-bootstrap" as const,
          bootstrapDeliveredKtok,
          storeObservedKtokUncached: token.ktokInjectedUncached,
          storeObservedKtokCached: token.ktokInjectedCached,
          postBootstrapStoreKtokUncached: postUncached,
          postBootstrapStoreKtokCached: postCached
        }
      };
    }
    if (token.ktokInjectedUncached !== undefined || token.ktokInjectedCached !== undefined) {
      return {
        ...token,
        tokenAccounting: {
          completeness: "estimated" as const,
          method: "opaque-store-total" as const,
          bootstrapDeliveredKtok,
          storeObservedKtokUncached: token.ktokInjectedUncached,
          storeObservedKtokCached: token.ktokInjectedCached,
          note: "Store totals could not isolate bootstrap traces; U retains the store total so later pulls are not discarded."
        }
      };
    }
    return {
      ...token,
      tokenAccounting: {
        completeness: "estimated" as const,
        method: "bootstrap-only" as const,
        bootstrapDeliveredKtok,
        note: "No store token total was available; bootstrap delivery is recorded but the scored token fields remain unknown."
      }
    };
  };
  if (options.tokenCounter) {
    return joinDeliveredBootstrap(await options.tokenCounter({ arm: assignment.arm, workspaceId, projectId: assignment.projectId, sessionRef: assignment.cellId, since, until }));
  }
  if (!options.tokenStore) return joinDeliveredBootstrap({ traceRefs: [] });
  // Correlation key is the per-cell project plus the host-stamped cell sessionRef. The
  // CLI bootstrap now opens the hub session with `--session <cellId>`, so stored context
  // traces can be joined exactly instead of by project/time-window only.
  return joinDeliveredBootstrap(await computeL2TokenAccounting({
    store: options.tokenStore,
    arm: assignment.arm,
    workspaceId,
    projectId: assignment.projectId,
    sessionRef: assignment.cellId,
    since,
    until
  }));
}
