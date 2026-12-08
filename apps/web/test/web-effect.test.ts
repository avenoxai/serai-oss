import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { createDemoDataset, createRuntimeStore, type HubDataset } from "@serai/core";
import type { DbClient } from "../lib/db";
import type { ResolvedWebScope } from "../lib/scope-resolver";
import {
  withWebRead,
  withWebWrite,
  type WebEffectDeps,
  type WebReadContext,
  type WebWriteContext
} from "../lib/web-effect";

const WS = "ws_demo";
const PROJECT = "proj_serai";

// Test double for the injected db client. We only stub the auth SESSION (the input to the
// authorization logic) — the REAL @serai/core viewer resolvers + the REAL demo dataset + the
// REAL authorizeWebViewer / withWebMutationAuth wall are exercised end-to-end. No database mocked.
function supabaseDb(user: { id: string } | null): DbClient {
  return {
    kind: "supabase",
    url: "https://example.supabase.co",
    client: {
      auth: {
        getUser: async () =>
          user
            ? { data: { user }, error: null }
            : { data: { user: null }, error: { message: "no session" } }
      }
    }
  } as unknown as DbClient;
}

const SCOPE: ResolvedWebScope = { source: "supabase", workspaceId: WS, projectId: PROJECT };

// Build the deps seam: a fake db (session) + a real runtime store hydrated from a fresh demo
// dataset + a scope resolver that returns the fixed supabase scope WITHOUT touching the network.
function depsFor(user: { id: string } | null, dataset: HubDataset, store: ReturnType<typeof createRuntimeStore>): WebEffectDeps {
  return {
    getDb: async () => supabaseDb(user),
    requireScope: async () => SCOPE,
    loadStore: async () => store
  };
}

// Open-product precondition: this suite pins the typed auth wall (401 / seat capability /
// flush semantics). The access flag fails safe to "closed" when unset, which would deny inside
// authorizeWebViewer before any of that could be observed.
beforeEach(() => {
  vi.stubEnv("SERAI_ACCESS_MODE", "open");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("withWebRead / withWebWrite (the typed auth-wall effect)", () => {
  describe("runtime: the wall runs before the callback", () => {
    it("read: unauthenticated request is rejected 401 and the callback never runs", async () => {
      const ds = createDemoDataset();
      const store = createRuntimeStore(ds);
      const callback = vi.fn();
      await expect(
        withWebRead({ workspaceId: WS, projectId: PROJECT }, {}, callback, depsFor(null, ds, store))
      ).rejects.toMatchObject({ name: "WebAuthError", status: 401 });
      expect(callback).not.toHaveBeenCalled();
    });

    it("read: a non-member session is rejected 403 and the callback never runs", async () => {
      const ds = createDemoDataset();
      const store = createRuntimeStore(ds);
      const callback = vi.fn();
      await expect(
        withWebRead(
          { workspaceId: WS, projectId: PROJECT },
          {},
          callback,
          depsFor({ id: "user_ghost_not_a_member" }, ds, store)
        )
      ).rejects.toMatchObject({ name: "WebAuthError", status: 403 });
      expect(callback).not.toHaveBeenCalled();
    });

    it("read: a member (any role) gets a read context with the verified viewer bound", async () => {
      const ds = createDemoDataset();
      const store = createRuntimeStore(ds);
      const seen = await withWebRead(
        { workspaceId: WS, projectId: PROJECT },
        {},
        (ctx) => ({ owner: ctx.auth.ownerId, role: ctx.auth.viewer.role, source: ctx.auth.source }),
        depsFor({ id: "user_reader" }, ds, store)
      );
      expect(seen).toMatchObject({ owner: "user_reader", role: "viewer", source: "session" });
    });

    it("write: a read-only viewer member is rejected 403 (the write-capability gate is forced)", async () => {
      const ds = createDemoDataset();
      const store = createRuntimeStore(ds);
      const callback = vi.fn();
      await expect(
        withWebWrite(
          { workspaceId: WS, projectId: PROJECT },
          {},
          callback,
          depsFor({ id: "user_reader" }, ds, store)
        )
      ).rejects.toMatchObject({ name: "WebAuthError", status: 403 });
      expect(callback).not.toHaveBeenCalled();
    });

    it("write: a write-capable member runs the callback and the context carries flush", async () => {
      const ds = createDemoDataset();
      const store = createRuntimeStore(ds);
      const result = await withWebWrite(
        { workspaceId: WS, projectId: PROJECT },
        {},
        (ctx) => {
          expect(typeof ctx.flush).toBe("function");
          return { owner: ctx.auth.ownerId };
        },
        depsFor({ id: "user_avenox" }, ds, store)
      );
      expect(result).toEqual({ owner: "user_avenox" });
    });
  });

  describe("flush semantics (withWebWrite owns the flush)", () => {
    it("flushes the runtime store exactly once after a successful callback", async () => {
      const ds = createDemoDataset();
      const store = createRuntimeStore(ds);
      const flushSpy = vi.fn(async () => {});
      // Attach a flush hook the runtime-store flush helper will call.
      (store as unknown as { flush: () => Promise<void> }).flush = flushSpy;
      await withWebWrite(
        { workspaceId: WS, projectId: PROJECT },
        {},
        () => "ok",
        depsFor({ id: "user_avenox" }, ds, store)
      );
      expect(flushSpy).toHaveBeenCalledTimes(1);
    });

    it("does NOT flush when the auth wall rejects (no successful callback)", async () => {
      const ds = createDemoDataset();
      const store = createRuntimeStore(ds);
      const flushSpy = vi.fn(async () => {});
      (store as unknown as { flush: () => Promise<void> }).flush = flushSpy;
      await expect(
        withWebWrite(
          { workspaceId: WS, projectId: PROJECT },
          {},
          () => "never",
          depsFor({ id: "user_reader" }, ds, store)
        )
      ).rejects.toMatchObject({ status: 403 });
      expect(flushSpy).not.toHaveBeenCalled();
    });

    it("does NOT flush when the callback itself throws", async () => {
      const ds = createDemoDataset();
      const store = createRuntimeStore(ds);
      const flushSpy = vi.fn(async () => {});
      (store as unknown as { flush: () => Promise<void> }).flush = flushSpy;
      await expect(
        withWebWrite(
          { workspaceId: WS, projectId: PROJECT },
          {},
          () => {
            throw new Error("callback boom");
          },
          depsFor({ id: "user_avenox" }, ds, store)
        )
      ).rejects.toThrow(/callback boom/);
      expect(flushSpy).not.toHaveBeenCalled();
    });
  });

  describe("type-level: a context is unforgeable and read != write", () => {
    it("withWebRead context has no flush; withWebWrite context does", () => {
      // @ts-expect-error — a read context never exposes flush (read brand only).
      expectTypeOf<WebReadContext>().toHaveProperty("flush");
      expectTypeOf<WebWriteContext>().toHaveProperty("flush");
    });

    it("a hand-rolled object cannot stand in for a branded context", () => {
      // The capability brand is a module-private unique symbol; an external object literal cannot
      // satisfy WebReadContext, so "I hold a context" structurally implies "the wall ran".
      // @ts-expect-error — plain object is missing the unforgeable capability brand.
      const fake: WebReadContext = { db: {}, scope: SCOPE, store: {}, dataset: {}, auth: {} };
      expect(fake).toBeDefined();
    });

    it("a WebReadContext is not assignable where a WebWriteContext is required", () => {
      function needsWrite(_ctx: WebWriteContext): void {}
      const read = undefined as unknown as WebReadContext;
      // @ts-expect-error — read capability lacks the write brand, so it cannot be passed as write.
      needsWrite(read);
      expect(needsWrite).toBeTypeOf("function");
    });
  });
});
