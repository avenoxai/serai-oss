import type { SupabaseClient } from "@supabase/supabase-js";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { createSkillForgeObservation } from "../src/skill-forge.js";
import { aggregateSkillForgeObservations } from "../src/skill-forge-aggregation.js";
import {
  mergeRepeatedSkillForgeObservation,
  SKILL_FORGE_OBSERVATION_PROVENANCE_CAP
} from "../src/skill-forge/observation-ingest.js";
import { InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import type { HubDataset, SkillForgeObservation } from "../src/types.js";

const WORKSPACE_ID = "00000000-0000-4000-8000-000000000001";
const PROJECT_ID = "00000000-0000-4000-8000-000000000002";
const OWNER_ID = "00000000-0000-4000-8000-000000000003";
const ACTOR_ID = "00000000-0000-4000-8000-000000000004";

interface UpsertCall {
  table: string;
  row: Record<string, unknown>;
}

// Real SupabaseHubStore against a faked Supabase client: the write path, the enqueue and the
// flush are all genuine, only the network boundary is replaced.
function createStore(seed: HubDataset) {
  const upserts: UpsertCall[] = [];
  const sessions: Record<string, unknown>[] = [];
  const deliveries = new Map<string, { request: string; observationId: string }>();

  function projection(row: Record<string, unknown>): Record<string, unknown> {
    const { version: _version, observed_at: _observedAt, ...canonicalRow } = row;
    const canonical = JSON.stringify(canonicalRow);
    const revision = [...deliveries.values()].filter((delivery) => delivery.observationId === String(row.id)).length;
    return {
      canonical_id: row.id,
      projectionCodec: "postgres-jsonb-text.v1",
      projectionCanonical: canonical,
      projectionDigest: createHash("sha256").update(canonical).digest("hex"),
      projectionOrder: { scheme: "accepted-delivery-cardinality.v1", revision: String(revision) }
    };
  }

  function makeBuilder(table: string) {
    let single = false;
    const equals = new Map<string, unknown>();
    const result = () => {
      if (table === "workspaces") {
        const row = { id: equals.get("id") ?? WORKSPACE_ID, owner_id: OWNER_ID, slug: "demo" };
        return { data: single ? row : [row], error: null };
      }
      if (table === "projects") {
        const row = { id: equals.get("id") ?? PROJECT_ID, workspace_id: equals.get("workspace_id") ?? WORKSPACE_ID, owner_id: OWNER_ID, slug: "serai" };
        return { data: single ? row : [row], error: null };
      }
      if (table === "skill_forge_observations") {
        return {
          data: upserts.filter((call) => call.table === table).map((call) => call.row),
          error: null
        };
      }
      if (table === "skill_forge_observation_projections") {
        const latest = new Map<string, Record<string, unknown>>();
        for (const call of upserts.filter((candidate) => candidate.table === "skill_forge_observations")) {
          latest.set(String(call.row.id), call.row);
        }
        const data = [...latest.values()].map((row) => ({
          id: row.id,
          workspace_id: row.workspace_id,
          project_id: row.project_id,
          created_at: row.created_at,
          projection_envelope: projection(row)
        }));
        return { data: single ? data[0] ?? null : data, error: null };
      }
      if (table === "skill_forge_observation_window_projections") {
        const latest = new Map<string, Record<string, unknown>>();
        for (const call of upserts.filter((candidate) => candidate.table === "skill_forge_observations")) {
          latest.set(String(call.row.id), call.row);
        }
        const data = [...latest.values()].map((row) => {
          const envelope = projection(row);
          const { embedding: _embedding, ...dietRow } = row;
          const order = envelope.projectionOrder as { scheme: string; revision: string };
          return {
            ...dietRow,
            projection_codec: envelope.projectionCodec,
            projection_digest: envelope.projectionDigest,
            projection_order_scheme: order.scheme,
            projection_revision: order.revision
          };
        });
        return { data: single ? data[0] ?? null : data, error: null };
      }
      if (table === "sessions") {
        const matched = sessions.filter((row) => [...equals].every(([column, value]) => row[column] === value));
        return { data: single ? matched[0] ?? null : matched, error: null };
      }
      return { data: single ? null : [], error: null };
    };
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: (column: string, value: unknown) => {
        equals.set(column, value);
        return builder;
      },
      or: () => builder,
      order: () => builder,
      limit: () => builder,
      maybeSingle: () => {
        single = true;
        return builder;
      },
      upsert: (row: Record<string, unknown>) => {
        if (table === "sessions") {
          const index = sessions.findIndex((item) => item.id === row.id);
          if (index >= 0) sessions[index] = row;
          else sessions.push(row);
        }
        upserts.push({ table, row });
        return Promise.resolve({ error: null });
      },
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
        Promise.resolve(result()).then(onFulfilled, onRejected)
    };
    return builder;
  }

  const store = new SupabaseHubStore(seed, {
    url: "http://127.0.0.1:1",
    serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
    client: {
      from: (table: string) => makeBuilder(table),
      rpc: async (name: string, args: { p_request: Record<string, unknown> }) => {
        if (name !== "merge_skill_forge_observation_atomic") return { data: null, error: { code: "PGRST202", message: "function not found" } };
        const request = args.p_request;
        const sourceId = String(request.source_observation_id);
        const deliveryKey = `${request.workspace_id}:${request.actor_id}:${sourceId}`;
        const existingDelivery = deliveries.get(deliveryKey);
        const observationCalls = upserts.filter((call) => call.table === "skill_forge_observations");
        if (existingDelivery) {
          if (existingDelivery.request !== JSON.stringify(request)) return { data: null, error: { code: "23505", message: "source_identity_mismatch" } };
          const row = observationCalls.find((call) => call.row.id === existingDelivery.observationId)!.row;
          return { data: { version: request.version, replayed: true, source_observation_id: sourceId, occurrenceDelta: 0, provenanceDelta: 0, ...projection(row) }, error: null };
        }
        const canonical = observationCalls.find((call) => {
          const row = call.row;
          return row.workspace_id === request.workspace_id && row.actor_id === request.actor_id
            && row.session_id === request.session_id && request.session_id !== null
            && row.event_name === request.event_name && row.workflow_fingerprint === request.workflow_fingerprint
            && (row.correction_hash ?? null) === (request.correction_hash ?? null)
            && (row.project_id ?? null) === (request.project_id ?? null);
        })?.row;
        const row = canonical ?? { ...request, created_at: request.observed_at, source_observation_id: sourceId };
        if (canonical) {
          row.source_receipt_ids = [...new Set([...(canonical.source_receipt_ids as string[]), ...(request.source_receipt_ids as string[])])];
          row.signal_kinds = [...new Set([...(canonical.signal_kinds as string[]), ...(request.signal_kinds as string[])])];
          row.metadata = { ...(canonical.metadata as object), occurrenceCount: Number((canonical.metadata as { occurrenceCount?: number })?.occurrenceCount ?? 1) + 1, lastSeenAt: request.observed_at };
        } else {
          row.metadata = { ...(request.metadata as object), occurrenceCount: 1, lastSeenAt: request.observed_at };
        }
        upserts.push({ table: "skill_forge_observations", row });
        deliveries.set(deliveryKey, { request: JSON.stringify(request), observationId: String(row.id) });
        return { data: { version: request.version, replayed: false, source_observation_id: sourceId, occurrenceDelta: 1, provenanceDelta: 0, ...projection(row) }, error: null };
      }
    } as unknown as SupabaseClient
  });

  return {
    store,
    upsertsFor: (table: string) => upserts.filter((call) => call.table === table)
  };
}

function observation(overrides: Partial<SkillForgeObservation> = {}): SkillForgeObservation {
  return {
    ...createSkillForgeObservation({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      sessionId: "session_observation_replay",
      surface: "codex",
      eventName: "Stop",
      task: "verify observation replay guard",
      summary: "verify observation replay guard",
      signalKinds: ["tool-sequence"],
      sourceReceiptIds: []
    }),
    id: "observation_replay_guard",
    createdAt: "2026-07-27T00:00:00.000Z",
    ...overrides
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-07-27T00:00:00.000Z"));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("appendSkillForgeObservation replay guard", () => {
  it("settles a byte-identical replay and rejects changed meaning without contaminating accepted state", async () => {
    const dataset = createDemoDataset();
    dataset.skillForgeObservations = [];
    const { store, upsertsFor } = createStore(dataset);
    const first = observation();

    store.appendSkillForgeObservation(first);
    await expect(store.flush()).resolves.toBeDefined();
    store.appendSkillForgeObservation({ ...first });
    await expect(store.flush()).resolves.toBeDefined();
    store.appendSkillForgeObservation({ ...first, summary: "changed observation summary" });
    await expect(store.flush()).rejects.toThrow(/source_identity_mismatch/);

    const writes = upsertsFor("skill_forge_observations");
    expect(writes).toHaveLength(1);
    expect(writes[0]?.row.summary).toBe("verify observation replay guard");
    expect(store.snapshot().skillForgeObservations).toEqual([
      expect.objectContaining({ summary: "verify observation replay guard", metadata: expect.objectContaining({ occurrenceCount: 1 }) })
    ]);
  });

  it("keeps append pending until the authoritative replay response arrives", async () => {
    const dataset = createDemoDataset();
    dataset.skillForgeObservations = [];
    const { store } = createStore(dataset);
    const first = observation();

    const stored = store.appendSkillForgeObservation(first);
    const replayed = store.appendSkillForgeObservation({ ...first });

    expect(replayed).toEqual(stored);
    expect(store.snapshot().skillForgeObservations).toHaveLength(0);
    await store.flush();
    expect(store.snapshot().skillForgeObservations).toHaveLength(1);
  });

  // The vector is the reason this guard cannot use a plain deep compare: PostToolUse rows no
  // longer persist one while other event names and legacy rows still carry theirs, so a replay
  // whose embedding differs (or is absent) must still be recognised as semantically identical.
  it("treats a replay as identical even when only the embedding differs", async () => {
    const dataset = createDemoDataset();
    dataset.skillForgeObservations = [];
    const { store, upsertsFor } = createStore(dataset);
    const withVector = observation({
      eventName: "PostToolUse",
      embedding: new Array(1536).fill(0).map((_, i) => (i === 3 ? 1 : 0))
    });

    store.appendSkillForgeObservation(withVector);
    store.appendSkillForgeObservation({ ...withVector, embedding: undefined });
    await store.flush();

    // The local replay is a no-op. The fake transport models the second RPC as a delivery-ledger
    // replay, so it does not add a second canonical-row write.
    expect(upsertsFor("skill_forge_observations")).toHaveLength(1);
  });

  it("persists separate rows for distinct observation ids with different fingerprints", async () => {
    const dataset = createDemoDataset();
    dataset.skillForgeObservations = [];
    const { store, upsertsFor } = createStore(dataset);

    store.appendSkillForgeObservation(observation({ id: "observation_replay_a" }));
    store.appendSkillForgeObservation(observation({
      id: "observation_replay_b",
      workflowFingerprint: "d".repeat(64)
    }));
    await store.flush();

    expect(upsertsFor("skill_forge_observations")).toHaveLength(2);
  });

  // The pre-W0.8 form of this guard was "distinct observation ids persist as separate rows", which
  // W0.8 deliberately supersedes for a same-session repeat. What must NOT be lost is the other
  // half: the guard may only swallow a genuine repeat. Each axis of the dedupe identity gets its
  // own case so a widened predicate cannot quietly start collapsing distinct evidence.
  it.each([
    { axis: "workspace", overrides: { workspaceId: "00000000-0000-4000-8000-00000000000b" } },
    { axis: "project", overrides: { projectId: "00000000-0000-4000-8000-00000000000c" } },
    { axis: "scope", overrides: { scope: "global" as const, projectId: undefined } },
    { axis: "session", overrides: { sessionId: "session_observation_replay_other" } },
    { axis: "actor", overrides: { actorId: "00000000-0000-4000-8000-00000000000a" } },
    { axis: "event name", overrides: { eventName: "PostToolUse" as const } },
    { axis: "correction hash", overrides: { correctionHash: "c".repeat(64) } }
  ])("persists separate rows when only the $axis differs", async ({ overrides }) => {
    const dataset = createDemoDataset();
    dataset.skillForgeObservations = [];
    const { store, upsertsFor } = createStore(dataset);

    store.appendSkillForgeObservation(observation({ id: "observation_axis_a" }));
    store.appendSkillForgeObservation(observation({
      id: "observation_axis_b",
      createdAt: "2026-07-27T00:05:00.000Z",
      ...overrides
    }));
    await store.flush();

    const rows = upsertsFor("skill_forge_observations");
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((call) => call.row.id)).size).toBe(2);
    expect(store.snapshot().skillForgeObservations).toHaveLength(2);
  });
});

describe("skill forge observation correction hashes", () => {
  it("round-trips a computed correction hash through Supabase persistence and refresh", async () => {
    const dataset = createDemoDataset();
    dataset.skillForgeObservations = [];
    const { store, upsertsFor } = createStore(dataset);
    const corrected = createSkillForgeObservation({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      sessionId: "00000000-0000-4000-8000-000000000005",
      surface: "codex",
      eventName: "Stop",
      task: "verify corrected forge observation",
      summary: "verify corrected forge observation",
      correction: "prefer the bounded observation window",
      signalKinds: ["user-correction"]
    });

    store.appendSkillForgeObservation(corrected);
    await store.flush();

    expect(corrected.correctionHash).toBeTruthy();
    expect(upsertsFor("skill_forge_observations").at(-1)?.row.correction_hash)
      .toBe(corrected.correctionHash);

    const refreshed = await store.refresh(
      { workspaceId: WORKSPACE_ID, projectId: PROJECT_ID },
      { sections: ["skillForgeObservationWindow"] }
    );
    expect(refreshed.skillForgeObservations).toContainEqual(
      expect.objectContaining({ correctionHash: corrected.correctionHash })
    );
  });
});

describe("skill forge observation ingest coalescing", () => {
  it.each(["in-memory", "supabase"] as const)(
    "coalesces a same-session duplicate in the %s store without inflating cluster evidence",
    async (backend) => {
      const dataset = createDemoDataset();
      dataset.skillForgeObservations = [];
      const store = backend === "in-memory"
        ? new InMemoryHubStore(dataset)
        : createStore(dataset).store;
      const first = observation({
        id: `observation_${backend}_first`,
        createdAt: "2026-07-27T00:00:00.000Z",
        metadata: { origin: "first" }
      });
      const duplicate = observation({
        id: `observation_${backend}_duplicate`,
        createdAt: "2026-07-27T00:05:00.000Z"
      });

      store.appendSkillForgeObservation(first);
      const before = aggregateSkillForgeObservations({
        dataset: store.snapshot(),
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        minObservationCount: 1,
        minSessionCount: 1
      });
      const returned = store.appendSkillForgeObservation(duplicate);
      if (backend === "supabase") await (store as SupabaseHubStore).flush();
      const after = aggregateSkillForgeObservations({
        dataset: store.snapshot(),
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        minObservationCount: 1,
        minSessionCount: 1
      });

      expect(returned.id).toBe(backend === "in-memory" ? first.id : duplicate.id);
      expect(store.snapshot().skillForgeObservations).toHaveLength(1);
      const acceptedObservation = store.snapshot().skillForgeObservations[0]!;
      expect(acceptedObservation.metadata).toEqual({
        origin: "first",
        occurrenceCount: 2,
        lastSeenAt: duplicate.createdAt
      });
      if (backend === "in-memory") expect(before[0]?.observationCount).toBe(1);
      else expect(before).toHaveLength(0);
      expect(after[0]?.observationCount).toBe(1);
    }
  );

  it("does not coalesce a matching workflow emitted by a different session", () => {
    const dataset = createDemoDataset();
    dataset.skillForgeObservations = [];
    const store = new InMemoryHubStore(dataset);
    const first = observation({ id: "observation_session_a", sessionId: "session_a" });
    const second = observation({
      id: "observation_session_b",
      sessionId: "session_b",
      createdAt: "2026-07-27T00:05:00.000Z"
    });

    store.appendSkillForgeObservation(first);
    store.appendSkillForgeObservation(second);

    const [cluster] = aggregateSkillForgeObservations({
      dataset: store.snapshot(),
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      minObservationCount: 2,
      minSessionCount: 2
    });
    expect(store.snapshot().skillForgeObservations).toHaveLength(2);
    expect(cluster?.observationCount).toBe(2);
    expect(cluster?.sessionCount).toBe(2);
  });

  // The load-bearing consequence of W0.8, stated once so it cannot change by accident: a workflow
  // seen twice in one session and once in another used to clear SKILL_FORGE_CLUSTER_EVIDENCE_FLOOR
  // (3 observations across 2 sessions). Coalescing makes it 2 rows across 2 sessions, which is
  // below the floor — so repetition inside a single session no longer buys a skill on its own.
  it("stops a same-session repeat from clearing the default cluster evidence floor", () => {
    const dataset = createDemoDataset();
    dataset.skillForgeObservations = [];
    const store = new InMemoryHubStore(dataset);

    store.appendSkillForgeObservation(observation({ id: "observation_floor_a1", sessionId: "session_floor_a" }));
    store.appendSkillForgeObservation(observation({
      id: "observation_floor_a2",
      sessionId: "session_floor_a",
      createdAt: "2026-07-27T00:05:00.000Z"
    }));
    store.appendSkillForgeObservation(observation({
      id: "observation_floor_b1",
      sessionId: "session_floor_b",
      createdAt: "2026-07-27T00:10:00.000Z"
    }));

    expect(store.snapshot().skillForgeObservations).toHaveLength(2);
    // Default floors, deliberately: a floor override would let the assertion pass even if the
    // repeat were still counted as a third observation.
    expect(aggregateSkillForgeObservations({
      dataset: store.snapshot(),
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID
    })).toHaveLength(0);
  });

  it("does not coalesce observations whose session provenance is missing", () => {
    const dataset = createDemoDataset();
    dataset.skillForgeObservations = [];
    const store = new InMemoryHubStore(dataset);

    store.appendSkillForgeObservation(observation({
      id: "observation_missing_session_a",
      sessionId: undefined
    }));
    store.appendSkillForgeObservation(observation({
      id: "observation_missing_session_b",
      sessionId: undefined,
      createdAt: "2026-07-27T00:05:00.000Z"
    }));

    expect(store.snapshot().skillForgeObservations).toHaveLength(2);
  });

  it("re-persists the existing Supabase row when a duplicate is coalesced", async () => {
    const dataset = createDemoDataset();
    dataset.skillForgeObservations = [];
    const { store, upsertsFor } = createStore(dataset);
    const first = observation({
      id: "observation_supabase_canonical",
      createdAt: "2026-07-27T00:00:00.000Z"
    });
    const duplicate = observation({
      id: "observation_supabase_coalesced",
      createdAt: "2026-07-27T00:05:00.000Z"
    });

    store.appendSkillForgeObservation(first);
    store.appendSkillForgeObservation(duplicate);
    await store.flush();

    const writes = upsertsFor("skill_forge_observations");
    expect(writes).toHaveLength(2);
    expect(writes[1]?.row.id).toBe(writes[0]?.row.id);
    expect(writes[1]?.row.metadata).toMatchObject({
      occurrenceCount: 2,
      lastSeenAt: duplicate.createdAt
    });
  });

  it("does not inspect a matching observation outside the most recent 200-row lookback", () => {
    const dataset = createDemoDataset();
    const oldest = observation({
      id: "observation_outside_lookback",
      workflowFingerprint: "workflow_outside_lookback",
      createdAt: "2026-07-27T00:00:00.000Z"
    });
    dataset.skillForgeObservations = [
      oldest,
      ...Array.from({ length: 200 }, (_unused, index) => observation({
        id: `observation_recent_${index}`,
        workflowFingerprint: `workflow_recent_${index}`,
        createdAt: new Date(Date.parse("2026-07-27T00:01:00.000Z") + index * 1_000).toISOString()
      }))
    ];
    const store = new InMemoryHubStore(dataset);

    store.appendSkillForgeObservation(observation({
      id: "observation_new_outside_lookback_match",
      workflowFingerprint: oldest.workflowFingerprint,
      sessionId: oldest.sessionId,
      createdAt: "2026-07-27T01:00:00.000Z"
    }));

    expect(store.snapshot().skillForgeObservations).toHaveLength(202);
  });
});

describe("mergeRepeatedSkillForgeObservation provenance bound", () => {
  it("keeps the newest receipt ids at the cap while occurrenceCount stays exact", () => {
    // Unbounded, the union turned row growth into array growth on the same table: N repeats meant
    // an N-element array re-upserted N times, O(N²) write volume on the hook hot path.
    let canonical = observation({ id: "observation_cap_canonical", sourceReceiptIds: ["receipt_0"] });
    const repeats = SKILL_FORGE_OBSERVATION_PROVENANCE_CAP + 20;
    for (let index = 1; index <= repeats; index += 1) {
      canonical = mergeRepeatedSkillForgeObservation(
        canonical,
        observation({ id: `observation_cap_${index}`, sourceReceiptIds: [`receipt_${index}`] })
      );
    }

    expect(canonical.sourceReceiptIds).toHaveLength(SKILL_FORGE_OBSERVATION_PROVENANCE_CAP);
    // Newest kept, oldest dropped — an investigation follows the recent calls.
    expect(canonical.sourceReceiptIds.at(-1)).toBe(`receipt_${repeats}`);
    expect(canonical.sourceReceiptIds).not.toContain("receipt_0");
    // The exact emission total is never truncated, only the older pointers.
    expect(canonical.metadata?.occurrenceCount).toBe(repeats + 1);
  });

  it("never shrinks a canonical row that legitimately carried more than the cap", () => {
    // A Stop/PreCompact emission builds sourceReceiptIds from the UNBOUNDED session receipt list
    // (harness.ts:2712/:2773 over sessionReceiptIds), so a 120-tool-call session mints one row with
    // 121 pointers — and its Stop fingerprint is stable, so a second Stop in that session merges.
    // A flat cap made that first merge DELETE 71 already-durable pointers, with occurrenceCount
    // counting emissions rather than receipts so nothing recorded the loss.
    const durable = Array.from({ length: 121 }, (_unused, index) => `receipt_session_${index}`);
    const canonical = observation({ id: "observation_large_canonical", sourceReceiptIds: durable });

    const merged = mergeRepeatedSkillForgeObservation(
      canonical,
      observation({ id: "observation_large_repeat", sourceReceiptIds: ["receipt_second_stop"] })
    );

    // Anchored at the canonical row's own size, so the merge never collapses it to the flat cap.
    expect(merged.sourceReceiptIds).toHaveLength(durable.length);
    expect(merged.sourceReceiptIds.at(-1)).toBe("receipt_second_stop");
    // Admitting the new pointer at that anchor evicts exactly one, and the eviction is COUNTED —
    // occurrenceCount tracks emissions, not receipts, so it cannot stand in for this.
    expect(merged.sourceReceiptIds).not.toContain("receipt_session_0");
    expect(merged.metadata?.sourceReceiptIdsDropped).toBe(1);

    // Growth stays bounded at that anchor, and the drop count accumulates rather than resetting.
    let grown = merged;
    for (let index = 0; index < 30; index += 1) {
      grown = mergeRepeatedSkillForgeObservation(
        grown,
        observation({ id: `observation_large_growth_${index}`, sourceReceiptIds: [`receipt_growth_${index}`] })
      );
    }
    expect(grown.sourceReceiptIds).toHaveLength(durable.length);
    expect(grown.sourceReceiptIds.at(-1)).toBe("receipt_growth_29");
    expect(grown.metadata?.occurrenceCount).toBe(32);
    expect(grown.metadata?.sourceReceiptIdsDropped).toBe(31);
  });

  it("records no drop counter when nothing was evicted", () => {
    const merged = mergeRepeatedSkillForgeObservation(
      observation({ id: "observation_nodrop_a", sourceReceiptIds: ["receipt_a"] }),
      observation({ id: "observation_nodrop_b", sourceReceiptIds: ["receipt_b"] })
    );

    expect(merged.sourceReceiptIds).toEqual(["receipt_a", "receipt_b"]);
    expect(merged.metadata?.sourceReceiptIdsDropped).toBeUndefined();
  });

  it("leaves an under-cap union whole and de-duplicated", () => {
    const merged = mergeRepeatedSkillForgeObservation(
      observation({ id: "observation_small_a", sourceReceiptIds: ["receipt_a", "receipt_b"] }),
      observation({ id: "observation_small_b", sourceReceiptIds: ["receipt_b", "receipt_c"] })
    );

    expect(merged.sourceReceiptIds).toEqual(["receipt_a", "receipt_b", "receipt_c"]);
  });
});

// W0.8 is an INGEST dedupe. Committed evidence is immutable: a journal that legally holds several
// distinct same-session rows (all of them written before this predicate existed) must boot as those
// rows, or the corpus silently shrinks below the cluster evidence floor on every reload — and the
// backends split, since Supabase hydrates observations through `refresh`, not through this seam.
describe("skill forge observation replay is not an ingest", () => {
  function writeJournal(filePath: string, records: SkillForgeObservation[]): void {
    writeFileSync(
      filePath,
      records.map((record) => `${JSON.stringify({ type: "skill_forge_observation", record })}\n`).join("")
    );
  }

  /** Six committed rows that all satisfy the ingest repeat predicate pairwise inside a session. */
  function cadenceJournal(): SkillForgeObservation[] {
    return ["session_replay_a", "session_replay_b"].flatMap((sessionId, sessionIndex) =>
      Array.from({ length: 3 }, (_unused, index) => observation({
        id: `observation_replay_${sessionIndex}_${index}`,
        sessionId,
        eventName: "PostToolUse",
        createdAt: new Date(Date.parse("2026-07-27T00:00:00.000Z") + (sessionIndex * 3 + index) * 60_000).toISOString()
      }))
    );
  }

  it("boots every committed row and leaves the cluster verdict unchanged", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-forge-observation-replay-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const journal = cadenceJournal();
      writeJournal(filePath, journal);

      const dataset = createDemoDataset();
      dataset.skillForgeObservations = [];
      const replayed = new JsonlHubStore(dataset, filePath);
      const rows = replayed.snapshot().skillForgeObservations;

      // Fails before the replay exemption: six rows collapse to two.
      expect(rows.map((row) => row.id).sort()).toEqual(journal.map((row) => row.id).sort());
      // And the collapse is not cosmetic — it moves the corpus below the evidence floor.
      const [cluster] = aggregateSkillForgeObservations({
        dataset: replayed.snapshot(),
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID
      });
      expect(cluster?.observationCount).toBe(6);
      expect(cluster?.sessionCount).toBe(2);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("projects a repeated id last-wins instead of duplicating it", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-forge-observation-replay-rewrite-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      // A coalescing append journals the CANONICAL row, so the same id legitimately appears twice
      // in a journal: once as the original write, once as the merged rewrite. Replay projects by id,
      // which must keep one row carrying the LAST payload — otherwise a round-trip through the
      // journal would grow the corpus on every boot.
      const original = observation({ id: "observation_rewrite", sessionId: "session_rewrite" });
      const rewritten = {
        ...original,
        summary: "rewritten payload",
        signalKinds: ["receipt-threshold" as const],
        metadata: { occurrenceCount: 2 }
      };
      writeJournal(filePath, [original, rewritten]);

      const dataset = createDemoDataset();
      dataset.skillForgeObservations = [];
      const rows = new JsonlHubStore(dataset, filePath).snapshot().skillForgeObservations;

      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id: "observation_rewrite",
        summary: "rewritten payload",
        signalKinds: ["receipt-threshold"],
        metadata: { occurrenceCount: 2 }
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("still coalesces a NEW duplicate written against a replayed journal", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-forge-observation-replay-write-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const journal = cadenceJournal();
      writeJournal(filePath, journal);

      const dataset = createDemoDataset();
      dataset.skillForgeObservations = [];
      const replayed = new JsonlHubStore(dataset, filePath);
      const returned = replayed.appendSkillForgeObservation(observation({
        id: "observation_replay_new_repeat",
        sessionId: "session_replay_b",
        eventName: "PostToolUse",
        createdAt: "2026-07-27T01:00:00.000Z"
      }));

      // The write path is untouched: the repeat folds into the newest canonical row of that session.
      expect(returned.id).toBe("observation_replay_1_2");
      expect(returned.metadata?.occurrenceCount).toBe(2);
      expect(replayed.snapshot().skillForgeObservations).toHaveLength(journal.length);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

// The hook lane is the dominant producer of this corpus and it hydrates NEITHER observation facet
// (store/hydration.ts; pinned by apps/cli/test/harness-sections.test.ts), so the in-memory window
// is empty there and the coalescing above cannot see the row it should fold into. These cases pin
// the ingest-site fallback: one keyed read against the STORED corpus, on exactly that condition.
describe("skill forge observation ingest coalescing on the unhydrated hook lane", () => {
  const SESSION_ID = "00000000-0000-4000-8000-0000000000f1";

  interface StoredFilter {
    column: string;
    value: unknown;
  }

  /**
   * One faked Supabase database shared by several stores, each with its own EMPTY dataset — the
   * shape of two consecutive `hub hook-event` processes writing into the same table.
   */
  function createSharedBackend() {
    const rows: Record<string, unknown>[] = [];
    const filters: StoredFilter[] = [];
    const requests: Record<string, unknown>[] = [];
    const sessions: Record<string, unknown>[] = [];
    const deliveries = new Map<string, string>();
    /** Fires after each observation upsert — the seam a competing writer would land in. */
    const hooks: { afterObservationUpsert?: (writeCount: number) => void } = {};
    let observationWrites = 0;

    function projection(row: Record<string, unknown>): Record<string, unknown> {
      const { version: _version, observed_at: _observedAt, ...canonicalRow } = row;
      const canonical = JSON.stringify(canonicalRow);
      const revision = [...deliveries.values()].filter((id) => id === String(row.id)).length;
      return {
        canonical_id: row.id,
        projectionCodec: "postgres-jsonb-text.v1",
        projectionCanonical: canonical,
        projectionDigest: createHash("sha256").update(canonical).digest("hex"),
        projectionOrder: { scheme: "accepted-delivery-cardinality.v1", revision: String(revision) }
      };
    }

    function makeBuilder(table: string) {
      let single = false;
      const result = () => {
        if (table === "workspaces") {
          const row = { id: WORKSPACE_ID, owner_id: OWNER_ID, slug: "demo" };
          return { data: single ? row : [row], error: null };
        }
        if (table === "projects") {
          const row = { id: PROJECT_ID, owner_id: OWNER_ID, slug: "serai" };
          return { data: single ? row : [row], error: null };
        }
        if (table === "skill_forge_observations") return { data: [...rows], error: null };
        if (table === "sessions") return { data: single ? sessions[0] ?? null : sessions, error: null };
        return { data: single ? null : [], error: null };
      };
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: (column: string, value: unknown) => {
          if (table === "skill_forge_observations") filters.push({ column, value });
          return builder;
        },
        is: (column: string, value: unknown) => {
          if (table === "skill_forge_observations") filters.push({ column, value });
          return builder;
        },
        or: () => builder,
        order: () => builder,
        limit: () => builder,
        maybeSingle: () => {
          single = true;
          return builder;
        },
        upsert: (row: Record<string, unknown>) => {
          // Only the table under test is journaled. Actor resolution upserts `agent_identities`
          // for a semantic actorId, and those rows must not be mistaken for observations.
          if (table === "sessions") {
            const index = sessions.findIndex((stored) => stored.id === row.id);
            if (index >= 0) sessions[index] = row;
            else sessions.push(row);
            return Promise.resolve({ error: null });
          }
          if (table !== "skill_forge_observations") return Promise.resolve({ error: null });
          const index = rows.findIndex((stored) => stored.id === row.id);
          if (index >= 0) rows[index] = row;
          else rows.push(row);
          observationWrites += 1;
          hooks.afterObservationUpsert?.(observationWrites);
          return Promise.resolve({ error: null });
        },
        then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
          Promise.resolve(result()).then(onFulfilled, onRejected)
      };
      return builder;
    }

    const client = {
      from: (table: string) => makeBuilder(table),
      rpc: async (_name: string, args: { p_request: Record<string, unknown> }) => {
        const request = args.p_request;
        requests.push(request);
        const sourceId = String(request.source_observation_id);
        const deliveryKey = `${request.workspace_id}:${request.actor_id}:${sourceId}`;
        const exact = deliveries.get(deliveryKey);
        if (exact) {
          const row = rows.find((stored) => stored.id === exact)!;
          return { data: { version: request.version, replayed: true, source_observation_id: sourceId, occurrenceDelta: 0, provenanceDelta: 0, ...projection(row) }, error: null };
        }
        const canonical = request.session_id === null ? undefined : rows.find((row) =>
          row.workspace_id === request.workspace_id && row.actor_id === request.actor_id
          && row.session_id === request.session_id && row.event_name === request.event_name
          && row.workflow_fingerprint === request.workflow_fingerprint
          && (row.correction_hash ?? null) === (request.correction_hash ?? null)
          && (row.project_id ?? null) === (request.project_id ?? null));
        const row = canonical ?? { ...request, created_at: request.observed_at, source_observation_id: sourceId };
        if (canonical) {
          row.source_receipt_ids = [...new Set([...(canonical.source_receipt_ids as string[]), ...(request.source_receipt_ids as string[])])];
          row.signal_kinds = [...new Set([...(canonical.signal_kinds as string[]), ...(request.signal_kinds as string[])])];
          row.metadata = { ...(canonical.metadata as object), occurrenceCount: Number((canonical.metadata as { occurrenceCount?: number })?.occurrenceCount ?? 1) + 1, lastSeenAt: request.observed_at };
        } else {
          row.metadata = { ...(request.metadata as object), occurrenceCount: 1, lastSeenAt: request.observed_at };
          rows.push(row);
        }
        observationWrites += 1;
        hooks.afterObservationUpsert?.(observationWrites);
        deliveries.set(deliveryKey, String(row.id));
        return { data: { version: request.version, replayed: false, source_observation_id: sourceId, occurrenceDelta: 1, provenanceDelta: 0, ...projection(row) }, error: null };
      }
    } as unknown as SupabaseClient;
    return {
      rows,
      filters,
      requests,
      hooks,
      // Defaults to an empty corpus, i.e. the facet was never hydrated.
      openStore: (seed: SkillForgeObservation[] = []) => {
        const dataset = createDemoDataset();
        dataset.skillForgeObservations = seed;
        return new SupabaseHubStore(dataset, {
          url: "http://127.0.0.1:1",
          serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
          client
        });
      }
    };
  }

  it("folds a repeat into the stored canonical row instead of inserting a second one", async () => {
    const backend = createSharedBackend();

    const first = backend.openStore();
    first.appendSkillForgeObservation(observation({
      id: "00000000-0000-4000-8000-0000000000a1",
      sessionId: SESSION_ID,
      sourceReceiptIds: ["00000000-0000-4000-8000-0000000000b1"],
      createdAt: "2026-07-27T00:00:00.000Z"
    }));
    await first.flush();
    expect(backend.rows).toHaveLength(1);

    const second = backend.openStore();
    second.appendSkillForgeObservation(observation({
      id: "00000000-0000-4000-8000-0000000000a2",
      sessionId: SESSION_ID,
      sourceReceiptIds: ["00000000-0000-4000-8000-0000000000b2"],
      createdAt: "2026-07-27T00:05:00.000Z"
    }));
    await second.flush();

    // Fails before the ingest-site fallback existed: the second process inserted a second row.
    expect(backend.rows).toHaveLength(1);
    expect(backend.rows[0]?.id).toBe("00000000-0000-4000-8000-0000000000a1");
    expect(backend.rows[0]?.metadata).toMatchObject({
      occurrenceCount: 2,
      lastSeenAt: "2026-07-27T00:05:00.000Z"
    });
    expect(backend.rows[0]?.source_receipt_ids).toEqual([
      "00000000-0000-4000-8000-0000000000b1",
      "00000000-0000-4000-8000-0000000000b2"
    ]);
    expect(backend.rows[0]?.created_at).toBe("2026-07-27T00:00:00.000Z");
  });

  it("sends every scoped identity field to the atomic boundary", async () => {
    const backend = createSharedBackend();
    const store = backend.openStore();

    store.appendSkillForgeObservation(observation({
      id: "00000000-0000-4000-8000-0000000000a3",
      sessionId: SESSION_ID
    }));
    await store.flush();

    expect(backend.requests[0]).toMatchObject({
      workspace_id: WORKSPACE_ID,
      actor_id: ACTOR_ID,
      session_id: SESSION_ID,
      session_ref: SESSION_ID,
      session_ref_kind: "uuid",
      event_name: "Stop",
      project_id: PROJECT_ID,
      correction_hash: null
    });
    expect(backend.requests[0]?.workflow_fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it("inserts a new row when the stored candidate is not the same evidence", async () => {
    const backend = createSharedBackend();

    const first = backend.openStore();
    first.appendSkillForgeObservation(observation({
      id: "00000000-0000-4000-8000-0000000000a4",
      sessionId: SESSION_ID,
      createdAt: "2026-07-27T00:00:00.000Z"
    }));
    await first.flush();

    const second = backend.openStore();
    second.appendSkillForgeObservation(observation({
      id: "00000000-0000-4000-8000-0000000000a5",
      sessionId: SESSION_ID,
      eventName: "PostToolUse",
      createdAt: "2026-07-27T00:05:00.000Z"
    }));
    await second.flush();

    expect(backend.rows).toHaveLength(2);
    expect(backend.rows.map((row) => row.event_name)).toEqual(["Stop", "PostToolUse"]);
  });

  it("folds a repeat emitted under a semantic actor reference", async () => {
    const backend = createSharedBackend();
    // `agent_codex` is the live shape for an un-enrolled surface: the query filters on the RESOLVED
    // uuid, so re-validating the found row against the RAW reference compared a semantic id with a
    // uuid, always mismatched, and silently inserted a duplicate. Two rows before the fix.
    const semanticActor = { actorId: "agent_codex" };

    const first = backend.openStore();
    first.appendSkillForgeObservation(observation({
      ...semanticActor,
      id: "00000000-0000-4000-8000-0000000000c1",
      sessionId: SESSION_ID,
      createdAt: "2026-07-27T00:00:00.000Z"
    }));
    await first.flush();

    const second = backend.openStore();
    second.appendSkillForgeObservation(observation({
      ...semanticActor,
      id: "00000000-0000-4000-8000-0000000000c2",
      sessionId: SESSION_ID,
      createdAt: "2026-07-27T00:05:00.000Z"
    }));
    await second.flush();

    expect(backend.rows).toHaveLength(1);
    expect(backend.rows[0]?.metadata).toMatchObject({ occurrenceCount: 2 });
  });

  it("keeps the canonical row's embedding when a repeat arrives without one", async () => {
    const backend = createSharedBackend();
    // "Stop" persists its vector (PostToolUse is on the write diet), so this row has a stored
    // embedding worth protecting.
    const vector = new Array(1_536).fill(0).map((_, index) => index === 3 ? 1 : 0);

    const first = backend.openStore();
    first.appendSkillForgeObservation(observation({
      id: "00000000-0000-4000-8000-0000000000d1",
      sessionId: SESSION_ID,
      embedding: vector,
      createdAt: "2026-07-27T00:00:00.000Z"
    }));
    await first.flush();
    const persisted = backend.rows[0]?.embedding;
    expect(persisted).toEqual(vector);

    const second = backend.openStore();
    second.appendSkillForgeObservation(observation({
      id: "00000000-0000-4000-8000-0000000000d2",
      sessionId: SESSION_ID,
      embedding: undefined,
      embeddingProvenance: undefined,
      mintInputHash: undefined,
      createdAt: "2026-07-27T00:05:00.000Z"
    }));
    await second.flush();

    // Every other merged field takes the canonical's value; the embedding must not be the one
    // exception, or a transient provider failure drops an indexed vector out of retrieval.
    expect(backend.rows).toHaveLength(1);
    expect(backend.rows[0]?.embedding).toBe(persisted);
  });

  it("atomically retains both original receipt sets without a client verify loop", async () => {
    const backend = createSharedBackend();
    const canonicalId = "00000000-0000-4000-8000-0000000000e1";
    const ownReceipt = "00000000-0000-4000-8000-0000000000e8";

    const first = backend.openStore();
    first.appendSkillForgeObservation(observation({
      id: canonicalId,
      sessionId: SESSION_ID,
      sourceReceiptIds: ["00000000-0000-4000-8000-0000000000e7"],
      createdAt: "2026-07-27T00:00:00.000Z"
    }));
    await first.flush();

    const second = backend.openStore();
    second.appendSkillForgeObservation(observation({
      id: "00000000-0000-4000-8000-0000000000e2",
      sessionId: SESSION_ID,
      sourceReceiptIds: [ownReceipt],
      createdAt: "2026-07-27T00:05:00.000Z"
    }));
    await second.flush();

    expect(backend.rows).toHaveLength(1);
    expect(backend.rows[0]?.source_receipt_ids).toEqual(expect.arrayContaining([
      "00000000-0000-4000-8000-0000000000e7",
      ownReceipt
    ]));
    expect(backend.rows[0]?.metadata).toMatchObject({ occurrenceCount: 2 });
  });

  it("inserts rather than merging when the stored candidate belongs to another tenant", async () => {
    const backend = createSharedBackend();
    const foreignWorkspace = "00000000-0000-4000-8000-0000000000ff";
    // The SQL predicates pin workspace/project, so a row from another tenant should be unreachable.
    // The re-check is the second line of that defence, and it only discriminates because its
    // comparison side is built from the RESOLVED refs: spreading the row's own scope over the
    // incoming compares each value with itself and passes unconditionally, merging this emission
    // into a foreign workspace's row. Seed exactly that row past the (recording-only) fake filters.
    backend.rows.push({
      id: "00000000-0000-4000-8000-0000000000f9",
      workspace_id: foreignWorkspace,
      project_id: PROJECT_ID,
      scope: "project",
      owner_id: OWNER_ID,
      actor_id: ACTOR_ID,
      session_id: SESSION_ID,
      surface: "codex",
      event_name: "Stop",
      workflow_fingerprint: observation().workflowFingerprint,
      correction_hash: null,
      summary: "foreign tenant row",
      signal_kinds: ["tool-sequence"],
      source_receipt_ids: [],
      created_at: "2026-07-27T00:00:00.000Z",
      metadata: {}
    });

    const store = backend.openStore();
    store.appendSkillForgeObservation(observation({
      id: "00000000-0000-4000-8000-0000000000fa",
      sessionId: SESSION_ID,
      createdAt: "2026-07-27T00:05:00.000Z"
    }));
    await store.flush();

    expect(backend.rows).toHaveLength(2);
    expect(backend.rows.map((row) => row.workspace_id)).toEqual([foreignWorkspace, WORKSPACE_ID]);
    // The foreign row is untouched — not merged into, not occurrence-bumped.
    expect(backend.rows[0]?.metadata).toEqual({});
  });

  it("never consults the stored corpus once the facet is hydrated", async () => {
    const backend = createSharedBackend();
    // A hydrated corpus is the condition the in-memory lookback was written for; paying for a
    // keyed read on top of it would put an extra query on every governed write path.
    const store = backend.openStore([observation({
      id: "00000000-0000-4000-8000-0000000000a6",
      sessionId: SESSION_ID,
      workflowFingerprint: "workflow_unrelated"
    })]);

    store.appendSkillForgeObservation(observation({
      id: "00000000-0000-4000-8000-0000000000a7",
      sessionId: SESSION_ID,
      createdAt: "2026-07-27T00:05:00.000Z"
    }));
    await store.flush();

    expect(backend.filters).toHaveLength(0);
    expect(backend.rows).toHaveLength(1);
  });
});
