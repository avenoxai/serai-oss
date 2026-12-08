/**
 * `hub doctor --reap`: SIGTERM the orphan bench sync daemons the doctor census already detects.
 *
 * The census (`collectDoctorProcessCensus`) names bench run homes whose pidfile points at a live
 * process (`orphanBenchHomes`, status `live`) and sync daemons re-parented to init with no owner
 * (`unownedDetachedSyncDaemons`, `ppid === 1`). A daemon is signalled only when every independent
 * witness agrees at signal time: it is in both census lists under the same pid, the bench home's
 * pidfile still names that pid when re-read now, the process is still alive, and its command line
 * (read now) is a `sync-daemon` whose home is that bench home — the same ownership rule the bench
 * run-home reaper uses (`isOwnedBenchDaemonCommand`). Any disagreement, an unreadable command
 * line, or an error skips the candidate with a fixed reason. The signal is SIGTERM only: there is
 * no SIGKILL escalation and no directory is removed, so a daemon that ignores SIGTERM is left
 * running and reported again by the next census.
 */
export type DoctorReapSkipReason =
  | "not-live"
  | "not-detached"
  | "pidfile-changed"
  | "exited"
  | "argv-unreadable"
  | "argv-not-owned"
  | "signal-failed";

export interface DoctorReapResult {
  homeDir: string;
  pid?: number;
  outcome: "signalled" | "skipped";
  reason?: DoctorReapSkipReason;
}

export interface DoctorReapReport {
  signal: "SIGTERM";
  signalled: number;
  skipped: number;
  results: DoctorReapResult[];
}

export interface DoctorReapDeps {
  /** Fresh pidfile read for a bench home; `undefined` when absent or unreadable. */
  readPid(homeDir: string): number | undefined;
  isAlive(pid: number): boolean;
  /** Fresh command-line read; `undefined` when it cannot be read. */
  commandForPid(pid: number): string | undefined;
  isOwned(command: string, homeDir: string): boolean;
  signal(pid: number, signal: "SIGTERM"): void;
}

export interface DoctorReapCensus {
  orphanBenchHomes: ReadonlyArray<{ homeDir: string; pid?: number; status: "live" | "stale" }>;
  unownedDetachedSyncDaemons: ReadonlyArray<{ pid: number }>;
}

function safely<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

export function reapOrphanBenchDaemons(census: DoctorReapCensus, deps: DoctorReapDeps): DoctorReapReport {
  const detached = new Set(census.unownedDetachedSyncDaemons.map((daemon) => daemon.pid));
  const results: DoctorReapResult[] = census.orphanBenchHomes.map((home) => {
    const skip = (reason: DoctorReapSkipReason): DoctorReapResult => ({
      homeDir: home.homeDir,
      ...(home.pid ? { pid: home.pid } : {}),
      outcome: "skipped",
      reason
    });
    const pid = home.pid;
    if (home.status !== "live" || pid === undefined || !Number.isSafeInteger(pid) || pid <= 1) return skip("not-live");
    if (!detached.has(pid)) return skip("not-detached");
    if (safely(() => deps.readPid(home.homeDir)) !== pid) return skip("pidfile-changed");
    if (safely(() => deps.isAlive(pid)) !== true) return skip("exited");
    const command = safely(() => deps.commandForPid(pid));
    if (!command) return skip("argv-unreadable");
    if (safely(() => deps.isOwned(command, home.homeDir)) !== true) return skip("argv-not-owned");
    try {
      deps.signal(pid, "SIGTERM");
    } catch {
      return skip("signal-failed");
    }
    return { homeDir: home.homeDir, pid, outcome: "signalled" };
  });
  const signalled = results.filter((result) => result.outcome === "signalled").length;
  return { signal: "SIGTERM", signalled, skipped: results.length - signalled, results };
}

/** Production witnesses; loaded only when `--reap` is passed. */
export async function defaultDoctorReapDeps(): Promise<DoctorReapDeps> {
  const [{ daemonPidfilePath }, { isProcessAlive, readDaemonPidRecord }, { isOwnedBenchDaemonCommand, readProcessCommandLine }] = await Promise.all([
    import("./agent-config.js"),
    import("@serai/core"),
    import("./handlers/bench.js")
  ]);
  return {
    readPid: (homeDir) => readDaemonPidRecord(daemonPidfilePath(homeDir))?.pid,
    isAlive: isProcessAlive,
    commandForPid: (pid) => readProcessCommandLine(pid).command,
    isOwned: isOwnedBenchDaemonCommand,
    signal: (pid, signal) => {
      process.kill(pid, signal);
    }
  };
}

export function withDoctorReap<Report extends object>(report: Report, reap: DoctorReapReport | undefined): Report & { reap?: DoctorReapReport } {
  return reap ? { ...report, reap } : report;
}
