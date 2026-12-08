import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, type HubDataset, type ScratchpadNote } from "@serai/core";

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
const { GET } = await import("../app/api/scratchpad/route");

function note(dataset: HubDataset, overrides: Partial<ScratchpadNote>): ScratchpadNote {
  const workspaceId = dataset.workspaces[0]!.id;
  const projectId = dataset.projects.find((project) => project.workspaceId === workspaceId)!.id;
  return {
    id: "scratchpad-route-note",
    workspaceId,
    projectId,
    scope: "project",
    ownerId: dataset.workspaces[0]!.ownerId,
    createdBy: dataset.actors[0]!.id,
    surface: "codex",
    runtimeFamily: "coding-agent",
    kind: "bug",
    area: "tool:hub.invoke",
    severity: "medium",
    status: "open",
    title: "Recurrent tool timeout",
    body: "The tool timed out repeatedly.",
    labels: ["reliability", "tooling"],
    occurrenceCount: 4,
    firstSeenAt: "2026-07-20T12:00:00.000Z",
    lastSeenAt: "2026-07-23T12:00:00.000Z",
    reporterActorIds: [dataset.actors[0]!.id],
    reporterSurfaces: ["codex"],
    relatedNoteIds: [],
    sourceReceiptIds: [],
    createdAt: "2026-07-20T12:00:00.000Z",
    updatedAt: "2026-07-23T12:00:00.000Z",
    ...overrides
  };
}

describe("scratchpad API authorization and filter plumbing", () => {
  const dataset = createDemoDataset();
  const workspaceId = dataset.workspaces[0]!.id;
  const projectId = dataset.projects.find((project) => project.workspaceId === workspaceId)!.id;

  beforeEach(() => {
    vi.clearAllMocks();
    dataset.scratchpadNotes = [
      note(dataset, {}),
      note(dataset, {
        id: "scratchpad-plain",
        area: "web",
        title: "Plain scratchpad bug"
      }),
      note(dataset, {
        id: "scratchpad-duplicate",
        duplicateOfId: "scratchpad-route-note",
        title: "Folded duplicate"
      })
    ];
    mocks.getRequestDbClient.mockResolvedValue({ kind: "demo", reason: "explicit-demo" });
    mocks.requireWebScope.mockResolvedValue({ source: "demo", workspaceId, projectId });
    mocks.loadRuntimeStoreSnapshot.mockResolvedValue({ snapshot: () => dataset });
    mocks.authorizeWebViewer.mockResolvedValue({
      viewer: { role: "owner" },
      actorId: dataset.actors[0]!.id,
      source: "demo"
    });
  });

  it("fails closed when authorizeWebViewer rejects the service-role-backed read", async () => {
    mocks.authorizeWebViewer.mockRejectedValueOnce(new WebAuthError(401, "Authentication required."));

    const response = await GET(new Request(`http://localhost/api/scratchpad?workspaceId=${workspaceId}`));

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "Authentication required." });
    expect(mocks.authorizeWebViewer).toHaveBeenCalledOnce();
  });

  it.each([
    ["", 1], ["active", 1], ["all", 3], ["resolved", 1]
  ])("projects the %s lifecycle selector without changing retained records", async (status, expected) => {
    dataset.scratchpadNotes[0]!.status = "resolved";
    const before = structuredClone(dataset.scratchpadNotes);
    const response = await GET(new Request(`http://localhost/api/scratchpad?workspaceId=${workspaceId}&projectId=${projectId}${status ? `&status=${status}` : ""}`));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.data.notes).toHaveLength(expected);
    if (!status || status === "active") expect(body.data.stats.total).toBe(1);
    expect(dataset.scratchpadNotes).toEqual(before);
  });

  it("passes every DTO facet through after authorization", async () => {
    const search = new URLSearchParams({
      workspaceId,
      projectId,
      surface: "codex",
      face: "tool-issue",
      kind: "bug",
      status: "open",
      labels: "reliability,tooling",
      severity: "medium",
      minOccurrenceCount: "3",
      updatedSince: "2026-07-22T00:00:00.000Z",
      canonicalOnly: "true"
    });

    const response = await GET(new Request(`http://localhost/api/scratchpad?${search.toString()}`));
    const body = await response.json() as {
      data: { notes: Array<Record<string, unknown>>; groups: Array<Record<string, unknown>> };
    };

    expect(response.status).toBe(200);
    expect(mocks.authorizeWebViewer).toHaveBeenCalledOnce();
    expect(body.data.notes).toHaveLength(1);
    expect(body.data.notes[0]).toMatchObject({
      id: "scratchpad-route-note",
      face: "tool-issue",
      labels: ["reliability", "tooling"],
      occurrenceCount: 4
    });
    expect(body.data.groups).toHaveLength(1);
  });

  it.each(["2026-07-22", "2026-07-22T00:00:00", "July 22, 2026", "-000001-01-01T00:00:00.000Z"])(
    "keeps reading a loosely written updatedSince (%s) as an instant instead of failing the request",
    async (updatedSince) => {
      const search = new URLSearchParams({ workspaceId, projectId, status: "all", updatedSince });
      const response = await GET(new Request(`http://localhost/api/scratchpad?${search.toString()}`));
      const body = await response.json() as { data: { notes: Array<Record<string, unknown>> } };

      expect(response.status).toBe(200);
      expect(body.data.notes).toHaveLength(3);
    }
  );
});
