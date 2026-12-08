/**
 * SystemEval micro-bench — frozen clock.
 *
 * Core context builders timestamp frames internally with `new Date()` and make
 * recency-sensitive retrieval decisions off the process wall clock (see
 * `packages/bench/src/runner.ts:89-95`). For a *deterministic* token/latency
 * proxy that runs both inside vitest AND as a plain `tsx` script (the fast inner
 * loop), we freeze the global clock for the duration of a synchronous build —
 * no vitest fake timers required.
 *
 * This file is part of the frozen SystemEval harness: it is OUT of any
 * optimization lane's edit scope. A lane may never edit the bench that scores it.
 */

/**
 * The instant the micro-bench freezes to. Mirrors `createDemoDataset()`'s
 * internal `now` (`packages/core/src/fixtures.ts`) so fixture records read as
 * "fresh" — a stable, generous baseline for inclusion decisions. If the demo
 * dataset's `now` ever changes, the absolute token numbers shift (and the pinned
 * token test fails loudly), but determinism is preserved.
 */
export const MICRO_FROZEN_NOW = "2026-05-17T12:00:00.000Z";

/**
 * Run `fn` with `Date.now()` and the no-arg `new Date()` frozen to `isoOrMs`.
 * `new Date(x)` with explicit args is untouched. Synchronous only — restores the
 * real clock in `finally`. Safe to nest is NOT supported (single level).
 */
export function withFrozenClock<T>(isoOrMs: string | number, fn: () => T): T {
  const RealDate = globalThis.Date;
  const fixedMs = typeof isoOrMs === "number" ? isoOrMs : new RealDate(isoOrMs).getTime();
  class FrozenDate extends RealDate {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    constructor(...args: any[]) {
      if (args.length === 0) {
        super(fixedMs);
      } else {
        // Preserve EXACT arity — padding omitted args with `undefined` would turn
        // `new Date(year, month)` into an Invalid Date. Reflect.construct forwards
        // the real arg list verbatim to the genuine Date constructor.
        return Reflect.construct(RealDate, args, FrozenDate) as FrozenDate;
      }
    }
    static now(): number {
      return fixedMs;
    }
  }
  globalThis.Date = FrozenDate as unknown as DateConstructor;
  try {
    return fn();
  } finally {
    globalThis.Date = RealDate;
  }
}
