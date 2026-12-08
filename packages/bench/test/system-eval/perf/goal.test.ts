import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ACTIVE_PERF_GOAL_PATH,
  readHistoricalPerfGoal,
  readPerfGoal,
  verifyProtectedArtifacts
} from "../../../src/system-eval/perf/goal.js";

const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));
const packagePath = fileURLToPath(new URL("../../../package.json", import.meta.url));
const v1Path = fileURLToPath(new URL("../../../goals/serai-perf.v1.json", import.meta.url));
const v2Path = fileURLToPath(new URL("../../../goals/serai-perf.v2.json", import.meta.url));
// Byte identity of the historical v1 goal. It changed exactly once, in W-36-5, to add
// `status: "superseded"` + `supersededBy`. Its RECORDED protected-artifact hashes were
// not touched by that edit and are pinned separately below, so no old hash can be
// quietly rewritten to make history look green.
const HISTORICAL_V1_SHA256 = "4d013d514a4615a36886e56d0f1a98c1e4db6c5be035eeb4f5b799b55cf7c498";
const HISTORICAL_V1_ARTIFACT_PINS_SHA256 = "0fb60dd8c4560f256c83d9196d9ddf7dca10c5d93f463ba9696501a361187d5c";
// Reviewed content of the local-I/O collector. Moved once, in W-36-3, when the collector
// began declaring per-metric provenance (executed microbenches vs source-derived sizes);
// v1's older pin for the same file is deliberately left drifted and is asserted below.
const REVIEWED_LOCAL_IO_SHA256 = "08de5e6fc53a96ca5537e0bc3e005cb5a3ac4b4210abc9bc22cc8c3f9bbebd39";

describe("versioned perf goals", () => {
  it("keeps historical v1 byte-identical and moves current acceptance to v2", () => {
    expect(createHash("sha256").update(readFileSync(v1Path)).digest("hex")).toBe(HISTORICAL_V1_SHA256);
    const v1 = readHistoricalPerfGoal(v1Path);
    const v2 = readPerfGoal(v2Path);

    // The 21 recorded (path, sha256) pins are byte-identical to the pre-supersede file:
    // marking v1 dead must not edit its history.
    expect(createHash("sha256").update(JSON.stringify(v1.protectedArtifacts)).digest("hex"))
      .toBe(HISTORICAL_V1_ARTIFACT_PINS_SHA256);
    expect(v1.protectedArtifacts).toHaveLength(21);
    expect(v1.goalId).toBe("serai-perf-v1");
    expect(v1.status).toBe("superseded");
    expect(v1.supersededBy).toBe("serai-perf-v2");
    expect(v2.status).toBe("active");
    expect(v2.goalId).toBe("serai-perf-v2");
    expect(v2.schemaVersion).toBe(v1.schemaVersion);
    expect(v2.profiles).toEqual(v1.profiles);
    expect(v2.environment).toEqual(v1.environment);
    expect(v2.decision).toEqual(v1.decision);
    // v2 inherits v1's metric set verbatim EXCEPT for the measurement-honesty flag added
    // in W-36-3. Strip that one field and the two goals must still be identical, so a
    // silent metric/threshold edit cannot hide behind the provenance change.
    expect(v2.metrics.map(({ requiredProvenance, ...metric }) => metric)).toEqual(v1.metrics);
    expect(v2.metrics.filter((metric) => metric.requiredProvenance !== undefined)).toEqual([
      expect.objectContaining({ key: "context.mcp.hydration_reads", requiredProvenance: "measured" })
    ]);
    expect(v1.metrics.every((metric) => metric.requiredProvenance === undefined)).toBe(true);
    expect(v2.quality).toEqual(v1.quality);
    expect(v2.requiredCollectors).toEqual(v1.requiredCollectors);
  });

  it("pins the reviewed current local-I/O hash and the complete web producer/consumer harness", () => {
    const v2 = readPerfGoal(v2Path);
    const hashes = Object.fromEntries(v2.protectedArtifacts.map((artifact) => [artifact.path, artifact.sha256]));
    expect(hashes["packages/bench/src/system-eval/perf/collectors/local-io.ts"]).toBe(REVIEWED_LOCAL_IO_SHA256);
    expect(Object.keys(hashes)).toEqual(expect.arrayContaining([
      "apps/web/package.json",
      "apps/web/next.config.mjs",
      "apps/web/scripts/build-provenance.mjs",
      "apps/web/scripts/build-with-provenance.mjs",
      "apps/web/scripts/next-with-environment.mjs",
      "apps/web/scripts/check-build-budgets.mjs",
      "packages/bench/src/system-eval/measure-all.ts",
      "packages/bench/src/system-eval/measurements-map.ts",
      "packages/bench/src/system-eval/perf/capture.ts",
      "packages/bench/src/system-eval/perf/compare.ts",
      "packages/bench/src/system-eval/perf/types.ts",
      "packages/bench/src/system-eval/perf/cli.ts",
      "packages/bench/src/system-eval/perf/web-build-evidence.ts"
    ]));
    expect(verifyProtectedArtifacts(v2, repoRoot)).toEqual([]);
  });

  it("routes every live performance command through the current v2 goal", () => {
    const scripts = JSON.parse(readFileSync(packagePath, "utf8")).scripts as Record<string, string>;
    for (const name of ["perf:capture", "perf:compare", "perf:gate", "perf:protect"]) {
      // Resolved from the single active-goal constant, not a repeated literal.
      expect(scripts[name]).toContain(`--goal ${ACTIVE_PERF_GOAL_PATH}`);
      expect(scripts[name]).not.toContain("serai-perf.v1.json");
    }
  });

  it("refuses to run a superseded goal and names its successor", () => {
    // v1 is permanently red on 4 drifted hashes. Running protect/compare/gate against it
    // produces a false alarm, so the loader refuses it and points at the active goal.
    expect(() => readPerfGoal(v1Path)).toThrow(
      'perf goal "serai-perf-v1" is superseded by "serai-perf-v2"; run protect/compare/gate against goals/serai-perf.v2.json'
    );
    expect(readPerfGoal(v2Path).goalId).toBe("serai-perf-v2");
  });

  it("treats v1 pins as historical instead of silently relabeling them current", () => {
    const mismatches = verifyProtectedArtifacts(readHistoricalPerfGoal(v1Path), repoRoot);
    expect(mismatches).toContainEqual(expect.objectContaining({
      path: "packages/bench/src/system-eval/perf/collectors/local-io.ts",
      reason: expect.stringContaining("protected artifact hash mismatch")
    }));
  });
});
