import { describe, expect, it } from "vitest";
import type { FrontendBuildIdentity, MeasurementInputIdentity } from "../../src/measurement-identity.js";
import { assessSystemEvalEvidence, bindSystemEvalEvidence } from "../../src/system-eval/evidence-envelope.js";

const NOW = new Date("2026-10-09T14:00:00.000Z");
const INPUT: MeasurementInputIdentity = {
  schemaVersion: "serai.measurement-inputs.v2", profileId: "system-eval",
  git: { head: "a".repeat(40), dirty: false }, sourceDigest: "b".repeat(64), buildDigest: "c".repeat(64),
  dependencyDigest: "d".repeat(64), environmentDigest: "e".repeat(64), fileCount: 12, errors: []
};
const report = () => ({ codeVersion: INPUT.git.head, generatedAt: NOW.toISOString(), warm: { p50: 400, n: 20 }, error: null });
function bound(before = INPUT, after = INPUT, capturedAt = NOW.toISOString()) {
  return bindSystemEvalEvidence(report(), { source: "coldStart", before, after, capturedAt });
}
function reasons(value: unknown, currentIdentity = INPUT) {
  return assessSystemEvalEvidence(value, { source: "coldStart", currentIdentity, now: NOW });
}

describe("SystemEval producer evidence envelopes", () => {
  it("admits a stable payload/candidate and keeps legacy inputs diagnostic", () => {
    expect(reasons(bound())).toEqual([]);
    expect(reasons(report())).toEqual(["No bound producer evidence; legacy/imported values are diagnostic only"]);
  });

  it("binds a verdict only to its original source payload", () => {
    const value = bound();
    (value.warm as Record<string, unknown>).p50 = 1;
    expect(reasons(value)).toContain("Source report payload does not match its evidence digest");
    const omitted = bound();
    delete omitted.error;
    expect(reasons(omitted)).toContain("Source report payload does not match its evidence digest");
    expect(assessSystemEvalEvidence(bound(), { source: "hookLatency", currentIdentity: INPUT, now: NOW })).toContain("Foreign measurement source; expected hookLatency");
  });

  it("rejects same-HEAD changed builds, changing inputs during execution and dirty candidates", () => {
    const changed = { ...INPUT, buildDigest: "f".repeat(64) };
    expect(reasons(bound(), changed)).toContain("Current candidate: buildDigest changed");
    expect(reasons(bound(INPUT, changed), changed)).toContain("During producer execution: buildDigest changed");
    const dirty = { ...INPUT, git: { ...INPUT.git, dirty: true } };
    expect(reasons(bound(dirty, dirty), dirty)).toContain("Release evidence requires an identified clean candidate; dirty-tree evidence remains diagnostic");
  });

  it("rejects stale/future evidence and a changed estimator/cohort version without rebaselining", () => {
    expect(reasons(bound(INPUT, INPUT, "2026-10-07T14:00:00.000Z"))).toContain("Measurement evidence is older than 86400000ms");
    expect(reasons(bound(INPUT, INPUT, "2026-10-09T14:00:00.001Z"))).toContain("Measurement evidence is future-dated");
    const value = bound();
    (value.measurementEvidence as Record<string, unknown>).meaningVersion = "proxy.v0";
    expect(reasons(value)).toContain("Estimator/cohort meaning changed or is unknown");
    const old = bindSystemEvalEvidence({ ...report(), generatedAt: "2026-10-01T00:00:00Z" }, { source: "coldStart", before: INPUT, after: INPUT, capturedAt: NOW.toISOString() });
    expect(reasons(old)).toContain("Source report generatedAt is stale; wrapping cannot refresh an old observation");
  });

  it("does not rebind an older observation even within the freshness window", () => {
    const observedStartedAt = "2026-10-09T13:59:00.000Z";
    const old = bindSystemEvalEvidence({ ...report(), generatedAt: "2026-10-09T13:00:00.000Z" }, {
      source: "coldStart", before: INPUT, after: INPUT, observedStartedAt, capturedAt: NOW.toISOString()
    });
    expect(reasons(old)).toContain("Source report generatedAt predates the observed producer execution");
    const current = bindSystemEvalEvidence({ ...report(), generatedAt: "2026-10-09T13:59:30.000Z" }, {
      source: "coldStart", before: INPUT, after: INPUT, observedStartedAt, capturedAt: NOW.toISOString()
    });
    expect(reasons(current)).toEqual([]);
    delete (current.measurementEvidence as Record<string, unknown>).observedStartedAt;
    expect(reasons(current)).toContain("Missing or invalid producer execution interval");
  });

  it("requires frontend production bytes around observations and at admission", () => {
    const build: FrontendBuildIdentity = { schemaVersion: "serai.frontend-build-inputs.v1", digest: "1".repeat(64), errors: [] };
    const changed = { ...build, digest: "2".repeat(64) };
    const frontend = (before = build, after = build) => bindSystemEvalEvidence({
      codeVersion: INPUT.git.head, startedAt: NOW.toISOString(), frontendBuild: { before, after }
    }, { source: "frontend", before: INPUT, after: INPUT, capturedAt: NOW.toISOString() });
    const admit = (value: unknown, currentFrontendBuild = build) => assessSystemEvalEvidence(value, {
      source: "frontend", currentIdentity: INPUT, currentFrontendBuild, now: NOW
    });
    expect(admit(frontend())).toEqual([]);
    expect(admit(frontend(), changed)).toContain("Frontend production build changed during observation or differs from the current build");
    expect(admit(frontend(build, changed), changed)).toContain("Frontend production build changed during observation or differs from the current build");
    expect(admit(frontend(), { ...build, digest: null, errors: ["unavailable"] })).toContain("Frontend production build identity is unavailable");
    const omitted = frontend();
    delete omitted.frontendBuild;
    expect(admit(omitted)).toContain("Frontend report lacks independently checked production build bytes around its observations");
  });
});
