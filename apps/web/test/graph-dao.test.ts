import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetDbClientForTesting } from "../lib/db";
import { graphSnapshotRecord } from "../lib/dao/graph";

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SERAI_FORCE_DEMO",
  "SERAI_STORE_PATH"
];

describe("apps/web graph DAO (demo mode)", () => {
  const original: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    resetDbClientForTesting();
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    resetDbClientForTesting();
  });

  it("projects a scoped, well-formed graph snapshot", async () => {
    const { source, snapshot } = await graphSnapshotRecord({ projectId: "proj_serai", actorId: "agent_codex" });
    expect(source).toBe("demo");
    expect(snapshot.workspaceId).toBe("ws_demo");
    expect(snapshot.projectId).toBe("proj_serai");
    expect(snapshot.nodes.some((n) => n.kind === "workspace")).toBe(true);
    expect(snapshot.nodes.some((n) => n.kind === "project")).toBe(true);
    expect(snapshot.nodes.some((n) => n.kind === "agent")).toBe(true);
    expect(snapshot.nodes.some((n) => n.kind === "tool")).toBe(true);
    // #5: a capability (agent_tool) edge requires a real executed receipt. The demo's
    // catalog-tool references are PENDING approvals, so it shows requester edges, not
    // granted-capability edges — assert the graph is well-formed via those instead.
    expect(snapshot.edges.length).toBeGreaterThan(0);
    expect(snapshot.edges.some((e) => e.kind === "approval_requested")).toBe(true);
    expect(typeof snapshot.head.latestWarRoomSequence).toBe("number");
    expect(typeof snapshot.head.resourceVersionHeads).toBe("object");
    expect(Array.isArray(snapshot.live.events)).toBe(true);
    expect(Array.isArray(snapshot.live.liveItems)).toBe(true);
  });

  it("emits an internally consistent graph (no dangling edges)", async () => {
    const { snapshot } = await graphSnapshotRecord({ projectId: "proj_serai", actorId: "agent_codex" });
    const ids = new Set(snapshot.nodes.map((n) => n.id));
    for (const edge of snapshot.edges) {
      expect(ids.has(edge.source)).toBe(true);
      expect(ids.has(edge.target)).toBe(true);
    }
  });

  it("never exposes raw payload references on the canvas for a cross-seat viewer", async () => {
    const { snapshot } = await graphSnapshotRecord({ projectId: "proj_serai", actorId: "agent_readonly" });
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain("payloadRef");
    expect(serialized).not.toContain("payload_ref");
  });

  it("can project topology without hydrating the live war-room overlay", async () => {
    const { snapshot } = await graphSnapshotRecord({ projectId: "proj_serai", actorId: "agent_codex", includeLive: false });

    expect(snapshot.nodes.length).toBeGreaterThan(0);
    expect(snapshot.edges.length).toBeGreaterThan(0);
    expect(snapshot.head.latestWarRoomSequence).toBe(0);
    expect(snapshot.live.events).toEqual([]);
    expect(snapshot.live.executionLogs).toEqual([]);
    expect(snapshot.live.liveItems).toEqual([]);
    expect(snapshot.live.latestSequence).toBe(0);
    expect(snapshot.live.window.maxEvents).toBeGreaterThan(0);
  });
});
