import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryHubStore, createDemoDataset } from "@serai/core";
import type { NextRequest } from "next/server";

// WEB-1 (2026-08-07 security audit, the only finding reachable anonymously): harness report
// ingestion hydrated the service-role runtime store for the workspace named INSIDE the report
// before any caller check ran. An anonymous caller could make the hub load any tenant's state,
// and time it. These cases pin the order: session wall, then the caller's own scope resolution
// (with the report's scope required to match it exactly), and only then hydration.

const mocks = vi.hoisted(() => ({
  getRequestDbClient: vi.fn(),
  loadRuntimeStore: vi.fn(),
  loadRuntimeStoreSnapshot: vi.fn()
}));

vi.mock("../lib/request-context", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/request-context")>(),
  getRequestDbClient: mocks.getRequestDbClient
}));

vi.mock("../lib/runtime-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/runtime-store")>(),
  loadRuntimeStore: mocks.loadRuntimeStore,
  loadRuntimeStoreSnapshot: mocks.loadRuntimeStoreSnapshot
}));

import { POST } from "../app/api/harness-run-reports/route";
import { ingestHarnessRunReportRecord } from "../lib/dao/triggers";
import { WebAuthError } from "../lib/actor-auth";

type Row = Record<string, unknown>;

// Visible to the authenticated member through RLS. The canonical ids are what the scope resolver
// returns; "northwind" / "serai" are the slugs a report could name instead.
const TABLES: Record<string, Row[]> = {
  workspaces: [{ id: "ws_demo", owner_id: "user_avenox", slug: "northwind", name: "Northwind", created_at: "2026-05-25T00:00:00.000Z" }],
  projects: [{ id: "proj_serai", workspace_id: "ws_demo", owner_id: "user_avenox", slug: "serai", name: "Serai", created_at: "2026-05-25T00:00:00.000Z" }],
  workspace_members: [{ workspace_id: "ws_demo", user_id: "user_avenox", status: "active", created_at: "2026-05-25T00:00:00.000Z" }]
};

function sessionClient(user: { id: string; email?: string } | null, events: string[]) {
  const query = (table: string) => {
    const filters: Array<[string, unknown]> = [];
    const builder = {
      select: () => builder,
      eq: (column: string, value: unknown) => {
        filters.push([column, value]);
        return builder;
      },
      order: () => builder,
      limit: () => builder,
      in: () => builder,
      maybeSingle: async () => ({
        data: (TABLES[table] ?? []).find((row) => filters.every(([column, value]) => row[column] === value)) ?? null,
        error: null
      })
    };
    return builder;
  };
  return {
    kind: "supabase" as const,
    url: "https://example.supabase.co",
    client: {
      auth: {
        getUser: vi.fn(async () => {
          events.push("session");
          return user
            ? { data: { user: { ...user, user_metadata: {} } }, error: null }
            : { data: { user: null }, error: { message: "no session" } };
        })
      },
      from: vi.fn((table: string) => {
        events.push(`scope:${table}`);
        return query(table);
      }),
      rpc: vi.fn(() => {
        throw new Error("harness ingest reached an RPC");
      })
    }
  };
}

function report(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: "harness-run-report.v1",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex",
    status: "succeeded",
    summary: "Harness report from a lane.",
    createdAt: "2026-05-22T12:00:00.000Z",
    ...overrides
  };
}

function post(body: string): NextRequest {
  return new Request("http://localhost/api/harness-run-reports", {
    method: "POST",
    headers: { "content-type": "application/json", "content-length": String(body.length) },
    body
  }) as NextRequest;
}

describe("harness run report ingestion gates before hydration (WEB-1)", () => {
  let events: string[];

  beforeEach(() => {
    vi.clearAllMocks();
    events = [];
    vi.stubEnv("SERAI_ACCESS_MODE", "open");
    mocks.loadRuntimeStore.mockImplementation(async () => {
      events.push("hydrate");
      return new InMemoryHubStore(createDemoDataset());
    });
    mocks.loadRuntimeStoreSnapshot.mockRejectedValue(new Error("harness ingest used the shared read snapshot"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("answers an anonymous caller 401 before reading the body, resolving scope, or hydrating", async () => {
    const db = sessionClient(null, events);
    mocks.getRequestDbClient.mockResolvedValue(db);
    // Over the route's 256 KiB bound: a route that parsed first would answer 413, not 401.
    const oversized = JSON.stringify({ report: report({ summary: "x".repeat(300 * 1024) }) });

    const response = await POST(post(oversized));

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "Authentication required." });
    expect(mocks.loadRuntimeStore).not.toHaveBeenCalled();
    expect(db.client.from).not.toHaveBeenCalled();
  });

  it("answers a closed-beta stranger 403 before scope queries or hydration", async () => {
    vi.stubEnv("SERAI_ACCESS_MODE", "closed");
    vi.stubEnv("SERAI_ACCESS_ALLOWLIST", "operator@serai.run");
    const db = sessionClient({ id: "user_stranger", email: "stranger@example.com" }, events);
    mocks.getRequestDbClient.mockResolvedValue(db);

    const response = await POST(post(JSON.stringify({ report: report() })));

    expect(response.status).toBe(403);
    expect(((await response.json()) as { error: string }).error).toMatch(/private beta/i);
    expect(mocks.loadRuntimeStore).not.toHaveBeenCalled();
    expect(db.client.from).not.toHaveBeenCalled();
  });

  it("refuses a workspace the caller cannot resolve without hydrating it", async () => {
    mocks.getRequestDbClient.mockResolvedValue(sessionClient({ id: "user_avenox" }, events));

    await expect(ingestHarnessRunReportRecord({ report: report({ workspaceId: "11111111-1111-4111-8111-111111111111" }) }))
      .rejects.toMatchObject({ status: 403, message: "Workspace not found." });
    expect(mocks.loadRuntimeStore).not.toHaveBeenCalled();
  });

  it.each([
    ["workspace", { workspaceId: "northwind" }],
    ["project", { projectId: "serai" }]
  ])("rejects a report whose %s scope differs from the resolved canonical scope, before hydrating", async (_label, overrides) => {
    mocks.getRequestDbClient.mockResolvedValue(sessionClient({ id: "user_avenox" }, events));

    const failure = await ingestHarnessRunReportRecord({ report: report(overrides) }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(WebAuthError);
    expect(failure).toMatchObject({ status: 403 });
    expect((failure as Error).message).toMatch(/^Harness report scope does not match the authorized workspace\/project\.$/);
    expect(mocks.loadRuntimeStore).not.toHaveBeenCalled();
  });

  it("hydrates only the resolved canonical scope, after the session and scope checks, for a member", async () => {
    mocks.getRequestDbClient.mockResolvedValue(sessionClient({ id: "user_avenox" }, events));

    const response = await POST(post(JSON.stringify({ report: report(), idempotencyKey: "web-1-member" })));

    expect(response.status).toBe(201);
    const payload = (await response.json()) as { receipt: { toolName: string } };
    expect(payload.receipt.toolName).toBe("hub_ingest_harness_run_report");
    // Two request-owned loads: the ingest's content store and the membership wall's separate
    // current-principal read. Both hydrate only the resolved canonical scope, and the principal
    // read names exactly its authority facets.
    expect(mocks.loadRuntimeStore).toHaveBeenCalledTimes(2);
    for (const [scopeArgument] of mocks.loadRuntimeStore.mock.calls) {
      expect(scopeArgument).toEqual({ workspaceId: "ws_demo", projectId: "proj_serai" });
    }
    expect(mocks.loadRuntimeStore.mock.calls.map(([, options]) => options))
      .toContainEqual({ sections: ["kernel", "resourceAudience"] });
    // indexOf finds the FIRST hydrate, so every load follows the session and scope checks.
    const hydrateAt = events.indexOf("hydrate");
    expect(events.indexOf("session")).toBeGreaterThanOrEqual(0);
    expect(events.indexOf("session")).toBeLessThan(hydrateAt);
    expect(events.indexOf("scope:workspaces")).toBeGreaterThanOrEqual(0);
    expect(events.indexOf("scope:workspaces")).toBeLessThan(hydrateAt);
  });
});
