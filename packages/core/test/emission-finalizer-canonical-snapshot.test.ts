import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import { buildContextOutputDraft, buildFinalEmissionTraceDrafts } from "../src/bench-trace/measure.js";
import { finalEmissionChannelText, finalizeEmission } from "../src/emission/finalizer.js";
import { resolveEmissionProfile } from "../src/emission/profiles.js";
import type {
  EmissionContribution,
  EmissionObligation,
  EmissionProjectionDraft,
  EmissionRenderState,
  FinalEmission
} from "../src/emission/types.js";

function contribution(overrides: Partial<EmissionContribution> = {}): EmissionContribution {
  return {
    id: "scope",
    kind: "scope",
    channel: "hook.stdout",
    mandatory: true,
    priority: 1,
    producer: "scope-producer",
    source: { ref: "source://scope", version: "1", hash: "a".repeat(64) },
    cacheClass: "stable",
    contextEpoch: "epoch-1",
    eligibilityKey: "session-start",
    dedupKey: "scope-v1",
    codec: "text.utf8.v1",
    content: "scope",
    entryIds: ["entry-1"],
    variants: [],
    ...overrides
  };
}

function obligationDraft(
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

function renderObligations(state: EmissionRenderState): EmissionProjectionDraft[] {
  return state.obligations.map((obligation) => obligationDraft(obligation));
}

function finalize(
  contributions: EmissionContribution[],
  render: (state: EmissionRenderState) => ReturnType<Parameters<typeof finalizeEmission>[0]["render"]>
) {
  return finalizeEmission({
    emissionId: "emission-1",
    profile: { id: "changed-prompt", maxRawTokens: 200 },
    contextEpoch: "epoch-1",
    contributions,
    expectedProducers: contributions.map((entry) => entry.producer ?? entry.source.ref),
    eligibleKeys: ["session-start"],
    hostProjection: "complete",
    render
  });
}

function valueOf(result: ReturnType<typeof finalizeEmission>): FinalEmission {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error("expected successful fixture finalization");
  return result.value;
}

describe("final emission canonical snapshot and projection authority", () => {
  it("measures, freezes, writes, hashes, and traces one ordinal-canonical projection", () => {
    const emission = valueOf(finalize([contribution({ content: "second" })], (state) => [
      {
        channel: "hook.stdout",
        ordinal: 0,
        serialized: "first",
        modelVisible: true,
        accountingClass: "wrapper"
      },
      obligationDraft(state.obligations[0]!, { ordinal: 1 })
    ]));
    const written = finalEmissionChannelText(emission, "hook.stdout");
    expect(emission.projection.map((entry) => entry.ordinal)).toEqual([0, 1]);
    expect(emission.serializedModelVisible).toBe("firstsecond");
    expect(written).toBe(emission.serializedModelVisible);
    expect(emission.measurement.utf8Bytes).toBe(Buffer.byteLength(written, "utf8"));

    const aggregate = buildFinalEmissionTraceDrafts({
      at: "2026-09-12T00:00:00.000Z",
      workspaceId: "00000000-0000-4000-8000-000000000001",
      command: "session-start",
      outputKind: "session-start",
      finalEmission: emission,
      eventWindowComplete: true
    })[0];
    expect(aggregate?.payload.kind).toBe("context.output");
    if (aggregate?.payload.kind === "context.output") {
      expect(aggregate.payload.outputHash).toBe(
        createHash("sha256").update(written, "utf8").digest("hex")
      );
    }
  });

  it.each([
    ["channel", { channel: "cli.stdout" as const, accountingClass: "mandatory" as const }],
    ["accounting", { channel: "hook.stdout" as const, accountingClass: "optional" as const }]
  ])("rejects contribution attribution bound to the wrong %s", (_label, projection) => {
    const result = finalize([contribution()], (state) => [obligationDraft(state.obligations[0]!, projection)]);
    expect(result).toMatchObject({
      ok: false,
      error: { code: "emission_contract_violation", reason: "obligation-mismatch" }
    });
  });

  it("captures contribution metadata once before a renderer can mutate caller objects", () => {
    const original = contribution();
    const originalKind = original.kind;
    const originalHash = original.source.hash;
    const marker = "private-mutated-kind";
    const emission = valueOf(finalize([original], (state) => {
      original.kind = marker;
      original.source.hash = "raw-mutated-hash";
      return renderObligations(state);
    }));
    expect(emission.contributionTrace[0]).toMatchObject({ kind: originalKind, sourceHash: originalHash });
    expect(JSON.stringify(buildFinalEmissionTraceDrafts({
      at: "2026-09-12T00:00:00.000Z",
      workspaceId: "00000000-0000-4000-8000-000000000001",
      command: "session-start",
      outputKind: "session-start",
      finalEmission: emission,
      eventWindowComplete: true
    }))).not.toContain(marker);
    expect(JSON.stringify(emission.contributionTrace)).not.toContain("raw-mutated-hash");
  });

  it("rejects a stateful top-level trace accessor with one fixed safe error", () => {
    const emission = valueOf(finalize([contribution()], renderObligations));
    const marker = "private-command-sentinel";
    let reads = 0;
    const input = {
      at: "2026-09-12T00:00:00.000Z",
      workspaceId: "00000000-0000-4000-8000-000000000001",
      get command() { return reads++ === 0 ? "session-start" : marker; },
      outputKind: "session-start" as const,
      finalEmission: emission,
      eventWindowComplete: true
    };
    let message = "";
    try { buildFinalEmissionTraceDrafts(input); } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toBe("Invalid bench emission trace input");
    expect(message).not.toContain(marker);
  });

  it("converts nested getter exceptions into one fixed safe trace error", () => {
    const marker = "PRIVATE_NESTED_GETTER_ERROR";
    const refs = Object.defineProperty({}, "contextSnapshotId", {
      enumerable: true,
      get() { throw new Error(marker); }
    });
    let message = "";
    try {
      buildContextOutputDraft({
        at: "2026-09-12T00:00:00.000Z",
        workspaceId: "00000000-0000-4000-8000-000000000001",
        command: "session-start",
        outputKind: "session-start",
        serialized: "{}",
        refs
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toBe("Invalid bench emission trace input");
    expect(message).not.toContain(marker);
  });

  it("rejects accessor-backed profile requests instead of rereading them", () => {
    let reads = 0;
    const request = Object.defineProperty({}, "maxModelVisibleBytes", {
      enumerable: true,
      get() { reads += 1; return reads === 1 ? 10 : 100; }
    });
    expect(() => resolveEmissionProfile("changed-prompt", request))
      .toThrow("Invalid emission profile request");
  });
});
