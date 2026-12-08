import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getRequestDbClient: vi.fn(),
  resolveWebScope: vi.fn(),
  authorizeWebSession: vi.fn()
}));

vi.mock("../lib/request-context", () => ({ getRequestDbClient: mocks.getRequestDbClient }));
vi.mock("../lib/scope-resolver", () => ({ resolveWebScope: mocks.resolveWebScope }));
vi.mock("../lib/actor-auth", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/actor-auth")>(),
  authorizeWebSession: mocks.authorizeWebSession
}));

import { createProject } from "../lib/dao/projects";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolveWebScope.mockResolvedValue({ source: "supabase", workspaceId: "ws_user", projectId: "proj_user" });
});

afterEach(() => {
  vi.restoreAllMocks();
});

// POST /api/projects answers createProject's message verbatim, so a non-conflict insert fault
// must be logged and replaced by a fixed message, as listProjects does.
function insertClient(error: { code?: string; message: string }) {
  const query = {
    insert: () => query,
    select: () => query,
    single: () => Promise.resolve({ data: null, error })
  };
  return { from: () => query };
}

describe("createProject backend-error sanitization", () => {
  it("replaces a PostgREST insert fault with a fixed message and logs the raw one", async () => {
    const raw = 'new row violates row-level security policy for table "projects"';
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.authorizeWebSession.mockResolvedValue("user_1");
    mocks.getRequestDbClient.mockResolvedValue({ kind: "supabase", client: insertClient({ code: "42501", message: raw }) });

    const result = await createProject({ name: "Ops", workspaceId: "ws_user" });

    expect(result).toEqual({ kind: "error", message: "Could not create project." });
    expect(consoleError).toHaveBeenCalledWith("[projects.create] insert failed", expect.objectContaining({ message: raw }));
  });
});
