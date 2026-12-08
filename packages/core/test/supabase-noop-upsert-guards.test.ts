import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import type { HubActor, HubDataset, SkillCandidate, SkillUsageRecord } from "../src/types.js";

const WORKSPACE_ID = "00000000-0000-4000-8000-000000000001";
const PROJECT_ID = "00000000-0000-4000-8000-000000000002";
const OWNER_ID = "00000000-0000-4000-8000-000000000003";
const OBSERVED_ACTOR_REFERENCE = "agent_noop_guard_observed";

type UpsertCall = {
  table: string;
  row: Record<string, unknown> | Record<string, unknown>[];
  onConflict?: string;
  ignoreDuplicates?: boolean;
};

function createStore(seed: HubDataset = createDemoDataset()) {
  const upserts: UpsertCall[] = [];
  const rpcs: Array<{ name: string; args: Record<string, unknown> }> = [];

  function makeBuilder(table: string) {
    let single = false;
    const result = () => {
      if (table === "workspaces") {
        return { data: { id: WORKSPACE_ID, owner_id: OWNER_ID, slug: "demo" }, error: null };
      }
      if (table === "projects") {
        return { data: { id: PROJECT_ID, owner_id: OWNER_ID, slug: "serai" }, error: null };
      }
      return { data: single ? null : [], error: null };
    };
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: () => builder,
      is: () => builder,
      not: () => builder,
      order: () => builder,
      limit: () => builder,
      maybeSingle: () => {
        single = true;
        return builder;
      },
      upsert: (
        row: Record<string, unknown> | Record<string, unknown>[],
        options?: { onConflict?: string; ignoreDuplicates?: boolean }
      ) => {
        upserts.push({
          table,
          row,
          onConflict: options?.onConflict,
          ignoreDuplicates: options?.ignoreDuplicates
        });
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
      rpc: async (name: string, args: Record<string, unknown>) => {
        rpcs.push({ name, args });
        return { data: null, error: null };
      }
    } as unknown as SupabaseClient
  });

  return {
    store,
    rpcs,
    upsertsFor: (table: string) => upserts.filter((call) => call.table === table)
  };
}

function firstSkillUsage(store: SupabaseHubStore): SkillUsageRecord {
  const record = store.snapshot().skillUsage[0];
  if (!record) throw new Error("Demo dataset is missing skill usage fixtures.");
  return record;
}

function firstActor(store: SupabaseHubStore): HubActor {
  const actor = store.snapshot().actors[0];
  if (!actor) throw new Error("Demo dataset is missing actor fixtures.");
  return actor;
}

function candidateSkill(store: SupabaseHubStore): SkillCandidate {
  const skill = store.snapshot().skills.find((item) => item.id === "skill_candidate_skeleton");
  if (!skill) throw new Error("Demo dataset is missing the skill candidate fixture.");
  return skill;
}

describe("Supabase no-op append persistence guards", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-04T00:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("skips skill_usage_records upsert for byte-identical skill usage re-append", async () => {
    const { store, upsertsFor } = createStore();

    store.appendSkillUsage(firstSkillUsage(store));
    await store.flush();

    expect(upsertsFor("skill_usage_records")).toHaveLength(0);
  });

  it("persists forced same-reference skill usage re-append for in-place outcome updates", async () => {
    const { store, upsertsFor } = createStore();
    const existing = firstSkillUsage(store);
    existing.outcomes = { helped: 0, neutral: 1, misled: 0, stale: 0 };
    existing.lastOutcomeAt = "2026-07-04T00:00:00.000Z";
    existing.updatedAt = "2026-07-04T00:00:00.000Z";

    store.appendSkillUsage(existing, { forcePersist: true });
    await store.flush();

    const writes = upsertsFor("skill_usage_records");
    expect(writes).toHaveLength(1);
    expect(writes[0]?.row).toMatchObject({
      outcomes: existing.outcomes,
      last_outcome_at: "2026-07-04T00:00:00.000Z"
    });
    expect(writes[0]?.onConflict).toBe("workspace_id,skill_id");
  });

  it("persists changed and new skill usage records", async () => {
    const { store, upsertsFor } = createStore();
    const existing = firstSkillUsage(store);

    store.appendSkillUsage({ ...existing, useCount: existing.useCount + 1 });
    store.appendSkillUsage({
      ...existing,
      id: "usage_noop_guard_new",
      skillId: "skill_noop_guard_new",
      name: "noop-guard-new"
    });
    await store.flush();

    const writes = upsertsFor("skill_usage_records");
    expect(writes).toHaveLength(2);
    expect(writes[0]?.row).toMatchObject({ use_count: existing.useCount + 1 });
    expect(writes[0]?.onConflict).toBe("workspace_id,skill_id");
    expect(writes[1]?.row).toMatchObject({ name: "noop-guard-new" });
  });

  it("skips identity persistence for byte-identical actor re-append", async () => {
    const { store, upsertsFor, rpcs } = createStore();

    store.appendActor(firstActor(store));
    await store.flush();

    expect(upsertsFor("agent_identities")).toHaveLength(0);
    expect(rpcs).toHaveLength(0);
  });

  it("persists changed actor display fields through the self-edit RPC", async () => {
    const { store, upsertsFor, rpcs } = createStore();
    const actor = firstActor(store);

    store.appendActor({ ...actor, displayName: `${actor.displayName} Updated` });
    expect((await store.flush()).writtenTables).toContain("agent_identities");

    expect(upsertsFor("agent_identities")).toHaveLength(0);
    expect(rpcs).toEqual([{
      name: "agent_identity_self_edit",
      args: { p_actor_id: expect.any(String), p_label: actor.label, p_display_name: `${actor.displayName} Updated` }
    }]);
  });

  it("caches observed actor aliases after the first materialization", async () => {
    const { store, upsertsFor } = createStore();
    const base = candidateSkill(store);

    store.appendSkillCandidate({
      ...base,
      id: "skill_noop_guard_observed_a",
      name: "noop-guard-observed-a",
      actorId: OBSERVED_ACTOR_REFERENCE
    });
    store.appendSkillCandidate({
      ...base,
      id: "skill_noop_guard_observed_b",
      name: "noop-guard-observed-b",
      actorId: OBSERVED_ACTOR_REFERENCE
    });
    await store.flush();

    expect(upsertsFor("skill_candidates")).toHaveLength(2);
    const identityWrites = upsertsFor("agent_identities");
    expect(identityWrites).toHaveLength(1);
    expect(identityWrites[0]?.row).toMatchObject({
      external_subject: OBSERVED_ACTOR_REFERENCE,
      metadata: expect.objectContaining({ observedReference: OBSERVED_ACTOR_REFERENCE })
    });
  });
});
