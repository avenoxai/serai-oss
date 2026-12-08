import type { SupabaseClient } from "@supabase/supabase-js";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { createSkillForgeObservation } from "../src/skill-forge.js";
import { defaultSkillForgeEmbeddingProvider } from "../src/skill-forge/embeddings.js";
import {
  SKILL_FORGE_OBSERVATION_DIET_COLUMNS,
  mapSkillForgeObservationRow
} from "../src/supabase/repositories/skills.js";
import type { DbRecord } from "../src/supabase/row-mappers.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import type { SkillForgeObservation } from "../src/types.js";

const WORKSPACE_ID = "00000000-0000-4000-8000-000000000056";
const PROJECT_ID = "00000000-0000-4000-8000-000000000156";
const OWNER_ID = "00000000-0000-4000-8000-000000000256";
const ACTOR_ID = "00000000-0000-4000-8000-000000000356";

interface ObservationClientRecorder {
  client: SupabaseClient;
  attempts: DbRecord[];
  persisted: DbRecord[];
}

function createObservationClient(atomicRpcAvailable: boolean): ObservationClientRecorder {
  const attempts: DbRecord[] = [];
  const persisted: DbRecord[] = [];

  function makeBuilder(table: string): Record<string, unknown> {
    let single = false;
    const result = () => {
      if (table === "workspaces") {
        const row = { id: WORKSPACE_ID, owner_id: OWNER_ID, slug: "provenance-test" };
        return { data: single ? row : [row], error: null };
      }
      if (table === "projects") {
        const row = { id: PROJECT_ID, owner_id: OWNER_ID, slug: "provenance-test" };
        return { data: single ? row : [row], error: null };
      }
      return { data: single ? null : [], error: null };
    };
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: () => builder,
      or: () => builder,
      order: () => builder,
      limit: () => builder,
      maybeSingle: () => {
        single = true;
        return builder;
      },
      upsert: (row: DbRecord) => {
        if (table === "skill_forge_observations") {
          const attempted = { ...row };
          attempts.push(attempted);
          if (!atomicRpcAvailable && "embedding_provenance" in row) {
            return Promise.resolve({
              data: null,
              error: {
                code: "PGRST204",
                message: "Could not find the 'embedding_provenance' column of 'skill_forge_observations' in the schema cache"
              }
            });
          }
          persisted.push(attempted);
        }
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
        const row = { ...args.p_request };
        attempts.push(row);
        if (!atomicRpcAvailable) {
          return { data: null, error: { code: "PGRST202", message: `Could not find the function public.${name} in the schema cache` } };
        }
        persisted.push(row);
        const { version: _version, observed_at: observedAt, ...canonicalRow } = row;
        const canonical = JSON.stringify({ ...canonicalRow, created_at: observedAt });
        return {
          data: {
            canonical_id: row.id,
            version: row.version,
            replayed: false,
            source_observation_id: row.source_observation_id,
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
    attempts,
    persisted
  };
}

function createStore(client: SupabaseClient): SupabaseHubStore {
  const dataset = createDemoDataset();
  dataset.skillForgeObservations = [];
  return new SupabaseHubStore(dataset, {
    url: "http://127.0.0.1:1",
    serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
    client
  });
}

function mintedObservation(): { observation: SkillForgeObservation; mintInput: string } {
  let mintInput: string | undefined;
  const observation = createSkillForgeObservation({
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    surface: "codex",
    eventName: "Stop",
    task: "ship observation provenance",
    toolName: "hub_skill_forge",
    summary: "forge provenance evidence",
    correction: "record mint identity",
    embeddingProvider: {
      name: "observation-provenance-test",
      model: "test/embedding-model-v3",
      inputVersion: "observation-mint-v2",
      // Deliberately stale: provenance must record the vector actually returned by embedText.
      dimensions: 12,
      embedText(value) {
        mintInput = value;
        return defaultSkillForgeEmbeddingProvider.embedText(value);
      }
    }
  });
  if (mintInput === undefined) throw new Error("Observation embedding provider was not called.");
  return { observation, mintInput };
}

describe("skill forge observation embedding provenance", () => {
  it("hydrates provenance and mint identity through one mapper for lean and full rows", () => {
    const provenance = {
      provider: "observation-provenance-test",
      model: "test/embedding-model-v3",
      inputVersion: "observation-mint-v2",
      dims: 3
    };
    const mintInputHash = "f".repeat(64);
    const fullRow: DbRecord = {
      id: "observation_hydration_provenance",
      workspace_id: WORKSPACE_ID,
      project_id: PROJECT_ID,
      owner_id: OWNER_ID,
      scope: "project",
      actor_id: ACTOR_ID,
      session_id: "00000000-0000-4000-8000-000000000005",
      surface: "codex",
      event_name: "Stop",
      workflow_fingerprint: "hydration-provenance",
      correction_hash: "correction-hash",
      summary: "hydrate the provenance projection",
      signal_kinds: ["repeated-workflow"],
      source_receipt_ids: [],
      embedding: [0.1, 0.2, 0.3],
      embedding_provenance: provenance,
      mint_input_hash: mintInputHash,
      metadata: { source: "regression" },
      created_at: "2026-08-29T16:00:00.000Z"
    };
    const leanColumns = SKILL_FORGE_OBSERVATION_DIET_COLUMNS.split(",");
    const leanRow = Object.fromEntries(
      leanColumns.flatMap((column) => Object.hasOwn(fullRow, column) ? [[column, fullRow[column]]] : [])
    );

    expect(leanColumns).toEqual(expect.arrayContaining(["embedding_provenance", "mint_input_hash"]));
    for (const hydrated of [mapSkillForgeObservationRow(fullRow), mapSkillForgeObservationRow(leanRow)]) {
      expect(hydrated.embeddingProvenance).toEqual(provenance);
      expect(hydrated.mintInputHash).toBe(mintInputHash);
    }
  });

  it("writes truthful provenance and the exact mint-input hash when the columns exist", async () => {
    const recorder = createObservationClient(true);
    const store = createStore(recorder.client);
    const { observation, mintInput } = mintedObservation();

    store.appendSkillForgeObservation(observation);
    await store.flush();

    expect(recorder.attempts).toHaveLength(1);
    expect(recorder.persisted).toHaveLength(1);
    const row = recorder.persisted[0];
    expect(row?.embedding_provenance).toEqual({
      provider: "observation-provenance-test",
      model: "test/embedding-model-v3",
      inputVersion: "observation-mint-v2",
      dims: observation.embedding?.length
    });
    expect(row?.mint_input_hash).toBe(createHash("sha256").update(mintInput).digest("hex"));
    expect(row?.embedding).toEqual(observation.embedding);
  });

  it("refuses without a migration instead of falling back to a partial direct write", async () => {
    const recorder = createObservationClient(false);
    const store = createStore(recorder.client);
    const { observation } = mintedObservation();

    store.appendSkillForgeObservation(observation);
    await expect(store.flush()).rejects.toMatchObject({ name: "RetryableOutboxError" });

    expect(recorder.attempts).toHaveLength(1);
    expect(recorder.persisted).toHaveLength(0);
    expect(recorder.attempts[0]).toHaveProperty("embedding_provenance");
    expect(recorder.attempts[0]).toHaveProperty("mint_input_hash");
  });

  it("produces the same hash for identical embedded text", () => {
    const first = mintedObservation();
    const second = mintedObservation();

    expect(first.mintInput).toBe(second.mintInput);
    expect(first.observation.mintInputHash).toBe(second.observation.mintInputHash);
    expect(first.observation.mintInputHash)
      .toBe(createHash("sha256").update(first.mintInput).digest("hex"));
  });
});
