import { randomUUID } from "node:crypto";
import {
  fleetOwnerClaimInstant as instant,
  fleetOwnerClaimSession as session,
  fleetOwnerClaimStatus,
  normalizeFleetOwnerClaim,
  type FleetOwnerClaim,
  type FleetOwnerWorktree
} from "./fleet-owner-claim.js";
import { mutateFleetManifest, type FleetManifest } from "./fleet-supervisor.js";

export { normalizeFleetOwnerClaim, fleetOwnerClaimStatus, type FleetOwnerClaim, type FleetOwnerWorktree } from "./fleet-owner-claim.js";

export function claimFleetOwner(path: string, input: {
  sessionId: string; ttlMinutes: number; worktrees: FleetOwnerWorktree[]; observedGeneration?: string; now?: string;
}): FleetManifest {
  const now = input.now ?? new Date().toISOString();
  const claim = normalizeFleetOwnerClaim({ ...input, generation: randomUUID(), renewedAt: now });
  return mutateFleetManifest(path, (current) => {
    const status = fleetOwnerClaimStatus(current, now);
    if (status.state === "claimed-fresh") throw new Error("fleet has a fresh owner claim; replacement refused");
    if (current.ownerClaim && input.observedGeneration !== current.ownerClaim.generation) {
      throw new Error("expired fleet takeover requires its observed generation");
    }
    if (!current.ownerClaim && input.observedGeneration !== undefined) throw new Error("observed fleet owner generation no longer exists");
    return { ...current, ownerClaim: claim, updatedAt: now };
  });
}

export function renewFleetOwner(path: string, input: { sessionId: string; generation: string; now?: string }): FleetManifest {
  const now = input.now ?? new Date().toISOString();
  instant(now);
  return mutateFleetManifest(path, (current) => {
    const claim = matchingClaim(current, input);
    if (instant(now) < instant(claim.renewedAt)) throw new Error("cannot renew a fleet owner claim after clock rollback");
    return { ...current, ownerClaim: { ...claim, renewedAt: now }, updatedAt: now };
  });
}

export function releaseFleetOwner(path: string, input: { sessionId: string; generation: string; now?: string }): FleetManifest {
  const now = input.now ?? new Date().toISOString();
  instant(now);
  return mutateFleetManifest(path, (current) => {
    matchingClaim(current, input);
    const { ownerClaim: _claim, ...rest } = current;
    return { ...rest, updatedAt: now };
  });
}

function matchingClaim(manifest: FleetManifest, input: { sessionId: string; generation: string }): FleetOwnerClaim {
  if (!manifest.ownerClaim || manifest.ownerClaim.sessionId !== session(input.sessionId) || manifest.ownerClaim.generation !== input.generation) {
    throw new Error("fleet owner mutation requires matching session owner and generation");
  }
  return manifest.ownerClaim;
}
