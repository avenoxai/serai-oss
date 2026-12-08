import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  evaluateRunLiveness,
  recordAgentHeartbeatOnStore
} from "../src/agent-connectivity.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import {
  drainOutbox,
  MirrorSnapshotStore,
  readOutboxRecords
} from "../src/store/mirror.js";

const BASE_TIME = "2026-07-27T10:00:00.000Z";
const NEXT_TIME = "2026-07-27T10:01:00.000Z";

let mirrorDir: string | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(BASE_TIME));
});

afterEach(() => {
  vi.useRealTimers();
  if (mirrorDir) rmSync(mirrorDir, { recursive: true, force: true });
  mirrorDir = undefined;
});

describe("agent heartbeat receipt-ledger reroute", () => {
  it("upserts one agent_heartbeats row and appends zero tool_call_receipts", () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset, { clone: false });
    const receiptCount = store.snapshot().receipts.length;

    const result = recordAgentHeartbeatOnStore({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skeleton"
    });

    expect(store.snapshot().agentHeartbeats).toEqual([result.heartbeat]);
    expect(store.snapshot().receipts).toHaveLength(receiptCount);
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_agent_heartbeat")).toEqual([]);
    expect(result).not.toHaveProperty("receipt");
  });

  it("replaces repeated workspace+actor+surface heartbeats with the latest timestamp", () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset, { clone: false });

    recordAgentHeartbeatOnStore({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    });
    vi.setSystemTime(new Date(NEXT_TIME));
    recordAgentHeartbeatOnStore({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      status: "idle"
    });

    expect(store.listAgentHeartbeats({
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      surface: "codex"
    })).toEqual([
      expect.objectContaining({
        observedAt: NEXT_TIME,
        status: "idle"
      })
    ]);
  });

  it("feeds the upserted row into the connectivity dead-man read", () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset, { clone: false });
    const run = store.startRun({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      title: "heartbeat liveness"
    }).run;
    const waiting = store.createWorkflowTask({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      kind: "manual",
      title: "wait for heartbeat",
      runId: run.id,
      assignedActorId: "agent_codex",
      requiresApproval: false
    }).task;
    expect(waiting.status).toBe("waiting_agent");

    vi.setSystemTime(new Date(Date.parse(BASE_TIME) + 30_000));
    const beat = recordAgentHeartbeatOnStore({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    });

    const liveness = evaluateRunLiveness({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      runId: run.id,
      actorId: "agent_codex",
      intervalSeconds: 60,
      nowMs: Date.parse(BASE_TIME) + 60_000
    });

    expect(liveness).toMatchObject({
      action: "none",
      stalledSince: beat.heartbeat.observedAt,
      openTaskCount: 1
    });
  });

  it("keeps distinct surfaces as distinct bounded rows", () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset, { clone: false });

    for (const surface of ["codex", "cli"] as const) {
      recordAgentHeartbeatOnStore({
        store,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface
      });
    }

    expect(store.listAgentHeartbeats({
      workspaceId: "ws_demo",
      actorId: "agent_codex"
    }).map((heartbeat) => heartbeat.surface).sort()).toEqual(["cli", "codex"]);
  });

  it("captures mirror-mode heartbeat upserts for durable replay", async () => {
    const dataset = createDemoDataset();
    mirrorDir = mkdtempSync(join(tmpdir(), "serai-heartbeat-reroute-"));
    const mirror = new MirrorSnapshotStore(dataset, mirrorDir, { clone: false });

    recordAgentHeartbeatOnStore({
      store: mirror,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    });

    expect(mirror.listAgentHeartbeats({
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      surface: "codex"
    })).toHaveLength(1);
    expect(readOutboxRecords(mirrorDir).map((record) => record.method)).toEqual(["upsertAgentHeartbeat"]);

    const durable = new InMemoryHubStore(createDemoDataset(), { clone: false });
    const drained = await drainOutbox(mirrorDir, durable);

    expect(drained).toMatchObject({ deferred: false, pushed: 1 });
    expect(durable.listAgentHeartbeats({
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      surface: "codex"
    })).toEqual([
      expect.objectContaining({
        observedAt: BASE_TIME,
        status: "online"
      })
    ]);
    expect(durable.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_agent_heartbeat")).toEqual([]);
  });
});
