import { resolve } from "node:path";

import type { L2RunReport } from "@serai/bench";
import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { describe, expect, it, vi } from "vitest";

import { runL2PairedBattery } from "../src/bench/l2-paired-battery.js";
import {
  handleBenchCommand,
  type BenchCommandInput
} from "../src/handlers/bench.js";
import { defaultRepoRoot } from "../src/onboard.js";

describe("bench-l2 paired battery runner", () => {
  it("fails before reading arm reports when the declared battery fixtures are absent", async () => {
    const loadReport = vi.fn((_path: string, _label: string) => ({} as L2RunReport));

    await expect(runL2PairedBattery({
      batteryDir: "/definitely/missing/paired-battery-v10",
      baselineReportPath: "/reports/baseline.json",
      frameReportPath: "/reports/frame.json",
      loadReport
    })).rejects.toThrow(
      "bench-l2 frame relevance fixtures not found: /definitely/missing/paired-battery-v10"
    );
    expect(loadReport).not.toHaveBeenCalled();
  });

  it("thin-dispatches paired report paths through the existing bench handler family", async () => {
    const runner = vi.fn(async (_input: Parameters<typeof runL2PairedBattery>[0]) => ({
      kind: "bench-l2-paired-battery"
    }));
    const result = await handleBenchCommand({
      command: "bench-l2:paired-battery",
      flags: {
        baselineReport: "reports/incumbent.json",
        frameReport: "reports/candidate.json",
        out: "reports/paired.json"
      },
      runtimeStore: new InMemoryHubStore(createDemoDataset()),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      argv: [],
      flushRuntimeStore: async () => {},
      requireActorForCommand: (actorId) => actorId,
      l2Defaults: {
        reps: 1,
        concurrency: 1,
        agent: { model: "gpt-6-astra", reasoningEffort: "high" }
      },
      runL2PairedBatteryFn: runner as unknown as typeof runL2PairedBattery
    } satisfies BenchCommandInput);

    expect(result).toEqual({ kind: "bench-l2-paired-battery" });
    expect(runner).toHaveBeenCalledOnce();
    expect(runner.mock.calls[0]?.[0]).toMatchObject({
      baselineReportPath: resolve(defaultRepoRoot(), "reports/incumbent.json"),
      frameReportPath: resolve(defaultRepoRoot(), "reports/candidate.json"),
      outPath: resolve(defaultRepoRoot(), "reports/paired.json")
    });
  });
});
