import {
  HUB_TOKEN_SCOPE_CONTRACT_VERSION,
  resolveHubTokenAgentPrincipal,
  validateHubTokenScopeContract,
  type AgentCapability,
  type AgentSurface,
  type HubStore,
  type HubTokenClaims,
  type SeatRole
} from "@serai/core";

export const LEGACY_HUB_TOKEN_SCOPE_MAX_TTL_SECONDS = 300;
export const LEGACY_HUB_TOKEN_SCOPE_FLAG = "SERAI_MCP_ALLOW_LEGACY_HUB_TOKEN_SCOPE";

export interface EffectiveMcpScope {
  workspaceId: string;
  projectId?: string;
  actorId: string;
  ownerId: string;
  role: SeatRole;
  capabilities: AgentCapability[];
  surface: AgentSurface;
  enrollmentId: string;
  legacyCompatibilityUsed: boolean;
}

let acceptedLegacyTokenCount = 0;

export function legacyHubTokenScopeTelemetry(): { acceptedCount: number } {
  return { acceptedCount: acceptedLegacyTokenCount };
}

export function resetLegacyHubTokenScopeTelemetryForTests(): void {
  acceptedLegacyTokenCount = 0;
}

function legacyCompatibilityAllowed(env: NodeJS.ProcessEnv): boolean {
  return env[LEGACY_HUB_TOKEN_SCOPE_FLAG] !== "0";
}

function validateClaimEnvelope(
  claims: HubTokenClaims,
  request: { workspaceId?: string; projectId?: string; actorId?: string },
  env: NodeJS.ProcessEnv
): { legacy: boolean } {
  if (typeof claims.actor_id !== "string" || !claims.actor_id.trim()) {
    throw new Error("Hub token is missing a durable actor binding.");
  }
  // Omission permits durable derivation. Supplied malformed identities must never
  // silently become omission or reach tenancy reads.
  for (const field of ["workspaceId", "projectId", "actorId"] as const) {
    const value = request[field];
    if (value !== undefined && (typeof value !== "string" || !value.trim())) {
      throw new Error(`${field} must be a non-empty string.`);
    }
  }
  if (request.workspaceId && request.workspaceId !== claims.workspace_id) {
    throw new Error(`Hub token workspace mismatch: token is bound to ${claims.workspace_id}.`);
  }
  if (request.actorId && request.actorId !== claims.actor_id) {
    throw new Error(`Hub token actor mismatch: token is bound to ${claims.actor_id}.`);
  }
  if (claims.project_id && request.projectId && request.projectId !== claims.project_id) {
    throw new Error(`Hub token project mismatch: token is bound to ${claims.project_id}.`);
  }

  const compatibility = validateHubTokenScopeContract(claims);
  if (!compatibility.legacy) return compatibility;

  if (!legacyCompatibilityAllowed(env)) {
    throw new Error(`Legacy hub-token scope compatibility is disabled by ${LEGACY_HUB_TOKEN_SCOPE_FLAG}.`);
  }
  const ttlSeconds = claims.exp - claims.iat;
  if (!Number.isFinite(claims.iat) || !Number.isFinite(claims.exp)
    || !Number.isFinite(ttlSeconds) || ttlSeconds < 0 || ttlSeconds > LEGACY_HUB_TOKEN_SCOPE_MAX_TTL_SECONDS) {
    throw new Error(
      `Legacy hub-token scope compatibility requires a maximum TTL of ${LEGACY_HUB_TOKEN_SCOPE_MAX_TTL_SECONDS} seconds.`
    );
  }
  return { legacy: true };
}

/**
 * Resolve the effective durable-agent scope before any transport hydration.
 *
 * The only store reads here are the tenancy point/read-model calls: current enrollment lookup,
 * current actor scope/owner/role/capabilities, and a target-project existence probe. Neither
 * transport may call refresh() until this function succeeds.
 */
export async function resolveEffectiveMcpScope(input: {
  store: HubStore;
  claims: HubTokenClaims;
  request: { workspaceId?: string; projectId?: string; actorId?: string };
  projectSource: "repo-binding" | "request";
  surface: AgentSurface;
  env?: NodeJS.ProcessEnv;
}): Promise<EffectiveMcpScope> {
  const env = input.env ?? process.env;
  const compatibility = validateClaimEnvelope(input.claims, input.request, env);
  const actorId = input.claims.actor_id!;
  const workspaceId = input.claims.workspace_id;

  // One cross-surface authority read; the signed actor was required above.
  const durable = (await resolveHubTokenAgentPrincipal(input.store, input.claims))!;

  const capabilities = durable.capabilities;
  // Client-selected cross-project reach requires the reviewed workspace-global
  // token mode and actor capability. A project-scoped, projectless actor may
  // accept only a server-verified repository binding.
  const authorizedWorkspaceGlobal = durable.workspaceGlobal;
  if (input.claims.scope_contract === HUB_TOKEN_SCOPE_CONTRACT_VERSION) {
    if (input.claims.scope_mode === "project" && input.claims.project_id && durable.projectId && durable.projectId !== input.claims.project_id) {
      throw new Error(`Hub token project mismatch: actor is bound to ${durable.projectId ?? "no project"}.`);
    }
  }

  const projectId = authorizedWorkspaceGlobal
    ? input.request.projectId
    : input.request.projectId ?? input.claims.project_id ?? durable.projectId;
  if (!projectId && !authorizedWorkspaceGlobal) {
    throw new Error(`Hub token actor ${actorId} has no project binding.`);
  }
  if (projectId && durable.projectId && projectId !== durable.projectId && !authorizedWorkspaceGlobal) {
    throw new Error(`Hub token project mismatch: actor is bound to ${durable.projectId}.`);
  }
  if (projectId && !durable.projectId && !authorizedWorkspaceGlobal && input.projectSource === "request") {
    throw new Error(`Hub token project mismatch: actor is bound to no project.`);
  }
  if (projectId && !durable.projectId && !authorizedWorkspaceGlobal && !input.store.scopeExists) {
    throw new Error(`Hub token project mismatch: actor is bound to no project.`);
  }
  if (projectId && input.store.scopeExists && !await input.store.scopeExists({ workspaceId, projectId })) {
    throw new Error(`Project ${projectId} is not available in workspace ${workspaceId}.`);
  }

  if (compatibility.legacy) {
    acceptedLegacyTokenCount += 1;
    console.warn(
      `[serai] accepted legacy hub-token scope contract; count=${acceptedLegacyTokenCount}; ` +
      `maxTtlSeconds=${LEGACY_HUB_TOKEN_SCOPE_MAX_TTL_SECONDS}; disableWith=${LEGACY_HUB_TOKEN_SCOPE_FLAG}=0`
    );
  }

  return {
    workspaceId,
    projectId,
    actorId,
    ownerId: durable.ownerId,
    role: durable.role,
    capabilities,
    surface: input.surface,
    enrollmentId: durable.enrollmentId,
    legacyCompatibilityUsed: compatibility.legacy
  };
}
