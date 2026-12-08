import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { LIVE_FOREIGN_PROCESS_SOURCE, spawnLiveForeignProcess } from "./helpers/live-foreign-process.js";

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

describe("spawnLiveForeignProcess", () => {
  it("hands out the pid of a running process that is not this one, and stop() reaps it", async () => {
    const helper = await spawnLiveForeignProcess();
    try {
      expect(Number.isInteger(helper.pid)).toBe(true);
      expect(helper.pid).toBeGreaterThan(1);
      expect(helper.pid).not.toBe(process.pid);
      expect(isRunning(helper.pid)).toBe(true);
    } finally {
      await helper.stop();
    }
    // stop() resolves only after the child's exit event, so the pid is gone by now.
    expect(isRunning(helper.pid)).toBe(false);
  });

  it("stop() is safe to call again after the helper has exited", async () => {
    const helper = await spawnLiveForeignProcess();
    await helper.stop();
    await expect(helper.stop()).resolves.toBeUndefined();
  });

  it("hands out distinct live pids for concurrent helpers", async () => {
    const helpers = await Promise.all([spawnLiveForeignProcess(), spawnLiveForeignProcess()]);
    try {
      expect(helpers[0]!.pid).not.toBe(helpers[1]!.pid);
      expect(helpers.map((helper) => isRunning(helper.pid))).toEqual([true, true]);
    } finally {
      await Promise.all(helpers.map((helper) => helper.stop()));
    }
  });
});

describe("LIVE_FOREIGN_PROCESS_SOURCE", () => {
  // The parent's death is the pipe closing. Closing it here, without any signal, is that event:
  // a helper that survived it would outlive a killed test worker indefinitely.
  it("exits on its own once the parent's end of its stdin closes", async () => {
    const child = spawn(process.execPath, ["-e", LIVE_FOREIGN_PROCESS_SOURCE], { stdio: ["pipe", "ignore", "ignore"] });
    try {
      await new Promise<void>((resolveSpawn, rejectSpawn) => {
        child.once("spawn", () => resolveSpawn());
        child.once("error", rejectSpawn);
      });
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) =>
        child.once("exit", (code, signal) => resolveExit({ code, signal })));
      expect(isRunning(child.pid!)).toBe(true);

      child.stdin!.end();

      await expect(exited).resolves.toEqual({ code: 0, signal: null });
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  });
});
