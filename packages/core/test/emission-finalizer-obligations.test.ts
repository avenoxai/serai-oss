import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import { finalEmissionChannelText, finalizeEmission } from "../src/emission/finalizer.js";
import type {
  EmissionChannel,
  EmissionContribution,
  EmissionObligation,
  EmissionProjectionDraft,
  EmissionRenderState
} from "../src/emission/types.js";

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
    content: "SCOPE",
    entryIds: [],
    variants: [],
    ...overrides
  };
}

function draft(
  obligation: EmissionObligation,
  overrides: Partial<EmissionProjectionDraft> = {}
): EmissionProjectionDraft {
  return {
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
    commitment: obligation.commitment,
    ...overrides
  };
}

function renderAll(state: EmissionRenderState): EmissionProjectionDraft[] {
  return state.obligations.map((obligation) => draft(obligation));
}

function finalize(
  contributions: EmissionContribution[],
  overrides: Partial<Parameters<typeof finalizeEmission>[0]> = {}
) {
  return finalizeEmission({
    emissionId: "emission-obligation",
    profile: { id: "changed-prompt", maxRawTokens: 500 },
    contextEpoch: "epoch-1",
    contributions,
    expectedProducers: contributions.map((entry) => entry.producer ?? entry.source.ref),
    eligibleKeys: ["session-start"],
    hostProjection: "complete",
    render: renderAll,
    ...overrides
  });
}

function expectContractViolation(result: ReturnType<typeof finalizeEmission>): void {
  expect(result).toMatchObject({
    ok: false,
    error: { code: "emission_contract_violation", reason: "obligation-mismatch" }
  });
  expect(JSON.stringify(result)).not.toContain("SCOPE");
  expect(JSON.stringify(result)).not.toContain("<selected/>");
}

const WRITER_VISIBLE_CHANNELS: EmissionChannel[] = [
  "hook.stdout",
  "hook.stderr",
  "hook.additional-context",
  "cli.stdout",
  "cli.stderr",
  "mcp.content.text",
  "mcp.structured-content",
  "mcp.tools-list",
  "http.body"
];

describe("selected and recovery obligation presence", () => {
  it("none-none-legitimate-zero", () => {
    const result = finalize([]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.serializedModelVisible).toBe("");
    expect(result.value.measurement).toMatchObject({ rawTokenCount: 0, utf8Bytes: 0 });
  });

  it("selected-only-present", () => {
    const result = finalize([contribution()]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.serializedModelVisible).toBe("SCOPE");
    expect(result.value.accounting).toMatchObject({ mandatoryR: result.value.measurement.rawTokenCount, recoveryR: 0 });
  });

  it("recovery-only-present", () => {
    const route = "hub document-context hint";
    const result = finalize([contribution({
      id: "hint",
      mandatory: false,
      producer: "hint-producer",
      source: { ref: "hint://fixture", hash: "b".repeat(64) },
      dedupKey: "hint-v1",
      content: "OPTIONAL ".repeat(100),
      recovery: { kind: "document", route }
    })], { profile: { id: "changed-prompt", maxRawTokens: 100, maxModelVisibleBytes: 45 } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.survivors).toEqual([]);
    expect(result.value.serializedModelVisible).toBe(`[recovery:document] ${route}`);
    expect(result.value.accounting).toMatchObject({ mandatoryR: 0, optionalR: 0 });
    expect(result.value.accounting.recoveryR).toBeGreaterThan(0);
  });

  it("selected-and-recovery-present", () => {
    const route = "hub skill-get skill-a";
    const result = finalize([contribution({
      id: "skill",
      content: "FULL ".repeat(100),
      variants: [{ id: "compact", codec: "text.utf8.v1", content: "S" }],
      recovery: { kind: "skill", route }
    })], { profile: { id: "changed-prompt", maxRawTokens: 100, maxModelVisibleBytes: 40 } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.contributionTrace[0]).toMatchObject({ disposition: "degraded", variantId: "compact" });
    expect(result.value.serializedModelVisible).toBe(`S[recovery:skill] ${route}`);
    expect(result.value.accounting.mandatoryR).toBeGreaterThan(0);
    expect(result.value.accounting.recoveryR).toBeGreaterThan(0);
  });
});

describe("exact obligation identity", () => {
  it.each([
    ["selected-missing", () => []],
    ["wrong-id-no-credit", (state: EmissionRenderState) => [draft(state.obligations[0]!, { contributionId: "other" })]],
    ["wrong-role-no-credit", (state: EmissionRenderState) => [draft(state.obligations[0]!, { obligationRole: "selected.optional" })]],
    ["wrong-channel-no-credit", (state: EmissionRenderState) => [draft(state.obligations[0]!, { channel: "cli.stdout" })]],
    ["wrong-codec-no-credit", (state: EmissionRenderState) => [draft(state.obligations[0]!, { codec: "canonical-json.v1" })]],
    ["empty-substitution-no-credit", (state: EmissionRenderState) => [draft(state.obligations[0]!, { serialized: "" })]],
    ["tag-only-substitution-no-credit", (state: EmissionRenderState) => [draft(state.obligations[0]!, { serialized: "<selected/>" })]],
    ["commitment-substitution-no-credit", (state: EmissionRenderState) => [draft(state.obligations[0]!, { commitment: "b".repeat(64) })]],
    ["wrapper-does-not-satisfy-selected", () => [{ channel: "hook.stdout" as const, serialized: "SCOPE", modelVisible: true, accountingClass: "wrapper" as const }]],
    ["duplicate-selected-no-credit", (state: EmissionRenderState) => [draft(state.obligations[0]!), draft(state.obligations[0]!)]]
  ])("%s", (_id, render) => {
    expectContractViolation(finalize([contribution()], { render }));
  });

  it("wrong-recovery-route-no-credit", () => {
    const result = finalize([contribution({
      id: "hint",
      mandatory: false,
      producer: "hint-producer",
      source: { ref: "hint://fixture", hash: "b".repeat(64) },
      dedupKey: "hint-v1",
      content: "OPTIONAL ".repeat(100),
      recovery: { kind: "document", route: "hub document-context hint" }
    })], {
      profile: { id: "changed-prompt", maxRawTokens: 100, maxModelVisibleBytes: 45 },
      render: (state) => state.obligations.map((obligation) => draft(obligation, {
        serialized: obligation.part === "recovery"
          ? "[recovery:document] hub document-context other"
          : obligation.serialized
      }))
    });
    expectContractViolation(result);
  });

  it("degraded-recovery-only-misses-selected", () => {
    const result = finalize([contribution({
      content: "FULL ".repeat(100),
      variants: [{ id: "compact", codec: "text.utf8.v1", content: "S" }],
      recovery: { kind: "skill", route: "hub skill-get skill-a" }
    })], {
      profile: { id: "changed-prompt", maxRawTokens: 100, maxModelVisibleBytes: 40 },
      render: (state) => state.obligations
        .filter((obligation) => obligation.part === "recovery")
        .map((obligation) => draft(obligation))
    });
    expectContractViolation(result);
  });

  it("degraded-selected-only-misses-recovery", () => {
    const result = finalize([contribution({
      content: "FULL ".repeat(100),
      variants: [{ id: "compact", codec: "text.utf8.v1", content: "S" }],
      recovery: { kind: "skill", route: "hub skill-get skill-a" }
    })], {
      profile: { id: "changed-prompt", maxRawTokens: 100, maxModelVisibleBytes: 40 },
      render: (state) => state.obligations
        .filter((obligation) => obligation.part === "selected")
        .map((obligation) => draft(obligation))
    });
    expectContractViolation(result);
  });
});

describe("syntax-neutral codecs", () => {
  it.each(["<selected/>", "<pause/>", " "])('accepts declared text literal %j', (value) => {
    const result = finalize([contribution({ content: value })]);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.serializedModelVisible).toBe(value);
  });

  it.each([
    ["json-null-is-valid", null, "null"],
    ["json-false-is-valid", false, "false"],
    ["json-zero-is-valid", 0, "0"],
    ["json-empty-string-is-valid", "", "\"\""],
    ["json-empty-array-is-valid", [], "[]"],
    ["json-empty-object-is-valid", {}, "{}"],
    ["json-object-key-order-is-canonical", { z: 1, a: 2 }, '{"a":2,"z":1}']
  ])("%s", (_id, value, expected) => {
    const result = finalize([contribution({ codec: "canonical-json.v1", content: value })]);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.serializedModelVisible).toBe(expected);
  });

  it("json-null-cannot-substitute-for-false", () => {
    const result = finalize([contribution({ codec: "canonical-json.v1", content: false })], {
      render: (state) => state.obligations.map((obligation) => draft(obligation, { serialized: "null" }))
    });
    expectContractViolation(result);
  });

  it("empty-text-declaration-is-invalid", () => {
    expect(() => finalize([contribution({ content: "" })])).toThrow("Invalid final emission input");
  });

  it("required-entry-floor-missing-is-invalid", () => {
    expect(() => finalize([contribution({ requiredEntryIds: ["skill-a"] })])).toThrow("Invalid final emission input");
  });

  it("cyclic and accessor JSON fail with one fixed non-reflective input error", () => {
    const marker = "PRIVATE_ACCESSOR_SENTINEL";
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const accessor = Object.defineProperty({}, "secret", {
      enumerable: true,
      get() { throw new Error(marker); }
    });
    for (const value of [cyclic, accessor]) {
      let message = "";
      try { finalize([contribution({ codec: "canonical-json.v1", content: value })]); } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toBe("Invalid final emission input");
      expect(message).not.toContain(marker);
    }
  });

  it("wrapper legality is independent from semantic obligations", () => {
    const result = finalize([contribution()], {
      render: (state) => [
        { channel: "hook.stdout", serialized: "<", modelVisible: true, accountingClass: "wrapper" },
        ...renderAll(state),
        { channel: "hook.stdout", serialized: ">", modelVisible: true, accountingClass: "wrapper" }
      ]
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.serializedModelVisible).toBe("<SCOPE>");
    expect(finalEmissionChannelText(result.value, "hook.stdout")).toBe(result.value.serializedModelVisible);
    expect(result.value.measurement.utf8Bytes).toBe(Buffer.byteLength(result.value.serializedModelVisible, "utf8"));
    expect(result.value.accounting.wrapperR).toBeGreaterThan(0);
  });
});

describe("actual writer visibility", () => {
  it.each(WRITER_VISIBLE_CHANNELS)("counts modelVisible=false wrappers written on %s", (channel) => {
    const result = finalize([contribution({ channel })], {
      profile: { id: "changed-prompt", maxRawTokens: 100, maxModelVisibleBytes: 9 },
      render: (state) => [
        ...renderAll(state),
        { channel, serialized: "WRAP", modelVisible: false, accountingClass: "wrapper" }
      ]
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const written = finalEmissionChannelText(result.value, channel);
    expect(written).toBe("SCOPEWRAP");
    expect(result.value.serializedModelVisible).toBe(written);
    expect(result.value.measurement.utf8Bytes).toBe(Buffer.byteLength(written, "utf8"));
    expect(result.value.transportBytes).toBe(Buffer.byteLength(written, "utf8"));
    expect(result.value.projection.every((entry) => entry.modelVisible)).toBe(true);
    expect(result.value.accounting.wrapperR).toBeGreaterThan(0);
    expect(result.value.accounting.residualR).toBe(0);
  });

  it("refuses a self-declared hidden wrapper that exceeds the actual writer cap", () => {
    const hiddenWriterBytes = "WRITER_VISIBLE_UNMEASURED_SENTINEL".repeat(10);
    const result = finalize([contribution()], {
      profile: { id: "changed-prompt", maxRawTokens: 500, maxModelVisibleBytes: 5 },
      render: (state) => [
        ...renderAll(state),
        { channel: "hook.stdout", serialized: hiddenWriterBytes, modelVisible: false, accountingClass: "wrapper" }
      ]
    });
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: "emission_profile_impossible",
        reason: "mandatory-byte-overflow",
        mandatoryModelVisibleBytes: 345
      }
    });
  });

  it.each([
    ["declared-true-wrapper-fits", 7, true],
    ["declared-true-wrapper-overflows", 6, false]
  ])("%s", (_id, maxModelVisibleBytes, expectedOk) => {
    const result = finalize([contribution()], {
      profile: { id: "changed-prompt", maxRawTokens: 100, maxModelVisibleBytes },
      render: (state) => [
        { channel: "hook.stdout", serialized: "<", modelVisible: true, accountingClass: "wrapper" },
        ...renderAll(state),
        { channel: "hook.stdout", serialized: ">", modelVisible: true, accountingClass: "wrapper" }
      ]
    });
    expect(result.ok).toBe(expectedOk);
    if (result.ok) {
      const written = finalEmissionChannelText(result.value, "hook.stdout");
      expect(written).toBe("<SCOPE>");
      expect(result.value.measurement.utf8Bytes).toBe(Buffer.byteLength(written, "utf8"));
      expect(result.value.accounting.wrapperR).toBeGreaterThan(0);
    } else {
      expect(result.error).toMatchObject({
        code: "emission_profile_impossible",
        reason: "mandatory-byte-overflow",
        mandatoryModelVisibleBytes: 7
      });
    }
  });

  it("keeps no-obligation output empty for every actual writer channel", () => {
    const result = finalize([]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.measurement).toMatchObject({ rawTokenCount: 0, utf8Bytes: 0 });
    expect(result.value.transportBytes).toBe(0);
    for (const channel of WRITER_VISIBLE_CHANNELS) {
      expect(finalEmissionChannelText(result.value, channel)).toBe("");
    }
  });

  it.each(WRITER_VISIBLE_CHANNELS)("counts a wrapper-only emission written on %s", (channel) => {
    const result = finalize([], {
      profile: { id: "changed-prompt", maxRawTokens: 100, maxModelVisibleBytes: 4 },
      render: () => [{
        channel,
        serialized: "WRAP",
        modelVisible: false,
        accountingClass: "wrapper"
      }]
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(finalEmissionChannelText(result.value, channel)).toBe("WRAP");
    expect(result.value.serializedModelVisible).toBe("WRAP");
    expect(result.value.measurement.utf8Bytes).toBe(4);
    expect(result.value.transportBytes).toBe(4);
    expect(result.value.projection).toEqual([expect.objectContaining({ channel, modelVisible: true })]);
    expect(result.value.accounting.wrapperR).toBeGreaterThan(0);
    expect(result.value.accounting.residualR).toBe(0);
  });

  it("rejects a wrapper-only emission that exceeds the actual writer cap", () => {
    const result = finalize([], {
      profile: { id: "changed-prompt", maxRawTokens: 100, maxModelVisibleBytes: 3 },
      render: () => [{
        channel: "hook.stdout",
        serialized: "WRAP",
        modelVisible: false,
        accountingClass: "wrapper"
      }]
    });
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: "emission_profile_impossible",
        reason: "mandatory-byte-overflow",
        mandatoryModelVisibleBytes: 4
      }
    });
  });

  it.each(["ineligible", "duplicate", "budget-dropped"] as const)(
    "preserves explicit empty versus wrapper-only rendering when optionals are %s",
    (disposition) => {
      const optional = contribution({
        id: `optional-${disposition}`,
        mandatory: false,
        producer: `optional-${disposition}-producer`,
        source: { ref: `optional://${disposition}`, hash: "b".repeat(64) },
        eligibilityKey: disposition === "ineligible" ? "other-event" : "session-start",
        dedupKey: `optional-${disposition}`,
        content: "OPTIONAL-CONTENT-THAT-DOES-NOT-FIT"
      });
      const delivered = disposition === "duplicate" ? [{
        channel: optional.channel,
        contextEpoch: optional.contextEpoch,
        dedupKey: optional.dedupKey,
        sourceRefHash: createHash("sha256").update(optional.source.ref).digest("hex"),
        sourceHash: optional.source.hash,
        sourceVersion: optional.source.version
      }] : undefined;
      const run = (wrapper: string) => finalize([optional], {
        profile: {
          id: "changed-prompt",
          maxRawTokens: 100,
          maxModelVisibleBytes: disposition === "budget-dropped" ? Math.max(1, wrapper.length) : 100
        },
        delivered,
        render: (state) => [
          ...renderAll(state),
          ...(wrapper ? [{
            channel: "hook.stdout" as const,
            serialized: wrapper,
            modelVisible: false,
            accountingClass: "wrapper" as const
          }] : [])
        ]
      });

      const empty = run("");
      expect(empty.ok).toBe(true);
      if (empty.ok) expect(empty.value.serializedModelVisible).toBe("");

      const wrapped = run("W");
      expect(wrapped.ok).toBe(true);
      if (!wrapped.ok) return;
      expect(wrapped.value.serializedModelVisible).toBe("W");
      expect(finalEmissionChannelText(wrapped.value, "hook.stdout")).toBe("W");
      expect(wrapped.value.accounting.wrapperR).toBeGreaterThan(0);
      expect(wrapped.value.drops).toEqual([
        expect.objectContaining({ id: optional.id, reason: disposition === "ineligible"
          ? "ineligible" : disposition === "duplicate" ? "same-epoch-duplicate" : "budget-exceeded" })
      ]);
    }
  );

  it("uses one canonical byte source across multi-fragment boundaries", () => {
    const result = finalize([contribution()], {
      render: (state) => [
        { channel: "hook.stdout", ordinal: 2, serialized: ">", modelVisible: false, accountingClass: "wrapper" },
        draft(state.obligations[0]!, { ordinal: 1 }),
        { channel: "hook.stdout", ordinal: 0, serialized: "<", modelVisible: false, accountingClass: "wrapper" }
      ]
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const written = finalEmissionChannelText(result.value, "hook.stdout");
    expect(written).toBe("<SCOPE>");
    expect(result.value.serializedModelVisible).toBe(written);
    expect(result.value.measurement.utf8Bytes).toBe(Buffer.byteLength(written, "utf8"));
    expect(result.value.transportBytes).toBe(Buffer.byteLength(written, "utf8"));
  });
});

describe("obligations precede every admission-trial measurement", () => {
  it("incomplete-full-falls-back-to-valid-compact", () => {
    const variantsSeen: string[] = [];
    const result = finalize([contribution({
      content: "FULL-VARIANT-IS-TOO-LARGE",
      variants: [{ id: "compact", codec: "text.utf8.v1", content: "OK" }]
    })], {
      profile: { id: "changed-prompt", maxRawTokens: 100, maxModelVisibleBytes: 2 },
      render: (state) => {
        const variant = state.selected[0]?.variantId;
        if (variant) variantsSeen.push(variant);
        return variant === "content" ? [] : renderAll(state);
      }
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.contributionTrace[0]?.variantId).toBe("compact");
    expect(result.value.serializedModelVisible).toBe("OK");
    expect(variantsSeen).toContain("content");
  });

  it("genuine-mandatory-floor-is-impossible", () => {
    const result = finalize([contribution({ content: "MANDATORY" })], {
      profile: { id: "changed-prompt", maxRawTokens: 100, maxModelVisibleBytes: 3 }
    });
    expect(result).toMatchObject({
      ok: false,
      error: { code: "emission_profile_impossible", reason: "mandatory-byte-overflow", mandatoryModelVisibleBytes: 9 }
    });
  });

  it.each([
    ["long-recovery-is-measured-with-selected", 180, true],
    ["long-recovery-can-make-floor-impossible", 20, false]
  ])("%s", (_id, maxModelVisibleBytes, expectedOk) => {
    const route = `hub skill-get ${"long-handle-".repeat(6)}`;
    const result = finalize([contribution({
      content: "FULL ".repeat(100),
      variants: [{ id: "minimum", codec: "text.utf8.v1", content: "S" }],
      recovery: { kind: "skill", route }
    })], { profile: { id: "changed-prompt", maxRawTokens: 500, maxModelVisibleBytes } });
    expect(result.ok).toBe(expectedOk);
    if (expectedOk && result.ok) {
      expect(result.value.serializedModelVisible).toContain(route);
      expect(result.value.measurement.utf8Bytes).toBe(Buffer.byteLength(result.value.serializedModelVisible, "utf8"));
    } else if (!expectedOk && !result.ok) {
      expect(result.error).toMatchObject({ code: "emission_profile_impossible", reason: "mandatory-byte-overflow" });
    }
  });

  it("obligations-regenerate-for-every-variant-trial", () => {
    const result = finalize([contribution({
      content: "FULL-".repeat(20),
      variants: [
        { id: "compact", codec: "text.utf8.v1", content: "COMPACT" },
        { id: "lean", codec: "text.utf8.v1", content: "L" }
      ],
      recovery: { kind: "skill", route: "hub skill-get skill-a" }
    })], {
      profile: { id: "changed-prompt", maxRawTokens: 100, maxModelVisibleBytes: 40 },
      render: (state) => {
        const variant = state.selected[0]?.variantId;
        if (variant === "compact") {
          return state.obligations
            .filter((obligation) => obligation.part === "selected")
            .map((obligation) => draft(obligation));
        }
        return renderAll(state);
      }
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.contributionTrace[0]).toMatchObject({ disposition: "degraded", variantId: "lean" });
    expect(result.value.serializedModelVisible).toBe("L[recovery:skill] hub skill-get skill-a");
  });
});
