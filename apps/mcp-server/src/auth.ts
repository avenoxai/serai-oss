// Side-effect-free MCP auth module (dogfood-recon R4). Extracted from index.ts — which
// is a top-level-await stdio script with zero exports — so the derive-and-assert and
// actor-ownership logic is runtime-unit-testable without booting the server.
//
// R4: scope is DERIVED from the verified hub-token claims, never defaulted to the demo
// workspace. A request that omits scope either inherits the token's claim or fails closed.
import { assertHubTokenBinding, getHubTokenSecret, hubTokenAuthIsRequired, verifyHubToken } from "@serai/core";
import type { HubTokenClaims } from "@serai/core";
import { localMcpEnrollmentIdentity } from "./agent-token-bootstrap.js";

export interface McpAuthResult {
  /** The verified token claims, when a token was presented. */
  claims?: HubTokenClaims;
  /** The resolved workspace — always a string (every return path supplies or throws). */
  workspaceId: string;
  /** Preliminary project from the caller/claim; durable resolution may derive it from the actor. */
  projectId?: string;
  /** The resolved actor, when supplied by the caller or carried by the token claim. */
  actorId?: string;
}

/**
 * Enforce that the hub-token subject owns the supplied actor in the resolved workspace.
 * Takes the actors array explicitly (no runtimeStore closure) so it is pure + testable.
 * No-op when there are no claims, no actorId, or no workspaceId (nothing to own/scope),
 * or when the actor is unknown to the store (an unknown actor is not an ownership breach).
 */
export function assertMcpActorOwner(
  input: { workspaceId?: string; actorId?: string },
  actors: ReadonlyArray<{ id: string; workspaceId: string; ownerId: string }>,
  claims?: HubTokenClaims
): void {
  if (!claims || !input.actorId || !input.workspaceId) return;
  const actor = actors.find((item) => item.workspaceId === input.workspaceId && item.id === input.actorId);
  if (actor && actor.ownerId !== claims.sub) {
    throw new Error(`Hub token user does not own actor ${input.actorId}.`);
  }
}

/**
 * Reject caller scope that disagrees with the repository-local binding before
 * authentication or store hydration. A workspace may be omitted from legacy
 * repo configs and then derives from the verified token, but project is always
 * repo-selected for filesystem MCP surfaces.
 */
export function assertMcpRepoBindingInput(
  input: { workspaceId?: unknown; projectId?: unknown },
  binding: { workspaceId?: string; projectId: string; configPath: string }
): void {
  const workspaceId = typeof input.workspaceId === "string" ? input.workspaceId : undefined;
  if (binding.workspaceId && workspaceId && workspaceId !== binding.workspaceId) {
    throw new Error(
      `Repository binding workspace mismatch: ${binding.configPath} is bound to ${binding.workspaceId}, not ${workspaceId}.`
    );
  }
  const projectId = typeof input.projectId === "string" ? input.projectId : undefined;
  if (projectId && projectId !== binding.projectId) {
    throw new Error(
      `Repository binding project mismatch: ${binding.configPath} is bound to ${binding.projectId}, not ${projectId}.`
    );
  }
}

export function missingMcpHubTokenMessage(env: NodeJS.ProcessEnv = process.env): string {
  const surface = env.SERAI_MCP_SURFACE?.trim();
  const surfaceHint = surface
    ? `The MCP server is scoped to surface '${surface}'.`
    : "If this machine has multiple ~/.serai/agent.<surface>.json files, set SERAI_MCP_SURFACE in the MCP server env.";
  const bootstrapError = env.SERAI_MCP_HUB_TOKEN_BOOTSTRAP_ERROR?.trim();
  return [
    "Hub token is required for MCP auth, but SERAI_HUB_TOKEN is not set.",
    "A durable sat_ agent token is not accepted as a per-call hubToken; the MCP server must bootstrap a short-lived hub token from the local agent config at startup.",
    bootstrapError ? `Last bootstrap failure: ${bootstrapError}` : surfaceHint,
    "On filesystem surfaces, record the failure out of band with `hub report-tool-issue --tool \"<MCP tool>\" --content \"<failure>\"`.",
    "Run `hub doctor --surface <surface>` and `hub update --surfaces <surface>`, then restart the MCP client."
  ].join(" ");
}

/**
 * Verify the hub token and DERIVE the request scope from its claims (R4). Fail-closed:
 * - no token + auth required        -> throw (token required)
 * - no token + auth not configured  -> require an explicit workspaceId, else throw
 *   (never silently fall back to the demo workspace)
 * - token present                   -> workspace/actor derive from the claim when the
 *   caller omitted them; a caller-supplied value that disagrees with the claim throws.
 * Every return path yields workspaceId: string.
 */
export function authenticateMcpRequest(
  input: { workspaceId?: string; projectId?: string; actorId?: string; hubToken?: string },
  actors: ReadonlyArray<{ id: string; workspaceId: string; ownerId: string }> = [],
  env: NodeJS.ProcessEnv = process.env
): McpAuthResult {
  const token = input.hubToken ?? env.SERAI_HUB_TOKEN;
  if (!token) {
    if (hubTokenAuthIsRequired(env)) throw new Error(missingMcpHubTokenMessage(env));
    if (!input.workspaceId) throw new Error("workspaceId is required when hub-token auth is not configured.");
    if (env.SERAI_MCP_HUB_TOKEN_BOOTSTRAP_ERROR) {
      throw new Error("Local MCP enrollment is unavailable: " + env.SERAI_MCP_HUB_TOKEN_BOOTSTRAP_ERROR);
    }
    const localIdentity = localMcpEnrollmentIdentity(env);
    if (localIdentity && localIdentity.workspaceId !== input.workspaceId) {
      throw new Error("Local enrollment workspace mismatch with the requested repository scope.");
    }
    if (localIdentity && input.actorId && input.actorId !== localIdentity.actorId) {
      throw new Error("Local enrollment actor mismatch with the requested actor.");
    }
    return { workspaceId: input.workspaceId, projectId: input.projectId, actorId: input.actorId ?? localIdentity?.actorId };
  }
  const secret = getHubTokenSecret(env);
  if (!secret) {
    throw new Error("Cannot verify hub token because SERAI_HUB_TOKEN_SECRET or SUPABASE_JWT_SECRET is not configured.");
  }
  const claims = verifyHubToken(token, secret);
  if (input.workspaceId && input.workspaceId !== claims.workspace_id) {
    throw new Error(`Hub token workspace mismatch: token is bound to ${claims.workspace_id}.`);
  }
  if (claims.project_id && input.projectId && input.projectId !== claims.project_id) {
    throw new Error(`Hub token project mismatch: token is bound to ${claims.project_id}.`);
  }
  const workspaceId = input.workspaceId ?? claims.workspace_id;
  const projectId = input.projectId ?? claims.project_id;
  if (projectId && !input.projectId) {
    // Tool handlers already consume input.projectId after auth. Preserve that
    // contract while deriving project scope from project-bound JWTs.
    input.projectId = projectId;
  }
  const actorId = input.actorId ?? claims.actor_id;
  // Assert the actor binding only when the caller explicitly supplied an actorId (mirrors
  // the prior semantics); the derived claim actor is trusted as the token's own subject.
  assertHubTokenBinding(claims, { workspaceId, projectId, actorId: input.actorId ?? undefined });
  assertMcpActorOwner({ workspaceId, actorId }, actors, claims);
  return { claims, workspaceId, projectId, actorId };
}
