import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "@serai/core";

const mocks = vi.hoisted(() => ({
  getRequestDbClient: vi.fn(),
  requireWebScope: vi.fn(),
  loadRuntimeStoreSnapshot: vi.fn(),
  authorizeWebViewer: vi.fn()
}));

vi.mock("../lib/request-context", () => ({ getRequestDbClient: mocks.getRequestDbClient }));
vi.mock("../lib/scope-resolver", () => ({ requireWebScope: mocks.requireWebScope }));
vi.mock("../lib/runtime-store", () => ({ loadRuntimeStoreSnapshot: mocks.loadRuntimeStoreSnapshot }));
vi.mock("../lib/actor-auth", async () => {
  const actual = await vi.importActual<typeof import("../lib/actor-auth")>("../lib/actor-auth");
  return { ...actual, authorizeWebViewer: mocks.authorizeWebViewer };
});

const { WebAuthError } = await import("../lib/actor-auth");
const { GET } = await import("../app/api/ops-status/route");

describe("ops-status API authorization and shape", () => {
  const dataset = createDemoDataset();
  const workspaceId = dataset.workspaces[0]!.id;
  const projectId = dataset.projects.find((project) => project.workspaceId === workspaceId)?.id;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getRequestDbClient.mockResolvedValue({ kind: "demo", reason: "explicit-demo" });
    mocks.requireWebScope.mockResolvedValue({ source: "demo", workspaceId, projectId });
    mocks.loadRuntimeStoreSnapshot.mockResolvedValue({ snapshot: () => dataset });
    mocks.authorizeWebViewer.mockResolvedValue({ viewer: { role: "owner" }, actorId: dataset.actors[0]!.id, source: "demo" });
  });

  it("returns 401 when authorizeWebViewer rejects the request", async () => {
    mocks.authorizeWebViewer.mockRejectedValueOnce(new WebAuthError(401, "Authentication required."));

    const response = await GET(new Request("http://localhost/api/ops-status"));

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "Authentication required." });
    expect(mocks.authorizeWebViewer).toHaveBeenCalledOnce();
  });

  it("returns six exact OpsStatusRow keys after authorization", async () => {
    const response = await GET(new Request("http://localhost/api/ops-status"));
    const body = await response.json() as { rows: Array<{ key: string }> };

    expect(response.status).toBe(200);
    expect(body.rows.map((row) => row.key)).toEqual([
      "serving",
      "supabase",
      "sync",
      "scheduler-janitor",
      "fleets",
      "dependencies"
    ]);
    expect(mocks.authorizeWebViewer).toHaveBeenCalledOnce();
  });
});
