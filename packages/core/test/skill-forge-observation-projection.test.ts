import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import {
  applyAcceptedSkillForgeProjection,
  parseSkillForgeProjectionEnvelope,
  replaceAcceptedSkillForgeProjectionMembership,
  SKILL_FORGE_PROJECTION_CODEC,
  SKILL_FORGE_PROJECTION_ORDER_SCHEME,
  type SkillForgeProjectionApplyResult,
  type SkillForgeProjectionMembershipResult
} from "../src/skill-forge/observation-projection.js";
import { MirrorSnapshotStore, persistMirrorSnapshot, readOutboxRecords } from "../src/store/mirror.js";
import { applyPreparedHubRefresh } from "../src/supabase/refresh.js";
import type { SupabaseStoreContext } from "../src/supabase/context.js";
import type { SkillForgeObservation } from "../src/types.js";
import {
  legacyApplyAcceptedSkillForgeProjection as legacyApply,
  legacyReplaceAcceptedSkillForgeProjectionMembership as legacyReplace
} from "./helpers/legacy-skill-forge-projection.js";

function observation(overrides: Partial<SkillForgeObservation> = {}): SkillForgeObservation {
  return {
    id: "observation-canonical",
    sourceObservationId: "source-a",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    actorId: "agent_codex",
    sessionId: "session_projection",
    sessionRefKind: "opaque",
    surface: "codex",
    eventName: "Stop",
    workflowFingerprint: "a".repeat(64),
    summary: "accepted projection",
    signalKinds: ["tool-sequence"],
    sourceReceiptIds: ["receipt_a"],
    createdAt: "2026-09-12T12:00:00.000Z",
    metadata: { occurrenceCount: 1 },
    ...overrides
  };
}

function versioned(revision: string, overrides: Partial<SkillForgeObservation> = {}): SkillForgeObservation {
  const row = observation(overrides);
  const canonical = JSON.stringify({ id: row.id, revision, summary: row.summary });
  return {
    ...row,
    acceptedProjection: {
      codec: SKILL_FORGE_PROJECTION_CODEC,
      scheme: SKILL_FORGE_PROJECTION_ORDER_SCHEME,
      revision,
      digest: createHash("sha256").update(canonical).digest("hex"),
      canonical
    }
  };
}

describe("accepted Skill Forge projection envelope", () => {
  it("hashes the exact PostgreSQL canonical text bytes before parsing", () => {
    const canonicalRow = {
      id: "observation-canonical",
      workspace_id: "ws_demo",
      project_id: "proj_serai",
      owner_id: "user_avenox",
      scope: "project",
      actor_id: "agent_codex",
      session_id: null,
      session_ref: null,
      session_ref_kind: "unknown",
      source_observation_id: "source-a",
      surface: "codex",
      event_name: "Stop",
      workflow_fingerprint: "a".repeat(64),
      correction_hash: null,
      summary: "accepted",
      signal_kinds: [],
      source_receipt_ids: [],
      metadata: {},
      created_at: "2026-09-12T12:00:00+00:00"
    };
    const canonical = JSON.stringify(canonicalRow);
    const digest = createHash("sha256").update(canonical, "utf8").digest("hex");
    expect(parseSkillForgeProjectionEnvelope({
      projectionCodec: SKILL_FORGE_PROJECTION_CODEC,
      projectionCanonical: canonical,
      projectionDigest: digest,
      projectionOrder: { scheme: SKILL_FORGE_PROJECTION_ORDER_SCHEME, revision: "9007199254740993" }
    })).toEqual({
      canonicalRow,
      state: {
        codec: SKILL_FORGE_PROJECTION_CODEC,
        scheme: SKILL_FORGE_PROJECTION_ORDER_SCHEME,
        revision: "9007199254740993",
        digest,
        canonical
      }
    });
  });

  it.each([
    [{}, /envelope has an unsupported/i],
    [{
      projectionCodec: SKILL_FORGE_PROJECTION_CODEC,
      projectionCanonical: "{}",
      projectionDigest: "0".repeat(64),
      projectionOrder: { scheme: SKILL_FORGE_PROJECTION_ORDER_SCHEME, revision: "1" }
    }, /digest does not match/i],
    [{
      projectionCodec: SKILL_FORGE_PROJECTION_CODEC,
      projectionCanonical: "[]",
      projectionDigest: createHash("sha256").update("[]").digest("hex"),
      projectionOrder: { scheme: SKILL_FORGE_PROJECTION_ORDER_SCHEME, revision: "1" }
    }, /must encode one row object/i]
  ] as const)("rejects malformed or unauthenticated envelopes", (envelope, message) => {
    expect(() => parseSkillForgeProjectionEnvelope(envelope)).toThrow(message);
  });
});

describe("monotonic accepted projection cache", () => {
  it("keeps a newer accepted projection when an older response arrives late", () => {
    const accepted = [versioned("2", { metadata: { occurrenceCount: 2 } })];
    expect(applyAcceptedSkillForgeProjection(accepted, versioned("1"))).toMatchObject({ status: "stale" });
    expect(accepted[0]?.acceptedProjection?.revision).toBe("2");
    expect(accepted[0]?.metadata?.occurrenceCount).toBe(2);
  });

  it("applies a higher revision and treats equal revision/equal digest as an idempotent no-op", () => {
    const accepted = [versioned("1")];
    const next = versioned("2", { metadata: { occurrenceCount: 2 }, signalKinds: ["error-recovery"] });
    expect(applyAcceptedSkillForgeProjection(accepted, next)).toMatchObject({ status: "applied" });
    expect(applyAcceptedSkillForgeProjection(accepted, structuredClone(next))).toMatchObject({ status: "unchanged" });
    expect(accepted).toEqual([next]);
  });

  it("retains current state on equal-revision digest and canonical-id conflicts", () => {
    const current = versioned("2");
    const accepted = [current];
    expect(applyAcceptedSkillForgeProjection(accepted, versioned("2", { summary: "impossible peer" })))
      .toMatchObject({ status: "conflict", code: "equal_projection_revision_conflict" });
    expect(applyAcceptedSkillForgeProjection(accepted, versioned("3", { id: "other-canonical" })))
      .toMatchObject({ status: "conflict", code: "canonical_identity_conflict" });
    expect(accepted).toEqual([current]);
  });

  it("rejects a canonical id reused by a different logical identity before append", () => {
    const current = versioned("2", { id: "canonical-shared", workflowFingerprint: "a".repeat(64) });
    const accepted = [current];
    const incoming = versioned("1", { id: "canonical-shared", workflowFingerprint: "b".repeat(64) });

    expect(applyAcceptedSkillForgeProjection(accepted, incoming)).toMatchObject({
      status: "conflict",
      code: "canonical_identity_conflict"
    });
    expect(accepted).toEqual([current]);
  });

  it("rejects canonical id reuse when the prior identity is omitted by membership replacement", () => {
    const current = versioned("1", {
      id: "canonical-shared",
      workflowFingerprint: "a".repeat(64),
      summary: "prior identity"
    });
    const incoming = versioned("1", {
      id: "canonical-shared",
      workflowFingerprint: "b".repeat(64),
      summary: "new window identity"
    });
    const accepted = [current];

    expect(replaceAcceptedSkillForgeProjectionMembership(accepted, [incoming])).toMatchObject({
      status: "conflict",
      code: "canonical_identity_conflict"
    });
    expect(accepted).toEqual([current]);
  });

  it("shrinks full history to authoritative bounded membership", () => {
    const old = versioned("1", { id: "old", workflowFingerprint: "b".repeat(64) });
    const recent = versioned("1", { id: "recent", workflowFingerprint: "c".repeat(64) });
    const accepted = [old, recent];

    expect(replaceAcceptedSkillForgeProjectionMembership(accepted, [recent])).toMatchObject({ status: "applied" });
    expect(accepted).toEqual([recent]);
  });

  it("keeps a newer included row and a separately accepted concurrent row", () => {
    const includedNewer = versioned("3", { id: "included", workflowFingerprint: "c".repeat(64) });
    const staleWindow = versioned("2", { id: "included", workflowFingerprint: "c".repeat(64) });
    const omittedOld = versioned("1", { id: "omitted", workflowFingerprint: "d".repeat(64) });
    const concurrent = versioned("1", { id: "concurrent", workflowFingerprint: "e".repeat(64) });
    const accepted = [includedNewer, omittedOld, concurrent];

    expect(replaceAcceptedSkillForgeProjectionMembership(accepted, [staleWindow], [concurrent]))
      .toMatchObject({ status: "applied" });
    expect(accepted).toEqual([includedNewer, concurrent]);
  });

  it("lets a versioned server snapshot replace a legacy cache, including revision zero", () => {
    const accepted = [observation({ id: "legacy-canonical" })];
    const incoming = versioned("0", { id: "server-canonical", metadata: { occurrenceCountUnknown: true } });
    expect(applyAcceptedSkillForgeProjection(accepted, incoming)).toMatchObject({ status: "applied" });
    expect(accepted).toEqual([incoming]);
  });

  it("ignores unversioned input after a versioned cache and refuses conflicting legacy snapshots", () => {
    const accepted = [versioned("1")];
    expect(applyAcceptedSkillForgeProjection(accepted, observation({ summary: "legacy late" })))
      .toMatchObject({ status: "stale" });
    const legacy = [observation()];
    expect(applyAcceptedSkillForgeProjection(legacy, observation({ summary: "legacy conflict" })))
      .toMatchObject({ status: "conflict", code: "projection_order_unknown" });
  });

  it("does not let a delayed prepared refresh overwrite a newer accepted response", () => {
    const dataset = createDemoDataset();
    const newest = versioned("3", { metadata: { occurrenceCount: 3 } });
    dataset.skillForgeObservations = [newest];
    const delayedDataset = structuredClone(dataset);
    delayedDataset.skillForgeObservations = [versioned("2", { metadata: { occurrenceCount: 2 } })];
    const ctx = {
      dataset,
      persistedReceiptIds: new Set<string>(),
      persistedWorkflowLiveItemIds: new Set<string>(),
      registerSeedAliases: () => undefined
    } as unknown as SupabaseStoreContext;

    applyPreparedHubRefresh(ctx, {
      sections: ["skillForgeObservationWindow"],
      scopeKey: "ws_demo:proj_serai",
      fetchedAt: "2026-09-12T12:03:00.000Z",
      payload: {
        dataset: delayedDataset,
        changedKeys: ["skillForgeObservations"],
        hydrationDiagnostics: undefined,
        lastHydrationDegrade: undefined,
        delegationHydrationRetentionMs: undefined,
        scope: { workspaceId: "ws_demo", projectId: "proj_serai", ownerId: "user_avenox" },
        persistedReceiptIds: new Set<string>(),
        persistedWorkflowLiveItemIds: new Set<string>(),
        addedPersistedReceiptIds: [],
        addedPersistedWorkflowLiveItemIds: [],
        replacePersistedReceiptIds: false,
        replacePersistedWorkflowLiveItemIds: false,
        baselineSkillForgeObservations: [versioned("2", { metadata: { occurrenceCount: 2 } })]
      }
    });

    expect(ctx.dataset.skillForgeObservations).toEqual([newest]);
  });

  it("prepared bounded refresh removes old full-history rows but retains post-prepare acceptance", () => {
    const old = versioned("1", { id: "old", workflowFingerprint: "b".repeat(64) });
    const recent = versioned("1", { id: "recent", workflowFingerprint: "c".repeat(64) });
    const concurrent = versioned("1", { id: "concurrent", workflowFingerprint: "d".repeat(64) });
    const dataset = createDemoDataset();
    dataset.skillForgeObservations = [old, recent, concurrent];
    const boundedDataset = structuredClone(dataset);
    boundedDataset.skillForgeObservations = [recent];
    const ctx = {
      dataset,
      persistedReceiptIds: new Set<string>(),
      persistedWorkflowLiveItemIds: new Set<string>(),
      registerSeedAliases: () => undefined
    } as unknown as SupabaseStoreContext;

    applyPreparedHubRefresh(ctx, {
      sections: ["skillForgeObservationWindow"],
      scopeKey: "ws_demo:proj_serai",
      fetchedAt: "2026-09-12T12:03:00.000Z",
      payload: {
        dataset: boundedDataset,
        changedKeys: ["skillForgeObservations"],
        hydrationDiagnostics: undefined,
        lastHydrationDegrade: undefined,
        delegationHydrationRetentionMs: undefined,
        scope: { workspaceId: "ws_demo", projectId: "proj_serai", ownerId: "user_avenox" },
        persistedReceiptIds: new Set<string>(),
        persistedWorkflowLiveItemIds: new Set<string>(),
        addedPersistedReceiptIds: [],
        addedPersistedWorkflowLiveItemIds: [],
        replacePersistedReceiptIds: false,
        replacePersistedWorkflowLiveItemIds: false,
        baselineSkillForgeObservations: [old, recent]
      }
    });

    expect(ctx.dataset.skillForgeObservations).toEqual([recent, concurrent]);
  });
});

// ---------------------------------------------------------------------------------------------
// syncbloat-0923: membership replacement used to recompute every accepted row's stableJson logical
// key once per incoming row (O(N^2), 55-89% of the sync daemon's allocation). The equivalence
// oracle is a verbatim copy of the pre-change implementation (helpers/legacy-skill-forge-projection.ts).
// ---------------------------------------------------------------------------------------------

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Small identity/id/revision pools so random draws collide: same logical identity, reused canonical
// ids across identities, unknown-session identities keyed by id, equal revisions with different
// digests, and legacy (unversioned) rows all occur.
function randomProjectionObservation(random: () => number): SkillForgeObservation {
  const identity = Math.floor(random() * 7);
  const id = random() < 0.85 ? `canon-${identity}` : `canon-${Math.floor(random() * 7)}`;
  const unknownSession = identity === 6;
  const overrides: Partial<SkillForgeObservation> = {
    id,
    workflowFingerprint: `${identity}`.repeat(64),
    sessionId: unknownSession ? undefined : `session-${identity % 4}`,
    sessionRefKind: unknownSession ? "unknown" : "opaque",
    summary: random() < 0.7 ? "stable summary" : "variant summary"
  };
  return random() < 0.2 ? observation(overrides) : versioned(String(Math.floor(random() * 3)), overrides);
}

function randomAcceptedSet(random: () => number, size: number): SkillForgeObservation[] {
  const accepted: SkillForgeObservation[] = [];
  for (let draw = 0; draw < size; draw += 1) {
    const candidate = randomProjectionObservation(random);
    // Mostly a coherent cache (built through the legacy apply), sometimes a corrupt one with
    // duplicate identities so the duplicate-match branches run too.
    if (random() < 0.08) accepted.push(candidate);
    else legacyApply(accepted, candidate);
  }
  return accepted;
}

function outcomeLabel(result: SkillForgeProjectionMembershipResult | SkillForgeProjectionApplyResult): string {
  return result.status === "conflict" ? `conflict:${result.code}` : result.status;
}

describe("membership replacement equivalence and cost (syncbloat-0923)", () => {
  it.each([1, 2, 3, 20260923])("matches the legacy algorithm on 1,500 random scenarios (seed %i)", (seed) => {
    const random = seededRandom(seed);
    const seen = new Set<string>();
    for (let run = 0; run < 1500; run += 1) {
      const base = randomAcceptedSet(random, Math.floor(random() * 12));
      const incoming = Array.from({ length: Math.floor(random() * 12) }, () => randomProjectionObservation(random));
      const preserve = Array.from({ length: Math.floor(random() * 4) }, () => randomProjectionObservation(random));
      const legacyAccepted = [...base];
      const currentAccepted = [...base];

      const expected = legacyReplace(legacyAccepted, incoming, preserve);
      const actual = replaceAcceptedSkillForgeProjectionMembership(currentAccepted, incoming, preserve);

      seen.add(outcomeLabel(expected));
      expect(outcomeLabel(actual), `seed ${seed} run ${run}`).toBe(outcomeLabel(expected));
      if (expected.status === "conflict" && actual.status === "conflict") {
        expect(actual.observation, `seed ${seed} run ${run}`).toBe(expected.observation);
      }
      if (actual.status === "applied") expect(actual.observations).toBe(currentAccepted);
      expect(currentAccepted.length, `seed ${seed} run ${run}`).toBe(legacyAccepted.length);
      currentAccepted.forEach((item, index) => expect(item, `seed ${seed} run ${run} #${index}`).toBe(legacyAccepted[index]));

      // The single-row apply shares the decision code; hold it to the legacy oracle too.
      const single = randomProjectionObservation(random);
      const legacySingle = [...base];
      const currentSingle = [...base];
      const expectedSingle = legacyApply(legacySingle, single);
      const actualSingle = applyAcceptedSkillForgeProjection(currentSingle, single);
      seen.add(`single:${outcomeLabel(expectedSingle)}`);
      expect(outcomeLabel(actualSingle)).toBe(outcomeLabel(expectedSingle));
      expect(actualSingle.observation).toBe(expectedSingle.observation);
      expect(currentSingle).toEqual(legacySingle);
      currentSingle.forEach((item, index) => expect(item).toBe(legacySingle[index]));
    }
    // The generator must actually reach every branch, or the equivalence claim is hollow.
    for (const label of [
      "applied",
      "conflict:canonical_identity_conflict",
      "conflict:equal_projection_revision_conflict",
      "conflict:projection_order_unknown",
      "single:applied",
      "single:stale",
      "single:unchanged"
    ]) {
      expect(seen, `seed ${seed} never produced ${label}`).toContain(label);
    }
  });

  it("derives each accepted row's logical key a bounded number of times, not once per incoming row", () => {
    const size = 200;
    const reads = new Map<string, number>();
    const counted = (item: SkillForgeObservation): SkillForgeObservation => new Proxy(item, {
      get(target, property, receiver) {
        if (property === "workflowFingerprint") reads.set(target.id, (reads.get(target.id) ?? 0) + 1);
        return Reflect.get(target, property, receiver);
      }
    });
    const identity = (index: number) => ({ id: `row-${index}`, workflowFingerprint: `${index}`.padStart(64, "0") });
    const accepted = Array.from({ length: size }, (_, index) => counted(versioned("2", identity(index))));
    const window = Array.from({ length: size }, (_, index) => versioned(index % 2 ? "3" : "2", identity(index)));

    const result = replaceAcceptedSkillForgeProjectionMembership(accepted, window);

    expect(result.status).toBe("applied");
    expect(accepted.map((item) => item.acceptedProjection?.revision))
      .toEqual(Array.from({ length: size }, (_, index) => (index % 2 ? "3" : "2")));
    // Before syncbloat-0923 every accepted row was keyed ~3x per incoming row (601 reads at N=200).
    expect(Math.max(...reads.values())).toBeLessThanOrEqual(2);
    expect(reads.size).toBe(size);
  });

  it("replaces a 20,000-row window without spreading it into call arguments", () => {
    const size = 20_000;
    const identity = (index: number) => ({ id: `big-${index}`, workflowFingerprint: `${index}`.padStart(64, "0") });
    const accepted = Array.from({ length: size }, (_, index) => versioned("1", identity(index)));
    const arrayRef = accepted;
    const window = Array.from({ length: size }, (_, index) => versioned(index < size / 2 ? "1" : "2", identity(index)));

    const result = replaceAcceptedSkillForgeProjectionMembership(accepted, window);

    expect(result).toMatchObject({ status: "applied" });
    expect(accepted).toBe(arrayRef);
    expect(accepted).toHaveLength(size);
    expect(accepted[0]!.acceptedProjection?.revision).toBe("1");
    expect(accepted[size - 1]!.acceptedProjection?.revision).toBe("2");
  });
});

describe("pending-only mirror admission", () => {
  it("journals the original delivery without changing the accepted snapshot", () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-pending-observation-"));
    try {
      const dataset = createDemoDataset();
      const accepted = versioned("1");
      dataset.skillForgeObservations = [accepted];
      const store = new MirrorSnapshotStore(dataset, directory);
      const pending = observation({
        id: "pending-delivery",
        sourceObservationId: "pending-source",
        summary: "pending delivery",
        sourceReceiptIds: []
      });

      expect(store.appendSkillForgeObservation(pending)).toEqual(pending);
      expect(store.snapshot().skillForgeObservations).toEqual([accepted]);
      expect(readOutboxRecords(directory)).toEqual([
        expect.objectContaining({ method: "appendSkillForgeObservation", args: [pending] })
      ]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("cold-restarts accepted ordering separately from a pending original delivery", () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-projection-restart-"));
    try {
      const dataset = createDemoDataset();
      const accepted = versioned("2", { metadata: { occurrenceCount: 2 } });
      dataset.skillForgeObservations = [accepted];
      persistMirrorSnapshot(directory, dataset, { workspaceId: "ws_demo", projectId: "proj_serai" });

      const writer = new MirrorSnapshotStore(createDemoDataset(), directory);
      const pending = observation({ id: "pending-cold", sourceObservationId: "source-cold", sourceReceiptIds: [] });
      writer.appendSkillForgeObservation(pending);

      const restarted = new MirrorSnapshotStore(createDemoDataset(), directory);
      expect(restarted.snapshot().skillForgeObservations).toEqual([accepted]);
      expect(readOutboxRecords(directory)).toEqual([
        expect.objectContaining({ args: [pending] })
      ]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
