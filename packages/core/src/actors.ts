import type { HubActor, HubDataset, SeatRole, UUID, WorkspaceMember } from "./types.js";

/** Retired identities remain addressable by id, but must not join implicit actor selection. */
export function isRetiredActor(actor: Pick<HubActor, "metadata">): boolean {
  return Boolean((actor.metadata as { retired?: unknown } | undefined)?.retired);
}

/** Workspace-scoped point-read key for one agent identity. */
export interface AgentIdentityScope {
  workspaceId: UUID;
  /**
   * Optional project narrowing. A workspace-GLOBAL identity (`projectId` unset) belongs to every
   * project in its workspace, so it satisfies any project scope; a project-bound identity
   * satisfies only its own. An absent `projectId` asks the workspace-wide question and therefore
   * admits project-bound identities too.
   */
  projectId?: UUID;
}

/**
 * THE scope predicate for "is this agent identity addressable in this scope?".
 *
 * Deliberately shared between the hydrated-dataset fast path and the targeted store read so the
 * two can never answer the same question differently — the exact drift FW-F2 was about. Retirement
 * is NOT part of it: a retired identity is excluded from implicit actor SELECTION
 * (`isRetiredActor`), but its history stays readable, so it remains a valid explicit filter target.
 */
export function agentIdentityInScope(
  actor: Pick<HubActor, "workspaceId" | "projectId">,
  scope: AgentIdentityScope
): boolean {
  if (actor.workspaceId !== scope.workspaceId) return false;
  if (!scope.projectId) return true;
  return !actor.projectId || actor.projectId === scope.projectId;
}

/** Find one agent identity by id inside a workspace, from an in-memory actor relation. */
export function findAgentIdentityInActors(
  actors: readonly HubActor[],
  input: { workspaceId: UUID; actorId: UUID }
): HubActor | undefined {
  return actors.find((actor) => actor.id === input.actorId && actor.workspaceId === input.workspaceId);
}

/** Agent and verified-human principals inherit the same current workspace membership rule. */
export function resolveWorkspaceMembership(
  dataset: Pick<HubDataset, "workspaces" | "members">,
  workspaceId: UUID,
  userId?: UUID
): { role?: SeatRole; member?: WorkspaceMember; isOwner: boolean } {
  const workspace = dataset.workspaces.find((item) => item.id === workspaceId);
  const member = userId
    ? dataset.members.find((item) => item.workspaceId === workspaceId && item.userId === userId && item.status === "active")
    : undefined;
  // Workspace ownership remains authoritative, independently of an optional member row.
  const isOwner = Boolean(userId && workspace?.ownerId === userId);
  return { role: isOwner ? "owner" : member?.role, member, isOwner };
}

/**
 * Attribution for an already authenticated human: prefer their live exact-project actor, then
 * their workspace actor. A workspace-wide request retains the existing first-owned-actor rule.
 * Caller-supplied actor ids and retired identities cannot select the writing principal.
 */
export function findOwnedActorForAttribution(
  actors: readonly HubActor[],
  scope: AgentIdentityScope,
  ownerId: UUID
): HubActor | undefined {
  const eligible = (actor: HubActor) => actor.ownerId === ownerId && !isRetiredActor(actor) && agentIdentityInScope(actor, scope);
  return actors.find((actor) => eligible(actor) && (!scope.projectId || actor.projectId === scope.projectId))
    ?? (scope.projectId ? actors.find((actor) => eligible(actor) && !actor.projectId) : undefined);
}
