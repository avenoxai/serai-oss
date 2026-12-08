import { describe, expect, it } from "vitest";
import type { L2RunReport } from "@serai/bench";
import {
  metricSnapshotInputsFromL2Report,
  withL2FamilyContrasts
} from "../src/bench/run.js";

const COMPLETED_AT = "2026-07-24T12:00:00.000Z";
const BATTERY_DIGEST = "b".repeat(64);

function reportFixture(): L2RunReport {
  return {
    runId: "family-run-1",
    batteryVersion: "battery-v10",
    batteryDigest: BATTERY_DIGEST,
    codeVersion: "code-family-1",
    arms: ["hub-incumbent", "hub-off"],
    tuningVersions: {
      "hub-incumbent": "incumbent-v3"
    },
    families: [],
    cells: [
      { family: "conflict", arm: "hub-incumbent", success: true },
      { family: "conflict", arm: "hub-incumbent", success: false },
      { family: "conflict", arm: "hub-off", success: true },
      { family: "conflict", arm: "hub-off", success: true },
      { family: "fact-recall", arm: "hub-incumbent", success: true },
      { family: "fact-recall", arm: "hub-off", success: false }
    ],
    hubLift: {
      arms: ["hub-incumbent", "hub-off"],
      deltaSuccessPp: -17.5,
      u: -18.25,
      tokenEvidence: "complete",
      deltaKtokUncached: 0.75,
      deltaKtokCached: 0
    }
  } as unknown as L2RunReport;
}

describe("metricSnapshotInputsFromL2Report family rows", () => {
  it("adds a familyContrasts report section without reshaping existing fields", () => {
    const report = reportFixture();
    const enriched = withL2FamilyContrasts(report);

    expect(enriched).toMatchObject(report);
    expect(enriched.familyContrasts).toEqual({
      "hub-incumbent_vs_hub-off": [
        {
          family: "conflict",
          arms: ["hub-incumbent", "hub-off"],
          perArm: {
            "hub-incumbent": { cellCount: 2, successRate: 0.5 },
            "hub-off": { cellCount: 2, successRate: 1 }
          },
          deltaSuccessPp: -50,
          deltaKtokUncached: null,
          deltaKtokCached: null
        },
        {
          family: "fact-recall",
          arms: ["hub-incumbent", "hub-off"],
          perArm: {
            "hub-incumbent": { cellCount: 1, successRate: 1 },
            "hub-off": { cellCount: 1, successRate: 0 }
          },
          deltaSuccessPp: 100,
          deltaKtokUncached: null,
          deltaKtokCached: null
        }
      ]
    });
    expect("familyContrasts" in report).toBe(false);
  });

  it("adds only family-dimensioned hublift rows with the report lineage stamps", () => {
    const rows = metricSnapshotInputsFromL2Report(reportFixture(), "codex", COMPLETED_AT);
    const familyRows = rows.filter((row) => row.dims?.family !== undefined);

    expect(familyRows).toEqual([
      {
        metricKey: "bench.hublift_pp",
        value: -50,
        dims: {
          adapter: "codex",
          battery: "battery-v10",
          batteryDigest: BATTERY_DIGEST,
          contrast: "hub-incumbent_vs_hub-off",
          metricClass: "diagnostic",
          family: "conflict"
        },
        window: "run",
        codeVersion: "code-family-1",
        tuningVersion: "treatment=incumbent-v3;baseline=off",
        runRef: "family-run-1",
        source: "bench",
        recordedAt: COMPLETED_AT
      },
      {
        metricKey: "bench.hublift_pp",
        value: 100,
        dims: {
          adapter: "codex",
          battery: "battery-v10",
          batteryDigest: BATTERY_DIGEST,
          contrast: "hub-incumbent_vs_hub-off",
          metricClass: "diagnostic",
          family: "fact-recall"
        },
        window: "run",
        codeVersion: "code-family-1",
        tuningVersion: "treatment=incumbent-v3;baseline=off",
        runRef: "family-run-1",
        source: "bench",
        recordedAt: COMPLETED_AT
      }
    ]);
    expect(familyRows.every((row) => row.metricKey === "bench.hublift_pp")).toBe(true);
  });

  it("leaves the four overall rows and their exact dimensions unchanged", () => {
    const rows = metricSnapshotInputsFromL2Report(reportFixture(), "codex", COMPLETED_AT);
    const overallRows = rows.filter((row) => row.dims?.family === undefined);
    const common = {
      dims: {
        adapter: "codex",
        battery: "battery-v10",
        batteryDigest: BATTERY_DIGEST,
        contrast: "hub-incumbent_vs_hub-off",
        metricClass: "diagnostic"
      },
      window: "run",
      codeVersion: "code-family-1",
      tuningVersion: "treatment=incumbent-v3;baseline=off",
      runRef: "family-run-1",
      source: "bench",
      recordedAt: COMPLETED_AT
    } as const;

    expect(overallRows).toEqual([
      { ...common, metricKey: "bench.hublift_pp", value: -17.5 },
      { ...common, metricKey: "bench.utility", value: -18.25 },
      { ...common, metricKey: "bench.ktok_uncached", value: 0.75 },
      { ...common, metricKey: "bench.ktok_cached", value: 0 }
    ]);
  });
});
