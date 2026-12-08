import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { applyTuningOverrides, countModelTokens, DEFAULT_TUNING, sha256, type ContextFrameV1, type HubTuning } from "@serai/core";
import { loadCorpusDir } from "../src/corpus.js";
import { buildScenarioDataset, buildScenarioFrame, buildScenarioFrames, scoreScenarioFrames } from "../src/runner.js";
import { observeOfflineAdmission } from "../src/offline-admission.js";
import { withFrozenClock } from "../src/micro/clock.js";
import { CONTEXT_READINESS_PROPERTIES, evaluateContextRecovery, readinessPropertyEligibility, resolveReadinessIncumbentSpec, runContextReadinessOffline, frameMetrics, type ContextRecoveryObservation } from "../src/context-readiness-offline.js";

const corpus = loadCorpusDir(fileURLToPath(new URL("../corpus/public", import.meta.url)));
const generatedCorpus = loadCorpusDir(fileURLToPath(new URL("../corpus/generated", import.meta.url)));
const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex", sessionId: "offline-fixture" };
const scenario = corpus.find(item => item.scenarioId === "exact-match-anchor")!;
// Every readiness run must STATE its baseline; these fixtures state the registry default.
const DEFAULT_INCUMBENT = { incumbentTuning: DEFAULT_TUNING, incumbentLabel: "registry default (fixture)" } as const;
const READINESS_TASK_IDS = ["exact-match-anchor", "seat-private-isolation", "authority-invalid-at-decoy-withheld"];
function observed(): ContextRecoveryObservation {
  const frame = withFrozenClock(scenario.dataset.nowIso, () => buildScenarioFrame(buildScenarioDataset(scenario), scenario));
  const sources = frame.retrieval.items.map(({ sourceKind, sourceId }) => ({ sourceKind, sourceId }));
  return { scope, unresolved: [], reads: [{ scope, kind: "initial", query: scenario.request.task ?? "", admitted: [...sources], delivered: [...sources], cited: frame.retrieval.citations.map(({ sourceKind, sourceId }) => ({ sourceKind, sourceId })), wire: JSON.stringify(frame), latencyMs: 1 }],
    terminal: "supported", supportingSources: sources.slice(0, 1), feedback: sources.slice(0, 1).map(source => ({ ...source, outcome: "helped" })) };
}

describe("offline context recovery observation contract", () => {
  it("leaves missing observations unknown rather than granting a vacuous success", () => {
    expect(evaluateContextRecovery()).toMatchObject({ status: "UNKNOWN" });
  });
  it("checks actual frame sources and labels raw versus budget-adjusted local counts", () => {
    const input = observed();
    expect(input.supportingSources.length).toBeGreaterThan(0);
    const result = evaluateContextRecovery(input);
    expect(result).toMatchObject({ status: "PASS", factualCorrectness: "UNKNOWN", observationAuthenticity: "UNKNOWN", finalWireTokenMeasurement: { rawTokenizerCount: countModelTokens({ text: input.reads[0]!.wire!, sourceKind: "mixed" }).rawCount, budgetAdjustedCount: countModelTokens({ text: input.reads[0]!.wire!, sourceKind: "mixed" }).count, providerUsage: "UNKNOWN" } });
  });
  it("accepts two targeted reads ending in explicit abstention, but refuses a third", () => {
    const input = observed(); input.terminal = "abstain"; input.supportingSources = []; input.feedback = []; input.unresolved = ["missing-evidence"];
    const empty = { scope, kind: "targeted" as const, query: "read precise source identifier", admitted: [], delivered: [], cited: [] };
    input.reads.push(empty, { ...empty, query: "read named source revision" });
    expect(evaluateContextRecovery(input)).toMatchObject({ status: "PASS", recoveryReads: 2, finalWireTokenMeasurement: null });
    input.reads.push(empty);
    expect(evaluateContextRecovery(input)).toMatchObject({ status: "FAIL", violations: expect.arrayContaining(["read-count-must-be-initial-plus-at-most-two"]) });
  });
  it.each(["conflict", "missing-evidence"] as const)("does not accept a supported answer with unresolved %s", issue => {
    const input = observed(); input.unresolved = [issue];
    expect(evaluateContextRecovery(input)).toMatchObject({ status: "FAIL", violations: expect.arrayContaining(["unresolved-evidence-claimed-supported"]) });
  });
  it("does not confuse provider failure with unresolved evidence when local support exists", () => {
    const input = observed(); input.reads[0]!.providerStatus = "failed";
    expect(evaluateContextRecovery(input)).toMatchObject({ status: "PASS", factualCorrectness: "UNKNOWN" });
  });
  it("rejects scope changes, excluded-source reentry, fabricated citations and unlinked feedback", () => {
    const input = observed();
    input.reads[0]!.scope = { ...scope, projectId: "another-project" };
    const invented = { sourceKind: "memories", sourceId: "not-admitted" };
    input.reads[0]!.delivered.push(invented);
    input.reads[0]!.cited.push({ ...invented, sourceId: "not-delivered" });
    input.feedback.push({ ...invented, sourceId: "unrelated-feedback", outcome: "wrong" });
    expect(evaluateContextRecovery(input).violations).toEqual(expect.arrayContaining(["read-scope-mismatch", "unadmitted-source-delivered", "undelivered-source-cited", "unlinked-or-invalid-feedback"]));
  });
  it("refuses unbounded observations and invalid latency rather than fabricating a number", () => {
    const input = observed(); input.reads[0]!.wire = "x".repeat(512 * 1024);
    expect(() => evaluateContextRecovery(input)).toThrow(/512 KiB/);
    const unsupported = observed(); unsupported.reads[0]!.admitted[0] = { sourceKind: "invented-provider", sourceId: "x" };
    expect(() => evaluateContextRecovery(unsupported)).toThrow(/evidence source list/);
    const malformed = observed(); malformed.reads[0]!.latencyMs = Number.NaN;
    expect(() => evaluateContextRecovery(malformed)).toThrow(/Latency/);
  });
});

describe("fixed-corpus compiler observations", () => {
  it("uses the same frozen tasks across all three arms and never assigns hub-off model failure", () => {
    const tasks = corpus.filter(item => ["exact-match-anchor", "seat-private-isolation", "authority-invalid-at-decoy-withheld"].includes(item.scenarioId));
    const before = JSON.stringify(tasks);
    const report = runContextReadinessOffline(tasks, { candidateTuning: DEFAULT_TUNING, candidateLabel: "identity control", ...DEFAULT_INCUMBENT, codeVersion: "fixture-code" });
    expect(report.rows).toHaveLength(tasks.length * 3);
    for (const id of report.taskIds) {
      const rows = report.rows.filter(row => row.scenarioId === id);
      expect(new Set(rows.map(row => row.scenarioSha256)).size).toBe(1);
      expect(rows[0]!.metrics?.frameWireTokenMeasurement.rawTokenizerCount).toBe(rows[1]!.metrics?.frameWireTokenMeasurement.rawTokenizerCount);
      // Compiler timing lives in `timing`, never inside the reproducible `metrics` digest.
      expect(rows[0]!.timing?.compileLatencyMs).toBeGreaterThan(0);
      expect(rows[2]).toMatchObject({ arm: "hub-off", metrics: null, l0: null, modelTaskSuccess: "UNKNOWN" });
    }
    expect(report).toMatchObject({ modelBenefit: "UNKNOWN", readiness: "INCOMPLETE", recovery: { status: "UNKNOWN" }, coverage: { providerDown: { status: "UNKNOWN" }, empty: { status: "UNKNOWN" } } });
    expect(JSON.stringify(tasks)).toBe(before);
  });
  it("does not let a known-gap flag hide provable missing evidence", () => {
    const impossible = structuredClone(scenario);
    impossible.knownGap = "test-only-anti-gaming";
    impossible.labels.mustInclude = [{ kind: "frame-text", ref: "DEFINITELY_ABSENT_SENTINEL_712581", why: "Anti-gaming evaluator fixture; intentionally impossible requirement." }];
    const report = runContextReadinessOffline([impossible], { candidateTuning: DEFAULT_TUNING, candidateLabel: "identity control", ...DEFAULT_INCUMBENT, codeVersion: "fixture-code" });
    expect(report.rows[0]!.l0).toMatchObject({ acceptance: "OBSERVED_FAILURE", violationCount: expect.any(Number) });
    expect(report.rows[0]!.l0!.violationCount).toBeGreaterThan(0);
  });
  it("compiles an actual task without a fetch adapter or model call", () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network is forbidden in this evaluator"));
    try {
      runContextReadinessOffline([scenario], { candidateTuning: DEFAULT_TUNING, candidateLabel: "identity", ...DEFAULT_INCUMBENT, codeVersion: "fixture" });
      expect(fetch).not.toHaveBeenCalled();
    } finally { fetch.mockRestore(); }
  });
  it("scores the frame it measured and keeps compiler timing out of the semantic digest", () => {
    // A task whose two compiles genuinely differ, so "which frame was reported" is decidable:
    // report the rebuilt frame (or score a third compile) and the assertions below break.
    const diverging = generatedCorpus.find(task => {
      const { frame, rebuiltFrame } = withFrozenClock(task.dataset.nowIso, () => buildScenarioFrames(task, DEFAULT_TUNING));
      return sha256(JSON.stringify(frame)) !== sha256(JSON.stringify(rebuiltFrame));
    });
    expect(diverging, "expected at least one generated task whose rebuild diverges").toBeDefined();
    const task = diverging!;

    const report = runContextReadinessOffline([task], { candidateTuning: DEFAULT_TUNING, candidateLabel: "identity control", ...DEFAULT_INCUMBENT, codeVersion: "fixture-code" });
    const row = report.rows.find(entry => entry.arm === "hub-incumbent")!;
    const { frame, rebuiltFrame } = withFrozenClock(task.dataset.nowIso, () => buildScenarioFrames(task, DEFAULT_TUNING));
    const scored = withFrozenClock(task.dataset.nowIso, () => scoreScenarioFrames(task, { frame, rebuiltFrame }));

    // The measured bytes and the scored bytes are the same compile.
    expect(row.metrics!.frameWireSha256).toBe(sha256(JSON.stringify(frame)));
    expect(row.metrics!.frameWireSha256).not.toBe(sha256(JSON.stringify(rebuiltFrame)));
    expect(row.l0!.composite).toBe(scored.composite);
    expect(row.l0!.scorerResults.map(entry => [entry.scorer, entry.score, entry.violations])).toEqual(
      scored.scorerResults.map(entry => [entry.scorer, entry.score, entry.violations.length])
    );

    expect(row.admission).toEqual(observeOfflineAdmission(task, scored, [
      ...(row.metrics!.excludedMemoryCollectionReentries ? ["excluded-memory-reentry"] : []),
      ...(row.metrics!.citationParity.status === "FAIL" ? ["citation-link-invalid"] : [])
    ]));

    // Timing is observation metadata, not part of the digest.
    expect(row.metrics).not.toHaveProperty("compileLatencyMs");
    expect(row.timing!.compileLatencyMs).toBeGreaterThan(0);
    expect(report.compilerLatency.find(entry => entry.arm === "hub-incumbent")).toMatchObject({ samples: 1 });
  });

  it("repeats the semantic metrics digest across runs while timing stays free to vary", () => {
    const options = { candidateTuning: DEFAULT_TUNING, candidateLabel: "identity control", ...DEFAULT_INCUMBENT, codeVersion: "fixture-code" };
    const first = runContextReadinessOffline([scenario], options);
    const second = runContextReadinessOffline([scenario], options);

    expect(JSON.stringify(first.rows.map(row => row.metrics))).toBe(JSON.stringify(second.rows.map(row => row.metrics)));
    expect(first.corpusSha256).toBe(second.corpusSha256);
    expect(first.rows[0]!.timing!.compileLatencyMs).toBeGreaterThan(0);
  });

  it("rejects empty and duplicated task sets", () => {
    const options = { candidateTuning: DEFAULT_TUNING, candidateLabel: "identity", ...DEFAULT_INCUMBENT, codeVersion: "fixture" };
    expect(() => runContextReadinessOffline([], options)).toThrow(/nonempty fixed corpus/);
    expect(() => runContextReadinessOffline([scenario, scenario], options)).toThrow(/unique scenarios/);
  });
});


describe("offline token and citation measurement integrity", () => {
  function compiled(): ContextFrameV1 {
    return withFrozenClock(scenario.dataset.nowIso, () => buildScenarioFrame(buildScenarioDataset(scenario), scenario));
  }
  it("token metadata exposes multiplier and forced fallback instead of implying exact usage", () => {
    const frame = compiled();
    vi.stubEnv("SERAI_TOKENIZER_FAST_ESTIMATE", "1");
    try {
      const measurement = frameMetrics(frame, scenario).frameWireTokenMeasurement;
      const text = JSON.stringify(frame), expected = countModelTokens({ text, sourceKind: "mixed" });
      expect(measurement).toMatchObject({ rawTokenizerCount: expected.rawCount, budgetAdjustedCount: expected.count, multiplier: expected.multiplier,
        tokenizerName: expected.tokenizerName, tokenizerLibrary: expected.tokenizerLibrary, tokenizerLibraryVersion: expected.tokenizerLibraryVersion,
        fallbackLibrary: expected.fallbackLibrary, fastEstimateRequested: true, rawCountMethod: "core-heuristic-fallback", providerUsage: "UNKNOWN",
        utf8Bytes: Buffer.byteLength(text), utf8ByteProxy: { count: Math.ceil(Buffer.byteLength(text) / 4), method: "ceil(utf8Bytes / 4)" } });
      expect(measurement.budgetAdjustedCount).toBeGreaterThan(measurement.rawTokenizerCount);
    } finally { vi.unstubAllEnvs(); }
  });
  it("rejects corrupt citation links inside supplied frame wire even when summarized sources agree", () => {
    const input = observed(), frame = JSON.parse(input.reads[0]!.wire!) as ContextFrameV1;
    frame.retrieval.items[0]!.citationId = "missing-wire-citation";
    input.reads[0]!.wire = JSON.stringify(frame);
    expect(evaluateContextRecovery(input)).toMatchObject({ status: "FAIL", wireCitationIntegrity: "FAIL", violations: expect.arrayContaining(["wire-citation-link-invalid"]) });
  });
  it.each([
    ["swapped links", (frame: ContextFrameV1) => { const [a, b] = frame.retrieval.items; [a!.citationId, b!.citationId] = [b!.citationId, a!.citationId]; }],
    ["missing link", (frame: ContextFrameV1) => { frame.retrieval.items[0]!.citationId = "missing-citation-id"; }],
    ["orphan duplicate source", (frame: ContextFrameV1) => { frame.retrieval.citations.push({ ...frame.retrieval.citations[0]!, id: "orphan-citation-id" }); }],
    ["duplicate citation id", (frame: ContextFrameV1) => { frame.retrieval.citations.push({ ...frame.retrieval.citations[0]! }); }],
    ["conflicting citation id", (frame: ContextFrameV1) => { frame.retrieval.citations.push({ ...frame.retrieval.citations[1]!, id: frame.retrieval.citations[0]!.id }); }],
    ["duplicate item id", (frame: ContextFrameV1) => { frame.retrieval.items[1]!.id = frame.retrieval.items[0]!.id; }]
  ] as const)("citation integrity rejects %s even when source sets remain identical", (_name, mutate) => {
    const frame = compiled();
    expect(frame.retrieval.items.length).toBeGreaterThanOrEqual(2);
    expect(frameMetrics(frame, scenario).citationParity.status).toBe("PASS");
    const beforeSources = [...new Set(frame.retrieval.citations.map(citation => JSON.stringify([citation.sourceKind, citation.sourceId])))].sort();
    mutate(frame);
    expect([...new Set(frame.retrieval.citations.map(citation => JSON.stringify([citation.sourceKind, citation.sourceId])))].sort()).toEqual(beforeSources);
    expect(frameMetrics(frame, scenario).citationParity.status).toBe("FAIL");
  });
});


describe("explicit resolved incumbent (W-37-2)", () => {
  const tasks = corpus.filter(item => READINESS_TASK_IDS.includes(item.scenarioId));
  const frameShas = (report: ReturnType<typeof runContextReadinessOffline>, arm: string) =>
    report.rows.filter(row => row.arm === arm).map(row => row.metrics?.frameWireSha256 ?? null);

  it("propagates a non-default incumbent into the report identity and the hub-incumbent rows", () => {
    expect(tasks).toHaveLength(READINESS_TASK_IDS.length);
    const deployed = applyTuningOverrides(DEFAULT_TUNING, { "retrieval.entityAnchorEnabled": 1 }, 7);
    const registryRun = runContextReadinessOffline(tasks, {
      candidateTuning: DEFAULT_TUNING, candidateLabel: "identity control", ...DEFAULT_INCUMBENT, codeVersion: "fixture-code"
    });
    const deployedRun = runContextReadinessOffline(tasks, {
      candidateTuning: DEFAULT_TUNING, candidateLabel: "identity control",
      incumbentTuning: deployed, incumbentLabel: "ws_demo tuning revision 7", codeVersion: "fixture-code"
    });

    expect(deployedRun.incumbent).toEqual({ label: "ws_demo tuning revision 7", tuningSha256: sha256(deployed) });
    expect(deployedRun.incumbentTuningSha256).toBe(sha256(deployed));
    expect(deployedRun.incumbentTuningSha256).not.toBe(registryRun.incumbentTuningSha256);
    expect(registryRun.incumbentTuningSha256).toBe(sha256(DEFAULT_TUNING));
    // The baseline actually moved: every hub-incumbent frame differs, while the untouched
    // candidate arm stays byte-identical, so the delta is the one the operator deployed.
    expect(frameShas(deployedRun, "hub-incumbent")).not.toEqual(frameShas(registryRun, "hub-incumbent"));
    expect(frameShas(deployedRun, "hub-incumbent").every(value => typeof value === "string")).toBe(true);
    expect(frameShas(deployedRun, "hub-candidate")).toEqual(frameShas(registryRun, "hub-candidate"));
  });

  it.each([
    ["a missing incumbent tuning", { incumbentLabel: "stated" }],
    ["a missing incumbent label", { incumbentTuning: DEFAULT_TUNING }],
    ["an empty incumbent label", { incumbentTuning: DEFAULT_TUNING, incumbentLabel: "" }],
    ["a tuning without knobs", { incumbentTuning: { tuningVersion: "1.0.0" }, incumbentLabel: "stated" }]
  ])("refuses to assume DEFAULT_TUNING for %s", (_name, partial) => {
    expect(() => runContextReadinessOffline(tasks, {
      candidateTuning: DEFAULT_TUNING, candidateLabel: "identity control", codeVersion: "fixture-code", ...partial
    } as Parameters<typeof runContextReadinessOffline>[1])).toThrow(
      /^A resolved incumbent tuning and incumbent identity are required; this runner never assumes DEFAULT_TUNING\.$/
    );
  });
});

describe("resolveReadinessIncumbentSpec", () => {
  const files: Record<string, unknown> = {
    "overrides.json": { "retrieval.entityAnchorEnabled": 1 },
    "labelled.json": { label: "ws_demo revision 7", values: { "retrieval.entityAnchorEnabled": 1 } },
    "snapshot.json": JSON.parse(JSON.stringify(applyTuningOverrides(DEFAULT_TUNING, { "retrieval.rrfK": 80 }, 7))),
    "incomplete.json": { tuningVersion: "1.0.0+ws.7", knobs: { "retrieval.rrfK": { value: 80 } } },
    "array.json": [1, 2, 3],
    "unversioned.json": { knobs: { "retrieval.rrfK": { value: 80 } } },
    "valueless.json": { tuningVersion: "1.0.0", knobs: { "retrieval.rrfK": { class: "T" } } }
  };
  const readJson = (path: string) => {
    if (!(path in files)) throw new Error(`fixture ${path} not found`);
    return files[path];
  };

  it("names DEFAULT_TUNING explicitly for the \"default\" spec", () => {
    const resolved = resolveReadinessIncumbentSpec("default", readJson);
    expect(resolved.tuning).toBe(DEFAULT_TUNING);
    expect(resolved.label).toContain("registry DEFAULT_TUNING");
  });

  it("applies a bare override map onto DEFAULT_TUNING and keeps the path as the label", () => {
    const resolved = resolveReadinessIncumbentSpec("overrides.json", readJson);
    expect(resolved.tuning.knobs["retrieval.entityAnchorEnabled"]!.value).toBe(1);
    expect(sha256(resolved.tuning)).toBe(sha256(applyTuningOverrides(DEFAULT_TUNING, { "retrieval.entityAnchorEnabled": 1 }, 0)));
    expect(resolved.label).toBe("overrides.json (overrides applied to DEFAULT_TUNING)");
  });

  it("prefers a declared label over the path for a { label, values } file", () => {
    expect(resolveReadinessIncumbentSpec("labelled.json", readJson).label)
      .toBe("ws_demo revision 7 (overrides applied to DEFAULT_TUNING)");
  });

  it("passes a full tuning snapshot through and names its tuningVersion", () => {
    const resolved = resolveReadinessIncumbentSpec("snapshot.json", readJson);
    expect((resolved.tuning as HubTuning).tuningVersion).toBe("1.0.0+ws.7");
    expect(resolved.label).toBe("snapshot.json (tuningVersion 1.0.0+ws.7)");
  });

  it.each([
    ["  ", /^Incumbent spec must be "default" or a path to a tuning or override JSON file\.$/],
    ["incomplete.json", /^Incumbent tuning snapshot incomplete\.json is missing \d+ registry knob\(s\): /],
    ["array.json", /^Incumbent tuning file array\.json must contain a JSON object\.$/],
    ["unversioned.json", /^Incumbent tuning snapshot unversioned\.json must carry a tuningVersion\.$/],
    ["valueless.json", /^Incumbent tuning snapshot valueless\.json knob retrieval\.rrfK carries no value\.$/]
  ])("refuses the malformed spec %s", (spec, message) => {
    expect(() => resolveReadinessIncumbentSpec(spec, readJson)).toThrow(message);
  });

  it("surfaces an unknown knob in an override file instead of silently ignoring it", () => {
    expect(() => resolveReadinessIncumbentSpec("ghost.json", () => ({ "definitely.notAKnob": 1 })))
      .toThrow(/unknown-knob/);
  });
});


describe("readiness intervention table (W-37-5)", () => {
  const ALIAS = "retrieval.authorityContextEnabled";
  const DEMOTION = "retrieval.authorityDemotionEnabled";
  const ANNOTATION = "retrieval.authorityAnnotationEnabled";
  const ANCHOR = "retrieval.entityAnchorEnabled";
  const tasks = corpus.filter(item => READINESS_TASK_IDS.includes(item.scenarioId));

  it("does not label JSON-colliding snapshot values as an identity candidate", () => {
    // A historical/foreign registry dimension need not be consumed by this task to carry
    // intervention evidence. JSON alone collapses these two distinct snapshot values.
    const key = "comparison.evidence";
    const snapshot = (value: unknown): HubTuning => ({
      ...DEFAULT_TUNING,
      knobs: { ...DEFAULT_TUNING.knobs, [key]: { ...DEFAULT_TUNING.knobs[ANCHOR]!, value } }
    });
    const report = runContextReadinessOffline([scenario], {
      candidateTuning: snapshot(null), candidateLabel: "null evidence",
      incumbentTuning: snapshot(NaN), incumbentLabel: "nonfinite historical evidence",
      declaredKeys: [key], codeVersion: "fixture-code"
    });
    expect(report.interventions.changedKeys).toEqual([key]);
    expect(report.comparativeResult).toBe("CHANGED");
    expect(report.limitations.some(limitation => limitation.includes("NO_INTERVENTION"))).toBe(false);
  });

  it("reports an identity candidate as NO_INTERVENTION rather than an ablation with no effect", () => {
    const report = runContextReadinessOffline(tasks, {
      candidateTuning: DEFAULT_TUNING, candidateLabel: "identity control", ...DEFAULT_INCUMBENT,
      declaredKeys: [ALIAS, ANCHOR], codeVersion: "fixture-code"
    });

    expect(report.comparativeResult).toBe("NO_INTERVENTION");
    expect(report.interventions.declaredKeys).toEqual([ALIAS, ANCHOR]);
    expect(report.interventions.rows).toEqual([
      { key: ANNOTATION, before: 0, after: 0, intervention: "NO_INTERVENTION" },
      { key: DEMOTION, before: 0, after: 0, intervention: "NO_INTERVENTION" },
      { key: ANCHOR, before: 0, after: 0, intervention: "NO_INTERVENTION" }
    ]);
    expect(report.interventions.changedKeys).toEqual([]);
    expect(report.limitations.some(limitation => limitation.includes("NO_INTERVENTION"))).toBe(true);
  });

  it("expands the deprecated alias into both successors without counting it twice", () => {
    const report = runContextReadinessOffline(tasks, {
      candidateTuning: applyTuningOverrides(DEFAULT_TUNING, { [ALIAS]: 1 }, 1),
      candidateLabel: "authority alias arm", ...DEFAULT_INCUMBENT,
      declaredKeys: [ALIAS], codeVersion: "fixture-code"
    });

    expect(report.comparativeResult).toBe("CHANGED");
    expect(report.interventions.changedKeys).toEqual([ANNOTATION, DEMOTION]);
    expect(report.interventions.rows).toHaveLength(2);
    expect(report.interventions.rows.map(row => row.key)).not.toContain(ALIAS);
    expect(report.limitations.some(limitation => limitation.includes("NO_INTERVENTION"))).toBe(false);
  });

  it("derives the declared keys from the value diff when the arm declares none", () => {
    const report = runContextReadinessOffline(tasks, {
      candidateTuning: applyTuningOverrides(DEFAULT_TUNING, { [ANCHOR]: 1 }, 1),
      candidateLabel: "entity anchor arm", ...DEFAULT_INCUMBENT, codeVersion: "fixture-code"
    });

    expect(report.interventions.declaredKeys).toEqual([ANCHOR]);
    expect(report.interventions.rows).toEqual([{ key: ANCHOR, before: 0, after: 1, intervention: "CHANGED" }]);
    expect(report.comparativeResult).toBe("CHANGED");
  });

  it("compares against the STATED incumbent, so a knob already deployed there is NO_INTERVENTION", () => {
    const deployed = applyTuningOverrides(DEFAULT_TUNING, { [ANCHOR]: 1 }, 7);
    const report = runContextReadinessOffline(tasks, {
      candidateTuning: applyTuningOverrides(DEFAULT_TUNING, { [ANCHOR]: 1 }, 8),
      candidateLabel: "entity anchor arm",
      incumbentTuning: deployed, incumbentLabel: "ws_demo tuning revision 7",
      declaredKeys: [ANCHOR], codeVersion: "fixture-code"
    });

    expect(report.interventions.rows).toEqual([{ key: ANCHOR, before: 1, after: 1, intervention: "NO_INTERVENTION" }]);
    expect(report.comparativeResult).toBe("NO_INTERVENTION");
  });
});


describe("readiness property coverage counts (W-37-8)", () => {
  const tasks = corpus.filter(item => READINESS_TASK_IDS.includes(item.scenarioId));
  const run = (scenarios: typeof tasks) => runContextReadinessOffline(scenarios, {
    candidateTuning: DEFAULT_TUNING, candidateLabel: "identity control", ...DEFAULT_INCUMBENT, codeVersion: "fixture-code"
  });

  it("partitions the whole public corpus into eligible and unknown for every property", () => {
    const report = run(corpus);
    for (const property of CONTEXT_READINESS_PROPERTIES) {
      const counts = report.propertyCoverage[property];
      expect(counts.eligible + counts.unknown, property).toBe(corpus.length);
      expect(counts.assessed, property).toBeLessThanOrEqual(counts.eligible);
      expect(counts.taskIds, property).toHaveLength(counts.eligible);
      expect(new Set(counts.taskIds).size, property).toBe(counts.eligible);
    }
    expect(report.propertyCoverage.gradedRelevance.eligible).toBeGreaterThan(0);
  });

  it("counts an unlabelled corpus as an EMPTY graded population, not a satisfied property", () => {
    const unlabelled = structuredClone(scenario);
    unlabelled.labels.graded = [];
    const report = run([unlabelled]);

    expect(report.propertyCoverage.gradedRelevance).toMatchObject({ eligible: 0, assessed: 0, unknown: 1, taskIds: [] });
    expect(report.readinessReasons).toContain(
      "gradedRelevance: zero eligible scenarios in this corpus (eligible=0 of 1); an empty population is not a satisfied property."
    );
    expect(report.limitations).toEqual(expect.arrayContaining(report.readinessReasons));
    expect(report.readiness).toBe("INCOMPLETE");
    // The per-scenario metric is null for the same reason; the count makes the population visible.
    expect(report.rows.find(row => row.arm === "hub-candidate")!.metrics!.labeledRelevantTop5).toBeNull();
  });

  it("distinguishes variable ranking assessment from assessment guaranteed by construction", () => {
    const ranked = structuredClone(scenario);
    ranked.labels.mustNotInclude = [{ kind: "retrieval-item", ref: "absent-fixture", why: "excluded fixture" }];
    const report = run([ranked]);
    expect(report.propertyCoverage.gradedRelevance).toMatchObject({ eligible: 1, assessed: 1 });
    expect(report.propertyCoverage.forbiddenExclusion).toMatchObject({
      eligible: 1, assessed: 1, alwaysAssessed: true,
      alwaysAssessedReason: expect.stringMatching(/every supported decision lens.*never skips/)
    });
    expect(report.propertyCoverage.citationParity).toMatchObject({
      eligible: 1, assessed: 1, unknown: 0, alwaysAssessed: true,
      alwaysAssessedReason: expect.stringMatching(/every compiled candidate frame/)
    });
    expect(report.propertyCoverage.gradedRelevance).toMatchObject({ alwaysAssessed: false, alwaysAssessedReason: null });
    expect(report.propertyCoverage.budget).toMatchObject({ alwaysAssessed: false, alwaysAssessedReason: null });

    ranked.decision = "frame.compile";
    const unmeasured = run([ranked]);
    expect(unmeasured.propertyCoverage.gradedRelevance).toMatchObject({ eligible: 1, assessed: 0 });
    expect(unmeasured.readinessReasons).toContain("gradedRelevance: only 0 of 1 eligible scenarios produced a measurement.");
  });

  it("reports exclusion as unassessed when an unsupported lens executes no scorers", () => {
    const broken = structuredClone(scenario);
    broken.decision = "unknown.lens" as typeof broken.decision;
    broken.labels.mustNotInclude = [{ kind: "retrieval-item", ref: "absent-fixture", why: "declared exclusion" }];
    const report = run([broken]);
    expect(report.propertyCoverage.forbiddenExclusion).toMatchObject({
      eligible: 1, assessed: 0, alwaysAssessed: false, alwaysAssessedReason: null
    });
    expect(report.readinessReasons).toContain("forbiddenExclusion: only 0 of 1 eligible scenarios produced a measurement.");
    const row = report.rows.find(row => row.arm === "hub-candidate")!;
    expect(row.l0!.scorerResults).toEqual([]);
    // Citation integrity is still measured directly from the compiled frame, not the lens.
    expect(report.propertyCoverage.citationParity).toMatchObject({ assessed: 1, alwaysAssessed: true });
    expect(row.metrics!.citationParity.status).toMatch(/^(PASS|FAIL)$/);
  });

  it("records a budget measurement only when the budget scorer executes with a ceiling", () => {
    const bounded = structuredClone(scenario);
    bounded.decision = "frame.compile";
    bounded.labels.maxTokens = 1000;
    const report = run([bounded]);
    expect(report.propertyCoverage.budget).toMatchObject({ eligible: 1, assessed: 1 });
    expect(report.rows.find(row => row.arm === "hub-candidate")!.l0!.scorerResults)
      .toContainEqual(expect.objectContaining({ scorer: "tokenBudget", budget: { actual: expect.any(Number), ceiling: 1000 } }));
    bounded.decision = "digest.delta";
    const unmeasured = run([bounded]);
    expect(unmeasured.propertyCoverage.budget).toMatchObject({ eligible: 1, assessed: 0 });
    expect(unmeasured.readinessReasons).toContain("budget: only 0 of 1 eligible scenarios produced a measurement.");
  });

  it("names every property whose eligible population is empty", () => {
    const bare = structuredClone(scenario);
    bare.labels.graded = [];
    bare.labels.mustNotInclude = [];
    delete bare.labels.maxTokens;
    delete bare.request.maxFrameTokens;
    delete bare.request.budget;
    const report = run([bare]);

    expect(report.readinessReasons.map(reason => reason.split(":")[0])).toEqual([
      "gradedRelevance", "forbiddenExclusion", "budget"
    ]);
    expect(report.propertyCoverage.citationParity.eligible).toBe(1);
  });

  it("mirrors frameMetrics label rules in readinessPropertyEligibility", () => {
    const graded = structuredClone(scenario);
    graded.labels.graded = [{ kind: "retrieval-item", ref: "x", grade: 1, why: "below the relevance bar" }];
    expect(readinessPropertyEligibility(graded).gradedRelevance).toBe(false);
    graded.labels.graded = [{ kind: "retrieval-item", ref: "x", grade: 2, why: "relevant" }];
    expect(readinessPropertyEligibility(graded).gradedRelevance).toBe(true);
    expect(readinessPropertyEligibility(graded).citationParity).toBe(true);
  });
});
