import { afterEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, createResourceMarking, canReadResource } from "@serai/core";
const mocks = vi.hoisted(() => ({ db: vi.fn(), scope: vi.fn(), store: vi.fn(), auth: vi.fn() }));
vi.mock("../lib/request-context", () => ({ getRequestDbClient: mocks.db }));
vi.mock("../lib/scope-resolver", () => ({ requireWebScope: mocks.scope }));
vi.mock("../lib/request-scope", () => ({ scopeFromRequest: () => ({}), scopeFromServerCookies: async () => ({}) }));
vi.mock("../lib/runtime-store", () => ({ loadRuntimeStoreSnapshot: mocks.store }));
vi.mock("../lib/actor-auth", async () => ({ ...await vi.importActual("../lib/actor-auth"), authorizeWebViewer: mocks.auth }));
vi.mock("next/navigation", () => ({ notFound: () => { throw new Error("NEXT_HTTP_ERROR_FALLBACK;404"); } }));
import { GET } from "../app/api/board/route";
import BoardPage from "../app/app/board/page";
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.clearAllMocks(); });
describe("Board quarantine", () => {
  it.each([undefined, "1"])("does not expose another same-workspace owner's private skill (flag %s)", async (flag) => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-09-08T00:00:00Z"));
    vi.stubEnv("SERAI_ENABLE_BOARD", flag);
    const dataset = createDemoDataset();
    const workspaceId = dataset.workspaces[0]!.id;
    const secret = { ...dataset.skills[0]!, id: "private_skill_counterexample", name: "PRIVATE_OWNER_SKILL", workspaceId, projectId: undefined, status: "approved" as const };
    dataset.skills.push(secret);
    const marking = createResourceMarking({
      workspaceId, resourceKind: "skill", resourceId: secret.id,
      audience: "seat-private", seatOwnerId: "private_owner"
    });
    dataset.resourceMarkings.push(marking);
    expect(canReadResource({ viewer: { workspaceId, ownerId: "other_owner", role: "viewer" }, marking, now: new Date("2026-09-08T00:00:00Z") })).toBe(false);
    mocks.db.mockResolvedValue({ kind: "demo", reason: "explicit-demo" });
    mocks.scope.mockResolvedValue({ workspaceId });
    mocks.store.mockResolvedValue({ snapshot: () => dataset });
    mocks.auth.mockResolvedValue({ viewer: { workspaceId, ownerId: "other_owner", role: "viewer" }, actorId: "other_seat" });
    const response = await GET(new Request("http://localhost/api/board"));
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain(secret.name);
    await expect(BoardPage()).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
    expect(mocks.store).not.toHaveBeenCalled();
  });
});
