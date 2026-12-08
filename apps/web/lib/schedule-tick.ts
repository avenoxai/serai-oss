// skills.continuous-learning.v1 D8 — the schedule ticker.
//
// Workflow schedules had NO server-side driver: materialization only ever ran when a human typed
// `hub schedules-due` / `schedules-run-now`, so "scheduled" gardener passes were decorative (one
// manual receipt ever, zero scheduled ones). This module is the boring fix: the web runtime — the
// one long-lived Serai process — ticks due schedules on an interval.
//
// Deliberately dogfood-scoped: hydration is workspace-scoped by design (`refresh` resolves ONE
// workspace), so the ticker serves an EXPLICIT workspace allowlist (`SERAI_SCHEDULE_TICK_WORKSPACES`)
// rather than pretending to be a multi-tenant scheduler. Product-wide fan-out is a defaults-flip
// follow-up per the ADR; an unset allowlist means the ticker is fully dormant.
//
// Safety posture: every tick builds a fresh store (same accessor shape as request handlers), fires
// each due schedule under the schedule's own actor/surface through the atomic claim path
// (double-ticks are claim-safe), isolates per-schedule errors, and flushes the persist queue.
// Nothing here throws to the caller.
//
// Discovery depends on the backend core actually selected (`createRuntimeStore` precedence), read
// off the unhydrated runtime store's `capabilities.backendKind`:
//   - Supabase: idle ticks read ONLY bounded schedule headers (lib/schedule-due.ts) through the
//     process-shared service-role client. Only targets with due candidates pay the full
//     preparation: gardener/janitor/metrics materialization needs complete facets. Candidate
//     headers never confer authority; fresh hydrated rows and the atomic claim do.
//   - Every other backend (SQLite, JSONL, in-memory): the original discovery — phase 1, then the
//     store's own snapshot. Their schedules do not live in Supabase, so a header query there would
//     answer for the wrong database, even when Supabase env is also present.
// If header discovery fails, the tick falls back to that same original path.
//
// The original path is TWO-PHASE, and the split is load-bearing. A tick used to pay a FULL
// workspace refresh before it could even ask whether anything was due — ~70 facet selects on
// every interval and, because the boot kickoff fires 30s after start, on every container boot
// (measured live 2026-07-27 against max_connections=60: store.hydrate at 32s/135s/68s/44s in the
// two minutes after a deploy). Phase 1 hydrates ONLY executionControl (the facet holding
// workflow_schedules) to decide. Phase 2 keeps the original invariant intact: once something IS
// due, materialization runs against a full refresh — narrow sections there invite silent
// empty-facet passes. If that deepening fails we run NOTHING rather than materialize against a
// partial snapshot.
//
// Note for whoever tunes the boot kickoff: the compose healthcheck probes /api/ready with
// start_period 30s / interval 30s / retries 5, so a full hydration on the boot path can burn
// most of that budget. Header discovery (or phase 1 on the fallback path) keeps the common boot
// cheap; a boot that genuinely has overdue rows still pays phase 2 and still overlaps those probes.
import {
  compareIsoInstants,
  hasSupabaseRuntimeEnv,
  isoInstantAtOrBefore,
  parseIsoInstant,
  runWorkflowScheduleNowViaStore,
  SYSTEM_MAINTENANCE_ACTOR_ENV,
  type SupabaseRefreshSectionName,
  type WorkflowSchedule
} from "@serai/core";
import type { SupabaseClient } from "@supabase/supabase-js";
import { readDueScheduleHeaders, usesScheduleDueHeaders, warnScheduleDueFallback } from "./schedule-due";
import { flushRuntimeStore, getRuntimeStore } from "./runtime-store";
import { describeServerError, logServerWarning } from "./server-log";

export interface ScheduleTickTarget {
  workspaceId: string;
  /**
   * Required for project-scoped schedules: supabase hydration keeps only `project_id is null`
   * rows when no projectId is passed (`projectScopedRows`), so a workspace-only target sees
   * exclusively GLOBAL-scope schedules. Allowlist entries use `workspaceId:projectId` to tick a
   * project lane; a bare `workspaceId` ticks global-scope schedules only.
   */
  projectId?: string;
}

export interface ScheduleTickConfig {
  enabled: boolean;
  targets: ScheduleTickTarget[];
  intervalMs: number;
  /**
   * Host-trusted system-maintenance actor id, read from `SERAI_SYSTEM_MAINTENANCE_ACTOR_ID`.
   *
   * This is the ONLY place the value is read: core never touches `process.env`, so a scheduled
   * janitor can only reach the SQL-global lifecycle steps if this host names an actor AND the
   * schedule row itself belongs to that actor (the ticker fires each schedule as its own
   * `actorId`, which is exactly the identity the janitor's authority check compares against).
   * Unset -> every janitor schedule keeps running under refusing tenant-lifecycle authority.
   */
  systemMaintenanceActorId?: string;
  reason?: string;
}

const DEFAULT_TICK_INTERVAL_MS = 5 * 60 * 1000;
const MIN_TICK_INTERVAL_MS = 15 * 1000;
const MAX_TICK_INTERVAL_MS = 2 ** 31 - 1;

export function resolveScheduleTickConfig(env: Record<string, string | undefined> = process.env): ScheduleTickConfig {
  const disabled = (reason: string): ScheduleTickConfig => ({ enabled: false, targets: [], intervalMs: 0, reason });
  if (env.NODE_ENV === "test" || env.VITEST) return disabled("test mode");
  if (env.SERAI_RUNTIME_MODE === "demo" || env.SERAI_FORCE_DEMO === "1" || env.VEGRUN_FORCE_DEMO === "1") return disabled("demo mode");
  const rawInterval = env.SERAI_SCHEDULE_TICK_MS?.trim();
  if (rawInterval === "0") return disabled("SERAI_SCHEDULE_TICK_MS=0");
  const targets = (env.SERAI_SCHEDULE_TICK_WORKSPACES ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item): ScheduleTickTarget => {
      const [workspaceId, projectId] = item.split(":").map((part) => part.trim());
      return projectId ? { workspaceId: workspaceId ?? "", projectId } : { workspaceId: workspaceId ?? "" };
    })
    .filter((target) => Boolean(target.workspaceId));
  if (targets.length === 0) return disabled("no SERAI_SCHEDULE_TICK_WORKSPACES configured");
  if (!hasSupabaseRuntimeEnv(env as NodeJS.ProcessEnv)) return disabled("no supabase runtime env");
  const parsed = rawInterval ? Number(rawInterval) : DEFAULT_TICK_INTERVAL_MS;
  const intervalMs = Number.isFinite(parsed) && parsed >= MIN_TICK_INTERVAL_MS && parsed <= MAX_TICK_INTERVAL_MS
    ? Math.floor(parsed) : DEFAULT_TICK_INTERVAL_MS;
  // Empty/whitespace is indistinguishable from unset here on purpose: a blank env var must not
  // become an actor id, and an actor id that fails to match a schedule row simply never elevates.
  const systemMaintenanceActorId = env[SYSTEM_MAINTENANCE_ACTOR_ENV]?.trim() || undefined;
  return { enabled: true, targets, intervalMs, systemMaintenanceActorId };
}

type TickStore = ReturnType<typeof getRuntimeStore> & {
  // `options` stays `never` so this member remains assignable from both the legacy loose extras
  // shape and the SupabaseRefreshOptions-typed extras (contravariant parameter). The sectioned
  // phase-1 call therefore goes through `refreshWorkspace` below, which narrows at the call site
  // instead of widening this intersection.
  refresh?: (input: { workspaceId?: string; projectId?: string }, options?: never) => Promise<unknown>;
};

/**
 * The one facet holding workflow_schedules (`refresh.ts:515` reads the table under
 * "executionControl"). Retained for fallback when header discovery fails.
 */
export const DUE_CHECK_SECTIONS: readonly SupabaseRefreshSectionName[] = ["executionControl"];

type RefreshWorkspaceInput = { workspaceId?: string; projectId?: string };

/**
 * Refresh a target's workspace, optionally limited to `sections`. The cast is contained here:
 * TickStore keeps `options?: never` for assignability (see above), so the sectioned call needs a
 * local narrowing rather than a wider member type. Stores without `refresh` (in-memory/demo) are
 * already fully populated and no-op.
 */
export async function refreshWorkspace(
  store: TickStore,
  target: ScheduleTickTarget,
  sections?: readonly SupabaseRefreshSectionName[]
): Promise<void> {
  if (typeof store.refresh !== "function") return;
  const input: RefreshWorkspaceInput = { workspaceId: target.workspaceId, projectId: target.projectId };
  if (!sections) {
    await store.refresh(input);
    return;
  }
  const sectioned = store.refresh as unknown as (
    this: TickStore,
    input: RefreshWorkspaceInput,
    options: { sections: SupabaseRefreshSectionName[] }
  ) => Promise<unknown>;
  // Invoke as a METHOD. Detaching `store.refresh` into a local and calling it lost `this`, and
  // SupabaseHubStore.refresh reads `this.freshness` first — so on the live hub every phase-1
  // due-check threw "Cannot read properties of undefined (reading 'freshness')" and no schedule
  // (gardener, janitor) ever ran from the ticker (prod log, 2026-08-27).
  await sectioned.call(store, input, { sections: [...sections] });
}

export interface ScheduleTickResult {
  ranScheduleIds: string[];
  skippedScheduleIds: string[];
  errors: { scheduleId?: string; workspaceId: string; message: string }[];
  overlapped: boolean;
}

export interface RunScheduleTickInput {
  targets: ScheduleTickTarget[];
  now?: string;
  /**
   * Test seam: the client header discovery queries (a recorder over a real supabase-js client).
   * Default: the process-shared runtime client. It never decides WHETHER headers are queried:
   * without `storeForTarget` only a Supabase-backed runtime store is. With `storeForTarget`, the
   * injected fixture store stands in for a Supabase runtime and this client for its database.
   */
  dueClient?: Pick<SupabaseClient, "from">;
  /**
   * Test seam: store per target, hydrated only enough to answer "is anything due?". Discovery
   * then reads its snapshot (or, with `dueClient`, the injected headers). Default: the unhydrated
   * runtime store, whose selected backend picks header discovery or phase-1 hydration.
   */
  storeForTarget?: (target: ScheduleTickTarget) => Promise<TickStore>;
  /**
   * Test seam: deepen to a full workspace refresh, called only when a target actually has due
   * schedules. Default is the full `refresh()` the tick used to pay unconditionally.
   */
  hydrateForRun?: (store: TickStore, target: ScheduleTickTarget) => Promise<void>;
  /**
   * Host-trusted system-maintenance actor id (see {@link ScheduleTickConfig.systemMaintenanceActorId}).
   * Forwarded verbatim to every schedule fire; the scheduler decides whether it elevates anything.
   */
  trustedSystemMaintenanceActorId?: string;
}

async function prepareDueCheck(store: TickStore, target: ScheduleTickTarget): Promise<void> {
  // Phase 1: the cheap due-check hydration. The projectId matters even here — without it,
  // hydration keeps only global-scope rows (projectScopedRows) and project-scoped schedules
  // would never look due. Stores without `refresh` (SQLite/in-memory) no-op.
  await refreshWorkspace(store, target, DUE_CHECK_SECTIONS);
}

type HeaderDiscovery = { kind: "idle" } | { kind: "candidates"; ids: Set<string> } | { kind: "fallback" };

/** Header discovery never throws: a failure is logged (rate-limited) and becomes the fallback. */
async function discoverDueHeaders(
  target: ScheduleTickTarget,
  now: string,
  client: Pick<SupabaseClient, "from"> | undefined
): Promise<HeaderDiscovery> {
  try {
    const headers = await readDueScheduleHeaders(target, now, client);
    return headers.length === 0
      ? { kind: "idle" }
      : { kind: "candidates", ids: new Set(headers.map((header) => header.id)) };
  } catch (error) {
    warnScheduleDueFallback(target, error);
    return { kind: "fallback" };
  }
}

async function defaultHydrateForRun(store: TickStore, target: ScheduleTickTarget): Promise<void> {
  // Phase 2: full refresh before materialization, for the reason the header gives.
  await refreshWorkspace(store, target);
}

function dueSchedules(store: TickStore, target: ScheduleTickTarget, now: string): WorkflowSchedule[] {
  return (store.snapshot().workflowSchedules ?? [])
    .filter((schedule) => schedule.workspaceId === target.workspaceId)
    .filter((schedule) => !schedule.projectId || schedule.projectId === target.projectId)
    .filter((schedule) => schedule.status === "active")
    // nextRunAt is stored as supplied, so a row written before it was validated can carry an offset
    // ("+03:00"). Select and order by the instant: a string compare would tick such a row early or late
    // by its offset. A value that is not a strict instant keeps the string compare it always had.
    .filter((schedule) => isoInstantAtOrBefore(schedule.nextRunAt, now))
    .sort((left, right) => compareIsoInstants(left.nextRunAt, right.nextRunAt));
}

let tickInFlight = false;

/** One tick: fire every due active schedule in the configured workspaces. Never throws. */
export async function runScheduleTickOnce(input: RunScheduleTickInput): Promise<ScheduleTickResult> {
  const result: ScheduleTickResult = { ranScheduleIds: [], skippedScheduleIds: [], errors: [], overlapped: false };
  if (tickInFlight) {
    result.overlapped = true;
    return result;
  }
  tickInFlight = true;
  try {
    const now = input.now ?? new Date().toISOString();
    const clock = parseIsoInstant(now);
    if (clock === null) {
      for (const target of input.targets) result.errors.push({
        workspaceId: target.workspaceId,
        message: "Schedule tick clock must be a strict ISO-8601 instant."
      });
      return result;
    }
    const tickStartedAt = performance.now();
    const hydrateForRun = input.hydrateForRun ?? defaultHydrateForRun;
    for (const target of input.targets) {
      const workspaceId = target.workspaceId;
      let candidateIds: Set<string> | undefined;
      let store: TickStore;
      try {
        if (input.storeForTarget) {
          // Fixture seam. Header discovery runs only when a test injects the client standing in
          // for a Supabase runtime; otherwise discovery reads the fixture store's snapshot.
          if (input.dueClient) {
            const discovery = await discoverDueHeaders(target, now, input.dueClient);
            if (discovery.kind === "idle") continue;
            if (discovery.kind === "candidates") candidateIds = discovery.ids;
          }
          store = await input.storeForTarget(target);
        } else {
          // Construction only, no reads yet. The store core selected decides discovery.
          store = getRuntimeStore() as TickStore;
          if (usesScheduleDueHeaders(store)) {
            const discovery = await discoverDueHeaders(target, now, input.dueClient);
            // Idle: nothing was read into or written through this store, so nothing to flush.
            if (discovery.kind === "idle") continue;
            if (discovery.kind === "candidates") candidateIds = discovery.ids;
          }
          // Not Supabase-backed, or header discovery failed: the original phase-1 path.
          if (!candidateIds) await prepareDueCheck(store, target);
        }
      } catch (error) {
        result.errors.push({ workspaceId, message: error instanceof Error ? error.message : String(error) });
        continue;
      }

      // Nothing due -> the full hydration is never paid. This is the whole point of the split:
      // it is the answer on the overwhelming majority of ticks.
      let readyToRun = candidateIds ? candidateIds.size > 0 : dueSchedules(store, target, now).length > 0;
      if (readyToRun) {
        try {
          await hydrateForRun(store, target);
        } catch (error) {
          // Deepening failed: materializing against the narrow phase-1 snapshot would be exactly
          // the silent empty-facet pass the full refresh exists to prevent, so run nothing and
          // let the next tick retry. Still falls through to the flush below.
          readyToRun = false;
          result.errors.push({
            workspaceId,
            message: `hydrate: ${error instanceof Error ? error.message : String(error)}`
          });
        }
      }

      for (const schedule of readyToRun ? dueSchedules(store, target, now) : []) {
        if (candidateIds && !candidateIds.has(schedule.id)) continue;
        try {
          const run = await runWorkflowScheduleNowViaStore(store, {
            workspaceId: schedule.workspaceId,
            projectId: schedule.projectId,
            // The schedule's OWN actor, not the ticker's. This is the identity the janitor
            // authority check compares against the host-trusted actor id below.
            actorId: schedule.actorId,
            surface: schedule.surface,
            trustedSystemMaintenanceActorId: input.trustedSystemMaintenanceActorId,
            scheduleId: schedule.id,
            dueAt: schedule.nextRunAt,
            // Discovery's cutoff stays fixed; refresh and earlier schedules must not age
            // this schedule's newly acquired lease before it has even started.
            now: new Date(clock.epochMs + Math.max(0, performance.now() - tickStartedAt)).toISOString()
          });
          if (run.skipped) result.skippedScheduleIds.push(schedule.id);
          else result.ranScheduleIds.push(schedule.id);
        } catch (error) {
          result.errors.push({
            scheduleId: schedule.id,
            workspaceId,
            message: error instanceof Error ? error.message : String(error)
          });
        }
      }
      try {
        await flushRuntimeStore(store);
      } catch (error) {
        result.errors.push({ workspaceId, message: `flush: ${error instanceof Error ? error.message : String(error)}` });
      }
    }
    return result;
  } finally {
    tickInFlight = false;
  }
}

/** Start the interval ticker. Returns a stop function. Idempotent per process via the caller. */
export function startScheduleTicker(config: ScheduleTickConfig, deps: { runOnce?: typeof runScheduleTickOnce } = {}): () => void {
  if (!config.enabled || !Number.isInteger(config.intervalMs) || config.intervalMs < 1 || config.intervalMs > MAX_TICK_INTERVAL_MS) return () => {};
  const runOnce = deps.runOnce ?? runScheduleTickOnce;
  const tick = async (): Promise<void> => {
    try {
      const result = await runOnce({
        targets: config.targets,
        trustedSystemMaintenanceActorId: config.systemMaintenanceActorId
      });
      if (result.ranScheduleIds.length || result.errors.length) {
        console.log(
          `[serai] schedule tick: ran=${result.ranScheduleIds.length} skipped=${result.skippedScheduleIds.length} errors=${result.errors.length}` +
          // The first error is backend text: redacted and capped like every other server log line.
          (result.errors.length ? ` first=${describeServerError(result.errors[0]?.message).message}` : "")
        );
      }
    } catch (error) {
      // runScheduleTickOnce never throws by contract; this is belt-and-braces for the interval.
      logServerWarning("[serai] schedule tick failed", error);
    }
  };
  const timer = setInterval(() => { void tick(); }, config.intervalMs);
  (timer as unknown as { unref?: () => void }).unref?.();
  // First tick shortly after boot so a restart doesn't wait a full interval to catch overdue rows.
  const kickoff = setTimeout(() => { void tick(); }, Math.min(config.intervalMs, 30_000));
  (kickoff as unknown as { unref?: () => void }).unref?.();
  console.log(`[serai] schedule ticker armed: every ${Math.round(config.intervalMs / 1000)}s for ${config.targets.length} target(s)`);
  return () => {
    clearInterval(timer);
    clearTimeout(kickoff);
  };
}
