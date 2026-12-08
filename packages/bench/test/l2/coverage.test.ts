import { describe, expect, it } from "vitest";
import { validateL2TaskSpec, loadBattery } from "../../src/l2/battery.js";
import {
  buildL2CoverageManifest,
  buildL2CoverageManifestForBatteries,
  normalizeL2TaskDiagnosticLabels
} from "../../src/l2/coverage.js";
import type { L2TaskSpec } from "../../src/l2/types.js";
import { batteryDir, batteryV2Dir, batteryV3Dir, batteryV4Dir, batteryV5Dir, batteryV6Dir } from "./helpers.js";

function task(overrides: Partial<L2TaskSpec> = {}): L2TaskSpec {
  return {
    schemaVersion: 1,
    taskId: "l2-diagnostic-label-fixture",
    title: "Diagnostic label fixture",
    family: "synthesis",
    stratum: "quality",
    parity: "workdir",
    prompt: "Create the labeled output without leaking the marker.",
    timeoutMinutes: 5,
    markers: ["DIAG_LABEL_1"],
    provenance: {
      kind: "synthetic",
      sourceRefs: ["test"],
      adjudicatedBy: "echo",
      createdAt: "2026-07-09T00:00:00.000Z"
    },
    expected: {
      summary: "test",
      checkerModule: "checker.mjs"
    },
    hubSeed: {
      facts: [{ slug: "diag", statement: "DIAG_LABEL_1" }]
    },
    ...overrides
  };
}

describe("L2 coverage manifest", () => {
  it("loads existing v1-v6 batteries with fully populated diagnostic labels", async () => {
    const batteries = [
      { batteryVersion: "battery-v1", tasks: await loadBattery(batteryDir), expected: 14 },
      { batteryVersion: "battery-v2", tasks: await loadBattery(batteryV2Dir), expected: 29 },
      { batteryVersion: "battery-v3", tasks: await loadBattery(batteryV3Dir), expected: 20 },
      { batteryVersion: "battery-v4", tasks: await loadBattery(batteryV4Dir), expected: 12 },
      { batteryVersion: "battery-v5", tasks: await loadBattery(batteryV5Dir), expected: 7 },
      { batteryVersion: "battery-v6", tasks: await loadBattery(batteryV6Dir), expected: 3 }
    ];

    for (const battery of batteries) {
      expect(battery.tasks).toHaveLength(battery.expected);
    }

    const manifest = buildL2CoverageManifestForBatteries({ batteryVersion: "battery-v1-v6", batteries });

    expect(manifest.taskCount).toBe(85);
    expect(manifest.groups.byBatteryVersion).toMatchObject({
      "battery-v1": 14,
      "battery-v2": 29,
      "battery-v3": 20,
      "battery-v4": 12,
      "battery-v5": 7,
      "battery-v6": 3
    });
    expect(manifest.groups.byProvenance.synthetic).toBe(78);
    expect(manifest.groups.byProvenance.friction).toBe(7);
    expect(manifest.groups.byProvenance["real-trace"]).toBe(0);
    expect(manifest.groups.bySurface.unknown ?? 0).toBe(0);
    expect(manifest.groups.byFailureClass.unknown ?? 0).toBe(0);
    expect(manifest.groups.byScoringRole.unknown ?? 0).toBe(0);
    expect(manifest.groups.byCheckerType["typescript-module"]).toBe(85);
    for (const [dimension, count] of Object.entries(manifest.unknownCounts)) {
      expect({ dimension, count }).toEqual({ dimension, count: 0 });
    }
  });

  it("groups explicit diagnostic labels by surface, domain, failure class, scoring role, and checker type", () => {
    const labeled = task({
      surface: ["codex", "claude-code"],
      donorShape: "gaia",
      seraiDomain: ["context", "memory"],
      answerability: "answerable",
      authorityOrder: ["receipt", "doc", "memory"],
      derivability: "multi-hop",
      contextUseMode: "both",
      evidenceMode: ["citation-required", "receipt-required"],
      failureClass: "stale-truth",
      scoringRole: "diagnostic"
    });

    expect(validateL2TaskSpec(labeled)).toEqual([]);
    const manifest = buildL2CoverageManifest({ batteryVersion: "battery-v7", tasks: [labeled] });

    expect(manifest.groups.bySurface.codex).toBe(1);
    expect(manifest.groups.bySurface["claude-code"]).toBe(1);
    expect(manifest.groups.bySeraiDomain.context).toBe(1);
    expect(manifest.groups.bySeraiDomain.memory).toBe(1);
    expect(manifest.groups.byFailureClass["stale-truth"]).toBe(1);
    expect(manifest.groups.byScoringRole.diagnostic).toBe(1);
    expect(manifest.groups.byCheckerType["javascript-module"]).toBe(1);
    expect(manifest.tasks[0]).toMatchObject({
      batteryVersion: "battery-v7",
      taskId: "l2-diagnostic-label-fixture",
      surface: ["claude-code", "codex"],
      donorShape: "gaia",
      seraiDomain: ["context", "memory"],
      authorityOrder: ["receipt", "doc", "memory"],
      failureClass: "stale-truth"
    });
  });

  it("normalizes missing optional labels to unknown", () => {
    expect(normalizeL2TaskDiagnosticLabels(task())).toMatchObject({
      surface: ["unknown"],
      donorShape: "unknown",
      seraiDomain: ["unknown"],
      answerability: "unknown",
      authorityOrder: [],
      derivability: "unknown",
      contextUseMode: "unknown",
      evidenceMode: ["unknown"],
      failureClass: "unknown",
      scoringRole: "unknown"
    });
  });

  it("rejects malformed diagnostic label values without requiring labels on old tasks", () => {
    const issues = validateL2TaskSpec(task({
      surface: "sidecar" as never,
      seraiDomain: ["context", "made-up-domain"] as never,
      authorityOrder: ["receipt", ""] as never,
      failureClass: "wrong-planet" as never
    }));

    expect(issues.map((issue) => `${issue.field}: ${issue.message}`)).toEqual([
      expect.stringContaining("surface: must be one of"),
      expect.stringContaining("seraiDomain[1]: must be one of"),
      "authorityOrder[1]: must be a non-empty string",
      expect.stringContaining("failureClass: must be one of")
    ]);
  });
});
