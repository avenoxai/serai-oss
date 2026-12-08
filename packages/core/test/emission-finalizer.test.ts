import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  finalEmissionChannelText,
  finalizeEmission,
  type EmissionContribution,
  type EmissionRenderState
} from "../src/emission/index.js";
import { isFinalEmission } from "../src/emission/finalizer.js";
import { measureExactEmissionTokens, TOKENIZER_FAST_ESTIMATE_ENV } from "../src/tokenizer.js";

function contribution(overrides: Partial<EmissionContribution> = {}): EmissionContribution {
  return {
    id: "scope",
    kind: "scope",
    channel: "hook.stdout",
    mandatory: true,
    priority: 100,
    producer: "scope-producer",
    source: { ref: "scope://fixture", version: "1", hash: "a".repeat(64) },
    cacheClass: "stable",
    contextEpoch: "epoch-1",
    eligibilityKey: "session-start",
    dedupKey: "scope-v1",
    codec: "text.utf8.v1",
    content: "SCOPE FULL",
    entryIds: ["scope-full"],
    variants: [{ id: "compact", codec: "text.utf8.v1", content: "S", survivingEntryIds: ["scope-compact"] }],
    ...overrides
  };
}

function render(state: EmissionRenderState) {
  const projection = state.obligations.map((obligation) => ({
    channel: obligation.channel,
    serialized: obligation.serialized,
    modelVisible: true,
    contributionId: obligation.contributionId,
    accountingClass: obligation.role === "selected.mandatory"
      ? "mandatory" as const
      : obligation.role === "selected.optional" ? "optional" as const : "recovery" as const,
    obligationKey: obligation.key,
    obligationRole: obligation.role,
    codec: obligation.codec,
    commitment: obligation.commitment
  }));
  if (projection.length === 0) return [];
  return [
    { channel: "hook.stdout" as const, serialized: "<", modelVisible: true, accountingClass: "wrapper" as const },
    ...projection,
    { channel: "hook.stdout" as const, serialized: ">", modelVisible: true, accountingClass: "wrapper" as const }
  ];
}

function finalize(
  contributions: EmissionContribution[],
  maxRawTokens: number,
  overrides: Partial<Parameters<typeof finalizeEmission>[0]> = {}
) {
  return finalizeEmission({
    emissionId: "emission-1",
    profile: { id: "changed-prompt", maxRawTokens },
    contextEpoch: "epoch-1",
    contributions,
    expectedProducers: contributions.map((item) => item.producer ?? item.source.ref),
    eligibleKeys: ["session-start"],
    hostProjection: "complete",
    render,
    ...overrides
  });
}

describe("finalizeEmission", () => {
  it("keeps mandatory semantics atomically at the leanest declared variant", () => {
    const result = finalize([contribution()], measureExactEmissionTokens("<S>").rawTokenCount);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.serializedModelVisible).toBe("<S>");
    expect(result.value.survivors).toEqual(["scope"]);
    expect(result.value.contributionTrace[0]).toMatchObject({
      disposition: "degraded",
      variantId: "compact",
      survivingEntryIds: ["scope-compact"]
    });
    expect(result.value.accounting.residualR).toBe(0);
    expect(result.value.measurement.rawTokenCount).toBe(measureExactEmissionTokens("<S>").rawTokenCount);
  });

  it("admits optionals by priority and stable id, choosing the richest fitting variant", () => {
    const mandatory = contribution({ content: "M", variants: [] });
    const alpha = contribution({
      id: "alpha",
      kind: "hint",
      mandatory: false,
      priority: 10,
      producer: "alpha-producer",
      source: { ref: "hint://alpha", hash: "b".repeat(64) },
      dedupKey: "alpha",
      content: " ALPHA FULL LONG TEXT",
      variants: [{ id: "short", codec: "text.utf8.v1", content: " A" }]
    });
    const beta = contribution({
      id: "beta",
      kind: "hint",
      mandatory: false,
      priority: 10,
      producer: "beta-producer",
      source: { ref: "hint://beta", hash: "c".repeat(64) },
      dedupKey: "beta",
      content: " BETA FULL LONG TEXT",
      variants: [{ id: "short", codec: "text.utf8.v1", content: " B" }]
    });
    const cap = measureExactEmissionTokens("<M A>").rawTokenCount;
    const result = finalize([beta, mandatory, alpha], cap);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.contributionTrace.find((item) => item.id === "alpha")?.disposition).toBe("degraded");
    expect(result.value.survivors).toContain("alpha");
    expect(result.value.survivors).not.toContain("beta");
    expect(result.value.drops.find((item) => item.id === "beta")?.reason).toBe("budget-exceeded");
    expect(result.value.accounting.residualR).toBe(0);
  });

  it("regenerates long recovery copy in the whole projection before accepting a candidate", () => {
    const mandatory = contribution({ content: "M", variants: [] });
    const optional = contribution({
      id: "optional",
      mandatory: false,
      priority: 1,
      producer: "optional-producer",
      source: { ref: "optional://fixture", hash: "d".repeat(64) },
      dedupKey: "optional",
      content: "OPTIONAL",
      variants: [],
      recovery: { kind: "document", route: `hub document-context ${"long-handle-".repeat(30)}` }
    });
    const result = finalize([mandatory, optional], measureExactEmissionTokens("<MOPTIONAL>").rawTokenCount);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.survivors).toContain("optional");
    expect(result.value.serializedModelVisible).toBe("<MOPTIONAL>");
    expect(result.value.recoveryMap).toEqual({});
  });

  it.each([
    ["raw tokens", { id: "changed-prompt" as const, maxRawTokens: 0 }, "mandatory-raw-token-overflow"],
    ["bytes", { id: "changed-prompt" as const, maxRawTokens: 100, maxModelVisibleBytes: 1 }, "mandatory-byte-overflow"]
  ])("returns a typed impossible profile on mandatory %s overflow", (_label, profile, reason) => {
    const result = finalize([contribution({ content: "mandatory", variants: [] })], 100, { profile });
    expect(result).toMatchObject({ ok: false, error: { code: "emission_profile_impossible", reason } });
  });

  it("rejects estimated measurement instead of certifying it as R", () => {
    process.env[TOKENIZER_FAST_ESTIMATE_ENV] = "1";
    try {
      const result = finalize([contribution()], 100);
      expect(result).toMatchObject({
        ok: false,
        error: { code: "emission_profile_impossible", reason: "exact-measurement-unavailable", measurementReason: "fast_estimate_enabled" }
      });
    } finally {
      delete process.env[TOKENIZER_FAST_ESTIMATE_ENV];
    }
  });

  it("returns a bounded render failure without leaking the adapter error", () => {
    const result = finalize([contribution()], 100, {
      render: () => { throw new Error("PRIVATE_RENDER_ERROR_SENTINEL"); }
    });
    expect(result).toMatchObject({
      ok: false,
      error: { code: "emission_profile_impossible", reason: "render-failed" }
    });
    expect(JSON.stringify(result)).not.toContain("PRIVATE_RENDER_ERROR_SENTINEL");
  });

  it("suppresses an exact same-epoch delivery to empty 0 R/0 B without a marker", () => {
    const item = contribution();
    const result = finalize([item], 100, {
      delivered: [{
        channel: item.channel,
        contextEpoch: item.contextEpoch,
        dedupKey: item.dedupKey,
        sourceRefHash: createHash("sha256").update(item.source.ref, "utf8").digest("hex"),
        sourceHash: item.source.hash,
        sourceVersion: item.source.version
      }]
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.serializedModelVisible).toBe("");
    expect(result.value.measurement).toMatchObject({ rawTokenCount: 0, utf8Bytes: 0 });
    expect(result.value.drops).toEqual([{ id: "scope", kind: "scope", reason: "same-epoch-duplicate", recovery: undefined }]);
    expect(result.value.recoveryMap).toEqual({});
  });

  it("invalidates suppression when the context epoch changes", () => {
    const item = contribution();
    const result = finalize([item], 100, {
      delivered: [{
        channel: item.channel,
        contextEpoch: "prior-epoch",
        dedupKey: item.dedupKey,
        sourceRefHash: createHash("sha256").update(item.source.ref, "utf8").digest("hex"),
        sourceHash: item.source.hash,
        sourceVersion: item.source.version
      }]
    });
    expect(result.ok && result.value.survivors).toEqual(["scope"]);
  });

  it("records repeat content without claiming an observed provider cache hit", () => {
    const item = contribution();
    const first = finalize([item], 100);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const deliveredHash = first.value.contributionTrace[0]?.deliveredHash;
    const second = finalize([item], 100, {
      delivered: [{
        channel: item.channel,
        contextEpoch: "prior-epoch",
        dedupKey: item.dedupKey,
        sourceRefHash: createHash("sha256").update(item.source.ref, "utf8").digest("hex"),
        sourceHash: item.source.hash,
        sourceVersion: item.source.version,
        deliveredHash
      }]
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.contributionTrace[0]).toMatchObject({ repeatContent: true, observedCache: "unknown" });
  });

  it("reports producer and host-projection coverage independently", () => {
    const result = finalize([contribution()], 100, {
      expectedProducers: ["scope-producer", "missing-producer"],
      hostProjection: "uncertain",
      unsupportedVisibleBlocks: 1
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.coverage).toEqual({
      expectedProducers: ["missing-producer", "scope-producer"],
      observedProducers: ["scope-producer"],
      missingProducers: ["missing-producer"],
      instrumentationComplete: false,
      hostProjection: "uncertain",
      unsupportedVisibleBlocks: 1
    });
  });

  it("recursively freezes the branded result and exposes only frozen channel text", () => {
    const result = finalize([contribution()], 100);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(Object.isFrozen(result.value)).toBe(true);
    expect(Object.isFrozen(result.value.projection)).toBe(true);
    expect(Object.isFrozen(result.value.projection[0])).toBe(true);
    expect(isFinalEmission(result.value)).toBe(true);
    expect(isFinalEmission({ ...result.value })).toBe(false);
    expect(() => { (result.value.projection as unknown as unknown[]).push({}); }).toThrow();
    expect(finalEmissionChannelText(result.value, "hook.stdout")).toBe(result.value.serializedModelVisible);
  });
});
