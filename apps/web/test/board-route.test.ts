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
const { GET } = await import("../app/api/board/route");

describe("board API authorization and shape", () => {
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

  it("returns 404 before attempting viewer authorization while quarantined", async () => {
    mocks.authorizeWebViewer.mockRejectedValueOnce(new WebAuthError(401, "Authentication required."));

    const response = await GET(new Request("http://localhost/api/board"));

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Not found." });
    expect(mocks.authorizeWebViewer).not.toHaveBeenCalled();
  });

  it("returns 404 without loading board data even for an authorized viewer", async () => {
    const response = await GET(new Request("http://localhost/api/board"));
    const body = await response.json() as { attention: Array<Record<string, unknown>>; generatedAt: string };

    expect(response.status).toBe(404);
    expect(body.attention).toBeUndefined();
    expect(body.generatedAt).toBeUndefined();
    expect(mocks.authorizeWebViewer).not.toHaveBeenCalled();
  });
});
