import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, createHubToken, InMemoryHubStore, verifyHubToken, type HubTokenClaims } from "@serai/core";
import {
  LEGACY_HUB_TOKEN_SCOPE_FLAG,
  legacyHubTokenScopeTelemetry,
  resetLegacyHubTokenScopeTelemetryForTests,
  resolveEffectiveMcpScope
} from "../src/effective-scope.js";

const SECRET = "sec-02-effective-scope-test-secret";

function claimsFor(input: { projectId?: string; scopeMode?: "project" | "workspace-global" } = {}) {
  return verifyHubToken(createHubToken({
    secret: SECRET,
    userId: "user_avenox",
    workspaceId: "ws_demo",
    projectId: input.projectId,
    actorId: "agent_codex",
    enrollmentId: "enroll_codex_demo",
    scopeMode: input.scopeMode,
    expiresInSeconds: 300
  }).token, SECRET);
}

function legacyClaims(ttlSeconds = 300): HubTokenClaims {
  const issuedAt = 1_786_472_000;
  return {
    aud: "authenticated",
    role: "authenticated",
    iss: "serai",
    sub: "user_avenox",
    workspace_id: "ws_demo",
    actor_id: "agent_codex",
    iat: issuedAt,
    exp: issuedAt + ttlSeconds,
    jti: `legacy-sec02-${ttlSeconds}`
  };
}

describe("resolveEffectiveMcpScope", () => {
  beforeEach(() => {
    resetLegacyHubTokenScopeTelemetryForTests();
    vi.restoreAllMocks();
  });

  it("derives an omitted request project from the current durable actor binding", async () => {
    const scope = await resolveEffectiveMcpScope({
      store: new InMemoryHubStore(createDemoDataset()),
      claims: claimsFor(),
      request: {},
      projectSource: "request",
      surface: "codex"
    });

    expect(scope).toMatchObject({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      enrollmentId: "enroll_codex_demo",
      legacyCompatibilityUsed: false
    });
  });

  it("accepts a repo-bound same-workspace project when the durable actor has no project pin", async () => {
    const dataset = createDemoDataset();
    const actor = dataset.actors.find((item) => item.id === "agent_codex")!;
    delete actor.projectId;
    const store = new InMemoryHubStore(dataset);
    const scopeExists = vi.spyOn(store, "scopeExists");

    const scope = await resolveEffectiveMcpScope({
      store,
      claims: claimsFor({ projectId: "proj_avenoxos" }),
      request: { projectId: "proj_avenoxos" },
      projectSource: "repo-binding",
      surface: "codex"
    });

    expect(scope).toMatchObject({
      workspaceId: "ws_demo",
      projectId: "proj_avenoxos",
      actorId: "agent_codex"
    });
    expect(scopeExists).toHaveBeenCalledWith({
      workspaceId: "ws_demo",
      projectId: "proj_avenoxos"
    });
  });

  it("rejects an HTTP request-selected project when the durable actor has no project pin", async () => {
    const dataset = createDemoDataset();
    const actor = dataset.actors.find((item) => item.id === "agent_codex")!;
    delete actor.projectId;

    await expect(resolveEffectiveMcpScope({
      store: new InMemoryHubStore(dataset),
      claims: claimsFor({ projectId: "proj_avenoxos" }),
      request: { projectId: "proj_avenoxos" },
      projectSource: "request",
      surface: "codex"
    })).rejects.toThrow("Hub token project mismatch: actor is bound to no project.");
  });

  it("rejects a project claim that differs from the durable actor project", async () => {
    await expect(resolveEffectiveMcpScope({
      store: new InMemoryHubStore(createDemoDataset()),
      claims: claimsFor({ projectId: "proj_avenoxos" }),
      request: { projectId: "proj_avenoxos" },
      projectSource: "repo-binding",
      surface: "codex"
    })).rejects.toThrow("Hub token project mismatch: actor is bound to proj_serai.");
  });

  it("rejects a repo-bound project that belongs to a different workspace", async () => {
    const dataset = createDemoDataset();
    const actor = dataset.actors.find((item) => item.id === "agent_codex")!;
    delete actor.projectId;
    dataset.workspaces.push({
      ...dataset.workspaces[0]!,
      id: "ws_other",
      slug: "other",
      name: "Other"
    });
    dataset.projects.push({
      ...dataset.projects[0]!,
      id: "proj_other",
      workspaceId: "ws_other",
      slug: "other",
      name: "Other"
    });

    await expect(resolveEffectiveMcpScope({
      store: new InMemoryHubStore(dataset),
      claims: claimsFor({ projectId: "proj_other" }),
      request: { projectId: "proj_other" },
      projectSource: "repo-binding",
      surface: "codex"
    })).rejects.toThrow("Project proj_other is not available in workspace ws_demo.");
  });

  it("fails closed when a repo-bound project for a projectless actor cannot be validated", async () => {
    const dataset = createDemoDataset();
    const actor = dataset.actors.find((item) => item.id === "agent_codex")!;
    delete actor.projectId;
    const store = new InMemoryHubStore(dataset);
    Object.defineProperty(store, "scopeExists", { value: undefined });

    await expect(resolveEffectiveMcpScope({
      store,
      claims: claimsFor({ projectId: "proj_avenoxos" }),
      request: { projectId: "proj_avenoxos" },
      projectSource: "repo-binding",
      surface: "codex"
    })).rejects.toThrow("Hub token project mismatch: actor is bound to no project.");
  });

  it("does not infer cross-project authority from actor capability when the token is project-scoped", async () => {
    const dataset = createDemoDataset();
    const actor = dataset.actors.find((item) => item.id === "agent_codex")!;
    actor.capabilities = [...actor.capabilities, "workspace-global"];

    await expect(resolveEffectiveMcpScope({
      store: new InMemoryHubStore(dataset),
      claims: claimsFor({ scopeMode: "project" }),
      request: { projectId: "proj_avenoxos" },
      projectSource: "request",
      surface: "codex"
    })).rejects.toThrow(/project mismatch/i);
  });

  it("permits cross-project scope only when both token mode and reviewed actor capability are explicit", async () => {
    const dataset = createDemoDataset();
    const actor = dataset.actors.find((item) => item.id === "agent_codex")!;
    actor.capabilities = [...actor.capabilities, "workspace-global"];

    const scope = await resolveEffectiveMcpScope({
      store: new InMemoryHubStore(dataset),
      claims: claimsFor({ scopeMode: "workspace-global" }),
      request: { projectId: "proj_avenoxos" },
      projectSource: "request",
      surface: "codex"
    });

    expect(scope.projectId).toBe("proj_avenoxos");
    expect(scope.capabilities).toContain("workspace-global");
  });

  it("rejects workspace-global token mode when the durable actor lacks the capability", async () => {
    await expect(resolveEffectiveMcpScope({
      store: new InMemoryHubStore(createDemoDataset()),
      claims: claimsFor({ scopeMode: "workspace-global" }),
      request: { projectId: "proj_avenoxos" },
      projectSource: "request",
      surface: "codex"
    })).rejects.toThrow(/lacks the reviewed workspace-global capability/i);
  });

  it("rejects a revoked durable enrollment", async () => {
    const dataset = createDemoDataset();
    dataset.agentEnrollments.find((item) => item.id === "enroll_codex_demo")!.status = "revoked";

    await expect(resolveEffectiveMcpScope({
      store: new InMemoryHubStore(dataset),
      claims: claimsFor(),
      request: {},
      projectSource: "request",
      surface: "codex"
    })).rejects.toThrow(/has been revoked/i);
  });

  it("accepts a short-lived legacy token with server-side project derivation and a counted warning", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const scope = await resolveEffectiveMcpScope({
      store: new InMemoryHubStore(createDemoDataset()),
      claims: legacyClaims(),
      request: {},
      projectSource: "request",
      surface: "codex",
      env: {}
    });

    expect(scope.projectId).toBe("proj_serai");
    expect(scope.legacyCompatibilityUsed).toBe(true);
    expect(legacyHubTokenScopeTelemetry()).toEqual({ acceptedCount: 1 });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/accepted legacy hub-token scope contract; count=1/));
  });

  it("rejects legacy tokens above the TTL ceiling or when compatibility is disabled", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    await expect(resolveEffectiveMcpScope({
      store,
      claims: legacyClaims(301),
      request: {},
      projectSource: "request",
      surface: "codex",
      env: {}
    })).rejects.toThrow(/maximum TTL of 300 seconds/i);
    await expect(resolveEffectiveMcpScope({
      store,
      claims: legacyClaims(),
      request: {},
      projectSource: "request",
      surface: "codex",
      env: { [LEGACY_HUB_TOKEN_SCOPE_FLAG]: "0" }
    })).rejects.toThrow(/compatibility is disabled/i);
    expect(legacyHubTokenScopeTelemetry()).toEqual({ acceptedCount: 0 });
  });

  it("does not treat an unknown scope contract version as legacy", async () => {
    const claims = { ...legacyClaims(), scope_contract: "serai.hub-token.scope.v999" } as unknown as HubTokenClaims;
    await expect(resolveEffectiveMcpScope({
      store: new InMemoryHubStore(createDemoDataset()),
      claims,
      request: {},
      projectSource: "request",
      surface: "codex",
      env: {}
    })).rejects.toThrow(/scope contract .* is not supported/i);
    expect(legacyHubTokenScopeTelemetry()).toEqual({ acceptedCount: 0 });
  });

  it.each(["workspaceId", "projectId", "actorId"] as const)("rejects supplied malformed %s before durable reads", async (field) => {
    for (const value of ["", "   ", "\t", 0, false, null, {}, []]) {
      const store = new InMemoryHubStore(createDemoDataset());
      const access = vi.spyOn(store, "listAgentEnrollments");
      await expect(resolveEffectiveMcpScope({
        store,
        claims: claimsFor(),
        request: { [field]: value } as { workspaceId?: string; projectId?: string; actorId?: string },
        projectSource: "request",
        surface: "codex"
      })).rejects.toThrow(new RegExp(`${field}.*non-empty string`, "i"));
      expect(access).not.toHaveBeenCalled();
    }
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1])("rejects an invalid legacy TTL %s before durable reads", async (ttl) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const access = vi.spyOn(store, "listAgentEnrollments");
    await expect(resolveEffectiveMcpScope({
      store,
      claims: legacyClaims(ttl),
      request: {},
      projectSource: "request",
      surface: "codex",
      env: {}
    })).rejects.toThrow(/TTL/i);
    expect(access).not.toHaveBeenCalled();
    expect(legacyHubTokenScopeTelemetry()).toEqual({ acceptedCount: 0 });
  });


  it.each(["", "   ", 42, null])("rejects malformed signed actor binding %s before durable reads", async (actorId) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const read = vi.spyOn(store, "listAgentEnrollments");
    await expect(resolveEffectiveMcpScope({
      store,
      claims: { ...claimsFor(), actor_id: actorId } as HubTokenClaims,
      request: {},
      projectSource: "request",
      surface: "codex"
    })).rejects.toThrow(/durable actor binding/i);
    expect(read).not.toHaveBeenCalled();
  });

});
