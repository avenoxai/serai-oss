import { describe, expect, it, vi } from "vitest";
import { killL2AgentProcessTree, type L2AgentProcess } from "../../src/l2/process-tree.js";

const live = (pid: number | undefined = 4242): L2AgentProcess => ({ pid, exitCode: null, signalCode: null });
const exitedWithCode: L2AgentProcess = { pid: 4242, exitCode: 0, signalCode: null };
const exitedBySignal: L2AgentProcess = { pid: 4242, exitCode: null, signalCode: "SIGKILL" };

function refuse(code: string): never {
  throw Object.assign(new Error(code), { code });
}

describe("killL2AgentProcessTree", () => {
  describe.each(["linux", "darwin"] as const)("on %s", (platform) => {
    it("signals the process group of a running agent and nothing else", () => {
      const kill = vi.fn();
      const runTaskkill = vi.fn(() => true);

      killL2AgentProcessTree(live(), { platform, kill, runTaskkill });

      expect(kill.mock.calls).toEqual([[-4242, "SIGKILL"]]);
      expect(runTaskkill).not.toHaveBeenCalled();
    });

    it("falls back to the agent's own pid when a running agent has no group to signal", () => {
      const kill = vi.fn((pid: number) => { if (pid < 0) refuse("ESRCH"); });

      killL2AgentProcessTree(live(), { platform, kill });

      expect(kill.mock.calls).toEqual([[-4242, "SIGKILL"], [4242, "SIGKILL"]]);
    });

    // After the exit the group is still the agent's own stragglers, but the bare pid may already
    // name an unrelated process.
    it.each([
      ["with an exit code", exitedWithCode],
      ["by a signal", exitedBySignal]
    ])("reaps the group of an agent that exited %s and never signals the bare pid", (_label, child) => {
      const kill = vi.fn((pid: number) => { if (pid < 0) refuse("ESRCH"); });

      killL2AgentProcessTree(child, { platform, kill });

      expect(kill.mock.calls).toEqual([[-4242, "SIGKILL"]]);
    });

    it("swallows a failing fallback kill", () => {
      const kill = vi.fn(() => refuse("ESRCH"));

      expect(() => killL2AgentProcessTree(live(), { platform, kill })).not.toThrow();
      expect(kill).toHaveBeenCalledTimes(2);
    });
  });

  describe("on win32", () => {
    const platform = "win32" as const;

    it("tree-kills a running agent through taskkill by absolute path and sends no signal", () => {
      const kill = vi.fn();
      const runTaskkill = vi.fn(() => true);

      killL2AgentProcessTree(live(), { platform, kill, runTaskkill, env: { SystemRoot: "D:\\WinNT" } });

      expect(runTaskkill.mock.calls).toEqual([["D:\\WinNT\\System32\\taskkill.exe", ["/PID", "4242", "/T", "/F"]]]);
      expect(kill).not.toHaveBeenCalled();
    });

    it.each([
      ["SystemRoot is unset", {}],
      ["SystemRoot is blank", { SystemRoot: "  " }]
    ])("uses the default Windows directory when %s, never a PATH lookup", (_label, env) => {
      const runTaskkill = vi.fn(() => true);

      killL2AgentProcessTree(live(), { platform, kill: vi.fn(), runTaskkill, env });

      expect(runTaskkill).toHaveBeenCalledWith("C:\\Windows\\System32\\taskkill.exe", ["/PID", "4242", "/T", "/F"]);
    });

    // A relative SystemRoot would make the executable relative to the working directory, which for
    // a bench cell is a checkout this process does not control.
    it.each([
      ["a bare name", "Windows"],
      ["the current directory", "."],
      ["a parent-relative path", "..\\Windows"],
      ["drive-relative", "D:WinNT"]
    ])("ignores a SystemRoot that is %s and uses the default Windows directory", (_label, systemRoot) => {
      const runTaskkill = vi.fn(() => true);

      killL2AgentProcessTree(live(), { platform, kill: vi.fn(), runTaskkill, env: { SystemRoot: systemRoot } });

      expect(runTaskkill).toHaveBeenCalledWith("C:\\Windows\\System32\\taskkill.exe", ["/PID", "4242", "/T", "/F"]);
    });

    it.each([
      ["reports failure", () => false],
      ["throws", () => refuse("ENOENT")]
    ])("kills only the running agent itself when taskkill %s", (_label, taskkill) => {
      const kill = vi.fn();

      killL2AgentProcessTree(live(), { platform, kill, runTaskkill: vi.fn(taskkill) });

      expect(kill.mock.calls).toEqual([[4242, "SIGKILL"]]);
    });

    it("never signals a negative pid", () => {
      const kill = vi.fn();

      killL2AgentProcessTree(live(), { platform, kill, runTaskkill: () => false });

      expect(kill.mock.calls.every(([pid]) => (pid as number) > 0)).toBe(true);
    });

    // Once the exit has been observed the pid can be reused, and a tree kill by pid would then
    // take down a process tree this adapter never started.
    it.each([
      ["with an exit code", exitedWithCode],
      ["by a signal", exitedBySignal]
    ])("touches nothing once the agent has exited %s", (_label, child) => {
      const kill = vi.fn();
      const runTaskkill = vi.fn(() => true);

      killL2AgentProcessTree(child, { platform, kill, runTaskkill });

      expect(runTaskkill).not.toHaveBeenCalled();
      expect(kill).not.toHaveBeenCalled();
    });
  });

  it.each([
    ["undefined", undefined],
    ["zero", 0],
    ["negative", -7],
    ["fractional", 12.5],
    ["NaN", Number.NaN]
  ])("does nothing on any platform for a pid that is %s", (_label, pid) => {
    for (const platform of ["linux", "darwin", "win32"] as const) {
      const kill = vi.fn();
      const runTaskkill = vi.fn(() => true);

      killL2AgentProcessTree({ pid, exitCode: null, signalCode: null }, { platform, kill, runTaskkill });

      expect(kill).not.toHaveBeenCalled();
      expect(runTaskkill).not.toHaveBeenCalled();
    }
  });
});
