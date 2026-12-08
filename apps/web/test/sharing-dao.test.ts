import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";
import * as dbModule from "../lib/db";
import { resetDbClientForTesting } from "../lib/db";
import { WebAuthError } from "../lib/actor-auth";
import {
  grantResourceShareRecord,
  promoteResourceRecord,
  revokeResourceShareRecord
} from "../lib/dao/sharing";
import { POST as postPromotion } from "../app/api/resources/[kind]/[id]/promotions/route";
import { POST as postShare, DELETE as deleteShare } from "../app/api/resources/[kind]/[id]/shares/route";

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SERAI_FORCE_DEMO",
  "SERAI_STORE_PATH",
  "SERAI_ACCESS_MODE"
];

function jsonRequest(url: string, body: unknown, method = "POST"): NextRequest {
  return new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  }) as NextRequest;
}

describe("apps/web sharing DAO + routes (demo mode)", () => {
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
    vi.useRealTimers();
  });

  describe("a null JSON body", () => {
    const params = { params: Promise.resolve({ kind: "memory", id: "memory_surfaces" }) };
    const rawRequest = (path: string, method: string): NextRequest =>
      new Request(`http://localhost/api/resources/memory/memory_surfaces/${path}`, {
        method,
        headers: { "content-type": "application/json" },
        body: "null"
      }) as NextRequest;

    it("POST /shares answers 400 instead of throwing", async () => {
      const response = await postShare(rawRequest("shares", "POST"), params);
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: "granteeWorkspaceId is required." });
    });

    it("DELETE /shares answers 400 for a missing grantId instead of throwing", async () => {
      const response = await deleteShare(rawRequest("shares", "DELETE"), params);
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: "grantId is required." });
    });

    it("DELETE /shares still honours the grantId query parameter", async () => {
      const response = await deleteShare(rawRequest("shares?grantId=grant_missing", "DELETE"), params);
      expect(response.status).not.toBe(500);
      const payload = await response.json();
      expect(payload.error).not.toBe("grantId is required.");
    });

    it("POST /promotions answers 400 instead of throwing", async () => {
      const response = await postPromotion(rawRequest("promotions", "POST"), params);
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: "toAudience must be one of seat-private, seat-crew, project-shared, workspace-shared."
      });
    });
  });

  describe("a non-object JSON body", () => {
    const params = () => ({ params: Promise.resolve({ kind: "memory", id: "memory_surfaces" }) });
    const rawRequest = (path: string, method: string, body: string): NextRequest =>
      new Request(`http://localhost/api/resources/memory/memory_surfaces/${path}`, {
        method,
        headers: { "content-type": "application/json" },
        body
      }) as NextRequest;
    const bodies = ["null", "[]", "[{\"grantId\":\"grant_x\"}]", "\"workspace-shared\"", "7", "true"];

    it.each(bodies)("POST /shares answers %s with the granteeWorkspaceId 400", async (raw) => {
      const response = await postShare(rawRequest("shares", "POST", raw), params());
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: "granteeWorkspaceId is required." });
    });

    it.each(bodies)("DELETE /shares answers %s with the grantId 400", async (raw) => {
      const response = await deleteShare(rawRequest("shares", "DELETE", raw), params());
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: "grantId is required." });
    });

    it.each(bodies)("POST /promotions answers %s with the toAudience 400", async (raw) => {
      const response = await postPromotion(rawRequest("promotions", "POST", raw), params());
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: "toAudience must be one of seat-private, seat-crew, project-shared, workspace-shared."
      });
    });
  });

  it("promotes a memory for a write-capable owner and writes a receipt", async () => {
    const result = await promoteResourceRecord({
      resourceKind: "memory",
      resourceId: "memory_surfaces",
      toAudience: "workspace-shared",
      actorId: "agent_codex"
    });
    expect(result.source).toBe("demo");
    expect(result.promotion.policyDecision).toBe("allow");
    expect(result.receipt.toolName).toBe("hub_promote_resource");
  });

  it("blocks promotion for a viewer seat", async () => {
    const result = await promoteResourceRecord({
      resourceKind: "memory",
      resourceId: "memory_surfaces",
      toAudience: "workspace-shared",
      actorId: "agent_readonly"
    });
    expect(result.promotion.policyDecision).toBe("block");
  });

  it("grants a write share with a bounded TTL", async () => {
    // The demo documents corpus is intentionally empty (clean-slate UX), so the
    // grant target is an existing, marked memory. Grant resolution is kind-agnostic
    // (resolveShareTarget handles every shareable kind uniformly); this exercises the
    // same write-share mechanics — admin gate, bounded TTL, receipt.
    const result = await grantResourceShareRecord({
      resourceKind: "memory",
      resourceId: "memory_surfaces",
      granteeWorkspaceId: "ws_partner",
      permission: "write",
      actorId: "agent_codex"
    });
    expect(result.grant.resourceKind).toBe("memory");
    expect(result.grant.permission).toBe("write");
    expect(Date.parse(result.grant.expiresAt)).toBeGreaterThan(Date.now());
    expect(result.receipt.toolName).toBe("hub_grant_resource_share");
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "does not turn an invalid DAO TTL (%s) into a default-duration grant",
    async (ttlMinutes) => {
      await expect(grantResourceShareRecord({
        resourceKind: "memory",
        resourceId: "memory_surfaces",
        granteeWorkspaceId: "ws_partner",
        actorId: "agent_codex",
        ttlMinutes
      })).rejects.toThrow(/ttlMs must be a positive, finite number/);
    }
  );

  it.each([
    [undefined, "read", 7 * 24 * 60],
    [undefined, "raw-io", 24 * 60],
    [0.5, "read", 0.5],
    [30 * 24 * 60, "read", 30 * 24 * 60],
    [31 * 24 * 60, "read", 30 * 24 * 60]
  ] as const)("POST /shares preserves TTL %s for %s within the cap", async (ttlMinutes, permission, expectedMinutes) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-21T00:00:00.000Z"));
    const response = await postShare(
      jsonRequest("http://localhost/api/resources/memory/memory_surfaces/shares", {
        granteeWorkspaceId: "ws_partner",
        actorId: "agent_codex",
        permission,
        ttlMinutes
      }),
      { params: Promise.resolve({ kind: "memory", id: "memory_surfaces" }) }
    );
    expect(response.status).toBe(201);
    const { grant } = await response.json();
    expect(Date.parse(grant.expiresAt) - Date.now()).toBe(expectedMinutes * 60 * 1000);
  });

  it.each([0, -1, null, "30", Number.MAX_VALUE])(
    "POST /shares rejects an explicitly invalid TTL (%s) instead of granting defaults or returning 500",
    async (ttlMinutes) => {
      const response = await postShare(
        jsonRequest("http://localhost/api/resources/memory/memory_surfaces/shares", {
          granteeWorkspaceId: "ws_partner",
          actorId: "agent_codex",
          ttlMinutes
        }),
        { params: Promise.resolve({ kind: "memory", id: "memory_surfaces" }) }
      );
      expect(response.status).toBe(400);
      const payload = await response.json();
      expect(payload.error).toMatch(/ttlMinutes/);
      expect(payload.grant).toBeUndefined();
    }
  );

  // Adversarial follow-ups to PR #273: every explicit non-number or non-positive TTL is a 400.
  it.each([
    ["an empty string", '""'],
    ["a non-numeric string", '"soon"'],
    ["a boolean", "true"],
    ["an array", "[30]"],
    ["an object", '{"minutes":30}'],
    ["negative zero", "-0"],
    ["a negative fraction", "-0.5"],
    ["a literal that overflows to Infinity", "1e999"],
    ["a negative literal that overflows", "-1e999"],
    ["a finite value that overflows once converted to milliseconds", "1e305"]
  ])("POST /shares rejects %s as ttlMinutes with 400 and no grant", async (_label, literal) => {
    const raw = `{"granteeWorkspaceId":"ws_partner","actorId":"agent_codex","ttlMinutes":${literal}}`;
    const response = await postShare(
      new Request("http://localhost/api/resources/memory/memory_surfaces/shares", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: raw
      }) as NextRequest,
      { params: Promise.resolve({ kind: "memory", id: "memory_surfaces" }) }
    );
    expect(response.status).toBe(400);
    const payload = await response.json();
    expect(payload.error).toMatch(/ttlMinutes must be a positive, finite number/);
    expect(payload.grant).toBeUndefined();
    expect(payload.receipt).toBeUndefined();
  });

  it("POST /shares clamps a huge but representable TTL to the 30-day cap", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-21T00:00:00.000Z"));
    const response = await postShare(
      jsonRequest("http://localhost/api/resources/memory/memory_surfaces/shares", {
        granteeWorkspaceId: "ws_partner",
        actorId: "agent_codex",
        ttlMinutes: 1e300
      }),
      { params: Promise.resolve({ kind: "memory", id: "memory_surfaces" }) }
    );
    expect(response.status).toBe(201);
    const { grant } = await response.json();
    expect(Date.parse(grant.expiresAt) - Date.now()).toBe(30 * 24 * 60 * 60 * 1000);
  });

  it("errors cleanly when revoking an unknown grant in stateless demo mode", async () => {
    await expect(
      revokeResourceShareRecord({ grantId: "grant_missing", actorId: "agent_codex" })
    ).rejects.toThrow(/Unknown resource share grant/);
  });

  it("POST /promotions returns 201 for an allowed promotion", async () => {
    const response = await postPromotion(
      jsonRequest("http://localhost/api/resources/memory/memory_surfaces/promotions", {
        toAudience: "workspace-shared",
        actorId: "agent_codex"
      }),
      { params: Promise.resolve({ kind: "memory", id: "memory_surfaces" }) }
    );
    expect(response.status).toBe(201);
    const payload = await response.json();
    expect(payload.promotion.policyDecision).toBe("allow");
  });

  it("POST /promotions returns 403 for a blocked promotion", async () => {
    const response = await postPromotion(
      jsonRequest("http://localhost/api/resources/memory/memory_surfaces/promotions", {
        toAudience: "workspace-shared",
        actorId: "agent_readonly"
      }),
      { params: Promise.resolve({ kind: "memory", id: "memory_surfaces" }) }
    );
    expect(response.status).toBe(403);
  });

  it("POST /promotions uses active request-scope cookies when body scope is omitted", async () => {
    const response = await postPromotion(
      new Request("http://localhost/api/resources/memory/memory_surfaces/promotions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "serai_workspace_id=ws_demo; serai_project_id=proj_avenoxos"
        },
        body: JSON.stringify({
          toAudience: "workspace-shared",
          actorId: "agent_codex"
        })
      }) as NextRequest,
      { params: Promise.resolve({ kind: "memory", id: "memory_surfaces" }) }
    );

    expect(response.status).toBe(400);
    const payload = await response.json();
    expect(payload.error).toMatch(/resource|memory|not found|unknown/i);
  });

  it("POST /promotions rejects an unsupported resource kind", async () => {
    const response = await postPromotion(
      jsonRequest("http://localhost/api/resources/widget/x/promotions", { toAudience: "workspace-shared" }),
      { params: Promise.resolve({ kind: "widget", id: "x" }) }
    );
    expect(response.status).toBe(400);
  });

  it("POST /shares grants and DELETE /shares validates grantId", async () => {
    const granted = await postShare(
      jsonRequest("http://localhost/api/resources/memory/memory_surfaces/shares", {
        granteeWorkspaceId: "ws_partner",
        permission: "read",
        actorId: "agent_codex"
      }),
      { params: Promise.resolve({ kind: "memory", id: "memory_surfaces" }) }
    );
    expect(granted.status).toBe(201);

    const missing = await deleteShare(
      jsonRequest("http://localhost/api/resources/memory/memory_surfaces/shares", { actorId: "agent_codex" }, "DELETE"),
      { params: Promise.resolve({ kind: "memory", id: "memory_surfaces" }) }
    );
    expect(missing.status).toBe(400);
  });

  it("POST /shares uses active request-scope cookies when body scope is omitted", async () => {
    const response = await postShare(
      new Request("http://localhost/api/resources/memory/memory_surfaces/shares", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "serai_workspace_id=ws_demo; serai_project_id=proj_avenoxos"
        },
        body: JSON.stringify({
          granteeWorkspaceId: "ws_partner",
          permission: "read",
          actorId: "agent_codex"
        })
      }) as NextRequest,
      { params: Promise.resolve({ kind: "memory", id: "memory_surfaces" }) }
    );

    expect(response.status).toBe(400);
    const payload = await response.json();
    expect(payload.error).toMatch(/resource|memory|not found|unknown/i);
  });
});

describe("apps/web sharing route error mapping", () => {
  const ROUTE_ERROR_MAPPING_TIMEOUT_MS = 15_000;

  afterEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it("POST /promotions does not echo raw backend errors", async () => {
    vi.resetModules();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.doMock("../lib/dao/sharing", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../lib/dao/sharing")>();
      return {
        ...actual,
        promoteResourceRecord: vi.fn(async () => {
          throw new Error("permission denied for function public.promote_resource");
        })
      };
    });

    const { POST } = await import("../app/api/resources/[kind]/[id]/promotions/route");
    const response = await POST(
      jsonRequest("http://localhost/api/resources/memory/memory_surfaces/promotions", {
        toAudience: "workspace-shared",
        actorId: "agent_codex"
      }),
      { params: Promise.resolve({ kind: "memory", id: "memory_surfaces" }) }
    );

    const text = await response.text();
    expect(text).not.toContain("permission denied");
    expect(text).not.toContain("promote_resource");
    expect(response.status).toBe(500);
    expect(JSON.parse(text)).toEqual({ error: "Unable to promote resource." });
    expect(consoleError).toHaveBeenCalledWith("[resource_promotions] failed", { name: "Error", message: expect.any(String) });
  }, ROUTE_ERROR_MAPPING_TIMEOUT_MS);

  it("POST /shares does not echo raw backend errors", async () => {
    vi.resetModules();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.doMock("../lib/dao/sharing", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../lib/dao/sharing")>();
      return {
        ...actual,
        grantResourceShareRecord: vi.fn(async () => {
          throw new Error("relation public.resource_share_grants_internal does not exist");
        })
      };
    });

    const { POST } = await import("../app/api/resources/[kind]/[id]/shares/route");
    const response = await POST(
      jsonRequest("http://localhost/api/resources/memory/memory_surfaces/shares", {
        granteeWorkspaceId: "ws_partner",
        permission: "read",
        actorId: "agent_codex"
      }),
      { params: Promise.resolve({ kind: "memory", id: "memory_surfaces" }) }
    );

    const text = await response.text();
    expect(text).not.toContain("relation public");
    expect(text).not.toContain("resource_share_grants_internal");
    expect(response.status).toBe(500);
    expect(JSON.parse(text)).toEqual({ error: "Unable to grant resource share." });
    expect(consoleError).toHaveBeenCalledWith("[resource_shares_grant] failed", { name: "Error", message: expect.any(String) });
  }, ROUTE_ERROR_MAPPING_TIMEOUT_MS);

  it("DELETE /shares does not echo raw backend errors", async () => {
    vi.resetModules();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.doMock("../lib/dao/sharing", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../lib/dao/sharing")>();
      return {
        ...actual,
        revokeResourceShareRecord: vi.fn(async () => {
          throw new Error("permission denied for table public.resource_share_grants");
        })
      };
    });

    const { DELETE } = await import("../app/api/resources/[kind]/[id]/shares/route");
    const response = await DELETE(
      jsonRequest("http://localhost/api/resources/memory/memory_surfaces/shares", { grantId: "grant_1", actorId: "agent_codex" }, "DELETE"),
      { params: Promise.resolve({ kind: "memory", id: "memory_surfaces" }) }
    );

    const text = await response.text();
    expect(text).not.toContain("permission denied");
    expect(text).not.toContain("resource_share_grants");
    expect(response.status).toBe(500);
    expect(JSON.parse(text)).toEqual({ error: "Unable to revoke resource share." });
    expect(consoleError).toHaveBeenCalledWith("[resource_shares_revoke] failed", { name: "Error", message: expect.any(String) });
  }, ROUTE_ERROR_MAPPING_TIMEOUT_MS);
});

// In supabase (live) mode the runtime store runs service-role and BYPASSES RLS, so the app-layer
// write gate is the only wall. promote/grant/revoke are service-role writes that previously cleared
// only membership (bare authorizeWebViewer). withWebMutationAuth pins requireWrite on, so a
// read-only seat is refused (403) before the core permission check. This block proves that gate
// fires — it cannot be exercised in demo mode (where the auth path trusts the client actor and
// requireWrite is a no-op), so we run the auth wall against a spied supabase client while the
// runtime store is a local JSONL seed of the demo dataset (which carries user_reader as a viewer
// member and user_avenox as the write-capable owner).
describe("apps/web sharing DAO enforces the write gate in supabase mode (S1)", () => {
  const ENV_KEYS = [
    "NEXT_PUBLIC_SUPABASE_URL",
    "SUPABASE_SERVICE_ROLE_KEY",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "SERAI_FORCE_DEMO",
    "SERAI_RUNTIME_MODE",
    "SERAI_STORE_PATH"
  ];
  const original: Record<string, string | undefined> = {};
  const tempDirs: string[] = [];

  type Row = Record<string, unknown>;

  // Minimal recording query builder: enough for resolveSupabaseScope's workspace/membership/project
  // reads. List queries resolve to the seeded rows; maybeSingle returns the first.
  class FakeQuery {
    private filters: Array<{ column: string; value: unknown }> = [];
    private inFilter?: { column: string; values: unknown[] };
    constructor(private readonly rows: Row[]) {}
    select() {
      return this;
    }
    eq(column: string, value: unknown) {
      this.filters.push({ column, value });
      return this;
    }
    in(column: string, values: unknown[]) {
      this.inFilter = { column, values };
      return this;
    }
    order() {
      return this;
    }
    limit() {
      return this;
    }
    async maybeSingle() {
      return { data: this.result().data[0] ?? null, error: null };
    }
    then<T1 = { data: Row[]; error: null }, T2 = never>(
      onfulfilled?: ((value: { data: Row[]; error: null }) => T1 | PromiseLike<T1>) | null,
      onrejected?: ((reason: unknown) => T2 | PromiseLike<T2>) | null
    ) {
      return Promise.resolve(this.result()).then(onfulfilled, onrejected);
    }
    private result() {
      let data = this.rows.filter((row) => this.filters.every((filter) => row[filter.column] === filter.value));
      if (this.inFilter) data = data.filter((row) => this.inFilter!.values.includes(row[this.inFilter!.column]));
      return { data, error: null };
    }
  }

  // A supabase-mode db client whose verified session owner is `userId`. The workspace + membership
  // rows let resolveSupabaseScope resolve ws_demo via the user's membership; the actual write-
  // capability role is read by the auth wall from the store snapshot (the demo seed), not here.
  function liveClient(userId: string) {
    const tables: Record<string, Row[]> = {
      workspaces: [{ id: "ws_demo", owner_id: "user_avenox", slug: "northwind", name: "Northwind", created_at: "2026-05-29T00:00:00.000Z" }],
      workspace_members: [{ workspace_id: "ws_demo", user_id: userId, status: "active", created_at: "2026-05-29T00:00:00.000Z" }],
      projects: [{ id: "proj_serai", workspace_id: "ws_demo", owner_id: "user_avenox", slug: "serai", name: "Serai", created_at: "2026-05-29T00:00:00.000Z" }]
    };
    return {
      auth: { getUser: async () => ({ data: { user: { id: userId } }, error: null }) },
      from: (table: string) => new FakeQuery(tables[table] ?? [])
    };
  }

  function useSession(userId: string) {
    // Register the fixture DIRECTORY (not the store file inside it) so the afterEach drain removes
    // the whole mkdtemp dir — pushing the store path only unlinked the seed and leaked the dir.
    const storeDir = mkdtempSync(join(tmpdir(), "serai-sharing-gate-"));
    tempDirs.push(storeDir);
    process.env.SERAI_STORE_PATH = join(storeDir, "store.jsonl");
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue({
      kind: "supabase",
      url: "https://example.supabase.co",
      client: liveClient(userId) as never
    });
  }

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    // Open-product precondition: this suite pins the sharing write gate (seat capability). The
    // access flag fails safe to "closed" when unset, which would deny at the actor wall first.
    // Restored by afterEach via ENV_KEYS.
    process.env.SERAI_ACCESS_MODE = "open";
    resetDbClientForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    resetDbClientForTesting();
  });

  it("rejects a read-only viewer member with 403 on grant / promote / revoke", async () => {
    useSession("user_reader");
    await expect(
      grantResourceShareRecord({ resourceKind: "memory", resourceId: "memory_surfaces", granteeWorkspaceId: "ws_partner", permission: "read" })
    ).rejects.toMatchObject({ name: "WebAuthError", status: 403 });

    useSession("user_reader");
    await expect(
      promoteResourceRecord({ resourceKind: "memory", resourceId: "memory_surfaces", toAudience: "workspace-shared" })
    ).rejects.toMatchObject({ name: "WebAuthError", status: 403 });

    useSession("user_reader");
    await expect(
      revokeResourceShareRecord({ grantId: "grant_anything" })
    ).rejects.toMatchObject({ name: "WebAuthError", status: 403 });
  });

  it("admits a write-capable member through the gate (no auth error)", async () => {
    useSession("user_avenox");
    // The write gate must not reject the workspace owner. Downstream core resolution may still
    // throw (resource shape, stateless replay) — what we pin is that NO 401/403 wall error fires.
    let caught: unknown;
    try {
      await grantResourceShareRecord({ resourceKind: "memory", resourceId: "memory_surfaces", granteeWorkspaceId: "ws_partner", permission: "read" });
    } catch (error) {
      caught = error;
    }
    expect(caught).not.toBeInstanceOf(WebAuthError);
  });
});

describe("apps/web sharing routes with a non-string body scope", () => {
  const original: Record<string, string | undefined> = {};
  const params = { params: Promise.resolve({ kind: "memory", id: "memory_surfaces" }) };
  const share = { granteeWorkspaceId: "ws_partner", permission: "read", actorId: "agent_codex" };
  const promotion = { toAudience: "workspace-shared", actorId: "agent_codex" };
  const revoke = { grantId: "grant_missing", actorId: "agent_codex" };
  const url = (path: string) => `http://localhost/api/resources/memory/memory_surfaces/${path}`;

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

  // Without a body scope these requests run in the default demo workspace: the grant and the
  // promotion succeed (201), and the revoke reaches the DAO (404 for the unknown grant).
  it.each([
    ["POST /shares", { workspaceId: 7 }, "Workspace scope must be a string."],
    ["POST /shares", { projectId: ["proj_serai"] }, "Project scope must be a string."],
    ["POST /promotions", { workspaceId: true }, "Workspace scope must be a string."],
    ["POST /promotions", { projectId: { id: "proj_serai" } }, "Project scope must be a string."],
    ["DELETE /shares", { workspaceId: ["ws_demo"] }, "Workspace scope must be a string."]
  ] as const)("%s refuses %j with 400 instead of using the default scope", async (route, scope, error) => {
    const response = route === "POST /shares"
      ? await postShare(jsonRequest(url("shares"), { ...share, ...scope }), params)
      : route === "POST /promotions"
        ? await postPromotion(jsonRequest(url("promotions"), { ...promotion, ...scope }), params)
        : await deleteShare(jsonRequest(url("shares"), { ...revoke, ...scope }, "DELETE"), params);

    expect({ status: response.status, body: await response.json() }).toEqual({ status: 400, body: { error } });
  });

  it("still reads a null body scope as absent", async () => {
    const nullScope = { workspaceId: null, projectId: null };
    const granted = await postShare(jsonRequest(url("shares"), { ...share, ...nullScope }), params);
    expect(granted.status).toBe(201);
    const promoted = await postPromotion(jsonRequest(url("promotions"), { ...promotion, ...nullScope }), params);
    expect(promoted.status).toBe(201);
    const revoked = await deleteShare(jsonRequest(url("shares"), { ...revoke, ...nullScope }, "DELETE"), params);
    expect(revoked.status).toBe(404);
  });

  it("DELETE /shares does not read the body projectId, so a non-string one is not refused", async () => {
    const revoked = await deleteShare(jsonRequest(url("shares"), { ...revoke, projectId: 7 }, "DELETE"), params);
    expect(revoked.status).toBe(404);
  });
});
