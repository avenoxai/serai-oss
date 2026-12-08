import { vi } from "vitest";

/**
 * Per-file test/hook ceiling for CLI suites that spawn a real child process.
 *
 * The package default stays at 30s (`apps/cli/vitest.config.ts`) on purpose: for a pure
 * in-process unit suite, 30s IS a hang, and raising the default everywhere would hide it.
 * The spawn suites are different in kind — a bare spawned `hub` costs ~2.5s on this box under
 * lane load, so a case that makes four or five governed calls is past 30s on arithmetic alone,
 * with no bug anywhere. Every red in the 2026-09 waves for these suites was that timeout, never
 * an assertion (CLI-TIMEOUT, backlog line 198).
 *
 * Raising the file ceiling does not blind the suite to a real hang: the hang detector for these
 * suites is the per-child SIGKILL watchdog (`RUN_HUB_TIMEOUT_MS` in `cli-subprocess-helpers`),
 * which fires well below this number and reports the child's own output. This ceiling only
 * bounds the sum of several healthy children.
 */
export const SPAWN_SUITE_TIMEOUT_MS = 120_000;

/**
 * Per-CHILD SIGKILL watchdog for the same suites — the real hang detector.
 *
 * It used to sit at 25s in four hand-copied constants, chosen to stay under the old 30s file
 * ceiling so a wedged child reported its own stdout/stderr instead of a bare vitest timeout.
 * That coupling is gone now that the file ceiling is {@link SPAWN_SUITE_TIMEOUT_MS}, and 25s is
 * measurably too tight for a HEALTHY child on a loaded box: on 2026-09-22, with two other fleets
 * running, a single `hub task ask --wait` blew the 25s watchdog while the same suite's other
 * children finished in 10–36s.
 *
 * 60s keeps the watchdog first (it fires at half the file ceiling, leaving room for the error to
 * be reported and for a multi-spawn case to still be attributed to the child that hung) while
 * clearing the observed healthy-child band by a wide margin.
 */
export const SPAWN_CHILD_WATCHDOG_MS = 60_000;

/**
 * Opt the CURRENT test file into {@link SPAWN_SUITE_TIMEOUT_MS}. `vi.setConfig` is file-scoped,
 * so this never leaks into the unit suites. Call it at module scope, before any `describe`.
 */
export function useSpawnSuiteTimeouts(): void {
  vi.setConfig({ testTimeout: SPAWN_SUITE_TIMEOUT_MS, hookTimeout: SPAWN_SUITE_TIMEOUT_MS });
}
