import { randomUUID } from "node:crypto";
import { resolveActorAccess } from "./access.js";
import { createReceipt, sha256 } from "./receipt.js";
import type {
  HubDataset,
  OwnerElevationCapability,
  OwnerElevationGrant,
  OwnerElevationTier,
  ToolCallReceipt,
  UUID
} from "./types.js";

// Inclusive capability tiers: build ⊂ admin ⊂ root. `root` is full sudo — everything the
// human owner can do from agent surfaces. Each tier's array is the FULL set it unlocks (the
// inclusion is materialised here, not implied), so `capabilitiesForTier` is a pure lookup and
// the policy/store layers never have to re-derive the ladder.
const BUILD_CAPABILITIES: OwnerElevationCapability[] = [
  "workspace.create",
  "project.create",
  "project.rename"
];

const ADMIN_CAPABILITIES: OwnerElevationCapability[] = [
  ...BUILD_CAPABILITIES,
  "workspace.rename",
  "member.manage",
  "seat.manage"
];

const ROOT_CAPABILITIES: OwnerElevationCapability[] = [
  ...ADMIN_CAPABILITIES,
  "workspace.delete",
  "project.delete",
  "agent.mint",
  "connector.manage",
  "policy.manage"
];

const TIER_CAPABILITIES: Record<OwnerElevationTier, OwnerElevationCapability[]> = {
  build: BUILD_CAPABILITIES,
  admin: ADMIN_CAPABILITIES,
  root: ROOT_CAPABILITIES
};

export const ownerElevationTierRank: Record<OwnerElevationTier, number> = {
  build: 10,
  admin: 20,
  root: 30
};

// Binding-policy override: even under `root`, these destructive / identity-minting
// capabilities still require a per-action human approval. The persistent grant lets the agent
// ACT; it does not let it nuke the account or mint credentials without a per-action tap.
const ALWAYS_APPROVE_CAPABILITIES: ReadonlySet<OwnerElevationCapability> = new Set([
  "workspace.delete",
  "project.delete",
  "agent.mint"
]);

// Every capability that is gated behind owner elevation. Used by the surfaces to mark a tool
// call as an owner-level action so the policy gate hard-blocks it without a live grant.
export const OWNER_LEVEL_CAPABILITIES: readonly OwnerElevationCapability[] = ROOT_CAPABILITIES;

// The always-approve subset as a stable, ordered list (kept in ROOT_CAPABILITIES order for
// determinism). The live policy gate consumes this when it needs to enumerate which owner-level
// capabilities STILL require a per-action human approval even under an active grant. Mirrors
// ALWAYS_APPROVE_CAPABILITIES — the materialised projection so consumers never reach into the Set.
export const OWNER_ALWAYS_APPROVE_CAPABILITIES: readonly OwnerElevationCapability[] =
  ROOT_CAPABILITIES.filter((capability) => ALWAYS_APPROVE_CAPABILITIES.has(capability));

// The static projection from a hub tool NAME to the owner-elevation capability it exercises. This
// is what makes the policy facet live: the harness/orchestrator looks a tool up here, and if it
// resolves it marks the call `ownerLevelAction` and computes `ownerElevationGranted` against the
// actor's live grant before handing both to the Cedar engine. Tools absent from this map are
// ordinary (non-owner-level) calls and never touch the elevation gate. The grant lifecycle tools
// themselves (`hub_grant_owner_elevation` / `hub_revoke_owner_elevation`) are intentionally NOT
// here — they are owner-only by their own chokepoint (the acting principal's workspace member must
// be the workspace owner, see `resolveOwnerElevationAuthorizer`), not gated by a pre-existing
// grant, so routing them through this facet would be circular.
export const OWNER_LEVEL_TOOL_CAPABILITIES: Readonly<Record<string, OwnerElevationCapability>> = {
  hub_create_workspace: "workspace.create",
  hub_rename_workspace: "workspace.rename",
  hub_delete_workspace: "workspace.delete",
  hub_create_project: "project.create",
  hub_rename_project: "project.rename",
  hub_delete_project: "project.delete",
  hub_manage_member: "member.manage",
  hub_manage_seat: "seat.manage",
  hub_mint_agent: "agent.mint",
  hub_manage_connector: "connector.manage",
  hub_manage_policy: "policy.manage"
};

// Resolve the owner-level capability a tool exercises, or undefined when the tool is ordinary.
export function ownerLevelCapabilityForTool(toolName: string): OwnerElevationCapability | undefined {
  return OWNER_LEVEL_TOOL_CAPABILITIES[toolName] ?? OWNER_LEVEL_TOOL_CAPABILITIES[toolName.replace(/\./g, "_")];
}

// Whether a hub tool, BY NAME, exercises an owner-level capability that ALWAYS requires a per-action
// human approval in binding policy — even when a live grant (root or otherwise) would normally let
// the call through, and regardless of any always_allow trust preset. This is the tool-name entry point
// the live policy gate must call to enforce the always-approve invariant: the harness already resolves
// tool → capability via `ownerLevelCapabilityForTool`, and this collapses that into the single boolean
// the gate enforces. Returns false for ordinary (non-owner-level) tools and for owner-level tools that
// are NOT in the always-approve set (e.g. workspace.create / member.manage).
export function ownerAlwaysApproveForTool(toolName: string): boolean {
  const capability = ownerLevelCapabilityForTool(toolName);
  return capability !== undefined && requiresElevationApproval(capability);
}

export function capabilitiesForTier(tier: OwnerElevationTier): OwnerElevationCapability[] {
  return [...TIER_CAPABILITIES[tier]];
}

export function tierGrantsCapability(tier: OwnerElevationTier, capability: OwnerElevationCapability): boolean {
  return TIER_CAPABILITIES[tier].includes(capability);
}

// Whether a granted capability still demands a per-action approval (the always-approve set).
export function requiresElevationApproval(capability: OwnerElevationCapability): boolean {
  return ALWAYS_APPROVE_CAPABILITIES.has(capability);
}

export function isOwnerElevationGrantActive(grant: OwnerElevationGrant, now: Date = new Date()): boolean {
  if (grant.status !== "active") return false;
  if (grant.expiresAt && Date.parse(grant.expiresAt) <= now.getTime()) return false;
  return true;
}

export interface ResolvedOwnerElevation {
  grant?: OwnerElevationGrant;
  tier?: OwnerElevationTier;
  capabilities: OwnerElevationCapability[];
}

// Resolve the strongest live grant for an actor. Multiple active grants (e.g. an upgrade layered
// over an older tier) collapse to the highest tier; an expired or revoked grant never counts.
export function resolveOwnerElevation(
  dataset: HubDataset,
  workspaceId: UUID,
  actorId: UUID,
  now: Date = new Date()
): ResolvedOwnerElevation {
  const grant = dataset.ownerElevationGrants
    .filter((item) => item.workspaceId === workspaceId && item.actorId === actorId)
    .filter((item) => isOwnerElevationGrantActive(item, now))
    .sort((left, right) => ownerElevationTierRank[right.tier] - ownerElevationTierRank[left.tier])[0];
  if (!grant) return { capabilities: [] };
  return { grant, tier: grant.tier, capabilities: capabilitiesForTier(grant.tier) };
}

export function actorHasElevationCapability(
  dataset: HubDataset,
  workspaceId: UUID,
  actorId: UUID,
  capability: OwnerElevationCapability,
  now: Date = new Date()
): boolean {
  const resolved = resolveOwnerElevation(dataset, workspaceId, actorId, now);
  return Boolean(resolved.tier && tierGrantsCapability(resolved.tier, capability));
}

export type OwnerElevationAuthorizerField = "grantedBy" | "revokedBy";

const OWNER_ELEVATION_AUTHORIZER_ACTIONS: Record<OwnerElevationAuthorizerField, { action: string; ownerOnly: string }> = {
  grantedBy: {
    action: "Granting owner elevation",
    ownerOnly: "Granting owner elevation requires the workspace owner; an agent cannot self-grant."
  },
  revokedBy: {
    action: "Revoking owner elevation",
    ownerOnly: "Revoking owner elevation requires the workspace owner."
  }
};

export interface OwnerElevationAuthorizerRefusals {
  /** The acting principal's workspace member is not the workspace owner. */
  ownerOnly: string;
  /** The caller typed a `grantedBy` / `revokedBy` that is not the acting principal's member. */
  claimRefused: string;
}

/**
 * The two fixed sentences `resolveOwnerElevationAuthorizer` refuses an AUTHORITY question with.
 * Neither carries an id or caller text, so they are the only ones the router's pre-approval
 * precondition writes to a receipt. The resolver's other two throws (unknown workspace, which
 * names the id, and no acting principal) are not in this set.
 */
export function ownerElevationAuthorizerRefusals(field: OwnerElevationAuthorizerField): OwnerElevationAuthorizerRefusals {
  const { action, ownerOnly } = OWNER_ELEVATION_AUTHORIZER_ACTIONS[field];
  return {
    ownerOnly,
    claimRefused: `${action} does not accept a caller-supplied authorizer (${field}): the authorizer is always the acting principal's workspace member, who must be the workspace owner.`
  };
}

export interface OwnerElevationAuthorizerInput {
  workspaceId: UUID;
  principalId?: UUID;
  claimed?: UUID;
  field: OwnerElevationAuthorizerField;
}

/** The authorizer rule's answer as data: the derived member, or which refusal applies. */
export type OwnerElevationAuthorizerDecision =
  | { userId: UUID }
  | { refusal: "unknown_workspace" | "no_principal" | "owner_only" | "claim_refused" };

/**
 * The grantor / revoker of an owner-elevation grant is never a caller claim. It is the workspace
 * member behind the ACTING principal — the member an agent identity is bound to (`actor.ownerId`),
 * or, for the web session path whose principal is the verified user id itself, the active member
 * whose user id IS the principal — and that member must be the workspace owner. A supplied
 * `grantedBy` / `revokedBy` is only ever a confirmation: equal is accepted, different is refused,
 * and an explicitly supplied empty string is different.
 * Typing the owner's user id therefore proves nothing; who is acting decides.
 *
 * This is the ONE implementation of the rule. `resolveOwnerElevationAuthorizer` (the execution
 * path) throws on its refusals; the router's pre-approval precondition
 * (tool-router/native-preconditions.ts) reads the same decision without an exception.
 */
export function decideOwnerElevationAuthorizer(
  dataset: HubDataset,
  input: OwnerElevationAuthorizerInput
): OwnerElevationAuthorizerDecision {
  const workspace = dataset.workspaces.find((item) => item.id === input.workspaceId);
  if (!workspace) return { refusal: "unknown_workspace" };
  if (!input.principalId) return { refusal: "no_principal" };
  const access = resolveActorAccess(dataset, input.workspaceId, input.principalId);
  let userId: UUID | undefined;
  if (access.actor) {
    // An agent identity of this workspace: its member must hold an active role.
    userId = access.role ? access.userId : undefined;
  } else {
    // Not an agent identity here: the principal must itself be the owner's or an active member's user id.
    const isMember =
      workspace.ownerId === input.principalId ||
      dataset.members.some(
        (item) => item.workspaceId === input.workspaceId && item.userId === input.principalId && item.status === "active"
      );
    userId = isMember ? input.principalId : undefined;
  }
  if (!userId || userId !== workspace.ownerId) return { refusal: "owner_only" };
  // A claim that was supplied at all must name the derived member exactly. An empty string is a
  // supplied claim that names nobody, so it is refused like any other mismatch; only an absent
  // claim (undefined, or a JSON null) falls through to the derived member.
  if (input.claimed !== undefined && input.claimed !== null && input.claimed !== userId) return { refusal: "claim_refused" };
  return { userId };
}

/** `decideOwnerElevationAuthorizer`, throwing its refusal: the form every write path uses. */
export function resolveOwnerElevationAuthorizer(dataset: HubDataset, input: OwnerElevationAuthorizerInput): UUID {
  const decision = decideOwnerElevationAuthorizer(dataset, input);
  if ("userId" in decision) return decision.userId;
  const { action } = OWNER_ELEVATION_AUTHORIZER_ACTIONS[input.field];
  const { ownerOnly, claimRefused } = ownerElevationAuthorizerRefusals(input.field);
  switch (decision.refusal) {
    case "unknown_workspace":
      throw new Error(`${action} requires a known workspace: ${input.workspaceId}`);
    case "no_principal":
      throw new Error(`${action} requires an acting principal.`);
    case "owner_only":
      throw new Error(ownerOnly);
    default:
      throw new Error(claimRefused);
  }
}

export interface GrantOwnerElevationInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  // The agent identity the grant is minted FOR.
  actorId: UUID;
  tier: OwnerElevationTier;
  // WHO IS ACTING: an agent identity of the workspace, or the verified session user id on the web
  // path. The grantor is derived from it and must be the workspace owner.
  principalId: UUID;
  // Optional confirmation only. Never the source of the stored grantor: a value different from the
  // derived member is refused.
  grantedBy?: UUID;
  reason?: string;
  sourceReceiptIds?: UUID[];
  now?: Date;
}

/** Why a grant's target agent is refused. */
export type OwnerElevationGrantTargetRefusal = "unknown_agent" | "not_owner_agent";

/** The fixed sentences for a refused grant target. Neither carries an id or any caller text. */
export const OWNER_ELEVATION_GRANT_TARGET_REFUSALS = {
  unknown_agent: "Granting owner elevation requires a known agent identity.",
  not_owner_agent: "Granting owner elevation requires the agent to belong to the workspace owner."
} as const satisfies Record<OwnerElevationGrantTargetRefusal, string>;

/**
 * The grant-target rule as data: the target must be an agent identity of the workspace, held by
 * the workspace owner. `createOwnerElevationGrant` throws from this verdict and the router asks it
 * before opening an approval, so the two answers cannot drift. An unknown workspace has no agents.
 */
export function decideOwnerElevationGrantTarget(
  dataset: Pick<HubDataset, "workspaces" | "actors">,
  input: { workspaceId: UUID; actorId: UUID }
): { ok: true } | { refusal: OwnerElevationGrantTargetRefusal } {
  const workspace = dataset.workspaces.find((item) => item.id === input.workspaceId);
  const actor = dataset.actors.find((item) => item.workspaceId === input.workspaceId && item.id === input.actorId);
  if (!workspace || !actor) return { refusal: "unknown_agent" };
  return actor.ownerId === workspace.ownerId ? { ok: true } : { refusal: "not_owner_agent" };
}

// Build an owner-elevation grant with the full owner-only invariant enforced. This is the single
// chokepoint that prevents privilege escalation: the grantor is derived from the acting principal
// (`resolveOwnerElevationAuthorizer`) and must be the workspace owner, so no caller can become the
// grantor by naming the owner in the input.
export function createOwnerElevationGrant(input: GrantOwnerElevationInput): {
  grant: OwnerElevationGrant;
  receipt: ToolCallReceipt;
} {
  const workspace = input.dataset.workspaces.find((item) => item.id === input.workspaceId);
  if (!workspace) {
    throw new Error(`Granting owner elevation requires a known workspace: ${input.workspaceId}`);
  }
  const grantedBy = resolveOwnerElevationAuthorizer(input.dataset, {
    workspaceId: input.workspaceId,
    principalId: input.principalId,
    claimed: input.grantedBy,
    field: "grantedBy"
  });
  const target = decideOwnerElevationGrantTarget(input.dataset, { workspaceId: input.workspaceId, actorId: input.actorId });
  if ("refusal" in target) {
    throw new Error(
      target.refusal === "unknown_agent"
        ? `Granting owner elevation requires a known agent identity: ${input.actorId}`
        : OWNER_ELEVATION_GRANT_TARGET_REFUSALS.not_owner_agent
    );
  }

  const grantedAt = (input.now ?? new Date()).toISOString();
  const grant: OwnerElevationGrant = {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    ownerId: workspace.ownerId,
    tier: input.tier,
    status: "active",
    grantedBy,
    grantedAt,
    reason: input.reason,
    sourceReceiptIds: input.sourceReceiptIds ?? []
  };

  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_grant_owner_elevation",
    riskLevel: "destructive",
    status: "planned",
    outputHash: sha256(grant),
    input: {
      actorId: input.actorId,
      tier: input.tier,
      grantedBy,
      reason: input.reason
    }
  });

  return { grant, receipt };
}

export interface RevokeOwnerElevationInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  grant: OwnerElevationGrant;
  // WHO IS ACTING (see GrantOwnerElevationInput.principalId). The revoker is derived from it and
  // must be the workspace owner.
  principalId: UUID;
  // Optional confirmation only; a value different from the derived member is refused.
  revokedBy?: UUID;
  reason?: string;
  now?: Date;
}

export function revokeOwnerElevationGrant(input: RevokeOwnerElevationInput): {
  grant: OwnerElevationGrant;
  receipt: ToolCallReceipt;
} {
  const workspace = input.dataset.workspaces.find((item) => item.id === input.workspaceId);
  if (!workspace) {
    throw new Error(`Revoking owner elevation requires a known workspace: ${input.workspaceId}`);
  }
  const revokedBy = resolveOwnerElevationAuthorizer(input.dataset, {
    workspaceId: input.workspaceId,
    principalId: input.principalId,
    claimed: input.revokedBy,
    field: "revokedBy"
  });
  if (input.grant.workspaceId !== input.workspaceId) {
    throw new Error("Owner elevation grant does not belong to this workspace.");
  }

  const revokedAt = (input.now ?? new Date()).toISOString();
  const grant: OwnerElevationGrant = {
    ...input.grant,
    status: "revoked",
    revokedAt,
    revokedBy
  };

  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.grant.actorId,
    toolName: "hub_revoke_owner_elevation",
    riskLevel: "write",
    status: "planned",
    outputHash: sha256(grant),
    input: {
      grantId: input.grant.id,
      revokedBy,
      reason: input.reason
    }
  });

  return { grant, receipt };
}

// Minimal store surface the orchestrators need; every backend (in-memory/JSONL/Supabase)
// satisfies it. Keeps the pure builders above free of store dependencies.
export interface OwnerElevationMutableStore {
  snapshot(): HubDataset;
  appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt;
  appendOwnerElevationGrant(grant: OwnerElevationGrant): OwnerElevationGrant;
}

export function grantOwnerElevationOnStore(
  store: OwnerElevationMutableStore,
  input: Omit<GrantOwnerElevationInput, "dataset">
): { grant: OwnerElevationGrant; receipt: ToolCallReceipt } {
  const built = createOwnerElevationGrant({ ...input, dataset: store.snapshot() });
  const receipt = store.appendReceipt(built.receipt);
  const grant = store.appendOwnerElevationGrant({ ...built.grant, sourceReceiptIds: [receipt.id] });
  return { grant, receipt };
}

export interface RevokeOwnerElevationOnStoreInput {
  workspaceId: UUID;
  projectId?: UUID;
  grantId: UUID;
  // The acting principal; the revoker is derived from it (see RevokeOwnerElevationInput).
  principalId: UUID;
  // Optional confirmation only.
  revokedBy?: UUID;
  reason?: string;
  now?: Date;
}

export function revokeOwnerElevationOnStore(
  store: OwnerElevationMutableStore,
  input: RevokeOwnerElevationOnStoreInput
): { grant: OwnerElevationGrant; receipt: ToolCallReceipt } {
  const dataset = store.snapshot();
  const existing = dataset.ownerElevationGrants.find(
    (grant) => grant.id === input.grantId && grant.workspaceId === input.workspaceId
  );
  if (!existing) {
    throw new Error(`Unknown owner elevation grant: ${input.grantId}`);
  }
  const built = revokeOwnerElevationGrant({
    dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    grant: existing,
    principalId: input.principalId,
    revokedBy: input.revokedBy,
    reason: input.reason,
    now: input.now
  });
  const receipt = store.appendReceipt(built.receipt);
  const grant = store.appendOwnerElevationGrant(built.grant);
  return { grant, receipt };
}

export function listOwnerElevationGrants(
  dataset: HubDataset,
  workspaceId: UUID,
  options: { actorId?: UUID; activeOnly?: boolean; now?: Date } = {}
): OwnerElevationGrant[] {
  const now = options.now ?? new Date();
  return dataset.ownerElevationGrants
    .filter((grant) => grant.workspaceId === workspaceId)
    .filter((grant) => !options.actorId || grant.actorId === options.actorId)
    .filter((grant) => !options.activeOnly || isOwnerElevationGrantActive(grant, now))
    .sort((left, right) => Date.parse(right.grantedAt) - Date.parse(left.grantedAt));
}
