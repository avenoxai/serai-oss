import type { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";

const { snapshotMock } = vi.hoisted(() => ({
  snapshotMock: vi.fn()
}));

vi.mock("../lib/dao/graph", () => ({
  graphSnapshotRecord: (...args: unknown[]) => snapshotMock(...args)
}));

import { GET } from "../app/api/graph/snapshot/route";

function request(url = "http://localhost/api/graph/snapshot?workspaceId=ws&projectId=proj"): NextRequest {
  return new Request(url) as NextRequest;
}

describe("/api/graph/snapshot route", () => {
  it("preserves the bounded page-one continuation contract", async () => {
    snapshotMock.mockResolvedValueOnce({
      actorId: "agent_codex",
      snapshot: {
        workspaceId: "ws",
        projectId: "proj",
        nodes: [], edges: [], live: { events: [], executionLogs: [], liveItems: [], latestSequence: 0 }, layout: {},
        head: {
          latestWarRoomSequence: 0,
          resourceVersionHeads: {},
          resourceVersionHeadsAuthority: { status: "partial", proof: "rls-visible-set", resourceScopeBindings: "current-target-rls", unprovenResourcesOmitted: true },
          resourceVersionHeadsContinuation: { status: "incomplete", nextCursor: "opaque-signed-cursor" }
        }
      }
    });
    const response = await GET(request());
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.snapshot.head.resourceVersionHeadsContinuation).toEqual({ status: "incomplete", nextCursor: "opaque-signed-cursor" });
  });

  it("returns the graph snapshot with Server-Timing instrumentation", async () => {
    snapshotMock.mockResolvedValueOnce({
      actorId: "agent_codex",
      snapshot: {
        projectId: "proj_serai",
        nodes: [],
        edges: [],
        head: { latestWarRoomSequence: 0 },
        live: { events: [], executionLogs: [], liveItems: [], latestSequence: 0 }
      }
    });

    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(response.headers.get("Server-Timing")).toContain("graph_snapshot;dur=");
    expect(snapshotMock).toHaveBeenCalledWith({
      workspaceId: "ws",
      projectId: "proj",
      actorId: undefined,
      includeLive: true
    });
  });

  it("passes topology-only graph requests through without the live overlay", async () => {
    snapshotMock.mockResolvedValueOnce({
      actorId: "agent_codex",
      snapshot: {
        projectId: "proj_serai",
        nodes: [],
        edges: [],
        head: { latestWarRoomSequence: 0 },
        live: { events: [], executionLogs: [], liveItems: [], latestSequence: 0 }
      }
    });

    const response = await GET(request("http://localhost/api/graph/snapshot?workspaceId=ws&projectId=proj&includeLive=0"));
    expect(response.status).toBe(200);
    expect(snapshotMock).toHaveBeenCalledWith({
      workspaceId: "ws",
      projectId: "proj",
      actorId: undefined,
      includeLive: false
    });
  });
});
