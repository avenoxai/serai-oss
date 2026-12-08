import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { createPerfCapture, parsePerfCapture } from "../../../src/system-eval/perf/capture.js";
import {
  PERF_CAPTURE_SCHEMA_VERSION,
  PERF_WEB_METRIC_KEY,
  type PerfGoal,
  type PerfWebMetricEvidence
} from "../../../src/system-eval/perf/types.js";

const goal: PerfGoal = {
  schemaVersion: "serai.perf-goal.v1",
  goalId: "web-capture-v2",
  profiles: ["truth"],
  environment: { requireExactFingerprint: false },
  decision: { requireAllQuality: true, requireAllBudgets: true, requireOnePrimaryImproves: false },
  metrics: [{ key: PERF_WEB_METRIC_KEY, surface: "web", collector: "local-io", role: "primary", direction: "minimize", required: true, absoluteMax: 540 }],
  quality: { absoluteFloors: [], baselineNonRegression: [], exactInvariants: [], minimumSignalCoverageRatio: 1 },
  requiredCollectors: ["local-io"],
  protectedArtifacts: []
};

const HASH = "a".repeat(64);

function webEvidence(value = 480): PerfWebMetricEvidence {
  return {
    schemaVersion: "serai.perf-web-metric-evidence.v1",
    status: "verified",
    metricKey: PERF_WEB_METRIC_KEY,
    value,
    route: "/app/layout",
    budgetKiB: 540,
    appInputDigest: HASH,
    appOutputDigest: "b".repeat(64),
    appGitHead: "c".repeat(40),
    appArtifactIdentity: "d".repeat(64),
    measurementHarnessIdentity: "e".repeat(64),
    provenanceSha256: "f".repeat(64),
    reportSha256: "1".repeat(64)
  };
}

function collected() {
  return {
    metrics: { "local_io.frame_cache.bytes": 10, [PERF_WEB_METRIC_KEY]: 520 },
    metricProvenance: { "local_io.frame_cache.bytes": "measured", [PERF_WEB_METRIC_KEY]: "structural" },
    quality: { floors: {}, signals: {}, invariants: {}, coverage: {} },
    collectors: { "local-io": { enabled: true, status: "ok", provenance: "structural" } },
    artifactPaths: ["apps/web/app/layout.tsx"]
  } as ReturnType<typeof import("../../../src/system-eval/perf/collectors/index.js").collectPerfEvidence>;
}

describe("perf capture web evidence", () => {
  it("rejects raw and collector-injected web metrics while preserving other collected metrics", () => {
    const capture = createPerfCapture(
      {
        goal,
        ref: "candidate",
        profile: "truth",
        root: "/repo",
        metrics: { [PERF_WEB_METRIC_KEY]: 1, "custom.metric": 7 }
      },
      { collect: collected }
    );

    expect(capture.metrics).not.toHaveProperty(PERF_WEB_METRIC_KEY);
    expect(capture.metrics["local_io.frame_cache.bytes"]).toBe(10);
    expect(capture.metrics["custom.metric"]).toBe(7);
    expect(capture.collectors["local-io"]).toMatchObject({ status: "ok" });
    expect(capture.rejectedMetricOverrides).toContainEqual(expect.objectContaining({
      key: PERF_WEB_METRIC_KEY,
      reason: expect.stringContaining("raw metric override")
    }));
  });

  it("admits the web metric only from a verified report result", () => {
    const root = mkdtempSync(join(tmpdir(), "serai-capture-raw-report-"));
    const reportPath = "reports/web-budget.json";
    const rawReport = Buffer.from("{\n  \"synthetic\": true\n}\n");
    mkdirSync(dirname(join(root, reportPath)), { recursive: true });
    writeFileSync(join(root, reportPath), rawReport);
    let observedRawHash: string | undefined;
    const capture = createPerfCapture(
      {
        goal,
        ref: "candidate",
        profile: "truth",
        root,
        metrics: { [PERF_WEB_METRIC_KEY]: 1 },
        webBudgetReport: { path: reportPath, report: { synthetic: true } }
      },
      {
        collect: collected,
        verifyWebReport: (_report, _root, deps) => {
          observedRawHash = deps?.reportSha256;
          return { value: 480, evidence: { ...webEvidence(480), reportSha256: deps?.reportSha256! }, warnings: [] };
        }
      }
    );

    const evidence = { ...webEvidence(480), reportSha256: observedRawHash! };
    expect(observedRawHash).toBe(createHash("sha256").update(rawReport).digest("hex"));
    expect(capture.metrics[PERF_WEB_METRIC_KEY]).toBe(480);
    expect(capture.metricEvidence?.[PERF_WEB_METRIC_KEY]).toEqual(evidence);
    expect(capture.artifactPaths).toContain("reports/web-budget.json");
    expect(parsePerfCapture(capture)).toEqual(capture);
    rmSync(root, { recursive: true, force: true });
  });

  it("rejects a report reached through an escaping directory symlink before verification", () => {
    const root = mkdtempSync(join(tmpdir(), "serai-capture-report-root-"));
    const outside = mkdtempSync(join(tmpdir(), "serai-capture-report-outside-"));
    try {
      writeFileSync(join(outside, "web-budget.json"), "{\"synthetic\":true}");
      symlinkSync(outside, join(root, "reports"));
      let verifierCalled = false;
      const capture = createPerfCapture(
        {
          goal,
          ref: "candidate",
          profile: "truth",
          root,
          webBudgetReport: { path: "reports/web-budget.json" }
        },
        {
          collect: collected,
          verifyWebReport: () => {
            verifierCalled = true;
            return { value: 480, evidence: webEvidence(480), warnings: [] };
          }
        }
      );
      expect(verifierCalled).toBe(false);
      expect(capture.metrics).not.toHaveProperty(PERF_WEB_METRIC_KEY);
      expect(capture.rejectedMetricOverrides).toContainEqual(expect.objectContaining({ key: PERF_WEB_METRIC_KEY }));
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("rejects spoofed serialized captures that contain a web metric without matching evidence", () => {
    const spoofed = {
      schemaVersion: PERF_CAPTURE_SCHEMA_VERSION,
      goalId: goal.goalId,
      ref: "candidate",
      profile: "truth",
      capturedAt: "2026-09-12T00:00:00.000Z",
      envFingerprint: {},
      inputHashes: {},
      collectors: { "local-io": { enabled: true, status: "ok" } },
      metrics: { [PERF_WEB_METRIC_KEY]: 1 },
      quality: { floors: {}, signals: {}, invariants: {}, coverage: {} }
    };
    expect(() => parsePerfCapture(spoofed)).toThrow("requires a structurally matching artifact-evidence claim");

    const mismatched = {
      ...spoofed,
      metricEvidence: { [PERF_WEB_METRIC_KEY]: webEvidence(480) }
    };
    expect(() => parsePerfCapture(mismatched)).toThrow("requires a structurally matching artifact-evidence claim");
  });
});
