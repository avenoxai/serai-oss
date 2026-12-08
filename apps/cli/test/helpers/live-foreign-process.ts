import { spawn } from "node:child_process";

export interface LiveForeignProcess {
  /** A pid that is running, is not this process, and answers the production liveness probe. */
  readonly pid: number;
  /** Kill the helper and wait until it has exited. Safe to call more than once. */
  stop(): Promise<void>;
}

/**
 * Start an idle Node child to stand in for a live process this test does not own (a foreign
 * daemon holding a pidfile). It replaces the old `pid: 1` fixture: init/launchd answers a signal-0
 * probe on POSIX, but Windows guarantees no such pid, so the production probe rightly called that
 * holder dead there. A real child is live on every platform and is gone when the test ends.
 */
/**
 * The helper's program: idle until killed, or until its stdin reaches end-of-file. The parent
 * holds the other end of that pipe and never writes to it, so the pipe closes exactly when the
 * parent goes away. A test worker that is killed before its `stop()` runs (a timeout, a crashed
 * run, an interrupted gate) therefore cannot leave an idle Node process behind.
 */
export const LIVE_FOREIGN_PROCESS_SOURCE =
  "process.stdin.on('end', () => process.exit(0)).on('error', () => process.exit(0)).resume(); setInterval(() => {}, 60_000);";

export async function spawnLiveForeignProcess(): Promise<LiveForeignProcess> {
  const child = spawn(process.execPath, ["-e", LIVE_FOREIGN_PROCESS_SOURCE], { stdio: ["pipe", "ignore", "ignore"] });
  const exited = new Promise<void>((resolveExit) => child.once("exit", () => resolveExit()));
  await new Promise<void>((resolveSpawn, rejectSpawn) => {
    child.once("spawn", () => resolveSpawn());
    child.once("error", rejectSpawn);
  });
  const pid = child.pid;
  if (pid === undefined) throw new Error("live foreign process helper started without a pid");
  return {
    pid,
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
    }
  };
}
