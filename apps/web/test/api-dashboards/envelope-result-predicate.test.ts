import { expectedPublicFailure } from "../helpers/public-failure";
import { createDemoDataset } from "@serai/core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getRequestDbClient: vi.fn(),
  requireWebScope: vi.fn(),
  loadRuntimeStoreSnapshot: vi.fn(),
  authorizeWebViewer: vi.fn()
}));

vi.mock("../../lib/actor-auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/actor-auth")>();
  return { ...actual, authorizeWebViewer: mocks.authorizeWebViewer };
});
vi.mock("../../lib/request-context", () => ({ getRequestDbClient: mocks.getRequestDbClient }));
vi.mock("../../lib/runtime-store", () => ({ loadRuntimeStoreSnapshot: mocks.loadRuntimeStoreSnapshot }));
vi.mock("../../lib/scope-resolver", () => ({ requireWebScope: mocks.requireWebScope }));

import { dashboardRoute } from "../../app/api/dashboards/_lib/envelope";

function request(): Request {
  return new Request("http://localhost/api/dashboards/test?workspaceId=ws_query&projectId=proj_query");
}

/**
 * `isResultLike` is module-private; we pin its semantics through the only externally
 * observable consumer — `dashboardRoute`. A value classified as ResultLike with
 * `kind: "error"` short-circuits to the error body; anything not ResultLike is wrapped
 * in the data envelope. So an `{ kind: "error", message }` load that surfaces the error
 * body proves the predicate returned true; a load whose value is echoed back under
 * `meta`/`data` proves the predicate returned false.
 */
describe("isResultLike (via dashboardRoute)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getRequestDbClient.mockResolvedValue({ kind: "supabase", client: {} });
    mocks.requireWebScope.mockResolvedValue({ source: "supabase", workspaceId: "ws_query", projectId: "proj_query" });
    const dataset = createDemoDataset();
    mocks.loadRuntimeStoreSnapshot.mockResolvedValue({ snapshot: () => dataset });
    mocks.authorizeWebViewer.mockResolvedValue({
      viewer: dataset.members[0],
      actorId: dataset.actors[0]!.id,
      source: "supabase"
    });
  });

  describe("treated as ResultLike (kind is a string)", () => {
    it("routes an error-kind ResultLike to the error body, not the data envelope", async () => {
      const response = await dashboardRoute(request(), async () => ({ kind: "error", message: "Authentication required." }) as never);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "Authentication required.", failure: expectedPublicFailure("ACTOR_REQUIRED", "Authentication required.", "Sign in to the hub, then repeat the request.") });
    });

    it("does not echo backend-shaped ResultLike errors from dashboard DAOs", async () => {
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

      const response = await dashboardRoute(
        request(),
        async () => ({ kind: "error", message: "permission denied for table public.approval_requests" }) as never
      );

      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toEqual({ error: "Failed to load dashboard.", failure: expectedPublicFailure("STORE_HYDRATION_FAILED", "Failed to load dashboard.") });
      expect(consoleError).toHaveBeenCalledWith(
        "[dashboardResultJson] unsafe backend error",
        { name: "string", message: "permission denied for table public.approval_requests" }
      );
      consoleError.mockRestore();
    });

    it.each([
      ["ok", { kind: "ok", data: { value: 1 } }],
      ["demo", { kind: "demo", data: { value: 2 }, reason: "fallback" }]
    ])("unwraps a %s-kind ResultLike's data into the envelope", async (_label, result) => {
      const response = await dashboardRoute(request(), async () => result as never);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { data: unknown };
      expect(body.data).toEqual((result as { data: unknown }).data);
    });
  });

  describe("not ResultLike (wrapped as raw data)", () => {
    it.each([
      ["a record without a kind", { workspaceId: "ws_query", rows: [] }],
      ["a record with a non-string kind", { kind: 42, rows: [] }],
      ["a record with a null kind", { kind: null, rows: [] }]
    ])("wraps %s directly in the data envelope", async (_label, payload) => {
      const response = await dashboardRoute(request(), async () => payload as never);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { data: unknown };
      expect(body.data).toEqual(payload);
    });

    it.each([
      ["an array", [1, 2, 3]],
      ["a string", "hello"],
      ["a number", 7],
      ["null", null]
    ])("wraps %s (non-record) directly in the data envelope", async (_label, payload) => {
      const response = await dashboardRoute(request(), async () => payload as never);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { data: unknown };
      expect(body.data).toEqual(payload);
    });

    it("serializes BigInt values and circular references in dashboardJson without throwing while preserving shared DAG references", async () => {
      const { dashboardJson } = await import("../../app/api/dashboards/_lib/envelope");
      const shared = { tag: "shared-node" };
      const payload: Record<string, unknown> = {
        totalTokens: 9007199254740993n,
        first: shared,
        second: shared
      };
      payload.self = payload;

      const response = dashboardJson(payload, { workspaceId: "ws_query", projectId: "proj_query" });
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        data: Record<string, unknown>;
        meta: { responseBudget?: { encodedBytes: number; decodedBytes: number } };
      };
      expect(body.data).toEqual({
        totalTokens: "9007199254740993",
        first: { tag: "shared-node" },
        second: { tag: "shared-node" },
        self: "[Circular]"
      });
      expect(body.meta.responseBudget?.encodedBytes).toBeGreaterThan(0);
    });
  });
});
