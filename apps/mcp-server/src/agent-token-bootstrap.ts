import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  createHubToken,
  getHubTokenSecret,
  hashSecret,
  hubTokenAuthIsRequired,
  type ResolvedAgentEnrollment
} from "@serai/core";

const AGENT_CONFIG_DIR = ".serai";
const LEGACY_AGENT_CONFIG_FILE = "agent.json";
const DEFAULT_BOOTSTRAP_TOKEN_TTL_SECONDS = 900;

export type McpAgentTokenBootstrapStatus =
  | "existing-hub-token"
  | "auth-not-required"
  | "minted"
  | "unavailable";

export interface McpAgentTokenBootstrapResult {
  status: McpAgentTokenBootstrapStatus;
  detail: string;
  source?: string;
  surface?: string;
  workspaceId?: string;
  actorId?: string;
  refreshAfterMs?: number;
  expiresAt?: string;
}

export interface McpAgentTokenBootstrapStore {
  resolveAgentEnrollment(tokenHash: string): Promise<ResolvedAgentEnrollment | null>;
}

// Local mode has no JWT verifier. Keep only store-resolved identity in memory;
// callers and environment strings cannot manufacture this bootstrap result.
interface LocalEnrollmentIdentity {
  workspaceId: string;
  actorId: string;
  enrollmentId: string;
  ownerId: string;
  tokenHash: string;
}
const localEnrollmentIdentities = new WeakMap<NodeJS.ProcessEnv, LocalEnrollmentIdentity>();

export function localMcpEnrollmentIdentity(env: NodeJS.ProcessEnv): { workspaceId: string; actorId: string } | undefined {
  return localEnrollmentIdentities.get(env);
}

interface AgentConfigFile {
  token: string;
  agentId?: string;
  surface?: string;
  enrollmentId?: string;
}

interface LocalAgentTokenResolution {
  token: string;
  source: string;
  surface?: string;
  agentId?: string;
  enrollmentId?: string;
  declaredSurface?: string;
}

const AGENT_SURFACES: Record<string, true> = {
  mcp: true,
  cli: true,
  skill: true,
  web: true,
  codex: true,
  "claude-code": true,
  "chatgpt-desktop": true,
  "claude-desktop": true,
  cursor: true,
  hermes: true,
  flowly: true,
  openclaw: true,
  "claude-managed-agent": true
};

function normalizedSurface(value: string | undefined): string | undefined {
  const normalized = slugSurface(value);
  return normalized && AGENT_SURFACES[normalized] ? normalized : undefined;
}

function runtimeSurfaceForMedium(value: string | undefined): string | undefined {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "omp" || normalized === "oh-my-pi" || normalized === "ohmypi") return "codex";
  return normalizedSurface(normalized);
}

function slugSurface(surface: string | undefined): string | undefined {
  const slug = surface?.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return slug || undefined;
}

function agentConfigPath(homeDir: string, surface?: string): string {
  return join(homeDir, AGENT_CONFIG_DIR, surface ? `agent.${slugSurface(surface)}.json` : LEGACY_AGENT_CONFIG_FILE);
}

function readAgentConfigFile(path: string): AgentConfigFile | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const record = parsed as Partial<AgentConfigFile>;
    if (typeof record.token !== "string" || record.token.trim().length === 0) return undefined;
    return {
      token: record.token,
      agentId: typeof record.agentId === "string" ? record.agentId : undefined,
      surface: typeof record.surface === "string" ? record.surface : undefined,
      enrollmentId: typeof record.enrollmentId === "string" ? record.enrollmentId : undefined
    };
  } catch {
    return undefined;
  }
}

function listAgentConfigFiles(homeDir: string): Array<{ path: string; surface?: string; config: AgentConfigFile }> {
  const dir = join(homeDir, AGENT_CONFIG_DIR);
  if (!existsSync(dir)) return [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const out: Array<{ path: string; surface?: string; config: AgentConfigFile }> = [];
  for (const name of entries) {
    const match = /^agent(?:\.([a-z0-9._-]+))?\.json$/.exec(name);
    if (!match) continue;
    const path = join(dir, name);
    const config = readAgentConfigFile(path);
    if (!config) continue;
    out.push({ path, surface: match[1], config });
  }
  return out;
}

function preferredMcpSurface(env: NodeJS.ProcessEnv): string | undefined {
  return (
    normalizedSurface(env.SERAI_MCP_SURFACE)
    ?? normalizedSurface(env.SERAI_AGENT_SURFACE)
    ?? normalizedSurface(env.SERAI_SURFACE)
    ?? runtimeSurfaceForMedium(env.SERAI_INVOKING_SURFACE)
    ?? runtimeSurfaceForMedium(env.SERAI_RUNTIME_MEDIUM)
  );
}

function softMcpSurfaceHint(env: NodeJS.ProcessEnv): string | undefined {
  return env.CLAUDECODE === "1" || env.CLAUDE_CODE_ENTRYPOINT?.trim() ? "claude-code" : undefined;
}

export function resolveLocalMcpAgentToken(
  input: { homeDir?: string; env?: NodeJS.ProcessEnv } = {}
): LocalAgentTokenResolution | { error: string } {
  const env = input.env ?? process.env;
  const homeDir = input.homeDir ?? homedir();
  const envToken = env.SERAI_AGENT_TOKEN?.trim();
  if (envToken) return { token: envToken, source: "SERAI_AGENT_TOKEN" };

  const preferredSurface = preferredMcpSurface(env);
  if (preferredSurface) {
    const directPath = agentConfigPath(homeDir, preferredSurface);
    const direct = readAgentConfigFile(directPath);
    if (direct) {
      return { token: direct.token, source: directPath, surface: preferredSurface, declaredSurface: direct.surface, agentId: direct.agentId, enrollmentId: direct.enrollmentId };
    }
    const legacyPath = agentConfigPath(homeDir);
    const legacy = readAgentConfigFile(legacyPath);
    if (legacy && (!legacy.surface || slugSurface(legacy.surface) === preferredSurface)) {
      return { token: legacy.token, source: legacyPath, surface: preferredSurface, declaredSurface: legacy.surface, agentId: legacy.agentId, enrollmentId: legacy.enrollmentId };
    }
    return { error: `No cached Serai agent token for MCP surface '${preferredSurface}' under ${join(homeDir, AGENT_CONFIG_DIR)}.` };
  }

  const hintedSurface = softMcpSurfaceHint(env);
  if (hintedSurface) {
    const directPath = agentConfigPath(homeDir, hintedSurface);
    const direct = readAgentConfigFile(directPath);
    if (direct) {
      return { token: direct.token, source: directPath, surface: hintedSurface, declaredSurface: direct.surface, agentId: direct.agentId, enrollmentId: direct.enrollmentId };
    }
    const legacyPath = agentConfigPath(homeDir);
    const legacy = readAgentConfigFile(legacyPath);
    if (legacy && (!legacy.surface || slugSurface(legacy.surface) === hintedSurface)) {
      return { token: legacy.token, source: legacyPath, surface: hintedSurface, declaredSurface: legacy.surface, agentId: legacy.agentId, enrollmentId: legacy.enrollmentId };
    }
  }

  const candidates = listAgentConfigFiles(homeDir);
  if (candidates.length === 0) {
    return { error: `No cached Serai agent token under ${join(homeDir, AGENT_CONFIG_DIR)}.` };
  }
  if (candidates.length > 1) {
    const surfaces = candidates.map((item) => item.surface ?? "legacy").sort().join(", ");
    return { error: `Multiple cached Serai agent tokens found (${surfaces}); set SERAI_MCP_SURFACE in the MCP server env.` };
  }

  const only = candidates[0]!;
  return {
    token: only.config.token,
    source: only.path,
    surface: only.surface ?? slugSurface(only.config.surface),
    declaredSurface: only.config.surface,
    agentId: only.config.agentId,
    enrollmentId: only.config.enrollmentId
  };
}

function bootstrapTtlSeconds(env: NodeJS.ProcessEnv): number {
  const raw = Number(env.SERAI_MCP_BOOTSTRAP_TOKEN_TTL_SECONDS ?? "");
  if (Number.isFinite(raw) && raw > 0 && raw <= 3600) return Math.floor(raw);
  return DEFAULT_BOOTSTRAP_TOKEN_TTL_SECONDS;
}

function unavailable(env: NodeJS.ProcessEnv, detail: string): McpAgentTokenBootstrapResult {
  localEnrollmentIdentities.delete(env);
  env.SERAI_MCP_HUB_TOKEN_BOOTSTRAP_ERROR = detail;
  return { status: "unavailable", detail };
}

/** Resolve through the durable store on every scoped call, including local no-JWT mode. */
export async function validateLocalMcpEnrollmentIdentity(
  store: McpAgentTokenBootstrapStore,
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  const identity = localEnrollmentIdentities.get(env);
  if (!identity) return;
  try {
    // JSONL/SQLite resolution catches up independent writers under the backend lock.
    const current = await store.resolveAgentEnrollment(identity.tokenHash);
    if (!current || current.status === "revoked" || !current.role ||
        current.enrollmentId !== identity.enrollmentId || current.agentId !== identity.actorId ||
        current.workspaceId !== identity.workspaceId || current.ownerId !== identity.ownerId) {
      throw new Error("Local MCP enrollment is no longer active with its original actor, workspace and owner access.");
    }
  } catch (error) {
    unavailable(env, "Local MCP enrollment validation failed; reconnect or restart after resolving the enrollment.");
    throw error;
  }
}

export async function ensureMcpHubTokenFromAgentConfig(input: {
  store: McpAgentTokenBootstrapStore;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  forceRefresh?: boolean;
}): Promise<McpAgentTokenBootstrapResult> {
  const env = input.env ?? process.env;
  if (env.SERAI_HUB_TOKEN?.trim() && (!input.forceRefresh || env.SERAI_MCP_BOOTSTRAPPED_HUB_TOKEN !== "1")) {
    return { status: "existing-hub-token", detail: "SERAI_HUB_TOKEN is already set." };
  }
  localEnrollmentIdentities.delete(env);
  const authRequired = hubTokenAuthIsRequired(env);

  const secret = getHubTokenSecret(env);
  if (authRequired && !secret) {
    return unavailable(env, "Hub-token auth is required but no JWT secret is configured.");
  }

  const localToken = resolveLocalMcpAgentToken({ homeDir: input.homeDir, env });
  if ("error" in localToken) {
    if (!authRequired) {
      return { status: "auth-not-required", detail: `Local MCP identity was not inferred: ${localToken.error}` };
    }
    return unavailable(env, localToken.error);
  }

  let enrollment: ResolvedAgentEnrollment | null;
  try {
    enrollment = await input.store.resolveAgentEnrollment(hashSecret(localToken.token));
  } catch (error) {
    return unavailable(
      env,
      error instanceof Error ? `Could not resolve cached Serai agent token: ${error.message}` : "Could not resolve cached Serai agent token."
    );
  }
  if (!enrollment) {
    return unavailable(env, `Cached Serai agent token from ${localToken.source} was not accepted by the hub runtime.`);
  }

  const preferredSurface = preferredMcpSurface(env);
  const enrollmentHasSurface = preferredSurface
    ? enrollment.surfaces.some((surface) => slugSurface(surface) === preferredSurface)
    : true;
  // Historical multi-surface connects wrote a surface-specific config before
  // actor.metadata.surfaces was durable. The exact enrollment+actor config is
  // sufficient proof to repair that stale label at bootstrap; a copied token,
  // legacy file, or env-only token cannot use this bridge.
  const exactHistoricalSurfaceConfig = Boolean(
    preferredSurface &&
    localToken.surface === preferredSurface &&
    normalizedSurface(localToken.declaredSurface) === preferredSurface &&
    localToken.agentId === enrollment.agentId &&
    localToken.enrollmentId === enrollment.enrollmentId
  );
  if (!enrollmentHasSurface && !exactHistoricalSurfaceConfig) {
    return unavailable(
      env,
      `Cached Serai token is not registered for requested MCP surface '${preferredSurface}' (registered: ${enrollment.surfaces.join(", ")}).`
    );
  }
  const resolvedSurface = preferredSurface ?? slugSurface(enrollment.surface) ?? enrollment.surface;
  if (localToken.agentId && localToken.agentId !== enrollment.agentId) {
    return unavailable(
      env,
      `Cached Serai token source ${localToken.source} resolved to actor '${enrollment.agentId}', not file actor '${localToken.agentId}'.`
    );
  }

  if (!authRequired) {
    if (!enrollment.role) return unavailable(env, "Local MCP enrollment has no active workspace role.");
    localEnrollmentIdentities.set(env, {
      workspaceId: enrollment.workspaceId, actorId: enrollment.agentId,
      enrollmentId: enrollment.enrollmentId, ownerId: enrollment.ownerId, tokenHash: hashSecret(localToken.token)
    });
    delete env.SERAI_MCP_HUB_TOKEN_BOOTSTRAP_ERROR;
    return {
      status: "auth-not-required",
      detail: `Resolved local MCP actor from ${localToken.source}; repository scope is still required.`,
      source: localToken.source,
      surface: resolvedSurface,
      workspaceId: enrollment.workspaceId,
      actorId: enrollment.agentId
    };
  }

  const expiresInSeconds = bootstrapTtlSeconds(env);
  const minted = createHubToken({
    secret: secret!,
    userId: enrollment.ownerId,
    workspaceId: enrollment.workspaceId,
    projectId: enrollment.capabilities?.includes("workspace-global") ? undefined : enrollment.projectId,
    actorId: enrollment.agentId,
    enrollmentId: enrollment.enrollmentId,
    scopeMode: enrollment.capabilities?.includes("workspace-global") ? "workspace-global" : "project",
    expiresInSeconds
  });
  env.SERAI_HUB_TOKEN = minted.token;
  env.SERAI_MCP_BOOTSTRAPPED_HUB_TOKEN = "1";
  env.SERAI_MCP_BOOTSTRAPPED_HUB_TOKEN_EXPIRES_AT = new Date(minted.claims.exp * 1000).toISOString();
  delete env.SERAI_MCP_HUB_TOKEN_BOOTSTRAP_ERROR;

  return {
    status: "minted",
    detail: `Bootstrapped a short-lived MCP hub token from ${localToken.source}.`,
    source: localToken.source,
    surface: resolvedSurface,
    workspaceId: enrollment.workspaceId,
    actorId: enrollment.agentId,
    refreshAfterMs: Math.max(1000, (expiresInSeconds - 60) * 1000),
    expiresAt: env.SERAI_MCP_BOOTSTRAPPED_HUB_TOKEN_EXPIRES_AT
  };
}
