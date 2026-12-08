import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSystemEvalHistoryCli } from "../../src/system-eval/history-cli.js";
import { describe, expect, it } from "vitest";
import { canonicalMeasurementJsonV2, measurementIdentityDigest, measurementIdentityDigestV2, compareMeasurementIdentity, type MeasurementInputIdentity } from "../../src/measurement-identity.js";
import { createSystemEvalInterpretation, compareSystemEvalInterpretations, replaySystemEvalArtifact } from "../../src/system-eval/history-contract.js";
import { buildDelayLedger, compareLedgerHistory } from "../../src/system-eval/attribution.js";
import { createAttributionInterpretation, readDelayLedger, type AttributionInterpretationInput } from "../../src/system-eval/attribution-contract.js";
import { bindSystemEvalEvidence, assessSystemEvalEvidence } from "../../src/system-eval/evidence-envelope.js";
import { computeSystemEval } from "../../src/system-eval/score.js";

// Captured from 5e4d7a0 with en-US collation; legacy replay is not a portability promise.
const legacy = JSON.parse(readFileSync(new URL("./fixtures/canonicalization-v1.json", import.meta.url), "utf8"));
const context = legacy.interpretation.context;
const attributionContext: AttributionInterpretationInput = { ...context, inputMode: "live" };
const now = new Date("2026-10-09T11:00:00.000Z");
const identity: MeasurementInputIdentity = {
  schemaVersion: "serai.measurement-inputs.v2", profileId: "system-eval", git: { head: "a".repeat(40), dirty: false },
  sourceDigest: "b".repeat(64), buildDigest: "c".repeat(64), dependencyDigest: "d".repeat(64), environmentDigest: "e".repeat(64), fileCount: 1, errors: []
};

describe("versioned measurement canonicalization", () => {
  it("fixes nested mixed-case and Unicode UTF-16 bytes", () => {
    const value = { ä: 1, z: { a: 1, B: 2, "😀": 3, "\ue000": 4 }, Z: 5, a: 6 };
    const expected = '{"Z":5,"a":6,"z":{"B":2,"a":1,"😀":3,"":4},"ä":1}';
    expect(canonicalMeasurementJsonV2(value)).toBe(expected);
    expect(measurementIdentityDigestV2(value)).toBe("5d3e1643788cd176f39eb26f8933fa8b8611f9aad6962a9f5b7bd7f9e0ef3e70");
  });

  it("retains cycle rejection, repeated DAG nodes, and finite JSON constraints in v2", () => {
    const shared = { a: -0, B: 2 }; const cycle: unknown[] = []; cycle.push(cycle);
    expect(() => canonicalMeasurementJsonV2(cycle)).toThrow(/cycle/);
    expect([shared, shared].map(canonicalMeasurementJsonV2)).toEqual(['{"B":2,"a":0}', '{"B":2,"a":0}']);
    for (const value of [NaN, Infinity, -Infinity]) expect(() => canonicalMeasurementJsonV2({ value })).toThrow(/finite/);
  });

  it("uses the same v2 bytes across actual Node default locales", () => {
    const script = `import {canonicalMeasurementJsonV2,measurementIdentityDigestV2} from './src/measurement-identity.ts'; import {createSystemEvalInterpretation} from './src/system-eval/history-contract.ts'; import {createAttributionInterpretation} from './src/system-eval/attribution-contract.ts'; import {buildDelayLedger} from './src/system-eval/attribution.ts'; const v={ä:{a:1,B:2},z:3,Z:4}; const ledger={capturedAt:'2026-01-01T00:00:00Z',totalMs:0,paths:['ä','z','Z','a'].map(path=>({path,totalMs:0,stages:[]})),rankedCauses:[],antipatterns:[]}; console.log(JSON.stringify([Intl.DateTimeFormat().resolvedOptions().locale,canonicalMeasurementJsonV2(v),measurementIdentityDigestV2(v),createSystemEvalInterpretation({token_micro_mean:1}),createAttributionInterpretation(ledger),buildDelayLedger([{path:'fixture',stages:['ä','z','Z','a'].map(cause=>({stage:cause,cause,ms:1}))}],'2026-01-01T00:00:00Z')]));`;
    const outputs = ["en_US.UTF-8", "sv_SE.UTF-8", "tr_TR.UTF-8"].map((locale) => JSON.parse(execFileSync(process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script], { encoding: "utf8", env: { ...process.env, LANG: locale, LC_ALL: locale } })));
    expect(new Set(outputs.map((row) => row[0])).size).toBe(3);
    expect(new Set(outputs.map((row) => JSON.stringify(row.slice(1)))).size).toBe(1);
  });

  it("replays frozen v1 and new v2 under unchanged reward arithmetic but refuses cross-version continuity", () => {
    expect(replaySystemEvalArtifact(legacy)).toEqual({ status: "REPLAYED", reasons: [], evaluation: computeSystemEval(legacy.measurement) });
    const current = createSystemEvalInterpretation(legacy.measurement, context);
    expect(current.schemaVersion).toBe("serai.system-eval-interpretation.v2");
    expect(replaySystemEvalArtifact({ measurement: legacy.measurement, interpretation: current }).evaluation).toEqual(computeSystemEval(legacy.measurement));
    expect(compareSystemEvalInterpretations(legacy.interpretation, current)).toMatchObject({ status: "BREAK", reasons: expect.arrayContaining(["REPORT_SCHEMA_CHANGED"]) });
    for (const schemaVersion of [undefined, "serai.system-eval-interpretation.v99", "serai.system-eval-interpretation.v1"]) {
      expect(replaySystemEvalArtifact({ measurement: legacy.measurement, interpretation: { ...current, schemaVersion } }).status).toBe("INVALID");
    }
    expect(replaySystemEvalArtifact({ ...legacy, measurement: { ...legacy.measurement, token_micro_mean: 1 } }).status).toBe("INVALID");
  });

  it("reports a null history score delta across versions and never rewrites old bytes", () => {
    const root = mkdtempSync(join(tmpdir(), "measurement-v2-history-"));
    try {
      const bytes = JSON.stringify(legacy);
      writeFileSync(join(root, "before.json"), bytes);
      writeFileSync(join(root, "after.json"), JSON.stringify({ measurement: legacy.measurement, interpretation: createSystemEvalInterpretation(legacy.measurement, context) }));
      const result = runSystemEvalHistoryCli(["compare", "--before", "before.json", "--after", "after.json"], root);
      expect(result.exitCode).toBe(2);
      expect(result.output).toMatchObject({ status: "BREAK", scoreDelta: null, certifiesRelease: false });
      expect(readFileSync(join(root, "before.json"), "utf8")).toBe(bytes);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("verifies legacy attribution and makes cross-version deltas unavailable", () => {
    const previous = readDelayLedger(legacy.ledger)!;
    const paths = previous.paths.map((path) => ({ path: path.path, stages: path.stages }));
    const current = buildDelayLedger(paths, now.toISOString(), attributionContext);
    const oldCurrent = { ...current, schemaVersion: "serai.delay-attribution.v1" };
    oldCurrent.interpretation = createAttributionInterpretation(oldCurrent, attributionContext, oldCurrent.schemaVersion);
    expect(compareLedgerHistory(oldCurrent, previous).comparability.status).toBe("COMPARABLE");
    expect(compareLedgerHistory(current, previous)).toMatchObject({ totalMsDelta: null, comparability: { status: "BREAK", reasons: expect.arrayContaining(["ATTRIBUTION_SCHEMA_CHANGED"]) } });
    expect(compareLedgerHistory({ ...current, schemaVersion: "serai.delay-attribution.v1" }, previous)).toMatchObject({ totalMsDelta: null, comparability: { status: "BREAK", reasons: expect.arrayContaining(["ATTRIBUTION_OBSERVATION_IDENTITY_MISMATCH"]) } });
    expect(readDelayLedger({ ...current, schemaVersion: "serai.delay-attribution.v99" })).toBeNull();
    expect(compareLedgerHistory({ ...current, schemaVersion: undefined }, previous).totalMsDelta).toBeNull();
    expect(compareLedgerHistory({ ...oldCurrent, totalMs: 1 }, previous).comparability.reasons).toContain("ATTRIBUTION_OBSERVATION_IDENTITY_MISMATCH");
  });

  it("dispatches evidence by declared schema and rejects stripped, unknown, mixed, and tampered versions", () => {
    const body = { codeVersion: identity.git.head, generatedAt: now.toISOString(), a: 1, B: 2 };
    const bound = bindSystemEvalEvidence(body, { source: "coldStart", before: identity, after: identity, capturedAt: now.toISOString() });
    const assess = (report: unknown, currentIdentity = identity) => assessSystemEvalEvidence(report, { source: "coldStart", currentIdentity, now });
    expect(assess(bound)).toEqual([]);
    const envelope = bound.measurementEvidence as Record<string, unknown>;
    const oldIdentity = { ...identity, schemaVersion: "serai.measurement-inputs.v1" as const };
    const old = { ...body, measurementEvidence: { ...envelope, schemaVersion: "serai.system-eval-evidence.v1", before: oldIdentity, after: oldIdentity, payloadSha256: measurementIdentityDigest(body) } };
    expect(assess(old, oldIdentity)).toEqual([]);
    expect(assess(old)).toContain("Current candidate: Measurement input schema changed");
    expect(compareMeasurementIdentity(oldIdentity, identity).stable).toBe(false);
    for (const schemaVersion of [undefined, "serai.measurement-inputs.v99"]) expect(compareMeasurementIdentity(identity, { ...identity, schemaVersion }).stable).toBe(false);
    for (const schemaVersion of [undefined, "serai.system-eval-evidence.v99"]) expect(assess({ ...bound, measurementEvidence: { ...envelope, schemaVersion } })).toContain("Unknown measurement evidence schema");
    expect(assess({ ...bound, measurementEvidence: { ...envelope, before: oldIdentity } })).toContain("Evidence and input schema versions disagree");
    const lowerBody = { codeVersion: identity.git.head, generatedAt: now.toISOString(), value: 1 };
    const lower = bindSystemEvalEvidence(lowerBody, { source: "coldStart", before: identity, after: identity, capturedAt: now.toISOString() });
    expect(assess({ ...lower, measurementEvidence: { ...(lower.measurementEvidence as object), schemaVersion: "serai.system-eval-evidence.v1", before: oldIdentity, after: oldIdentity } }, oldIdentity)).toContain("Source report payload does not match its evidence digest");
    expect(assess({ ...bound, a: 2 })).toContain("Source report payload does not match its evidence digest");
  });
});
