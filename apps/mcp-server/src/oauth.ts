import { timingSafeEqual } from "node:crypto";
import { getHubTokenSecret, verifyHubToken, type HubTokenClaims } from "@serai/core";

// OAuth shim for the Claude Managed Agents tunnel target (ADR 0013). MCP servers
// reached through a tunnel must require OAuth. This validates the inbound bearer and
// resolves a principal. Provider credentials stay in the hub vault and are referenced
// only by ref — raw secrets are never placed on the principal or returned to agents.

export interface TunnelPrincipal {
  subject: string;
  workspaceId?: string;
  // A project-bound JWT pins the principal to one project; request args may not
  // select a different project (enforced in http.ts resolveTunnelScopeBinding).
  // Undefined for static/local-dev or a JWT whose project is derived later from
  // the live durable actor binding. Absence is never workspace-global authority.
  projectId?: string;
  actorId?: string;
  /** Retained only for the shared durable-scope resolver; never serialized to callers. */
  claims?: HubTokenClaims;
  scopes: string[];
  authMode: "static-token" | "jwt" | "local-dev";
  // Vault references only. The OAuth shim never carries raw secrets.
  credentialRefs: string[];
}

export interface TunnelOAuthConfig {
  staticToken?: string;
  staticWorkspaceId?: string;
  staticActorId?: string;
  jwtSecret?: string;
  required: boolean;
}

export type TunnelOAuthResult =
  | { ok: true; principal: TunnelPrincipal }
  | { ok: false; status: 401; error: string };

export function resolveTunnelOAuthConfig(env: NodeJS.ProcessEnv = process.env): TunnelOAuthConfig {
  return {
    staticToken: env.SERAI_TUNNEL_OAUTH_TOKEN || undefined,
    // R4: no demo fallback — an unconfigured static tunnel yields undefined scope so the
    // http.ts static-binding guard fails closed (400) instead of running as the demo workspace.
    staticWorkspaceId: env.SERAI_TUNNEL_STATIC_WORKSPACE_ID || env.SERAI_TUNNEL_WORKSPACE_ID || undefined,
    staticActorId: env.SERAI_TUNNEL_STATIC_ACTOR_ID || env.SERAI_TUNNEL_ACTOR_ID || undefined,
    jwtSecret: getHubTokenSecret(env),
    required: env.SERAI_TUNNEL_OAUTH_REQUIRED !== "0"
  };
}

export function tunnelOAuthIsConfigured(config: TunnelOAuthConfig = resolveTunnelOAuthConfig()): boolean {
  return Boolean(config.staticToken || config.jwtSecret);
}

function parseBearer(authorizationHeader: string | undefined): string | undefined {
  if (!authorizationHeader) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader.trim());
  return match?.[1]?.trim() || undefined;
}

// Constant-time comparison for the static tunnel token. `===` short-circuits on the first
// differing byte, leaking length/prefix via timing — and this is the auth wall for the
// Managed Agents tunnel, so harden it. The length guard also avoids timingSafeEqual's
// RangeError on unequal-length buffers.
function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

// Default-deny: a tunnel request without a bearer that validates against configured
// OAuth (static access token or hub-token JWT secret) is always rejected.
export function validateTunnelOAuth(
  authorizationHeader: unknown,
  config: TunnelOAuthConfig = resolveTunnelOAuthConfig(),
  now: Date = new Date()
): TunnelOAuthResult {
  if (authorizationHeader !== undefined && typeof authorizationHeader !== "string") {
    return { ok: false, status: 401, error: "Tunnel OAuth authorization header must be a string." };
  }
  const token = parseBearer(authorizationHeader);
  if (!token) {
    if (!config.required) {
      if (!config.staticWorkspaceId || !config.staticActorId) {
        return {
          ok: false,
          status: 401,
          error: "Tunnel OAuth is disabled, but SERAI_TUNNEL_STATIC_WORKSPACE_ID and SERAI_TUNNEL_STATIC_ACTOR_ID are required."
        };
      }
      return {
        ok: true,
        principal: {
          subject: "tunnel-local-dev",
          workspaceId: config.staticWorkspaceId,
          actorId: config.staticActorId,
          scopes: ["tunnel"],
          authMode: "local-dev",
          credentialRefs: []
        }
      };
    }
    return { ok: false, status: 401, error: "Tunnel access requires an OAuth bearer token." };
  }
  if (!tunnelOAuthIsConfigured(config)) {
    return {
      ok: false,
      status: 401,
      error: "Tunnel OAuth is not configured (set SERAI_TUNNEL_OAUTH_TOKEN or a hub-token JWT secret)."
    };
  }
  if (config.staticToken && constantTimeEqual(token, config.staticToken)) {
    return {
      ok: true,
      principal: {
        subject: "tunnel-static-client",
        workspaceId: config.staticWorkspaceId,
        actorId: config.staticActorId,
        scopes: ["tunnel"],
        authMode: "static-token",
        credentialRefs: []
      }
    };
  }
  if (config.jwtSecret) {
    try {
      if (!Number.isFinite(now.getTime())) throw new Error("Token verification clock is invalid.");
      const claims = verifyHubToken(token, config.jwtSecret, now);
      return {
        ok: true,
        principal: {
          subject: claims.sub,
          workspaceId: claims.workspace_id,
          projectId: claims.project_id,
          actorId: claims.actor_id,
          claims,
          scopes: ["tunnel"],
          authMode: "jwt",
          credentialRefs: []
        }
      };
    } catch (error) {
      return { ok: false, status: 401, error: `Invalid tunnel OAuth token: ${error instanceof Error ? error.message : "Token verification failed."}` };
    }
  }
  return { ok: false, status: 401, error: "Tunnel OAuth token was rejected." };
}

// Credentials remain vault-resident. The tunnel only ever passes a reference; this
// helper is the single place a backend would resolve one, and it deliberately returns
// the ref (a pointer), never plaintext.
export function resolveCredentialReference(ref: string): { ref: string; resolved: false; note: string } {
  return {
    ref,
    resolved: false,
    note: "Credentials stay in the hub vault. Backends dereference this server-side; raw secrets never traverse the tunnel."
  };
}
