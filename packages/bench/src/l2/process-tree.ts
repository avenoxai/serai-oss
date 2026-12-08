import { spawnSync } from "node:child_process";
import { win32 as win32Path } from "node:path";

/** The part of a spawned `ChildProcess` the tree kill reads. */
export interface L2AgentProcess {
  pid?: number;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
}

export interface L2ProcessTreeKillDeps {
  /** Host platform; defaults to `process.platform`. A seam so each branch is testable anywhere. */
  platform?: NodeJS.Platform;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  /** Runs the Windows tree kill; answers whether it ran and exited zero. */
  runTaskkill?: (executable: string, args: readonly string[]) => boolean;
  env?: NodeJS.ProcessEnv;
}

const TASKKILL_TIMEOUT_MS = 10_000;

function defaultRunTaskkill(executable: string, args: readonly string[]): boolean {
  const result = spawnSync(executable, [...args], { stdio: "ignore", windowsHide: true, timeout: TASKKILL_TIMEOUT_MS });
  return !result.error && result.status === 0;
}

/** `taskkill.exe` by absolute path, so a directory earlier on PATH cannot stand in for it. */
function taskkillExecutable(env: NodeJS.ProcessEnv): string {
  // A relative value would resolve against the working directory, so only an absolute one is used.
  const systemRoot = [env.SystemRoot, env.SYSTEMROOT]
    .map((value) => value?.trim() ?? "")
    .find((value) => win32Path.isAbsolute(value)) ?? "C:\\Windows";
  return win32Path.join(systemRoot, "System32", "taskkill.exe");
}

function hasExited(child: L2AgentProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/**
 * Kill an L2 agent and everything it started.
 *
 * POSIX: the agent is spawned `detached`, so it leads a process group and the negative pid
 * reaches every member, including stragglers that outlive the agent itself. The single-pid
 * fallback is only taken while the agent has not been observed to exit: after that the pid can
 * belong to an unrelated process.
 *
 * Windows has no process groups and a negative pid is not a target there. `taskkill /T /F` walks
 * the parent links from the agent's pid instead. That is only sound while the agent is still
 * running (Node holds its handle until the exit is observed, so the pid cannot have been reused),
 * which is the timeout path. Once the agent has exited nothing is signalled: its pid may already
 * name another process, and its orphans are no longer reachable through it.
 */
export function killL2AgentProcessTree(child: L2AgentProcess, deps: L2ProcessTreeKillDeps = {}): void {
  const pid = child.pid;
  if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0) return;
  const kill = deps.kill ?? ((target, signal) => { process.kill(target, signal); });
  const killLiveAgentOnly = (): void => {
    if (hasExited(child)) return;
    try {
      kill(pid, "SIGKILL");
    } catch {
      // Already exited.
    }
  };

  if ((deps.platform ?? process.platform) === "win32") {
    if (hasExited(child)) return;
    const runTaskkill = deps.runTaskkill ?? defaultRunTaskkill;
    let killed = false;
    try {
      killed = runTaskkill(taskkillExecutable(deps.env ?? process.env), ["/PID", String(pid), "/T", "/F"]);
    } catch {
      killed = false;
    }
    if (!killed) killLiveAgentOnly();
    return;
  }

  try {
    kill(-pid, "SIGKILL");
  } catch {
    killLiveAgentOnly();
  }
}
