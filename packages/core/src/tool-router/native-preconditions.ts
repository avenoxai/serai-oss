import {
  decideOwnerElevationAuthorizer,
  decideOwnerElevationGrantTarget,
  OWNER_ELEVATION_GRANT_TARGET_REFUSALS,
  ownerElevationAuthorizerRefusals,
  type OwnerElevationAuthorizerField
} from "../owner-elevation.js";
import { recordInput, stringField } from "../tool-executors/field-parsers.js";
import { decideTriggerRegistrationPrincipal, TRIGGER_REGISTRATION_REFUSALS } from "../triggers.js";
import type { HubDataset, UUID } from "../types.js";

/**
 * Identity preconditions for the few native tools whose acting actor can never be allowed to run
 * them, whatever a human later approves. The router evaluates this after the access check and
 * before policy / approval planning, so a refused authority claim opens no approval request.
 *
 * It is an identity rule, not a policy posture: no mode (yolo included) relaxes it. It reads only
 * the snapshot the router already holds (identity facets), never the store.
 *
 * Deliberately a closed switch over exactly three tool names. Every other tool returns undefined.
 * Each case CALLS the execution-time decision (`decideTriggerRegistrationPrincipal` in
 * triggers.ts, `decideOwnerElevationAuthorizer` in owner-elevation.ts, the decision
 * `resolveOwnerElevationAuthorizer` throws from, and for a grant `decideOwnerElevationGrantTarget`,
 * the decision `createOwnerElevationGrant` throws from) rather than restating it, so the answer before
 * the approval and the answer when the approved call runs cannot drift. Those rules stay the
 * authority on the write; this only moves the refusal ahead of the approval.
 */

export interface NativeToolPreconditionInput {
  toolName: string;
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  toolInput: unknown;
}

export interface NativeToolPreconditionRefusal {
  /** A fixed sentence. Never caller-supplied text, never a member or actor id. */
  reason: string;
}

/**
 * The owner-only sentences, read from the resolver so they cannot drift from it. The second fixed
 * sentence (a typed claim that is not the owner's member) is `ownerElevationAuthorizerRefusals(field).claimRefused`.
 */
export const GRANT_OWNER_ELEVATION_REFUSAL = ownerElevationAuthorizerRefusals("grantedBy").ownerOnly;
export const REVOKE_OWNER_ELEVATION_REFUSAL = ownerElevationAuthorizerRefusals("revokedBy").ownerOnly;

function claimedMember(toolInput: unknown, field: OwnerElevationAuthorizerField): string | undefined {
  if (!toolInput || typeof toolInput !== "object" || Array.isArray(toolInput)) return undefined;
  const value = (toolInput as Record<string, unknown>)[field];
  return typeof value === "string" ? value : undefined;
}

/**
 * The owner-elevation authorizer rule, asked before the approval. The verdict is
 * `decideOwnerElevationAuthorizer`'s, with two things this route adds on top (both only refuse
 * more, never less):
 *
 * - the acting principal must be an agent identity of the workspace. The rule also accepts a
 *   verified session user id (the web path); on the governed route a bare user id is not an actor.
 * - an empty typed claim is refused. The rule and the executor's field parser read "" as absent;
 *   a caller that typed the field named nobody, which is not the owner's member.
 *
 * Only the rule's two fixed authority sentences reach the receipt: the claim refusal, and
 * owner-only for every other refusal (unknown workspace and no principal included, whose own
 * sentences are not written here).
 */
function ownerElevationAuthorizerRefusal(
  dataset: HubDataset,
  input: NativeToolPreconditionInput,
  field: OwnerElevationAuthorizerField
): NativeToolPreconditionRefusal | undefined {
  const { ownerOnly, claimRefused } = ownerElevationAuthorizerRefusals(field);
  const actorId = input.actorId;
  if (!actorId || !dataset.actors.some((actor) => actor.workspaceId === input.workspaceId && actor.id === actorId)) {
    return { reason: ownerOnly };
  }
  const claimed = claimedMember(input.toolInput, field);
  const decision = decideOwnerElevationAuthorizer(dataset, { workspaceId: input.workspaceId, principalId: actorId, claimed, field });
  if ("refusal" in decision) return { reason: decision.refusal === "claim_refused" ? claimRefused : ownerOnly };
  return claimed === "" ? { reason: claimRefused } : undefined;
}

export function nativeToolPrecondition(
  dataset: HubDataset,
  input: NativeToolPreconditionInput
): NativeToolPreconditionRefusal | undefined {
  switch (input.toolName) {
    case "hub.register_trigger": {
      const decision = decideTriggerRegistrationPrincipal(dataset, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId
      });
      return "refusal" in decision ? { reason: TRIGGER_REGISTRATION_REFUSALS[decision.refusal] } : undefined;
    }
    case "hub.grant_owner_elevation": {
      const authorizerRefusal = ownerElevationAuthorizerRefusal(dataset, input, "grantedBy");
      // The authorizer answers first, as it does at execution: a caller who may not grant learns
      // nothing about which agents exist or whose they are.
      if (authorizerRefusal || !input.actorId) return authorizerRefusal;
      // The target the executor will grant to: the named agent, or the acting one when none is
      // named (the same field parser, so "" and a non-string read as not named here too).
      const targetActorId = stringField(recordInput(input.toolInput), "targetActorId") ?? input.actorId;
      const target = decideOwnerElevationGrantTarget(dataset, { workspaceId: input.workspaceId, actorId: targetActorId });
      return "refusal" in target ? { reason: OWNER_ELEVATION_GRANT_TARGET_REFUSALS[target.refusal] } : undefined;
    }
    case "hub.revoke_owner_elevation":
      return ownerElevationAuthorizerRefusal(dataset, input, "revokedBy");
    default:
      return undefined;
  }
}
