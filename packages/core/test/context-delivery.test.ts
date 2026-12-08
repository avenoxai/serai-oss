import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildContextBundle } from "../src/context/bundle.js";
import { buildContextFrameFromBundle, resolveContextFrameResourceFromBundle } from "../src/context/frame.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createGoalProfile } from "../src/goals.js";
import {
  attachContextDeliverySource,
  captureContextDelivery,
  CONTEXT_DELIVERY_LIMITS,
  contextDeliverySource,
  contextDeliverySourceFromFrame,
  contextDeliverySourceFromInjection,
  copyContextDeliverySource,
  isNativeContextDeliveryCapture
} from "../src/context/delivery.js";

const digest = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const item = (id: string, content = `Evidence body ${id}`) => ({
  sourceKind: "memories", sourceId: id, citationId: `cite_${id}`, content
});
const frame = (items: ReturnType<typeof item>[]) => ({
  version: "context-frame.v1",
  retrieval: { items, citations: items.map(entry => ({ id: entry.citationId, sourceKind: entry.sourceKind, sourceId: entry.sourceId })) }
});
const bundle = (items: unknown[]) => ({
  contextSnapshotId: "snapshot_a", contractHash: "contract_a", stateHash: "state_a", items,
  contract: { scope: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" } }
});

afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

function fixtureBundle() {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-09T12:00:00Z"));
  const dataset = createDemoDataset();
  dataset.goalProfiles.push(createGoalProfile({ dataset, workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
    name: "Delivery review", description: "Check source attribution at the application writer boundary.", status: "active"
  }).profile);
  return buildContextBundle(dataset, {
    workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex", framePurpose: "gate"
  });
}

describe("final context delivery evidence", () => {
  it("separates selection, compile and post-trim emission from reported citation use", () => {
    const a = item("a"); const b = item("b");
    const selected = [a, b, { sourceKind: "skills", sourceId: "passive_skill", citationId: "cite_passive" }];
    const source = contextDeliverySourceFromFrame(bundle(selected), frame([a, b]));
    const emitted = { frame: frame([a]), resources: [{ uri: "serai://context/snapshot_a/memories" }] };
    const serialized = JSON.stringify(emitted);
    const capture = captureContextDelivery({ source, serialized, transport: "cli.stdout", reportedCitationIds: [b.citationId] });
    expect(capture.selected.count).toBe(3);
    expect(capture.selected.complete).toBe(true);
    expect(capture.selected.entries.find(entry => entry.sourceId === "passive_skill")?.bodyBytes).toBe(0);
    expect(capture.compiled.count).toBe(2);
    expect(capture.emitted.entries.map(entry => entry.sourceId)).toEqual(["a"]);
    expect(capture.postCompileDropped.count).toBe(1);
    expect(capture.emitted.entries[0]?.citationPresent).toBe(true);
    expect(capture.payload.sha256).toBe(digest(serialized));
    expect(capture.payload.utf8Bytes).toBe(Buffer.byteLength(serialized));
    expect(capture.cited).toMatchObject({ status: "reported", authenticity: "UNKNOWN", citationIds: [b.citationId] });
    expect(capture.coverage).toMatchObject({ remoteReceipt: "UNKNOWN", modelCorrectness: "UNKNOWN", eventWindow: "UNKNOWN" });
  });

  it("counts explicit included bodies independently and fences identical ids in different collections", () => {
    const projection = {
      ...frame([]), included: {
        memories: [{ id: "same", content: "Direct memory read" }],
        facts: [{ id: "same", value: "Direct fact read" }],
        skills: [{ id: "skill_descriptor", description: "Metadata only", resourceUri: "serai://context/snapshot_a/skill/skill_descriptor" }],
        documents: [{ id: "doc_inventory", title: "Inventory only" }]
      }
    };
    const capture = captureContextDelivery({
      source: contextDeliverySourceFromFrame(bundle([]), projection),
      serialized: JSON.stringify(projection), transport: "cli.stdout"
    });
    expect(capture.selected.count).toBe(0);
    expect(capture.compiled.count).toBe(2);
    expect(capture.emitted.entries.map(entry => entry.sourceKind)).toEqual(["memories", "facts"]);
    expect(new Set(capture.emitted.entries.map(entry => entry.identityHash)).size).toBe(2);
    expect(capture.emitted.entries.every(entry => !entry.citationPresent)).toBe(true);
    expect(capture.pointers.count).toBe(2);
  });

  it.each(["direct", "nested", "rendered-only"])("captures a real %s skill resource and detects post-trim body loss", mode => {
    const actual = fixtureBundle();
    const resource = resolveContextFrameResourceFromBundle(actual, `skill/${actual.skills[0]!.id}`);
    if (resource.kind !== "skill") throw new Error("Expected a fixture skill resource");
    const { draftContent: _body, ...descriptor } = resource.skill;
    const loaded = mode === "rendered-only" ? { ...resource, skill: descriptor } : resource;
    const wrap = (value: unknown) => mode === "nested" ? { ...frame([]), resources: { [resource.rel]: value } } : value;
    const projection = wrap(loaded);
    const source = contextDeliverySourceFromFrame(actual, projection);
    const capture = captureContextDelivery({ source, serialized: JSON.stringify(projection), transport: "cli.stdout" });
    const expectedBody = JSON.stringify({ skill: loaded.skill, markdown: resource.markdown });
    expect(capture.compiled.entries).toMatchObject([{
      sourceKind: "skills", sourceId: resource.skillId, contentHash: digest(expectedBody), bodyBytes: Buffer.byteLength(expectedBody)
    }]);
    expect(capture.emitted.entries).toEqual(capture.compiled.entries);
    expect(capture.coverage.evidenceComplete).toBe(true);
    const trimmed = captureContextDelivery({ source, serialized: JSON.stringify(wrap({
      kind: resource.kind, rel: resource.rel, skillId: resource.skillId, skill: descriptor
    })), transport: "cli.stdout" });
    expect(trimmed.emitted.count).toBe(0);
    expect(trimmed.pointers.count).toBe(1);
    expect(trimmed.postCompileDropped.count).toBe(1);
  });

  it("captures fixture SkillCandidate.draftContent and GoalProfile.description while leaving passive skill descriptors bodyless", () => {
    const actual = fixtureBundle();
    expect(actual.skills[0]?.draftContent).toBeTruthy();
    expect(actual.goals[0]?.description).toBeTruthy();
    const passive = buildContextFrameFromBundle(actual, { include: ["skills"] }).included!.skills!;
    const projection = { ...frame([]), included: { skills: [actual.skills[0]!], goals: [actual.goals[0]!] } };
    const source = contextDeliverySourceFromFrame(actual, projection);
    const capture = captureContextDelivery({ source, serialized: JSON.stringify(projection), transport: "cli.stdout" });
    expect(capture.compiled.entries.map(entry => [entry.sourceKind, entry.sourceId])).toEqual([
      ["skills", actual.skills[0]!.id], ["goals", actual.goals[0]!.id]
    ]);
    expect(capture.emitted.entries).toEqual(capture.compiled.entries);
    const { description: _description, ...goalPointer } = actual.goals[0]!;
    const trimmed = captureContextDelivery({ source,
      serialized: JSON.stringify({ ...frame([]), included: { skills: passive, goals: [goalPointer] } }), transport: "cli.stdout" });
    expect(trimmed.emitted.count).toBe(0);
    expect(trimmed.pointers.count).toBe(passive.length + 1);
    expect(trimmed.postCompileDropped.count).toBe(2);
  });

  it("keeps rendered skill evidence bounded and refuses mismatched or accessor-based identity bindings", () => {
    const actual = fixtureBundle();
    const resource = resolveContextFrameResourceFromBundle(actual, `skill/${actual.skills[0]!.id}`);
    if (resource.kind !== "skill") throw new Error("Expected a fixture skill resource");
    for (const invalid of [
      { ...resource, skillId: "foreign_skill" },
      { ...resource, rel: "skill/foreign_skill" },
      { ...resource, markdown: "x".repeat(CONTEXT_DELIVERY_LIMITS.maxPayloadBytes + 1) }
    ]) {
      const source = contextDeliverySourceFromFrame(actual, invalid);
      expect(source.compiled).toHaveLength(0);
      expect(source.compiledComplete).toBe(false);
    }
    let accesses = 0;
    const accessor = { ...resource };
    Object.defineProperty(accessor, "skillId", { enumerable: true, get() { accesses++; return resource.skillId; } });
    expect(contextDeliverySourceFromFrame(actual, accessor).compiledComplete).toBe(false);
    expect(accesses).toBe(0);
  });

  it("leaves malformed body identities, unknown structured output and oversized citation tables incomplete", () => {
    const a = item("a");
    for (const projection of [
      { body: "Unclassified source body" },
      { retrieval: { items: [{ content: "Body missing its identity" }] } },
      { included: { memories: [{ content: "Body missing its identity" }] } },
      { retrieval: { items: [a], citations: Array.from({ length: CONTEXT_DELIVERY_LIMITS.maxScanEntries + 1 }, () => ({ id: a.citationId, sourceKind: a.sourceKind, sourceId: a.sourceId })) } }
    ]) {
      const capture = captureContextDelivery({ source: contextDeliverySourceFromFrame(bundle([a]), projection), serialized: JSON.stringify(projection), transport: "cli.stdout" });
      expect(capture.compiled.complete).toBe(false);
      expect(capture.emitted.complete).toBe(false);
      expect(capture.coverage.evidenceComplete).toBe(false);
    }
  });

  it.each(["missing", "foreign", "duplicate"])("does not promote a %s citation binding into emitted citation parity", scenario => {
    const a = item("a");
    const projection = frame([a]);
    if (scenario === "missing") projection.retrieval.citations = [];
    if (scenario === "foreign") projection.retrieval.citations[0]!.sourceId = "foreign";
    if (scenario === "duplicate") projection.retrieval.citations.push({ ...projection.retrieval.citations[0]! });
    const capture = captureContextDelivery({
      source: contextDeliverySourceFromFrame(bundle([a]), projection),
      serialized: JSON.stringify(projection), transport: "cli.stdout"
    });
    expect(capture.emitted.count).toBe(1);
    expect(capture.emitted.entries[0]?.citationPresent).toBe(false);
    expect(capture.cited.status).toBe("unobserved");
  });

  it("measures every MCP text/embedded-resource channel and keeps link pointers separate", () => {
    const a = item("a"); const b = item("b");
    const result = {
      content: [
        { type: "text", text: JSON.stringify({ frame: frame([a]) }) },
        { type: "resource", resource: { uri: "serai://context/snapshot_a/memories", text: JSON.stringify({ kind: "section", rel: "memories", section: [{ id: "b", content: b.content }] }) } },
        { type: "resource_link", uri: "serai://context/snapshot_a/facts", name: "Facts" }
      ],
      structuredContent: { frame: frame([a]) }
    };
    const capture = captureContextDelivery({ source: contextDeliverySourceFromFrame(bundle([a, b]), frame([a, b])), serialized: JSON.stringify(result), transport: "mcp.tool-result" });
    expect(capture.channels.map(channel => channel.path)).toEqual(["content[0].text", "content[1].resource.text", "structuredContent"]);
    expect(capture.emitted.entries.map(entry => entry.sourceId)).toEqual(["a", "b", "a"]);
    expect(capture.pointers.count).toBe(1);
    expect(capture.payload.sha256).toBe(digest(JSON.stringify(result)));
    expect(capture.coverage.hostProjection).toBe("UNKNOWN");
  });

  it("gives repeated actual injections distinct occurrences while keeping payload identity stable", () => {
    const a = item("a"); const source = contextDeliverySourceFromFrame(bundle([a]), frame([a]));
    const input = { source, serialized: JSON.stringify(frame([a])), transport: "cli.stdout" as const };
    const first = captureContextDelivery(input); const second = captureContextDelivery(input);
    expect(first.observationId).not.toBe(second.observationId);
    expect(first.payload).toEqual(second.payload);
    expect(first.emitted.digest).toBe(second.emitted.digest);
    expect(isNativeContextDeliveryCapture(first)).toBe(true);
    expect(isNativeContextDeliveryCapture(JSON.parse(JSON.stringify(first)))).toBe(false);
    expect(Object.isFrozen(first.emitted.entries[0])).toBe(true);
    expect(JSON.stringify(first)).not.toContain(a.content);
  });

  it("counts a redacted hook fragment only if it survives final envelope trimming", () => {
    const a = item("a"); const raw = "- test: original body"; const final = "- test: [REDACTED] body";
    const source = contextDeliverySourceFromInjection(bundle([a]), [{ ...a, text: raw, emittedText: final }]);
    const carrier = attachContextDeliverySource({}, source);
    const copied = copyContextDeliverySource(carrier, { stdout: final });
    expect(contextDeliverySource(copied)).toBe(source);
    expect(JSON.stringify(carrier)).toBe("{}");
    const observe = (text: string) => captureContextDelivery({ source, serialized: `${JSON.stringify({ hookSpecificOutput: { additionalContext: text } })}\n`, transport: "hook.stdout" });
    const included = observe(`Required authority\n${final}\nUnbudgeted housekeeping`);
    const trimmed = observe("Required authority\nRehydrate: serai://context/snapshot_a/memories");
    expect(included.compiled.entries[0]?.contentHash).toBe(digest(raw));
    expect(included.emitted.entries[0]?.contentHash).toBe(digest(final));
    expect(trimmed.emitted.count).toBe(0);
    expect(trimmed.postCompileDropped.count).toBe(1);
  });

  it("does not claim complete evidence for unclassified text, unsupported channels or missing source observations", () => {
    const unknownText = captureContextDelivery({ serialized: JSON.stringify({ content: [{ type: "text", text: "Unclassified evidence text" }] }), transport: "mcp.tool-result" });
    expect(unknownText.emitted.complete).toBe(false);
    expect(unknownText.coverage.evidenceComplete).toBe(false);
    const binary = captureContextDelivery({ serialized: JSON.stringify({ content: [{ type: "image", data: "AA==", mimeType: "image/png" }] }), transport: "mcp.tool-result" });
    expect(binary.coverage.allTextChannels).toBe(false);
    expect(binary.postCompileDropped.count).toBeNull();
  });

  it("bounds retained capture bytes and reports omitted identities without weakening their digest", () => {
    vi.stubEnv("SERAI_TOKENIZER_FAST_ESTIMATE", "1");
    const records = Array.from({ length: 180 }, (_, index) => item(`record_${index}_${"x".repeat(75)}`));
    const source = contextDeliverySourceFromFrame(bundle(records), frame(records));
    const capture = captureContextDelivery({ source, serialized: JSON.stringify(frame(records)), transport: "cli.stdout" });
    expect(Buffer.byteLength(JSON.stringify(capture))).toBeLessThanOrEqual(CONTEXT_DELIVERY_LIMITS.maxBytes);
    expect(capture.selected.count).toBe(180);
    expect(capture.emitted.count).toBe(180);
    expect(capture.emitted.omittedCount).toBeGreaterThan(0);
    expect(capture.emitted.complete).toBe(false);
    expect(capture.emitted.digest).not.toBeNull();
    expect(capture.coverage.evidenceComplete).toBe(false);
    expect(capture.payload.measurement?.exactness).toBe("estimated");
  });

  it("hashes oversized payloads without tokenization or an invented complete evidence scan", () => {
    const serialized = "Ω".repeat(CONTEXT_DELIVERY_LIMITS.maxPayloadBytes);
    const capture = captureContextDelivery({ serialized, transport: "cli.stdout" });
    expect(capture.payload.sha256).toBe(digest(serialized));
    expect(capture.payload.measurement).toBeNull();
    expect(capture.payload.measurementUnavailableReason).toBe("capture-payload-limit");
    expect(capture.coverage.payloadScanned).toBe(false);
    expect(capture.emitted.complete).toBe(false);
  });

  it("bounds source body hashing even when a very large compile is replaced by a tiny card", () => {
    const large = item("large", "x".repeat(CONTEXT_DELIVERY_LIMITS.maxPayloadBytes + 1));
    const source = contextDeliverySourceFromFrame(bundle([large]), frame([large]));
    const capture = captureContextDelivery({ source, serialized: JSON.stringify({ version: "context-frame.compact.v1", text: "Recover context with a scoped resource read" }), transport: "cli.stdout" });
    expect(capture.selected.count).toBe(1);
    expect(capture.selected.omittedCount).toBe(1);
    expect(capture.selected.digest).toBeNull();
    expect(capture.compiled.complete).toBe(false);
    expect(capture.coverage.evidenceComplete).toBe(false);
  });

  it("bounds structured source traversal before serializing an oversized or deeply nested record", () => {
    let deep: Record<string, unknown> = {};
    for (let level = 0; level < 10_000; level++) deep = { child: deep };
    const projections = [
      { included: { memories: [{ id: "deep", content: "Evidence", metadata: deep }] } },
      { included: { memories: [{ id: "large", content: "x".repeat(CONTEXT_DELIVERY_LIMITS.maxPayloadBytes + 1) }] } }
    ];
    for (const projection of projections) {
      const source = contextDeliverySourceFromFrame(bundle([]), projection);
      expect(source.compiledComplete).toBe(false);
      expect(source.compiled).toHaveLength(0);
      const capture = captureContextDelivery({ source, serialized: JSON.stringify({ version: "context-frame.compact.v1", text: "Read current context" }), transport: "cli.stdout" });
      expect(capture.compiled.complete).toBe(false);
      expect(capture.coverage.evidenceComplete).toBe(false);
    }
  });

  it("does not execute accessors or custom serializers while inspecting structured bodies", () => {
    let executed = 0;
    const record = { id: "accessor" };
    Object.defineProperty(record, "content", { enumerable: true, get() { executed++; return "Authored getter body"; } });
    const authored = { id: "serializer", content: "Evidence", metadata: {
      toJSON() { executed++; return "Authored serializer body"; }
    } };
    for (const row of [record, authored]) {
      const source = contextDeliverySourceFromFrame(bundle([]), { included: { memories: [row] } });
      expect(source.compiledComplete).toBe(false);
      expect(source.compiled).toHaveLength(0);
    }
    expect(executed).toBe(0);
  });

  it("charges partial structured inspections to the shared byte budget", () => {
    const source = contextDeliverySourceFromFrame(bundle([]), { included: { memories: [
      { id: "partial", content: "Evidence", metadata: { first: "x".repeat(600_000), second: "y".repeat(600_000) } },
      { id: "next", content: "z".repeat(600_000) }
    ] } });
    expect(source.compiledComplete).toBe(false);
    expect(source.compiled).toHaveLength(0);
  });

  it("binds all scope dimensions even when a caller repeats a snapshot hash", () => {
    const initial = bundle([item("a")]);
    const altered = { ...initial, contract: { scope: { ...initial.contract.scope, actorId: "agent_other" } } };
    const first = contextDeliverySourceFromFrame(initial, frame(initial.items as ReturnType<typeof item>[]));
    const second = contextDeliverySourceFromFrame(altered, frame(initial.items as ReturnType<typeof item>[]));
    expect(first.scopeHash).not.toBeNull();
    expect(first.scopeHash).not.toBe(second.scopeHash);
  });

  it("omits credential-shaped source/citation identifiers while preserving hashed accounting", () => {
    const fakeSecret = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxxxxx"].join("-");
    const unsafe = { ...item(fakeSecret), citationId: fakeSecret };
    const source = contextDeliverySourceFromFrame(bundle([unsafe]), frame([unsafe]));
    const capture = captureContextDelivery({ source, serialized: JSON.stringify(frame([unsafe])), transport: "cli.stdout", reportedCitationIds: [fakeSecret] });
    expect(JSON.stringify(capture)).not.toContain(fakeSecret);
    expect(capture.selected.count).toBe(1);
    expect(capture.selected.omittedCount).toBe(1);
    expect(capture.emitted.count).toBe(1);
    expect(capture.emitted.omittedCount).toBe(1);
    expect(capture.cited.omittedCount).toBe(1);
    expect(capture.coverage.evidenceComplete).toBe(false);
  });
});
