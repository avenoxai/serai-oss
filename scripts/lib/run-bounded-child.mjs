import { execFileSync, spawn } from "node:child_process";

export function classifyProcessGroupSnapshot(snapshot, pgid, ownerUid) {
  const members = String(snapshot).split("\n").flatMap(line => {
    const [pidText, pgidText, state, uidText] = line.trim().split(/\s+/);
    const pid = Number(pidText), memberPgid = Number(pgidText), uid = Number(uidText);
    return Number.isSafeInteger(pid) && Number.isSafeInteger(memberPgid) && Number.isSafeInteger(uid) && state
      ? [{ pid, pgid: memberPgid, state, uid }]
      : [];
  }).filter(member => member.pgid === pgid);
  if (members.length === 0) return { state: "gone", members };
  if (members.some(member => member.uid !== ownerUid)) return { state: "foreign", members };
  // Darwin can expose an already-unsignalable process as `?E`/`?NE` while exit teardown is in
  // progress; `E` is ps(1)'s exiting flag. Like `Z`, it cannot execute more child code.
  if (members.every(member => member.state.startsWith("Z") || member.state.includes("E"))) {
    return { state: "terminal-only", members };
  }
  return { state: "live-owned", members };
}

function inspectProcessGroup(pgid) {
  const ownerUid = process.getuid?.();
  if (!Number.isSafeInteger(ownerUid)) throw new Error("Cannot establish first-run process-group ownership.");
  const snapshot = execFileSync("ps", ["-axo", "pid=,pgid=,state=,uid="], {
    encoding: "utf8",
    timeout: 1_000,
    maxBuffer: 4 * 1024 * 1024
  });
  return classifyProcessGroupSnapshot(snapshot, pgid, ownerUid);
}

function resolvePermissionDenied(pgid, error, inspect = inspectProcessGroup) {
  const group = inspect(pgid);
  // macOS may report EPERM for a group whose remaining members are zombies or already exiting.
  // Neither can execute more child code, and their real parent owns the eventual wait(2).
  if (group.state === "gone" || group.state === "terminal-only") return false;
  const detail = group.members.map(member => `${member.pid}:${member.uid}:${member.state}`).join(",");
  const reason = group.state === "foreign"
    ? `First-run process group ${pgid} is no longer exclusively owned by this uid (${detail}); refusing to signal it.`
    : `First-run process group ${pgid} still has live owned members after kill returned EPERM (${detail}).`;
  const failure = new Error(reason, { cause: error });
  failure.code = "EPERM";
  throw failure;
}

export function processGroupAlive(pgid, dependencies = {}) {
  const kill = dependencies.kill ?? process.kill;
  try {
    kill(-pgid, 0);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    if (error?.code === "EPERM") return resolvePermissionDenied(pgid, error, dependencies.inspect);
    throw error;
  }
}

export async function runBoundedChild(command, args, options) {
  if (process.platform === "win32") throw new Error("Bounded first-run process groups require a POSIX host.");
  if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1) throw new Error("A positive child deadline is required.");
  if (options.signal?.aborted) throw new Error("First-run verification was interrupted before launch.");
  const child = spawn(command, args, { cwd: options.cwd, env: options.env, detached: true,
    stdio: ["ignore", options.logFd, options.logFd] });
  const closed = new Promise((accept, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => accept({ code, signal }));
  });
  let termination, killTimer;
  const groupSignal = signal => {
    if (!child.pid) return;
    try { process.kill(-child.pid, signal); } catch (error) {
      if (error.code === "ESRCH") return;
      if (error.code === "EPERM" && !resolvePermissionDenied(child.pid, error)) return;
      throw error;
    }
  };
  const groupAlive = () => child.pid ? processGroupAlive(child.pid) : false;
  const stop = reason => {
    if (termination) return;
    termination = reason;
    groupSignal("SIGTERM");
    killTimer = setTimeout(() => groupSignal("SIGKILL"), 500);
  };
  const interrupted = () => stop(String(options.signal.reason ?? "interrupted"));
  options.signal?.addEventListener("abort", interrupted, { once: true });
  const timer = setTimeout(() => stop("timeout"), options.timeoutMs);
  async function reap() {
    // A leader can exit before its grandchildren. Reap the owned group before
    // the caller hashes logs or removes the fixture HOME.
    if (groupAlive()) groupSignal("SIGTERM");
    const deadline = Date.now() + 5_000;
    const hardKillAt = Date.now() + 500;
    while (groupAlive() && Date.now() < deadline) {
      if (Date.now() >= hardKillAt) groupSignal("SIGKILL");
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    if (groupAlive()) throw new Error(`First-run child process group ${child.pid} did not terminate.`);
  }
  try {
    options.onSpawn?.(child.pid);
    const outcome = await closed;
    await reap();
    return { ...outcome, ...(termination ? { termination } : {}) };
  } catch (error) {
    stop("supervisor-error");
    await closed.catch(() => undefined);
    await reap();
    throw error;
  } finally {
    clearTimeout(timer); clearTimeout(killTimer);
    options.signal?.removeEventListener("abort", interrupted);
  }
}
