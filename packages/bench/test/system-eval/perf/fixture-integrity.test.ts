import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { validatePerfFixture, validatePerfFixtures } from "../../../src/system-eval/perf/fixtures.js";
import { collectPerfEvidence } from "../../../src/system-eval/perf/collectors/index.js";
import { comparePerfCaptures } from "../../../src/system-eval/perf/compare.js";
import type { PerfCapture, PerfGoal } from "../../../src/system-eval/perf/types.js";

const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));

// Mirror of every source path the perf collectors read via join(root, ...) at HEAD
// (packages/bench/src/system-eval/perf/collectors/{context,database,local-io,transport}.ts).
// Keep this list in sync with those collectors, or collectPerfEvidence throws on a
// missing file when run against the tmp tree below.
const COLLECTOR_SOURCE_PATHS = [
  "apps/web/lib/dao/control-plane-overview.ts",
  "apps/mcp-server/src/server-context.ts",
  "packages/core/src/context/frame.ts",
  "apps/web/app/app/command-center/page-client.tsx",
  "apps/web/app/api/dashboards/_lib/envelope.ts",
  "apps/web/app/layout.tsx",
  "apps/web/app/app/layout.tsx",
  "apps/web/app/(marketing)/layout.tsx"
];

function capture(ref: string, qualityStatus: "ok" | "failed" = "ok"): PerfCapture {
  return {
    schemaVersion: "serai.perf-capture.v1",
    goalId: "fixture-test",
    ref,
    profile: "fast",
    capturedAt: "2026-06-22T00:00:00.000Z",
    envFingerprint: {},
    inputHashes: {},
    collectors: { quality: { enabled: true, status: qualityStatus, reason: qualityStatus === "failed" ? "fixture hash mismatch" : undefined } },
    metrics: { "fixture.metric": 1 },
    quality: {
      floors: { l0_composite: 1 },
      signals: {},
      invariants: {},
      coverage: {}
    }
  };
}

const goal: PerfGoal = {
  schemaVersion: "serai.perf-goal.v1",
  goalId: "fixture-test",
  profiles: ["fast"],
  environment: { requireExactFingerprint: false },
  decision: { requireAllQuality: true, requireAllBudgets: true, requireOnePrimaryImproves: true },
  metrics: [{ key: "fixture.metric", role: "primary", direction: "maximize", minimumImprovementPct: 0 }],
  quality: {
    absoluteFloors: [{ key: "l0_composite", direction: "atLeast", threshold: 1 }],
    baselineNonRegression: [],
    exactInvariants: [],
    minimumSignalCoverageRatio: 1
  },
  requiredCollectors: ["quality"],
  protectedArtifacts: []
};

describe("perf fixture integrity", () => {
  it("validates every checked-in perf fixture manifest", () => {
    expect(validatePerfFixtures(repoRoot).map((fixture) => [fixture.fixtureId, fixture.ok])).toEqual([
      ["cross-tenant-v1", true],
      ["established-workspace-v1", true],
      ["hub-rich-v1", true],
      ["l1-rich-replay-v1", true]
    ]);
  });

  it("detects fixture drift and makes a candidate capture invalid through the collector evidence", () => {
    const tmp = mkdtempSync(join(tmpdir(), "serai-perf-fixture-"));
    try {
      const target = join(tmp, "packages/bench/corpus/perf/hub-rich-v1");
      cpSync(join(repoRoot, "packages/bench/corpus/perf/hub-rich-v1"), target, { recursive: true });
      const fixturePath = join(target, "fixture.json");
      writeFileSync(fixturePath, readFileSync(fixturePath, "utf8").replace("approval gate", "approval gate drift"));
      const result = validatePerfFixture(tmp, "hub-rich-v1");
      expect(result.ok).toBe(false);
      expect(result.mismatches).toContainEqual(expect.objectContaining({ path: "fixture.json", reason: "fixture hash mismatch" }));
      const verdict = comparePerfCaptures(goal, capture("baseline"), capture("candidate", "failed"));
      expect(verdict.verdict).toBe("INVALID");
      expect(verdict.missingEvidence).toContainEqual(expect.objectContaining({ path: "candidate.collectors.quality" }));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("flips the quality collector to failed end-to-end when a fixture drifts under collectPerfEvidence", () => {
    const tmp = mkdtempSync(join(tmpdir(), "serai-perf-collect-"));
    try {
      cpSync(join(repoRoot, "packages/bench/corpus/perf"), join(tmp, "packages/bench/corpus/perf"), { recursive: true });
      // The quality collector now also computes the real L0 composite over the
      // public corpus (collectors/l0-corpus.ts), so the tmp tree must carry it too.
      cpSync(join(repoRoot, "packages/bench/corpus/public"), join(tmp, "packages/bench/corpus/public"), { recursive: true });
      for (const sourcePath of COLLECTOR_SOURCE_PATHS) {
        cpSync(join(repoRoot, sourcePath), join(tmp, sourcePath), { recursive: true });
      }
      const fixturePath = join(tmp, "packages/bench/corpus/perf/hub-rich-v1/fixture.json");
      writeFileSync(fixturePath, readFileSync(fixturePath, "utf8").replace("approval gate", "approval gate drift"));

      const evidence = collectPerfEvidence(tmp);
      const quality = evidence.collectors.quality;
      expect(quality, "quality collector must run when a fixture drifts").toBeDefined();
      expect(quality?.status).toBe("failed");
      expect(quality?.reason).toContain("hub-rich-v1/fixture.json");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
