import { describe, expect, it, vi } from "vitest";

import { assessSecretText, detectSecretSpans, SECRET_SPAN_DETECTOR_VERSION, SECRET_SPAN_OFFSET_UNIT } from "../src/secret-patterns.js";
import { redactAgentVisibleValue, redactDiagnosticsText } from "../src/diagnostics-redaction.js";
import { assertNoSecretText } from "../src/documents/internal.js";
import { buildContextBundle, buildContextFrameFromBundle } from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import { retrieveForContextWithMem0LiveSearch } from "../src/mem0-live-search.js";
import { resolveMem0Connection } from "../src/mem0.js";
import { InMemoryHubStore } from "../src/store.js";
import { renderHarnessContext } from "../src/harness-enforcement.js";
import { buildSafeEnvelope } from "../src/war-room.js";
import { fakeSecretNegatives, fakeSecretPositives } from "./fixtures/fake-secrets.js";

const SENTINEL = fakeSecretPositives.find((fixture) => fixture.id === "openai-key")!.value;

describe("G04 versioned typed secret spans", () => {
  it("keeps the concrete credential family inside a labelled assignment", () => {
    const text = `api_key: ${SENTINEL}`;
    const spans = detectSecretSpans(text);
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({ type: "openai-key", start: 0, end: text.length });
  });

  it("reports exact UTF-16 offsets for Unicode, multiline, repeated and overlapping input", () => {
    const incompletePem = `${["-----BEGIN", "PRIVATE KEY-----"].join(" ")}\nFAKE_PRIVATE_BODY`;
    const input = `🧭 title ${SENTINEL}\nrepeat ${SENTINEL}\nbody ${incompletePem}`;
    const spans = detectSecretSpans(input);
    expect(spans.length).toBe(3);
    expect(spans.every((span) => span.version === SECRET_SPAN_DETECTOR_VERSION)).toBe(true);
    expect(spans.every((span) => span.offsetUnit === SECRET_SPAN_OFFSET_UNIT)).toBe(true);
    expect(spans.map((span) => input.slice(span.start, span.end))).toEqual([SENTINEL, SENTINEL, incompletePem]);
    expect(spans[2]?.type).toBe("private-key");
  });

  it("preserves benign paths and unlabeled hashes while covering the shared positive fixture", () => {
    for (const fixture of fakeSecretPositives) expect(detectSecretSpans(fixture.value).length, fixture.id).toBeGreaterThan(0);
    for (const fixture of fakeSecretNegatives) expect(detectSecretSpans(fixture.value), fixture.id).toEqual([]);
  });

  it("keeps detected, verified and verification-unavailable distinct without fail-open", () => {
    expect(assessSecretText(SENTINEL)).toMatchObject({ status: "detected", unsafe: true });
    expect(assessSecretText(SENTINEL, "verified")).toMatchObject({ status: "verified", unsafe: true });
    expect(assessSecretText(SENTINEL, "unavailable")).toMatchObject({ status: "verification-unavailable", unsafe: true });
    expect(assessSecretText("ordinary prose", "unavailable")).toMatchObject({ status: "clear", unsafe: false });
  });

  it("preserves benign structural idempotency keys without field-specific exemptions", () => {
    const values = [
      "gptpro-0912-g04-secret-boundary-executor:item-0",
      "g04r1:item-0",
      "gptpro-0912-g02-interface-compat-r2:item-0"
    ];
    for (const baseKey of values) {
      const clean = buildSafeEnvelope({ delegationIdempotency: { version: 1, baseKey, generation: 1 } });
      expect((clean as { delegationIdempotency: { baseKey: string } }).delegationIdempotency.baseKey).toBe(baseKey);
    }
    expect(JSON.stringify(redactAgentVisibleValue({ apiKey: SENTINEL }))).not.toContain(SENTINEL);
  });
});

describe("G04 complete structured and prose boundary", () => {
  it("redacts every required string field and nested diagnostics", () => {
    const value = {
      title: `title ${SENTINEL}`,
      body: `body ${SENTINEL}`,
      path: `/tmp/${SENTINEL}/note.md`,
      sourceUri: `https://example.test/source/${SENTINEL}`,
      metadata: { nested: { sentinel: SENTINEL } },
      citation: `citation ${SENTINEL}`,
      providerError: `provider failed ${SENTINEL}`,
      reason: `reason ${SENTINEL}`,
      warning: `warning ${SENTINEL}`,
      diagnostics: { nested: [{ detail: SENTINEL }] },
      acceptSecretRiskReason: "authorized storage exception"
    };
    const serialized = JSON.stringify(redactAgentVisibleValue(value));
    expect(serialized).not.toContain(SENTINEL);
    expect(serialized).toContain("REDACTED:openai-key");
    expect(serialized).toContain("authorized storage exception");
  });

  it("never invokes accessors or toJSON and terminates cyclic input", () => {
    const getter = vi.fn(() => SENTINEL);
    const toJSON = vi.fn(() => ({ leaked: SENTINEL }));
    const unsafe = Object.defineProperty({ toJSON }, "secret", { enumerable: true, get: getter });
    const cyclic: Record<string, unknown> = { unsafe };
    cyclic.self = cyclic;
    const serialized = JSON.stringify(redactAgentVisibleValue(cyclic));
    expect(getter).not.toHaveBeenCalled();
    expect(toJSON).not.toHaveBeenCalled();
    expect(serialized).not.toContain(SENTINEL);
    expect(serialized).toContain("unserializable");
    const sparse = Array(2);
    sparse[1] = "safe";
    expect(redactAgentVisibleValue(sparse)).toBe("[unserializable]");
  });

  it("rejects a secret title independently of body storage-risk policy", () => {
    expect(() => assertNoSecretText("title", `release ${SENTINEL}`)).toThrow(/Document title contains secret-looking material/);
    const store = new InMemoryHubStore(createDemoDataset());
    expect(() => store.upsertDocument({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      path: "notes/safe.md",
      title: `release ${SENTINEL}`,
      content: "safe body",
      acceptSecretRiskReason: "explicit storage exception"
    })).toThrow(/Document title contains secret-looking material/);
  });

  it("sanitizes the context frame before serialization", () => {
    const dataset = createDemoDataset();
    const memory = dataset.memories.find((item) => item.workspaceId === "ws_demo" && item.projectId === "proj_serai");
    if (!memory) throw new Error("missing scoped memory fixture");
    memory.subject = `subject ${SENTINEL}`;
    memory.content = `body ${SENTINEL}`;
    const input = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const, task: "subject", framePurpose: "boot" as const };
    const frame = buildContextFrameFromBundle(buildContextBundle(dataset, input), input);
    expect(JSON.stringify(frame)).not.toContain(SENTINEL);
    const hook = renderHarnessContext("SessionStart", JSON.stringify(frame), "codex");
    expect(`${hook.stdout}${hook.stderr ?? ""}`).not.toContain(SENTINEL);
  });

  it("redacts provider failure reasons while preserving typed degradation", async () => {
    const dataset = createDemoDataset();
    const connection = resolveMem0Connection(dataset, "ws_demo", "proj_serai", "agent_codex");
    const result = await retrieveForContextWithMem0LiveSearch({
      dataset,
      contextInput: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex", task: "failure", framePurpose: "boot" },
      connection,
      credentialAvailable: true,
      fetchHits: async () => { throw new Error(`provider refused ${SENTINEL}`); }
    });
    expect(result.summary.externalMemory).toMatchObject({ enabled: true, status: "degraded" });
    expect(JSON.stringify(result)).not.toContain(SENTINEL);
    // SP-04 strengthened this boundary: the reason no longer carries provider text at all — not
    // even a redacted copy of it — so there is nothing left to redact. It is now a typed
    // classification drawn from a closed set, and the redactor still guards every other surface.
    expect(String(result.summary.externalMemory?.reason)).toBe("provider-error");
    expect(String(result.summary.externalMemory?.reason)).not.toContain("REDACTED");
    expect(String(result.summary.externalMemory?.reason)).not.toContain("provider refused");
    expect(redactDiagnosticsText(`warning ${SENTINEL}`)).not.toContain(SENTINEL);
  });
});
