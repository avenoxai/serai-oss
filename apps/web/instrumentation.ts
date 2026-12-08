// Next.js instrumentation hook — runs once per server-process start. Home of the schedule ticker
// (skills.continuous-learning.v1 D8): the web runtime is Serai's only long-lived process, so it
// drives due workflow schedules (gardener passes included) for the configured dogfood workspaces.
// Everything is env-gated; with no SERAI_SCHEDULE_TICK_WORKSPACES the register is a no-op.
//
// The NEXT_RUNTIME check MUST be the exact `if (...) { await import(...) }` form: Next compiles
// this file for the edge runtime too (middleware exists), and webpack only drops the dynamic
// import from the edge pass when it can constant-fold the surrounding if-block (NEXT_RUNTIME is a
// per-pass DefinePlugin constant). An early-return guard is NOT folded — the edge pass then traces
// `@serai/core` → tool-executors → MCP stdio client → cross-spawn → node builtins and the build
// fails with "Can't resolve 'child_process'".
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { resolveScheduleTickConfig, startScheduleTicker } = await import("./lib/schedule-tick");
    const config = resolveScheduleTickConfig(process.env);
    // Replace only after the awaited import: concurrent registrations must observe and stop
    // the ticker armed by the previous continuation, including when configuration disables it.
    const tickerGlobals = globalThis as typeof globalThis & { __seraiScheduleTickerStop?: () => void };
    tickerGlobals.__seraiScheduleTickerStop?.();
    delete tickerGlobals.__seraiScheduleTickerStop;
    if (!config.enabled) {
      if (config.reason && config.reason !== "test mode") {
        console.log(`[serai] schedule ticker disabled: ${config.reason}`);
      }
      return;
    }
    tickerGlobals.__seraiScheduleTickerStop = startScheduleTicker(config);
  }
}
