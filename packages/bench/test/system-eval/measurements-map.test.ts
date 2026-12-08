import { describe, expect, it } from "vitest";
import {
  CANDIDATE_L2_HEALTH_MAPPING_ERROR,
  DOTTED_TO_FLAT_AXIS,
  FRONTEND_FULL_GATE_MEASUREMENT_KEYS,
  LATENCY_BUNDLE_FRAME_UNIT,
  SOURCE_REQUIRED_FULL_GATE_MEASUREMENT_KEYS,
  WEB_FIRST_LOAD_ROUTE,
  flattenCaptureMetrics,
  mapBenchLatencyReport,
  mapColdStartReport,
  mapFrontendReport,
  mapGovernanceReport,
  mapHookLatencyReport,
  mapL2HealthReport,
  mapL2Report,
  mapWebBudgetReport
} from "../../src/system-eval/measurements-map.js";
import { parseMeasureAllArgs, runMeasureAll } from "../../src/system-eval/measure-all.js";
import { SYSTEM_EVAL_SPEC } from "../../src/system-eval/spec.js";
import { L2_KNOWN_BATTERY_TASK_IDS } from "../../src/l2/types.js";

const L2_V1_TASK_IDS = [...L2_KNOWN_BATTERY_TASK_IDS["battery-v1"]];
const L2_V1_DECOY_TASK_IDS = Array.from({ length: 14 }, (_unused, index) => `l2-decoy-${String(index + 1).padStart(2, "0")}`);
const L2_V2_TASK_IDS = [...L2_KNOWN_BATTERY_TASK_IDS["battery-v2"]];
const L2_V9_TASK_IDS = [...L2_KNOWN_BATTERY_TASK_IDS["battery-v9"]];

function l2CoverageCells(taskIds: string[], arms: string[] = ["hub-incumbent", "hub-off"]): Array<Record<string, unknown>> {
  return taskIds.flatMap((taskId) =>
    arms.map((arm) => ({
      taskId,
      arm,
      outcome: "success"
    }))
  );
}

function l2MalformedCoverageCells(taskIds: string[], arms: string[] = ["hub-incumbent", "hub-off"]): Array<Record<string, unknown>> {
  return taskIds.flatMap((taskId) =>
    arms.map((arm) => ({
      taskId,
      arm
    }))
  );
}

function l2CoverageCellsWithReps(taskIds: string[], arms: string[] = ["hub-incumbent", "hub-off"], reps = 1): Array<Record<string, unknown>> {
  return taskIds.flatMap((taskId) =>
    arms.flatMap((arm) =>
      Array.from({ length: reps }, (_unused, rep) => ({
        taskId,
        arm,
        rep,
        outcome: "success"
      }))
    )
  );
}

describe("mapL2Report", () => {
  it("maps a full L2RunReport.hubLift contrast to the flat L2 keys", () => {
    const report = {
      runId: "r1",
      hubLift: {
        arms: ["hub-incumbent", "hub-off"],
        u: -11.78,
        deltaSuccessPp: 8.93,
        deltaKtokUncached: 20.71,
        deltaKtokCached: 0.4
      }
    };
    expect(mapL2Report(report)).toEqual({
      l2_u: -11.78,
      l2_delta_success_pp: 8.93,
      l2_ktok_uncached: 20.71,
      l2_ktok_cached: 0.4
    });
  });

  it("does not certify a known battery report when tasksCompared is partial", () => {
    const report = {
      batteryVersion: "battery-v1",
      cells: l2CoverageCells(L2_V1_TASK_IDS),
      hubLift: {
        arms: ["hub-incumbent", "hub-off"],
        tasksCompared: 13,
        u: 49.3,
        deltaSuccessPp: 50,
        deltaKtokUncached: 0.67,
        deltaKtokCached: 0
      }
    };

    expect(mapL2Report(report)).toEqual({});
  });

  it("does not certify a known battery report when cells omit a compared task", () => {
    const report = {
      batteryVersion: "battery-v1",
      cells: l2CoverageCells(L2_V1_TASK_IDS.slice(0, 13)),
      hubLift: {
        arms: ["hub-incumbent", "hub-off"],
        tasksCompared: 14,
        u: 49.3,
        deltaSuccessPp: 50,
        deltaKtokUncached: 0.67,
        deltaKtokCached: 0
      }
    };

    expect(mapL2Report(report)).toEqual({});
  });

  it("does not certify a known battery report when declared reps are undercovered", () => {
    const report = {
      batteryVersion: "battery-v1",
      reps: 4,
      cells: l2CoverageCells(L2_V1_TASK_IDS),
      hubLift: {
        arms: ["hub-incumbent", "hub-off"],
        tasksCompared: 14,
        u: 49.3,
        deltaSuccessPp: 50,
        deltaKtokUncached: 0.67,
        deltaKtokCached: 0
      }
    };

    expect(mapL2Report(report)).toEqual({});
  });

  it("does not certify a known battery report when cells have no scored outcome", () => {
    const report = {
      batteryVersion: "battery-v1",
      cells: l2MalformedCoverageCells(L2_V1_TASK_IDS),
      hubLift: {
        arms: ["hub-incumbent", "hub-off"],
        tasksCompared: 14,
        u: 49.3,
        deltaSuccessPp: 50,
        deltaKtokUncached: 0.67,
        deltaKtokCached: 0
      }
    };

    expect(mapL2Report(report)).toEqual({});
  });

  it("does not certify a known battery report when task ids are not from that battery", () => {
    const report = {
      batteryVersion: "battery-v1",
      cells: l2CoverageCells(L2_V1_DECOY_TASK_IDS),
      hubLift: {
        arms: ["hub-incumbent", "hub-off"],
        tasksCompared: 14,
        u: 49.3,
        deltaSuccessPp: 50,
        deltaKtokUncached: 0.67,
        deltaKtokCached: 0
      }
    };

    expect(mapL2Report(report)).toEqual({});
  });

  it("certifies a known battery report when every task has scored cells in both compared arms", () => {
    const report = {
      batteryVersion: "battery-v1",
      cells: l2CoverageCells(L2_V1_TASK_IDS),
      hubLift: {
        arms: ["hub-incumbent", "hub-off"],
        tasksCompared: 14,
        u: 49.3,
        deltaSuccessPp: 50,
        deltaKtokUncached: 0.67,
        deltaKtokCached: 0
      }
    };

    expect(mapL2Report(report)).toEqual({
      l2_u: 49.3,
      l2_delta_success_pp: 50,
      l2_ktok_uncached: 0.67,
      l2_ktok_cached: 0
    });
  });

  it("certifies a known battery report when every declared rep is scored in both compared arms", () => {
    const report = {
      batteryVersion: "battery-v1",
      reps: 2,
      cells: l2CoverageCellsWithReps(L2_V1_TASK_IDS, ["hub-incumbent", "hub-off"], 2),
      hubLift: {
        arms: ["hub-incumbent", "hub-off"],
        tasksCompared: 14,
        u: 49.3,
        deltaSuccessPp: 50,
        deltaKtokUncached: 0.67,
        deltaKtokCached: 0
      }
    };

    expect(mapL2Report(report)).toEqual({
      l2_u: 49.3,
      l2_delta_success_pp: 50,
      l2_ktok_uncached: 0.67,
      l2_ktok_cached: 0
    });
  });

  it("does not certify a newer known battery report when tasksCompared is partial", () => {
    const report = {
      batteryVersion: "battery-v2",
      cells: l2CoverageCells(L2_V2_TASK_IDS),
      hubLift: {
        arms: ["hub-incumbent", "hub-off"],
        tasksCompared: 28,
        u: 49.3,
        deltaSuccessPp: 50,
        deltaKtokUncached: 0.67,
        deltaKtokCached: 0
      }
    };

    expect(mapL2Report(report)).toEqual({});
  });

  it("keeps a complete rotating battery diagnostic rather than release-gating", () => {
    const report = {
      batteryVersion: "battery-v2",
      cells: l2CoverageCells(L2_V2_TASK_IDS),
      hubLift: {
        arms: ["hub-incumbent", "hub-off"],
        tasksCompared: 29,
        u: 49.3,
        deltaSuccessPp: 50,
        deltaKtokUncached: 0.67,
        deltaKtokCached: 0
      }
    };

    expect(mapL2Report(report)).toEqual({});
  });

  it("rejects complete reports from explicitly non-gating batteries", () => {
    expect(mapL2Report({
      batteryVersion: "battery-v9",
      cells: l2CoverageCells(L2_V9_TASK_IDS),
      hubLift: {
        arms: ["hub-incumbent", "hub-off"],
        tasksCompared: L2_V9_TASK_IDS.length,
        u: 49.3,
        deltaSuccessPp: 50,
        deltaKtokUncached: 0.67,
        deltaKtokCached: 0
      }
    })).toEqual({});
  });

  it("does not certify a known-shaped battery without an explicit coverage contract", () => {
    const report = {
      batteryVersion: "battery-v6",
      cells: l2CoverageCells(["l2-v6-task-01"]),
      hubLift: {
        arms: ["hub-incumbent", "hub-off"],
        tasksCompared: 1,
        u: 49.3,
        deltaSuccessPp: 50,
        deltaKtokUncached: 0.67,
        deltaKtokCached: 0
      }
    };

    expect(mapL2Report(report)).toEqual({});
  });

  it("maps an ineligible candidate report from candidateDelta, never standing hubLift", () => {
    const report = {
      runId: "r-candidate-fail",
      hubLift: {
        arms: ["hub-incumbent", "hub-off"],
        u: 49.3,
        deltaSuccessPp: 50,
        deltaKtokUncached: 0.67,
        deltaKtokCached: 0
      },
      candidateDelta: {
        arms: ["hub-candidate", "hub-incumbent"],
        u: -8.4,
        deltaSuccessPp: -10,
        deltaKtokUncached: 1.6,
        deltaKtokCached: 0
      },
      promotion: {
        eligible: false,
        reasons: ["candidate delta below promotion floor"]
      }
    };

    expect(mapL2Report(report)).toEqual({
      l2_candidate_u: -8.4,
      l2_candidate_delta_success_pp: -10,
      l2_candidate_ktok_uncached: 1.6
    });
  });

  it("keeps candidate contrast diagnostics even without a promotion verdict", () => {
    expect(mapL2Report({
      hubLift: { u: 49.3, deltaSuccessPp: 50, deltaKtokUncached: 0.67 },
      candidateDelta: { u: -8.4, deltaSuccessPp: -10, deltaKtokUncached: 1.6 }
    })).toEqual({
      l2_candidate_u: -8.4,
      l2_candidate_delta_success_pp: -10,
      l2_candidate_ktok_uncached: 1.6
    });
  });

  it("does not certify a known-battery candidate report when candidate coverage is partial", () => {
    expect(mapL2Report({
      batteryVersion: "battery-v1",
      cells: [
        ...l2CoverageCells(L2_V1_TASK_IDS, ["hub-incumbent", "hub-off"]),
        ...l2CoverageCells(L2_V1_TASK_IDS.slice(0, 13), ["hub-candidate", "hub-incumbent"])
      ],
      hubLift: {
        arms: ["hub-incumbent", "hub-off"],
        tasksCompared: 14,
        u: 49.3,
        deltaSuccessPp: 50,
        deltaKtokUncached: 0.67,
        deltaKtokCached: 0
      },
      candidateDelta: {
        arms: ["hub-candidate", "hub-incumbent"],
        tasksCompared: 13,
        u: 10.4,
        deltaSuccessPp: 12,
        deltaKtokUncached: 1.6,
        deltaKtokCached: 0
      },
      promotion: { eligible: true, reasons: [] }
    })).toEqual({});
  });

  it("maps a complete known-battery candidate report to report-only candidate keys", () => {
    expect(mapL2Report({
      batteryVersion: "battery-v1",
      cells: l2CoverageCells(L2_V1_TASK_IDS, ["hub-incumbent", "hub-off", "hub-candidate"]),
      hubLift: {
        arms: ["hub-incumbent", "hub-off"],
        tasksCompared: 14,
        u: 49.3,
        deltaSuccessPp: 50,
        deltaKtokUncached: 0.67,
        deltaKtokCached: 0
      },
      candidateDelta: {
        arms: ["hub-candidate", "hub-incumbent"],
        tasksCompared: 14,
        u: 10.4,
        deltaSuccessPp: 12,
        deltaKtokUncached: 1.6,
        deltaKtokCached: 0
      },
      promotion: { eligible: true, reasons: [] }
    })).toEqual({
      l2_candidate_u: 10.4,
      l2_candidate_delta_success_pp: 12,
      l2_candidate_ktok_uncached: 1.6
    });
  });

  it("lets candidateDelta win in a mixed report and leaves every health key absent", () => {
    expect(mapL2Report({
      hubLift: {
        u: 49.3,
        deltaSuccessPp: 50,
        deltaKtokUncached: 0.67,
        deltaKtokCached: 0
      },
      candidateDelta: {
        u: 3.2,
        deltaSuccessPp: 4,
        deltaKtokUncached: 0.8,
        deltaKtokCached: 0
      },
      promotion: { eligible: true, reasons: [] }
    })).toEqual({
      l2_candidate_u: 3.2,
      l2_candidate_delta_success_pp: 4,
      l2_candidate_ktok_uncached: 0.8
    });
  });

  it("throws the exact hard error when health mapping is forced on a candidate report", () => {
    const report = {
      hubLift: { u: 49.3, deltaSuccessPp: 50, deltaKtokUncached: 0.67 },
      candidateDelta: { u: 3.2, deltaSuccessPp: 4, deltaKtokUncached: 0.8 }
    };

    expect(() => mapL2HealthReport(report)).toThrow(
      new RegExp(`^${CANDIDATE_L2_HEALTH_MAPPING_ERROR.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`)
    );
  });

  it("recognizes a bare candidate-arm contrast as candidate evidence", () => {
    expect(mapL2Report({
      arms: ["hub-candidate", "hub-incumbent"],
      u: 2.5,
      deltaSuccessPp: 3,
      deltaKtokUncached: 0.4
    })).toEqual({
      l2_candidate_u: 2.5,
      l2_candidate_delta_success_pp: 3,
      l2_candidate_ktok_uncached: 0.4
    });
  });

  it("keeps candidate success diagnostics but omits token-priced candidate keys on token gaps", () => {
    expect(mapL2Report({
      candidateDelta: {
        arms: ["hub-candidate", "hub-incumbent"],
        u: 7.14,
        deltaSuccessPp: 8.5,
        deltaKtokUncached: 0,
        tokenGapCells: ["candidate-cell-1"]
      }
    })).toEqual({ l2_candidate_delta_success_pp: 8.5 });
  });

  // W-37-4: the candidate-vs-off absolute reference is a DIAGNOSTIC. It must be visible
  // on the candidate branch and must never reach a frozen health axis or floor.
  it("maps candidateVsOff into a report-only candidate key", () => {
    const out = mapL2Report({
      candidateDelta: {
        arms: ["hub-candidate", "hub-incumbent"],
        u: 3.2,
        deltaSuccessPp: 4,
        deltaKtokUncached: 0.8,
        deltaKtokCached: 0
      },
      candidateVsOff: {
        arms: ["hub-candidate", "hub-off"],
        u: -17.1,
        deltaSuccessPp: -15,
        deltaKtokUncached: 2.1,
        deltaKtokCached: 0
      }
    });

    expect(out).toEqual({
      l2_candidate_u: 3.2,
      l2_candidate_delta_success_pp: 4,
      l2_candidate_ktok_uncached: 0.8,
      l2_candidate_off_delta_success_pp: -15
    });
    for (const healthKey of ["l2_u", "l2_delta_success_pp", "l2_ktok_uncached", "l2_ktok_cached"]) {
      expect(out).not.toHaveProperty(healthKey);
    }
  });

  it("never lets the candidate-vs-off key reach a frozen spec axis or floor", () => {
    const specKeys = new Set<string>([
      ...SYSTEM_EVAL_SPEC.axes.map((axis) => axis.key),
      ...SYSTEM_EVAL_SPEC.floors.map((floor) => floor.key)
    ]);

    expect(specKeys.has("l2_candidate_off_delta_success_pp")).toBe(false);
  });

  it("ignores a stray candidateVsOff on a standing-health report", () => {
    const out = mapL2Report({
      hubLift: { u: 1, deltaSuccessPp: 8, deltaKtokUncached: 5 },
      candidateVsOff: { arms: ["hub-candidate", "hub-off"], deltaSuccessPp: -15 }
    });

    expect(out).toEqual({ l2_u: 1, l2_delta_success_pp: 8, l2_ktok_uncached: 5 });
    expect(out).not.toHaveProperty("l2_candidate_off_delta_success_pp");
  });

  it("omits the candidate-vs-off key when the contrast reports no success delta", () => {
    expect(mapL2Report({
      candidateDelta: { arms: ["hub-candidate", "hub-incumbent"], deltaSuccessPp: 4 },
      candidateVsOff: { arms: ["hub-candidate", "hub-off"] }
    })).toEqual({ l2_candidate_delta_success_pp: 4 });
  });

  it("accepts a bare L2ArmContrast object (no hubLift wrapper)", () => {
    expect(mapL2Report({ u: 3, deltaSuccessPp: 9, deltaKtokUncached: 2 })).toEqual({
      l2_u: 3,
      l2_delta_success_pp: 9,
      l2_ktok_uncached: 2
    });
  });

  it("omits missing fields (cached absent) and never throws", () => {
    const out = mapL2Report({ hubLift: { u: 1, deltaSuccessPp: 8, deltaKtokUncached: 5 } });
    expect(out).toEqual({ l2_u: 1, l2_delta_success_pp: 8, l2_ktok_uncached: 5 });
    expect(out).not.toHaveProperty("l2_ktok_cached");
  });

  it("keeps the success floor but omits token-priced axes when the contrast has token gaps", () => {
    const out = mapL2Report({
      hubLift: {
        u: 7.14,
        deltaSuccessPp: 8.5,
        deltaKtokUncached: 0,
        deltaKtokCached: 0,
        tokenGapCells: ["cell-1"]
      }
    });
    expect(out).toEqual({ l2_delta_success_pp: 8.5 });
  });

  it("tolerates non-object / null input", () => {
    expect(mapL2Report(null)).toEqual({});
    expect(mapL2Report(undefined)).toEqual({});
    expect(mapL2Report(42)).toEqual({});
  });

  it("ignores non-finite numeric fields", () => {
    expect(mapL2Report({ hubLift: { u: Number.NaN, deltaSuccessPp: 8 } })).toEqual({
      l2_delta_success_pp: 8
    });
  });
});

describe("mapColdStartReport", () => {
  it("maps warm.p50 to cli_cold_start_p50", () => {
    expect(mapColdStartReport({ scenario: "cli.session-start", warm: { p50: 1183, p95: 1300 } })).toEqual({
      cli_cold_start_p50: 1183
    });
  });

  it("falls back to a top-level p50", () => {
    expect(mapColdStartReport({ p50: 900 })).toEqual({ cli_cold_start_p50: 900 });
  });

  it("does not ingest warm p50 from a failed cold-start report", () => {
    expect(mapColdStartReport({
      scenario: "cli.session-start",
      cold: { ms: 1400, ok: false },
      warm: { p50: 850 },
      error: "cold exit=1"
    })).toEqual({});
  });

  it("omits when no p50 present", () => {
    expect(mapColdStartReport({ scenario: "x", cold: { ms: 1200 } })).toEqual({});
  });

  it("tolerates non-object input", () => {
    expect(mapColdStartReport(null)).toEqual({});
    expect(mapColdStartReport("nope")).toEqual({});
  });
});

describe("mapHookLatencyReport", () => {
  it("maps warm.p50 and hotPath.p50 to the two CLI hook axes", () => {
    expect(mapHookLatencyReport({ warm: { p50: 239 }, hotPath: { p50: 2.64 } })).toEqual({
      cli_hook_warm_p50: 239,
      cli_hook_hotpath_p50: 2.64
    });
  });

  it("accepts alternate field spellings (warmProcessP50 / hotpath / *_p50)", () => {
    expect(mapHookLatencyReport({ warmProcessP50: 200, hotpath: { p50: 1.1 } })).toEqual({
      cli_hook_warm_p50: 200,
      cli_hook_hotpath_p50: 1.1
    });
    expect(mapHookLatencyReport({ warm_p50: 210, hotpath_p50: 0.9 })).toEqual({
      cli_hook_warm_p50: 210,
      cli_hook_hotpath_p50: 0.9
    });
  });

  it("omits whichever side is missing", () => {
    expect(mapHookLatencyReport({ warm: { p50: 239 } })).toEqual({ cli_hook_warm_p50: 239 });
    expect(mapHookLatencyReport({ hotPath: { p50: 2 } })).toEqual({ cli_hook_hotpath_p50: 2 });
  });

  it("does not ingest source-fallback hook reports as deployed hook latency", () => {
    expect(mapHookLatencyReport({
      freshness: { expectedMode: "source", bundleFresh: false, distFresh: false },
      warm: { p50: 303.6 },
      hotPath: { p50: 2.02 }
    })).toEqual({});
  });

  it("does not ingest hook latency reports that failed zero-network proof", () => {
    expect(mapHookLatencyReport({
      freshness: { expectedMode: "bundle", bundleFresh: true, distFresh: true },
      warm: { p50: 180 },
      hotPath: { p50: 1.8 },
      zeroNetwork: false,
      error: null
    })).toEqual({});
  });

  it("does not ingest hook latency reports with process errors", () => {
    expect(mapHookLatencyReport({
      freshness: { expectedMode: "bundle", bundleFresh: true, distFresh: true },
      warm: { p50: 180 },
      hotPath: { p50: 1.8 },
      zeroNetwork: true,
      error: "hook-pretool exit=1"
    })).toEqual({});
  });

  it("maps the exact object shape `bench-hook-latency.mjs --json` emits", () => {
    // Mirrors the script's report literal (apps/cli/scripts/bench-hook-latency.mjs): warm =
    // the hook-prompt warm series (heaviest felt latency), hotPath = the isolated local-first
    // hot path. The richer sibling fields (commands/coldPrompt/zeroNetwork) are ignored.
    const emitted = {
      scenario: "cli.hook-latency",
      entry: "apps/cli/bin/dev-hook.mjs",
      freshness: { expectedMode: "bundle", bundleFresh: true, distFresh: true },
      warm: { p50: 220.44, p90: 222.19, p99: 222.19, min: 218.55, max: 222.19, n: 40 },
      hotPath: { p50: 2.61, p99: 3.57, n: 300 },
      commands: {
        "hook-prompt": { p50: 220.44, min: 218.55, p90: 222.19 },
        "hook-pretool": { p50: 188.01, min: 186 },
        "hook-posttool": { p50: 195.56, min: 194.68 }
      },
      coldPrompt: { p50: 185.4, min: 185.38 },
      zeroNetwork: true,
      error: null
    };
    expect(mapHookLatencyReport(emitted)).toEqual({
      cli_hook_warm_p50: 220.44,
      cli_hook_hotpath_p50: 2.61
    });
  });

  it("tolerates non-object input", () => {
    expect(mapHookLatencyReport(undefined)).toEqual({});
  });
});

describe("mapBenchLatencyReport", () => {
  it("maps the context bundle-frame avg from a bench-latency-run report envelope", () => {
    const report = {
      runId: "bench_latency_123",
      scenarios: [
        { name: "retrieval.mem0-vector-boot", status: "ok" },
        { name: "retrieval.host-vector-cache-boot", status: "ok" }
      ],
      report: {
        aggregates: [
          { unitName: "context.bundle", avgMs: 6.14 },
          { unitName: LATENCY_BUNDLE_FRAME_UNIT, count: 4, avgMs: 21.295, p50Ms: 16.395 }
        ]
      }
    };
    expect(mapBenchLatencyReport(report)).toEqual({ latency_bundle_frame_avg: 21.295 });
  });

  it("accepts a bare bench-latency-report body", () => {
    expect(
      mapBenchLatencyReport({
        spans: [
          { unitName: "bench-latency.retrieval.mem0-vector-boot", status: "ok" },
          { unitName: "bench-latency.retrieval.host-vector-cache-boot", status: "ok" }
        ],
        aggregates: [{ unitName: LATENCY_BUNDLE_FRAME_UNIT, avgMs: 40.9 }]
      })
    ).toEqual({ latency_bundle_frame_avg: 40.9 });
  });

  it("does not ingest aggregate latency when product-default retrieval coverage is missing", () => {
    expect(
      mapBenchLatencyReport({
        scenarios: [{ name: "context.bundle-frame", status: "ok" }],
        report: {
          aggregates: [{ unitName: LATENCY_BUNDLE_FRAME_UNIT, avgMs: 33.5 }]
        }
      })
    ).toEqual({});
  });

  it("does not ingest aggregate latency from a run with failed scenarios", () => {
    expect(
      mapBenchLatencyReport({
        failedScenarioCount: 1,
        scenarios: [{ name: "context.bundle-frame", status: "error" }],
        report: {
          aggregates: [{ unitName: LATENCY_BUNDLE_FRAME_UNIT, avgMs: 5 }]
        }
      })
    ).toEqual({});
  });

  it("does not ingest aggregate latency when scenario payloads or spans report errors", () => {
    expect(
      mapBenchLatencyReport({
        scenarios: [{ name: "context.bundle-frame", status: "error" }],
        report: {
          aggregates: [{ unitName: LATENCY_BUNDLE_FRAME_UNIT, avgMs: 5 }]
        }
      })
    ).toEqual({});

    expect(
      mapBenchLatencyReport({
        report: {
          spans: [{ unitName: LATENCY_BUNDLE_FRAME_UNIT, status: "error", durationMs: 5 }],
          aggregates: [{ unitName: LATENCY_BUNDLE_FRAME_UNIT, avgMs: 5 }]
        }
      })
    ).toEqual({});
  });

  it("omits missing or non-finite aggregate values", () => {
    expect(mapBenchLatencyReport({ report: { aggregates: [{ unitName: "context.bundle", avgMs: 6 }] } })).toEqual({});
    expect(
      mapBenchLatencyReport({
        spans: [
          { unitName: "bench-latency.retrieval.mem0-vector-boot", status: "ok" },
          { unitName: "bench-latency.retrieval.host-vector-cache-boot", status: "ok" }
        ],
        aggregates: [{ unitName: LATENCY_BUNDLE_FRAME_UNIT, avgMs: Number.NaN }]
      })
    ).toEqual({});
    expect(mapBenchLatencyReport(null)).toEqual({});
  });
});

describe("mapWebBudgetReport", () => {
  it("does not turn a passing-looking route row into unverified release evidence", () => {
    const report = {
      ok: true,
      results: [
        { route: "/app/command-center/page", kib: 600 },
        { route: WEB_FIRST_LOAD_ROUTE, kib: 841, pass: true },
        { route: "/app/graph/page", kib: 790 }
      ]
    };
    expect(mapWebBudgetReport(report)).toEqual({});
  });

  it("does not ingest failed web budget reports or failed route rows", () => {
    expect(
      mapWebBudgetReport({
        ok: false,
        results: [{ route: WEB_FIRST_LOAD_ROUTE, kib: 841, pass: true }]
      })
    ).toEqual({});

    expect(
      mapWebBudgetReport({
        ok: true,
        results: [{ route: WEB_FIRST_LOAD_ROUTE, kib: 841, pass: false }]
      })
    ).toEqual({});

    expect(
      mapWebBudgetReport({
        ok: true,
        results: [{ route: WEB_FIRST_LOAD_ROUTE, kib: 0, missing: true, pass: false }]
      })
    ).toEqual({});
  });

  it("does not accept bare top-level raw web numbers", () => {
    expect(mapWebBudgetReport({ kib: 500 })).toEqual({});
    expect(mapWebBudgetReport({ web_first_load_js_kb: 480 })).toEqual({});
  });

  it("omits when the /app/layout route is absent and no fallback", () => {
    expect(mapWebBudgetReport({ results: [{ route: "/app/graph/page", kib: 790 }] })).toEqual({});
  });

  it("does not fall back to top-level kib when structured rows omit /app/layout", () => {
    expect(mapWebBudgetReport({
      ok: true,
      kib: 123,
      results: [{ route: "/app/graph/page", kib: 790, pass: true }]
    })).toEqual({});
  });

  it("tolerates non-object / missing input", () => {
    expect(mapWebBudgetReport(null)).toEqual({});
    expect(mapWebBudgetReport({ results: "bad" })).toEqual({});
  });
});

describe("mapFrontendReport", () => {
  const requiredProfiles = ["desktop", "mobile", "reduced-motion", "throttled"] as const;
  const requiredCacheModes = ["cold", "warm"] as const;
  const fullGateEvidence = {
    server: { startedByBenchmark: true, webMode: "build" },
    routes: { discoveredRouteCount: 2, selectedRouteCount: 2 },
    reps: 1,
    cacheModes: [...requiredCacheModes],
    profiles: [...requiredProfiles],
    apiProbes: { enabled: true, plannedCount: 6, completedCount: 6 },
    expectedFlowCount: 16
  };

  function frontendReport(evidence: unknown = fullGateEvidence): any {
    const routeSpecs = [
      {
        id: "command-center",
        path: "/command-center",
        area: "command-center",
        sourceFile: "apps/web/app/app/command-center/page.tsx",
        origin: "hub",
        authState: "authenticated",
        dynamic: false,
        dashboardDomains: ["command-center"],
        apiDependencies: ["/api/dashboards/command-center"]
      },
      {
        id: "documents",
        path: "/documents",
        area: "knowledge",
        sourceFile: "apps/web/app/app/documents/page.tsx",
        origin: "hub",
        authState: "authenticated",
        dynamic: false,
        dashboardDomains: ["documents"],
        apiDependencies: ["/api/dashboards/documents"]
      }
    ];
    const flows = routeSpecs.flatMap((route) =>
      requiredProfiles.flatMap((profile) =>
        requiredCacheModes.map((cacheMode) => ({
          id: `${route.id}.${profile}.${cacheMode}.r0`,
          route,
          rep: 0,
          cacheMode,
          profile,
          status: "ok",
          startedAt: "2026-07-07T00:00:00.000Z",
          durationMs: 50,
          steps: [{
            id: `${route.id}.${profile}.${cacheMode}.load`,
            name: "load",
            kind: "load",
            status: "ok",
            startedAt: "2026-07-07T00:00:00.000Z",
            durationMs: 50,
            route: route.path,
            cacheMode,
            profile,
            segments: { networkMs: 10, scriptMs: 10, renderMs: 10, paintMs: 5, idleMs: 15 },
            webVitals: { LCP: 72, TTFB: 15 },
            networkRequests: [],
            networkRequestCount: 0,
            assetWeight: { jsBytes: 0, cssBytes: 0, imageBytes: 0, fontBytes: 0, otherBytes: 0, totalBytes: 0, decodedBytes: 0 },
            transferBytes: 0,
            longTaskCount: 0,
            totalBlockingTimeMs: 0,
            smoothness: { longAnimationFrameCount: 0, totalLongAnimationFrameMs: 0, maxLongAnimationFrameMs: 0 },
            consoleErrors: [],
            pageErrors: [],
            requestFailures: []
          }]
        }))
      )
    );
    const flowMultiplier = requiredProfiles.length * requiredCacheModes.length;
    return {
      evidence,
      routeCount: 2,
      flowCount: 16,
      coverage: {
        routeCount: 2,
        profileCount: 4,
        flowCount: 16,
        failedFlowCount: 0,
        apiProbeCount: 6,
        failedApiProbeCount: 0,
        stepKinds: { load: 16, "soft-nav": 0, interaction: 0 },
        interactionActions: {},
        profiles: requiredProfiles.map((profile) => ({ profile, flowCount: 4, failedFlowCount: 0, stepCount: 4, apiProbeCount: 6 })),
        routesByArea: [
          { area: "command-center", routeCount: 1, flowCount: flowMultiplier, failedFlowCount: 0, dashboardDomains: ["command-center"], apiDependencies: ["/api/dashboards/command-center"] },
          { area: "knowledge", routeCount: 1, flowCount: flowMultiplier, failedFlowCount: 0, dashboardDomains: ["documents"], apiDependencies: ["/api/dashboards/documents"] }
        ],
        boundaryCoverage: { routesWithLoadingBoundary: 2, routesWithErrorBoundary: 1, routesWithClientComponents: 2 },
        dashboardDomains: [
          { domain: "command-center", routeCount: 1, flowCount: flowMultiplier },
          { domain: "documents", routeCount: 1, flowCount: flowMultiplier }
        ],
        apiDependencies: [
          { path: "/api/dashboards/command-center", routeCount: 1, observedRequestCount: 0, probeCount: 1 },
          { path: "/api/dashboards/documents", routeCount: 1, observedRequestCount: 0, probeCount: 1 }
        ],
        apiProbes: {
          bySource: [
            { source: "route-metadata", probeCount: 2, failedProbeCount: 0 },
            { source: "dashboard-domain", probeCount: 2, failedProbeCount: 0 },
            { source: "core-api", probeCount: 2, failedProbeCount: 0 }
          ],
          statusClasses: { "2xx": 6 },
          routesWithProbeCoverage: 2
        },
        serverTiming: { requestCount: 0, metricCount: 0, routesWithServerTiming: 0 },
        smoothness: { longAnimationFrameCount: 0, routesWithLongAnimationFrames: 0, maxLongAnimationFrameMs: 0 }
      },
      fullGate: {
        ready: true,
        reasons: [],
        required: {
          routeCount: 2,
          flowCount: 16,
          reps: 1,
          cacheModes: [...requiredCacheModes],
          profiles: [...requiredProfiles],
          apiProbeCount: 6,
          apiProbeSources: ["route-metadata", "dashboard-domain", "core-api"]
        },
        observed: {
          routeCount: 2,
          flowCount: 16,
          failedFlowCount: 0,
          apiProbeCount: 6,
          failedApiProbeCount: 0,
          routeAreaCount: 2,
          dashboardDomainCount: 2,
          apiDependencyCount: 2,
          routesWithProbeCoverage: 2,
          profileFlowCounts: { desktop: 4, mobile: 4, "reduced-motion": 4, throttled: 4 },
          cacheModeFlowCounts: { cold: 8, warm: 8 },
          apiProbeSourceCounts: { "route-metadata": 2, "dashboard-domain": 2, "core-api": 2 },
          staleChunkFailureCount: 0,
          infrastructureFailureCount: 0
        },
        failureSamples: []
      },
      flows,
      apiProbes: [],
      metricSummaries: [
        { metric: "web-vital.FCP", unit: "ms", p50: 60 },
        { metric: "web-vital.LCP", unit: "ms", p50: 72 },
        { metric: "web-vital.TTFB", unit: "ms", p50: 15 }
      ]
    };
  }

  it("maps web-vital.LCP/TTFB p50 from a full run result (.frontend.metricSummaries)", () => {
    const report = {
      suite: "frontend-ux",
      failedScenarioCount: 0,
      frontend: frontendReport()
    };
    expect(mapFrontendReport(report)).toEqual({ web_lcp_p50: 72, web_ttfb_p50: 15 });
  });

  it("accepts a bare report only when it carries full-gate evidence", () => {
    expect(mapFrontendReport(frontendReport())).toEqual({ web_lcp_p50: 72, web_ttfb_p50: 15 });
  });

  it("omits a vital that is absent", () => {
    expect(
      mapFrontendReport({
        ...frontendReport(),
        metricSummaries: [{ metric: "web-vital.TTFB", p50: 9 }]
      })
    ).toEqual({ web_ttfb_p50: 9 });
  });

  it("rejects frontend reports that cannot prove build-mode full-gate breadth", () => {
    const cases = [
      [{ ...fullGateEvidence, server: { startedByBenchmark: true, webMode: "dev" } }, "dev mode"],
      [{ ...fullGateEvidence, server: { startedByBenchmark: false, webMode: "build" } }, "external server"],
      [{ ...fullGateEvidence, routes: { discoveredRouteCount: 2, selectedRouteCount: 1, routeLimit: 1 } }, "route-limited"],
      [{ ...fullGateEvidence, routes: { discoveredRouteCount: 2, selectedRouteCount: 2, routeFilter: "activity" } }, "route-filtered"],
      [{ ...fullGateEvidence, cacheModes: ["warm"] }, "cache-limited"],
      [{ ...fullGateEvidence, profiles: ["desktop"] }, "profile-limited"],
      [{ ...fullGateEvidence, apiProbes: { enabled: false, plannedCount: 0, completedCount: 0 } }, "api disabled"],
      [{ ...fullGateEvidence, apiProbes: { enabled: true, plannedCount: 6, completedCount: 6, limit: 4 } }, "api-limited"],
      [{ ...fullGateEvidence, apiProbes: { enabled: true, plannedCount: 6, completedCount: 5 } }, "api incomplete"],
      [{ ...fullGateEvidence, routes: { discoveredRouteCount: 2, selectedRouteCount: 2 } }, "route-count mismatch"],
      [{ ...fullGateEvidence, apiProbes: { enabled: true, plannedCount: 6, completedCount: 6 } }, "coverage api count mismatch"],
      [{ ...fullGateEvidence, expectedFlowCount: 16 }, "flow-count mismatch"]
    ] as const;

    for (const [evidence, label] of cases) {
      const report = frontendReport(evidence);
      if (label === "route-count mismatch") {
        report.routeCount = 11;
      }
      if (label === "coverage api count mismatch") {
        report.coverage.apiProbeCount = 23;
      }
      if (label === "flow-count mismatch") {
        report.flowCount = 95;
      }
      expect(mapFrontendReport(report)).toEqual({});
    }
  });

  it("rejects legacy reports with no full-gate evidence", () => {
    expect(mapFrontendReport({ metricSummaries: [{ metric: "web-vital.LCP", p50: 50 }] })).toEqual({});
  });

  it("rejects frontend reports whose evidence counts disagree with report counts", () => {
    expect(mapFrontendReport({
      ...frontendReport(),
      routeCount: 11
    })).toEqual({});
    expect(mapFrontendReport({
      ...frontendReport(),
      coverage: { apiProbeCount: 23, failedFlowCount: 0, failedApiProbeCount: 0 }
    })).toEqual({});
    expect(mapFrontendReport({
      ...frontendReport(),
      evidence: {
        ...fullGateEvidence,
        routes: { discoveredRouteCount: 0, selectedRouteCount: 0 }
      }
    })).toEqual({});
  });

  it("rejects reports missing route area, domain, or API source coverage", () => {
    expect(mapFrontendReport({
      ...frontendReport(),
      coverage: { ...frontendReport().coverage, routesByArea: [] }
    })).toEqual({});
    expect(mapFrontendReport({
      ...frontendReport(),
      coverage: { ...frontendReport().coverage, dashboardDomains: [] }
    })).toEqual({});
    expect(mapFrontendReport({
      ...frontendReport(),
      coverage: {
        ...frontendReport().coverage,
        apiProbes: {
          ...frontendReport().coverage.apiProbes,
          bySource: [
            { source: "dashboard-domain", probeCount: 2, failedProbeCount: 0 },
            { source: "core-api", probeCount: 2, failedProbeCount: 0 }
          ]
        }
      }
    })).toEqual({});
  });

  it("rejects reports missing a concrete route/profile/cache flow matrix", () => {
    const report = frontendReport();
    report.flows = report.flows.filter((flow: any) => !(flow.route.id === "documents" && flow.profile === "mobile" && flow.cacheMode === "warm"));
    report.flowCount = report.flows.length;
    report.coverage = { ...report.coverage, flowCount: report.flows.length };
    expect(mapFrontendReport(report)).toEqual({});
  });

  it("rejects stale chunk and infrastructure failures even when vitals are present", () => {
    const report = frontendReport();
    report.flows[0]!.status = "error";
    report.flows[0]!.error = "ChunkLoadError: Loading chunk 6289 failed for /_next/static/chunks/6289.js";
    report.fullGate = {
      ...report.fullGate,
      ready: false,
      reasons: ["infra:stale-chunk-failure"],
      observed: { ...report.fullGate.observed, staleChunkFailureCount: 1, infrastructureFailureCount: 1 },
      failureSamples: [report.flows[0]!.error]
    };
    expect(mapFrontendReport(report)).toEqual({});

    const networkReport = frontendReport();
    networkReport.flows[0]!.steps[0]!.requestFailures = ["GET http://app.localhost:3091/activity: net::ERR_EMPTY_RESPONSE"];
    expect(mapFrontendReport(networkReport)).toEqual({});
  });

  it("honors explicit fullGate diagnostics when the report marks itself not certifiable", () => {
    expect(mapFrontendReport({
      ...frontendReport(),
      fullGate: {
        ...frontendReport().fullGate,
        ready: false,
        reasons: ["coverage:no-dashboard-domains"]
      }
    })).toEqual({});
  });

  it("does not ingest fast vitals from a run with failed frontend scenarios", () => {
    expect(
      mapFrontendReport({
        failedScenarioCount: 1,
        frontend: frontendReport()
      })
    ).toEqual({});
  });

  it("does not ingest vitals from a bare frontend report with failed flow or API probe coverage", () => {
    expect(
      mapFrontendReport({
        ...frontendReport(),
        coverage: { failedFlowCount: 1, failedApiProbeCount: 0 },
        metricSummaries: [
          { metric: "web-vital.LCP", p50: 40 },
          { metric: "web-vital.TTFB", p50: 6 }
        ]
      })
    ).toEqual({});
    expect(
      mapFrontendReport({
        ...frontendReport(),
        coverage: { failedFlowCount: 0, failedApiProbeCount: 1 },
        metricSummaries: [
          { metric: "web-vital.LCP", p50: 40 },
          { metric: "web-vital.TTFB", p50: 6 }
        ]
      })
    ).toEqual({});
  });

  it("tolerates missing metricSummaries / non-object input", () => {
    expect(mapFrontendReport({ frontend: {} })).toEqual({});
    expect(mapFrontendReport(null)).toEqual({});
  });
});

describe("mapGovernanceReport", () => {
  function fullGovernanceReport(classifierNumber: 1 | 2 | 3 = 1): Record<string, unknown> {
    const hasIndependentRouting = classifierNumber >= 2;
    return {
      version: `governance-eligibility.v${classifierNumber}`,
      classifierVersion: `gov-eligibility.v${classifierNumber}`,
      ratioSignalsSound: true,
      counts: {
        totalN: 7,
        eligibleN: 4,
        ineligibleN: 2,
        unknownN: 1,
        governedN: 2,
        ...(hasIndependentRouting ? {
          governedEligibleN: 2,
          governedIneligibleN: 0,
          bypassedEligibleN: 2
        } : {}),
        nativeEgressReadN: 1,
        approvalRequiredN: 2,
        approvalSatisfiedN: 1,
        executedEligibleN: 4,
        terminalReceiptN: 3
      },
      metrics: {
        eligibleCoverage: 0.5,
        bypassRate: 0.5,
        routingPrecision: 1,
        unnecessaryGovernance: 0,
        approvalCompliance: 0.5,
        receiptCompleteness: 0.75
      },
      legacyGovernedShare: 0.136
    };
  }

  it("keeps v1 reachable while omitting its structurally degenerate routing axes", () => {
    expect(mapGovernanceReport(fullGovernanceReport())).toEqual({
      gov_classifier_v: 1,
      gov_total_n: 7,
      gov_eligible_n: 4,
      gov_ineligible_n: 2,
      gov_unknown_n: 1,
      gov_governed_n: 2,
      gov_native_egress_read_n: 1,
      gov_approval_required_n: 2,
      gov_approval_satisfied_n: 1,
      gov_executed_eligible_n: 4,
      gov_terminal_receipt_n: 3,
      gov_eligible_coverage: 0.5,
      gov_bypass_rate: 0.5,
      gov_approval_compliance: 0.5,
      gov_receipt_completeness: 0.75,
      gov_legacy_governed_share: 0.136
    });
  });

  it("maps a complete v2 report with independently observed routing counts and ratios", () => {
    expect(mapGovernanceReport(fullGovernanceReport(2))).toEqual({
      gov_classifier_v: 2,
      gov_total_n: 7,
      gov_eligible_n: 4,
      gov_ineligible_n: 2,
      gov_unknown_n: 1,
      gov_governed_n: 2,
      gov_governed_eligible_n: 2,
      gov_governed_ineligible_n: 0,
      gov_bypassed_eligible_n: 2,
      gov_native_egress_read_n: 1,
      gov_approval_required_n: 2,
      gov_approval_satisfied_n: 1,
      gov_executed_eligible_n: 4,
      gov_terminal_receipt_n: 3,
      gov_eligible_coverage: 0.5,
      gov_bypass_rate: 0.5,
      gov_routing_precision: 1,
      gov_unnecessary_governance: 0,
      gov_approval_compliance: 0.5,
      gov_receipt_completeness: 0.75,
      gov_legacy_governed_share: 0.136
    });
  });

  it("accepts v3 separately from legacy denominators", () => {
    expect(mapGovernanceReport(fullGovernanceReport(3))).toMatchObject({
      gov_classifier_v: 3,
      gov_eligible_n: 4,
      gov_governed_eligible_n: 2
    });
  });

  it("accepts v2 governed traffic larger than the eligible population when counts remain coherent", () => {
    const report = fullGovernanceReport(2);
    report.counts = {
      totalN: 6,
      eligibleN: 2,
      ineligibleN: 3,
      unknownN: 1,
      governedN: 4,
      governedEligibleN: 1,
      governedIneligibleN: 2,
      bypassedEligibleN: 1,
      nativeEgressReadN: 1,
      approvalRequiredN: 1,
      approvalSatisfiedN: 1,
      executedEligibleN: 2,
      terminalReceiptN: 2
    };
    report.metrics = {
      eligibleCoverage: 0.5,
      bypassRate: 0.5,
      routingPrecision: 0.25,
      unnecessaryGovernance: 0.6667,
      approvalCompliance: 1,
      receiptCompleteness: 1
    };
    expect(mapGovernanceReport(report)).toMatchObject({
      gov_eligible_n: 2,
      gov_governed_n: 4,
      gov_governed_ineligible_n: 2,
      gov_routing_precision: 0.25,
      gov_unnecessary_governance: 0.6667
    });
  });

  it("requires complete, coherent v2 routing intersections", () => {
    const missingIntersection = fullGovernanceReport(2);
    delete (missingIntersection.counts as Record<string, unknown>).bypassedEligibleN;

    const impossibleIntersection = fullGovernanceReport(2);
    impossibleIntersection.counts = {
      totalN: 6,
      eligibleN: 2,
      ineligibleN: 3,
      unknownN: 1,
      governedN: 4,
      governedEligibleN: 1,
      governedIneligibleN: 2,
      // All coarse totals are legal, but GE + bypass must partition E.
      bypassedEligibleN: 0
    };

    expect(mapGovernanceReport(missingIntersection)).toEqual({});
    expect(mapGovernanceReport(impossibleIntersection)).toEqual({});
  });

  it("keeps empty denominators absent while preserving honest zero counts", () => {
    const report = fullGovernanceReport();
    report.counts = {
      totalN: 0,
      eligibleN: 0,
      ineligibleN: 0,
      unknownN: 0,
      governedN: 0,
      nativeEgressReadN: 0,
      approvalRequiredN: 0,
      approvalSatisfiedN: 0,
      executedEligibleN: 0,
      terminalReceiptN: 0
    };
    // Sabotage the fixture with flattering zeros: count denominators still win.
    report.metrics = {
      eligibleCoverage: 0,
      bypassRate: 0,
      routingPrecision: 0,
      unnecessaryGovernance: 0,
      approvalCompliance: 0,
      receiptCompleteness: 0
    };
    report.legacyGovernedShare = null;
    const out = mapGovernanceReport(report);
    expect(out).toMatchObject({
      gov_classifier_v: 1,
      gov_total_n: 0,
      gov_eligible_n: 0,
      gov_ineligible_n: 0,
      gov_unknown_n: 0,
      gov_governed_n: 0
    });
    expect(out).not.toHaveProperty("gov_eligible_coverage");
    expect(out).not.toHaveProperty("gov_approval_compliance");
    expect(out).not.toHaveProperty("gov_receipt_completeness");
    expect(out).not.toHaveProperty("gov_legacy_governed_share");
  });

  it("reports unknown-heavy counts but omits every unsound new ratio", () => {
    const report = fullGovernanceReport();
    // Even a malformed producer claim cannot override the count-derived tripwire.
    report.ratioSignalsSound = true;
    report.counts = {
      totalN: 10,
      eligibleN: 1,
      ineligibleN: 1,
      unknownN: 8,
      governedN: 0,
      nativeEgressReadN: 1,
      approvalRequiredN: 0,
      approvalSatisfiedN: 0,
      executedEligibleN: 1,
      terminalReceiptN: 1
    };
    const out = mapGovernanceReport(report);
    expect(out.gov_unknown_n).toBe(8);
    expect(out.gov_legacy_governed_share).toBe(0.136);
    for (const key of [
      "gov_eligible_coverage",
      "gov_bypass_rate",
      "gov_routing_precision",
      "gov_unnecessary_governance",
      "gov_approval_compliance",
      "gov_receipt_completeness"
    ]) {
      expect(out).not.toHaveProperty(key);
    }
  });

  it("omits missing-signal axes rather than converting them to zero", () => {
    const report = fullGovernanceReport();
    report.metrics = {
      eligibleCoverage: 0.5,
      bypassRate: 0.5,
      routingPrecision: 1,
      unnecessaryGovernance: 0,
      approvalCompliance: null
    };
    const out = mapGovernanceReport(report);
    expect(out.gov_eligible_coverage).toBe(0.5);
    expect(out).not.toHaveProperty("gov_unnecessary_governance");
    expect(out).not.toHaveProperty("gov_approval_compliance");
    expect(out).not.toHaveProperty("gov_receipt_completeness");
  });

  it.each([
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["null", null],
    ["n/a", "n/a"],
    ["boolean", false],
    ["out-of-range", 1.01]
  ])("omits %s ratio telemetry", (_label, invalid) => {
    const report = fullGovernanceReport();
    report.metrics = {
      eligibleCoverage: invalid,
      bypassRate: invalid,
      routingPrecision: invalid,
      unnecessaryGovernance: invalid,
      approvalCompliance: invalid,
      receiptCompleteness: invalid
    };
    report.legacyGovernedShare = invalid;
    const out = mapGovernanceReport(report);
    expect(out).not.toHaveProperty("gov_eligible_coverage");
    expect(out).not.toHaveProperty("gov_bypass_rate");
    expect(out).not.toHaveProperty("gov_routing_precision");
    expect(out).not.toHaveProperty("gov_unnecessary_governance");
    expect(out).not.toHaveProperty("gov_approval_compliance");
    expect(out).not.toHaveProperty("gov_receipt_completeness");
    expect(out).not.toHaveProperty("gov_legacy_governed_share");
  });

  it("fails closed on missing/mismatched versions, report errors, partial counts, or inconsistent totals", () => {
    const noVersion = fullGovernanceReport();
    delete noVersion.classifierVersion;
    const mismatchedVersion = fullGovernanceReport(2);
    mismatchedVersion.classifierVersion = "gov-eligibility.v1";
    const errored = { ...fullGovernanceReport(), error: "fixture failed" };
    const partial = fullGovernanceReport();
    partial.counts = { totalN: 1, eligibleN: 1 };
    const inconsistent = fullGovernanceReport();
    inconsistent.counts = {
      totalN: 99,
      eligibleN: 4,
      ineligibleN: 2,
      unknownN: 1,
      governedN: 2
    };
    const impossibleV1RoutingPopulation = fullGovernanceReport();
    impossibleV1RoutingPopulation.counts = {
      totalN: 7,
      eligibleN: 1,
      ineligibleN: 5,
      unknownN: 1,
      governedN: 2
    };
    const impossibleRoutingPopulation = fullGovernanceReport(2);
    impossibleRoutingPopulation.counts = {
      totalN: 7,
      eligibleN: 4,
      ineligibleN: 2,
      unknownN: 1,
      governedN: 8,
      governedEligibleN: 2,
      governedIneligibleN: 2,
      bypassedEligibleN: 2
    };
    expect(mapGovernanceReport(noVersion)).toEqual({});
    expect(mapGovernanceReport(mismatchedVersion)).toEqual({});
    expect(mapGovernanceReport(errored)).toEqual({});
    expect(mapGovernanceReport(partial)).toEqual({});
    expect(mapGovernanceReport(inconsistent)).toEqual({});
    expect(mapGovernanceReport(impossibleV1RoutingPopulation)).toEqual({});
    expect(mapGovernanceReport(impossibleRoutingPopulation)).toEqual({});
    expect(mapGovernanceReport(null)).toEqual({});
  });

  it("keeps all gov_* outputs diagnostic-only and outside the frozen spec", () => {
    const specKeys = new Set([
      ...SYSTEM_EVAL_SPEC.axes.map((axis) => axis.key),
      ...SYSTEM_EVAL_SPEC.floors.map((floor) => floor.key)
    ]);
    for (const report of [fullGovernanceReport(), fullGovernanceReport(2)]) {
      for (const key of Object.keys(mapGovernanceReport(report))) {
        expect(key.startsWith("gov_")).toBe(true);
        expect(specKeys.has(key)).toBe(false);
      }
    }
  });

  it("reaches measure-all through --governance without entering the frozen score", () => {
    const governanceReport = fullGovernanceReport(2);
    governanceReport.freshness = { expectedMode: "source", bundleFresh: false };
    const parsed = parseMeasureAllArgs([
      "--governance", "/governance.json",
      "--measurements", "/manual.json"
    ]);
    expect(parsed.governancePath).toBe("/governance.json");

    const out = runMeasureAll(
      {
        ...parsed,
        noAttribution: true
      },
      {
        readJson: (path: string) => {
          if (path === "/governance.json") return governanceReport;
          if (path === "/manual.json") return { gov_routing_precision: 0.75 };
          throw new Error(`unexpected fixture path: ${path}`);
        },
        token: () => ({ meanTokens: 2670.4, medianTokens: 2822.5, allSurvived: true }),
        perf: () => ({
          metrics: {},
          quality: {},
          collectors: {},
          artifactPaths: []
        }) as unknown as ReturnType<typeof import("../../src/system-eval/perf/collectors/index.js").collectPerfEvidence>,
        git: () => ({ head: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", dirty: false })
      }
    );

    expect(out.sources.governance).toBe(true);
    expect(out.measurement).toMatchObject({
      gov_classifier_v: 2,
      gov_governed_n: 2,
      gov_routing_precision: 1,
      gov_unnecessary_governance: 0
    });
    expect(out.metricClasses.diagnosticObservability).toEqual(expect.arrayContaining([
      "gov_routing_precision",
      "gov_unnecessary_governance"
    ]));
    expect(out.metricClasses.release).not.toContain("gov_routing_precision");
    expect(out.inputFreshnessWarnings).toEqual([]);
    expect(out.inputConflicts).toContainEqual({
      key: "gov_routing_precision",
      source: "measurements",
      incumbentSource: "governance",
      incumbentValue: 1,
      attemptedValue: 0.75
    });
    expect(out.explain.blockingReasons.join(" ")).not.toMatch(/conflicting manual.*gov_routing_precision/i);
    expect(out.provenance.inputs).toContainEqual(expect.objectContaining({
      source: "governance",
      path: "/governance.json",
      semantic: expect.objectContaining({ freshness: "stale" })
    }));
  });
});

describe("flattenCaptureMetrics", () => {
  it("keeps dotted collector metrics diagnostic-only", () => {
    const metrics = {
      "web.first_load_js_kb": 520,
      "web.root_layout.raw_bytes": 9999,
      "context.compile.bytes": 12345,
      "local_io.outbox.bytes": 50
    };
    expect(flattenCaptureMetrics(metrics)).toEqual({});
  });

  it("does NOT blindly strip prefixes — non-whitelisted dotted keys are dropped", () => {
    const out = flattenCaptureMetrics({ "web.root_layout.gzip_bytes": 100, "web.command_center.dashboard_queries": 3 });
    expect(out).toEqual({});
  });

  it("omits raw web keys whether finite or non-finite", () => {
    expect(flattenCaptureMetrics({ "web.first_load_js_kb": Number.NaN })).toEqual({});
    expect(flattenCaptureMetrics({})).toEqual({});
  });

  it("tolerates non-object input", () => {
    expect(flattenCaptureMetrics(null)).toEqual({});
    expect(flattenCaptureMetrics(7)).toEqual({});
  });

  it("keeps the raw dotted-to-release whitelist empty and frozen", () => {
    expect(Object.isFrozen(DOTTED_TO_FLAT_AXIS)).toBe(true);
    expect(DOTTED_TO_FLAT_AXIS).toEqual({});
  });
});

describe("SOURCE_REQUIRED_FULL_GATE_MEASUREMENT_KEYS (raw --measurements seal)", () => {
  const sealed = new Set(SOURCE_REQUIRED_FULL_GATE_MEASUREMENT_KEYS);

  it("covers exactly every full-gate spec axis and floor key (derived from the frozen spec)", () => {
    const specKeys = new Set<string>([
      ...SYSTEM_EVAL_SPEC.axes.map((axis) => axis.key),
      ...SYSTEM_EVAL_SPEC.floors.map((floor) => floor.key)
    ]);
    expect(sealed).toEqual(specKeys);
    // The headline exchange-rate axis and the L2 success floor must be sealed so a
    // fabricated --measurements value can never satisfy them.
    expect(sealed.has("l2_u")).toBe(true);
    expect(sealed.has("l2_delta_success_pp")).toBe(true);
  });

  it("is a strict superset of the frontend-vitals seal", () => {
    for (const key of FRONTEND_FULL_GATE_MEASUREMENT_KEYS) {
      expect(sealed.has(key)).toBe(true);
    }
    expect(sealed.size).toBeGreaterThan(FRONTEND_FULL_GATE_MEASUREMENT_KEYS.length);
  });

  it("is frozen and excludes purely diagnostic (non-spec) keys", () => {
    expect(Object.isFrozen(SOURCE_REQUIRED_FULL_GATE_MEASUREMENT_KEYS)).toBe(true);
    // l2_ktok_cached is a diagnostic mapper output, not a spec axis/floor → not sealed.
    expect(sealed.has("l2_ktok_cached")).toBe(false);
  });
});
