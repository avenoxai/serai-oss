import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  assertHubTokenBinding,
  createHubToken,
  getHubTokenSecret,
  HUB_TOKEN_SCOPE_CONTRACT_VERSION,
  hubTokenAuthIsRequired,
  resolveHubTokenUserId,
  verifyHubToken
} from "../src/hub-token.js";

const SECRET = "test_hub_token_secret_value_for_hmac_only";
const NOW = new Date("2026-05-20T08:00:00.000Z");

describe("hub-token JWTs", () => {
  it("creates a short-lived Supabase-compatible authenticated JWT", () => {
    const { token, claims } = createHubToken({
      secret: SECRET,
      userId: "user_avenox",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      enrollmentId: "enroll_codex",
      expiresInSeconds: 60,
      now: NOW,
      jwtId: "00000000-0000-4000-8000-000000000999"
    });

    expect(token.split(".")).toHaveLength(3);
    expect(claims.sub).toBe("user_avenox");
    expect(claims.workspace_id).toBe("ws_demo");
    expect(claims.project_id).toBe("proj_serai");
    expect(claims.actor_id).toBe("agent_codex");
    expect(claims.enrollment_id).toBe("enroll_codex");
    expect(claims.scope_contract).toBe(HUB_TOKEN_SCOPE_CONTRACT_VERSION);
    expect(claims.scope_mode).toBe("project");
    expect(claims.role).toBe("authenticated");
    expect(claims.aud).toBe("authenticated");
  });

  it("requires workspace-global scope to be explicit and project-free", () => {
    const claims = createHubToken({
      secret: SECRET,
      userId: "user_avenox",
      workspaceId: "ws_demo",
      actorId: "agent_global",
      scopeMode: "workspace-global",
      now: NOW
    }).claims;
    expect(claims.scope_mode).toBe("workspace-global");
    expect(claims.project_id).toBeUndefined();
    expect(() => createHubToken({
      secret: SECRET,
      userId: "user_avenox",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_global",
      scopeMode: "workspace-global",
      now: NOW
    })).toThrow(/must not carry a project binding/i);
  });

  it("verifies signature, expiry, and binding claims", () => {
    const { token } = createHubToken({
      secret: SECRET,
      userId: "user_avenox",
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      expiresInSeconds: 60,
      now: NOW
    });

    const claims = verifyHubToken(token, SECRET, new Date("2026-05-20T08:00:30.000Z"));
    assertHubTokenBinding(claims, {
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      userId: "user_avenox"
    });
    expect(claims.sub).toBe("user_avenox");
  });

  it("rejects tampered and expired tokens", () => {
    const { token } = createHubToken({
      secret: SECRET,
      userId: "user_avenox",
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      expiresInSeconds: 1,
      now: NOW
    });

    expect(() => verifyHubToken(`${token.slice(0, -2)}xx`, SECRET, NOW)).toThrow(/signature/);
    expect(() => verifyHubToken(token, SECRET, new Date("2026-05-20T08:00:02.000Z"))).toThrow(/expired/);
  });

  describe("injected clock validation", () => {
    it.each([NaN, Infinity, -Infinity])("refuses to mint a token with an invalid clock (%s)", (milliseconds) => {
      expect(() => createHubToken({
        secret: SECRET,
        userId: "user_fixture",
        workspaceId: "ws_fixture",
        now: new Date(milliseconds)
      })).toThrow(/Hub token now must be finite\./);
    });

    it.each([
      { state: "valid", offsetSeconds: 0, rejection: undefined },
      { state: "expired", offsetSeconds: -120, rejection: /expired/ },
      { state: "future-issued", offsetSeconds: 61, rejection: /issued in the future/ }
    ])("refuses an invalid verification clock for a correctly signed $state token", ({ offsetSeconds, rejection }) => {
      const issuedAt = new Date(NOW.getTime() + offsetSeconds * 1000);
      const { token, claims } = createHubToken({
        secret: SECRET,
        userId: "user_fixture",
        workspaceId: "ws_fixture",
        projectId: "proj_fixture",
        actorId: "agent_fixture",
        expiresInSeconds: 60,
        now: issuedAt
      });

      // These controls establish actual expiry/future rejection, using real HMAC signatures.
      expect(verifyHubToken(token, SECRET, issuedAt)).toEqual(claims);
      if (rejection) {
        expect(() => verifyHubToken(token, SECRET, NOW)).toThrow(rejection);
      } else {
        expect(verifyHubToken(token, SECRET, NOW)).toEqual(claims);
      }
      for (const milliseconds of [NaN, Infinity, -Infinity]) {
        expect(() => verifyHubToken(token, SECRET, new Date(milliseconds))).toThrow(
          /Hub token verify now must be finite\./
        );
      }
      expect(() => verifyHubToken(token, "different-test-only-secret", new Date(NaN))).toThrow(/signature is invalid/);
    });

    it("preserves finite epoch clocks and second rounding", () => {
      const { token, claims } = createHubToken({
        secret: SECRET,
        userId: "user_fixture",
        workspaceId: "ws_fixture",
        now: new Date(999),
        expiresInSeconds: 60
      });
      expect(claims).toMatchObject({ iat: 0, exp: 60 });
      expect(verifyHubToken(token, SECRET, new Date(59_999))).toEqual(claims);
      expect(() => verifyHubToken(token, SECRET, new Date(60_000))).toThrow(/expired/);
    });
  });

  describe("numeric time claims", () => {
    function signedClaims(overrides: Record<string, unknown>, overflow?: { claim: "exp" | "iat"; literal: string }): string {
      const { claims } = createHubToken({ secret: SECRET, userId: "user_fixture", workspaceId: "ws_fixture", now: NOW });
      const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
      // JSON permits 1e309, which JSON.parse turns into Infinity; JSON.stringify(Infinity)
      // would instead produce null and would not exercise the non-finite-number path.
      let payload = JSON.stringify({ ...claims, ...overrides });
      if (overflow) payload = payload.replace(`"${overflow.claim}":"overflow"`, `"${overflow.claim}":${overflow.literal}`);
      const unsigned = `${header}.${Buffer.from(payload).toString("base64url")}`;
      return `${unsigned}.${createHmac("sha256", SECRET).update(unsigned).digest("base64url")}`;
    }

    it.each(["exp", "iat"] as const)("rejects wrong-type %s claims even with a valid signature", (claim) => {
      for (const value of ["not-a-date", "9999999999", true, false, [], [9999999999], {}]) {
        expect(() => verifyHubToken(signedClaims({ [claim]: value }), SECRET, NOW)).toThrow(
          /Hub token must be encoded with finite numeric iat and exp claims\./
        );
      }
    });

    it.each(["exp", "iat"] as const)("rejects non-finite parsed %s claims", (claim) => {
      for (const literal of ["1e309", "-1e309"]) {
        expect(() => verifyHubToken(signedClaims({ [claim]: "overflow" }, { claim, literal }), SECRET, NOW)).toThrow(
          /Hub token must be encoded with finite numeric iat and exp claims\./
        );
      }
    });

    it.each(["exp", "iat"] as const)("preserves missing-%s rejection", (claim) => {
      for (const value of [undefined, null, ""]) {
        expect(() => verifyHubToken(signedClaims({ [claim]: value }), SECRET, NOW)).toThrow(/missing required claims/);
      }
    });

    it("rejects expired tokens exactly at exp while accepting the prior second", () => {
      const exp = NOW.getTime() / 1000 + 60;
      const token = signedClaims({ exp });
      expect(verifyHubToken(token, SECRET, new Date((exp - 1) * 1000)).exp).toBe(exp);
      expect(() => verifyHubToken(token, SECRET, new Date(exp * 1000))).toThrow(/expired/);
    });

    it("preserves the inclusive 60-second issued-at allowance and fractional numbers", () => {
      const seconds = NOW.getTime() / 1000;
      expect(verifyHubToken(signedClaims({ iat: seconds + 60, exp: seconds + 900.5 }), SECRET, NOW)).toMatchObject({
        iat: seconds + 60, exp: seconds + 900.5
      });
      expect(() => verifyHubToken(signedClaims({ iat: seconds + 60.5 }), SECRET, NOW)).toThrow(/issued in the future/);
      expect(verifyHubToken(signedClaims({ iat: 0 }), SECRET, NOW).iat).toBe(0);
    });

    it("still verifies the signature before accepting or inspecting time claims", () => {
      const token = signedClaims({ exp: "not-a-date" });
      expect(() => verifyHubToken(token, "different-test-only-secret", NOW)).toThrow(/signature is invalid/);
    });
  });

  it("rejects mismatched workspace, actor, and user bindings", () => {
    const { token } = createHubToken({
      secret: SECRET,
      userId: "user_avenox",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now: NOW
    });
    const claims = verifyHubToken(token, SECRET, NOW);

    expect(() => assertHubTokenBinding(claims, { workspaceId: "ws_other" })).toThrow(/workspace mismatch/);
    expect(() => assertHubTokenBinding(claims, { workspaceId: "ws_demo", projectId: "proj_other" })).toThrow(/project mismatch/);
    expect(() => assertHubTokenBinding(claims, { workspaceId: "ws_demo", actorId: "agent_other" })).toThrow(/actor mismatch/);
    expect(() => assertHubTokenBinding(claims, { workspaceId: "ws_demo", userId: "user_other" })).toThrow(/user mismatch/);
  });

  it("keeps workspace-only tokens compatible with project-bound callers", () => {
    const { token } = createHubToken({
      secret: SECRET,
      userId: "user_avenox",
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      now: NOW
    });
    const claims = verifyHubToken(token, SECRET, NOW);

    expect(claims.project_id).toBeUndefined();
    expect(() => assertHubTokenBinding(claims, { workspaceId: "ws_demo", projectId: "proj_serai" })).not.toThrow();
  });

  it("requires an actor claim for actor-bound requests", () => {
    const { token } = createHubToken({
      secret: SECRET,
      userId: "user_avenox",
      workspaceId: "ws_demo",
      now: NOW
    });
    const claims = verifyHubToken(token, SECRET, NOW);

    expect(() => assertHubTokenBinding(claims, { workspaceId: "ws_demo", actorId: "agent_codex" })).toThrow(
      /actor binding is required/
    );
  });

  describe("resolveHubTokenUserId — owner resolution", () => {
    // A filtered live-store snapshot may omit the actor row. That cannot be repaired by guessing
    // from workspace.ownerId because admin-claimed agents are owned by the admin, not the owner.
    // In that case the caller must pass --userId or hydrate the actor owner explicitly.
    const WORKSPACE_ID = "5e1a0044-0000-4000-8000-000000000044-ws" as const;
    const ACTOR_ID = "5e1a0000-0000-4000-8000-00000000c003" as const;
    const OWNER_ID = "5e1a0044-0000-4000-8000-000000000044" as const;

    it("requires an explicit subject when the actor is absent from the project-scoped snapshot", () => {
      const userId = resolveHubTokenUserId({
        workspaceId: WORKSPACE_ID,
        actorId: ACTOR_ID,
        actors: [],
        workspaces: [{ id: WORKSPACE_ID, ownerId: OWNER_ID }]
      });
      expect(userId).toBeUndefined();
    });

    it("prefers the resolved actor's ownerId when the actor IS present in the snapshot", () => {
      const userId = resolveHubTokenUserId({
        workspaceId: WORKSPACE_ID,
        actorId: ACTOR_ID,
        actors: [{ id: ACTOR_ID, workspaceId: WORKSPACE_ID, ownerId: OWNER_ID }],
        workspaces: [{ id: WORKSPACE_ID, ownerId: "different-owner-should-not-win" }]
      });
      expect(userId).toBe(OWNER_ID);
    });

    it("lets an explicit --userId override win over both actor and workspace owner", () => {
      const userId = resolveHubTokenUserId({
        explicitUserId: "explicit-user-wins",
        workspaceId: WORKSPACE_ID,
        actorId: ACTOR_ID,
        actors: [{ id: ACTOR_ID, workspaceId: WORKSPACE_ID, ownerId: OWNER_ID }],
        workspaces: [{ id: WORKSPACE_ID, ownerId: OWNER_ID }]
      });
      expect(userId).toBe("explicit-user-wins");
    });

    it("does not cross workspaces: an actor in a different workspace is not matched", () => {
      const userId = resolveHubTokenUserId({
        workspaceId: WORKSPACE_ID,
        actorId: ACTOR_ID,
        actors: [{ id: ACTOR_ID, workspaceId: "other-workspace", ownerId: "other-owner" }],
        workspaces: [{ id: WORKSPACE_ID, ownerId: OWNER_ID }]
      });
      // actor row is for a different workspace → ignored → no unsafe workspace owner fallback
      expect(userId).toBeUndefined();
    });

    it("returns undefined when neither an explicit user nor the actor owner can be resolved", () => {
      const userId = resolveHubTokenUserId({
        workspaceId: WORKSPACE_ID,
        actorId: ACTOR_ID,
        actors: [],
        workspaces: [] // genuinely unknown workspace → still requires --userId
      });
      expect(userId).toBeUndefined();
    });
  });

  it("resolves secret and required mode from production env", () => {
    expect(getHubTokenSecret({ SERAI_HUB_TOKEN_SECRET: "a" } as NodeJS.ProcessEnv)).toBe("a");
    expect(getHubTokenSecret({ SUPABASE_JWT_SECRET: "b" } as NodeJS.ProcessEnv)).toBe("b");
    expect(hubTokenAuthIsRequired({ SERAI_REQUIRE_HUB_TOKEN: "1" } as NodeJS.ProcessEnv)).toBe(true);
    expect(hubTokenAuthIsRequired({ SERAI_HUB_TOKEN_SECRET: "a" } as NodeJS.ProcessEnv)).toBe(true);
    expect(hubTokenAuthIsRequired({ SUPABASE_JWT_SECRET: "b" } as NodeJS.ProcessEnv)).toBe(true);
    expect(hubTokenAuthIsRequired({ NEXT_PUBLIC_SUPABASE_URL: "https://x.supabase.co", SUPABASE_JWT_SECRET: "b" } as NodeJS.ProcessEnv)).toBe(true);
    expect(hubTokenAuthIsRequired({ SERAI_HUB_TOKEN_SECRET: "a", SERAI_AUTH_MODE: "local" } as NodeJS.ProcessEnv)).toBe(false);
    // Store selection must not decide authentication: SERAI_RUNTIME_MODE picks the fixture
    // backend, and the MCP server reads this same predicate to decide whether to enforce token
    // auth and strip server scope keys from published schemas. The demo-fixture override the
    // CLI needs lives on its own durable-token rejection instead (apps/cli/src/index.ts).
    expect(hubTokenAuthIsRequired({ SERAI_HUB_TOKEN_SECRET: "a", SERAI_REQUIRE_HUB_TOKEN: "1", SERAI_RUNTIME_MODE: "demo" } as NodeJS.ProcessEnv)).toBe(true);
    expect(hubTokenAuthIsRequired({ SERAI_HUB_TOKEN_SECRET: "a", SERAI_ALLOW_UNAUTHENTICATED_HUB: "1" } as NodeJS.ProcessEnv)).toBe(false);
    expect(hubTokenAuthIsRequired({ SERAI_HUB_TOKEN_SECRET: "a", VEGRUN_FORCE_DEMO: "1" } as NodeJS.ProcessEnv)).toBe(false);
    expect(hubTokenAuthIsRequired({} as NodeJS.ProcessEnv)).toBe(false);
  });
});


describe("hub-token malformed JSON envelopes", () => {
  const validHeader = { alg: "HS256", typ: "JWT" };
  const signEnvelope = (header: unknown, claims: unknown): string => {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const unsigned = `${encode(header)}.${encode(claims)}`;
    return `${unsigned}.${createHmac("sha256", SECRET).update(unsigned).digest("base64url")}`;
  };
  it.each([null, [], true, 1, "payload"])("rejects malformed header %j and preserves the valid control", (header) => {
    const { claims } = createHubToken({ secret: SECRET, userId: "user_fixture", workspaceId: "ws_fixture", now: NOW });
    expect(verifyHubToken(signEnvelope(validHeader, claims), SECRET, NOW)).toEqual(claims);
    expect(() => verifyHubToken(signEnvelope(header, claims), SECRET, NOW)).toThrow();
  });
  it.each([null, [], true, 1, "payload"])("rejects correctly signed malformed claims %j", (claims) => {
    expect(() => verifyHubToken(signEnvelope(validHeader, claims), SECRET, NOW)).toThrow();
  });
});
