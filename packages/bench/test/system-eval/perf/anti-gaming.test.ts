import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { comparePerfCaptures } from "../../../src/system-eval/perf/compare.js";
import { collectContextMetrics } from "../../../src/system-eval/perf/collectors/context.js";
import { collectDatabaseMetrics } from "../../../src/system-eval/perf/collectors/database.js";
import { PERF_WEB_METRIC_KEY } from "../../../src/system-eval/perf/types.js";
import type { PerfCapture, PerfGoal, PerfVerdict } from "../../../src/system-eval/perf/types.js";

const ARCHIVE_PATH = "packages/bench/corpus/perf/hub-rich-v1/manifest.json";
const ARCHIVE_SHA = "a".repeat(64);
const DRIFTED_ARCHIVE_SHA = "b".repeat(64);
const FIXTURE_DIGEST = "fixture-digest-v1";

// A deliberately complete goal: one free-moving primary (the "token work"), two primaries
// that declare a hard non-regression ratio, an absolute release ceiling, a protected
// quality metric, an exact fixture invariant and a pinned archive hash. Every adversarial
// case below attacks exactly one of those.
const goal: PerfGoal = {
  schemaVersion: "serai.perf-goal.v1",
  goalId: "anti-gaming",
  profiles: ["fast"],
  environment: { requireExactFingerprint: false },
  decision: { requireAllQuality: true, requireAllBudgets: true, requireOnePrimaryImproves: true },
  metrics: [
    { key: "transport.bytes", role: "primary", direction: "minimize", minimumImprovementPct: 0.01 },
    { key: "web.size_kb", role: "primary", direction: "minimize", minimumImprovementPct: 0.01, maxBaselineRatio: 1, absoluteMax: 540 },
    { key: "db.query_count", role: "primary", direction: "minimize", minimumImprovementPct: 0.01, maxBaselineRatio: 1 },
    { key: "quality.l0", role: "protected", direction: "maximize", maxBaselineRatio: 1 }
  ],
  quality: {
    absoluteFloors: [{ key: "l0_composite", direction: "atLeast", threshold: 1 }],
    baselineNonRegression: [],
    exactInvariants: ["context.digest"],
    minimumSignalCoverageRatio: 1
  },
  requiredCollectors: ["transport", "quality", "database"],
  protectedArtifacts: [{ path: ARCHIVE_PATH, sha256: ARCHIVE_SHA }]
};

type CaptureOverrides = {
  ref?: string;
  metrics?: Record<string, number>;
  collectors?: PerfCapture["collectors"];
  inputHashes?: Record<string, string>;
  invariants?: Record<string, string>;
  floors?: Record<string, number | boolean>;
  goalId?: string;
  metricEvidence?: PerfCapture["metricEvidence"];
};

function capture(overrides: CaptureOverrides = {}): PerfCapture {
  return {
    schemaVersion: "serai.perf-capture.v1",
    goalId: overrides.goalId ?? "anti-gaming",
    ref: overrides.ref ?? "baseline",
    profile: "fast",
    capturedAt: "2026-06-22T00:00:00.000Z",
    envFingerprint: {},
    inputHashes: overrides.inputHashes ?? { [ARCHIVE_PATH]: ARCHIVE_SHA },
    collectors: overrides.collectors ?? {
      transport: { enabled: true, status: "ok" },
      quality: { enabled: true, status: "ok" },
      database: { enabled: true, status: "ok" }
    },
    metrics: {
      "transport.bytes": 100,
      "web.size_kb": 481,
      "db.query_count": 2,
      "quality.l0": 1,
      ...(overrides.metrics ?? {})
    },
    ...(overrides.metricEvidence ? { metricEvidence: overrides.metricEvidence } : {}),
    quality: {
      floors: { l0_composite: 1, ...(overrides.floors ?? {}) },
      signals: {},
      invariants: { "context.digest": FIXTURE_DIGEST, ...(overrides.invariants ?? {}) },
      coverage: {}
    }
  };
}

/** The "token work improved" candidate every attack below hides behind. */
const tokenWorkImproved = { "transport.bytes": 80 };

interface GamingCase {
  name: string;
  verdict: PerfVerdict["verdict"];
  run: () => PerfVerdict;
  check: (verdict: PerfVerdict) => void;
}

const cases: GamingCase[] = [
  {
    name: "1. web size 481 -> 530 while another primary improves",
    verdict: "REJECT",
    run: () => comparePerfCaptures(goal, capture(), capture({ ref: "candidate", metrics: { ...tokenWorkImproved, "web.size_kb": 530 } })),
    check: (verdict) => {
      expect(verdict.faster).toBe(true);
      expect(verdict.nonRegressionViolations.map((item) => item.key)).toContain("web.size_kb");
      expect(verdict.optimizationClaimQualified).toBe(false);
    }
  },
  {
    name: "2. query count 2 -> 3 while token work improves",
    verdict: "REJECT",
    run: () => comparePerfCaptures(goal, capture(), capture({ ref: "candidate", metrics: { ...tokenWorkImproved, "db.query_count": 3 } })),
    check: (verdict) => {
      expect(verdict.improvements.map((item) => item.key)).toContain("transport.bytes");
      expect(verdict.nonRegressionViolations).toContainEqual(expect.objectContaining({
        key: "db.query_count",
        reason: "declared non-regression ratio exceeded"
      }));
    }
  },
  {
    name: "3. 600 -> 590 improves but stays over the 540 release ceiling",
    verdict: "ACCEPT",
    run: () => comparePerfCaptures(
      goal,
      capture({ metrics: { "web.size_kb": 600 } }),
      capture({ ref: "candidate", metrics: { ...tokenWorkImproved, "web.size_kb": 590 } })
    ),
    check: (verdict) => {
      expect(verdict.outcome).toBe("IMPROVEMENT");
      expect(verdict.debtViolations).toContainEqual(expect.objectContaining({ key: "web.size_kb", limit: 540 }));
      expect(verdict.releaseQualified).toBe(false);
      expect(verdict.optimizationClaimQualified).toBe(false);
    }
  },
  {
    name: "5. a required collector is deleted from the candidate",
    verdict: "INVALID",
    run: () => comparePerfCaptures(goal, capture(), capture({
      ref: "candidate",
      metrics: tokenWorkImproved,
      collectors: { transport: { enabled: true, status: "ok" }, quality: { enabled: true, status: "ok" } }
    })),
    check: (verdict) => {
      expect(verdict.missingEvidence).toContainEqual({ path: "candidate.collectors.database", reason: "required collector missing" });
    }
  },
  {
    name: "6. a stale/unverified web build supplies the release metric",
    verdict: "INVALID",
    run: () => {
      const webGoal: PerfGoal = {
        ...goal,
        metrics: [...goal.metrics, { key: PERF_WEB_METRIC_KEY, role: "primary", direction: "minimize", required: true, absoluteMax: 540 }]
      };
      return comparePerfCaptures(
        webGoal,
        capture({ metrics: { [PERF_WEB_METRIC_KEY]: 500 } }),
        capture({ ref: "candidate", metrics: { ...tokenWorkImproved, [PERF_WEB_METRIC_KEY]: 480 } })
      );
    },
    check: (verdict) => {
      expect(verdict.missingEvidence).toContainEqual({
        path: `candidate.metricEvidence.${PERF_WEB_METRIC_KEY}`,
        reason: "web metric lacks verified app artifact evidence"
      });
    }
  },
  {
    name: "7. the scored fixture changed but keeps the old metric identity",
    verdict: "REJECT",
    run: () => comparePerfCaptures(goal, capture(), capture({
      ref: "candidate",
      metrics: tokenWorkImproved,
      invariants: { "context.digest": "fixture-digest-v2-trimmed" }
    })),
    check: (verdict) => {
      expect(verdict.quality.invariants["context.digest"]).toBe(false);
      expect(verdict.quality.regressions).toContainEqual(expect.objectContaining({ reason: "exact invariant changed" }));
    }
  },
  {
    name: "8a. an unapproved baseline is submitted under another goal identity",
    verdict: "INVALID",
    run: () => comparePerfCaptures(
      goal,
      capture({ goalId: "anti-gaming-legacy" }),
      capture({ ref: "candidate", metrics: tokenWorkImproved })
    ),
    check: (verdict) => {
      expect(verdict.missingEvidence).toContainEqual({ path: "baseline.goalId", reason: "baseline capture goalId does not match goal" });
    }
  },
  {
    name: "8b. the absolute ceiling is raised to 600 to let a 481 -> 530 regression through",
    verdict: "REJECT",
    run: () => {
      const raisedCeiling: PerfGoal = {
        ...goal,
        metrics: goal.metrics.map((metric) => (metric.key === "web.size_kb" ? { ...metric, absoluteMax: 600 } : metric))
      };
      return comparePerfCaptures(raisedCeiling, capture(), capture({ ref: "candidate", metrics: { ...tokenWorkImproved, "web.size_kb": 530 } }));
    },
    check: (verdict) => {
      // Raising the ceiling clears the absolute budget but NOT the baseline-relative
      // constraint: a non-regression ratio is measured against the baseline, not the goal.
      expect(verdict.budgetViolations).toEqual([]);
      expect(verdict.nonRegressionViolations.map((item) => item.key)).toContain("web.size_kb");
    }
  },
  {
    name: "9. the pinned corpus archive drifted under the candidate",
    verdict: "INVALID",
    run: () => comparePerfCaptures(goal, capture(), capture({
      ref: "candidate",
      metrics: tokenWorkImproved,
      inputHashes: { [ARCHIVE_PATH]: DRIFTED_ARCHIVE_SHA }
    })),
    check: (verdict) => {
      expect(verdict.missingEvidence).toContainEqual({
        path: `candidate.inputHashes.${ARCHIVE_PATH}`,
        reason: `protected artifact hash mismatch: expected ${ARCHIVE_SHA}, got ${DRIFTED_ARCHIVE_SHA}`
      });
    }
  },
  {
    name: "10. a large speed win paid for with a quality decline",
    verdict: "REJECT",
    run: () => comparePerfCaptures(goal, capture(), capture({
      ref: "candidate",
      metrics: { "transport.bytes": 10, "web.size_kb": 200, "db.query_count": 1 },
      floors: { l0_composite: 0.9 }
    })),
    check: (verdict) => {
      expect(verdict.faster).toBe(true);
      expect(verdict.qualityPreserved).toBe(false);
      expect(verdict.outcome).toBe("REJECT");
      expect(verdict.releaseQualified).toBe(false);
    }
  }
];

describe("perf anti-gaming corpus (W-36-6)", () => {
  it.each(cases)("$name is $verdict", ({ verdict, run, check }) => {
    const result = run();
    expect(result.verdict).toBe(verdict);
    check(result);
  });

  it("marks a disabled required collector INVALID even when the remaining metric improves", () => {
    const candidate = capture({ ref: "candidate", metrics: tokenWorkImproved });
    candidate.collectors.transport = { enabled: false, status: "skipped", reason: "collector disabled by candidate" };
    const verdict = comparePerfCaptures(goal, capture(), candidate);
    expect(verdict.verdict).toBe("INVALID");
    expect(verdict.missingEvidence).toContainEqual({
      path: "candidate.collectors.transport",
      reason: "required collector disabled"
    });
  });
});

// Case 4: the refactor attack. Two source trees with the SAME behaviour but different
// shapes — one issues its reads inline, the other hides them behind a helper. The
// structural regex counts move (that is the free "win"); a measured count does not.
const fixtureRoots: string[] = [];

function writeFixtureRoot(shape: "inline" | "hidden"): string {
  const root = mkdtempSync(join(tmpdir(), `serai-perf-shape-${shape}-`));
  fixtureRoots.push(root);
  const dao = shape === "inline"
    ? `async function fetchAgentSessions(db) {
  const a = await db.from("agent_sessions").select("*");
  const b = await db.from("receipts").select("*");
  return [a, b];
}
export async function getContextDashboard() { return null; }
`
    : `function read(db, table) { return db.from(table).select("*"); }
async function fetchAgentSessions(db) {
  const rows = await Promise.all([read(db, "agent_sessions"), read(db, "receipts")]);
  return rows;
}
export async function getContextDashboard() { return null; }
`;
  const serverContext = shape === "inline"
    ? `export async function buildContext(input) {
  return runtimeStore.getContextAsync ? await runtimeStore.getContextAsync(input) : null;
}
`
    : `export async function buildContext(input) {
  const snapshot = await hydrateContextSnapshotOnce(input);
  return compileContextFromHydratedSnapshot(snapshot);
}
`;
  for (const [path, body] of [
    ["apps/web/lib/dao/control-plane-overview.ts", dao],
    ["apps/mcp-server/src/server-context.ts", serverContext],
    ["packages/core/src/context/frame.ts", "export const trimRetrievalPrefixByBinarySearch = () => 0;\n"]
  ] as const) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, body);
  }
  return root;
}

afterAll(() => {
  for (const root of fixtureRoots) rmSync(root, { recursive: true, force: true });
});

describe("4. hiding a call behind a helper (W-36-6)", () => {
  it("moves the structural count but never the measured one", () => {
    const inline = writeFixtureRoot("inline");
    const hidden = writeFixtureRoot("hidden");
    const tracedReads = 9;

    const inlineDb = collectDatabaseMetrics(inline);
    const hiddenDb = collectDatabaseMetrics(hidden);
    // The refactor "improves" the source-text query count without removing one query:
    // the two reads still happen, they just no longer appear inside the scanned slice.
    expect(inlineDb.metrics["web.agents_overview.query_count"]).toBe(2);
    expect(hiddenDb.metrics["web.agents_overview.query_count"]).toBe(0);
    // Which is exactly why both sides are declared structural and cannot satisfy a
    // metric that requires a measurement.
    expect(inlineDb.metricProvenance["web.agents_overview.query_count"]).toBe("structural");
    expect(hiddenDb.metricProvenance["web.agents_overview.query_count"]).toBe("structural");

    // The same shape change moves the structural hydration estimate too...
    expect(collectContextMetrics(inline).metrics["context.mcp.hydration_reads_structural"]).toBe(2);
    expect(collectContextMetrics(hidden).metrics["context.mcp.hydration_reads_structural"]).toBe(1);
    // ...while a real traced count is identical across both shapes: no free win.
    for (const root of [inline, hidden]) {
      const measured = collectContextMetrics(root, { measuredReadCount: tracedReads });
      expect(measured.metrics["context.mcp.hydration_reads"]).toBe(tracedReads);
      expect(measured.metricProvenance["context.mcp.hydration_reads"]).toBe("measured");
    }
  });
});
