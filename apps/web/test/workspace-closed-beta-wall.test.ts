import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DbClient } from "../lib/db";
import { CLOSED_BETA_DENIAL } from "../lib/access-control";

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

import {
  getWorkspaceSettings,
  renameWorkspace,
  updateWorkspaceGardenerSettings
} from "../lib/dao/workspaces";
import { PATCH as patchWorkspace } from "../app/api/workspaces/[workspaceId]/route";

const ENV_KEYS = ["SERAI_ACCESS_MODE", "SERAI_ACCESS_ALLOWLIST"] as const;
const original: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};

function closedBetaStrangerDb() {
  const tenantQuery = vi.fn(() => {
    throw new Error("closed-beta request reached a tenant query");
  });
  const getUser = vi.fn().mockResolvedValue({
    data: {
      user: {
        id: "user_existing",
        email: "stranger@example.com",
        user_metadata: {}
      }
    },
    error: null
  });
  const db = {
    kind: "supabase",
    url: "https://example.supabase.co",
    client: {
      auth: { getUser },
      from: tenantQuery
    }
  } as unknown as DbClient;
  return { db, getUser, tenantQuery };
}

function renameRequest(): Request {
  return new Request("http://localhost/api/workspaces/ws_private", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Renamed" })
  });
}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    original[key] = process.env[key];
  }
  process.env.SERAI_ACCESS_MODE = "closed";
  process.env.SERAI_ACCESS_ALLOWLIST = "operator@serai.run";
  mocks.getRequestDbClient.mockReset();
  mocks.loadRuntimeStore.mockReset().mockRejectedValue(
    new Error("closed-beta request hydrated the write runtime store")
  );
  mocks.loadRuntimeStoreSnapshot.mockReset().mockRejectedValue(
    new Error("closed-beta request hydrated the read runtime store")
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of ENV_KEYS) {
    if (original[key] === undefined) delete process.env[key];
    else process.env[key] = original[key];
  }
});

describe("workspace closed-beta session wall", () => {
  it.each([
    {
      label: "workspace settings GET",
      invoke: () => getWorkspaceSettings("ws_private")
    },
    {
      label: "gardener settings PATCH",
      invoke: () => updateWorkspaceGardenerSettings("ws_private", {
        enabled: false,
        intervalHours: 168,
        maxRecommendations: 25,
        repairAdapter: "codex/gpt-6-astra/high"
      })
    }
  ])("rejects $label before runtime hydration or tenant queries", async ({ invoke }) => {
    const { db, getUser, tenantQuery } = closedBetaStrangerDb();
    mocks.getRequestDbClient.mockResolvedValue(db);

    await expect(invoke()).resolves.toEqual({
      kind: "error",
      message: CLOSED_BETA_DENIAL,
      status: 403
    });

    expect(getUser).toHaveBeenCalledTimes(1);
    expect(mocks.loadRuntimeStore).not.toHaveBeenCalled();
    expect(mocks.loadRuntimeStoreSnapshot).not.toHaveBeenCalled();
    expect(tenantQuery).not.toHaveBeenCalled();
  });

  it("denies rename before the direct-RLS workspace mutation", async () => {
    const { db, getUser, tenantQuery } = closedBetaStrangerDb();
    mocks.getRequestDbClient.mockResolvedValue(db);

    await expect(renameWorkspace("ws_private", "Renamed")).resolves.toEqual({
      kind: "error",
      message: CLOSED_BETA_DENIAL,
      status: 403
    });

    expect(getUser).toHaveBeenCalledTimes(1);
    expect(tenantQuery).not.toHaveBeenCalled();
  });

  it("preserves the closed-beta WebAuthError as an HTTP 403 on rename", async () => {
    const { db, tenantQuery } = closedBetaStrangerDb();
    mocks.getRequestDbClient.mockResolvedValue(db);

    const response = await patchWorkspace(renameRequest(), {
      params: Promise.resolve({ workspaceId: "ws_private" })
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: CLOSED_BETA_DENIAL });
    expect(tenantQuery).not.toHaveBeenCalled();
  });
});
