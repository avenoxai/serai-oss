import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createDemoDataset,
  hydrationSectionsForCliCommand,
  InMemoryHubStore,
  sha256
} from "@serai/core";
import { describe, expect, it, vi } from "vitest";
import {
  L2_FRAME_SWEEP_KNOBS,
  parseL2KnobSweepGrid,
  runL2KnobSweep
} from "../src/bench/l2-knob-sweep.js";
import { l2BenchActorId, l2BenchWorkspaceId } from "../src/bench/l2-seed.js";
import type {
  L2FrameReport,
  L2FrameReportArm,
  L2FrameReportRunnerInput,
  L2FrameRollup
} from "../src/bench/l2-frame-report.js";
import { defaultL2BatteryDir } from "../src/bench/run.js";
import { fallbackDispatchHydrationSections } from "../src/dispatch/helpers.js";
import { handleBenchCommand } from "../src/handlers/bench.js";

const corpusHash = "c".repeat(64);
const taskIds = ["conflict-task", "needle-task"];

function rollup(input: {
  arm: L2FrameReportArm;
  hitRate: number;
  family?: string;
}): L2FrameRollup {
  const stage = {
    ownDocHitAt5Rate: input.hitRate,
    ownDocHitAtSlotsRate: input.hitRate,
    meanBestOwnDocRank: input.hitRate > 0 ? 1 : null,
    meanDecoyShare: 1 - input.hitRate,
    meanTokens: 100
  };
  return {
    dims: {
      battery: "battery-v10",
      arm: input.arm,
      ...(input.family ? { family: input.family } : {})
    },
    taskCount: input.family ? 1 : 2,
    raw: stage,
    delivered: {
      ...stage,
      markerDeliveryRate: input.hitRate,
      seededMarkerDeliveryRate: input.hitRate
    }
  };
}

function frameReport(
  arm: L2FrameReportArm,
  candidateValues: Record<string, unknown> = {}
): L2FrameReport {
  const enabled = candidateValues["retrieval.entityAnchorEnabled"] === 1;
  const boost = Number(candidateValues["retrieval.entityAnchorBoost"] ?? 0);
  const conflictHit = arm === "hub-incumbent" ? 0.25 : enabled ? 0.75 : 0.5;
  const needleHit = arm === "hub-incumbent" ? 0.5 : boost >= 50 ? 1 : 0.75;
  const overrideHash = sha256(candidateValues);
  const tuningVersion = arm === "hub-incumbent" ? "1.0.0" : `1.0.0+${overrideHash.slice(0, 8)}`;
  return {
    schemaVersion: 1,
    kind: "bench-l2-frame-report",
    mode: "frame-only",
    runId: `report-${arm}-${overrideHash.slice(0, 8)}`,
    generatedAt: "2026-08-23T00:00:00.000Z",
    battery: {
      path: "/fixtures/v10",
      version: "battery-v10",
      taskCount: 2
    },
    arm,
    workspaceId: `ws-${arm}`,
    tuningVersion,
    ...(arm === "hub-candidate" ? {
      tuningOverride: {
        label: `frame_knob_${overrideHash.slice(0, 16)}`,
        sourcePath: "/grid.json",
        overrideHash,
        values: candidateValues,
        effectiveTuningVersion: tuningVersion
      }
    } : {}),
    tasks: taskIds.map((taskId) => ({ taskId })) as unknown as L2FrameReport["tasks"],
    rollups: {
      overall: rollup({ arm, hitRate: (conflictHit + needleHit) / 2 }),
      families: [
        rollup({ arm, family: "needle-retrieval", hitRate: needleHit }),
        rollup({ arm, family: "conflict", hitRate: conflictHit })
      ]
    }
  };
}

describe("bench-l2 frame knob sweep", () => {
  it("uses bounded hydration diets for both new command spellings", () => {
    const sweepSections = ["kernel", "governance", "workspace", "approvals", "receipts", "versionLedger"];
    expect(hydrationSectionsForCliCommand("bench-l2:knob-sweep")).toEqual(sweepSections);
    expect(hydrationSectionsForCliCommand("bench-l2-knob-sweep")).toEqual(sweepSections);
    expect(fallbackDispatchHydrationSections("bench-l2-knob-sweep:live")).toEqual(sweepSections);
    expect(hydrationSectionsForCliCommand("bench-l2:paired-battery")).toEqual(["kernel"]);
    expect(hydrationSectionsForCliCommand("bench-l2-paired-battery")).toEqual(["kernel"]);
    expect(L2_FRAME_SWEEP_KNOBS).toEqual(expect.arrayContaining([
      "retrieval.entityAnchorEnabled",
      "retrieval.entityAnchorBoost",
      "retrieval.entityAnchorBodyWeight",
      "retrieval.autocutEnabled",
      "retrieval.cosineFloor",
      "retrieval.rerankMode",
      "retrieval.relevanceFloor",
      "retrieval.collectionBudgetAllocatorEnabled",
      "retrieval.lexicalIdfEnabled",
      "retrieval.fusionMode",
      // Both successors of the deprecated authority alias must be sweepable, or the 2x2 that the
      // knob split exists to make interpretable cannot be run at L2.
      "retrieval.authorityContextEnabled",
      "retrieval.authorityDemotionEnabled",
      "retrieval.authorityAnnotationEnabled"
    ]));
  });

  it("accepts a 2x2 authority grid naming the split successors, not just the alias", async () => {
    const expanded = parseL2KnobSweepGrid({
      schemaVersion: 1,
      grid: {
        "retrieval.authorityDemotionEnabled": [0, 1],
        "retrieval.authorityAnnotationEnabled": [0, 1]
      }
    }, "/authority-grid.json");

    expect(expanded.points).toHaveLength(4);
    expect(expanded.points.map((point) => point.values)).toEqual(expect.arrayContaining([
      { "retrieval.authorityDemotionEnabled": 0, "retrieval.authorityAnnotationEnabled": 0 },
      { "retrieval.authorityDemotionEnabled": 0, "retrieval.authorityAnnotationEnabled": 1 },
      { "retrieval.authorityDemotionEnabled": 1, "retrieval.authorityAnnotationEnabled": 0 },
      { "retrieval.authorityDemotionEnabled": 1, "retrieval.authorityAnnotationEnabled": 1 }
    ]));
    expect(new Set(expanded.points.map((point) => point.pointId)).size).toBe(4);

    // The alias must stay sweepable alongside them for arms pinned before the split.
    const aliasGrid = parseL2KnobSweepGrid({
      schemaVersion: 1,
      grid: { "retrieval.authorityContextEnabled": [0, 1] }
    }, "/alias-grid.json");
    expect(aliasGrid.points).toHaveLength(2);
  });

  it("expands one deterministic entry per declared knob point and puts conflict deltas first", async () => {
    const first = parseL2KnobSweepGrid({
      schemaVersion: 1,
      grid: {
        "retrieval.entityAnchorEnabled": [0, 1],
        "retrieval.entityAnchorBoost": [25, 50]
      }
    }, "/grid.json");
    const reordered = parseL2KnobSweepGrid({
      schemaVersion: 1,
      grid: {
        "retrieval.entityAnchorBoost": [25, 50],
        "retrieval.entityAnchorEnabled": [0, 1]
      }
    }, "/other-grid.json");
    expect(first.points).toHaveLength(4);
    expect(first.points.map((point) => point.pointId)).toEqual(
      reordered.points.map((point) => point.pointId)
    );
    expect(new Set(first.points.map((point) => point.pointId)).size).toBe(4);

    const runner = vi.fn(async (input: L2FrameReportRunnerInput) => frameReport(
      input.arm as L2FrameReportArm,
      input.armTuningOverrides?.["hub-candidate"]?.values ?? {}
    ));
    const artifact = await runL2KnobSweep({
      runtimeStore: new InMemoryHubStore(createDemoDataset()),
      flushRuntimeStore: async () => {},
      batteryDir: "/fixtures/v10",
      surface: "codex",
      repoRoot: "/repo",
      cliEntry: "/repo/apps/cli/src/index.ts",
      homeDir: "/tmp/home",
      grid: first,
      seed: 7,
      now: () => "2026-08-23T00:00:00.000Z",
      loadCorpusIdentity: async () => ({
        version: "battery-v10",
        corpusHash,
        taskIds
      }),
      runFrameReportFn: runner
    });

    expect(runner).toHaveBeenCalledTimes(5);
    expect(artifact.points).toHaveLength(4);
    expect(artifact.determinism).toEqual({
      seed: 7,
      corpusHash,
      gridHash: first.gridHash
    });
    for (const point of artifact.points) {
      expect(point.pointId).toBe(`frame_knob_${sha256(point.values).slice(0, 16)}`);
      expect(point.comparison.families[0]?.family).toBe("conflict");
    }
  });

  it("fails honestly before executing a report when battery fixtures are absent", async () => {
    const runner = vi.fn(async () => frameReport("hub-incumbent"));
    const grid = parseL2KnobSweepGrid({
      schemaVersion: 1,
      grid: { "retrieval.entityAnchorEnabled": [1] }
    }, "/grid.json");

    await expect(runL2KnobSweep({
      runtimeStore: new InMemoryHubStore(createDemoDataset()),
      flushRuntimeStore: async () => {},
      batteryDir: "/definitely/missing/frame-relevance-v10",
      surface: "codex",
      repoRoot: "/repo",
      cliEntry: "/repo/apps/cli/src/index.ts",
      homeDir: "/tmp/home",
      grid,
      seed: 1,
      runFrameReportFn: runner
    })).rejects.toThrow(
      "bench-l2 frame relevance fixtures not found: /definitely/missing/frame-relevance-v10"
    );
    expect(runner).not.toHaveBeenCalled();
  });

  it("accepts live activation only from the exact seeded candidate scope", async () => {
    const fixtureDir = mkdtempSync(join(tmpdir(), "serai-knob-sweep-handler-"));
    const values = { "retrieval.entityAnchorEnabled": 1 };
    const overrideHash = sha256(values);
    const gridPath = join(fixtureDir, "grid.json");
    writeFileSync(gridPath, JSON.stringify({
      schemaVersion: 1,
      grid: { "retrieval.entityAnchorEnabled": [1] },
      activations: {
        [overrideHash]: {
          revisionId: "revision-candidate",
          approvalId: "approval-candidate"
        }
      }
    }), "utf8");

    const store = new InMemoryHubStore(createDemoDataset());
    const activate = vi.spyOn(store, "activateWorkspaceTuningOverride")
      .mockResolvedValue({} as Awaited<ReturnType<typeof store.activateWorkspaceTuningOverride>>);
    const flushRuntimeStore = vi.fn(async () => {});
    const runner = vi.fn(async (input: Parameters<typeof runL2KnobSweep>[0]) => {
      await input.activatePoint?.(input.grid.points[0]!);
      return { kind: "bench-l2-frame-knob-sweep" } as Awaited<ReturnType<typeof runL2KnobSweep>>;
    });

    try {
      await handleBenchCommand({
        command: "bench-l2:knob-sweep",
        flags: {
          surface: "codex",
          live: true,
          file: gridPath,
          battery: defaultL2BatteryDir(),
          seed: 7
        },
        runtimeStore: store,
        workspaceId: l2BenchWorkspaceId("hub-candidate"),
        projectId: "proj_serai",
        actorId: l2BenchActorId("hub-candidate"),
        argv: [],
        flushRuntimeStore,
        requireActorForCommand: (actorId) => actorId,
        l2Defaults: {
          reps: 1,
          concurrency: 1,
          agent: { model: "gpt-6-astra", reasoningEffort: "high" }
        },
        runL2KnobSweepFn: runner
      });

      expect(activate).toHaveBeenCalledWith({
        workspaceId: l2BenchWorkspaceId("hub-candidate"),
        actorId: l2BenchActorId("hub-candidate"),
        revisionId: "revision-candidate",
        approvalId: "approval-candidate",
        sessionId: `frame_knob_${overrideHash.slice(0, 16)}`
      });
      expect(flushRuntimeStore).toHaveBeenCalledOnce();
    } finally {
      rmSync(fixtureDir, { recursive: true, force: true });
    }
  });

  it.each([
    {
      label: "operator workspace",
      workspaceId: "ws_demo",
      actorId: l2BenchActorId("hub-candidate")
    },
    {
      label: "operator actor",
      workspaceId: l2BenchWorkspaceId("hub-candidate"),
      actorId: "agent_codex"
    }
  ])("rejects live activation from a mismatched $label", async ({ workspaceId, actorId }) => {
    const fixtureDir = mkdtempSync(join(tmpdir(), "serai-knob-sweep-scope-"));
    const values = { "retrieval.entityAnchorEnabled": 1 };
    const overrideHash = sha256(values);
    const gridPath = join(fixtureDir, "grid.json");
    writeFileSync(gridPath, JSON.stringify({
      schemaVersion: 1,
      grid: { "retrieval.entityAnchorEnabled": [1] },
      activations: {
        [overrideHash]: {
          revisionId: "revision-candidate",
          approvalId: "approval-candidate"
        }
      }
    }), "utf8");

    const store = new InMemoryHubStore(createDemoDataset());
    const activate = vi.spyOn(store, "activateWorkspaceTuningOverride");
    const runner = vi.fn(async (_input: Parameters<typeof runL2KnobSweep>[0]) => (
      { kind: "bench-l2-frame-knob-sweep" } as Awaited<ReturnType<typeof runL2KnobSweep>>
    ));

    try {
      await expect(handleBenchCommand({
        command: "bench-l2-knob-sweep",
        flags: {
          surface: "codex",
          live: true,
          file: gridPath,
          battery: defaultL2BatteryDir(),
          seed: 7
        },
        runtimeStore: store,
        workspaceId,
        projectId: "proj_serai",
        actorId,
        argv: [],
        flushRuntimeStore: async () => {},
        requireActorForCommand: (resolvedActorId) => resolvedActorId,
        l2Defaults: {
          reps: 1,
          concurrency: 1,
          agent: { model: "gpt-6-astra", reasoningEffort: "high" }
        },
        runL2KnobSweepFn: runner
      })).rejects.toThrow(/requires the seeded candidate scope/);
      expect(runner).not.toHaveBeenCalled();
      expect(activate).not.toHaveBeenCalled();
    } finally {
      rmSync(fixtureDir, { recursive: true, force: true });
    }
  });
});
