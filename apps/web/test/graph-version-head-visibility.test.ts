import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, InMemoryHubStore, resolveResourceViewer, type HubDataset } from "@serai/core";

const harness = vi.hoisted(() => ({
  store: undefined as unknown,
  responses: [] as Array<{ data: unknown; error: { code?: string; message?: string } | null }>,
  hang: false,
  calls: [] as Array<Record<string, unknown>>
}));

vi.mock("../lib/runtime-store", () => ({
  loadRuntimeStore: vi.fn(async () => harness.store),
  loadRuntimeStoreSnapshot: vi.fn(async () => harness.store),
  flushRuntimeStore: vi.fn(async () => undefined)
}));
vi.mock("../lib/request-context", () => ({
  getRequestDbClient: vi.fn(async () => ({
    kind: "supabase",
    url: "http://127.0.0.1:1",
    client: {
      rpc(_name: string, input: Record<string, unknown>) {
        harness.calls.push(input);
        const response = harness.responses.shift() ?? { data: null, error: { message: "missing fixture" } };
        const builder = {
          abortSignal(signal: AbortSignal) {
            if (!harness.hang) return Promise.resolve(response);
            return new Promise((resolve) => signal.addEventListener("abort", () => resolve({ data: null, error: { message: "aborted" } }), { once: true }));
          },
          then(resolve: (value: unknown) => unknown) { return Promise.resolve(response).then(resolve); }
        };
        return builder;
      }
    }
  }))
}));
vi.mock("../lib/scope-resolver", () => ({
  requireWebScope: vi.fn(async (_db: unknown, input: { workspaceId?: string; projectId?: string }) => ({
    workspaceId: input.workspaceId ?? "ws_demo",
    projectId: input.projectId ?? "proj_serai"
  }))
}));
vi.mock("../lib/actor-auth", async () => {
  const actual = await vi.importActual<typeof import("../lib/actor-auth")>("../lib/actor-auth");
  return {
    ...actual,
    authorizeWebViewer: vi.fn(async (_db: unknown, dataset: HubDataset, scope: { workspaceId: string; projectId: string }) => ({
      viewer: resolveResourceViewer(dataset, scope.workspaceId, "agent_codex", { projectId: scope.projectId }),
      actorId: "agent_codex",
      ownerId: "user_avenox",
      source: "session"
    }))
  };
});

import {
  GraphVersionHeadPageError,
  applyGraphMutationRecord,
  graphSnapshotRecord,
  graphVersionHeadPageRecord
} from "../lib/dao/graph";

const digest = "a".repeat(64);
const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
function rpcPage(start: number, count: number, hasMore: boolean) {
  return {
    status: "ok",
    digest,
    heads: Object.fromEntries(Array.from({ length: count }, (_, i) => [`document:${U(start + i)}`, U(50000 + start + i)])),
    hasMore,
    nextOffset: hasMore ? start + count : null
  };
}

describe("graph version-head page authority", () => {
  beforeEach(() => {
    process.env.SERAI_HUB_TOKEN_SECRET = "FAKE_GRAPH_CURSOR_SECRET_123456789";
    const dataset = createDemoDataset();
    dataset.resourceVersions = [{
      id: U(90000), workspaceId: "ws_demo", projectId: "proj_serai", scope: "project",
      resourceKind: "workflow-state", resourceId: U(90001), resourceName: "layout", version: 1,
      operation: "update", status: "active", actorId: "agent_codex", sourceReceiptIds: [],
      contentHash: "fixture", snapshot: {}, changeSummary: "fixture", createdAt: "2026-01-01T00:00:00.000Z"
    }];
    harness.store = new InMemoryHubStore(dataset);
    harness.responses = [];
    harness.hang = false;
    harness.calls = [];
  });
  afterEach(() => {
    delete process.env.SERAI_HUB_TOKEN_SECRET;
    vi.useRealTimers();
  });

  it("returns the first authorized page plus non-shareable heads with a signed continuation", async () => {
    harness.responses.push({ data: rpcPage(0, 300, true), error: null });
    const { snapshot } = await graphSnapshotRecord({ workspaceId: "ws_demo", projectId: "proj_serai", includeLive: false });
    expect(Object.keys(snapshot.head.resourceVersionHeads).filter((key) => key.startsWith("document:"))).toHaveLength(300);
    expect(snapshot.head.resourceVersionHeads[`workflow-state:${U(90001)}`]).toBe(U(90000));
    expect(snapshot.head.resourceVersionHeadsAuthority).toMatchObject({ status: "partial", proof: "rls-visible-set" });
    expect(snapshot.head.resourceVersionHeadsContinuation).toMatchObject({ status: "incomplete" });
    expect(snapshot.head.resourceVersionHeadsContinuation.nextCursor).not.toContain(U(1));
  });

  it("uses the same page-one contract after a mutation", async () => {
    harness.responses.push({ data: rpcPage(0, 300, true), error: null });
    const { snapshot } = await applyGraphMutationRecord({
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
      mutationType: "save_layout", params: { positions: {} }
    });
    expect(snapshot.head.resourceVersionHeadsContinuation.status).toBe("incomplete");
    expect(snapshot.head.resourceVersionHeadsAuthority.status).toBe("partial");
  });

  it("revalidates a continuation and completes only after a matched final digest", async () => {
    harness.responses.push({ data: rpcPage(0, 300, true), error: null });
    const { snapshot } = await graphSnapshotRecord({ workspaceId: "ws_demo", projectId: "proj_serai", includeLive: false });
    harness.responses.push({ data: rpcPage(300, 1, false), error: null });
    const final = await graphVersionHeadPageRecord({
      workspaceId: "ws_demo", projectId: "proj_serai", cursor: snapshot.head.resourceVersionHeadsContinuation.nextCursor!
    });
    expect(final.resourceVersionHeads).toEqual({ [`document:${U(300)}`]: U(50300) });
    expect(final.resourceVersionHeadsContinuation).toEqual({ status: "complete" });
    expect(harness.calls[1]).toMatchObject({ p_offset: 300, p_expected_digest: digest });
  });

  it("maps changed visible-set generations to stale without returning rows", async () => {
    harness.responses.push({ data: rpcPage(0, 300, true), error: null });
    const { snapshot } = await graphSnapshotRecord({ workspaceId: "ws_demo", projectId: "proj_serai", includeLive: false });
    harness.responses.push({ data: { status: "stale", digest: null, heads: {}, hasMore: false, nextOffset: null }, error: null });
    await expect(graphVersionHeadPageRecord({
      workspaceId: "ws_demo", projectId: "proj_serai", cursor: snapshot.head.resourceVersionHeadsContinuation.nextCursor!
    })).rejects.toMatchObject({ kind: "stale" } satisfies Partial<GraphVersionHeadPageError>);
  });

  it("aborts the RPC at the web deadline and returns retryable non-shareable state", async () => {
    vi.useFakeTimers();
    harness.hang = true;
    const pending = graphSnapshotRecord({ workspaceId: "ws_demo", projectId: "proj_serai", includeLive: false });
    await vi.advanceTimersByTimeAsync(1600);
    const { snapshot } = await pending;
    expect(snapshot.head.resourceVersionHeadsAuthority).toMatchObject({ status: "partial", proof: "partial" });
    expect(snapshot.head.resourceVersionHeadsContinuation).toEqual({ status: "retryable" });
    expect(snapshot.head.resourceVersionHeads).toHaveProperty(`workflow-state:${U(90001)}`);
  });

  it("propagates caller cancellation without turning it into a retryable backend failure", async () => {
    harness.responses.push({ data: rpcPage(0, 300, true), error: null });
    const { snapshot } = await graphSnapshotRecord({ workspaceId: "ws_demo", projectId: "proj_serai", includeLive: false });
    harness.hang = true;
    const controller = new AbortController();
    const pending = graphVersionHeadPageRecord({
      workspaceId: "ws_demo", projectId: "proj_serai",
      cursor: snapshot.head.resourceVersionHeadsContinuation.nextCursor!, signal: controller.signal
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });
});
