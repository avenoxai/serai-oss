import { expectedPublicFailure } from "./helpers/public-failure";
// Route persistence fixture for the one case below that points the runtime store at an isolated
// JSONL file: the web configuration wall is evaluated as if no store path were set. Production's
// refusal of an anonymous durable store is exercised without mocks in execution-trust.test.ts.
// With SERAI_STORE_PATH unset (every other case here) the wall sees the environment unchanged.
vi.mock("../lib/data-source-coherence", async () => {
  const actual = await vi.importActual<typeof import("../lib/data-source-coherence")>("../lib/data-source-coherence");
  return { ...actual, assertCoherentDataSource: (source: Parameters<typeof actual.assertCoherentDataSource>[0]) =>
    actual.assertCoherentDataSource(source, { env: { ...process.env, SERAI_STORE_PATH: undefined } }) };
});

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StoreHydrationError } from "@serai/core";
import { GET as GETDashboard } from "../app/api/dashboards/elevation/route";
import { DELETE, GET, POST } from "../app/api/owner-elevation/route";
import { resetDbClientForTesting } from "../lib/db";
import * as runtimeStoreModule from "../lib/runtime-store";

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SERAI_STORE_PATH",
  "SERAI_FORCE_DEMO"
];

function request(method: "GET" | "POST" | "DELETE", body?: unknown, headers: HeadersInit = {}): Request {
  const payload = typeof body === "string" ? body : body ? JSON.stringify(body) : undefined;
  return new Request("http://localhost/api/owner-elevation", {
    method,
    headers: payload ? { "content-type": "application/json", ...headers } : headers,
    body: payload
  });
}

describe("apps/web /api/owner-elevation", () => {
  const original: Record<string, string | undefined> = {};
  let tempDir = "";

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    tempDir = "";
    resetDbClientForTesting();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-07T12:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    resetDbClientForTesting();
  });

  it.each([
    ["POST", POST, "targetActorId is required."],
    ["DELETE", DELETE, "grantId is required."]
  ] as const)("%s answers a null JSON body with 400 instead of throwing", async (method, handler, message) => {
    const response = await handler(request(method, "null"));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: message });
  });

  it("GET returns the demo owner-elevation posture with the owner able to manage", async () => {
    const response = await GET(request("GET"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data.source).toBe("demo");
    expect(body.data.workspaceId).toBe("ws_demo");
    expect(body.data.canManage).toBe(true);
    expect(body.data.tiers).toEqual(["build", "admin", "root"]);
    expect(body.data.agents.length).toBeGreaterThan(0);
    // Sudo mode is off for every agent by default.
    expect(body.data.agents.every((agent: { enabled: boolean }) => !agent.enabled)).toBe(true);
  });

  it("POST grants build-tier sudo mode to an agent and mints a receipt", async () => {
    const response = await POST(
      request("POST", { workspaceId: "ws_demo", projectId: "proj_serai", targetActorId: "agent_codex", tier: "build" })
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    const agent = body.data.agents.find((item: { actorId: string }) => item.actorId === "agent_codex");
    expect(agent.enabled).toBe(true);
    expect(agent.tier).toBe("build");
    expect(agent.capabilities).toContain("project.create");
    expect(agent.activeGrantId).toBeTruthy();
    expect(body.receipt.toolName).toBe("hub_grant_owner_elevation");
  });

  // Every route call builds its own runtime store, so only a file-backed store can show that a
  // grant written by one request is what the next request reads and revokes.
  it("persists a grant across route calls and then persists its revocation", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "serai-owner-elevation-route-"));
    process.env.SERAI_STORE_PATH = join(tempDir, "store.jsonl");
    resetDbClientForTesting();

    const granted = await POST(
      request("POST", { workspaceId: "ws_demo", projectId: "proj_serai", targetActorId: "agent_codex", tier: "build" })
    );
    expect(granted.status).toBe(200);
    const grantBody = await granted.json();
    const grantedAgent = grantBody.data.agents.find((item: { actorId: string }) => item.actorId === "agent_codex");
    expect(grantedAgent).toMatchObject({ enabled: true, tier: "build" });
    expect(grantedAgent.activeGrantId).toEqual(expect.any(String));

    const visible = await GET(request("GET"));
    expect(visible.status).toBe(200);
    const visibleBody = await visible.json();
    expect(visibleBody.data.agents.find((item: { actorId: string }) => item.actorId === "agent_codex")).toMatchObject({
      enabled: true,
      tier: "build",
      activeGrantId: grantedAgent.activeGrantId
    });

    const revoked = await DELETE(
      request("DELETE", { workspaceId: "ws_demo", projectId: "proj_serai", grantId: grantedAgent.activeGrantId })
    );
    expect(revoked.status).toBe(200);

    const after = await GET(request("GET"));
    expect(after.status).toBe(200);
    const afterBody = await after.json();
    const revokedAgent = afterBody.data.agents.find((item: { actorId: string }) => item.actorId === "agent_codex");
    expect(revokedAgent).toMatchObject({ enabled: false, tier: null, activeGrantId: null });
    expect(revokedAgent.grants).toContainEqual(expect.objectContaining({ id: grantedAgent.activeGrantId, status: "revoked" }));
  });

  it.each([
    {
      label: "POST",
      handler: POST,
      method: "POST" as const,
      body: { workspaceId: "ws_body", projectId: "proj_cookie", targetActorId: "agent_codex", tier: "build" }
    },
    {
      label: "DELETE",
      handler: DELETE,
      method: "DELETE" as const,
      body: { workspaceId: "ws_body", projectId: "proj_cookie", grantId: "grant_demo" }
    }
  ])("$label rejects a body workspace that disagrees with the active request scope", async ({ handler, method, body }) => {
    const response = await handler(
      request(method, body, {
        cookie: "serai_workspace_id=ws_cookie; serai_project_id=proj_cookie"
      })
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: "Workspace scope mismatch." });
  });

  it.each([
    {
      label: "POST",
      handler: POST,
      method: "POST" as const,
      body: { workspaceId: "ws_cookie", projectId: "proj_body", targetActorId: "agent_codex", tier: "build" }
    },
    {
      label: "DELETE",
      handler: DELETE,
      method: "DELETE" as const,
      body: { workspaceId: "ws_cookie", projectId: "proj_body", grantId: "grant_demo" }
    }
  ])("$label rejects a body project that disagrees with the active request scope", async ({ handler, method, body }) => {
    const response = await handler(
      request(method, body, {
        cookie: "serai_workspace_id=ws_cookie; serai_project_id=proj_cookie"
      })
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: "Project scope mismatch." });
  });

  it.each([
    {
      label: "POST",
      handler: POST,
      method: "POST" as const,
      body: { workspaceId: 7, targetActorId: "agent_codex", tier: "build" },
      error: "Workspace scope must be a string."
    },
    {
      label: "DELETE",
      handler: DELETE,
      method: "DELETE" as const,
      body: { workspaceId: "ws_demo", projectId: ["proj_serai"], grantId: "grant_demo" },
      error: "Project scope must be a string."
    }
  ])("$label refuses a non-string body scope with 400 instead of throwing", async ({ handler, method, body, error }) => {
    const response = await handler(
      request(method, body, { cookie: "serai_workspace_id=ws_demo; serai_project_id=proj_serai" })
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error });
  });

  it("POST rejects a missing targetActorId", async () => {
    const response = await POST(request("POST", { tier: "build" }));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "targetActorId is required." });
  });

  it.each([[7], [["agent_codex"]], [{ id: "agent_codex" }], [true]])(
    "POST reads a non-string targetActorId (%j) as missing: 400 instead of throwing",
    async (targetActorId) => {
      const response = await POST(request("POST", { workspaceId: "ws_demo", targetActorId, tier: "build" }));
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: "targetActorId is required." });
    }
  );

  it.each([[7], [["because"]], [{ text: "because" }], [true]])(
    "POST and DELETE refuse a non-string reason (%j) with a fixed 400 that names no runtime internals",
    async (reason) => {
      const grant = await POST(request("POST", { workspaceId: "ws_demo", targetActorId: "agent_codex", tier: "build", reason }));
      expect(grant.status).toBe(400);
      await expect(grant.json()).resolves.toEqual({ error: "reason must be a string." });

      const revoke = await DELETE(request("DELETE", { workspaceId: "ws_demo", grantId: "grant_missing", reason }));
      expect(revoke.status).toBe(400);
      await expect(revoke.json()).resolves.toEqual({ error: "reason must be a string." });

      // Nothing was granted on the way to the refusal.
      const posture = (await (await GET(request("GET"))).json()) as { data: { agents: Array<{ grants: unknown[] }> } };
      expect(posture.data.agents.every((agent) => agent.grants.length === 0)).toBe(true);
    }
  );

  it("POST rejects malformed or oversized bodies before grant processing", async () => {
    const malformed = await POST(request("POST", "{"));
    expect(malformed.status).toBe(400);
    await expect(malformed.json()).resolves.toEqual({ error: "invalid_json", failure: expectedPublicFailure("MALFORMED_REQUEST_BODY", "The request body is not valid JSON.") });

    const oversized = JSON.stringify({ targetActorId: "agent_codex", tier: "build", padding: "x".repeat(9 * 1024) });
    const response = await POST(request("POST", oversized, { "content-length": String(oversized.length) }));
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({ error: "payload_too_large", failure: expectedPublicFailure("INVALID_TOOL_INPUT", "The request body exceeds the allowed size.") });
  });

  it("POST rejects an unknown tier", async () => {
    const response = await POST(request("POST", { targetActorId: "agent_codex", tier: "superuser" }));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "tier must be one of build, admin, or root." });
  });

  it("POST refuses to grant elevation to an agent the workspace owner does not own", async () => {
    // The core chokepoint requires the target agent to belong to the workspace owner; the route
    // surfaces that as a 400 rather than a 500.
    const response = await POST(
      request("POST", { workspaceId: "ws_demo", targetActorId: "agent_does_not_exist", tier: "root" })
    );
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/known agent identity|workspace owner/);
  });

  it("DELETE rejects a missing grantId", async () => {
    const response = await DELETE(request("DELETE", {}));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "grantId is required." });
  });

  it.each([[7], [["grant_demo"]], [{ id: "grant_demo" }], [false]])(
    "DELETE reads a non-string grantId (%j) as missing: 400 instead of throwing",
    async (grantId) => {
      const response = await DELETE(request("DELETE", { workspaceId: "ws_demo", grantId }));
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: "grantId is required." });
    }
  );

  it("DELETE rejects oversized bodies before revoke processing", async () => {
    const oversized = JSON.stringify({ grantId: "grant_missing", padding: "x".repeat(9 * 1024) });
    const response = await DELETE(request("DELETE", oversized, { "content-length": String(oversized.length) }));
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({ error: "payload_too_large", failure: expectedPublicFailure("INVALID_TOOL_INPUT", "The request body exceeds the allowed size.") });
  });

  it("DELETE surfaces an unknown grant as a 400", async () => {
    const response = await DELETE(request("DELETE", { workspaceId: "ws_demo", grantId: "grant_missing" }));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/Unknown owner elevation grant/);
  });

  it("derives the grantor from the seatless session owner, ignoring any authorizer in the body", async () => {
    // The web principal is the verified session USER id (no agent seat is involved). Core derives
    // grantedBy from that principal, so a body naming someone else changes nothing. The demo store
    // is rebuilt per request, so the revoke half of this contract (a user-id principal resolving
    // to the owner for `revokedBy`) is pinned in core's owner-elevation-derived-authorizer.test.ts.
    const granted = await POST(
      request("POST", {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        targetActorId: "agent_codex",
        tier: "admin",
        grantedBy: "user_intruder"
      })
    );
    expect(granted.status).toBe(200);
    const body = await granted.json();
    const agent = body.data.agents.find((item: { actorId: string }) => item.actorId === "agent_codex");
    const grant = agent.grants.find((item: { id: string }) => item.id === agent.activeGrantId);
    expect(grant).toMatchObject({ status: "active", tier: "admin", grantedBy: "user_avenox", ownerId: "user_avenox" });
  });

  it("the DAO hands core the session principal instead of naming the grantor itself", () => {
    const source = readFileSync(new URL("../lib/dao/owner-elevation.ts", import.meta.url), "utf8");
    expect(source.match(/principalId: ownerId/g)).toHaveLength(2);
    expect(source).not.toMatch(/grantedBy:/);
    expect(source).not.toMatch(/revokedBy:/);
  });

  it("the route maps the WebAuthError owner-only/auth failures onto HTTP status", () => {
    const source = readFileSync(new URL("../app/api/owner-elevation/route.ts", import.meta.url), "utf8");
    expect(source).toContain("error instanceof WebAuthError");
    expect(source).toContain("status: error.status");
  });

  it("the DAO gates grant/revoke behind an owner-only assertion", () => {
    const source = readFileSync(new URL("../lib/dao/owner-elevation.ts", import.meta.url), "utf8");
    expect(source).toContain("Only the workspace owner can manage owner elevation.");
    expect(source).toContain("requireWrite: true");
  });

  describe("runtime-store failure text", () => {
    const RAW = 'permission denied for table "receipts" (SQLSTATE 42501)';
    const grant = () => POST(request("POST", { workspaceId: "ws_demo", targetActorId: "agent_codex", tier: "build" }));

    it("preserves governance snapshot hydration classification on the dashboard route", async () => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const loadSnapshot = runtimeStoreModule.loadRuntimeStoreSnapshot;
      vi.spyOn(runtimeStoreModule, "loadRuntimeStoreSnapshot").mockImplementation((scope, options) => {
        if (options?.sections?.includes("governance")) {
          return Promise.reject(new StoreHydrationError({ facet: "governance", table: "receipts", message: RAW }));
        }
        return loadSnapshot(scope, options);
      });
      const response = await GETDashboard(new Request("http://localhost/api/dashboards/elevation"));
      expect(response.status).toBe(500);
      const body = await response.json();
      expect(body.failure.code).toBe("STORE_HYDRATION_FAILED");
      expect(body.error).toBe("Failed to load dashboard.");
      expect(JSON.stringify(body)).not.toContain("receipts");
    });

    it.each([
      ["GET load", () => GET(request("GET")), "loadRuntimeStoreSnapshot", "Could not load owner elevation."],
      ["POST load", grant, "loadRuntimeStore", "Could not save owner elevation."],
      ["POST flush", grant, "flushRuntimeStore", "Could not save owner elevation."]
    ] as const)("does not return a %s failure", async (_label, call, fn, fixed) => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.spyOn(runtimeStoreModule, fn).mockRejectedValue(new Error(RAW));
      const response = await call();
      expect(response.status).toBe(400);
      const text = JSON.stringify(await response.json());
      expect(text).toContain(fixed);
      expect(text).not.toContain("receipts");
      expect(console.error).toHaveBeenCalled();
    });
  });
});
