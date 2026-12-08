import {
  agentIdentityInScope,
  findAgentIdentityInActors,
  findOwnedActorForAttribution,
  resolveResourceViewer,
  resolveResourceViewerByOwner,
  type HubDataset,
  type HubStore,
  type ResourceViewer,
  type SeatRole
} from "@serai/core";
import type { DbClient } from "./db";
import { CLOSED_BETA_DENIAL, decideSignInAccess, readAccessConfig } from "./access-control";
import { assertCoherentDataSource, WebAuthError } from "./data-source-coherence";
import { getVerifiedUserId, getVerifiedUserIdentity } from "./request-context";
import { loadRuntimeStore } from "./runtime-store";

// Write-capable seat roles (rank >= editor); operator/viewer are read-only. Mirrors core's
// minimumRoleForPermission.write === "editor".
const WRITE_CAPABLE_ROLES: ReadonlySet<SeatRole> = new Set<SeatRole>(["editor", "admin", "owner"]);

export function isWriteCapableRole(role: SeatRole | undefined): boolean {
  return role !== undefined && WRITE_CAPABLE_ROLES.has(role);
}

// Thrown when a governed web request is unauthenticated (401) or the authenticated user is
// not authorized for the requested workspace (403). Routes map `.status` onto the response.
export { WebAuthError } from "./data-source-coherence";

export interface AuthorizedWebActor {
  // Identity-bound viewer used for read redaction. In supabase mode it is derived from the
  // verified session owner — NEVER from client input.
  viewer: ResourceViewer;
  // Actor id used to attribute + authorize writes. In supabase mode it is a seat the
  // authenticated owner holds (or the owner id as a safe fallback); in demo mode it is the
  // client-supplied actor.
  actorId: string;
  // The seat id actually resolved for this viewer, or undefined when the owner holds no seat (in
  // which case actorId falls back to ownerId and writes fail closed). Lets callers decide whether
  // to offer authoring affordances without re-scanning the actor list with a possibly-non-seat id.
  ownedSeatId?: string;
  ownerId?: string;
  source: "session" | "demo";
}

/**
 * Authorize a verified human session against the pre-launch wall without requiring a
 * workspace yet. This is the shared gate for direct-RLS routes whose job is to discover
 * workspaces/projects before they can call authorizeWebViewer with a concrete scope.
 *
 * Demo mode remains intentionally exempt. Supabase callers receive the verified owner id,
 * or a WebAuthError with the same 401/403 contract as authorizeWebViewer.
 */
export async function authorizeWebSession(db: DbClient): Promise<string | undefined> {
  if (db.kind !== "supabase") {
    assertCoherentDataSource(db, { context: "authorizeWebSession" });
    return undefined;
  }

  const ownerId = await getVerifiedUserId(db.client);
  if (!ownerId) {
    throw new WebAuthError(401, "Authentication required.");
  }

  const access = readAccessConfig();
  if (access.mode === "closed") {
    const identity = await getVerifiedUserIdentity(db.client);
    const decision = decideSignInAccess({
      mode: access.mode,
      email: identity?.email,
      allowlist: access.allowlist
    });
    if (decision.action === "deny") {
      throw new WebAuthError(403, CLOSED_BETA_DENIAL);
    }
  }

  return ownerId;
}

/** Server-owned current authority reader; never supplied through request scope or cached content. */
export type WebPrincipalAuthorityReader = (scope: {
  workspaceId: string;
  projectId?: string;
}) => Promise<HubDataset>;

const readCurrentWebPrincipal: WebPrincipalAuthorityReader = async (scope) => {
  // The content store may be shared across requests for a short TTL. Principal authority
  // must come from a separate request-owned store using the same backend selector (including
  // SQLite-primary fencing). Only React's request memo applies here, never the snapshot TTL.
  // Crew membership contributes to the viewer's authority and lives in resourceAudience.
  const authority = await loadRuntimeStore(scope, { sections: ["kernel", "resourceAudience"] });
  return authority.snapshot();
};

// THE web authorization wall (finding #1). The runtime store runs with the Supabase
// service-role key, which BYPASSES RLS — so when Supabase is live, identity and membership
// MUST be enforced here in the app layer. We never trust client-supplied actorId /
// workspaceId for authorization. Demo mode serves cloned seed data only and keeps the
// public, client-supplied actor so the live demo keeps working without auth.
export async function authorizeWebViewer(
  db: DbClient,
  dataset: HubDataset,
  scope: { workspaceId: string; projectId?: string; requestedActorId?: string; requireWrite?: boolean },
  readPrincipal: WebPrincipalAuthorityReader = readCurrentWebPrincipal
): Promise<AuthorizedWebActor> {
  if (db.kind !== "supabase") {
    // Defense in depth against the split-brain (primary guard is in getDbClient): the no-auth demo
    // path trusts the client-supplied actorId, so it must never run while a live RLS-bypassing
    // service-role store env is present over real tenant data. Routes through the one choke point.
    assertCoherentDataSource(db, { context: "authorizeWebViewer" });
    const actorId = scope.requestedActorId ?? "agent_codex";
    const viewer = resolveResourceViewer(dataset, scope.workspaceId, actorId, { projectId: scope.projectId });
    const ownedSeat = dataset.actors.find((actor) => actor.id === actorId);
    return { viewer, actorId, ownedSeatId: ownedSeat?.id, ownerId: viewer.ownerId, source: "demo" };
  }

  // Verified session owner + pre-launch API gate, deduped per request. Direct-RLS discovery
  // routes use the same helper before they know which workspace to authorize.
  const ownerId = await authorizeWebSession(db);
  if (!ownerId) throw new WebAuthError(401, "Authentication required.");

  // The caller's snapshot supplies content only. Read current workspace, member, actor and
  // crew authority after session admission, without mutating the shared content store. A
  // failed current read refuses the request; a cached active seat is never a fallback.
  const principal = await readPrincipal({ workspaceId: scope.workspaceId, projectId: scope.projectId });

  // Membership: the authenticated user must hold an active role in this workspace.
  const viewer = resolveResourceViewerByOwner(principal, scope.workspaceId, ownerId, { projectId: scope.projectId });
  if (!viewer.role) {
    throw new WebAuthError(403, "You do not have access to this workspace.");
  }

  // Write paths must require a write-capable role (membership alone admits read-only operator/
  // viewer seats). Other governed mutators gate the same way; war-room emit is a durable write.
  if (scope.requireWrite && !isWriteCapableRole(viewer.role)) {
    throw new WebAuthError(403, "This action requires a write-capable role.");
  }

  // Identity is the verified session owner. We deliberately do NOT trust the client's
  // actorId; attribute writes to a seat this owner actually holds (or the owner id itself
  // as a safe fallback that fails closed in the store's per-actor access checks).
  const ownedSeat = findOwnedActorForAttribution(principal.actors, scope, ownerId);
  return { viewer, actorId: ownedSeat?.id ?? ownerId, ownedSeatId: ownedSeat?.id, ownerId, source: "session" };
}

/** The one store capability the requested-actor filter needs: a targeted identity point read. */
export type AgentIdentityReader = Pick<HubStore, "readAgentIdentity">;

/**
 * Resolve the OPTIONAL actor narrowing filter for a workspace-scoped timeline read.
 *
 * Run/policy timelines are workspace+project-scoped, NOT actor-private. Commit 5e284abbc
 * adjudicated that contract on the MCP surface ("they are workspace-scoped, not actor-private")
 * to match the CLI, which narrows only when `--actor` is passed; this is the web port of the
 * same rule. The wall's RESOLVED actorId must never be substituted for an absent client
 * request: doing so turns "show me this project's runs" into "show me one arbitrary owned seat's
 * runs", and — for a member holding no seat in scope, where the wall falls back to the owner id,
 * which matches no run event — into a permanently empty history.
 *
 * The T1-9 invariant survives intact: a client-supplied actorId is still never identity. It is a
 * filter REQUEST, honored only when it names an identity inside the scope the caller was already
 * authorized for (or the caller's own resolved owner id). Anything else raises the wall's own
 * 403. The filter can never widen a read either — workspaceId/projectId are applied by the store
 * independently of it, so this only ever narrows within an already-authorized scope.
 *
 * AUTHORITY (FW-F2). `dataset.actors` arrives through a newest-first row window (core's
 * REFRESH_ROW_WINDOW, 1000 by default, tunable per table via
 * SERAI_REFRESH_ROW_WINDOW[_AGENT_IDENTITIES]), so a workspace with more identities than the
 * window does not hold its oldest seats in memory. The snapshot therefore cannot answer an
 * existence question, and it is used ASYMMETRICALLY here:
 *
 *  - it may ACCEPT (a fast path). An accept only narrows a read the caller is already authorized
 *    for, so even a stale snapshot copy cannot widen anything; and
 *  - it may never REJECT. Every 403 goes through `store.readAgentIdentity`, a keyed read of the
 *    durable `agent_identities` row that no window size is involved in. Found in the authorized
 *    workspace and compatible with the project scope (`agentIdentityInScope` — the SAME predicate
 *    the fast path uses, so the two cannot drift) => accept. Found in another workspace, bound to
 *    a different project, or absent => the wall's 403.
 *
 * The 403 now means "no such identity in this workspace scope", not "not visible in this scope's
 * hydrated window". That is what retires the old run-event fallback: `run_events.actor_id` is a
 * foreign key onto `agent_identities(id)`, so every actor id that owns a visible event names a
 * live identity row the targeted read reaches directly. It is BROADER on existence — it also
 * accepts a legitimate seat that has not emitted an event yet — and deliberately NARROWER on
 * project binding: the retired fallback keyed off the EVENT's project_id, so a seat bound to a
 * sibling project was accepted here whenever one of its events happened to land in this scope.
 * The identity row, not the event, is the authority on where a seat lives, so that case now 403s
 * (pinned by "403s an identity bound to a different project even when it owns a visible event
 * here" in apps/web/test/run-events-dao.test.ts).
 *
 * RETIRED identities stay valid filter targets. Retirement (`metadata.retired`, `isRetiredActor`)
 * removes a seat from implicit actor SELECTION; its run history is still part of the workspace's
 * timeline and must stay readable, so `agentIdentityInScope` deliberately does not consult it.
 */
export async function resolveRequestedActorFilter(
  store: AgentIdentityReader,
  dataset: HubDataset,
  scope: { workspaceId: string; projectId?: string },
  auth: Pick<AuthorizedWebActor, "ownerId">,
  requestedActorId: string | undefined
): Promise<string | undefined> {
  if (!requestedActorId) return undefined;
  // Fast path: the identity is already in the hydrated window. Accept without a round trip.
  // Keyed by the SAME (workspaceId, actorId) lookup the store read uses, so the snapshot branch
  // and the durable branch cannot answer with different rows.
  const windowed = findAgentIdentityInActors(dataset.actors, {
    workspaceId: scope.workspaceId,
    actorId: requestedActorId
  });
  if (windowed && agentIdentityInScope(windowed, scope)) return requestedActorId;
  // A session viewer holding no agent seat resolves to their own owner id; a request to filter
  // to their own identity is theirs to make, so don't 403 it just because it isn't a seat row
  // (and never spend a read proving that an owner id is not an agent identity).
  if (auth.ownerId && requestedActorId === auth.ownerId) return requestedActorId;
  // Authority: a durable, window-independent point read scoped to the authorized workspace.
  const identity = await store.readAgentIdentity({ workspaceId: scope.workspaceId, actorId: requestedActorId });
  if (identity && agentIdentityInScope(identity, scope)) return requestedActorId;
  throw new WebAuthError(403, "That agent identity is not in this workspace scope.");
}

// Scope for a mutation route — deliberately the authorizeWebViewer scope WITHOUT
// `requireWrite`. The write check isn't a caller option here; withWebMutationAuth pins it
// on, so a mutation handler structurally cannot authorize against a read-only seat.
export type WebMutationScope = Omit<
  Parameters<typeof authorizeWebViewer>[2],
  "requireWrite"
>;

/**
 * THE typed entry point for a write web route (POST/PUT/PATCH/DELETE). It is
 * authorizeWebViewer with `requireWrite` forced on, so the most common silent-bypass —
 * a mutation that authorizes membership but forgets the write-capability gate — is
 * impossible to express through this path: the scope type omits `requireWrite`, and the
 * wrapper always sets it. Throws WebAuthError (401/403) the same way; routes map `.status`
 * onto the response exactly as they already do for authorizeWebViewer.
 */
export async function withWebMutationAuth(
  db: DbClient,
  dataset: HubDataset,
  scope: WebMutationScope,
  readPrincipal: WebPrincipalAuthorityReader = readCurrentWebPrincipal
): Promise<AuthorizedWebActor> {
  return authorizeWebViewer(db, dataset, { ...scope, requireWrite: true }, readPrincipal);
}
