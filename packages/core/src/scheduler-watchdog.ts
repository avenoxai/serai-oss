import type { WorkflowSchedule } from "./types.js";

/**
 * Leaf module (type-only imports): ops status reads the cadence watchdog, and through this leaf it
 * no longer links the scheduler to do so. Neither ops status nor this module is on the slim hook
 * graph today; the leaf keeps it that way if a hook path ever reads ops status.
 */
export const SCHEDULE_WATCHDOG_MISSED_TICKS = 3;

export interface ScheduleWatchdogState {
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  cadenceMs: number | null;
  missedTicks: number | null;
  overdue: boolean;
}

function hasPositiveInterval(intervalMinutes?: number): boolean {
  return typeof intervalMinutes === "number" && Number.isFinite(intervalMinutes) && intervalMinutes > 0;
}

function metadataIso(schedule: WorkflowSchedule, key: string): string | null {
  const value = schedule.metadata?.[key];
  return typeof value === "string" && Number.isFinite(Date.parse(value))
    ? new Date(value).toISOString()
    : null;
}

/** Derives a cadence watchdog from durable schedule metadata; the third missed tick is overdue. */
export function readScheduleWatchdogState(schedule: WorkflowSchedule, now = new Date().toISOString()): ScheduleWatchdogState {
  const nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs)) throw new Error(`Scheduler watchdog now must be an ISO timestamp; got ${now}.`);
  const lastAttemptAt = metadataIso(schedule, "schedulerLastAttemptAt") ?? schedule.lastRunAt ?? null;
  const lastSuccessAt = metadataIso(schedule, "schedulerLastSuccessAt") ?? schedule.lastRunAt ?? null;
  if (!hasPositiveInterval(schedule.intervalMinutes)) {
    return { lastAttemptAt, lastSuccessAt, cadenceMs: null, missedTicks: null, overdue: false };
  }

  const cadenceMs = schedule.intervalMinutes! * 60_000;
  const successMs = lastSuccessAt ? Date.parse(lastSuccessAt) : Number.NaN;
  const nextRunMs = Date.parse(schedule.nextRunAt);
  const missedTicks = Number.isFinite(successMs)
    ? Math.max(0, Math.floor((nowMs - successMs) / cadenceMs))
    : Number.isFinite(nextRunMs) && nowMs >= nextRunMs
      ? Math.floor((nowMs - nextRunMs) / cadenceMs) + 1
      : 0;
  return {
    lastAttemptAt,
    lastSuccessAt,
    cadenceMs,
    missedTicks,
    overdue: missedTicks >= SCHEDULE_WATCHDOG_MISSED_TICKS
  };
}
