/**
 * HUBREV-P4 hook diet: one wall-clock budget per installed hook event.
 *
 * Two layers use this table, and they are ordered on purpose:
 *
 * 1. `internalMs` is the in-process deadline both hook entrypoints race their work against
 *    (`hub-hook` and the full `hub` adapter, see `raceHookDeadline`). When it fires, the hook
 *    emits the degraded output its event's contract allows and exits: nothing for advisory
 *    context, the internal-error posture for binding PreToolUse (never an allow), deny for
 *    PermissionRequest, and a bootstrap-incomplete line for SessionStart.
 * 2. `harnessTimeoutSec` is the `timeout` written into the host's hook config
 *    (`CANONICAL_HOOKS`, Claude Code only — see `harness-canonical.ts` for why Codex is not
 *    written). It is the hard backstop for work the event loop cannot interrupt (a long
 *    synchronous ranking pass), and it is always larger than `internalMs`, so the in-process
 *    decision lands first whenever the event loop is free to deliver it.
 *
 * Budgets are sized from real installed-hook wall times, not in-process spans: Claude Code
 * transcripts for this repo, 2026-09-18..24 (n per event in parentheses) — SessionStart p50
 * 8.1 s / p95 20.2 s (36), UserPromptSubmit 10 of 18 killed at Claude's implicit 30 s default,
 * PreToolUse p50 0.8 s / p95 4.7 s / max 6.9 s (68), PostToolUse p50 3.8 s / p95 14.8 s (521),
 * Stop p50 0.4 s / p95 39.8 s (19). `hub doctor` publishes the same numbers against this table.
 *
 * The deadline counts from PROCESS START (`hookProcessElapsedMs`), the same clock the host's
 * timeout runs on, not from when the race is armed: module load, the launcher's freshness check
 * and oclif start-up all spend the same budget.
 *
 * A hook run that has started a governed side effect (auto-invoke's `hub invoke-tool`) is never
 * answered by the deadline: the auto-invoke wait is capped inside the armed deadline
 * (`capWaitToHookDeadline`), so its own envelope, with the exact idempotent retry, is the answer.
 * An "internal error; retry" while the governed call can still complete would invite running the
 * same governed action twice. That wait is still bounded: it ends `HOOK_DEFERRED_BACKSTOP_MARGIN_MS`
 * before the host timeout (`hookDeferredBackstopAtMs`), because a host kill discards whatever the
 * fire wrote, and a deadline that fires after the decision was emitted keeps that decision.
 *
 * This module is imported by the slim `hub-hook` bin, so it must stay dependency-free.
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Host hook event names exactly as the surfaces' config files key them. */
export type HookBudgetEvent =
  | "SessionStart"
  | "UserPromptSubmit"
  | "PreToolUse"
  | "PermissionRequest"
  | "PostToolUse"
  | "Stop"
  | "SessionEnd"
  | "PreCompact"
  | "PostCompact"
  | "SubagentStart"
  | "SubagentStop";

/**
 * What a hook that ran out of budget is allowed to emit.
 * - `fail-open`: advisory context; emit nothing and exit 0 so the host proceeds unchanged.
 * - `bootstrap-incomplete`: SessionStart; emit one line that says bootstrap did not complete,
 *   so the agent calls `hub session-start` itself (the session contract's documented fallback).
 * - `binding-posture`: PreToolUse; the existing internal-error decision (ask; a binding block on
 *   Codex, which has no inline ask), or diagnostic abstention under authenticated active YOLO.
 * - `fail-closed`: PermissionRequest; deny, the existing internal-error contract.
 */
export type HookTimeoutPolicy = "fail-open" | "bootstrap-incomplete" | "binding-posture" | "fail-closed";

export interface HookEventBudget {
  internalMs: number;
  /** Written as the Claude Code hook `timeout` (seconds). Always > internalMs / 1000. */
  harnessTimeoutSec: number;
  onTimeout: HookTimeoutPolicy;
  rationale: string;
}

export const HOOK_EVENT_BUDGETS: Readonly<Record<HookBudgetEvent, HookEventBudget>> = {
  SessionStart: {
    internalMs: 15_000,
    harnessTimeoutSec: 20,
    onTimeout: "bootstrap-incomplete",
    rationale: "Boot frame. Live 09-18..09-24: p50 8.1 s, 8 of 37 runs over 12 s, 3 over 15 s. A degraded boot hands the same work back to the agent, so the deadline sits at 15 s: it lets the fleet-load tail finish and still caps the 20-26 s outliers. A late boot degrades to a bootstrap-incomplete line, never a silent hang."
  },
  UserPromptSubmit: {
    internalMs: 8_000,
    harnessTimeoutSec: 15,
    onTimeout: "fail-open",
    rationale: "Blocks the user's prompt. Successful runs in this repo (timed from the prompt record to Serai's injected context, 09-17..24, n=508): p50 5.7 s, p75 9.5 s, 64% over 5 s, 30% over 8 s. A fired deadline drops the prompt's context AND its hook record (both come from the one evaluation), so 8 s fail-open trades 3 s of stall for keeping ~70% of prompt records; the 15 s host timeout replaces Claude's implicit 30 s kill."
  },
  PreToolUse: {
    internalMs: 20_000,
    harnessTimeoutSec: 60,
    onTimeout: "binding-posture",
    rationale: "Binding gate. Live 09-18..09-24: 3 of 112 runs took 10.7-11.6 s under fleet load, max 11.6 s. A deadline turns a correct answer into an internal-error ask, so it sits at 20 s, well past that tail, and stays binding unless authenticated active YOLO makes Serai advisory. The deadline counts from process start, but a slow launcher (tsx fallback, fleet load) still eats host time, and a host kill is the one outcome here that fails OPEN (the native permission flow), so the host timeout is 60 s: 40 s of headroom, and still 10x under Claude's old 600 s default."
  },
  PermissionRequest: {
    internalMs: 20_000,
    harnessTimeoutSec: 30,
    onTimeout: "fail-closed",
    rationale: "Codex native-approval intercept. Same budget as PreToolUse; a late answer is a deny, matching the existing internal-error contract."
  },
  PostToolUse: {
    internalMs: 10_000,
    harnessTimeoutSec: 20,
    onTimeout: "fail-open",
    rationale: "Fires after every governed tool call and only records/advises. Live p95 14.8 s; 10 s fail-open with a 20 s backstop bounds the per-call stall."
  },
  Stop: {
    internalMs: 50_000,
    harnessTimeoutSec: 60,
    onTimeout: "fail-open",
    rationale: "Turn closeout carries skill evidence, so it gets the widest budget (live p90 37.8 s, max 39.8 s in this repo). It ends a turn rather than blocking a prompt; 50 s leaves room for closeout evidence planning without crossing the 60 s host kill."
  },
  SessionEnd: {
    internalMs: 2_500,
    harnessTimeoutSec: 3,
    onTimeout: "fail-open",
    rationale: "Codex caps SessionEnd hooks at 3 s (default 1 s), so the in-process deadline sits under that cap."
  },
  PreCompact: {
    internalMs: 50_000,
    harnessTimeoutSec: 60,
    onTimeout: "fail-open",
    rationale: "Pre-compaction offload runs the same closeout as Stop, so it shares Stop's budget."
  },
  PostCompact: {
    internalMs: 8_000,
    harnessTimeoutSec: 15,
    onTimeout: "fail-open",
    rationale: "Restore note only; the same content also rides SessionStart source=compact."
  },
  SubagentStart: {
    internalMs: 8_000,
    harnessTimeoutSec: 15,
    onTimeout: "fail-open",
    rationale: "Audit-only lifecycle record for a subagent spawn."
  },
  SubagentStop: {
    internalMs: 8_000,
    harnessTimeoutSec: 15,
    onTimeout: "fail-open",
    rationale: "Audit-only lifecycle record for a subagent stop."
  }
};

/** The installed hook commands and the host event each one serves. */
const HOOK_BUDGET_EVENT_BY_COMMAND: Readonly<Record<string, HookBudgetEvent>> = {
  "session-start": "SessionStart",
  start: "SessionStart",
  "hook-start": "SessionStart",
  "hook-prompt": "UserPromptSubmit",
  "hook-pretool": "PreToolUse",
  "hook-permission-request": "PermissionRequest",
  "hook-posttool": "PostToolUse",
  "hook-stop": "Stop",
  "hook-session-end": "SessionEnd",
  "hook-precompact": "PreCompact",
  "hook-postcompact": "PostCompact",
  "hook-subagent-start": "SubagentStart",
  "hook-subagent-stop": "SubagentStop"
};

export function hookBudgetEventForCommand(command: string): HookBudgetEvent | undefined {
  return Object.prototype.hasOwnProperty.call(HOOK_BUDGET_EVENT_BY_COMMAND, command)
    ? HOOK_BUDGET_EVENT_BY_COMMAND[command]
    : undefined;
}

/** Operator/test override for every hook deadline, in milliseconds. */
export const HOOK_BUDGET_ENV = "SERAI_HOOK_BUDGET_MS";

/**
 * The in-process deadline for one hook event. `SERAI_HOOK_BUDGET_MS` overrides every event
 * with a positive integer; anything else (unset, blank, zero, negative, non-numeric) keeps the
 * table value, so a typo can never disable the deadline or make it unbounded.
 */
export function resolveHookBudgetMs(event: HookBudgetEvent, env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[HOOK_BUDGET_ENV]?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 1) return Math.floor(parsed);
  }
  return HOOK_EVENT_BUDGETS[event].internalMs;
}

/**
 * Epoch ms at which the hook's launcher process started, set by `bin/dev-hook.mjs` when it hands
 * the fire to a tsx child (source fallback), so the child's deadline still counts from the moment
 * the host spawned the hook.
 */
export const HOOK_STARTED_AT_ENV = "SERAI_HOOK_STARTED_AT";
/** A started-at older than this is foreign or stale (a leaked env var), never a hook launch. */
const HOOK_STARTED_AT_MAX_AGE_MS = 10 * 60_000;
/** The least time a deadline is ever armed for, so a slow start still gets a chance to answer. */
export const HOOK_DEADLINE_FLOOR_MS = 250;

/**
 * Milliseconds this hook has been running on the host's clock: the process age
 * (`performance.now()` counts from process start), or the launcher's age when a sane
 * `SERAI_HOOK_STARTED_AT` says an earlier process started the fire.
 */
export function hookProcessElapsedMs(
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
  processAgeMs: number = performance.now()
): number {
  const startedAt = Number(env[HOOK_STARTED_AT_ENV]);
  if (Number.isFinite(startedAt) && startedAt > 0) {
    const launcherAge = nowMs - startedAt;
    if (launcherAge >= 0 && launcherAge <= HOOK_STARTED_AT_MAX_AGE_MS) return Math.max(processAgeMs, launcherAge);
  }
  return Math.max(0, processAgeMs);
}

/**
 * `hookProcessElapsedMs` for a hook entrypoint, which then scrubs `SERAI_HOOK_STARTED_AT` from
 * `env`. The launcher's start time belongs to this one fire: left in `process.env`, every
 * descendant (an auto-invoked `hub invoke-tool`, the detached sync daemon) would inherit it and,
 * while it is under the age cap, count its own deadline from this hook's start.
 */
export function takeHookProcessElapsedMs(
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
  processAgeMs: number = performance.now()
): number {
  const elapsedMs = hookProcessElapsedMs(env, nowMs, processAgeMs);
  delete env[HOOK_STARTED_AT_ENV];
  return elapsedMs;
}

/** The deadline to arm now: the event budget minus what start-up already spent, floored. */
export function remainingHookBudgetMs(budgetMs: number, elapsedMs: number): number {
  return Math.max(HOOK_DEADLINE_FLOOR_MS, Math.floor(budgetMs - elapsedMs));
}

// --- Armed deadline and governed side effects (one hook fire per process) ------------------

let armedDeadlineAtMs: number | undefined;
let governedSideEffects = 0;

/** Record when this process's hook deadline fires; `capWaitToHookDeadline` reads it. */
export function armHookDeadline(deadlineMs: number, nowMs: number = Date.now()): void {
  armedDeadlineAtMs = nowMs + deadlineMs;
}

/** Milliseconds until the armed deadline, or `undefined` when no hook deadline is armed. */
export function armedHookDeadlineRemainingMs(nowMs: number = Date.now()): number | undefined {
  return armedDeadlineAtMs === undefined ? undefined : armedDeadlineAtMs - nowMs;
}

/** Room left between a capped governed wait and the deadline, for rendering and persisting. */
export const GOVERNED_WAIT_DEADLINE_MARGIN_MS = 2_000;
/** The shortest governed wait: a spawned `hub invoke-tool` gets at least this long to answer. */
export const GOVERNED_WAIT_FLOOR_MS = 1_000;

/**
 * Cap a governed wait (auto-invoke) so it gives up — and renders its own envelope — before the
 * armed hook deadline. Outside a hook fire (no deadline armed) the requested wait is unchanged.
 */
export function capWaitToHookDeadline(requestedMs: number, nowMs: number = Date.now()): number {
  const remaining = armedHookDeadlineRemainingMs(nowMs);
  if (remaining === undefined) return requestedMs;
  return Math.max(GOVERNED_WAIT_FLOOR_MS, Math.min(requestedMs, Math.floor(remaining - GOVERNED_WAIT_DEADLINE_MARGIN_MS)));
}

/**
 * Mark that this fire started a governed side effect. From here on the deadline never answers
 * for the fire: its result must carry that side effect's outcome. The mark is sticky on purpose,
 * because the outcome still has to be persisted and rendered after the side effect settles.
 */
export function markGovernedSideEffectStarted(): void {
  governedSideEffects += 1;
}

export function governedSideEffectStarted(): boolean {
  return governedSideEffects > 0;
}

/** Test seam: forget the armed deadline and any governed side effect. */
export function resetHookDeadlineStateForTests(): void {
  armedDeadlineAtMs = undefined;
  governedSideEffects = 0;
}

export type HookDeadlineResult<T> =
  | { kind: "done"; value: T }
  | { kind: "timeout"; budgetMs: number }
  /** A deferred fire (governed side effect in flight) was still running at the backstop. */
  | { kind: "deferred-timeout"; budgetMs: number };

/**
 * How long before the host's hook timeout a deferred fire stops waiting. A host kill discards
 * everything the fire already wrote (a written deny included), so the process must answer first.
 */
export const HOOK_DEFERRED_BACKSTOP_MARGIN_MS = 2_000;

/**
 * Epoch ms at which a deferred fire stops waiting for its work: the event's host timeout less
 * `HOOK_DEFERRED_BACKSTOP_MARGIN_MS`, counted from process start like the deadline itself.
 */
export function hookDeferredBackstopAtMs(event: HookBudgetEvent, elapsedMs: number, nowMs: number = Date.now()): number {
  const hostTimeoutMs = HOOK_EVENT_BUDGETS[event].harnessTimeoutSec * 1000;
  return nowMs + Math.max(0, Math.floor(hostTimeoutMs - HOOK_DEFERRED_BACKSTOP_MARGIN_MS - elapsedMs));
}

export interface HookDeadlineRaceOptions {
  /** Binding events keep the deadline (and backstop) timers ref'd; see `raceHookDeadline`. */
  holdProcess?: boolean;
  /**
   * Epoch ms at which a deferred wait gives up with `deferred-timeout` (`hookDeferredBackstopAtMs`).
   * Absent: the deferred wait is unbounded, and only the host timeout ends it.
   */
  backstopAtMs?: number;
  /**
   * True once the fire's decision reached stdout/stderr. A deadline that fires after that keeps the
   * emitted answer (`timeout`, settled as `keep-emitted`) instead of deferring to the governed side
   * effect, whose outcome that answer already carries.
   */
  emitted?: () => boolean;
  /** Called once when the deadline fires and defers to a governed side effect. */
  onDefer?: () => void;
}

/**
 * Race `work` against a `budgetMs` deadline on the event loop.
 *
 * - `holdProcess` (binding events) keeps the timer ref'd, so a fire parked on an unref'd handle
 *   still gets its degraded answer instead of Node exiting 0 with no output, which a host reads
 *   as "no objection". Advisory events keep it unref'd.
 * - When the deadline fires after this fire started a governed side effect, and the fire has not
 *   already emitted its decision, the race keeps waiting for `work`: the capped governed wait
 *   settles it. `backstopAtMs` bounds that wait below the host timeout (`deferred-timeout`).
 *
 * A rejection of `work` propagates; one that lands after the deadline is swallowed.
 */
export async function raceHookDeadline<T>(
  work: Promise<T>,
  budgetMs: number,
  options: HookDeadlineRaceOptions = {}
): Promise<HookDeadlineResult<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<HookDeadlineResult<T> | "defer">((resolve) => {
    timer = setTimeout(
      () => resolve(governedSideEffectStarted() && options.emitted?.() !== true ? "defer" : { kind: "timeout", budgetMs }),
      budgetMs
    );
    if (!options.holdProcess) timer.unref?.();
  });
  work.catch(() => undefined);
  try {
    const first = await Promise.race([work.then((value) => ({ kind: "done" as const, value })), deadline]);
    if (first !== "defer") return first;
    options.onDefer?.();
    return await awaitDeferredHookWork(work, budgetMs, options);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Wait for a deferred fire's `work`, bounded by `options.backstopAtMs` when it is set. On expiry
 * the result is `deferred-timeout`; with no backstop the wait is the unbounded `await work`.
 */
export async function awaitDeferredHookWork<T>(
  work: Promise<T>,
  budgetMs: number,
  options: Pick<HookDeadlineRaceOptions, "holdProcess" | "backstopAtMs"> = {},
  nowMs: number = Date.now()
): Promise<HookDeadlineResult<T>> {
  if (options.backstopAtMs === undefined) return { kind: "done", value: await work };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const backstop = new Promise<HookDeadlineResult<T>>((resolve) => {
    timer = setTimeout(() => resolve({ kind: "deferred-timeout", budgetMs }), Math.max(0, options.backstopAtMs! - nowMs));
    if (!options.holdProcess) timer.unref?.();
  });
  work.catch(() => undefined);
  try {
    return await Promise.race([work.then((value) => ({ kind: "done" as const, value })), backstop]);
  } finally {
    clearTimeout(timer);
  }
}

/** What a hook entrypoint does once the race settles. */
export type HookDeadlineSettlement =
  | { kind: "finished"; exitCode: number }
  | { kind: "keep-emitted"; exitCode: number }
  | { kind: "await-work" }
  | { kind: "render-deadline" };

/**
 * Shared by both entrypoints, and called synchronously right before any degraded write:
 *
 * - a decision already written to stdout is final — a deadline that fired during post-decision
 *   maintenance (mirror finalize, latency) keeps that answer and its exit code, nothing more;
 * - a fire that started a governed side effect (possibly in the microtasks between the timer
 *   and this call) is awaited, never answered for — the entrypoint waits through
 *   `awaitDeferredHookWork` and settles again;
 * - only a fire that emitted nothing and started nothing gets the degraded deadline output, and
 *   so does a deferred fire that emitted nothing by the backstop (`deferred-timeout`): the host
 *   kill that follows would fail a binding gate open and discard everything.
 *
 * Everything from this call to the entrypoint's `process.exit` must stay synchronous, so no
 * governed spawn can start after the check.
 */
export function settleHookDeadline(
  raced: HookDeadlineResult<number>,
  state: { emittedExitCode?: number },
  governedStarted: boolean = governedSideEffectStarted()
): HookDeadlineSettlement {
  if (raced.kind === "done") return { kind: "finished", exitCode: raced.value };
  if (state.emittedExitCode !== undefined) return { kind: "keep-emitted", exitCode: state.emittedExitCode };
  if (raced.kind === "timeout" && governedStarted) return { kind: "await-work" };
  return { kind: "render-deadline" };
}

/**
 * The second settlement of a fire that `settleHookDeadline` sent to `await-work`, once
 * `awaitDeferredHookWork` returns: the work's own exit code, the decision it already emitted, or
 * (backstop expired with nothing emitted) the degraded deadline answer. Never `await-work` again.
 */
export function settleDeferredHookWork(
  raced: HookDeadlineResult<number>,
  state: { emittedExitCode?: number }
): Exclude<HookDeadlineSettlement, { kind: "await-work" }> {
  if (raced.kind === "done") return { kind: "finished", exitCode: raced.value };
  if (state.emittedExitCode !== undefined) return { kind: "keep-emitted", exitCode: state.emittedExitCode };
  return { kind: "render-deadline" };
}

/** Binding events keep the process alive until their degraded answer is written. */
export function hookDeadlineHoldsProcess(event: HookBudgetEvent): boolean {
  const policy = HOOK_EVENT_BUDGETS[event].onTimeout;
  return policy === "binding-posture" || policy === "fail-closed";
}

/**
 * Local record of every in-process deadline that fired. A fail-open hook exits 0 with no
 * output, so the host's own transcript cannot tell it apart from a fast success; this ledger is
 * what lets `hub doctor` count degraded runs per event and turn the latency row red. It is
 * append-only, one small line per fired deadline (a rare event), and bounded: past
 * `HOOK_BUDGET_LEDGER_MAX_BYTES` it keeps its newest half.
 */
export const HOOK_BUDGET_LEDGER_REL = join(".serai", "hook-budget-exceeded.jsonl");
export const HOOK_BUDGET_LEDGER_MAX_BYTES = 256 * 1024;
export const LIFECYCLE_HYDRATION_FAILURE_LEDGER_REL = join(".serai", "lifecycle-hydration-failures.jsonl");
export const LIFECYCLE_HYDRATION_FAILURE_LEDGER_MAX_BYTES = 256 * 1024;

export interface HookBudgetExceededEntry {
  at: string;
  event: HookBudgetEvent;
  command: string;
  surface?: string;
  budgetMs: number;
  /** Store selected by the hook when the deadline fired. Absent on legacy entries. */
  storeMode?: "mirror" | "network";
  /** Most recently completed hook phase when the deadline fired. Absent on legacy entries. */
  lastPhase?: string;
  /**
   * The deadline fired while a governed side effect was in flight, so the fire ran past its budget
   * instead of degrading. Absent on an ordinary deadline hit.
   */
  deferred?: true;
}

export interface LifecycleHydrationFailureEntry {
  at: string;
  event: HookBudgetEvent;
  command?: string;
  surface?: string;
}

/**
 * Store mode an overrun entry carries for a constructed store. Same rule as the slim hook bin:
 * the mirror is `mirror`, the hosted runtime is the `network` fallback, and a recorded local
 * store (JSONL, SQLite), the demo runtime and the in-memory store carry no mode — they are
 * neither, and `hub doctor` must not count them as a cold mirror.
 */
export function hookOverrunStoreMode(backendKind: string | undefined): "mirror" | "network" | undefined {
  if (backendKind === "mirror") return "mirror";
  if (backendKind === "supabase") return "network";
  return undefined;
}

/** Optional diagnostics on a full-CLI hook overrun ledger line; the slim bin writes the same two fields. */
export function hookOverrunMetadata(
  storeMode: "mirror" | "network" | undefined,
  lastPhase: string | undefined
): Pick<HookBudgetExceededEntry, "storeMode" | "lastPhase"> {
  return {
    ...(storeMode ? { storeMode } : {}),
    ...(lastPhase ? { lastPhase } : {})
  };
}

export function hookBudgetLedgerPath(homeDir: string): string {
  return join(homeDir, HOOK_BUDGET_LEDGER_REL);
}

/** Best-effort: a ledger write must never change a hook's outcome. */
export function recordHookBudgetExceeded(homeDir: string, entry: HookBudgetExceededEntry): void {
  try {
    const path = hookBudgetLedgerPath(homeDir);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    appendFileSync(path, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
    if (statSync(path).size > HOOK_BUDGET_LEDGER_MAX_BYTES) {
      // Rotate through a temp file + rename: a concurrent reader sees the old or the new file,
      // never a truncated one.
      const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
      // Unique per rotation and created exclusively: a leftover from an earlier hook process that
      // had the same process id is never reopened and renamed over the ledger.
      const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
      try {
        writeFileSync(tmp, `${lines.slice(Math.floor(lines.length / 2)).join("\n")}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
        renameSync(tmp, path);
      } finally {
        // A no-op after a successful rename; otherwise it removes only this rotation's own file.
        rmSync(tmp, { force: true });
      }
    }
  } catch {
    // Telemetry exhaust: never surfaces into the hook decision.
  }
}

/** Entries at or after `sinceMs`; unreadable files and malformed lines read as absent. */
export function readHookBudgetExceeded(homeDir: string, sinceMs = 0): HookBudgetExceededEntry[] {
  let raw: string;
  try {
    raw = readFileSync(hookBudgetLedgerPath(homeDir), "utf8");
  } catch {
    return [];
  }
  const entries: HookBudgetExceededEntry[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as Partial<HookBudgetExceededEntry>;
      if (typeof parsed.at !== "string" || typeof parsed.event !== "string" || !Object.prototype.hasOwnProperty.call(HOOK_EVENT_BUDGETS, parsed.event)) continue;
      const atMs = Date.parse(parsed.at);
      if (!Number.isFinite(atMs) || atMs < sinceMs) continue;
      entries.push({
        at: parsed.at,
        event: parsed.event as HookBudgetEvent,
        command: typeof parsed.command === "string" ? parsed.command : "",
        ...(typeof parsed.surface === "string" ? { surface: parsed.surface } : {}),
        budgetMs: typeof parsed.budgetMs === "number" ? parsed.budgetMs : HOOK_EVENT_BUDGETS[parsed.event as HookBudgetEvent].internalMs,
        ...(parsed.storeMode === "mirror" || parsed.storeMode === "network" ? { storeMode: parsed.storeMode } : {}),
        ...(typeof parsed.lastPhase === "string" && parsed.lastPhase.length > 0 && parsed.lastPhase.length <= 64 && /^[a-z][a-z0-9.-]*$/.test(parsed.lastPhase)
          ? { lastPhase: parsed.lastPhase }
          : {}),
        ...(parsed.deferred === true ? { deferred: true as const } : {})
      });
    } catch {
      // A torn or foreign line is skipped, never fatal.
    }
  }
  return entries;
}

function lifecycleHydrationFailureLedgerPath(homeDir: string): string {
  return join(homeDir, LIFECYCLE_HYDRATION_FAILURE_LEDGER_REL);
}

/** Best-effort local telemetry for a lifecycle hook that had to continue without hydration. */
export function recordLifecycleHydrationFailure(homeDir: string, entry: LifecycleHydrationFailureEntry): void {
  try {
    const path = lifecycleHydrationFailureLedgerPath(homeDir);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    appendFileSync(path, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
    if (statSync(path).size > LIFECYCLE_HYDRATION_FAILURE_LEDGER_MAX_BYTES) {
      const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
      const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
      try {
        writeFileSync(tmp, `${lines.slice(Math.floor(lines.length / 2)).join("\n")}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
        renameSync(tmp, path);
      } finally {
        rmSync(tmp, { force: true });
      }
    }
  } catch {
    // Diagnostics exhaust: a lifecycle hook remains fail-open when telemetry cannot be written.
  }
}

/** Entries at or after `sinceMs`; malformed, foreign, and torn lines are ignored. */
export function readLifecycleHydrationFailures(homeDir: string, sinceMs = 0): LifecycleHydrationFailureEntry[] {
  let raw: string;
  try {
    raw = readFileSync(lifecycleHydrationFailureLedgerPath(homeDir), "utf8");
  } catch {
    return [];
  }
  const entries: LifecycleHydrationFailureEntry[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as Partial<LifecycleHydrationFailureEntry>;
      if (typeof parsed.at !== "string" || typeof parsed.event !== "string" || !Object.prototype.hasOwnProperty.call(HOOK_EVENT_BUDGETS, parsed.event)) continue;
      const atMs = Date.parse(parsed.at);
      if (!Number.isFinite(atMs) || atMs < sinceMs) continue;
      entries.push({
        at: parsed.at,
        event: parsed.event as HookBudgetEvent,
        ...(typeof parsed.command === "string" ? { command: parsed.command } : {}),
        ...(typeof parsed.surface === "string" ? { surface: parsed.surface } : {})
      });
    } catch {
      // A torn or foreign line is skipped, never fatal.
    }
  }
  return entries;
}
