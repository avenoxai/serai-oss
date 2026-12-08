import type { ScratchpadIntakeResult } from "../../contracts/repositories.js";
import { normalizeScratchpadMetadata } from "../../scratchpad.js";
import type { SupabaseStoreContext } from "../context.js";
import { isUuid, type DbRecord } from "../row-mappers.js";

const SCRATCHPAD_METADATA_PROBE_RPC = "scratchpad_intake_metadata_probe";
const SCRATCHPAD_INTAKE_V2_RPC = "scratchpad_intake_atomic_v2";
const SCRATCHPAD_CAS_MAX_ATTEMPTS = 3;
const SCRATCHPAD_METADATA_MAX_UTF8_BYTES = 32_768;
const SCRATCHPAD_METADATA_DIGEST_PATTERN = /^[0-9a-f]{64}$/i;

interface ScratchpadRpcFailure {
  message: string;
  code?: string;
}

interface ScratchpadRpcResult {
  data: unknown;
  error: ScratchpadRpcFailure | null;
}

interface ScratchpadMetadataAttestation {
  canonicalId: string | null;
  metadataSha256: string | null;
  safeMetadata: Record<string, unknown> | null;
}

interface ScratchpadCasInput {
  note: DbRecord;
  occurrence: DbRecord;
  contentKey: string;
  normalizationVersion: number;
}

export const SCRATCHPAD_METADATA_REPAIR_REQUIRED_CODE =
  "scratchpad_metadata_repair_required";

/**
 * A legacy canonical exists, but its raw metadata cannot safely cross the normal
 * intake boundary. Operators must repair that one row explicitly before replay.
 * The error carries only the row id, digest, and byte count—never the raw JSON.
 */
export class ScratchpadMetadataRepairRequiredError extends Error {
  readonly code = SCRATCHPAD_METADATA_REPAIR_REQUIRED_CODE;
  readonly retryable = false;

  constructor(
    readonly canonicalId: string,
    readonly metadataSha256: string,
    readonly metadataOctets: number
  ) {
    super(
      `Scratchpad canonical ${canonicalId} metadata requires explicit repair before duplicate intake can continue.`
    );
    this.name = "ScratchpadMetadataRepairRequiredError";
  }
}

/** Preserve the Postgres/PostgREST code while keeping scratchpad RPC failures typed. */
export class ScratchpadSupabaseRpcError extends Error {
  readonly retryable: boolean;
  readonly code: string | undefined;

  constructor(
    readonly rpc: string,
    readonly attempts: number,
    failure: ScratchpadRpcFailure
  ) {
    super(`${rpc} rpc failed: ${failure.message}`);
    this.name = "ScratchpadSupabaseRpcError";
    this.code = failure.code;
    this.retryable = failure.code === "40001";
  }
}

function rpcFailure(error: unknown): ScratchpadRpcFailure {
  if (error && typeof error === "object") {
    const candidate = error as { message?: unknown; code?: unknown };
    return {
      message: typeof candidate.message === "string"
        ? candidate.message
        : "unknown RPC failure",
      ...(typeof candidate.code === "string" ? { code: candidate.code } : {})
    };
  }
  return { message: typeof error === "string" ? error : "unknown RPC failure" };
}

function firstRpcPayload(data: unknown): unknown {
  return Array.isArray(data) ? data[0] : data;
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function rpcContractError(
  rpc: string,
  attempts: number,
  message: string
): ScratchpadSupabaseRpcError {
  return new ScratchpadSupabaseRpcError(rpc, attempts, { message });
}

async function callScratchpadRpc(
  ctx: SupabaseStoreContext,
  rpc: string,
  args: Record<string, unknown>,
  attempts: number
): Promise<ScratchpadRpcResult> {
  try {
    return await ctx.client.rpc(rpc, args) as unknown as ScratchpadRpcResult;
  } catch (error) {
    throw new ScratchpadSupabaseRpcError(rpc, attempts, rpcFailure(error));
  }
}

async function probeScratchpadMetadata(
  ctx: SupabaseStoreContext,
  note: DbRecord,
  contentKey: string,
  attempts: number
): Promise<ScratchpadMetadataAttestation> {
  ctx.recordStoreRead(SCRATCHPAD_METADATA_PROBE_RPC, "rpc");
  const result = await callScratchpadRpc(
    ctx,
    SCRATCHPAD_METADATA_PROBE_RPC,
    {
      p_workspace_id: note.workspace_id,
      p_project_id: note.project_id ?? null,
      p_content_key: contentKey
    },
    attempts
  );
  if (result.error) {
    throw new ScratchpadSupabaseRpcError(
      SCRATCHPAD_METADATA_PROBE_RPC,
      attempts,
      result.error
    );
  }
  const probe = firstRpcPayload(result.data);
  if (!isPlainJsonObject(probe)) {
    throw rpcContractError(
      SCRATCHPAD_METADATA_PROBE_RPC,
      attempts,
      "returned no metadata attestation"
    );
  }

  if (probe.canonical_id == null) {
    if (
      probe.metadata !== null ||
      probe.metadata_sha256 !== null ||
      probe.metadata_octets !== null ||
      probe.metadata_too_large !== false
    ) {
      throw rpcContractError(
        SCRATCHPAD_METADATA_PROBE_RPC,
        attempts,
        "returned an invalid absent-canonical attestation"
      );
    }
    return { canonicalId: null, metadataSha256: null, safeMetadata: null };
  }

  const canonicalId = typeof probe.canonical_id === "string" && isUuid(probe.canonical_id)
    ? probe.canonical_id
    : undefined;
  const metadataSha256 =
    typeof probe.metadata_sha256 === "string" &&
    SCRATCHPAD_METADATA_DIGEST_PATTERN.test(probe.metadata_sha256)
      ? probe.metadata_sha256
      : undefined;
  const metadataOctets =
    typeof probe.metadata_octets === "number" &&
    Number.isSafeInteger(probe.metadata_octets) &&
    probe.metadata_octets >= 0
      ? probe.metadata_octets
      : undefined;
  if (
    canonicalId === undefined ||
    metadataSha256 === undefined ||
    metadataOctets === undefined ||
    typeof probe.metadata_too_large !== "boolean"
  ) {
    throw rpcContractError(
      SCRATCHPAD_METADATA_PROBE_RPC,
      attempts,
      "returned an invalid canonical metadata attestation"
    );
  }

  if (probe.metadata_too_large) {
    if (probe.metadata !== null || metadataOctets <= SCRATCHPAD_METADATA_MAX_UTF8_BYTES) {
      throw rpcContractError(
        SCRATCHPAD_METADATA_PROBE_RPC,
        attempts,
        "returned an inconsistent oversized metadata attestation"
      );
    }
    throw new ScratchpadMetadataRepairRequiredError(
      canonicalId,
      metadataSha256,
      metadataOctets
    );
  }
  if (
    metadataOctets > SCRATCHPAD_METADATA_MAX_UTF8_BYTES ||
    !isPlainJsonObject(probe.metadata)
  ) {
    throw rpcContractError(
      SCRATCHPAD_METADATA_PROBE_RPC,
      attempts,
      "returned an inconsistent bounded metadata attestation"
    );
  }

  try {
    const safeMetadata = normalizeScratchpadMetadata(probe.metadata);
    if (safeMetadata !== undefined) {
      return { canonicalId, metadataSha256, safeMetadata };
    }
  } catch {
    // Fall through to the typed, raw-free repair failure.
  }
  throw new ScratchpadMetadataRepairRequiredError(
    canonicalId,
    metadataSha256,
    metadataOctets
  );
}

function safeScratchpadRpcNote(row: unknown, attempts: number): DbRecord {
  if (!isPlainJsonObject(row) || !isPlainJsonObject(row.metadata)) {
    throw rpcContractError(
      SCRATCHPAD_INTAKE_V2_RPC,
      attempts,
      "returned unsafe canonical metadata"
    );
  }
  try {
    const metadata = normalizeScratchpadMetadata(row.metadata);
    if (metadata !== undefined) return { ...row, metadata };
  } catch {
    // Report one stable contract error without echoing raw metadata.
  }
  throw rpcContractError(
    SCRATCHPAD_INTAKE_V2_RPC,
    attempts,
    "returned unsafe canonical metadata"
  );
}

/**
 * Probe + compare-and-set loop for durable scratchpad intake. SQLSTATE 40001 is
 * the sole retry class; every retry re-probes while reusing the exact candidate
 * and occurrence objects. No legacy-RPC fallback is permitted.
 */
export async function executeScratchpadIntakeCas(
  ctx: SupabaseStoreContext,
  input: ScratchpadCasInput
): Promise<{ note: DbRecord; outcome: ScratchpadIntakeResult["outcome"] }> {
  for (let attempt = 1; attempt <= SCRATCHPAD_CAS_MAX_ATTEMPTS; attempt += 1) {
    let attestation: ScratchpadMetadataAttestation;
    try {
      attestation = await probeScratchpadMetadata(
        ctx,
        input.note,
        input.contentKey,
        attempt
      );
    } catch (error) {
      if (
        error instanceof ScratchpadSupabaseRpcError &&
        error.code === "40001" &&
        attempt < SCRATCHPAD_CAS_MAX_ATTEMPTS
      ) {
        continue;
      }
      throw error;
    }

    ctx.recordStoreWrite(SCRATCHPAD_INTAKE_V2_RPC, "rpc");
    let result: ScratchpadRpcResult;
    try {
      result = await callScratchpadRpc(
        ctx,
        SCRATCHPAD_INTAKE_V2_RPC,
        {
          p_note: input.note,
          p_content_key: input.contentKey,
          p_normalization_version: input.normalizationVersion,
          p_occurrence: input.occurrence,
          p_expected_canonical_id: attestation.canonicalId,
          p_expected_metadata_sha256: attestation.metadataSha256,
          p_safe_canonical_metadata: attestation.safeMetadata
        },
        attempt
      );
    } catch (error) {
      if (
        error instanceof ScratchpadSupabaseRpcError &&
        error.code === "40001" &&
        attempt < SCRATCHPAD_CAS_MAX_ATTEMPTS
      ) {
        continue;
      }
      throw error;
    }

    if (result.error) {
      if (
        result.error.code === "40001" &&
        attempt < SCRATCHPAD_CAS_MAX_ATTEMPTS
      ) {
        continue;
      }
      throw new ScratchpadSupabaseRpcError(
        SCRATCHPAD_INTAKE_V2_RPC,
        attempt,
        result.error
      );
    }

    const payload = firstRpcPayload(result.data);
    if (
      !isPlainJsonObject(payload) ||
      payload.note === undefined ||
      payload.outcome === undefined
    ) {
      throw rpcContractError(
        SCRATCHPAD_INTAKE_V2_RPC,
        attempt,
        "returned no scratchpad result"
      );
    }
    if (
      typeof payload.outcome !== "string" ||
      !["created", "replayed", "aggregated", "reopened"].includes(payload.outcome)
    ) {
      throw rpcContractError(
        SCRATCHPAD_INTAKE_V2_RPC,
        attempt,
        "returned an invalid scratchpad outcome"
      );
    }

    return {
      note: safeScratchpadRpcNote(payload.note, attempt),
      outcome: payload.outcome as ScratchpadIntakeResult["outcome"]
    };
  }

  throw rpcContractError(
    SCRATCHPAD_INTAKE_V2_RPC,
    SCRATCHPAD_CAS_MAX_ATTEMPTS,
    "exhausted compare-and-set attempts"
  );
}
