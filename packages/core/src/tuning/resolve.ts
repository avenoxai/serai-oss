import { sha256 } from "../ids.js";
import { activeWorkspaceTuningOverride } from "./overrides.js";
import { DEFAULT_TUNING } from "./defaults.js";
import type { HubTuning, WorkspaceTuningOverrideRecord } from "./types.js";
import { applyTuningOverrides, resolvedTuningSnapshotIdentity } from "./validate.js";

export interface WorkspaceTuningStore {
  getActiveWorkspaceTuningOverride(workspaceId: string): Promise<WorkspaceTuningOverrideRecord | undefined>;
}

// Both resolvers fall back to DEFAULT_TUNING when the read throws or the stored override no
// longer validates, and falling back is right — an approval gate must still get a deadline.
// Doing it SILENTLY is the hazard: a workspace whose active override stopped applying (a knob
// dropped from the allowlist, a revision written by a newer build) runs on defaults
// indefinitely with nothing on the wire to say so. Warn so the next occurrence is detectable,
// deduped per (workspace, source, reason) because the sync form sits on a per-approval path.
// The dedupe is WINDOWED, not permanent: a long-lived process (MCP stdio server, sync daemon)
// must keep re-announcing a fallback that never clears, or an operator who was not watching
// stderr at minute one gets no further signal while every approval gate still serves defaults.
const TUNING_FALLBACK_WARN_WINDOW_MS = 10 * 60 * 1000;
const warnedTuningFallbacks = new Map<string, number>();

// The warning must never be what breaks the fallback: a thrown non-Error whose toString itself
// throws used to escape from inside the catch, turning a fail-safe read into a rejection.
function fallbackReason(error: unknown): string {
  if (error instanceof Error) return error.message;
  try {
    return String(error);
  } catch {
    return "unprintable thrown value";
  }
}

function warnTuningFallback(workspaceId: string, source: "live read" | "hydrated records", error: unknown): void {
  const reason = fallbackReason(error);
  const key = `${workspaceId}\u0000${source}\u0000${reason}`;
  const now = Date.now();
  const lastWarnedAt = warnedTuningFallbacks.get(key);
  if (lastWarnedAt !== undefined && now - lastWarnedAt < TUNING_FALLBACK_WARN_WINDOW_MS) return;
  // Bound the dedupe map: distinct reasons are few, but a workspace id is caller-supplied.
  if (!warnedTuningFallbacks.has(key) && warnedTuningFallbacks.size >= 256) warnedTuningFallbacks.clear();
  warnedTuningFallbacks.set(key, now);
  console.warn(
    `[serai] workspace tuning ${source} failed for ${workspaceId}; serving DEFAULT_TUNING: ${reason}`
  );
}

/**
 * Where a resolved tuning came from, in a shape a measurement can stamp durably.
 *
 * `default-no-override` and `default-after-error` hand back the SAME tuning, and that is the whole
 * problem this record exists for: a runtime caller is right to fall back, but a measurement that
 * stamps the fallback's `tuningVersion` claims it ran under the default configuration when the
 * workspace actually had an active override nobody could read. Only `measurementStatus: "VALID"`
 * may be published as a run's tuning.
 *
 * Every field is bounded: `error` is a fixed code, never the backend exception, which can carry
 * credentialed URLs or whole payloads. The exception text still reaches stderr through the
 * fallback warning above, which is an operator signal, not durable evidence.
 */
export interface WorkspaceTuningProvenance {
  source: "override" | "default-no-override" | "default-after-error";
  measurementStatus: "VALID" | "INVALID_EVIDENCE";
  /** The version of the tuning actually returned (the fallback's, when the read failed). */
  tuningVersion: string;
  /** Content hash of the effective knob values (`resolvedTuningSnapshotIdentity`). */
  effectiveTuningHash: string;
  /** The active override row that was read, when one was — present even if it failed to apply. */
  requestedRevisionId?: string;
  requestedRevision?: number;
  /** sha256 of the requested sparse override values, when they were read and hashable. */
  requestedOverrideHash?: string;
  error?: "ACTIVE_TUNING_READ_FAILED" | "STORED_TUNING_OVERRIDE_INVALID";
}

export interface WorkspaceTuningResolution {
  tuning: HubTuning;
  provenance: WorkspaceTuningProvenance;
}

export interface WorkspaceTuningResolveOptions {
  /**
   * The caller's cancellation. The resolver does not apply it to the store read (the store owns
   * that); it only refuses to read once aborted and rethrows the abort instead of falling back to
   * DEFAULT_TUNING with a warning, because a read the caller cancelled says nothing about the override.
   */
  signal?: AbortSignal;
}

function boundedHash(value: unknown): string | undefined {
  try {
    return sha256(value);
  } catch {
    return undefined;
  }
}

/**
 * {@link resolveWorkspaceTuning} plus the provenance of what it returned. The runtime stays
 * fail-safe — a failed read or an override that no longer validates still yields DEFAULT_TUNING and
 * still warns — but a measurement caller can now tell that fallback apart from a workspace that
 * genuinely has no override, and must refuse to stamp an `INVALID_EVIDENCE` resolution.
 */
export async function resolveWorkspaceTuningWithProvenance(
  store: WorkspaceTuningStore,
  workspaceId: string,
  options: WorkspaceTuningResolveOptions = {}
): Promise<WorkspaceTuningResolution> {
  let active: WorkspaceTuningOverrideRecord | undefined;
  let readSucceeded = false;
  options.signal?.throwIfAborted();
  try {
    active = await store.getActiveWorkspaceTuningOverride(workspaceId);
    readSucceeded = true;
    if (!active) {
      return {
        tuning: DEFAULT_TUNING,
        provenance: {
          source: "default-no-override",
          measurementStatus: "VALID",
          tuningVersion: DEFAULT_TUNING.tuningVersion,
          effectiveTuningHash: resolvedTuningSnapshotIdentity(DEFAULT_TUNING).contentHash
        }
      };
    }
    const tuning = applyTuningOverrides(DEFAULT_TUNING, active.values, active.revision);
    const requestedOverrideHash = boundedHash(active.values);
    return {
      tuning,
      provenance: {
        source: "override",
        measurementStatus: "VALID",
        tuningVersion: tuning.tuningVersion,
        effectiveTuningHash: resolvedTuningSnapshotIdentity(tuning).contentHash,
        requestedRevisionId: active.id,
        requestedRevision: active.revision,
        ...(requestedOverrideHash ? { requestedOverrideHash } : {})
      }
    };
  } catch (error) {
    // A cancelled read is the caller giving up, not a broken override: no fallback, no warning.
    options.signal?.throwIfAborted();
    warnTuningFallback(workspaceId, "live read", error);
    const requestedOverrideHash = active ? boundedHash(active.values) : undefined;
    return {
      tuning: DEFAULT_TUNING,
      provenance: {
        source: "default-after-error",
        measurementStatus: "INVALID_EVIDENCE",
        tuningVersion: DEFAULT_TUNING.tuningVersion,
        effectiveTuningHash: resolvedTuningSnapshotIdentity(DEFAULT_TUNING).contentHash,
        ...(active ? { requestedRevisionId: active.id, requestedRevision: active.revision } : {}),
        ...(requestedOverrideHash ? { requestedOverrideHash } : {}),
        // The read either never answered, or answered with a row the current code cannot apply.
        error: readSucceeded ? "STORED_TUNING_OVERRIDE_INVALID" : "ACTIVE_TUNING_READ_FAILED"
      }
    };
  }
}

export async function resolveWorkspaceTuning(
  store: WorkspaceTuningStore,
  workspaceId: string,
  options: WorkspaceTuningResolveOptions = {}
): Promise<HubTuning> {
  return (await resolveWorkspaceTuningWithProvenance(store, workspaceId, options)).tuning;
}

/** Resolve the active workspace revision already hydrated for a synchronous store mutation. */
export function resolveWorkspaceTuningFromRecords(
  records: readonly WorkspaceTuningOverrideRecord[],
  workspaceId: string
): HubTuning {
  try {
    const active = activeWorkspaceTuningOverride(records, workspaceId);
    return active ? applyTuningOverrides(DEFAULT_TUNING, active.values, active.revision) : DEFAULT_TUNING;
  } catch (error) {
    warnTuningFallback(workspaceId, "hydrated records", error);
    return DEFAULT_TUNING;
  }
}
