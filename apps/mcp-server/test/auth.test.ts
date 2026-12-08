import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDemoDataset, createHubToken, hashSecret, InMemoryHubStore, UnknownWorkspaceError } from "@serai/core";
import { ensureMcpHubTokenFromAgentConfig, resolveLocalMcpAgentToken } from "../src/agent-token-bootstrap.js";
import { assertMcpActorOwner, authenticateMcpRequest } from "../src/auth.js";
import { validateTunnelOAuth } from "../src/oauth.js";
import { resolveOwnerElevationAuthorizer } from "../src/tools/elevation.js";

// Obvious test secret — never a real value (test discipline #8).
const SECRET = "test-jwt-secret-value-not-real";

describe("authenticateMcpRequest (dogfood-recon R4)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-01T00:00:00Z"));
    // A configured secret makes hub-token auth REQUIRED by default (hubTokenAuthIsRequired).
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", SECRET);
    vi.stubEnv("SERAI_HUB_TOKEN", "");
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  function mint(opts: { workspaceId: string; projectId?: string; actorId?: string; expiresInSeconds?: number }): string {
    return createHubToken({
      secret: SECRET,
      userId: "user_owner",
      workspaceId: opts.workspaceId,
      projectId: opts.projectId,
      actorId: opts.actorId,
      expiresInSeconds: opts.expiresInSeconds ?? 900
    }).token;
  }

  it("derives workspace and actor from the token claims when the caller omits them", () => {
    const token = mint({ workspaceId: "ws_x", actorId: "actor_a" });
    const result = authenticateMcpRequest({ hubToken: token }, []);
    expect(result.workspaceId).toBe("ws_x");
    expect(result.actorId).toBe("actor_a");
    expect(result.claims).toBeDefined();
  });

  it("derives project from project-bound token claims when the caller omits it", () => {
    const token = mint({ workspaceId: "ws_x", projectId: "proj_a", actorId: "actor_a" });
    const input = { hubToken: token };
    const result = authenticateMcpRequest(input, []);
    expect(result.workspaceId).toBe("ws_x");
    expect(result.projectId).toBe("proj_a");
    expect(result.actorId).toBe("actor_a");
    expect(input).toMatchObject({ projectId: "proj_a" });
  });

  it("returns the explicit workspaceId with no claims when auth is not configured (no token)", () => {
    vi.stubEnv("SERAI_ALLOW_UNAUTHENTICATED_HUB", "1");
    const result = authenticateMcpRequest({ workspaceId: "ws_x", actorId: "actor_a" }, []);
    expect(result).toEqual({ workspaceId: "ws_x", actorId: "actor_a" });
    expect(result.claims).toBeUndefined();
  });
  it("throws when no token is presented and hub-token auth is required", () => {
    expect(() => authenticateMcpRequest({}, [])).toThrow(
      /Hub token is required for MCP auth, but SERAI_HUB_TOKEN is not set/
    );
    expect(() => authenticateMcpRequest({}, [])).toThrow(/hub report-tool-issue/);
  });

  it("fails closed (no ws_demo) when auth is not configured but workspaceId is omitted", () => {
    vi.stubEnv("SERAI_ALLOW_UNAUTHENTICATED_HUB", "1");
    expect(() => authenticateMcpRequest({}, [])).toThrow(
      /workspaceId is required when hub-token auth is not configured\./
    );
  });

  it("throws when a supplied workspaceId disagrees with the token claim", () => {
    const token = mint({ workspaceId: "ws_x", actorId: "actor_a" });
    expect(() => authenticateMcpRequest({ hubToken: token, workspaceId: "ws_other" }, [])).toThrow(
      /Hub token workspace mismatch: token is bound to ws_x\./
    );
  });

  it("throws when a supplied projectId disagrees with a project-bound token claim", () => {
    const token = mint({ workspaceId: "ws_x", projectId: "proj_a", actorId: "actor_a" });
    expect(() =>
      authenticateMcpRequest({ hubToken: token, workspaceId: "ws_x", projectId: "proj_other" }, [])
    ).toThrow(/Hub token project mismatch: token is bound to proj_a\./);
  });

  it("throws when a supplied actorId disagrees with the token claim", () => {
    const token = mint({ workspaceId: "ws_x", actorId: "actor_a" });
    expect(() =>
      authenticateMcpRequest({ hubToken: token, workspaceId: "ws_x", actorId: "actor_wrong" }, [])
    ).toThrow(/Hub token actor mismatch/);
  });

  it("throws on an expired token", () => {
    const token = mint({ workspaceId: "ws_x", expiresInSeconds: 60 });
    vi.setSystemTime(new Date("2026-03-01T00:05:00Z")); // 5 min later, past the 60s exp
    expect(() => authenticateMcpRequest({ hubToken: token }, [])).toThrow(/expired/i);
  });

  it.each(["exp", "iat"] as const)("rejects signed malformed %s before deriving request scope", (claim) => {
    const token = mint({ workspaceId: "ws_x", projectId: "proj_a", actorId: "actor_a" });
    const [header, payload] = token.split(".") as [string, string, string];
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    for (const value of ["not-a-date", "9999999999", true, [], {}]) {
      const body = Buffer.from(JSON.stringify({ ...claims, [claim]: value })).toString("base64url");
      const unsigned = `${header}.${body}`;
      const signed = `${unsigned}.${createHmac("sha256", SECRET).update(unsigned).digest("base64url")}`;
      const input = { hubToken: signed };
      expect(() => authenticateMcpRequest(input, [])).toThrow(/Hub token must be encoded with finite numeric iat and exp claims\./);
      expect(input).not.toHaveProperty("projectId");
      expect(validateTunnelOAuth(`Bearer ${signed}`, { required: true, jwtSecret: SECRET })).toEqual({
        ok: false,
        status: 401,
        error: "Invalid tunnel OAuth token: Hub token must be encoded with finite numeric iat and exp claims."
      });
    }
  });

  it("does not assert the actor binding when the caller omits actorId (claim actor flows through)", () => {
    const token = mint({ workspaceId: "ws_x", actorId: "actor_a" });
    const result = authenticateMcpRequest({ hubToken: token }, []);
    expect(result.actorId).toBe("actor_a");
  });
});

describe("MCP agent-token bootstrap", () => {
  const agentToken = "sat_test_mcp_bootstrap_agent_token";
  let homeDir: string;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-01T00:00:00Z"));
    homeDir = mkdtempSync(join(tmpdir(), "serai-mcp-auth-"));
    mkdirSync(join(homeDir, ".serai"), { recursive: true });
    writeFileSync(join(homeDir, ".serai", "agent.codex.json"), `${JSON.stringify({
      token: agentToken,
      agentId: "agent_codex",
      enrollmentId: "enroll_codex_test",
      surface: "codex",
      hubUrl: "https://app.serai.run",
      createdAt: "2026-03-01T00:00:00.000Z"
    }, null, 2)}\n`);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(homeDir, { recursive: true, force: true });
  });

  it("mints a process-local hub token from the surface agent config", async () => {
    const dataset = createDemoDataset();
    dataset.agentEnrollments = [{
      id: "enroll_codex_test",
      agentId: "agent_codex",
      tokenHash: hashSecret(agentToken),
      tokenPreview: "…test",
      status: "claimed",
      claimExpiresAt: "2026-03-01T01:00:00.000Z",
      claimedBy: "user_avenox",
      claimedWorkspaceId: "ws_demo",
      createdAt: "2026-03-01T00:00:00.000Z",
      claimedAt: "2026-03-01T00:00:00.000Z"
    }];
    const env = {
      SERAI_HUB_TOKEN_SECRET: SECRET,
      SERAI_MCP_SURFACE: "codex"
    } as NodeJS.ProcessEnv;

    const result = await ensureMcpHubTokenFromAgentConfig({
      store: new InMemoryHubStore(dataset),
      homeDir,
      env
    });
    expect(result).toMatchObject({
      status: "minted",
      surface: "codex",
      workspaceId: "ws_demo",
      actorId: "agent_codex"
    });
    expect(env.SERAI_HUB_TOKEN).toBeTruthy();
    const auth = authenticateMcpRequest({}, dataset.actors, env);
    expect(auth.workspaceId).toBe("ws_demo");
    expect(auth.actorId).toBe("agent_codex");
    expect(auth.projectId).toBe("proj_serai");
    expect(auth.claims?.project_id).toBe("proj_serai");
    expect(auth.claims?.enrollment_id).toBe("enroll_codex_test");
    expect(auth.claims?.scope_contract).toBe("serai.hub-token.scope.v2");
  });

  it("mints for a registered secondary surface on a multi-surface actor", async () => {
    writeFileSync(join(homeDir, ".serai", "agent.claude-code.json"), `${JSON.stringify({
      token: agentToken,
      agentId: "agent_codex",
      enrollmentId: "enroll_codex_test",
      surface: "claude-code",
      hubUrl: "https://app.serai.run",
      createdAt: "2026-03-01T00:00:00.000Z"
    }, null, 2)}\n`);
    const dataset = createDemoDataset();
    const actor = dataset.actors.find((item) => item.id === "agent_codex");
    if (!actor) throw new Error("demo dataset has no Codex actor");
    actor.metadata = { ...(actor.metadata ?? {}), surfaces: ["codex", "claude-code"] };
    dataset.agentEnrollments = [{
      id: "enroll_codex_test",
      agentId: "agent_codex",
      tokenHash: hashSecret(agentToken),
      tokenPreview: "…test",
      status: "claimed",
      claimExpiresAt: "2026-03-01T01:00:00.000Z",
      claimedBy: "user_avenox",
      claimedWorkspaceId: "ws_demo",
      createdAt: "2026-03-01T00:00:00.000Z",
      claimedAt: "2026-03-01T00:00:00.000Z"
    }];
    const env = {
      SERAI_HUB_TOKEN_SECRET: SECRET,
      SERAI_MCP_SURFACE: "claude-code"
    } as NodeJS.ProcessEnv;

    const result = await ensureMcpHubTokenFromAgentConfig({
      store: new InMemoryHubStore(dataset),
      homeDir,
      env
    });

    expect(result).toMatchObject({
      status: "minted",
      surface: "claude-code",
      workspaceId: "ws_demo",
      actorId: "agent_codex"
    });
    expect(env.SERAI_HUB_TOKEN).toBeTruthy();
    const auth = authenticateMcpRequest({}, dataset.actors, env);
    expect(auth).toMatchObject({
      workspaceId: "ws_demo",
      actorId: "agent_codex"
    });
  });

  it("repairs a historically wired surface when the exact actor and enrollment config match", async () => {
    writeFileSync(join(homeDir, ".serai", "agent.claude-code.json"), `${JSON.stringify({
      token: agentToken,
      agentId: "agent_codex",
      enrollmentId: "enroll_codex_test",
      surface: "claude-code",
      hubUrl: "https://app.serai.run",
      createdAt: "2026-03-01T00:00:00.000Z"
    }, null, 2)}\n`);
    const dataset = createDemoDataset();
    const actor = dataset.actors.find((item) => item.id === "agent_codex");
    if (!actor) throw new Error("demo dataset has no Codex actor");
    actor.metadata = { ...(actor.metadata ?? {}), surfaces: ["codex"] };
    dataset.agentEnrollments = [{
      id: "enroll_codex_test",
      agentId: "agent_codex",
      tokenHash: hashSecret(agentToken),
      tokenPreview: "…test",
      status: "claimed",
      claimExpiresAt: "2026-03-01T01:00:00.000Z",
      claimedBy: "user_avenox",
      claimedWorkspaceId: "ws_demo",
      createdAt: "2026-03-01T00:00:00.000Z",
      claimedAt: "2026-03-01T00:00:00.000Z"
    }];
    const env = {
      SERAI_HUB_TOKEN_SECRET: SECRET,
      SERAI_MCP_SURFACE: "claude-code"
    } as NodeJS.ProcessEnv;

    const result = await ensureMcpHubTokenFromAgentConfig({
      store: new InMemoryHubStore(dataset),
      homeDir,
      env
    });

    expect(result).toMatchObject({
      status: "minted",
      surface: "claude-code",
      actorId: "agent_codex"
    });
    expect(env.SERAI_HUB_TOKEN).toBeTruthy();
  });

  it("rejects a copied surface config whose declared surface does not match its filename", async () => {
    writeFileSync(join(homeDir, ".serai", "agent.claude-code.json"), `${JSON.stringify({
      token: agentToken,
      agentId: "agent_codex",
      enrollmentId: "enroll_codex_test",
      surface: "codex"
    }, null, 2)}\n`);
    const dataset = createDemoDataset();
    const actor = dataset.actors.find((item) => item.id === "agent_codex");
    if (!actor) throw new Error("demo dataset has no Codex actor");
    actor.metadata = { ...(actor.metadata ?? {}), surfaces: ["codex"] };
    dataset.agentEnrollments = [{
      id: "enroll_codex_test",
      agentId: "agent_codex",
      tokenHash: hashSecret(agentToken),
      tokenPreview: "…test",
      status: "claimed",
      claimExpiresAt: "2026-03-01T01:00:00.000Z",
      claimedBy: "user_avenox",
      claimedWorkspaceId: "ws_demo",
      createdAt: "2026-03-01T00:00:00.000Z",
      claimedAt: "2026-03-01T00:00:00.000Z"
    }];
    const env = {
      SERAI_HUB_TOKEN_SECRET: SECRET,
      SERAI_MCP_SURFACE: "claude-code"
    } as NodeJS.ProcessEnv;

    const result = await ensureMcpHubTokenFromAgentConfig({
      store: new InMemoryHubStore(dataset),
      homeDir,
      env
    });

    expect(result).toMatchObject({
      status: "unavailable",
      detail: expect.stringContaining("not registered for requested MCP surface 'claude-code'")
    });
    expect(env.SERAI_HUB_TOKEN).toBeUndefined();
  });

  it("rejects an unregistered surface for an env-only token without matching config provenance", async () => {
    const dataset = createDemoDataset();
    const actor = dataset.actors.find((item) => item.id === "agent_codex");
    if (!actor) throw new Error("demo dataset has no Codex actor");
    actor.metadata = { ...(actor.metadata ?? {}), surfaces: ["codex"] };
    dataset.agentEnrollments = [{
      id: "enroll_codex_test",
      agentId: "agent_codex",
      tokenHash: hashSecret(agentToken),
      tokenPreview: "…test",
      status: "claimed",
      claimExpiresAt: "2026-03-01T01:00:00.000Z",
      claimedBy: "user_avenox",
      claimedWorkspaceId: "ws_demo",
      createdAt: "2026-03-01T00:00:00.000Z",
      claimedAt: "2026-03-01T00:00:00.000Z"
    }];
    const env = {
      SERAI_AGENT_TOKEN: agentToken,
      SERAI_HUB_TOKEN_SECRET: SECRET,
      SERAI_MCP_SURFACE: "claude-code"
    } as NodeJS.ProcessEnv;

    const result = await ensureMcpHubTokenFromAgentConfig({
      store: new InMemoryHubStore(dataset),
      homeDir,
      env
    });

    expect(result).toMatchObject({
      status: "unavailable",
      detail: expect.stringContaining("not registered for requested MCP surface 'claude-code'")
    });
    expect(env.SERAI_HUB_TOKEN).toBeUndefined();
  });

  it("refreshes a bootstrapped hub token instead of keeping the expired startup token", async () => {
    const dataset = createDemoDataset();
    dataset.agentEnrollments = [{
      id: "enroll_codex_test",
      agentId: "agent_codex",
      tokenHash: hashSecret(agentToken),
      tokenPreview: "…test",
      status: "claimed",
      claimExpiresAt: "2026-03-01T01:00:00.000Z",
      claimedBy: "user_avenox",
      claimedWorkspaceId: "ws_demo",
      createdAt: "2026-03-01T00:00:00.000Z",
      claimedAt: "2026-03-01T00:00:00.000Z"
    }];
    const env = {
      SERAI_HUB_TOKEN_SECRET: SECRET,
      SERAI_MCP_SURFACE: "codex"
    } as NodeJS.ProcessEnv;
    const store = new InMemoryHubStore(dataset);

    const first = await ensureMcpHubTokenFromAgentConfig({ store, homeDir, env });
    const firstToken = env.SERAI_HUB_TOKEN;
    vi.setSystemTime(new Date("2026-03-01T00:10:00Z"));
    const second = await ensureMcpHubTokenFromAgentConfig({ store, homeDir, env, forceRefresh: true });

    expect(first.status).toBe("minted");
    expect(second.status).toBe("minted");
    expect(env.SERAI_HUB_TOKEN).toBeTruthy();
    expect(env.SERAI_HUB_TOKEN).not.toBe(firstToken);
    expect(second.refreshAfterMs).toBeGreaterThan(0);
  });

  it("refuses ambiguous local agent configs without a surface hint", () => {
    writeFileSync(join(homeDir, ".serai", "agent.hermes.json"), `${JSON.stringify({
      token: "sat_other",
      agentId: "agent_hermes",
      enrollmentId: "enroll_hermes_test",
      surface: "hermes",
      hubUrl: "https://app.serai.run",
      createdAt: "2026-03-01T00:00:00.000Z"
    }, null, 2)}\n`);

    expect(resolveLocalMcpAgentToken({ homeDir, env: {} as NodeJS.ProcessEnv })).toMatchObject({
      error: expect.stringContaining("Multiple cached Serai agent tokens found")
    });
  });

  it("uses the trusted Serai runtime surface when the MCP surface env is omitted", () => {
    writeFileSync(join(homeDir, ".serai", "agent.hermes.json"), `${JSON.stringify({
      token: "sat_other",
      agentId: "agent_hermes",
      enrollmentId: "enroll_hermes_test",
      surface: "hermes",
      hubUrl: "https://app.serai.run",
      createdAt: "2026-03-01T00:00:00.000Z"
    }, null, 2)}\n`);

    expect(resolveLocalMcpAgentToken({
      homeDir,
      env: { SERAI_INVOKING_SURFACE: "codex" } as NodeJS.ProcessEnv
    })).toMatchObject({
      token: agentToken,
      source: join(homeDir, ".serai", "agent.codex.json"),
      surface: "codex",
      agentId: "agent_codex"
    });
  });

  it("maps the Oh My Pi runtime medium to the Codex surface for MCP bootstrap", () => {
    writeFileSync(join(homeDir, ".serai", "agent.hermes.json"), `${JSON.stringify({
      token: "sat_other",
      agentId: "agent_hermes",
      enrollmentId: "enroll_hermes_test",
      surface: "hermes",
      hubUrl: "https://app.serai.run",
      createdAt: "2026-03-01T00:00:00.000Z"
    }, null, 2)}\n`);

    expect(resolveLocalMcpAgentToken({
      homeDir,
      env: { SERAI_RUNTIME_MEDIUM: "omp" } as NodeJS.ProcessEnv
    })).toMatchObject({
      token: agentToken,
      surface: "codex",
      agentId: "agent_codex"
    });
  });

  it("treats CLAUDECODE as a soft hint when only one non-claude token exists", () => {
    expect(resolveLocalMcpAgentToken({
      homeDir,
      env: { CLAUDECODE: "1" } as NodeJS.ProcessEnv
    })).toMatchObject({
      token: agentToken,
      source: join(homeDir, ".serai", "agent.codex.json"),
      surface: "codex",
      agentId: "agent_codex"
    });
  });
});

describe("assertMcpActorOwner (dogfood-recon R4)", () => {
  it("throws when the token subject does not own the supplied actor", () => {
    const dataset = createDemoDataset();
    const actor = dataset.actors[0];
    if (!actor) throw new Error("demo dataset has no actors");
    const claims = createHubToken({ secret: SECRET, userId: "user_not_owner", workspaceId: actor.workspaceId, actorId: actor.id }).claims;
    expect(() => assertMcpActorOwner({ workspaceId: actor.workspaceId, actorId: actor.id }, dataset.actors, claims)).toThrow(
      new RegExp(`Hub token user does not own actor ${actor.id}\\.`)
    );
  });

  it("does not throw when the token subject owns the actor", () => {
    const dataset = createDemoDataset();
    const actor = dataset.actors[0];
    if (!actor) throw new Error("demo dataset has no actors");
    const claims = createHubToken({ secret: SECRET, userId: actor.ownerId, workspaceId: actor.workspaceId, actorId: actor.id }).claims;
    expect(() => assertMcpActorOwner({ workspaceId: actor.workspaceId, actorId: actor.id }, dataset.actors, claims)).not.toThrow();
  });

  it.each([
    ["no claims", () => assertMcpActorOwner({ workspaceId: "ws_x", actorId: "a" }, [], undefined)],
    ["no actorId", () => assertMcpActorOwner({ workspaceId: "ws_x" }, [], createHubToken({ secret: SECRET, userId: "u", workspaceId: "ws_x" }).claims)],
    ["no workspaceId", () => assertMcpActorOwner({ actorId: "a" }, [], createHubToken({ secret: SECRET, userId: "u", workspaceId: "ws_x", actorId: "a" }).claims)],
    ["actor not in store", () => assertMcpActorOwner({ workspaceId: "ws_x", actorId: "ghost" }, [], createHubToken({ secret: SECRET, userId: "u", workspaceId: "ws_x", actorId: "ghost" }).claims)]
  ])("does not throw: %s", (_label, run) => {
    expect(run).not.toThrow();
  });
});

describe("resolveOwnerElevationAuthorizer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-01T00:00:00Z"));
    vi.stubEnv("SERAI_HUB_TOKEN_SECRET", SECRET);
    vi.stubEnv("SERAI_HUB_TOKEN", "");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  function testScope() {
    const dataset = createDemoDataset();
    const workspace = dataset.workspaces[0];
    if (!workspace) throw new Error("demo dataset has no workspace");
    return { dataset, workspace };
  }

  function mint(workspaceId: string, userId: string): string {
    return createHubToken({
      secret: SECRET,
      userId,
      workspaceId,
      expiresInSeconds: 900
    }).token;
  }

  it("derives the authorizing owner from verified token claims when grantedBy is omitted", () => {
    const { dataset, workspace } = testScope();
    const result = resolveOwnerElevationAuthorizer(
      {
        workspaceId: workspace.id,
        hubToken: mint(workspace.id, workspace.ownerId)
      },
      "grantedBy",
      dataset
    );

    expect(result).toEqual({ workspaceId: workspace.id, ownerId: workspace.ownerId });
  });

  it("rejects a non-owner token even when grantedBy spoofs the workspace owner", () => {
    const { dataset, workspace } = testScope();

    expect(() =>
      resolveOwnerElevationAuthorizer(
        {
          workspaceId: workspace.id,
          hubToken: mint(workspace.id, "user_not_the_owner"),
          grantedBy: workspace.ownerId
        },
        "grantedBy",
        dataset
      )
    ).toThrow(/Only the workspace owner can manage owner elevation\./);
  });

  it.each(["grantedBy", "revokedBy"] as const)("rejects an explicit %s mismatch under token auth", (field) => {
    const { dataset, workspace } = testScope();

    expect(() =>
      resolveOwnerElevationAuthorizer(
        {
          workspaceId: workspace.id,
          hubToken: mint(workspace.id, workspace.ownerId),
          [field]: "user_someone_else"
        },
        field,
        dataset
      )
    ).toThrow(new RegExp(`${field} must match the verified hub-token subject\\.`));
  });

  // Issue #435: a verified token for a workspace the dataset does not hold used to throw a plain
  // Error with the same text, so the typed pass-through (workspaceId, availableWorkspaces) was lost.
  it("raises the typed unknown-workspace error for a verified token whose workspace is not held", () => {
    const { dataset, workspace } = testScope();
    let error: unknown;
    try {
      resolveOwnerElevationAuthorizer(
        { workspaceId: "ws_not_here", hubToken: mint("ws_not_here", workspace.ownerId) },
        "grantedBy",
        dataset
      );
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(UnknownWorkspaceError);
    expect((error as UnknownWorkspaceError).message).toBe("Unknown workspace: ws_not_here");
    expect((error as UnknownWorkspaceError).workspaceId).toBe("ws_not_here");
    expect((error as UnknownWorkspaceError).availableWorkspaces).toEqual(dataset.workspaces.map((item) => item.id));
  });

  it("still refuses an unverified caller before any workspace list is built", () => {
    const { dataset } = testScope();
    let error: unknown;
    try {
      resolveOwnerElevationAuthorizer({ workspaceId: "ws_not_here", hubToken: "not-a-token" }, "grantedBy", dataset);
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(UnknownWorkspaceError);
    expect(error).not.toHaveProperty("availableWorkspaces");
  });

  it("keeps local unauthenticated mode owner-bound when no claims are available", () => {
    vi.stubEnv("SERAI_ALLOW_UNAUTHENTICATED_HUB", "1");
    const { dataset, workspace } = testScope();
    const ownerActor = dataset.actors.find((actor) => actor.workspaceId === workspace.id && actor.ownerId === workspace.ownerId);
    const otherActor = dataset.actors.find((actor) => actor.workspaceId === workspace.id && actor.ownerId !== workspace.ownerId);
    if (!ownerActor || !otherActor) throw new Error("demo dataset needs an owner-held and a non-owner-held actor");

    // The ACTING actor's member decides; the typed id is a confirmation at most.
    expect(
      resolveOwnerElevationAuthorizer({ workspaceId: workspace.id, actorId: ownerActor.id }, "grantedBy", dataset)
    ).toEqual({ workspaceId: workspace.id, actorId: ownerActor.id, ownerId: workspace.ownerId });
    expect(
      resolveOwnerElevationAuthorizer(
        { workspaceId: workspace.id, actorId: ownerActor.id, grantedBy: workspace.ownerId },
        "grantedBy",
        dataset
      )
    ).toEqual({ workspaceId: workspace.id, actorId: ownerActor.id, ownerId: workspace.ownerId });

    // Typing the owner's user id is not proof of being the owner: with no acting actor, or with an
    // actor held by someone else, the call is refused (this case used to be ACCEPTED — finding X-1).
    expect(() =>
      resolveOwnerElevationAuthorizer(
        {
          workspaceId: workspace.id,
          grantedBy: workspace.ownerId
        },
        "grantedBy",
        dataset
      )
    ).toThrow(/Only the workspace owner can manage owner elevation\./);
    expect(() =>
      resolveOwnerElevationAuthorizer(
        { workspaceId: workspace.id, actorId: otherActor.id, grantedBy: workspace.ownerId },
        "grantedBy",
        dataset
      )
    ).toThrow(/Granting owner elevation requires the workspace owner; an agent cannot self-grant\./);
    expect(() =>
      resolveOwnerElevationAuthorizer(
        { workspaceId: workspace.id, actorId: otherActor.id, revokedBy: workspace.ownerId },
        "revokedBy",
        dataset
      )
    ).toThrow(/Revoking owner elevation requires the workspace owner\./);
    expect(() =>
      resolveOwnerElevationAuthorizer(
        {
          workspaceId: workspace.id,
          grantedBy: "user_not_the_owner"
        },
        "grantedBy",
        dataset
      )
    ).toThrow(/Only the workspace owner can manage owner elevation\./);
    expect(() =>
      resolveOwnerElevationAuthorizer(
        { workspaceId: workspace.id, actorId: ownerActor.id, grantedBy: "user_not_the_owner" },
        "grantedBy",
        dataset
      )
    ).toThrow(/does not accept a caller-supplied authorizer \(grantedBy\)/);
  });
});
