import { createHash, randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { evaluateHookEvent } from "../src/harness.js";
import { persistHookEvaluationOnHostStore } from "../src/host-integration.js";
import { InMemoryHubStore } from "../src/store.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import type { HubStore } from "../src/store/contract.js";

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};

function persistSessionStartStopCycle(store: HubStore, sessionId: string): string {
  persistFreshSessionStart(store, sessionId);

  return persistObservationEvent(store, sessionId, "Stop");
}

function persistFreshSessionStart(store: HubStore, sessionId: string): void {
  const sessionStart = evaluateHookEvent(store.snapshot(), {
    ...scope,
    sessionId,
    eventName: "SessionStart",
    task: "prove the Forge observation session co-flush"
  });
  persistHookEvaluationOnHostStore({ store, evaluation: sessionStart, ...scope, sessionId });
}

function persistObservationEvent(
  store: HubStore,
  sessionId: string,
  eventName: "UserPromptSubmit" | "PostToolUse" | "Stop" | "PreCompact"
): string {
  const evaluation = evaluateHookEvent(store.snapshot(), {
    ...scope,
    sessionId,
    eventName,
    task: "prove the Forge observation session co-flush",
    ...(eventName === "PostToolUse"
      ? { toolName: "hub_get_context_frame", toolInput: {}, toolOutput: { ok: true } }
      : {})
  });
  expect(evaluation.skillForgeObservation, `${eventName} should mint the FK child under test`).toBeDefined();
  persistHookEvaluationOnHostStore({ store, evaluation, ...scope, sessionId });
  return evaluation.skillForgeObservation!.id;
}

interface CapturedWrite {
  table: string;
  row: Record<string, unknown>;
}

function fkEnforcingClient(): { client: SupabaseClient; writes: CapturedWrite[] } {
  const ids = {
    workspace: "11111111-1111-4111-8111-111111111111",
    project: "22222222-2222-4222-8222-222222222222",
    actor: "33333333-3333-4333-8333-333333333333",
    owner: "44444444-4444-4444-8444-444444444444"
  } as const;
  const sessions = new Map<string, Record<string, unknown>>();
  const writes: CapturedWrite[] = [];

  function makeBuilder(table: string): Record<string, unknown> {
    const filters = new Map<string, unknown>();
    let writeRow: Record<string, unknown> | undefined;
    let writeError: { message: string; code?: string } | null = null;
    let wantsSingle = false;
    let proxy: Record<string, unknown>;

    const recordWrite = (row: Record<string, unknown>) => {
      writeRow = { ...row };
      writes.push({ table, row: writeRow });
      if (table === "sessions") {
        sessions.set(String(row.id), writeRow);
      }
      if (
        table === "skill_forge_observations" &&
        row.session_id !== null &&
        !sessions.has(String(row.session_id))
      ) {
        writeError = {
          code: "23503",
          message: "skill_forge_observations_session_id_fkey"
        };
      }
      return proxy;
    };

    const selectedValue = () => {
      if (writeRow) return wantsSingle ? writeRow : [writeRow];
      if (table === "workspaces") {
        return { id: ids.workspace, owner_id: ids.owner, slug: "northwind" };
      }
      if (table === "projects") {
        return { id: ids.project, owner_id: ids.owner, slug: "serai" };
      }
      if (table === "agent_identities") {
        return { id: ids.actor };
      }
      if (table === "sessions") {
        const row = sessions.get(String(filters.get("id") ?? ""));
        return row ?? null;
      }
      return wantsSingle ? null : [];
    };

    const builder: Record<string, unknown> = {
      select: () => proxy,
      eq: (column: string, value: unknown) => {
        filters.set(column, value);
        return proxy;
      },
      maybeSingle: () => {
        wantsSingle = true;
        return proxy;
      },
      single: () => {
        wantsSingle = true;
        return proxy;
      },
      upsert: (row: Record<string, unknown>) => recordWrite(row),
      insert: (row: Record<string, unknown>) => recordWrite(row),
      update: (row: Record<string, unknown>) => recordWrite(row),
      delete: () => proxy,
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
        Promise.resolve({ data: selectedValue(), error: writeError }).then(onFulfilled, onRejected)
    };
    proxy = new Proxy(builder, {
      get(target, property, receiver) {
        if (property in target) return Reflect.get(target, property, receiver);
        return () => proxy;
      }
    });
    return proxy;
  }

  return {
    client: {
      from: (table: string) => makeBuilder(table),
      rpc: async (name: string, args: { p_request: Record<string, unknown> }) => {
        const request = { ...args.p_request };
        writes.push({ table: name, row: request });
        if (request.session_id !== null && !sessions.has(String(request.session_id))) {
          return { data: null, error: { code: "23503", message: "skill_forge_observations_session_id_fkey" } };
        }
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
    writes
  };
}

describe("skill_forge_observations session co-flush", () => {
  it("keeps a fresh session id on the observation through an in-memory SessionStart + Stop cycle", () => {
    const sessionId = randomUUID();
    const store = new InMemoryHubStore(createDemoDataset());
    const observationId = persistSessionStartStopCycle(store, sessionId);

    expect(store.snapshot().skillForgeObservations.find((row) => row.id === observationId)).toMatchObject({
      sessionId,
      eventName: "Stop"
    });
  });

  it.each(["UserPromptSubmit", "PostToolUse", "Stop", "PreCompact"] as const)(
    "materializes the fresh sessions parent before the %s observation in one Supabase flush",
    async (eventName) => {
      const sessionId = randomUUID();
      const { client, writes } = fkEnforcingClient();
      const store = new SupabaseHubStore(createDemoDataset(), {
        url: "http://127.0.0.1:1",
        serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
        client
      });
      persistFreshSessionStart(store, sessionId);
      const observationId = persistObservationEvent(store, sessionId, eventName);

      await expect(store.flush()).resolves.toBeDefined();

      const sessionWriteIndex = writes.findIndex((entry) =>
        entry.table === "sessions" && entry.row.id === sessionId
      );
      const observationWriteIndex = writes.findIndex((entry) =>
        entry.table === "merge_skill_forge_observation_atomic" && entry.row.source_observation_id === observationId
      );
      expect(sessionWriteIndex).toBeGreaterThanOrEqual(0);
      expect(observationWriteIndex).toBeGreaterThan(sessionWriteIndex);
      expect(writes[observationWriteIndex]?.row.session_id).toBe(sessionId);
    }
  );
});
