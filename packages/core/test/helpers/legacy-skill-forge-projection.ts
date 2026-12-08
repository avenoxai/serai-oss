// Verbatim pre-syncbloat-0923 Skill Forge projection membership code
// (packages/core/src/skill-forge/observation-projection.ts at eec53915b), running on the old
// serializer by default.
//
// The equivalence oracle for the indexed rewrite (test/skill-forge-observation-projection.test.ts)
// and the "before" arm of test/perf/sync-daemon-hotspots.bench.ts. Do not "fix" it: its value is
// that it is exactly the old code.
import { createHash } from "node:crypto";

import type {
  SkillForgeProjectionApplyResult,
  SkillForgeProjectionMembershipResult
} from "../../src/skill-forge/observation-projection.js";
import type { SkillForgeObservation } from "../../src/types.js";
import { legacyStableJson } from "./legacy-stable-json.js";

/** Old `skillForgeProjectionLogicalKey`, on the old serializer. */
export function legacySkillForgeProjectionLogicalKey(observation: SkillForgeObservation): string {
  return legacyStableJson({
    workspaceId: observation.workspaceId,
    projectId: observation.projectId ?? null,
    scope: observation.scope,
    actorId: observation.actorId,
    sessionId: observation.sessionId ?? null,
    sessionRefKind: observation.sessionRefKind ?? null,
    unknownCanonicalId: observation.sessionRefKind === "unknown" || !observation.sessionId
      ? observation.id
      : null,
    surface: observation.surface,
    eventName: observation.eventName,
    workflowFingerprint: observation.workflowFingerprint,
    correctionHash: observation.correctionHash ?? null
  });
}

function legacyProjectionDigest(observation: SkillForgeObservation): string {
  const { acceptedProjection: _projection, ...row } = observation;
  return createHash("sha256").update(legacyStableJson(row), "utf8").digest("hex");
}

type LogicalKey = (observation: SkillForgeObservation) => string;

/** Old `applyAcceptedSkillForgeProjection`: re-keys the whole accepted set on every call. */
export function legacyApplyAcceptedSkillForgeProjection(
  accepted: SkillForgeObservation[],
  incoming: SkillForgeObservation,
  logicalKey: LogicalKey = legacySkillForgeProjectionLogicalKey
): SkillForgeProjectionApplyResult {
  const key = logicalKey(incoming);
  const canonicalMatches = accepted
    .map((observation, index) => ({ observation, index }))
    .filter(({ observation }) => observation.id === incoming.id);
  if (canonicalMatches.length > 1 || canonicalMatches.some(({ observation }) =>
    logicalKey(observation) !== key
  )) {
    return {
      status: "conflict",
      code: "canonical_identity_conflict",
      observation: canonicalMatches[0]?.observation ?? incoming
    };
  }
  const matches = accepted
    .map((observation, index) => ({ observation, index }))
    .filter(({ observation }) => logicalKey(observation) === key);
  if (matches.length > 1) {
    return { status: "conflict", code: "canonical_identity_conflict", observation: matches[0]!.observation };
  }
  const current = matches[0];
  if (!current) {
    accepted.push(incoming);
    return { status: "applied", observation: incoming };
  }

  const currentState = current.observation.acceptedProjection;
  const incomingState = incoming.acceptedProjection;
  if (!incomingState) {
    if (currentState) return { status: "stale", observation: current.observation };
    if (legacyProjectionDigest(current.observation) === legacyProjectionDigest(incoming)) {
      return { status: "unchanged", observation: current.observation };
    }
    return { status: "conflict", code: "projection_order_unknown", observation: current.observation };
  }
  if (!currentState) {
    accepted[current.index] = incoming;
    return { status: "applied", observation: incoming };
  }
  if (current.observation.id !== incoming.id) {
    return { status: "conflict", code: "canonical_identity_conflict", observation: current.observation };
  }

  const currentRevision = BigInt(currentState.revision);
  const incomingRevision = BigInt(incomingState.revision);
  if (incomingRevision > currentRevision) {
    accepted[current.index] = incoming;
    return { status: "applied", observation: incoming };
  }
  if (incomingRevision < currentRevision) return { status: "stale", observation: current.observation };
  if (incomingState.digest === currentState.digest) {
    return { status: "unchanged", observation: current.observation };
  }
  return { status: "conflict", code: "equal_projection_revision_conflict", observation: current.observation };
}

/** Old `replaceAcceptedSkillForgeProjectionMembership`: O(N^2) logical-key derivations. */
export function legacyReplaceAcceptedSkillForgeProjectionMembership(
  accepted: SkillForgeObservation[],
  incoming: readonly SkillForgeObservation[],
  preserve: readonly SkillForgeObservation[] = [],
  logicalKey: LogicalKey = legacySkillForgeProjectionLogicalKey
): SkillForgeProjectionMembershipResult {
  const next: SkillForgeObservation[] = [];
  for (const candidate of incoming) {
    const key = logicalKey(candidate);
    const selected = [...accepted];
    const selectedResult = legacyApplyAcceptedSkillForgeProjection(selected, candidate, logicalKey);
    if (selectedResult.status === "conflict") return selectedResult;
    const authoritative = selected.find((observation) => logicalKey(observation) === key);
    if (!authoritative) {
      return { status: "conflict", code: "projection_order_unknown", observation: candidate };
    }
    const result = legacyApplyAcceptedSkillForgeProjection(next, authoritative, logicalKey);
    if (result.status === "conflict") return result;
  }
  for (const candidate of preserve) {
    const result = legacyApplyAcceptedSkillForgeProjection(next, candidate, logicalKey);
    if (result.status === "conflict") return result;
  }
  accepted.splice(0, accepted.length, ...next);
  return { status: "applied", observations: accepted };
}
