import { describe, expect, it } from "vitest";
import {
  buildContextOutputDraft,
  buildFinalEmissionTraceDrafts,
  createBufferingBenchTraceCollector,
  measureContextOutput
} from "../src/bench-trace/index.js";
import { finalizeEmission } from "../src/emission/index.js";
import type { BenchTraceDraft } from "../src/bench-trace/index.js";

describe("measureContextOutput", () => {
  it("counts UTF-8 bytes, a stable sha256 hash, and a positive token estimate", () => {
    const serialized = '{"hello":"world"}';
    const measured = measureContextOutput(serialized);
    expect(measured.outputBytes).toBe(Buffer.byteLength(serialized, "utf8"));
    expect(measured.outputHash).toMatch(/^[0-9a-f]{64}$/);
    expect(measured.estimatedTokens.total).toBeGreaterThan(0);
    // Deterministic: the hash is the cached/uncached dedup key, so it must be stable.
    expect(measureContextOutput(serialized).outputHash).toBe(measured.outputHash);
  });

  it("counts multi-byte characters as more bytes than characters", () => {
    const text = "café — €";
    expect(measureContextOutput(text).outputBytes).toBeGreaterThan(text.length);
  });

  it("different content yields a different hash", () => {
    expect(measureContextOutput("a").outputHash).not.toBe(measureContextOutput("b").outputHash);
  });

  it("measures every ordered visible channel exactly once and excludes non-visible transport", () => {
    const measured = measureContextOutput([
      { channel: "mcp.content.text", serialized: "alpha", modelVisible: true },
      { channel: "transport.debug", serialized: "PRIVATE_SENTINEL", modelVisible: false },
      { channel: "mcp.structured-content", serialized: "beta", modelVisible: true }
    ]);
    expect(measured.outputBytes).toBe(Buffer.byteLength("alphabeta", "utf8"));
    expect(measured.rawTokens).toBeGreaterThan(0);
    expect(measured.channels).toHaveLength(3);
    expect(measured.channels[1]).toMatchObject({ outputBytes: 0, rawTokens: 0, modelVisible: false });
  });
});

describe("buildContextOutputDraft", () => {
  it("prices the exact serialized payload as a context.output draft", () => {
    const serialized = '{"frame":{"x":1},"identity":{"actor":"a"}}';
    const draft = buildContextOutputDraft({
      at: "2026-06-12T00:00:00.000Z",
      workspaceId: "00000000-0000-4000-8000-000000000001",
      command: "session-start",
      outputKind: "session-start",
      serialized
    });
    expect(draft.decisionKind).toBe("context.output");
    if (draft.payload.kind !== "context.output") throw new Error("expected context.output payload");
    expect(draft.payload.outputBytes).toBe(Buffer.byteLength(serialized, "utf8"));
    expect(draft.payload.estimatedTokens.total).toBeGreaterThan(0);
    expect(draft.payload.outputKind).toBe("session-start");
    expect(draft.payload.command).toBe("session-start");
  });

  it("threads contextSnapshotId into inputsRef and refs when provided", () => {
    const draft = buildContextOutputDraft({
      at: "2026-06-12T00:00:00.000Z",
      workspaceId: "00000000-0000-4000-8000-000000000001",
      command: "context-frame",
      outputKind: "context-frame",
      serialized: "{}",
      refs: { contextSnapshotId: "snap-1" }
    });
    expect(draft.inputsRef.contextSnapshotId).toBe("snap-1");
    if (draft.payload.kind === "context.output") expect(draft.payload.refs?.contextSnapshotId).toBe("snap-1");
  });

  it("requires exactly one legacy string or ordered projection", () => {
    const base = {
      at: "2026-06-12T00:00:00.000Z",
      workspaceId: "00000000-0000-4000-8000-000000000001",
      command: "context-frame",
      outputKind: "context-frame" as const
    };
    expect(() => buildContextOutputDraft(base)).toThrow("Invalid bench emission trace input");
    expect(() => buildContextOutputDraft({ ...base, serialized: "{}", projection: [] }))
      .toThrow("Invalid bench emission trace input");
  });
});

describe("buildFinalEmissionTraceDrafts", () => {
  it("emits one exact aggregate plus privacy-safe contribution children", () => {
    const secret = "PRIVATE_SENTINEL_IN_CONTENT_AND_URI";
    const finalized = finalizeEmission({
      emissionId: "emission-trace",
      profile: { id: "mcp-session-start", maxRawTokens: 100 },
      contextEpoch: "epoch-trace",
      expectedProducers: [`uri://${secret}`],
      hostProjection: "complete",
      contributions: [{
        id: "session",
        kind: "session",
        channel: "mcp.content.text",
        mandatory: true,
        priority: 1,
        source: { ref: `uri://${secret}`, version: "1", hash: "e".repeat(64) },
        cacheClass: "session",
        contextEpoch: "epoch-trace",
        eligibilityKey: "session-start",
        dedupKey: "session",
        codec: "text.utf8.v1",
        content: secret,
        entryIds: ["entry-1"],
        variants: [],
        recovery: { kind: "pull", route: `hub get ${secret}` }
      }],
      render: (state) => state.obligations.map((obligation) => ({
        channel: obligation.channel,
        serialized: obligation.serialized,
        modelVisible: true,
        contributionId: obligation.contributionId,
        accountingClass: obligation.role === "selected.mandatory"
          ? "mandatory"
          : obligation.role === "selected.optional" ? "optional" : "recovery",
        obligationKey: obligation.key,
        obligationRole: obligation.role,
        codec: obligation.codec,
        commitment: obligation.commitment
      }))
    });
    expect(finalized.ok).toBe(true);
    if (!finalized.ok) return;
    const drafts = buildFinalEmissionTraceDrafts({
      at: "2026-06-12T00:00:00.000Z",
      workspaceId: "00000000-0000-4000-8000-000000000001",
      command: "session-start",
      outputKind: "session-start",
      finalEmission: finalized.value,
      eventWindowComplete: false,
      correlation: { turnId: "turn-1", inferenceId: "inference-1" }
    });
    expect(drafts).toHaveLength(2);
    expect(drafts[0]).toMatchObject({
      decisionKind: "context.output",
      payload: {
        kind: "context.output",
        rawTokens: finalized.value.measurement.rawTokenCount,
        emissionId: "emission-trace",
        profileId: "mcp-session-start",
        accounting: { residualR: 0 },
        coverage: { instrumentationComplete: true, eventWindowComplete: false }
      }
    });
    expect(drafts[1]).toMatchObject({
      decisionKind: "context.contribution",
      payload: {
        kind: "context.contribution",
        contributionId: "session",
        disposition: "selected",
        observedCache: "unknown"
      }
    });
    expect(JSON.stringify(drafts)).not.toContain(secret);
    expect(() => buildFinalEmissionTraceDrafts({
      at: "2026-06-12T00:00:00.000Z",
      workspaceId: "00000000-0000-4000-8000-000000000001",
      command: "session-start",
      outputKind: "session-start",
      finalEmission: finalized.value,
      eventWindowComplete: true,
      correlation: { inferenceId: "inference-1" },
      providerUsage: { unit: "P", correlatedInferenceId: "other-inference", cacheReadTokens: 10 }
    })).toThrow("Invalid bench emission trace input");
  });
});

describe("collector sessionRef stamping", () => {
  function draft(overrides: Partial<BenchTraceDraft> = {}): BenchTraceDraft {
    return {
      at: "2026-06-12T00:00:00.000Z",
      workspaceId: "00000000-0000-4000-8000-000000000001",
      decisionKind: "frame.compile",
      inputsRef: {},
      payload: { kind: "frame.compile", options: {}, contractHash: "c", stateHash: "s", contextSnapshotId: "snap", collections: [] },
      timingMs: 1,
      ...overrides
    };
  }

  it("stamps the host sessionRef onto drafts that lack their own (enables L1 grouping)", () => {
    const collector = createBufferingBenchTraceCollector({ sessionRef: "sess-abc" });
    collector.emit(draft());
    expect(collector.drain()[0]?.sessionRef).toBe("sess-abc");
  });

  it("preserves a draft's own sessionRef (e.g. hook.decision) over the host default", () => {
    const collector = createBufferingBenchTraceCollector({ sessionRef: "sess-abc" });
    collector.emit(draft({ sessionRef: "sess-own" }));
    expect(collector.drain()[0]?.sessionRef).toBe("sess-own");
  });

  it("leaves sessionRef undefined when neither draft nor host provides one", () => {
    const collector = createBufferingBenchTraceCollector();
    collector.emit(draft());
    expect(collector.drain()[0]?.sessionRef).toBeUndefined();
  });
});
