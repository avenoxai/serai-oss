import { describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { totalmem } from "node:os";
import { collectHostResourcePressure, doctorHostResourcesFromTestEnv, parseDarwinSwapUsage, parseLinuxSwapUsage, processCountsFromCommandNames } from "../src/host-resource-pressure.js";
import { hostResourcePreflight } from "../src/host-resource-preflight.js";
import { useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";

useSpawnSuiteTimeouts();

describe("host resource pressure", () => {
  it("parses Linux and macOS swap usage and rejects invalid totals", () => {
    expect(parseLinuxSwapUsage("SwapTotal: 4096 kB\nSwapFree: 128 kB\n"))
      .toEqual({ swapTotalBytes: 4096 * 1024, swapUsedBytes: (4096 - 128) * 1024 });
    expect(parseLinuxSwapUsage("SwapTotal: 100 kB\nSwapFree: 101 kB\n")).toBeUndefined();
    expect(parseLinuxSwapUsage("SwapTotal: 0 kB\nSwapFree: 0 kB\n"))
      .toEqual({ swapTotalBytes: 0, swapUsedBytes: 0 });
    expect(parseDarwinSwapUsage("vm.swapusage: total = 31.00G  used = 30.60G  free = 0.40G"))
      .toEqual({ swapTotalBytes: 31 * 1024 ** 3, swapUsedBytes: 30.6 * 1024 ** 3 });
    expect(parseDarwinSwapUsage("vm.swapusage: total = 0.00M used = 0.00M free = 0.00M"))
      .toEqual({ swapTotalBytes: 0, swapUsedBytes: 0 });
    expect(parseDarwinSwapUsage("vm.swapusage: total = unknown used = 2.00G"))
      .toBeUndefined();
  });

  it("counts executable basenames and samples read-only host probes", () => {
    expect(processCountsFromCommandNames("/usr/bin/node\nnode\n/opt/bin/mcp-memory-keeper\n/usr/bin/python\nnode /opt/bin/mcp-hidden-in-argv\n"))
      .toEqual({ nodeProcessCount: 2, mcpProcessCount: 1, possibleMcpHostProcessCount: 0 });
    const calls: Array<{ command: string; args: readonly string[] }> = [];
    expect(collectHostResourcePressure({
      hostPlatform: "darwin",
      exec: (command, args) => {
        calls.push({ command, args });
        return command === "sysctl"
          ? { status: 0, stdout: "vm.swapusage: total = 4.00G used = 3.80G free = 0.20G" }
          : { status: 0, stdout: "node\nmcp-googlemaps\nnode\n" };
      }
    })).toMatchObject({
      swapTotalBytes: 4 * 1024 ** 3,
      swapUsedBytes: 3.8 * 1024 ** 3,
      swapPressurePlatform: "darwin",
      totalMemoryBytes: totalmem(),
      nodeProcessCount: 2,
      mcpProcessCount: 1
    });
    expect(calls).toEqual([
      { command: "sysctl", args: ["vm.swapusage"] },
      { command: "ps", args: ["-axo", "comm="] }
    ]);
    expect(collectHostResourcePressure({
      hostPlatform: "linux",
      readMeminfo: () => "SwapTotal: 1024 kB\nSwapFree: 512 kB\n",
      exec: () => ({ status: 1, stdout: "" })
    })).toEqual({ swapTotalBytes: 1024 * 1024, swapUsedBytes: 512 * 1024, swapPressurePlatform: "linux" });
  });

  it.each([
    { availableGiB: 12, blocked: false },
    { availableGiB: 0.5, blocked: true },
    { availableGiB: 0, blocked: true }
  ])("judges Linux stale swap using MemAvailable=$availableGiB GiB", ({ availableGiB, blocked }) => {
    const resources = collectHostResourcePressure({
      hostPlatform: "linux",
      readMeminfo: () => `MemTotal: ${16 * 1024 ** 2} kB\nMemFree: 0 kB\nMemAvailable: ${availableGiB * 1024 ** 2} kB\nSwapTotal: ${2 * 1024 ** 2} kB\nSwapFree: ${100 * 1024} kB\n`,
      exec: () => ({ status: 1, stdout: "" })
    });
    expect(resources).toMatchObject({
      totalMemoryBytes: 16 * 1024 ** 3,
      freeMemoryBytes: availableGiB * 1024 ** 3,
      swapPressurePlatform: "linux"
    });
    expect(hostResourcePreflight(resources, false).blocked).toBe(blocked);
  });

  it.each(["", "MemAvailable: unknown kB\n", "MemAvailable: 999999999999999999 kB\n", `MemAvailable: ${17 * 1024 ** 2} kB\n`])(
    "keeps the Linux preflight fail safe when MemAvailable is unavailable or invalid: %j", (available) => {
      const resources = collectHostResourcePressure({
        hostPlatform: "linux",
        readMeminfo: () => `MemTotal: ${16 * 1024 ** 2} kB\n${available}SwapTotal: 2048 kB\nSwapFree: 0 kB\n`,
        exec: () => ({ status: 1, stdout: "" })
      });
      expect(resources.freeMemoryBytes).toBeUndefined();
      expect(hostResourcePreflight(resources, false).blocked).toBe(true);
    }
  );

  it("allows a stale Linux swap sample with ample RAM and still blocks real pressure", () => {
    const resources = { swapPressurePlatform: "linux" as const, totalMemoryBytes: 16 * 1024 ** 3,
      freeMemoryBytes: 12 * 1024 ** 3, swapTotalBytes: 2 * 1024 ** 3, swapUsedBytes: 1.9 * 1024 ** 3 };
    expect(hostResourcePreflight(resources, false)).toMatchObject({ blocked: false });
    expect(hostResourcePreflight({ ...resources, freeMemoryBytes: 0.5 * 1024 ** 3 }, false).blocked).toBe(true);
  });

  it.each(["1", "0", "true", ""])('only enables the documented override for the exact env value "%s"', (value) => {
    vi.stubEnv("SERAI_HOST_PREFLIGHT_ALLOW_CRITICAL_SWAP", value);
    try {
      const result = hostResourcePreflight({ swapTotalBytes: 2 * 1024 ** 3, swapUsedBytes: 2 * 1024 ** 3 });
      expect(result.blocked).toBe(value !== "1");
      expect(result.summary).toContain(value === "1" ? "critical swap pressure overridden" : "SERAI_HOST_PREFLIGHT_ALLOW_CRITICAL_SWAP=1");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("counts executable paths with spaces and labels Electron hosts as possible MCP processes", () => {
    expect(processCountsFromCommandNames("/Applications/Claude.app/Contents/Frameworks/Claude Helper.app/Contents/MacOS/Claude Helper\n/Users/a/Library/Application Support/mcp-memory-keeper\nnode\n"))
      .toEqual({ nodeProcessCount: 1, mcpProcessCount: 1, possibleMcpHostProcessCount: 1 });
  });

  it("runs the fast gate preflight through source imports before the build step", () => {
    const fastGate = readFileSync("../../scripts/quality-fast.mjs", "utf8");
    expect(fastGate).toContain('"tsx", "--tsconfig", "tsconfig.source.json", "src/host-resource-preflight.ts"');
    expect(fastGate.indexOf("src/host-resource-preflight.ts")).toBeLessThan(fastGate.indexOf("runDiffCheck()"));
    const sourceConfig = readFileSync("tsconfig.source.json", "utf8");
    expect(sourceConfig).toContain('"@serai/core": ["packages/core/src/index.ts"]');
    const run = spawnSync("pnpm", ["exec", "tsx", "--tsconfig", "tsconfig.source.json", "src/host-resource-preflight.ts"], {
      cwd: process.cwd(), encoding: "utf8", timeout: 60_000,
      env: { ...process.env, SERAI_HOST_PREFLIGHT_ALLOW_CRITICAL_SWAP: "1" }
    });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toMatch(/Host preflight: swap=.*node=.*named-mcp=.*possible-mcp-hosts=/);
  });

});

describe("doctorHostResourcesFromTestEnv", () => {
  const ERROR = /^SERAI_DOCTOR_HOST_RESOURCES must be a JSON object whose numeric fields are non-negative finite numbers\.$/;

  it("is absent unless the variable is set, so production reads the host", () => {
    expect(doctorHostResourcesFromTestEnv({})).toBeUndefined();
  });

  it("reads an empty object as no readings at all", () => {
    expect(doctorHostResourcesFromTestEnv({ SERAI_DOCTOR_HOST_RESOURCES: "{}" })).toEqual({});
  });

  it("carries the known readings through and drops fields it does not know", () => {
    expect(doctorHostResourcesFromTestEnv({
      SERAI_DOCTOR_HOST_RESOURCES: JSON.stringify({
        swapTotalBytes: 100, swapUsedBytes: 99, swapPressurePlatform: "darwin", totalMemoryBytes: 8, freeMemoryBytes: 0,
        nodeProcessCount: 3, mcpProcessCount: 1, possibleMcpHostProcessCount: 2, cpuCount: 64, verdict: "proceed"
      })
    })).toEqual({
      swapTotalBytes: 100, swapUsedBytes: 99, swapPressurePlatform: "darwin", totalMemoryBytes: 8, freeMemoryBytes: 0,
      nodeProcessCount: 3, mcpProcessCount: 1, possibleMcpHostProcessCount: 2
    });
  });

  it.each([
    ["not JSON", "{"],
    ["an array", "[]"],
    ["null", "null"],
    ["a string", "\"x\""],
    ["a negative reading", "{\"swapUsedBytes\":-1}"],
    ["a numeric string", "{\"swapUsedBytes\":\"5\"}"],
    ["a non-finite reading", "{\"swapTotalBytes\":1e999}"],
    ["an unknown platform", "{\"swapPressurePlatform\":\"win32\"}"]
  ])("refuses %s with the fixed message", (_label, value) => {
    expect(() => doctorHostResourcesFromTestEnv({ SERAI_DOCTOR_HOST_RESOURCES: value })).toThrow(ERROR);
  });
});
