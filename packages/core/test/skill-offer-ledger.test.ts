import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { evaluateHookEvent } from "../src/harness.js";
import { persistHookEvaluationOnHostStore, stampSkillHintPlanTelemetryOnHookEvaluation } from "../src/host-integration.js";
import { finalizeSkillHintDeliveryOnHookEvaluation, skillHintDeliveryFromMetadata } from "../src/skill-hint-delivery.js";
import { computeSkillAdoptionFromDataset } from "../src/skill-adoption.js";
import { createSkillAttributionEvent, createSkillOfferAttributionEvent } from "../src/skill-attribution.js";
import { InMemoryHubStore } from "../src/store.js";
import { persistSkillAttributionEvent, persistSkillOutcomeEvent, type SupabaseStoreContext } from "../src/supabase-store.js";
import type { SkillOutcomeEvent } from "../src/types.js";

/**
 * Offer-mirroring into the attribution ledger (skills adoption run, 2026-07-11). Offers
 * used to exist only as hook-event metadata — the ledger held loads/applications/outcomes
 * but zero offer rows, so the funnel's canonical arm had no top. These pin: one ledger
 * event per rendered hint, identity fields for the funnel principals, idempotent replay,
 * and non-emission for events without hints.
 */

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};

const bootstrap = { skillId: "skill_serai_agent_bootstrap", name: "serai-agent-bootstrap", slug: "serai-agent-bootstrap" };
const forge = { skillId: "skill_serai_skill_forge", name: "serai-skill-forge", slug: "serai-skill-forge" };

function hintMetadata(hint: { skillId: string; name: string; slug: string }, basis: string) {
  return {
    name: hint.name,
    skillId: hint.skillId,
    slug: hint.slug,
    why: "trigger-match",
    loadPath: `.agents/skills/${hint.slug}`,
    score: 3,
    suggestionKey: `coach:skill-match:${hint.skillId}:${basis}`
  };
}

function persistPromptWithHints(store: InMemoryHubStore, sessionId: string, runId?: string) {
  const evaluation = evaluateHookEvent(store.snapshot(), {
    ...scope,
    sessionId,
    eventName: "UserPromptSubmit",
    task: "review the delegation lanes"
  });
  evaluation.event.metadata = {
    ...(evaluation.event.metadata ?? {}),
    skillHints: [hintMetadata(bootstrap, sessionId), hintMetadata(forge, sessionId)]
  };
  delete evaluation.event.metadata.skillHintDelivery;
  persistHookEvaluationOnHostStore({ store, evaluation, ...scope, sessionId, runId });
  return evaluation;
}

describe("persistSkillOfferLedgerEvents", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-11T10:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("mirrors each rendered hint into one ledger offer event with full identity", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    // A run id the demo dataset actually holds — recordRunEvent validates run existence.
    const evaluation = persistPromptWithHints(store, "sess_offer_ledger", "run_approval_demo");

    const offers = store.snapshot().skillAttributionEvents.filter((event) => event.eventKind === "offer");
    expect(offers).toHaveLength(2);
    for (const hint of [bootstrap, forge]) {
      const offer = offers.find((event) => event.skillId === hint.skillId);
      expect(offer).toBeDefined();
      expect(offer?.sessionId).toBe("sess_offer_ledger");
      expect(offer?.runId).toBe("run_approval_demo");
      expect(offer?.sourceEventId).toBeUndefined();
      expect(offer?.metadata?.hookEventId).toBe(evaluation.event.id);
      expect(offer?.sourceKind).toBe("hook_event");
      expect(offer?.polarity).toBe("neutral");
      expect(offer?.metadata?.actorId).toBe(scope.actorId);
      expect(offer?.metadata?.surface).toBe(scope.surface);
      expect(offer?.metadata?.slug).toBe(hint.slug);
      expect(String(offer?.metadata?.suggestionKey)).toContain(hint.skillId);
    }
  });

  it("persists only finalized delivered hints while retaining selected frame telemetry", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const evaluation = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId: "sess_offer_delivery_telemetry",
      eventName: "SessionStart",
      task: "review the delegation lanes"
    });
    evaluation.event.metadata = {
      ...(evaluation.event.metadata ?? {}),
      skillHints: [hintMetadata(bootstrap, "delivery"), hintMetadata(forge, "delivery")]
    };
    stampSkillHintPlanTelemetryOnHookEvaluation(evaluation, {
      mode: "lexical",
      provider: "none",
      degraded: false,
      candidateCounts: { ann: 0, suppressed: 0, selected: 2, delivered: 1, dropped: 1 },
      selectedSkillIds: [bootstrap.skillId, forge.skillId],
      deliveredSkillIds: [bootstrap.skillId],
      droppedReason: "budget",
      selectionBasis: ["lexical"]
    });
    finalizeSkillHintDeliveryOnHookEvaluation(evaluation, {
      channels: {
        "context-frame": {
          deliveredSkillIds: [bootstrap.skillId],
          dropReason: "budget"
        }
      }
    });
    persistHookEvaluationOnHostStore({
      store,
      evaluation,
      ...scope,
      sessionId: "sess_offer_delivery_telemetry"
    });

    expect(evaluation.event.metadata?.skillHintPlan).toMatchObject({
      candidateCounts: { selected: 2, delivered: 1, dropped: 1 },
      selectedSkillIds: [bootstrap.skillId, forge.skillId],
      deliveredSkillIds: [bootstrap.skillId],
      droppedReason: "budget"
    });
    expect(evaluation.receipt?.metadata?.skillHintPlan).toEqual(evaluation.event.metadata?.skillHintPlan);
    expect(evaluation.event.metadata?.skillHints).toEqual([
      expect.objectContaining({ skillId: bootstrap.skillId })
    ]);
    expect(evaluation.event.metadata?.skillHintDelivery).toEqual({
      schemaVersion: "skill-hint-delivery.v1",
      selectedSkillIds: [bootstrap.skillId, forge.skillId],
      deliveredSkillIds: [bootstrap.skillId],
      droppedSkillIds: [forge.skillId],
      channels: {
        "context-frame": {
          deliveredSkillIds: [bootstrap.skillId],
          droppedSkillIds: [forge.skillId],
          dropReason: "budget"
        }
      }
    });
    const offers = store.snapshot().skillAttributionEvents.filter((event) => event.eventKind === "offer");
    expect(offers.map((event) => event.skillId)).toEqual([bootstrap.skillId]);
  });

  it("accounts full-index delivery without misclassifying the catalog as targeted hints", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const evaluation = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId: "sess_full_index_delivery",
      eventName: "SessionStart",
      task: "review the delegation lanes"
    });
    evaluation.event.metadata = {
      ...(evaluation.event.metadata ?? {}),
      skillHints: [hintMetadata(bootstrap, "full-index"), hintMetadata(forge, "full-index")]
    };
    delete evaluation.event.metadata.skillHintDelivery;

    finalizeSkillHintDeliveryOnHookEvaluation(evaluation, {
      advertisementMode: "full-index",
      advertisedSkillIds: [bootstrap.skillId, forge.skillId],
      channels: {
        "context-frame": { deliveredSkillIds: [bootstrap.skillId, forge.skillId] }
      }
    });

    expect(evaluation.event.metadata?.skillHints).toBeUndefined();
    expect(evaluation.event.metadata?.skillHintDelivery).toEqual({
      schemaVersion: "skill-hint-delivery.v1",
      advertisementMode: "full-index",
      selectedSkillIds: [bootstrap.skillId, forge.skillId],
      deliveredSkillIds: [bootstrap.skillId, forge.skillId],
      droppedSkillIds: [],
      channels: {
        "context-frame": {
          deliveredSkillIds: [bootstrap.skillId, forge.skillId],
          droppedSkillIds: []
        }
      }
    });
  });

  it("finalizes off mode as an empty delivery even when stale hint metadata exists", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const evaluation = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId: "sess_off_delivery",
      eventName: "SessionStart",
      task: "review the delegation lanes"
    });
    evaluation.event.metadata = {
      ...(evaluation.event.metadata ?? {}),
      skillHints: [hintMetadata(bootstrap, "off")]
    };
    delete evaluation.event.metadata.skillHintDelivery;

    finalizeSkillHintDeliveryOnHookEvaluation(evaluation, {
      advertisementMode: "off",
      advertisedSkillIds: [bootstrap.skillId],
      channels: {
        "context-frame": { deliveredSkillIds: [bootstrap.skillId] }
      }
    });

    expect(evaluation.event.metadata?.skillHints).toBeUndefined();
    expect(evaluation.event.metadata?.skillHintDelivery).toEqual({
      schemaVersion: "skill-hint-delivery.v1",
      advertisementMode: "off",
      selectedSkillIds: [],
      deliveredSkillIds: [],
      droppedSkillIds: [],
      channels: {
        "context-frame": { deliveredSkillIds: [], droppedSkillIds: [] }
      }
    });
  });

  it("normalizes an explicit hints advertisementMode instead of rejecting the record", () => {
    const canonical = {
      schemaVersion: "skill-hint-delivery.v1" as const,
      selectedSkillIds: [bootstrap.skillId],
      deliveredSkillIds: [bootstrap.skillId],
      droppedSkillIds: [],
      channels: {
        "context-frame": { deliveredSkillIds: [bootstrap.skillId], droppedSkillIds: [] }
      }
    };

    // `hints` is the DEFAULT mode and a semantically valid value: a writer that stamps it
    // explicitly must round-trip to the canonical (field-omitted) record, not parse as absent.
    // Parsing it as absent armed the idempotence guard and the adoption readout's legacy bucket.
    expect(skillHintDeliveryFromMetadata({ ...canonical, advertisementMode: "hints" })).toEqual(canonical);
    expect(skillHintDeliveryFromMetadata(canonical)).toEqual(canonical);
    expect(skillHintDeliveryFromMetadata({ ...canonical, advertisementMode: "full-index" }))
      .toEqual({ ...canonical, advertisementMode: "full-index" });
    // Anything outside the enum still fails closed.
    expect(skillHintDeliveryFromMetadata({ ...canonical, advertisementMode: "dense" })).toBeUndefined();
    expect(skillHintDeliveryFromMetadata({ ...canonical, advertisementMode: 7 })).toBeUndefined();
  });

  it("does not let a blind finalize clobber a record that stamped advertisementMode hints explicitly", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const evaluation = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId: "sess_explicit_hints_mode",
      eventName: "SessionStart",
      task: "review the delegation lanes"
    });
    const stamped = {
      schemaVersion: "skill-hint-delivery.v1" as const,
      advertisementMode: "hints" as const,
      selectedSkillIds: [bootstrap.skillId],
      deliveredSkillIds: [bootstrap.skillId],
      droppedSkillIds: [],
      channels: {
        "context-frame": { deliveredSkillIds: [bootstrap.skillId], droppedSkillIds: [] }
      }
    };
    evaluation.event.metadata = {
      ...(evaluation.event.metadata ?? {}),
      skillHints: [hintMetadata(bootstrap, "explicit-hints"), hintMetadata(forge, "explicit-hints")],
      skillHintDelivery: stamped
    };

    finalizeSkillHintDeliveryOnHookEvaluation(evaluation, {
      channels: { "context-frame": { deliveredSkillIds: [] } }
    });

    // The real observation survives: the idempotence guard reads the stamped record.
    expect(evaluation.event.metadata?.skillHintDelivery).toEqual(stamped);
  });

  it("keeps the first real delivery record when a later blind finalize runs (compact re-anchor)", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const evaluation = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId: "sess_offer_double_finalize",
      eventName: "SessionStart",
      task: "review the delegation lanes"
    });
    evaluation.event.metadata = {
      ...(evaluation.event.metadata ?? {}),
      skillHints: [hintMetadata(bootstrap, "delivery")]
    };
    finalizeSkillHintDeliveryOnHookEvaluation(evaluation, {
      channels: {
        "filesystem-injection": { deliveredSkillIds: [bootstrap.skillId] }
      }
    });
    const firstDelivery = evaluation.event.metadata?.skillHintDelivery;
    expect(firstDelivery).toMatchObject({ deliveredSkillIds: [bootstrap.skillId] });

    // A second, observation-blind finalize (e.g. the generic hook path re-running on a
    // compact-source SessionStart) must not clobber the real record with an all-dropped one.
    finalizeSkillHintDeliveryOnHookEvaluation(evaluation, { channels: {} });
    expect(evaluation.event.metadata?.skillHintDelivery).toEqual(firstDelivery);
    expect(evaluation.event.metadata?.skillHints).toEqual([
      expect.objectContaining({ skillId: bootstrap.skillId })
    ]);
  });

  it("persists the hook identity as metadata without populating the run-event foreign key", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const evaluation = persistPromptWithHints(store, "sess_offer_write_shape", "run_approval_demo");
    const offer = store.snapshot().skillAttributionEvents.find((event) => event.eventKind === "offer")!;
    const upserts: Array<{ row: Record<string, unknown>; options: Record<string, unknown> | undefined }> = [];
    const ctx = {
      client: {
        from: (table: string) => ({
          upsert: async (row: Record<string, unknown>, options?: Record<string, unknown>) => {
            upserts.push({ row: { table, ...row }, options });
            return { error: null };
          }
        })
      },
      resolveScope: async () => ({
        workspaceId: "00000000-0000-4000-8000-000000000001",
        projectId: "00000000-0000-4000-8000-000000000002",
        ownerId: "00000000-0000-4000-8000-000000000003"
      }),
      resolveAlias: (value: string) => value,
      resolveOptionalActorId: async () => undefined,
      resolveSessionId: async () => undefined,
      recordStoreWrite: () => {},
      isMissingTableError: () => false
    } as unknown as SupabaseStoreContext;

    await persistSkillAttributionEvent(ctx, offer);

    expect(upserts).toHaveLength(1);
    expect(upserts[0]?.row).toMatchObject({
      table: "skill_attribution_events",
      source_event_id: null,
      metadata: expect.objectContaining({ hookEventId: evaluation.event.id })
    });
    expect(upserts[0]?.options).toEqual({ onConflict: "id", ignoreDuplicates: true });
  });

  it("resolves the actor and session once per flush for a whole batch of telemetry events", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    persistPromptWithHints(store, "sess_offer_memo_flush");
    const offers = store.snapshot().skillAttributionEvents.filter((event) => event.eventKind === "offer");
    // Guards the fixture: a per-flush memo only means anything for a BATCH of events.
    expect(offers).toHaveLength(2);
    expect(new Set(offers.map((event) => event.sessionId))).toEqual(new Set(["sess_offer_memo_flush"]));

    const durableActorId = "00000000-0000-4000-8000-00000000000a";
    const durableSessionId = "00000000-0000-4000-8000-00000000000b";
    const actorCalls: Array<{ actorId?: string }> = [];
    const sessionCalls: Array<{ actorId: string; sessionId?: string }> = [];
    const upserts: Array<{ table: string; row: Record<string, unknown> }> = [];
    let queuedWriteSequence = 41;
    const ctx = {
      client: {
        from: (table: string) => ({
          upsert: async (row: Record<string, unknown>) => {
            upserts.push({ table, row });
            return { error: null };
          }
        })
      },
      dataset: { receipts: [{ id: "receipt_memo_flush", actorId: scope.actorId }], runs: [] },
      get queuedWriteSequence() {
        return queuedWriteSequence;
      },
      resolveScope: async () => ({
        workspaceId: "00000000-0000-4000-8000-000000000001",
        projectId: "00000000-0000-4000-8000-000000000002",
        ownerId: "00000000-0000-4000-8000-000000000003"
      }),
      resolveAlias: (value: string) => value,
      resolveOptionalActorId: async (record: { actorId?: string }) => {
        actorCalls.push({ actorId: record.actorId });
        return durableActorId;
      },
      resolveSessionId: async (_scope: unknown, actorId: string, sessionId?: string) => {
        sessionCalls.push({ actorId, sessionId });
        return durableSessionId;
      },
      recordStoreWrite: () => {},
      isMissingTableError: () => false
    } as unknown as SupabaseStoreContext;

    const outcomeEvent: SkillOutcomeEvent = {
      id: "skill_outcome_memo_flush",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      scope: "project",
      skillId: bootstrap.skillId,
      outcome: "helped",
      recordedAt: "2026-08-07T00:00:00.000Z",
      sessionId: "sess_offer_memo_flush",
      receiptId: "receipt_memo_flush",
      inferred: false,
      createdAt: "2026-08-07T00:00:00.000Z"
    };

    // Concurrent, because that is the shape a flush actually drains: without promise-level
    // memoization every in-flight write misses the store's own caches and re-resolves.
    await Promise.all([
      ...offers.map((offer) => persistSkillAttributionEvent(ctx, offer)),
      persistSkillOutcomeEvent(ctx, outcomeEvent)
    ]);

    expect(actorCalls).toHaveLength(1);
    expect(actorCalls[0]?.actorId).toBe(scope.actorId);
    expect(sessionCalls).toEqual([{ actorId: durableActorId, sessionId: "sess_offer_memo_flush" }]);
    // Memo hits must write the same durable ids the miss resolved — a shared answer, not a dropped one.
    expect(upserts).toHaveLength(3);
    expect(upserts.map((entry) => entry.row.session_id)).toEqual([durableSessionId, durableSessionId, durableSessionId]);

    // A later flush epoch must not read the earlier batch's answers.
    queuedWriteSequence += 1;
    await persistSkillAttributionEvent(ctx, offers[0]!);
    expect(actorCalls).toHaveLength(2);
    expect(sessionCalls).toHaveLength(2);
  });

  it("keeps the never-throws session fallback on a memo hit", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    persistPromptWithHints(store, "11111111-2222-4333-8444-555555555555");
    const offers = store.snapshot().skillAttributionEvents.filter((event) => event.eventKind === "offer");
    expect(offers).toHaveLength(2);

    let sessionResolutions = 0;
    const upserts: Array<Record<string, unknown>> = [];
    const ctx = {
      client: {
        from: () => ({
          upsert: async (row: Record<string, unknown>) => {
            upserts.push(row);
            return { error: null };
          }
        })
      },
      dataset: { receipts: [], runs: [] },
      queuedWriteSequence: 7,
      resolveScope: async () => ({
        workspaceId: "00000000-0000-4000-8000-000000000001",
        projectId: "00000000-0000-4000-8000-000000000002",
        ownerId: "00000000-0000-4000-8000-000000000003"
      }),
      resolveAlias: (value: string) => value,
      resolveOptionalActorId: async () => "00000000-0000-4000-8000-00000000000a",
      resolveSessionId: async () => {
        sessionResolutions += 1;
        throw new Error("Session materialization could not verify durable workspace/actor/project ownership.");
      },
      recordStoreWrite: () => {},
      isMissingTableError: () => false
    } as unknown as SupabaseStoreContext;

    // Attribution telemetry must never fail a flush: the throw falls back to the raw UUID session
    // ref, and the memoized replay of that answer must carry the fallback, not the rejection.
    for (const offer of offers) await persistSkillAttributionEvent(ctx, offer);

    expect(sessionResolutions).toBe(1);
    expect(upserts).toHaveLength(2);
    expect(upserts.map((row) => row.session_id)).toEqual([
      "11111111-2222-4333-8444-555555555555",
      "11111111-2222-4333-8444-555555555555"
    ]);
  });

  it("dedupes on replay: persisting the same evaluation twice appends no second offer", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const evaluation = persistPromptWithHints(store, "sess_offer_replay");
    persistHookEvaluationOnHostStore({ store, evaluation, ...scope, sessionId: "sess_offer_replay" });

    const offers = store.snapshot().skillAttributionEvents.filter((event) => event.eventKind === "offer");
    expect(offers).toHaveLength(2);
  });

  it("links an accepted hint load to its newest exact offer and rejects a newer cross-actor decoy", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    persistPromptWithHints(store, "sess_offer_load_link");
    const originalOffer = store.snapshot().skillAttributionEvents.find(
      (event) => event.eventKind === "offer" && event.skillId === bootstrap.skillId
    )!;
    const skill = store.snapshot().skills.find((candidate) => candidate.id === bootstrap.skillId)!;
    const newestExactOffer = createSkillOfferAttributionEvent({
      skill,
      sourceKind: "hook_event",
      actorId: scope.actorId,
      surface: scope.surface,
      sessionId: "sess_offer_load_link",
      hookEventId: "hook_newest_exact_offer",
      occurredAt: "2026-07-11T10:00:20.000Z",
      suggestionKey: originalOffer.metadata?.suggestionKey as string
    });
    store.appendSkillAttributionEvent(newestExactOffer);
    store.appendSkillAttributionEvent(createSkillOfferAttributionEvent({
      skill,
      sourceKind: "hook_event",
      actorId: "agent_other",
      surface: scope.surface,
      sessionId: "sess_offer_load_link",
      hookEventId: "hook_cross_actor_decoy",
      occurredAt: "2026-07-11T10:00:30.000Z",
      suggestionKey: originalOffer.metadata?.suggestionKey as string
    }));

    vi.setSystemTime(new Date("2026-07-11T10:01:00.000Z"));
    const stop = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId: "sess_offer_load_link",
      eventName: "Stop",
      task: "wrap",
      loadedSkillNames: [bootstrap.slug]
    });
    persistHookEvaluationOnHostStore({
      store,
      evaluation: stop,
      ...scope,
      sessionId: "sess_offer_load_link"
    });

    const load = store.snapshot().skillAttributionEvents.find(
      (event) => event.eventKind === "load" && event.skillId === bootstrap.skillId
    );
    expect(load?.metadata).toMatchObject({
      hintSuggestionKey: originalOffer.metadata?.suggestionKey,
      offerEventId: newestExactOffer.id
    });
  });

  it("uses hook identity in the replay hash without colliding same-time distinct hooks", () => {
    const skill = createDemoDataset().skills.find((candidate) => candidate.id === bootstrap.skillId)!;
    const create = (hookEventId: string) => createSkillOfferAttributionEvent({
      skill,
      sourceKind: "hook_event",
      actorId: scope.actorId,
      sessionId: "sess_offer_hash",
      hookEventId,
      occurredAt: "2026-07-11T10:00:00.000Z"
    });
    const first = create("00000000-0000-4000-8000-000000000011");
    const replay = create("00000000-0000-4000-8000-000000000011");
    const distinct = create("00000000-0000-4000-8000-000000000012");
    const legacyHashShape = createSkillAttributionEvent({
      workspaceId: skill.workspaceId,
      projectId: skill.projectId,
      scope: skill.scope,
      skillId: skill.id,
      eventKind: "offer",
      evidenceClass: "hook_observed_load",
      sourceKind: "hook_event",
      polarity: "neutral",
      confidence: 1,
      sessionId: "sess_offer_hash",
      sourceEventId: "00000000-0000-4000-8000-000000000011",
      occurredAt: "2026-07-11T10:00:00.000Z"
    });

    expect(replay.sourceHash).toBe(first.sourceHash);
    expect(replay.id).toBe(first.id);
    expect(first.sourceHash).toBe(legacyHashShape.sourceHash);
    expect(distinct.sourceHash).not.toBe(first.sourceHash);
    expect(distinct.id).not.toBe(first.id);
  });

  it("emits nothing for lifecycle events without rendered hints", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const evaluation = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId: "sess_offer_none",
      eventName: "Stop",
      task: "wrap"
    });
    persistHookEvaluationOnHostStore({ store, evaluation, ...scope, sessionId: "sess_offer_none" });
    const offers = store.snapshot().skillAttributionEvents.filter((event) => event.eventKind === "offer");
    expect(offers).toHaveLength(0);
  });

  it("skips hints whose skillId no longer resolves instead of minting orphan rows", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const evaluation = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId: "sess_offer_orphan",
      eventName: "UserPromptSubmit",
      task: "anything"
    });
    evaluation.event.metadata = {
      ...(evaluation.event.metadata ?? {}),
      skillHints: [{ ...hintMetadata(bootstrap, "orphan"), skillId: "skill_gone_missing" }]
    };
    persistHookEvaluationOnHostStore({ store, evaluation, ...scope, sessionId: "sess_offer_orphan" });
    expect(store.snapshot().skillAttributionEvents.filter((event) => event.eventKind === "offer")).toHaveLength(0);
  });

  it("feeds the adoption funnel's ledger arm (offers become the funnel top)", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    persistPromptWithHints(store, "sess_offer_funnel");
    const adoption = computeSkillAdoptionFromDataset(store.snapshot(), {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId
    });
    expect(adoption.funnel.total.offered).toBeGreaterThanOrEqual(2);
    const row = adoption.funnel.byActorSurface.find(
      (item) => item.actorId === scope.actorId && item.surface === scope.surface
    );
    expect(row).toBeDefined();
    expect(row!.offered).toBeGreaterThanOrEqual(2);
  });
});
