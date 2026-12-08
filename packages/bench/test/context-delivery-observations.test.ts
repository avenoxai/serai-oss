import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { captureContextDelivery, contextDeliverySourceFromFrame, contextDeliverySourceFromInjection, DEFAULT_TUNING, type ContextDeliveryCapture } from "@serai/core";
import { evaluateContextDeliveryObservations, measureOfflineWire, parseContextDeliveryObservations, runContextReadinessOffline } from "../src/context-readiness-offline.js";
import { strictContextReadinessExitCode, readContextDeliveryObservationFile } from "../src/context-readiness-offline-cli.js";
import { loadCorpusDir } from "../src/corpus.js";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

function fixture() {
  const items = [
    { sourceKind: "docs", sourceId: "source-one", citationId: "cite-one", content: "The current deployment region is eu-west." },
    { sourceKind: "docs", sourceId: "source-two", citationId: "cite-two", content: "The active owner is the platform team." }
  ];
  const frame = { version: "context-frame.v1", retrieval: { items, citations: items.map(item => ({ id: item.citationId, sourceKind: item.sourceKind, sourceId: item.sourceId })) } };
  const bundle = { items, contextSnapshotId: "snapshot-one", contractHash: "contract-one", stateHash: "state-one",
    contract: { scope: { workspaceId: "ws_fixture", projectId: "project_fixture", actorId: "actor_fixture", surface: "mcp" } } };
  const source = contextDeliverySourceFromFrame(bundle, frame);
  const trimmed = { ...frame, retrieval: { items: items.slice(0, 1), citations: frame.retrieval.citations.slice(0, 1) } };
  const wire = JSON.stringify({ content: [{ type: "text", text: JSON.stringify(trimmed) }] });
  const capture = captureContextDelivery({ source, serialized: wire, transport: "mcp.tool-result" });
  return { bundle, source, items, frame, wire, capture };
}

describe("delivery observations in the existing offline readiness report", () => {
  it("keeps absent transport evidence unknown", () => {
    expect(evaluateContextDeliveryObservations()).toMatchObject({ status: "UNKNOWN", observationCount: 0, totalObservedRawTokenizerCount: null });
  });

  it("proves final trim identity while keeping selection, compilation, emission and citation separate", () => {
    const { capture, wire } = fixture();
    const report = evaluateContextDeliveryObservations([{ capture, wire }]);
    expect(report).toMatchObject({ status: "PASS", observationAuthenticity: "UNKNOWN", runtimeRecoveryEnforcement: "UNKNOWN", modelCorrectness: "UNKNOWN" });
    expect(report.rows[0]).toMatchObject({ origin: "same-process-capture", wireIdentity: "PASS", wireEvidenceLinkage: "PASS",
      stages: { selected: { count: 2 }, compiled: { count: 2 }, emitted: { count: 1 }, cited: { status: "unobserved" } }, postCompileDropped: { count: 1 } });
    expect(report.totalObservedRawTokenizerCount).toBe(measureOfflineWire(wire).rawTokenizerCount);
  });

  it("charges repeat emissions again while rejecting a duplicated observation id", () => {
    const { capture, wire, source } = fixture();
    const repeated = captureContextDelivery({ source, serialized: wire, transport: "mcp.tool-result" });
    const report = evaluateContextDeliveryObservations([{ capture, wire }, { capture: repeated, wire }]);
    expect(report).toMatchObject({ status: "PASS", observationCount: 2, uniquePayloads: 1, repeatedPayloadEmissions: 1 });
    expect(report.totalObservedRawTokenizerCount).toBe(2 * measureOfflineWire(wire).rawTokenizerCount);
    const duplicate = evaluateContextDeliveryObservations([{ capture, wire }, { capture, wire }]);
    expect(duplicate).toMatchObject({ status: "FAIL", totalObservedRawTokenizerCount: null });
    expect(duplicate.rows[1]!.violations).toContain("duplicate-emission-observation");
  });

  it("accepts bounded imported evidence only as supplied and never authenticates the observation", () => {
    const { capture, wire } = fixture();
    const imported = parseContextDeliveryObservations(JSON.stringify([{ capture, wire }]));
    expect(evaluateContextDeliveryObservations(imported)).toMatchObject({ status: "PASS", observationAuthenticity: "UNKNOWN",
      rows: [{ origin: "supplied", observationAuthenticity: "UNKNOWN", remoteReceipt: "UNKNOWN" }] });
  });

  it("fails changed wire bytes, invented stage entries, fabricated drops and absent citations", () => {
    const { capture, wire, source } = fixture();
    const wrongWire = evaluateContextDeliveryObservations([{ capture, wire: wire + " " }]);
    expect(wrongWire.rows[0]!.violations).toContain("emitted-wire-identity-mismatch");
    const forged = structuredClone(capture);
    forged.emitted.entries[0]!.sourceId = "invented-source";
    expect(evaluateContextDeliveryObservations([{ capture: forged, wire }]).rows[0]!.violations).toEqual(expect.arrayContaining([
      "emitted-identity-mismatch", "emitted-digest-mismatch", "emitted-body-linkage-mismatch"
    ]));
    const hiddenDrop = structuredClone(capture);
    hiddenDrop.postCompileDropped.count = 0;
    expect(evaluateContextDeliveryObservations([{ capture: hiddenDrop, wire }]).rows[0]!.violations).toContain("post-trim-drop-mismatch");
    const cited = captureContextDelivery({ source, serialized: wire, transport: "mcp.tool-result", reportedCitationIds: ["cite-two"] });
    expect(evaluateContextDeliveryObservations([{ capture: cited, wire }]).rows[0]!.violations).toContain("reported-citation-not-emitted");
  });

  it("does not turn an unretained wire or an uncaptured stage into complete evidence", () => {
    const { capture, wire } = fixture();
    expect(evaluateContextDeliveryObservations([{ capture }])).toMatchObject({ status: "INCOMPLETE", totalObservedRawTokenizerCount: null });
    const withoutSource = captureContextDelivery({ serialized: wire, transport: "mcp.tool-result" });
    expect(evaluateContextDeliveryObservations([{ capture: withoutSource, wire }])).toMatchObject({ status: "INCOMPLETE" });
  });

  it("rejects fabricated citation links even when supplied stages agree on the fabrication", () => {
    const { capture, wire } = fixture();
    const forged = structuredClone(capture);
    const hash = (value: string) => createHash("sha256").update(value).digest("hex");
    for (const stage of [forged.selected, forged.compiled, forged.emitted]) {
      const entry = stage.entries[0]!;
      entry.citationId = "absent-from-wire";
      entry.identityHash = hash(JSON.stringify([entry.sourceKind, entry.sourceId, entry.citationId]));
      stage.digest = hash(stage.entries.map(row => JSON.stringify(row) + "\n").join(""));
    }
    forged.cited = { status: "reported", authenticity: "UNKNOWN", citationIds: ["absent-from-wire"], omittedCount: 0 };
    const report = evaluateContextDeliveryObservations([{ capture: forged, wire }]);
    expect(report).toMatchObject({ status: "FAIL", rows: [{ wireIdentity: "PASS", wireEvidenceLinkage: "FAIL" }] });
    expect(report.rows[0]!.violations).toEqual(["emitted-citation-linkage-mismatch"]);
  });

  it("keeps an unclassified structured transport incomplete despite supplied completeness flags", () => {
    const { capture } = fixture();
    const forged = structuredClone(capture);
    const wire = JSON.stringify({ content: [{ type: "text", text: "Unclassified host text." }] });
    forged.payload.sha256 = createHash("sha256").update(wire).digest("hex");
    forged.payload.utf8Bytes = Buffer.byteLength(wire);
    expect(evaluateContextDeliveryObservations([{ capture: forged, wire }])).toMatchObject({ status: "INCOMPLETE",
      rows: [{ wireIdentity: "PASS", wireEvidenceLinkage: "UNKNOWN" }] });
  });

  it("detects evidence introduced after compilation even when its wire hashes are genuine", () => {
    const { source, frame } = fixture();
    const injected = { sourceKind: "docs", sourceId: "not-compiled", citationId: "extra", content: "Uncompiled evidence." };
    const wire = JSON.stringify({ content: [{ type: "text", text: JSON.stringify({ ...frame,
      retrieval: { items: [injected], citations: [{ id: "extra", sourceKind: "docs", sourceId: "not-compiled" }] } }) }] });
    const capture = captureContextDelivery({ source, serialized: wire, transport: "mcp.tool-result" });
    expect(evaluateContextDeliveryObservations([{ capture, wire }]).rows[0]!.violations).toContain("emitted-source-not-compiled");
  });

  it("hashes the whole MCP result and observes its second text channel", () => {
    const { source, frame, wire: firstWire } = fixture();
    const wire = JSON.stringify({ content: [...JSON.parse(firstWire).content, { type: "text", text: JSON.stringify(frame) }] });
    const capture = captureContextDelivery({ source, serialized: wire, transport: "mcp.tool-result" });
    const report = evaluateContextDeliveryObservations([{ capture, wire }]);
    expect(report).toMatchObject({ status: "PASS", rows: [{ stages: { emitted: { count: 3 } } }] });
    expect(report.totalObservedRawTokenizerCount).toBe(measureOfflineWire(wire).rawTokenizerCount);
  });

  it("keeps free-text semantic linkage unknown even when exact hook bytes match", () => {
    const { bundle, items } = fixture();
    const source = contextDeliverySourceFromInjection(bundle, items.map(item => ({ ...item, text: item.content })));
    const wire = JSON.stringify({ hookSpecificOutput: { additionalContext: items[0]!.content } });
    const capture = captureContextDelivery({ source, serialized: wire, transport: "hook.stdout" });
    expect(evaluateContextDeliveryObservations([{ capture, wire }])).toMatchObject({ status: "PASS",
      rows: [{ wireIdentity: "PASS", wireEvidenceLinkage: "UNKNOWN", stages: { emitted: { count: 1 } }, postCompileDropped: { count: 1 } }] });
  });

  it("bounds file and in-memory inputs before they can borrow a report verdict", () => {
    const { capture, wire } = fixture();
    expect(() => evaluateContextDeliveryObservations(Array.from({ length: 65 }, () => ({ capture, wire })))).toThrow(/64 emissions/);
    expect(() => parseContextDeliveryObservations("{}")).toThrow(/array/);
    expect(() => evaluateContextDeliveryObservations([{ capture: {} as ContextDeliveryCapture }])).toThrow(/identity/);
    const dir = mkdtempSync(join(tmpdir(), "serai-delivery-observations-"));
    try {
      const path = join(dir, "observations.json");
      writeFileSync(path, JSON.stringify([{ capture, wire }]));
      expect(readContextDeliveryObservationFile(path)).toHaveLength(1);
      writeFileSync(path, " ".repeat(6 * 1024 * 1024 + 1));
      expect(() => readContextDeliveryObservationFile(path)).toThrow(/6 MiB/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("projects delivery beside existing compiler quality without promoting model success", () => {
    const scenario = loadCorpusDir(fileURLToPath(new URL("../corpus/public", import.meta.url))).find(row => row.scenarioId === "exact-match-anchor")!;
    const { capture, wire } = fixture();
    const options = { candidateTuning: DEFAULT_TUNING, incumbentTuning: DEFAULT_TUNING, candidateLabel: "fixture", incumbentLabel: "fixture", codeVersion: "fixture-code" };
    const before = runContextReadinessOffline([scenario], options);
    const after = runContextReadinessOffline([scenario], { ...options, deliveryObservations: [{ capture, wire }] });
    expect(after.qualitySha256).toBe(before.qualitySha256);
    expect(after).toMatchObject({ readiness: "INCOMPLETE", modelBenefit: "UNKNOWN", recovery: { status: "UNKNOWN" }, delivery: { status: "PASS" } });
  });
});

describe("composed strict context readiness admission", () => {
  it.each([
    ["PASS", "FAIL", undefined, 1],
    ["UNKNOWN", "FAIL", "PASS", 1],
    ["PASS", "INCOMPLETE", "PASS", 4],
    ["PASS", "COMPLETE", "FAIL", 1],
    ["PASS", "COMPLETE", "INCOMPLETE", 4],
    ["PASS", "COMPLETE", undefined, 0],
    ["PASS", "COMPLETE", "PASS", 0]
  ] as const)("joins quality %s, diagnostic %s and delivery %s", (quality, diagnostic, delivery, expected) => {
    expect(strictContextReadinessExitCode(quality, diagnostic, delivery)).toBe(expected);
  });
});
