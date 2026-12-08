import { describe, expect, it } from "vitest";
import { createHubToken } from "@serai/core";
import { validateTunnelOAuth, type TunnelOAuthConfig } from "../src/oauth.js";

// Obvious fake (CLAUDE.md: never real-looking secrets in tests).
const STATIC = ["sk", "FAKE_TEST_TUNNEL_TOKEN_xxxxxxxxxxxxxxxxxxxx"].join("-");

describe("validateTunnelOAuth — static token (constant-time compare)", () => {
  const config: TunnelOAuthConfig = { staticToken: STATIC, required: true };

  it("accepts the exact static token", () => {
    const result = validateTunnelOAuth(`Bearer ${STATIC}`, config);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.principal.authMode).toBe("static-token");
      // R4: no demo fallback — a static config without an explicit workspace/actor yields
      // undefined scope so the http static-binding guard fails closed (covered in http-transport).
      expect(result.principal.workspaceId).toBeUndefined();
      expect(result.principal.actorId).toBeUndefined();
    }
  });

  it("pins the static principal to the configured workspace and actor", () => {
    const result = validateTunnelOAuth(`Bearer ${STATIC}`, {
      ...config,
      staticWorkspaceId: "ws_pinned",
      staticActorId: "agent_pinned"
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.principal.workspaceId).toBe("ws_pinned");
      expect(result.principal.actorId).toBe("agent_pinned");
    }
  });

  it("rejects a wrong token of the SAME length (constant-time path returns false)", () => {
    const wrong = `${STATIC.slice(0, -1)}${STATIC.endsWith("x") ? "y" : "x"}`;
    expect(wrong.length).toBe(STATIC.length);
    expect(validateTunnelOAuth(`Bearer ${wrong}`, config).ok).toBe(false);
  });

  it("rejects a different-length token WITHOUT throwing (length guard before timingSafeEqual)", () => {
    expect(() => validateTunnelOAuth(`Bearer ${STATIC}extra`, config)).not.toThrow();
    expect(validateTunnelOAuth(`Bearer ${STATIC}extra`, config).ok).toBe(false);
  });

  it("default-denies a missing bearer with 401", () => {
    const result = validateTunnelOAuth(undefined, config);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(401);
  });

  it("constructs a scoped local-dev principal when OAuth is explicitly not required", () => {
    const result = validateTunnelOAuth(undefined, {
      required: false,
      staticWorkspaceId: "ws_local",
      staticActorId: "agent_local"
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.principal).toMatchObject({
        subject: "tunnel-local-dev",
        workspaceId: "ws_local",
        actorId: "agent_local",
        authMode: "local-dev",
        scopes: ["tunnel"]
      });
    }
  });
});


describe("tunnel authentication runtime boundaries", () => {
  const jwtSecret = ["sk", "FAKE_TEST_JWT_SIGNING_SECRET_xxxx"].join("-");
  const issuedAt = new Date("2026-10-15T00:00:00Z");
  const { token } = createHubToken({
    secret: jwtSecret,
    userId: "user_avenox",
    workspaceId: "ws_demo",
    actorId: "agent_codex",
    enrollmentId: "enroll_codex_demo",
    now: issuedAt,
    expiresInSeconds: 300
  });

  it("rejects an invalid verification clock for a real signed JWT", () => {
    expect(validateTunnelOAuth(`Bearer ${token}`, { required: true, jwtSecret }, new Date(Number.NaN)))
      .toMatchObject({ ok: false, status: 401 });
    expect(validateTunnelOAuth(`Bearer ${token}`, { required: true, jwtSecret }, issuedAt).ok).toBe(true);
  });

  it("keeps static and deliberately omitted local-dev authentication independent of the JWT clock", () => {
    const config = { required: false, staticToken: STATIC, staticWorkspaceId: "ws_demo", staticActorId: "agent_codex", jwtSecret };
    expect(validateTunnelOAuth(`Bearer ${STATIC}`, config, new Date(Number.NaN)).ok).toBe(true);
    expect(validateTunnelOAuth(undefined, config, new Date(Number.NaN)).ok).toBe(true);
  });

  it.each([null, 0, false, {}, [], ["Bearer token"]])("rejects a malformed header without throwing or falling through to local dev: %s", (header) => {
    const config = { required: false, staticWorkspaceId: "ws_demo", staticActorId: "agent_codex" };
    expect(validateTunnelOAuth(header as unknown as string, config)).toMatchObject({ ok: false, status: 401 });
  });
});
