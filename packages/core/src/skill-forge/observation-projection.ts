import { createHash } from "node:crypto";
import { stableJson } from "../receipt.js";
import type { SkillForgeObservation } from "../types.js";

export const SKILL_FORGE_PROJECTION_CODEC = "postgres-jsonb-text.v1" as const;
export const SKILL_FORGE_PROJECTION_ORDER_SCHEME = "accepted-delivery-cardinality.v1" as const;

export interface ParsedSkillForgeProjectionEnvelope {
  canonicalRow: Record<string, unknown>;
  state: NonNullable<SkillForgeObservation["acceptedProjection"]>;
}

export function parseSkillForgeProjectionState(value: unknown): NonNullable<SkillForgeObservation["acceptedProjection"]> {
  if (!isRecord(value)) throw projectionError("Skill Forge accepted projection state is missing.");
  const codec = value.codec;
  const scheme = value.scheme;
  const revision = value.revision;
  const digest = value.digest;
  if (codec !== SKILL_FORGE_PROJECTION_CODEC || scheme !== SKILL_FORGE_PROJECTION_ORDER_SCHEME ||
      typeof revision !== "string" || !/^(0|[1-9][0-9]*)$/.test(revision) ||
      typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) {
    throw projectionError("Skill Forge accepted projection state has an unsupported codec, order, or digest shape.");
  }
  return { codec, scheme, revision, digest };
}

export type SkillForgeProjectionApplyResult =
  | { status: "applied"; observation: SkillForgeObservation }
  | { status: "unchanged" | "stale"; observation: SkillForgeObservation }
  | { status: "conflict"; code: "equal_projection_revision_conflict" | "canonical_identity_conflict" | "projection_order_unknown"; observation: SkillForgeObservation };

export type SkillForgeProjectionMembershipResult =
  | { status: "applied"; observations: SkillForgeObservation[] }
  | Extract<SkillForgeProjectionApplyResult, { status: "conflict" }>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function projectionError(message: string): Error {
  const error = new Error(message);
  error.name = "RetryableOutboxError";
  return error;
}

function rawSha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function isNullableString(value: unknown): boolean {
  return value === null || typeof value === "string";
}

function assertCanonicalRow(row: Record<string, unknown>): void {
  const requiredStrings = [
    "id", "workspace_id", "owner_id", "actor_id", "surface", "event_name",
    "workflow_fingerprint", "summary", "created_at"
  ];
  if (requiredStrings.some((field) => typeof row[field] !== "string") ||
      !isNullableString(row.project_id) || !isNullableString(row.session_id) ||
      !isNullableString(row.session_ref) || !isNullableString(row.session_ref_kind) ||
      !isNullableString(row.source_observation_id) || !isNullableString(row.correction_hash) ||
      !Array.isArray(row.signal_kinds) || row.signal_kinds.some((item) => typeof item !== "string") ||
      !Array.isArray(row.source_receipt_ids) || row.source_receipt_ids.some((item) => typeof item !== "string") ||
      !isRecord(row.metadata) ||
      !["global", "project"].includes(String(row.scope)) ||
      (row.scope === "global" && row.project_id !== null) ||
      (row.scope === "project" && typeof row.project_id !== "string")) {
    throw projectionError("Skill Forge accepted projection canonical row has invalid field types or scope.");
  }
}

export function parseSkillForgeProjectionEnvelope(value: unknown): ParsedSkillForgeProjectionEnvelope {
  if (!isRecord(value)) throw projectionError("Skill Forge accepted projection envelope is missing.");
  const canonical = value.projectionCanonical;
  const digest = value.projectionDigest;
  const order = value.projectionOrder;
  if (value.projectionCodec !== SKILL_FORGE_PROJECTION_CODEC || typeof canonical !== "string" ||
      typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest) || !isRecord(order) ||
      order.scheme !== SKILL_FORGE_PROJECTION_ORDER_SCHEME || typeof order.revision !== "string" ||
      !/^(0|[1-9][0-9]*)$/.test(order.revision)) {
    throw projectionError("Skill Forge accepted projection envelope has an unsupported codec, order, or digest shape.");
  }
  if (rawSha256(canonical) !== digest) {
    throw projectionError("Skill Forge accepted projection digest does not match the PostgreSQL canonical text bytes.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(canonical);
  } catch {
    throw projectionError("Skill Forge accepted projection canonical text is not valid JSON.");
  }
  if (!isRecord(parsed)) throw projectionError("Skill Forge accepted projection canonical text must encode one row object.");
  assertCanonicalRow(parsed);
  return {
    canonicalRow: parsed,
    state: {
      codec: SKILL_FORGE_PROJECTION_CODEC,
      scheme: SKILL_FORGE_PROJECTION_ORDER_SCHEME,
      revision: order.revision,
      digest,
      canonical
    }
  };
}

export function skillForgeProjectionLogicalKey(observation: SkillForgeObservation): string {
  return stableJson({
    workspaceId: observation.workspaceId,
    projectId: observation.projectId ?? null,
    scope: observation.scope,
    actorId: observation.actorId,
    sessionId: observation.sessionId ?? null,
    sessionRefKind: observation.sessionRefKind ?? null,
    // Unknown session provenance never proves two emissions share one semantic
    // identity. Keep each authoritative canonical distinct, matching the SQL lane.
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
  return createHash("sha256").update(stableJson(row), "utf8").digest("hex");
}

/**
 * An accepted set with each member's logical key computed ONCE and both lookups
 * (canonical id, logical key) indexed. Index lists stay in ascending array order,
 * so "the first match" means exactly what a left-to-right scan of the array means.
 *
 * syncbloat-0923: membership replacement used to re-derive `stableJson` logical
 * keys for the whole accepted set once per incoming row (plus a full array copy),
 * which was 55-89% of the sync daemon's allocation. Keys depend only on fields an
 * accepted row never changes in place, so computing them once per call is exact.
 */
class AcceptedProjectionIndex {
  private readonly keys: string[] = [];
  private readonly byId = new Map<string, number[]>();
  private readonly byKey = new Map<string, number[]>();

  constructor(readonly observations: SkillForgeObservation[]) {
    for (let index = 0; index < observations.length; index += 1) {
      this.track(index, observations[index]!, skillForgeProjectionLogicalKey(observations[index]!));
    }
  }

  keyAt(index: number): string {
    return this.keys[index]!;
  }

  indicesWithId(id: string): readonly number[] {
    return this.byId.get(id) ?? NO_INDICES;
  }

  indicesWithKey(key: string): readonly number[] {
    return this.byKey.get(key) ?? NO_INDICES;
  }

  push(observation: SkillForgeObservation, key: string): void {
    this.observations.push(observation);
    this.track(this.observations.length - 1, observation, key);
  }

  /** Replace in place. Callers only replace a row with one of the same logical key. */
  replace(index: number, observation: SkillForgeObservation): void {
    const previous = this.observations[index]!;
    this.observations[index] = observation;
    if (previous.id === observation.id) return;
    const previousIds = this.byId.get(previous.id)!;
    previousIds.splice(previousIds.indexOf(index), 1);
    if (!previousIds.length) this.byId.delete(previous.id);
    insertAscending(this.byId, observation.id, index);
  }

  private track(index: number, observation: SkillForgeObservation, key: string): void {
    this.keys[index] = key;
    insertAscending(this.byId, observation.id, index);
    insertAscending(this.byKey, key, index);
  }
}

const NO_INDICES: readonly number[] = Object.freeze([]);

function insertAscending(map: Map<string, number[]>, name: string, index: number): void {
  const list = map.get(name);
  if (!list) {
    map.set(name, [index]);
    return;
  }
  let position = list.length;
  while (position > 0 && list[position - 1]! > index) position -= 1;
  list.splice(position, 0, index);
}

type AcceptedProjectionPlan = {
  result: SkillForgeProjectionApplyResult;
  write?: { kind: "push" } | { kind: "replace"; index: number };
};

/**
 * The projection decision, as a pure read of the indexed accepted set. `key` is
 * `skillForgeProjectionLogicalKey(incoming)`, computed by the caller once.
 */
function planAcceptedProjection(
  accepted: AcceptedProjectionIndex,
  incoming: SkillForgeObservation,
  key: string
): AcceptedProjectionPlan {
  const canonicalMatches = accepted.indicesWithId(incoming.id);
  if (canonicalMatches.length > 1 || canonicalMatches.some((index) => accepted.keyAt(index) !== key)) {
    const first = canonicalMatches[0];
    return {
      result: {
        status: "conflict",
        code: "canonical_identity_conflict",
        observation: first === undefined ? incoming : accepted.observations[first]!
      }
    };
  }
  const matches = accepted.indicesWithKey(key);
  if (matches.length > 1) {
    return { result: { status: "conflict", code: "canonical_identity_conflict", observation: accepted.observations[matches[0]!]! } };
  }
  const currentIndex = matches[0];
  if (currentIndex === undefined) {
    return { result: { status: "applied", observation: incoming }, write: { kind: "push" } };
  }
  const current = accepted.observations[currentIndex]!;

  const currentState = current.acceptedProjection;
  const incomingState = incoming.acceptedProjection;
  if (!incomingState) {
    if (currentState) return { result: { status: "stale", observation: current } };
    if (legacyProjectionDigest(current) === legacyProjectionDigest(incoming)) {
      return { result: { status: "unchanged", observation: current } };
    }
    return { result: { status: "conflict", code: "projection_order_unknown", observation: current } };
  }
  if (!currentState) {
    return { result: { status: "applied", observation: incoming }, write: { kind: "replace", index: currentIndex } };
  }
  if (current.id !== incoming.id) {
    return { result: { status: "conflict", code: "canonical_identity_conflict", observation: current } };
  }

  const currentRevision = BigInt(currentState.revision);
  const incomingRevision = BigInt(incomingState.revision);
  if (incomingRevision > currentRevision) {
    return { result: { status: "applied", observation: incoming }, write: { kind: "replace", index: currentIndex } };
  }
  if (incomingRevision < currentRevision) return { result: { status: "stale", observation: current } };
  if (incomingState.digest === currentState.digest) {
    return { result: { status: "unchanged", observation: current } };
  }
  return { result: { status: "conflict", code: "equal_projection_revision_conflict", observation: current } };
}

function applyPlannedAcceptedProjection(
  accepted: AcceptedProjectionIndex,
  incoming: SkillForgeObservation,
  key: string
): SkillForgeProjectionApplyResult {
  const plan = planAcceptedProjection(accepted, incoming, key);
  if (plan.write?.kind === "push") accepted.push(incoming, key);
  else if (plan.write?.kind === "replace") accepted.replace(plan.write.index, incoming);
  return plan.result;
}

/**
 * Apply one verified authoritative projection without using arrival time, local
 * occurrence counts, or queue order. Source-intent settlement is intentionally
 * outside this function.
 */
export function applyAcceptedSkillForgeProjection(
  accepted: SkillForgeObservation[],
  incoming: SkillForgeObservation
): SkillForgeProjectionApplyResult {
  return applyPlannedAcceptedProjection(
    new AcceptedProjectionIndex(accepted),
    incoming,
    skillForgeProjectionLogicalKey(incoming)
  );
}

/**
 * Replace authoritative window/full-history membership atomically while
 * retaining a newer row for an identity included in the response. Callers may
 * additionally preserve rows accepted after the read began; unchanged rows
 * omitted by the authoritative response are deliberately removed.
 *
 * Every logical key is derived once per call (accepted rows, incoming rows and
 * preserved rows each once), so this is linear in the three set sizes.
 */
export function replaceAcceptedSkillForgeProjectionMembership(
  accepted: SkillForgeObservation[],
  incoming: readonly SkillForgeObservation[],
  preserve: readonly SkillForgeObservation[] = []
): SkillForgeProjectionMembershipResult {
  // Each candidate is checked against the WHOLE accepted set as it was before
  // replacement: an omitted stale row cannot make its immutable canonical id
  // available to another logical identity. The accepted index is never written.
  const before = new AcceptedProjectionIndex(accepted);
  const next = new AcceptedProjectionIndex([]);
  for (const candidate of incoming) {
    const key = skillForgeProjectionLogicalKey(candidate);
    const selected = planAcceptedProjection(before, candidate, key).result;
    if (selected.status === "conflict") return selected;
    // The row that would hold `key` after applying the candidate is exactly the
    // result's observation: the candidate when applied, the accepted row when
    // stale or unchanged. Both carry `key`.
    const result = applyPlannedAcceptedProjection(next, selected.observation, key);
    if (result.status === "conflict") return result;
  }
  for (const candidate of preserve) {
    const result = applyPlannedAcceptedProjection(next, candidate, skillForgeProjectionLogicalKey(candidate));
    if (result.status === "conflict") return result;
  }
  // In-place swap without spreading `next` into call arguments: full-history
  // membership can exceed what one call's argument list safely carries.
  accepted.length = 0;
  for (const observation of next.observations) accepted.push(observation);
  return { status: "applied", observations: accepted };
}
