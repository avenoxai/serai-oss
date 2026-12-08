import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import { buildContextOutputDraft, buildFinalEmissionTraceDrafts } from "../src/bench-trace/measure.js";
import { finalEmissionChannelText, finalizeEmission, isFinalEmission } from "../src/emission/finalizer.js";
import { resolveEmissionRawTokenCap } from "../src/emission/profiles.js";
import type {
  DeliveredEmissionContribution,
  EmissionChannel,
  EmissionContribution,
  EmissionRenderState,
  FinalEmission
} from "../src/emission/types.js";
import * as coreBarrel from "../src/index.js";
import * as hookBarrel from "../src/hook.js";

const sourceRefHash = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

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

function attributedRender(state: EmissionRenderState) {
  return state.obligations.map((obligation) => ({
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
}

function finalize(
  contributions: EmissionContribution[] = [contribution()],
  overrides: Partial<Parameters<typeof finalizeEmission>[0]> = {}
) {
  return finalizeEmission({
    emissionId: "emission-1",
    profile: { id: "changed-prompt", maxRawTokens: 200 },
    contextEpoch: "epoch-1",
    contributions,
    expectedProducers: ["scope-producer"],
    eligibleKeys: ["session-start"],
    hostProjection: "complete",
    render: attributedRender,
    ...overrides
  });
}

function valueOf(result: ReturnType<typeof finalizeEmission>): FinalEmission {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error("expected successful fixture finalization");
  return result.value;
}

describe("final-emission adversarial contract", () => {
  it("rejects a frozen spread clone even when it copied the private symbol", () => {
    const emission = valueOf(finalize());
    const cloneCandidate = {
      ...emission,
      projection: Object.freeze([{ channel: "hook.stdout", ordinal: 0, serialized: "altered", modelVisible: true }]),
      serializedModelVisible: "altered"
    };
    for (const symbol of Object.getOwnPropertySymbols(emission)) {
      Object.defineProperty(cloneCandidate, symbol, {
        value: (emission as unknown as Record<PropertyKey, unknown>)[symbol],
        enumerable: false
      });
    }
    const clone = Object.freeze(cloneCandidate) as unknown as FinalEmission;

    expect(isFinalEmission(clone)).toBe(false);
    expect(() => finalEmissionChannelText(clone, "hook.stdout")).toThrow("Invalid final emission");
  });

  it("refuses unattributed selected output before branding", () => {
    const result = finalize(undefined, {
      render: () => [{
        channel: "hook.stdout",
        serialized: "visible but unattributed",
        modelVisible: true,
        accountingClass: "wrapper"
      }]
    });
    expect(result).toMatchObject({
      ok: false,
      error: { code: "emission_contract_violation", reason: "obligation-mismatch" }
    });
    expect(JSON.stringify(result)).not.toContain("visible but unattributed");
  });

  it("rejects invalid runtime channels and identifiers with fixed non-reflective errors", () => {
    const marker = "PRIVATE_IDENTIFIER_SENTINEL";
    let invalidInputMessage = "";
    try {
      finalize([contribution({ id: marker, channel: "invalid.channel" as EmissionChannel })]);
    } catch (error) {
      invalidInputMessage = error instanceof Error ? error.message : String(error);
    }
    expect(invalidInputMessage).toBe("Invalid final emission input");
    expect(invalidInputMessage).not.toContain(marker);

    let duplicateMessage = "";
    try {
      finalize([contribution({ id: marker }), contribution({ id: marker })]);
    } catch (error) {
      duplicateMessage = error instanceof Error ? error.message : String(error);
    }
    expect(duplicateMessage).toBe("Invalid final emission input");
    expect(duplicateMessage).not.toContain(marker);

    for (const invoke of [
      () => finalize(undefined, { emissionId: marker }),
      () => finalize([contribution({ entryIds: [marker] })])
    ]) {
      let message = "";
      try { invoke(); } catch (error) { message = error instanceof Error ? error.message : String(error); }
      expect(message).toBe("Invalid final emission input");
      expect(message).not.toContain(marker);
    }

    const projectionFailure = finalize(undefined, {
      render: () => [{
        channel: "invalid.projection" as EmissionChannel,
        serialized: "x",
        modelVisible: true,
        contributionId: "scope",
        accountingClass: "mandatory"
      }]
    });
    expect(projectionFailure).toMatchObject({ ok: false, error: { reason: "render-failed" } });

    let profileMessage = "";
    try {
      resolveEmissionRawTokenCap(marker as never);
    } catch (error) {
      profileMessage = error instanceof Error ? error.message : String(error);
    }
    expect(profileMessage).toBe("Invalid emission profile request");
    expect(profileMessage).not.toContain(marker);
  });

  it("rejects arbitrary trace command text without persisting or reflecting it", () => {
    const marker = "private-command-sentinel";
    const emission = valueOf(finalize());
    let message = "";
    try {
      buildFinalEmissionTraceDrafts({
        at: "2026-09-12T00:00:00.000Z",
        workspaceId: "00000000-0000-4000-8000-000000000001",
        command: marker,
        outputKind: "session-start",
        finalEmission: emission,
        eventWindowComplete: true
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toBe("Invalid bench emission trace input");
    expect(message).not.toContain(marker);

    for (const invoke of [
      () => buildFinalEmissionTraceDrafts({
        at: "2026-09-12T00:00:00.000Z",
        workspaceId: "00000000-0000-4000-8000-000000000001",
        command: "session-start",
        outputKind: "session-start",
        finalEmission: emission,
        eventWindowComplete: true,
        correlation: { turnId: "turn-1", arbitrary: marker } as never
      }),
      () => buildContextOutputDraft({
        at: "2026-09-12T00:00:00.000Z",
        workspaceId: "00000000-0000-4000-8000-000000000001",
        command: "session-start",
        outputKind: "session-start",
        serialized: "{}",
        refs: { contextSnapshotId: "snapshot-1", arbitrary: marker } as never
      })
    ]) {
      let extraFieldMessage = "";
      try { invoke(); } catch (error) {
        extraFieldMessage = error instanceof Error ? error.message : String(error);
      }
      expect(extraFieldMessage).toBe("Invalid bench emission trace input");
      expect(extraFieldMessage).not.toContain(marker);
    }
  });

  it("requires same-source identity before same-epoch duplicate suppression", () => {
    const original = contribution();
    const history = [{
      channel: original.channel,
      contextEpoch: original.contextEpoch,
      dedupKey: original.dedupKey,
      sourceRefHash: sourceRefHash(original.source.ref),
      sourceHash: original.source.hash,
      sourceVersion: original.source.version
    }] as DeliveredEmissionContribution[];
    const changedSource = contribution({
      source: { ...original.source, ref: "source://different" },
      content: "different content"
    });

    const emission = valueOf(finalize([changedSource], { delivered: history }));
    expect(emission.measurement.rawTokenCount).toBeGreaterThan(0);
    expect(emission.survivors).toEqual(["scope"]);
  });

  it("gives renderers a fully owned and recursively frozen state", () => {
    const callerContent = { nested: { value: "original" } };
    const frozen: boolean[] = [];
    const result = finalize([contribution({ codec: "canonical-json.v1", content: callerContent })], {
      render: (state) => {
        const content = state.selected[0]?.content as typeof callerContent;
        frozen.push(
          Object.isFrozen(state),
          Object.isFrozen(state.selected),
          Object.isFrozen(state.selected[0]),
          Object.isFrozen(content),
          Object.isFrozen(content.nested)
        );
        try { content.nested.value = "mutated"; } catch { /* frozen input is expected */ }
        return attributedRender(state);
      }
    });
    expect(result.ok).toBe(true);
    expect(frozen.every(Boolean)).toBe(true);
    expect(callerContent.nested.value).toBe("original");
  });

  it("exposes exactly the approved four runtime functions on both public surfaces", () => {
    const approved = [
      "finalEmissionChannelText",
      "finalizeEmission",
      "resolveEmissionProfile",
      "resolveEmissionRawTokenCap"
    ];
    const emissionRuntimeNames = (surface: Record<string, unknown>) => Object.keys(surface)
      .filter((name) => name.startsWith("finalEmission") || name.startsWith("finalizeEmission")
        || name.startsWith("isFinalEmission") || name.startsWith("resolveEmission") || name === "EMISSION_PROFILE_KNOBS")
      .sort();
    expect(emissionRuntimeNames(coreBarrel)).toEqual(approved);
    expect(emissionRuntimeNames(hookBarrel)).toEqual(approved);
  });
});
