/**
 * Holding the host still for suites that spawn a real `hub doctor` through their OWN spawn
 * wrapper. (`runHub` in `cli-subprocess-helpers` pins the same process table inline; this module
 * exists because importing that helper is not free — it opts the importing file into the
 * spawn-suite ceiling and into the watchdog rules of `spawn-suite-timeouts.test.ts`. This one has
 * no side effects and no imports.)
 */

/**
 * The host inputs a spawned `hub doctor` reads besides its fixture. Spread it after the
 * inherited env and before the per-case env, so a case can still supply its own rows or markers.
 *
 * - `SERAI_DOCTOR_PROCESS_TABLE` is the census test hook. Without it doctor runs `ps`, and any
 *   live `hub mcp serve` that started before this checkout's `apps/mcp-server/src` was last
 *   written is a `mcp-process-predates-source` restart reason, which turns the connect-state
 *   verdict into `restart`. An operator's MCP client is exactly such a process, so the verdict
 *   used to depend on what else was running on the machine.
 * - The host markers are what a Claude Code session, a Codex lane or a wired MCP client export
 *   into every child; they move the default surface and the session carrier.
 */
export const HERMETIC_DOCTOR_SPAWN_ENV = {
  CLAUDECODE: "",
  CLAUDE_CODE_ENTRYPOINT: "",
  CLAUDE_CODE_SESSION_ID: "",
  CODEX_THREAD_ID: "",
  CODEX_SESSION_ID: "",
  SERAI_INVOKING_SURFACE: "",
  SERAI_MCP_SURFACE: "",
  SERAI_RUNTIME_MEDIUM: "",
  SERAI_DOCTOR_PROCESS_TABLE: "[]",
  // No host readings: the verdict must not follow the swap state of the machine running the suite.
  SERAI_DOCTOR_HOST_RESOURCES: "{}"
} as const;

/** Older than any file in a checkout, so the row predates the source whatever its mtime is. */
const FIFTY_YEARS_MS = 50 * 365 * 24 * 60 * 60 * 1000;

/**
 * A process table holding one MCP server older than any source file can be: the value a case
 * passes as `SERAI_DOCTOR_PROCESS_TABLE` to show that a doctor verdict follows the table.
 */
export const STALE_MCP_SERVER_PROCESS_TABLE = JSON.stringify([
  { pid: 4242, ppid: 1, pgid: 4242, elapsedMs: FIFTY_YEARS_MS, command: "node /usr/local/bin/hub mcp serve" }
]);

/**
 * Message for an assertion that a doctor payload carries no restart reasons. A restart reason
 * outranks every later step of the connect state machine, so asserting the list first makes a
 * red name its cause instead of surfacing as an unexplained `restart` verdict.
 *
 * `mcp-dist-stale` is not ambient environment and cannot be pinned from a fixture: doctor judges
 * the MCP server build of the checkout the CLI itself runs from, so a checkout whose
 * `apps/mcp-server/dist` is absent or older than its `src` reports it for every home.
 */
export function doctorRestartReasonsHint(payload: {
  restartReasons?: unknown;
  runtime?: { mcp?: { launchMode?: unknown; distStale?: unknown; processes?: unknown } };
}): string {
  const mcp = payload.runtime?.mcp;
  const processes = Array.isArray(mcp?.processes) ? mcp.processes.length : "unknown";
  return [
    `doctor reported restart reasons ${JSON.stringify(payload.restartReasons)} for a fixture home that has nothing to restart`,
    `(mcp launchMode=${String(mcp?.launchMode)} distStale=${String(mcp?.distStale)} processes=${String(processes)}).`,
    "mcp-dist-stale: this checkout's apps/mcp-server/dist is absent or older than src — run `pnpm --filter @serai/mcp-server build`.",
    "mcp-process-predates-source: a process-table row reached the child; the spawn env must pin SERAI_DOCTOR_PROCESS_TABLE."
  ].join("\n");
}
