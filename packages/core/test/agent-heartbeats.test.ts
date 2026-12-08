import type { SupabaseClient } from "@supabase/supabase-js";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEmptyDataset, InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import { hydrationSectionsForMcpTool } from "../src/store/hydration.js";
import {
  persistAgentHeartbeat,
  refreshSectionsForSupabaseTable,
  SupabaseHubStore,
  SUPABASE_REFRESH_SECTIONS_BY_TABLE
} from "../src/supabase-store.js";
import type { SupabaseStoreContext } from "../src/supabase/context.js";
import type { AgentHeartbeat } from "../src/types.js";

const FIRST_SEEN = "2026-07-11T10:00:00.000Z";
const LAST_SEEN = "2026-07-11T10:01:00.000Z";

function heartbeat(overrides: Partial<AgentHeartbeat> = {}): AgentHeartbeat {
  return {
    id: "heartbeat-codex",
    workspaceId: "workspace-heartbeats",
    projectId: "project-heartbeats",
    ownerId: "owner-heartbeats",
    scope: "project",
    actorId: "actor-heartbeats",
    surface: "codex",
    status: "online",
    connectionContract: { primaryMode: "cli" },
    metadata: { source: "test" },
    observedAt: FIRST_SEEN,
    ...overrides
  };
}

function makeOfflineSupabaseStore(): SupabaseHubStore {
  const builder = new Proxy(
    {
      then: (resolve: (value: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(resolve)
    } as Record<string, unknown>,
    { get: (target, property) => property in target ? Reflect.get(target, property) : () => builder }
  );
  return new SupabaseHubStore(createEmptyDataset(), {
    url: "http://127.0.0.1:1",
    serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
    client: { from: () => builder } as unknown as SupabaseClient
  });
}

let tempDir: string | undefined;

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  tempDir = undefined;
});

describe("agent heartbeat store contract", () => {
  it("wires bounded heartbeats into the execution-control hydration facet", () => {
    const source = readFileSync(new URL("../src/supabase/refresh.ts", import.meta.url), "utf8");

    expect(hydrationSectionsForMcpTool("hub_evaluate_run_liveness")).toEqual(["kernel", "executionControl"]);
    expect(refreshSectionsForSupabaseTable("agent_heartbeats")).toEqual(["executionControl"]);
    expect(SUPABASE_REFRESH_SECTIONS_BY_TABLE.agent_heartbeats).toEqual(["executionControl"]);
    expect(source).toMatch(/read\("executionControl", \(\) => (?:this|ctx)\.selectWindowedRows\(\n      "agent_heartbeats"/);
    expect(source).toMatch(/(?:this|ctx)\.dataset\.agentHeartbeats = agentHeartbeats\.map\((?:this\.)?mapAgentHeartbeatRow(?:Impl)?\)/);
  });

  it.each([
    ["in-memory", () => new InMemoryHubStore(createEmptyDataset())],
    ["supabase", () => makeOfflineSupabaseStore()]
  ])("bounds repeated ticks on the %s backend", (_name, makeStore) => {
    const store = makeStore();
    store.upsertAgentHeartbeat(heartbeat());
    store.upsertAgentHeartbeat(heartbeat({ id: "heartbeat-codex-new", status: "idle", observedAt: LAST_SEEN }));
    store.upsertAgentHeartbeat(heartbeat({ id: "heartbeat-cli", surface: "cli", observedAt: LAST_SEEN }));

    expect(store.listAgentHeartbeats({ workspaceId: "workspace-heartbeats", actorId: "actor-heartbeats" }))
      .toHaveLength(2);
    expect(store.listAgentHeartbeats({ workspaceId: "workspace-heartbeats", surface: "codex" }))
      .toEqual([expect.objectContaining({ id: "heartbeat-codex-new", status: "idle", observedAt: LAST_SEEN })]);
    expect(store.listAgentHeartbeats({ workspaceId: "other-workspace" })).toEqual([]);
  });

  it("replays JSONL heartbeat upserts to one latest row per key", () => {
    tempDir = mkdtempSync(join(tmpdir(), "serai-heartbeats-"));
    const path = join(tempDir, "store.jsonl");
    const writer = new JsonlHubStore(createEmptyDataset(), path);
    writer.upsertAgentHeartbeat(heartbeat());
    writer.upsertAgentHeartbeat(heartbeat({ id: "heartbeat-latest", observedAt: LAST_SEEN }));

    const replayed = new JsonlHubStore(createEmptyDataset(), path);
    expect(replayed.listAgentHeartbeats({ workspaceId: "workspace-heartbeats" }))
      .toEqual([expect.objectContaining({ id: "heartbeat-latest", observedAt: LAST_SEEN })]);
  });

  it("persists with the bounded Supabase conflict target", async () => {
    const upsert = vi.fn().mockResolvedValue(undefined);
    const context = {
      resolveActorRefs: vi.fn().mockResolvedValue({
        workspaceId: "11111111-1111-4111-8111-111111111111",
        projectId: "22222222-2222-4222-8222-222222222222",
        ownerId: "33333333-3333-4333-8333-333333333333",
        actorId: "44444444-4444-4444-8444-444444444444"
      }),
      resolveSessionId: vi.fn().mockResolvedValue(undefined),
      upsert
    } as unknown as SupabaseStoreContext;

    await persistAgentHeartbeat(context, heartbeat());

    expect(upsert).toHaveBeenCalledWith(
      "agent_heartbeats",
      expect.objectContaining({ status: "online", observed_at: FIRST_SEEN }),
      "workspace_id,actor_id,surface"
    );
  });

  it("surfaces Supabase persistence failures", async () => {
    const context = {
      resolveActorRefs: vi.fn().mockResolvedValue({
        workspaceId: "11111111-1111-4111-8111-111111111111",
        ownerId: "33333333-3333-4333-8333-333333333333",
        actorId: "44444444-4444-4444-8444-444444444444"
      }),
      resolveSessionId: vi.fn().mockResolvedValue(undefined),
      upsert: vi.fn().mockRejectedValue(new Error("heartbeat write failed"))
    } as unknown as SupabaseStoreContext;

    await expect(persistAgentHeartbeat(context, heartbeat({ projectId: undefined, scope: "global" })))
      .rejects.toThrow("heartbeat write failed");
  });
});
