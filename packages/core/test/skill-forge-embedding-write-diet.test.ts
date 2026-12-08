import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { persistsSkillForgeObservationEmbedding } from "../src/supabase/repositories/skills.js";
import type { DbRecord } from "../src/supabase/row-mappers.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import type { SkillForgeObservation, SkillForgeObservationEventName } from "../src/types.js";

// `skill_forge_observations.embedding` was 374 MB of a 554 MB table — 6,148 B/row of 1536-dim
// vector carrying 3 non-zero floats, with no ivfflat index and no SQL reader — and the table
// accounted for 48.7% of all database execution time because the full-history hydration walk drags
// the column. These tests pin the write diet: PostToolUse (93.5% of the corpus) no longer persists
// its vector, every other event still does, and the observation object keeps its embedding either
// way so write-time consumers are untouched.

interface RecordedUpsert {
  table: string;
  row: DbRecord;
}

function makeUpsertRecorder(): { client: SupabaseClient; upserts: RecordedUpsert[] } {
  const upserts: RecordedUpsert[] = [];

  function makeBuilder(table: string): Record<string, unknown> {
    const result = () => ({ data: [], error: null });
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: () => builder,
      in: () => builder,
      or: () => builder,
      order: () => builder,
      limit: () => builder,
      range: () => builder,
      abortSignal: () => builder,
      maybeSingle: () => builder,
      single: () => builder,
      insert: (row: DbRecord) => {
        upserts.push({ table, row: { ...row } });
        return Promise.resolve({ data: row, error: null });
      },
      upsert: (row: DbRecord) => {
        upserts.push({ table, row: { ...row } });
        return Promise.resolve({ data: row, error: null });
      },
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
        Promise.resolve(result()).then(onFulfilled, onRejected)
    };
    return builder;
  }

  return {
    client: {
      from: (table: string) => makeBuilder(table),
      rpc: async (name: string, args: { p_request: DbRecord }) => {
        const request = { ...args.p_request };
        upserts.push({ table: name, row: request });
        const { version: _version, observed_at: observedAt, ...row } = request;
        const canonical = JSON.stringify({ ...row, created_at: observedAt });
        return {
          data: {
            version: request.version,
            replayed: false,
            source_observation_id: request.source_observation_id,
            canonical_id: request.id,
            occurrenceDelta: 1,
            provenanceDelta: 0,
            projectionCodec: "postgres-jsonb-text.v1",
            projectionCanonical: canonical,
            projectionDigest: createHash("sha256").update(canonical).digest("hex"),
            projectionOrder: { scheme: "accepted-delivery-cardinality.v1", revision: "1" }
          },
          error: null
        };
      }
    } as unknown as SupabaseClient,
    upserts
  };
}

function createStore(client: SupabaseClient): SupabaseHubStore {
  return new SupabaseHubStore(createDemoDataset(), {
    url: "http://127.0.0.1:1",
    serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
    client
  });
}

/**
 * A real demo observation, retargeted to one event name. Keeps every other field authentic.
 *
 * The source observation id is retargeted alongside the event so each case is a genuinely new
 * delivery. Session provenance is omitted because this test isolates the atomic request's write
 * diet; durable session binding and co-flush order have their own contract suite.
 */
function observationForEvent(eventName: SkillForgeObservationEventName): SkillForgeObservation {
  const base = createDemoDataset().skillForgeObservations[0];
  if (!base) throw new Error("Demo dataset is missing skill forge observations.");
  return {
    ...base,
    id: `obs-${eventName}`,
    sourceObservationId: `obs-${eventName}`,
    sessionId: undefined,
    eventName,
    workflowFingerprint: "a".repeat(64),
    sourceReceiptIds: [],
    embedding: Array.from({ length: 1_536 }, (_, index) => index === 0 ? 1 : 0),
    embeddingProvenance: { provider: "fixture", model: "fixture", inputVersion: "fixture", dims: 1_536 },
    mintInputHash: "b".repeat(64)
  };
}

async function persistedRowFor(eventName: SkillForgeObservationEventName): Promise<DbRecord> {
  const { client, upserts } = makeUpsertRecorder();
  const store = createStore(client);
  store.appendSkillForgeObservation(observationForEvent(eventName));
  await store.flush();
  const row = upserts.find((entry) => entry.table === "merge_skill_forge_observation_atomic")?.row;
  if (!row) throw new Error(`No atomic observation RPC request recorded for ${eventName}.`);
  return row;
}

describe("persistsSkillForgeObservationEmbedding", () => {
  // Exhaustive over SkillForgeObservationEventName. If a fifth event name is added, this matrix
  // must be extended deliberately rather than silently inheriting the persist-by-default branch.
  it.each([
    { eventName: "PostToolUse" as const, persists: false },
    { eventName: "UserPromptSubmit" as const, persists: true },
    { eventName: "Stop" as const, persists: true },
    { eventName: "PreCompact" as const, persists: true }
  ])("returns $persists for $eventName", ({ eventName, persists }) => {
    expect(persistsSkillForgeObservationEmbedding(eventName)).toBe(persists);
  });
});

describe("skill_forge_observations embedding write diet", () => {
  it("does not persist an embedding for PostToolUse", async () => {
    const row = await persistedRowFor("PostToolUse");
    expect(row.embedding).toBeNull();
  });

  it.each(["UserPromptSubmit", "Stop", "PreCompact"] as const)(
    "still persists an embedding for %s",
    async (eventName) => {
      const row = await persistedRowFor(eventName);
      expect(row.embedding).toBeInstanceOf(Array);
      expect(row.embedding).toHaveLength(1_536);
    }
  );

  it("skips the WRITE, not the compute — the observation still carries its vector", async () => {
    // Load-bearing: `createSkillForgeObservation` mints the embedding and write-time dedup may
    // consume it in memory. Dropping the persisted copy must not empty the domain object.
    const { client } = makeUpsertRecorder();
    const store = createStore(client);
    const returned = store.appendSkillForgeObservation(observationForEvent("PostToolUse"));
    await store.flush();
    expect(returned.embedding?.length ?? 0).toBeGreaterThan(0);
  });

  it("narrows only the embedding — the rest of the row is unchanged", async () => {
    // Guards against an over-broad edit: a diet that also dropped summary or workflow_fingerprint
    // would break clustering outright, since the read-side fallback embeds `summary`.
    const row = await persistedRowFor("PostToolUse");
    expect(row.embedding).toBeNull();
    expect(row.event_name).toBe("PostToolUse");
    expect(typeof row.summary).toBe("string");
    expect(String(row.summary).length).toBeGreaterThan(0);
    expect(typeof row.workflow_fingerprint).toBe("string");
    expect(row.observed_at).toBeTruthy();
  });
});
