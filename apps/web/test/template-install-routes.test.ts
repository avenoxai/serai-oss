import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  assertOwner: vi.fn(),
  install: vi.fn(),
  withWrite: vi.fn(),
  requireOwner: vi.fn(),
  resolveOwnerScope: vi.fn(),
  recordOwnerReceipt: vi.fn(),
  authorizeViewer: vi.fn(),
  flush: vi.fn(),
  loadStore: vi.fn()
}));

vi.mock("../lib/dao/template-install", async () => {
  const actual = await vi.importActual<typeof import("../lib/dao/template-install")>("../lib/dao/template-install");
  return {
    ...actual,
    assertTemplateInstallOwner: mocks.assertOwner,
    installPublishedTemplateWithCredentials: mocks.install
  };
});

vi.mock("../lib/web-effect", () => ({ withWebWrite: mocks.withWrite }));

vi.mock("../lib/owner-api-key-auth", async () => {
  const actual = await vi.importActual<typeof import("../lib/owner-api-key-auth")>("../lib/owner-api-key-auth");
  return {
    ...actual,
    requireOwnerApiKey: mocks.requireOwner,
    resolveOwnerApiScope: mocks.resolveOwnerScope,
    recordOwnerApiKeyReceipt: mocks.recordOwnerReceipt
  };
});

vi.mock("../lib/actor-auth", async () => {
  const actual = await vi.importActual<typeof import("../lib/actor-auth")>("../lib/actor-auth");
  return { ...actual, authorizeWebViewer: mocks.authorizeViewer };
});

vi.mock("../lib/runtime-store", () => ({
  flushRuntimeStore: mocks.flush,
  loadRuntimeStore: mocks.loadStore
}));

const { POST: sessionInstall } = await import("../app/api/templates/[slug]/install/route");
const { POST: ownerInstall } = await import("../app/api/owner/v1/templates/install/route");

const RAW_SECRET = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
const SCOPE = { source: "demo", workspaceId: "ws_demo", projectId: "proj_serai", ownerId: "user_avenox" };
const SAFE_DATA = {
  template: { slug: "credential-pack", templateVersion: "1.0.0", versionNumber: 1 },
  installId: "install_test",
  status: "installed",
  alreadyInstalled: false,
  receiptId: "receipt_install",
  stepReceiptIds: ["receipt_step"],
  vaultedSlots: ["github-composio.provider"],
  orphans: []
};

describe("template install routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.assertOwner.mockReturnValue("agent_codex");
    mocks.install.mockReturnValue(SAFE_DATA);
    mocks.withWrite.mockImplementation(async (_scope, _options, callback) => callback({
      auth: { viewer: { role: "owner" }, ownedSeatId: "agent_codex" },
      scope: SCOPE,
      store: { snapshot: () => ({}) }
    }));
    mocks.flush.mockResolvedValue(undefined);
    mocks.recordOwnerReceipt.mockResolvedValue({ id: "receipt_owner_api" });
  });

  it("runs browser installs inside the typed write effect and never echoes plaintext", async () => {
    const response = await sessionInstall(new Request(
      "http://localhost/api/templates/credential-pack/install?workspaceId=ws_demo&projectId=proj_serai",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ credentials: { "github-composio.provider": RAW_SECRET } })
      }
    ), { params: Promise.resolve({ slug: "credential-pack" }) });
    expect(response.status).toBe(201);
    const serialized = JSON.stringify(await response.json());
    expect(serialized).not.toContain(RAW_SECRET);
    expect(mocks.withWrite).toHaveBeenCalledWith(
      { kind: "ok", workspaceId: "ws_demo", projectId: "proj_serai" },
      {},
      expect.any(Function)
    );
    expect(mocks.install).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      actorId: "agent_codex",
      slug: "credential-pack",
      credentials: { "github-composio.provider": RAW_SECRET }
    }));
  });

  it("rejects browser body/query scope disagreement before authorization", async () => {
    const response = await sessionInstall(new Request(
      "http://localhost/api/templates/credential-pack/install?workspaceId=ws_demo",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceId: "foreign_workspace", credentials: {} })
      }
    ), { params: Promise.resolve({ slug: "credential-pack" }) });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "Workspace scope mismatch." });
    expect(mocks.withWrite).not.toHaveBeenCalled();
  });

  it("rejects a non-string browser body scope before authorization", async () => {
    const response = await sessionInstall(new Request(
      "http://localhost/api/templates/credential-pack/install?workspaceId=ws_demo",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceId: ["ws_demo"], credentials: {} })
      }
    ), { params: Promise.resolve({ slug: "credential-pack" }) });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Workspace scope must be a string." });
    expect(mocks.withWrite).not.toHaveBeenCalled();
  });

  it("records owner-key installs with slot names but no credential values", async () => {
    const store = {
      snapshot: () => ({
        actors: [{ id: "agent_codex", workspaceId: "ws_demo", projectId: "proj_serai", ownerId: "user_avenox" }]
      })
    };
    mocks.requireOwner.mockResolvedValue({
      source: "demo",
      ownerId: "user_avenox",
      key: { id: "key_test" },
      store
    });
    mocks.resolveOwnerScope.mockResolvedValue(SCOPE);
    mocks.authorizeViewer.mockResolvedValue({
      viewer: { role: "owner" },
      actorId: "agent_codex",
      ownedSeatId: "agent_codex",
      ownerId: "user_avenox",
      source: "demo"
    });
    const response = await ownerInstall(new Request("http://localhost/api/owner/v1/templates/install", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer sk_owner_fake" },
      body: JSON.stringify({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        slug: "credential-pack",
        credentials: { "github-composio.provider": RAW_SECRET }
      })
    }));
    expect(response.status).toBe(201);
    const serialized = JSON.stringify(await response.json());
    expect(serialized).not.toContain(RAW_SECRET);
    expect(mocks.authorizeViewer).toHaveBeenCalledOnce();
    expect(mocks.flush).toHaveBeenCalledOnce();
    expect(mocks.recordOwnerReceipt).toHaveBeenCalledWith(expect.anything(), SCOPE, {
      toolName: "owner_api_install_agent_template",
      request: {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        slug: "credential-pack",
        credentialSlots: ["github-composio.provider"]
      },
      output: SAFE_DATA
    });
    expect(JSON.stringify(mocks.recordOwnerReceipt.mock.calls[0])).not.toContain(RAW_SECRET);
  });

  it.each([
    { label: "slug", body: { workspaceId: "ws_demo", slug: 7 }, error: "slug is required." },
    { label: "workspaceId", body: { workspaceId: 7, slug: "credential-pack" }, error: "Workspace scope must be a string." },
    {
      label: "projectId",
      body: { workspaceId: "ws_demo", projectId: ["proj_serai"], slug: "credential-pack" },
      error: "Project scope must be a string."
    }
  ])("answers a non-string owner-key $label with 400 before scope resolution", async ({ body, error }) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.requireOwner.mockResolvedValue({
      source: "demo",
      ownerId: "user_avenox",
      key: { id: "key_test" },
      store: { snapshot: () => ({ actors: [] }) }
    });
    const response = await ownerInstall(new Request("http://localhost/api/owner/v1/templates/install", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer sk_owner_fake" },
      body: JSON.stringify(body)
    }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error });
    expect(mocks.resolveOwnerScope).not.toHaveBeenCalled();
    expect(mocks.install).not.toHaveBeenCalled();
  });

  it("sanitizes unexpected session install failures", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.install.mockImplementation(() => {
      throw new Error("encrypted_payloads relation leaked detail");
    });
    const response = await sessionInstall(new Request(
      "http://localhost/api/templates/credential-pack/install?workspaceId=ws_demo",
      { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }
    ), { params: Promise.resolve({ slug: "credential-pack" }) });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Could not install template." });
  });
});
