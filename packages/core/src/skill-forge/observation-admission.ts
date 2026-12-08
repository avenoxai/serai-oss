import { stableJson } from "../receipt.js";
import type { SkillEmbeddingMetadata, SkillForgeObservation } from "../types.js";

export const SKILL_FORGE_OBSERVATION_DELIVERY_VERSION = "skill-forge-observation-delivery.v1";
export const SKILL_FORGE_OBSERVATION_MAX_RECEIPTS = 4_096;
export const SKILL_FORGE_OBSERVATION_MAX_REQUEST_BYTES = 262_144;
export const SKILL_FORGE_OBSERVATION_MAX_SUMMARY_BYTES = 16_384;
export const SKILL_FORGE_OBSERVATION_MAX_METADATA_BYTES = 32_768;

/**
 * Whether an observation's embedding is worth persisting.
 *
 * PostToolUse is 93.5% of this corpus (~11k rows/day measured 2026-07-27) and its stored vector is
 * dead weight: `embedding` is 374 MB of a 554 MB table, carries no ivfflat index, has no SQL reader,
 * and the table accounts for 48.7% of all database execution time largely because the full-history
 * hydration walk drags the column across ~217 whole-table passes a day.
 *
 * This skips the WRITE, not the compute — `createSkillForgeObservation` still mints the vector, so
 * any write-time in-memory dedup is unaffected. It also cannot break clustering: the only consumer
 * already degrades gracefully, reading
 * `observation.embedding ?? provider.embedText(observation.summary)`.
 *
 * Non-PostToolUse events keep their stored vector deliberately. Those are the ones that actually
 * feed skills, and the write-time mint input (task + toolName + summary + correction) is NOT
 * reconstructible at read time — only `summary` is persisted — so for them the fallback is strictly
 * less informative than what was minted.
 */
export function persistsSkillForgeObservationEmbedding(
  eventName: SkillForgeObservation["eventName"]
): boolean {
  return eventName !== "PostToolUse";
}

const UUID_BYTES = "00000000-0000-4000-8000-000000000000";

export function observationAdmissionError(detail: string): Error {
  const error = new Error(
    `Skill Forge observation delivery refused before acceptance: ${detail}. The observation was not accepted or truncated, and no occurrence was counted.`
  );
  error.name = "PermanentOutboxError";
  return error;
}

function bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function assertCommon(input: {
  sessionId?: string;
  sourceObservationId: string;
  summary: string;
  metadata?: Record<string, unknown>;
  sourceReceiptIds: readonly string[];
  signalKinds: readonly string[];
  workflowFingerprint?: string;
  correctionHash?: string;
  embedding?: readonly number[];
  embeddingProvenance?: SkillEmbeddingMetadata;
  mintInputHash?: string;
  persistEmbedding: boolean;
}): void {
  const refuse = (detail: string): never => { throw observationAdmissionError(detail); };
  if (bytes(input.sourceObservationId) < 1 || bytes(input.sourceObservationId) > 256) refuse("sourceObservationId must be 1..256 UTF-8 bytes");
  if (input.sessionId !== undefined && (bytes(input.sessionId) < 1 || bytes(input.sessionId) > 512)) refuse("sessionId must be 1..512 UTF-8 bytes");
  if (bytes(input.summary) > SKILL_FORGE_OBSERVATION_MAX_SUMMARY_BYTES) refuse("summary exceeds 16384 UTF-8 bytes");
  if (bytes(stableJson(input.metadata ?? {})) > SKILL_FORGE_OBSERVATION_MAX_METADATA_BYTES) refuse("metadata exceeds 32768 UTF-8 bytes");
  if (input.sourceReceiptIds.length > SKILL_FORGE_OBSERVATION_MAX_RECEIPTS) refuse(`${input.sourceReceiptIds.length} receipt ids exceeds the atomic delivery limit is ${SKILL_FORGE_OBSERVATION_MAX_RECEIPTS}`);
  if (new Set(input.sourceReceiptIds).size !== input.sourceReceiptIds.length) refuse("sourceReceiptIds contains duplicates");
  if (input.signalKinds.length > 10 || new Set(input.signalKinds).size !== input.signalKinds.length) refuse("signalKinds must contain at most 10 distinct values");
  const embedding = input.persistEmbedding ? input.embedding : undefined;
  const provenance = input.persistEmbedding ? input.embeddingProvenance : undefined;
  const mintHash = input.persistEmbedding ? input.mintInputHash : undefined;
  const groupCount = Number(Boolean(embedding)) + Number(Boolean(provenance)) + Number(Boolean(mintHash));
  if (groupCount !== 0 && groupCount !== 3) refuse("embedding, embeddingProvenance and mintInputHash must be absent or complete");
  if (embedding && (embedding.length !== 1_536 || embedding.some((value) => !Number.isFinite(value)))) refuse("embedding must contain exactly 1536 finite values");
  if (provenance && (provenance.dims !== 1_536 || bytes(stableJson(provenance)) > 2_048)) refuse("embeddingProvenance must declare 1536 dimensions within 2048 UTF-8 bytes");
  for (const [label, value] of [["workflowFingerprint", input.workflowFingerprint], ["correctionHash", input.correctionHash], ["mintInputHash", mintHash]] as const) {
    if (value !== undefined && !/^[0-9a-f]{64}$/.test(value)) refuse(`${label} must be 64 lowercase hexadecimal characters`);
  }
}

export function assertSkillForgeObservationProducerInput(input: {
  sessionId?: string;
  summary: string;
  metadata?: Record<string, unknown>;
  sourceReceiptIds?: readonly string[];
  signalKinds?: readonly string[];
}): void {
  assertCommon({
    ...input,
    sourceObservationId: UUID_BYTES,
    sourceReceiptIds: input.sourceReceiptIds ?? [],
    signalKinds: input.signalKinds ?? [],
    persistEmbedding: false
  });
}

function conservativePayload(observation: SkillForgeObservation): Record<string, unknown> {
  const keepEmbedding = persistsSkillForgeObservationEmbedding(observation.eventName);
  return {
    version: SKILL_FORGE_OBSERVATION_DELIVERY_VERSION,
    id: UUID_BYTES,
    source_observation_id: observation.sourceObservationId ?? observation.id,
    workspace_id: UUID_BYTES,
    project_id: observation.projectId ? UUID_BYTES : null,
    owner_id: UUID_BYTES,
    scope: observation.projectId ? "project" : "global",
    actor_id: UUID_BYTES,
    session_id: observation.sessionId ? UUID_BYTES : null,
    session_ref: observation.sessionId ?? null,
    session_ref_kind: observation.sessionId ? "opaque" : "unknown",
    surface: observation.surface,
    event_name: observation.eventName,
    workflow_fingerprint: observation.workflowFingerprint,
    correction_hash: observation.correctionHash ?? null,
    summary: observation.summary,
    signal_kinds: observation.signalKinds,
    source_receipt_ids: observation.sourceReceiptIds.map(() => UUID_BYTES),
    embedding: keepEmbedding ? observation.embedding ?? null : null,
    embedding_provenance: keepEmbedding ? observation.embeddingProvenance ?? null : null,
    mint_input_hash: keepEmbedding ? observation.mintInputHash ?? null : null,
    metadata: observation.metadata ?? {},
    observed_at: observation.createdAt
  };
}

export function assertSkillForgeObservationAdmission(
  observation: SkillForgeObservation,
  exactPayload?: Record<string, unknown>
): void {
  const sourceObservationId = observation.sourceObservationId ?? observation.id;
  assertCommon({
    sessionId: observation.sessionId,
    sourceObservationId,
    summary: observation.summary,
    metadata: observation.metadata,
    sourceReceiptIds: observation.sourceReceiptIds,
    signalKinds: observation.signalKinds,
    workflowFingerprint: observation.workflowFingerprint,
    correctionHash: observation.correctionHash,
    embedding: observation.embedding,
    embeddingProvenance: observation.embeddingProvenance,
    mintInputHash: observation.mintInputHash,
    persistEmbedding: persistsSkillForgeObservationEmbedding(observation.eventName)
  });
  const payload = exactPayload ?? conservativePayload(observation);
  if (bytes(stableJson(payload)) > SKILL_FORGE_OBSERVATION_MAX_REQUEST_BYTES) {
    throw observationAdmissionError(`normalized request exceeds ${SKILL_FORGE_OBSERVATION_MAX_REQUEST_BYTES} UTF-8 bytes`);
  }
}
