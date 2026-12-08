import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  detail: vi.fn()
}));

vi.mock("../lib/dao/templates", async () => {
  const actual = await vi.importActual<typeof import("../lib/dao/templates")>("../lib/dao/templates");
  return {
    ...actual,
    listTemplatesForWeb: mocks.list,
    getTemplateForWeb: mocks.detail
  };
});

const { GET: list } = await import("../app/api/templates/route");
const { GET: detail } = await import("../app/api/templates/[slug]/route");
const { TemplateNotFoundError } = await import("../lib/dao/templates");

describe("template read routes", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns the list envelope with request scope", async () => {
    mocks.list.mockResolvedValue({ source: "demo", scope: { workspaceId: "ws_demo" }, templates: [] });
    const response = await list(new Request("http://localhost/api/templates?workspaceId=ws_demo"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      data: { source: "demo", scope: { workspaceId: "ws_demo" }, templates: [] }
    });
    expect(mocks.list).toHaveBeenCalledWith({ workspaceId: "ws_demo", projectId: undefined });
  });

  it("returns a static 404 for inaccessible template slugs", async () => {
    mocks.detail.mockRejectedValue(new TemplateNotFoundError());
    const response = await detail(
      new Request("http://localhost/api/templates/missing?workspaceId=ws_demo"),
      { params: Promise.resolve({ slug: "missing" }) }
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Template not found." });
  });

  it("sanitizes unexpected backend failures", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.list.mockRejectedValue(new Error("relation public.agent_templates does not exist SQLSTATE 42P01"));
    const response = await list(new Request("http://localhost/api/templates?workspaceId=ws_demo"));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Could not load templates." });
  });
});
