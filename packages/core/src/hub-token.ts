import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { HubStore } from "./store/contract.js";
import type { AgentCapability, HubActor, SeatRole, UUID } from "./types.js";

export const HUB_TOKEN_SCOPE_CONTRACT_VERSION = "serai.hub-token.scope.v2" as const;
export type HubTokenScopeContractVersion = typeof HUB_TOKEN_SCOPE_CONTRACT_VERSION;
export type HubTokenScopeMode = "project" | "workspace-global";

export interface HubTokenClaims {
  aud: "authenticated";
  role: "authenticated";
  iss: "serai";
  sub: UUID;
  workspace_id: UUID;
  scope_contract?: HubTokenScopeContractVersion;
  scope_mode?: HubTokenScopeMode;
  project_id?: UUID;
  actor_id?: UUID;
  enrollment_id?: UUID;
  iat: number;
  exp: number;
  jti: UUID;
}

export interface HubTokenInput {
  secret: string;
  userId: UUID;
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  enrollmentId?: UUID;
  scopeMode?: HubTokenScopeMode;
  expiresInSeconds?: number;
  now?: Date;
  jwtId?: UUID;
}

export interface HubTokenBinding {
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  userId?: UUID;
}

/** Current actor authority resolved from an enrollment, never from a request or context frame. */
export interface HubTokenAgentPrincipal {
  workspaceId: UUID;
  actorId: UUID;
  ownerId: UUID;
  enrollmentId: UUID;
  projectId?: UUID;
  role: SeatRole;
  capabilities: AgentCapability[];
  /** Both the signed v2 mode and the current reviewed actor capability are required. */
  workspaceGlobal: boolean;
}

export type HubTokenEnrollmentReader = Pick<HubStore, "listAgentEnrollments" | "resolveAgentEnrollment">;

/** Scope-envelope validity is shared; transport-specific legacy rollout limits stay at the edge. */
export function validateHubTokenScopeContract(claims: HubTokenClaims): { legacy: boolean } {
  if (claims.scope_contract !== undefined && claims.scope_contract !== HUB_TOKEN_SCOPE_CONTRACT_VERSION) {
    throw new Error(`Hub token scope contract ${String(claims.scope_contract)} is not supported.`);
  }
  if (claims.scope_contract === undefined) return { legacy: true };
  if (claims.scope_mode !== "project" && claims.scope_mode !== "workspace-global") {
    throw new Error("Hub token v2 is missing a valid scope_mode claim.");
  }
  if (claims.scope_mode === "workspace-global" && claims.project_id) {
    throw new Error("Workspace-global hub token must not carry a project binding.");
  }
  return { legacy: false };
}

function currentWorkspaceGlobalAuthority(claims: HubTokenClaims, capabilities: readonly AgentCapability[]): boolean {
  const { legacy } = validateHubTokenScopeContract(claims);
  const workspaceGlobal = !legacy && claims.scope_mode === "workspace-global" && capabilities.includes("workspace-global");
  if (!legacy && claims.scope_mode === "workspace-global" && !workspaceGlobal) {
    throw new Error("Hub token actor lacks the reviewed workspace-global capability.");
  }
  return workspaceGlobal;
}

/**
 * One claimed-JWT enrollment contract for CLI, hooks, stdio and HTTP. Signature/TTL verification
 * must already have succeeded. The list identifies one enrollment; its subsequent durable
 * resolve supplies current authority and must still be claimed with the same actor, workspace
 * and owner. A cached actor list is deliberately not an input. These reads do not promise a
 * transaction with later execution; callers also check the kernel their refresh actually saw.
 *
 * Human-only CLI JWTs have no agent principal. They remain subject to their surface's existing
 * human/actor binding checks; an enrollment id without an actor never takes that path.
 */
export async function resolveHubTokenAgentPrincipal(
  store: HubTokenEnrollmentReader,
  claims: HubTokenClaims
): Promise<HubTokenAgentPrincipal | undefined> {
  validateHubTokenScopeContract(claims);
  if (!claims.actor_id) {
    if (claims.enrollment_id) throw new Error("Hub token enrollment requires an actor binding.");
    return undefined;
  }
  const candidates = (await store.listAgentEnrollments({ workspaceId: claims.workspace_id }))
    .filter((item) => claims.enrollment_id ? item.id === claims.enrollment_id : item.agentId === claims.actor_id);
  if (candidates.length !== 1) {
    throw new Error(`Hub token durable enrollment ${candidates.length === 0 ? "was not found" : "is ambiguous"}.`);
  }
  const enrollment = candidates[0]!;
  if (enrollment.agentId !== claims.actor_id) throw new Error("Hub token enrollment belongs to a different actor.");
  if (enrollment.status !== "claimed") {
    throw new Error(`Hub token enrollment ${enrollment.status === "revoked" ? "has been revoked" : "is not claimed"}.`);
  }
  const durable = await store.resolveAgentEnrollment(enrollment.tokenHash);
  if (!durable || durable.status !== "claimed") throw new Error("Hub token enrollment is no longer active.");
  if (durable.enrollmentId !== enrollment.id || durable.agentId !== claims.actor_id
    || durable.workspaceId !== claims.workspace_id || durable.ownerId !== claims.sub) {
    throw new Error("Hub token durable enrollment binding changed.");
  }
  if (!durable.role) throw new Error("Hub token actor has no active workspace role.");
  const capabilities = [...(durable.capabilities ?? [])];
  return {
    workspaceId: durable.workspaceId,
    actorId: durable.agentId,
    ownerId: durable.ownerId,
    enrollmentId: durable.enrollmentId,
    projectId: durable.projectId,
    role: durable.role,
    capabilities,
    workspaceGlobal: currentWorkspaceGlobalAuthority(claims, capabilities)
  };
}

/** CLI/hook project assertions keep filesystem scope at the caller's live repository binding. */
export async function assertActiveHubTokenEnrollment(
  store: HubTokenEnrollmentReader,
  claims: HubTokenClaims,
  projectId?: string
): Promise<void> {
  const principal = await resolveHubTokenAgentPrincipal(store, claims);
  if (principal && !principal.workspaceGlobal && principal.projectId && principal.projectId !== (projectId ?? claims.project_id)) {
    throw new Error("Hub token durable project binding changed.");
  }
}

/**
 * Recheck only authority evidenced by a newly hydrated kernel. A refresh can observe a newer
 * project/owner/role/capability than the enrollment point read, so that older admission cannot
 * authorize the handler. This does not use frame/cache claims, change local-token scope rules,
 * or make the enrollment reads and provider effect atomic. The adapter supplies projectSource
 * from its verified repository binding or transport, never from request text. A signed project
 * claim remains a restriction here; it does not create filesystem scope.
 */
export function assertCurrentHubTokenActor(
  claims: HubTokenClaims,
  binding: HubTokenBinding,
  current: {
    actor?: Pick<HubActor, "id" | "workspaceId" | "projectId" | "ownerId" | "capabilities">;
    role?: SeatRole;
  },
  projectSource: "repo-binding" | "request"
): void {
  assertHubTokenBinding(claims, binding);
  const actor = current.actor;
  if (!claims.actor_id || !actor || actor.id !== claims.actor_id || actor.workspaceId !== claims.workspace_id || actor.ownerId !== claims.sub) {
    throw new Error("Hub token durable enrollment binding changed.");
  }
  if (!current.role) throw new Error("Hub token actor has no active workspace role.");
  const workspaceGlobal = currentWorkspaceGlobalAuthority(claims, actor.capabilities);
  const projectId = binding.projectId ?? claims.project_id;
  if (!workspaceGlobal && (
    (actor.projectId && actor.projectId !== projectId) ||
    (projectSource === "request" && projectId && !actor.projectId)
  )) {
    throw new Error("Hub token durable project binding changed.");
  }
}

function encodeBase64Url(value: Buffer | string): string {
  return Buffer.from(value).toString("base64url");
}

function decodeJson<T>(value: string): T {
  return JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as T;
}

function sign(input: string, secret: string): string {
  return createHmac("sha256", secret).update(input).digest("base64url");
}

function safeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

export function createHubToken(input: HubTokenInput): { token: string; claims: HubTokenClaims } {
  if (!input.secret.trim()) throw new Error("Hub token secret is required.");
  if (input.scopeMode === "workspace-global" && input.projectId) {
    throw new Error("Workspace-global hub tokens must not carry a project binding.");
  }
  const nowSeconds = Math.floor((input.now ?? new Date()).getTime() / 1000);
  if (!Number.isFinite(nowSeconds)) throw new Error("Hub token now must be finite.");
  const claims: HubTokenClaims = {
    aud: "authenticated",
    role: "authenticated",
    iss: "serai",
    sub: input.userId,
    workspace_id: input.workspaceId,
    scope_contract: HUB_TOKEN_SCOPE_CONTRACT_VERSION,
    // Absence of projectId is never authority for workspace-global access. Project is the safe
    // default and the transport resolver derives the actor's durable project when necessary.
    scope_mode: input.scopeMode ?? "project",
    project_id: input.projectId,
    actor_id: input.actorId,
    enrollment_id: input.enrollmentId,
    iat: nowSeconds,
    exp: nowSeconds + (input.expiresInSeconds ?? 900),
    jti: input.jwtId ?? randomUUID()
  };
  const header = {
    alg: "HS256",
    typ: "JWT"
  };
  const unsigned = `${encodeBase64Url(JSON.stringify(header))}.${encodeBase64Url(JSON.stringify(claims))}`;
  return {
    token: `${unsigned}.${sign(unsigned, input.secret)}`,
    claims
  };
}

export function verifyHubToken(token: string, secret: string, now: Date = new Date()): HubTokenClaims {
  if (!secret.trim()) throw new Error("Hub token secret is required.");
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("Hub token must be a compact JWT.");
  const [encodedHeader, encodedPayload, signature] = parts as [string, string, string];
  const header = decodeJson<{ alg?: string; typ?: string }>(encodedHeader);
  if (header.alg !== "HS256" || header.typ !== "JWT") {
    throw new Error("Hub token must use HS256 JWT format.");
  }

  const unsigned = `${encodedHeader}.${encodedPayload}`;
  const expected = sign(unsigned, secret);
  if (!safeEqual(signature, expected)) {
    throw new Error("Hub token signature is invalid.");
  }

  const claims = decodeJson<HubTokenClaims>(encodedPayload);
  const required = [claims.aud, claims.role, claims.iss, claims.sub, claims.workspace_id, claims.iat, claims.exp, claims.jti];
  if (required.some((value) => value === undefined || value === null || value === "")) {
    throw new Error("Hub token is missing required claims.");
  }
  if (claims.aud !== "authenticated" || claims.role !== "authenticated" || claims.iss !== "serai") {
    throw new Error("Hub token audience, role, or issuer is invalid.");
  }
  if (!Number.isFinite(claims.iat) || !Number.isFinite(claims.exp)) {
    throw new Error("Hub token must be encoded with finite numeric iat and exp claims.");
  }
  const nowSeconds = Math.floor(now.getTime() / 1000);
  if (!Number.isFinite(nowSeconds)) {
    throw new Error("Hub token verify now must be finite.");
  }
  if (claims.exp <= nowSeconds) {
    throw new Error("Hub token is expired.");
  }
  if (claims.iat > nowSeconds + 60) {
    throw new Error("Hub token was issued in the future.");
  }
  return claims;
}

export function assertHubTokenBinding(claims: HubTokenClaims, binding: HubTokenBinding): void {
  if (claims.workspace_id !== binding.workspaceId) {
    throw new Error(`Hub token workspace mismatch: expected ${binding.workspaceId}.`);
  }
  if (claims.project_id && binding.projectId !== undefined && claims.project_id !== binding.projectId) {
    throw new Error(`Hub token project mismatch: expected ${binding.projectId}.`);
  }
  if (binding.actorId) {
    if (!claims.actor_id) {
      throw new Error(`Hub token actor binding is required for actor ${binding.actorId}.`);
    }
    if (claims.actor_id !== binding.actorId) {
      throw new Error(`Hub token actor mismatch: expected ${binding.actorId}.`);
    }
  }
  if (binding.userId && claims.sub !== binding.userId) {
    throw new Error(`Hub token user mismatch: expected ${binding.userId}.`);
  }
}

export interface HubTokenOwnerResolutionInput {
  /** Explicit override (the CLI's `--userId` flag). When present it always wins. */
  explicitUserId?: string;
  workspaceId: UUID;
  actorId?: UUID;
  /** Project-scoped actor snapshot (`runtimeStore.snapshot().actors`). May omit the actor on the live store. */
  actors: ReadonlyArray<{ id: UUID; workspaceId: UUID; ownerId?: UUID }>;
  /** Workspace snapshot retained for older callers; workspace ownership is not a safe token-sub fallback. */
  workspaces: ReadonlyArray<{ id: UUID; ownerId?: UUID }>;
}

/**
 * Resolve the `userId` (Supabase `auth.uid()` subject) for a hub token.
 *
 * Precedence: explicit `--userId` → the resolved actor's `ownerId`.
 *
 * Do not fall back to the workspace owner when the actor row is absent. Admin users can claim
 * agents without becoming the workspace owner, so substituting `workspace.ownerId` can mint a JWT
 * whose Supabase `sub` impersonates the owner instead of the agent's real owner. In filtered
 * snapshots the safe behavior is to require `--userId` or hydrate the actor owner explicitly.
 */
export function resolveHubTokenUserId(input: HubTokenOwnerResolutionInput): string | undefined {
  if (input.explicitUserId) return input.explicitUserId;
  const actorOwner = input.actors.find(
    (item) => item.workspaceId === input.workspaceId && item.id === input.actorId
  )?.ownerId;
  return actorOwner;
}

export function getHubTokenSecret(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.SERAI_HUB_TOKEN_SECRET ?? env.SUPABASE_JWT_SECRET;
}

export function hubTokenAuthIsRequired(env: NodeJS.ProcessEnv = process.env): boolean {
  if (
    env.SERAI_ALLOW_UNAUTHENTICATED_HUB === "1" ||
    env.SERAI_AUTH_MODE === "demo" ||
    env.SERAI_AUTH_MODE === "local" ||
    env.SERAI_FORCE_DEMO === "1" ||
    env.VEGRUN_FORCE_DEMO === "1"
  ) {
    return false;
  }
  return (
    env.SERAI_REQUIRE_HUB_TOKEN === "1" ||
    env.SERAI_AUTH_MODE === "hub-token" ||
    Boolean(getHubTokenSecret(env)) ||
    Boolean(env.NEXT_PUBLIC_SUPABASE_URL && env.SUPABASE_JWT_SECRET)
  );
}
