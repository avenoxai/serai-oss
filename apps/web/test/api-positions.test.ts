import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DELETE, GET, PATCH, POST } from "../app/api/positions/route";
import * as dbModule from "../lib/db";
import * as runtimeStoreModule from "../lib/runtime-store";
import { resetDbClientForTesting } from "../lib/db";

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SERAI_FORCE_DEMO",
  "SERAI_RUNTIME_MODE",
  "SERAI_STORE_PATH",
  "SERAI_ACCESS_MODE"
];

type Row = Record<string, unknown>;

class FakeQuery {
  private filters: Array<{ column: string; value: unknown }> = [];
  private inFilter?: { column: string; values: unknown[] };
  private limitCount?: number;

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

  limit(count: number) {
    this.limitCount = count;
    return this;
  }

  async maybeSingle() {
    return { data: this.result().data[0] ?? null, error: null };
  }

  then<TResult1 = { data: Row[]; error: null }, TResult2 = never>(
    onfulfilled?: ((value: { data: Row[]; error: null }) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ) {
    return Promise.resolve(this.result()).then(onfulfilled, onrejected);
  }

  private result() {
    let data = this.rows.filter((row) => this.filters.every((filter) => row[filter.column] === filter.value));
    if (this.inFilter) data = data.filter((row) => this.inFilter!.values.includes(row[this.inFilter!.column]));
    if (this.limitCount !== undefined) data = data.slice(0, this.limitCount);
    return { data, error: null };
  }
}

function liveClient(userId = "user_avenox") {
  const tables: Record<string, Row[]> = {
    workspaces: [{ id: "ws_demo", owner_id: "user_avenox", slug: "northwind", name: "Northwind" }],
    workspace_members: [{ workspace_id: "ws_demo", user_id: "user_avenox", status: "active", created_at: "2026-05-29T00:00:00.000Z" }],
    projects: []
  };
  return {
    auth: {
      getUser: async () => ({ data: { user: { id: userId } }, error: null })
    },
    from: (table: string) => new FakeQuery(tables[table] ?? [])
  };
}

function request(method: string, body?: unknown, headers: Record<string, string> = {}, url = "http://localhost/api/positions"): Request {
  return new Request(url, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined
  });
}

type Position = { key: string; label: string; source: string; status: string; baseRole: string; riskCeiling: string };
type Body = { data?: { source?: string; positions: Position[]; defaultTemplateKey?: string }; receipt?: { toolName: string }; error?: string };

describe("apps/web /api/positions", () => {
  const original: Record<string, string | undefined> = {};
  const tempDirs: string[] = [];

  function tempStorePath() {
    const dir = mkdtempSync(join(tmpdir(), "serai-positions-live-"));
    tempDirs.push(dir);
    return join(dir, "store.jsonl");
  }

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    // Open-product precondition: these routes are exercised for their live-store behavior, not
    // the pre-launch gate. The access flag fails safe to "closed" when unset, so the actor wall
    // would 403 every authenticated write before it reached the store. Restored by afterEach
    // via ENV_KEYS above.
    process.env.SERAI_ACCESS_MODE = "open";
    resetDbClientForTesting();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-29T12:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    resetDbClientForTesting();
  });

  it("GET returns the demo positions dashboard with built-in + seeded positions", async () => {
    const response = await GET(request("GET"));
    expect(response.status).toBe(200);
    const body = (await response.json()) as Body;
    expect(body.data?.positions.map((position) => position.key)).toEqual(
      expect.arrayContaining(["administrator", "contributor", "operator", "observer", "support-agent", "growth-lead"])
    );
    expect(body.data?.defaultTemplateKey).toBe("operator");
  });

  it("POST creates a position and returns it in the refreshed list with a receipt", async () => {
    const response = await POST(
      request("POST", { workspaceId: "ws_demo", label: "Night Shift", baseRole: "operator" })
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Body;
    const created = body.data?.positions.find((position) => position.key === "night-shift");
    expect(created?.source).toBe("workspace");
    expect(created?.baseRole).toBe("operator");
    expect(body.receipt?.toolName).toBe("hub_create_seat_template");
  });

  it("POST clamps the risk ceiling down to the base role", async () => {
    const response = await POST(
      request("POST", { workspaceId: "ws_demo", label: "Capped Operator", baseRole: "operator", riskCeiling: "destructive" })
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Body;
    const created = body.data?.positions.find((position) => position.key === "capped-operator");
    // operator's natural ceiling is "write" — "destructive" is clamped down.
    expect(created?.riskCeiling).toBe("write");
  });

  it("POST rejects missing label or baseRole", async () => {
    const response = await POST(request("POST", { workspaceId: "ws_demo", label: "No Role" }));
    expect(response.status).toBe(400);
  });

  it("POST rejects non-string string fields instead of throwing", async () => {
    const response = await POST(request("POST", { workspaceId: "ws_demo", label: 123, baseRole: "viewer" }));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "label must be a string." });
  });

  it("PATCH customising a built-in system position materialises a workspace override", async () => {
    const response = await PATCH(
      request("PATCH", { workspaceId: "ws_demo", key: "operator", label: "Ops Specialist" })
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Body;
    const operator = body.data?.positions.filter((position) => position.key === "operator");
    expect(operator).toHaveLength(1);
    expect(operator?.[0]?.source).toBe("workspace");
    expect(operator?.[0]?.label).toBe("Ops Specialist");
  });

  it("DELETE archives a seeded workspace position", async () => {
    const response = await DELETE(request("DELETE", { workspaceId: "ws_demo", key: "support-agent" }));
    expect(response.status).toBe(200);
    const body = (await response.json()) as Body;
    // Archived workspace positions drop out of the active set; the list now shows the
    // remaining active ones (no active "support-agent").
    expect(body.data?.positions.some((position) => position.key === "support-agent" && position.status === "active")).toBe(false);
    expect(body.receipt?.toolName).toBe("hub_update_seat_template");
  });

  it("rejects a body scope that disagrees with the cookie scope", async () => {
    const response = await POST(
      request(
        "POST",
        { workspaceId: "ws_other", label: "Mismatch", baseRole: "viewer" },
        { cookie: "serai_workspace_id=ws_demo" }
      )
    );
    expect(response.status).toBe(409);
  });

  it("GET keeps the DAO's authentication status instead of reporting 503", async () => {
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue({
      kind: "supabase",
      url: "https://example.supabase.co",
      client: {
        auth: { getUser: async () => ({ data: { user: null }, error: null }) },
        from: () => { throw new Error("table read before the auth gate"); }
      } as never
    });

    const response = await GET(request("GET"));
    expect(response.status).toBe(401);
    expect(((await response.json()) as { error?: string }).error).toBe("Authentication required.");
  });

  it("GET still reports an unclassified dashboard failure as 503", async () => {
    delete process.env.SERAI_STORE_PATH;
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue({
      kind: "supabase",
      url: "https://example.supabase.co",
      client: liveClient() as never
    });

    const response = await GET(request("GET"));
    expect(response.status).toBe(503);
  });

  it("GET answers 403 for a signed-in user with no seat in the workspace instead of throwing", async () => {
    // The workspace resolves for this user (the fake applies no RLS), so the refusal comes from the
    // viewer wall inside the DAO. It is a WebAuthError, which the route has to map to its status.
    process.env.SERAI_STORE_PATH = tempStorePath();
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue({
      kind: "supabase",
      url: "https://example.supabase.co",
      client: liveClient("user_stranger") as never
    });

    const response = await GET(request("GET", undefined, {}, "http://localhost/api/positions?workspaceId=ws_demo"));
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: "You do not have access to this workspace." });
  });

  it("POST writes live positions through the runtime store and GET reloads them", async () => {
    process.env.SERAI_STORE_PATH = tempStorePath();
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue({
      kind: "supabase",
      url: "https://example.supabase.co",
      client: liveClient() as never
    });

    const createResponse = await POST(
      request("POST", { workspaceId: "ws_demo", label: "Live Coordinator", baseRole: "admin" })
    );
    expect(createResponse.status).toBe(200);
    const createdBody = (await createResponse.json()) as Body;
    expect(createdBody.data?.source).toBe("supabase");
    expect(createdBody.data?.positions.find((position) => position.key === "live-coordinator")?.source).toBe("workspace");
    expect(createdBody.receipt?.toolName).toBe("hub_create_seat_template");

    const getResponse = await GET(request("GET", undefined, {}, "http://localhost/api/positions?workspaceId=ws_demo"));
    expect(getResponse.status).toBe(200);
    const getBody = (await getResponse.json()) as Body;
    expect(getBody.data?.source).toBe("supabase");
    expect(getBody.data?.positions.map((position) => position.key)).toContain("live-coordinator");
  });

  describe("mutation error text", () => {
    const RAW = 'permission denied for table "seat_templates" (SQLSTATE 42501)';
    const create = () => POST(request("POST", { workspaceId: "ws_demo", label: "Leak Check", baseRole: "admin" }));

    const mutate = (method: string) => method === "POST" ? create()
      : method === "PATCH" ? PATCH(request("PATCH", { key: "support-agent", label: "Leak Check" }))
      : DELETE(request("DELETE", { key: "support-agent" }));

    function useLiveStore() {
      process.env.SERAI_STORE_PATH = tempStorePath();
      vi.spyOn(dbModule, "getDbClient").mockResolvedValue({
        kind: "supabase",
        url: "https://example.supabase.co",
        client: liveClient() as never
      });
      vi.spyOn(console, "error").mockImplementation(() => undefined);
    }

    it.each(["POST", "PATCH", "DELETE"])("does not return a %s runtime-store load failure", async (method) => {
      useLiveStore();
      vi.spyOn(runtimeStoreModule, "loadRuntimeStore").mockRejectedValue(new Error(RAW));
      const response = await mutate(method);
      expect(response.status).toBe(400);
      const text = JSON.stringify(await response.json());
      expect(text).toContain("Could not save the position.");
      expect(text).not.toContain("seat_templates");
      expect(console.error).toHaveBeenCalled();
    });

    it.each(["POST", "PATCH", "DELETE"])("does not return a %s runtime-store flush failure", async (method) => {
      useLiveStore();
      vi.spyOn(runtimeStoreModule, "flushRuntimeStore").mockRejectedValue(new Error(RAW));
      const response = await mutate(method);
      expect(response.status).toBe(400);
      const text = JSON.stringify(await response.json());
      expect(text).toContain("Could not save the position.");
      expect(text).not.toContain("seat_templates");
    });

    it("still returns the durable-store refusal and core validation messages", async () => {
      vi.spyOn(dbModule, "getDbClient").mockResolvedValue({
        kind: "supabase",
        url: "https://example.supabase.co",
        client: liveClient() as never
      });
      const refused = await create();
      expect(refused.status).toBe(400);
      expect(((await refused.json()) as Body).error).toBe("Seat template mutations require a durable runtime store.");

      resetDbClientForTesting();
      vi.restoreAllMocks();
      const missing = await PATCH(request("PATCH", { key: "no-such-position", label: "x" }));
      expect(missing.status).toBe(400);
      expect(((await missing.json()) as Body).error).toBe("Unknown seat template: no-such-position");
    });
  });
});
