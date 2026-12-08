import { readFile } from "node:fs/promises";
import { inspect } from "node:util";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { NextRequest } from "next/server";
import { DEFAULT_CODEX_FLEET_PROVIDER_ADAPTER } from "@serai/core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as workspacesDao from "../lib/dao/workspaces";
import {
  createWorkspace,
  listWorkspaces,
  renameWorkspace,
  slugifyWorkspaceName,
  validateWorkspaceGardenerSettings,
  workspaceGardenerSettingsFromRaw
} from "../lib/dao/workspaces";
import { GET as getWorkspaces, POST as postWorkspace } from "../app/api/workspaces/route";
import { GET as getWorkspaceDetail, PATCH as patchWorkspace } from "../app/api/workspaces/[workspaceId]/route";
import { resetDbClientForTesting } from "../lib/db";
import * as dbModule from "../lib/db";
import type { DbClient } from "../lib/db";


// Assembled at runtime: a credential-shaped literal must not sit in a tracked file.
const LOG_FAKE_SECRET = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
const LOG_FAKE_PASSWORD = ["FAKE", "TEST", "PASSWORD", "xxxxxxxxxxxx"].join("_");
const LOG_FAKE_DB_URL = ["postgres://serai_app", `${LOG_FAKE_PASSWORD}@db.internal:5432/serai`].join(":");
const LOG_HOSTILE = `connect to ${LOG_FAKE_DB_URL} refused for relation "public.workspaces_shadow"; upstream echoed ${LOG_FAKE_SECRET}`;

/** Everything a console spy received, Error objects (message, stack, own fields) included. */
function loggedText(spy: { mock: { calls: unknown[][] } }): string {
  return inspect(spy.mock.calls, { depth: 10, breakLength: Infinity, maxStringLength: Infinity });
}

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
async function readApp(relative: string): Promise<string> {
  return readFile(resolve(appRoot, relative), "utf8");
}

function request(url: string, init?: { method?: string; body?: unknown }): NextRequest {
  const method = init?.method ?? (init?.body ? "POST" : "GET");
  const body = init?.body !== undefined ? JSON.stringify(init.body) : undefined;
  return new Request(url, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body
  }) as NextRequest;
}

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
      },
      from: () => {
        throw new Error("Unauthenticated workspace GET must not reach table reads.");
      }
    }
  } as unknown as DbClient;
}

function supabaseWorkspaceListDb(result: { data: unknown; error: { message: string } | null }): DbClient {
  const query = {
    select: () => query,
    order: () => query,
    limit: () => query,
    then: <T>(onFulfilled: (value: typeof result) => T) => Promise.resolve(result).then(onFulfilled)
  };
  return {
    kind: "supabase",
    url: "https://example.supabase.co",
    client: {
      auth: { getUser: async () => ({ data: { user: { id: "user_avenox" } }, error: null }) },
      from: () => query
    }
  } as unknown as DbClient;
}

function supabaseWorkspaceCreateDb(
  result: { data: unknown; error: { message: string; code?: string } | null },
  options: { email?: string | null } = {}
): DbClient {
  const email = options.email === undefined ? "operator@serai.run" : options.email;
  return {
    kind: "supabase",
    url: "https://example.supabase.co",
    client: {
      auth: {
        getUser: async () => ({
          data: { user: { id: "user_avenox", email: email ?? undefined, user_metadata: {} } },
          error: null
        })
      },
      rpc: async () => result
    }
  } as unknown as DbClient;
}

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SERAI_FORCE_DEMO",
  "SUPABASE_URL",
  "SERAI_ACCESS_MODE",
  "SERAI_ACCESS_ALLOWLIST"
];

describe("lib/dao/workspaces (demo fallback)", () => {
  const original: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    resetDbClientForTesting();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    resetDbClientForTesting();
  });

  it("listWorkspaces flags demo mode when Supabase env is absent", async () => {
    const result = await listWorkspaces();
    expect(result.kind).toBe("demo");
    if (result.kind === "demo") expect(result.reason).toBe("no-supabase-env");
  });

  it("listWorkspaces returns 401 before table reads when Supabase has no user", async () => {
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue(supabaseDb(null));

    const result = await listWorkspaces();

    expect(result).toMatchObject({ kind: "error", message: "Authentication required.", status: 401 });
  });

  it("listWorkspaces denies a pre-existing non-allowlisted session while closed", async () => {
    process.env.SERAI_ACCESS_MODE = "closed";
    process.env.SERAI_ACCESS_ALLOWLIST = "operator@serai.run";
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue(supabaseWorkspaceListDb({
      data: [],
      error: null
    }));

    const result = await listWorkspaces();

    expect(result).toMatchObject({ kind: "error", status: 403 });
    if (result.kind === "error") expect(result.message).toMatch(/private beta/i);
  });

  it("listWorkspaces logs raw backend faults without echoing them to callers", async () => {
    process.env.SERAI_ACCESS_MODE = "open";
    const raw = 'relation "public.workspaces_shadow" does not exist';
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue(supabaseWorkspaceListDb({
      data: null,
      error: { message: raw }
    }));

    const result = await listWorkspaces();

    expect(result.kind).toBe("error");
    if (result.kind !== "error") return;
    expect(result.message).toBe("Could not load workspaces.");
    expect(result.message).not.toContain("workspaces_shadow");
    expect(result.status).toBe(503);
    expect(consoleError).toHaveBeenCalledWith("[workspaces.list] backend failed", { name: "object", message: raw });
  });

  it("listWorkspaces keeps a secret-bearing backend fault out of the process log (w9-web-log-redaction)", async () => {
    process.env.SERAI_ACCESS_MODE = "open";
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue(supabaseWorkspaceListDb({
      data: null,
      error: { message: LOG_HOSTILE, details: `row (${LOG_FAKE_SECRET})`, hint: LOG_FAKE_DB_URL, code: "42P01" } as { message: string }
    }));

    const result = await listWorkspaces();

    expect(JSON.stringify(result)).toBe('{"kind":"error","message":"Could not load workspaces.","status":503}');
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(consoleError.mock.calls[0]![0]).toBe("[workspaces.list] backend failed");
    expect(consoleError.mock.calls[0]![1]).toMatchObject({ name: "object", code: "42P01" });
    const text = loggedText(consoleError);
    expect(text).toContain("public.workspaces_shadow");
    expect(text).not.toContain("FAKE_TEST_TOKEN");
    expect(text).not.toContain(LOG_FAKE_PASSWORD);
  });

  it("createWorkspace rejects empty names before any backend call", async () => {
    const blank = await createWorkspace({ name: "   " });
    expect(blank.kind).toBe("error");
    if (blank.kind === "error") {
      expect(blank.message).toMatch(/required/i);
      expect(blank.status).toBe(400);
    }
  });

  it("createWorkspace refuses to persist in demo mode (durable state requires Supabase)", async () => {
    const result = await createWorkspace({ name: "Northwind" });
    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.message).toMatch(/Demo mode/i);
      expect(result.status).toBe(503);
    }
  });

  it("createWorkspace logs raw RPC faults without echoing them to callers", async () => {
    // Error-masking is defined for the OPEN product; the closed gate short-circuits earlier.
    process.env.SERAI_ACCESS_MODE = "open";
    const raw = "permission denied for function create_workspace_with_default_project";
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue(supabaseWorkspaceCreateDb({
      data: null,
      error: { message: raw }
    }));

    const result = await createWorkspace({ name: "Northwind" });

    expect(result.kind).toBe("error");
    if (result.kind !== "error") return;
    expect(result.message).toBe("Could not create workspace.");
    expect(result.message).not.toContain("permission denied");
    expect(result.status).toBe(400);
    expect(consoleError).toHaveBeenCalledWith("[workspaces.create] backend failed", { name: "object", message: raw });
  });

  it("createWorkspace answers a taken slug 409 like the owner API, without echoing the constraint", async () => {
    process.env.SERAI_ACCESS_MODE = "open";
    const duplicate = 'duplicate key value violates unique constraint "workspaces_slug_key"';
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue(supabaseWorkspaceCreateDb({
      data: null,
      error: { message: duplicate, code: "23505" }
    }));

    const result = await createWorkspace({ name: "Northwind" });

    expect(result).toEqual({ kind: "error", message: "Workspace slug already exists.", status: 409 });
    expect(consoleError).toHaveBeenCalledTimes(1);
  });

  // Provisioning a workspace is what turns a bare auth.users row into a real tenant, so this is
  // the load-bearing "new registrations are closed" check — independent of the auth callback.
  describe("createWorkspace pre-launch gate", () => {
    const successRow = {
      workspace_id: "ws_new",
      workspace_slug: "northwind",
      workspace_name: "Northwind",
      owner_id: "user_avenox",
      workspace_created_at: "2026-07-25T00:00:00.000Z",
      project_id: "pj_new",
      project_slug: "default",
      project_name: "Default"
    };

    function mockDb(email?: string | null) {
      vi.spyOn(dbModule, "getDbClient").mockResolvedValue(
        supabaseWorkspaceCreateDb({ data: [successRow], error: null }, { email })
      );
    }

    it("refuses a non-allowlisted user while closed", async () => {
      process.env.SERAI_ACCESS_MODE = "closed";
      process.env.SERAI_ACCESS_ALLOWLIST = "operator@serai.run";
      mockDb("stranger@example.com");

      const result = await createWorkspace({ name: "Northwind" });

      expect(result.kind).toBe("error");
      if (result.kind !== "error") return;
      expect(result.message).toMatch(/private beta/i);
      expect(result.status).toBe(403);
    });

    it("lets an allowlisted operator provision, case-insensitively", async () => {
      process.env.SERAI_ACCESS_MODE = "closed";
      process.env.SERAI_ACCESS_ALLOWLIST = "Operator@Serai.RUN";
      mockDb("operator@serai.run");

      const result = await createWorkspace({ name: "Northwind" });

      expect(result.kind).toBe("ok");
      if (result.kind !== "ok") return;
      expect(result.data.workspace.id).toBe("ws_new");
    });

    it("refuses a session with no email while closed", async () => {
      process.env.SERAI_ACCESS_MODE = "closed";
      process.env.SERAI_ACCESS_ALLOWLIST = "operator@serai.run";
      mockDb(null);

      const result = await createWorkspace({ name: "Northwind" });

      expect(result.kind).toBe("error");
      if (result.kind !== "error") return;
      expect(result.status).toBe(403);
    });

    it("refuses everyone when closed with no allowlist rather than failing open", async () => {
      process.env.SERAI_ACCESS_MODE = "closed";
      mockDb("operator@serai.run");

      const result = await createWorkspace({ name: "Northwind" });

      expect(result.kind).toBe("error");
      if (result.kind !== "error") return;
      expect(result.status).toBe(403);
    });

    it("defaults to closed when SERAI_ACCESS_MODE is unset", async () => {
      process.env.SERAI_ACCESS_ALLOWLIST = "operator@serai.run";
      mockDb("stranger@example.com");

      const result = await createWorkspace({ name: "Northwind" });

      expect(result.kind).toBe("error");
      if (result.kind !== "error") return;
      expect(result.status).toBe(403);
    });

    it("stops gating once the launch flag is flipped to open", async () => {
      process.env.SERAI_ACCESS_MODE = "open";
      mockDb("anyone@example.com");

      const result = await createWorkspace({ name: "Northwind" });

      expect(result.kind).toBe("ok");
    });
  });

  it("renameWorkspace rejects empty names and refuses in demo mode", async () => {
    const blank = await renameWorkspace("ws_demo", "   ");
    expect(blank.kind).toBe("error");
    if (blank.kind === "error") expect(blank.message).toMatch(/required/i);

    const demoBlocked = await renameWorkspace("ws_demo", "Renamed");
    expect(demoBlocked.kind).toBe("error");
    if (demoBlocked.kind === "error") expect(demoBlocked.message).toMatch(/Demo mode/i);
  });
});

describe("slugifyWorkspaceName", () => {
  it.each([
    ["Northwind Workspace", "northwind-workspace"],
    ["  Mixed 123 Case  ", "mixed-123-case"],
    ["../../bad slug!!", "bad-slug"],
    ["!!!", "workspace"]
  ])("normalizes %p to %p", (input, expected) => {
    expect(slugifyWorkspaceName(input)).toBe(expected);
  });

  it("caps the generated slug at 48 characters", () => {
    expect(slugifyWorkspaceName("a".repeat(200))).toHaveLength(48);
  });
});

describe("workspace gardener settings validation", () => {
  it("adapts core gardener defaults without enabling the gardener", () => {
    expect(workspaceGardenerSettingsFromRaw({})).toEqual({
      enabled: false,
      intervalHours: 168,
      maxRecommendations: 25,
      repairAdapter: DEFAULT_CODEX_FLEET_PROVIDER_ADAPTER
    });
    // Project default since 2026-09-05: codex delegate lanes (gardener repair included) run gpt-6-astra.
    expect(DEFAULT_CODEX_FLEET_PROVIDER_ADAPTER).toBe("codex/gpt-6-astra/high");
  });

  it("accepts the operator-facing gardener settings shape", () => {
    expect(validateWorkspaceGardenerSettings({
      enabled: true,
      intervalHours: 24,
      maxRecommendations: 5,
      repairAdapter: "codex/gpt-5.5/high"
    })).toEqual({
      enabled: true,
      intervalHours: 24,
      maxRecommendations: 5,
      repairAdapter: "codex/gpt-5.5/high"
    });
  });

  it.each([
    [{ enabled: false, intervalHours: 168, maxRecommendations: 25, repairAdapter: "codex/gpt-5.5/high", extra: true }, "Unknown gardener setting: extra."],
    [{ enabled: "yes", intervalHours: 168, maxRecommendations: 25, repairAdapter: "codex/gpt-5.5/high" }, "gardener.enabled must be a boolean."],
    [{ enabled: false, intervalHours: 0, maxRecommendations: 25, repairAdapter: "codex/gpt-5.5/high" }, "gardener.intervalHours must be a positive number."],
    [{ enabled: false, intervalHours: 168, maxRecommendations: -1, repairAdapter: "codex/gpt-5.5/high" }, "gardener.maxRecommendations must be a non-negative integer."],
    [{ enabled: false, intervalHours: 168, maxRecommendations: 25, repairAdapter: "" }, "gardener.repairAdapter must be a non-empty string."]
  ])("rejects invalid gardener settings with exact messages", (input, message) => {
    expect(validateWorkspaceGardenerSettings(input)).toEqual({ error: message });
  });
});

describe("/api/workspaces route source contract", () => {
  let listSrc = "";
  let detailSrc = "";
  let daoSrc = "";
  beforeAll(async () => {
    listSrc = await readApp("app/api/workspaces/route.ts");
    detailSrc = await readApp("app/api/workspaces/[workspaceId]/route.ts");
    daoSrc = await readApp("lib/dao/workspaces.ts");
  });

  it("exposes GET + POST on the list route and GET + PATCH on the detail route", () => {
    expect(listSrc).toContain("export async function GET");
    expect(listSrc).toContain("export async function POST");
    expect(detailSrc).toContain("export async function GET");
    expect(detailSrc).toContain("export async function PATCH");
  });

  it("detail GET authorizes the workspace viewer before reading the workspace row (F-WEB-WORKSPACE-SETTINGS-GET-AUTH-WALL-001)", () => {
    const start = daoSrc.indexOf("export async function getWorkspaceSettings");
    expect(start, "missing getWorkspaceSettings").toBeGreaterThanOrEqual(0);
    const body = daoSrc.slice(start, daoSrc.indexOf("\nexport ", start + 1));
    const authAt = body.indexOf("authorizeWebViewer");
    const readAt = body.indexOf('.from("workspaces")');
    expect(authAt, "getWorkspaceSettings must call authorizeWebViewer").toBeGreaterThanOrEqual(0);
    expect(readAt, "getWorkspaceSettings must read the workspaces table").toBeGreaterThanOrEqual(0);
    // The wall runs before the tenant read, never leaning solely on RLS for the boundary.
    expect(authAt).toBeLessThan(readAt);
    // Read path: a settings GET must not demand a write-capable seat (read-only seats can view).
    expect(body).not.toContain("requireWrite: true");
  });

  it("creates the workspace through the transactional RPC (RLS-gated on auth.uid())", () => {
    // The shared session wall verifies the owner and the launch allowlist before the create RPC.
    expect(daoSrc).toContain("authorizeWebSession(db)");
    expect(daoSrc).toContain('rpc("create_workspace_with_default_project"');
  });

  it("never lets the API caller set or change owner_id from a request body", () => {
    expect(daoSrc).not.toMatch(/owner_id:\s*input\.ownerId/);
    expect(daoSrc).not.toMatch(/owner_id:\s*body\.ownerId/);
  });

  it("auto-provisions an owner workspace_members row and a Default Project on create", () => {
    expect(daoSrc).toContain("create_workspace_with_default_project");
    expect(daoSrc).toContain("defaultProject");
  });

  it("sanitizes caller-provided slugs before they reach the RPC", () => {
    expect(daoSrc).toContain("slugifyWorkspaceName(input.slug ?? name)");
    expect(daoSrc).toContain("p_slug: slug");
  });

  it("keeps the rename path scoped to `name` while gardener settings patch only settings", () => {
    expect(daoSrc).toMatch(/\.update\(\{\s*name\s*\}\)/);
    expect(daoSrc).not.toMatch(/\.update\([^)]*\bslug\b/);
    expect(daoSrc).not.toMatch(/\.update\([^)]*\bowner_id\b/);
    expect(daoSrc).toContain("hub_update_workspace_gardener_settings");
    expect(daoSrc).toContain(".update({ settings: nextSettings })");
  });

  it("does not split workspace/member/project creation into separate inserts", () => {
    expect(daoSrc).not.toMatch(/from\("workspace_members"\)\.insert/);
    expect(daoSrc).not.toMatch(/from\("projects"\)\.insert/);
  });
});

describe("/api/workspaces route behavior (demo)", () => {
  const original: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    resetDbClientForTesting();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    resetDbClientForTesting();
  });

  it("GET returns the demo listWorkspaces envelope when Supabase env is absent", async () => {
    const response = await getWorkspaces(request("http://localhost/api/workspaces"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.kind).toBe("demo");
    expect(body.reason).toBe("no-supabase-env");
  });

  it("GET returns 401 when Supabase has no authenticated user", async () => {
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue(supabaseDb(null));

    const response = await getWorkspaces(request("http://localhost/api/workspaces"));
    expect(response.status).toBe(401);
    const body = await response.json();
    expect(body).toMatchObject({ kind: "error", message: "Authentication required.", status: 401 });
  });

  it("GET detail returns 401 before table reads when Supabase has no authenticated user", async () => {
    // The auth wall (F-WEB-WORKSPACE-SETTINGS-GET-AUTH-WALL-001) verifies the session via
    // auth.getUser before any workspaces read; supabaseDb(null).from() throws to prove the guard.
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue(supabaseDb(null));

    const response = await getWorkspaceDetail(
      request("http://localhost/api/workspaces/ws_x"),
      { params: Promise.resolve({ workspaceId: "ws_x" }) }
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "Authentication required." });
  });

  it("GET detail returns the demo gardener envelope when Supabase env is absent", async () => {
    const response = await getWorkspaceDetail(
      request("http://localhost/api/workspaces/ws_demo"),
      { params: Promise.resolve({ workspaceId: "ws_demo" }) }
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.kind).toBe("demo");
    expect(body.data.gardener).toMatchObject({ enabled: false });
  });

  it("POST rejects an empty body with 400 and never reaches the DAO", async () => {
    const response = await postWorkspace(request("http://localhost/api/workspaces", { body: {} }));
    expect(response.status).toBe(400);
  });

  it("POST rejects non-string create fields with 400 instead of throwing", async () => {
    const response = await postWorkspace(
      request("http://localhost/api/workspaces", { body: { name: 123, slug: { value: "northwind" } } })
    );
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toBe("Workspace name must be a string.");
  });

  it("POST surfaces the demo-write rejection with 503", async () => {
    const response = await postWorkspace(
      request("http://localhost/api/workspaces", { body: { name: "Northwind" } })
    );
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.error).toMatch(/Demo mode/i);
  });

  it.each([null, [["Renamed"]], "Renamed", 7])("PATCH answers a non-object JSON body (%j) with 400 instead of throwing", async (value) => {
    const response = await patchWorkspace(
      request("http://localhost/api/workspaces/ws_demo", { method: "PATCH", body: value }),
      { params: Promise.resolve({ workspaceId: "ws_demo" }) }
    );
    expect(response.status).toBe(400);
  });

  it("PATCH rejects an empty name with 400 and surfaces demo-mode for valid input", async () => {
    const blank = await patchWorkspace(
      request("http://localhost/api/workspaces/ws_demo", { method: "PATCH", body: {} }),
      { params: Promise.resolve({ workspaceId: "ws_demo" }) }
    );
    expect(blank.status).toBe(400);

    const demoBlocked = await patchWorkspace(
      request("http://localhost/api/workspaces/ws_demo", { method: "PATCH", body: { name: "Renamed" } }),
      { params: Promise.resolve({ workspaceId: "ws_demo" }) }
    );
    expect(demoBlocked.status).toBe(503);
    const body = await demoBlocked.json();
    expect(body.error).toMatch(/Demo mode/i);
  });

  it("PATCH logs backend faults without echoing raw Supabase details", async () => {
    const raw = "relation public.workspaces_shadow does not exist";
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(workspacesDao, "renameWorkspace").mockResolvedValue({ kind: "error", message: raw, status: 400 });

    const response = await patchWorkspace(
      request("http://localhost/api/workspaces/ws_demo", { method: "PATCH", body: { name: "Renamed" } }),
      { params: Promise.resolve({ workspaceId: "ws_demo" }) }
    );

    expect(response.status).toBe(500);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe("Failed to update workspace.");
    expect(body.error).not.toContain("workspaces_shadow");
    expect(body.error).not.toContain("relation");
    expect(consoleError).toHaveBeenCalledWith("[workspaces.detail.PATCH] failed", { name: "string", message: raw });
  });

  it("PATCH rejects non-string names with 400 instead of throwing", async () => {
    const response = await patchWorkspace(
      request("http://localhost/api/workspaces/ws_demo", { method: "PATCH", body: { name: 123 } }),
      { params: Promise.resolve({ workspaceId: "ws_demo" }) }
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Workspace name must be a string." });
  });

  it("PATCH validates gardener settings before calling the DAO", async () => {
    const response = await patchWorkspace(
      request("http://localhost/api/workspaces/ws_demo", {
        method: "PATCH",
        body: {
          gardener: {
            enabled: false,
            intervalHours: 168,
            maxRecommendations: 25,
            repairAdapter: "codex/gpt-5.5/high",
            surprise: true
          }
        }
      }),
      { params: Promise.resolve({ workspaceId: "ws_demo" }) }
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Unknown gardener setting: surprise." });
  });
});

// workspaces.id is a uuid column. Postgres refuses a non-uuid literal with 22P02 instead of answering
// "no rows", so the stub reproduces that refusal; a plain filtering stub would hide the fault.
describe("/api/workspaces/[workspaceId] PATCH malformed id against a uuid column", () => {
  const original: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const key of ["NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "NEXT_PUBLIC_SUPABASE_ANON_KEY", "SERAI_FORCE_DEMO", "SERAI_ACCESS_MODE", "SERAI_ACCESS_ALLOWLIST"]) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    process.env.SERAI_ACCESS_MODE = "open";
    resetDbClientForTesting();
    const uuid = /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
    const chain = (state: { id?: string }) => ({
      update: () => chain(state),
      eq: (_column: string, value: string) => chain({ id: value }),
      select: () => chain(state),
      single: async () =>
        state.id !== undefined && !uuid.test(state.id)
          ? { data: null, error: { code: "22P02", message: `invalid input syntax for type uuid: "${state.id}"` } }
          : { data: null, error: { code: "PGRST116", message: "no rows" } }
    });
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue({
      kind: "supabase",
      url: "https://example.supabase.co",
      client: {
        auth: { getUser: async () => ({ data: { user: { id: "user_owner", email: "owner@example.invalid", user_metadata: {} } }, error: null }) },
        from: () => chain({})
      }
    } as unknown as DbClient);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetDbClientForTesting();
  });

  it.each(["not-a-uuid", "northwind", "x".repeat(300)])("answers 404 for the id %j instead of a 500", async (workspaceId) => {
    const response = await patchWorkspace(
      request(`http://localhost/api/workspaces/${workspaceId}`, { method: "PATCH", body: { name: "Renamed" } }),
      { params: Promise.resolve({ workspaceId }) }
    );
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Workspace not found." });
  });

  // The non-uuid 404 must sit behind the session wall: a caller with no session gets the same 401
  // any other unauthenticated call gets, and the workspaces table is never touched.
  it("answers an unauthenticated caller's non-uuid id with the 401, not the 404", async () => {
    const from = vi.fn(() => {
      throw new Error("Unauthenticated workspace PATCH must not reach table writes.");
    });
    const getUser = vi.fn(async () => ({ data: { user: null }, error: { message: "no session" } }));
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue({
      kind: "supabase",
      url: "https://example.supabase.co",
      client: { auth: { getUser }, from }
    } as unknown as DbClient);

    const response = await patchWorkspace(
      request("http://localhost/api/workspaces/not-a-uuid", { method: "PATCH", body: { name: "Renamed" } }),
      { params: Promise.resolve({ workspaceId: "not-a-uuid" }) }
    );

    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 401,
      body: { error: "Authentication required." }
    });
    expect(getUser).toHaveBeenCalled();
    expect(from).not.toHaveBeenCalled();
  });
});
