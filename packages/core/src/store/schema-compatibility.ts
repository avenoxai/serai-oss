import type {
  CompatibilityEvidence,
  SchemaCapabilityCompatibility,
  StoreBackendKind,
  StoreSchemaCompatibilityReport
} from "../contracts/backend-capabilities.js";
import type { AppendResourceVersionOptions } from "../contracts/kernel-ledgers.js";

export const RESOURCE_VERSION_CAS_CAPABILITY = "append_resource_version_atomic.p_expected_parent_version";

/** These writers do not implement this option. File integrity cannot supply the missing check. */
export function localSchemaCompatibility(
  backendKind: StoreBackendKind,
  evidence: readonly CompatibilityEvidence[] = []
): StoreSchemaCompatibilityReport {
  return {
    schemaVersion: 1,
    backendKind,
    resourceVersionCas: {
      presence: "absent",
      enforcement: "not-enforced",
      evidence: [{
        class: "backend-implementation",
        state: "verified",
        scope: "backend-implementation",
        detail: "This writer has no resource-version expected-parent check; a requested CAS is refused."
      }]
    },
    schemaCapabilities: {},
    evidence: evidence.map((item) => ({ ...item }))
  };
}

/** A permanent compatibility refusal, distinct from a lost CAS or transient store failure. */
export class ResourceVersionCapabilityError extends Error {
  readonly code = "RESOURCE_VERSION_CAPABILITY_UNAVAILABLE";
  readonly capability = RESOURCE_VERSION_CAS_CAPABILITY;
  readonly transient = false;

  constructor(
    readonly backendKind: StoreBackendKind,
    readonly compatibility: SchemaCapabilityCompatibility,
    readonly requirement: "cas-request" | "enforcement-proof"
  ) {
    super(
      requirement === "enforcement-proof"
        ? `Resource-version CAS enforcement is ${compatibility.enforcement} on ${backendKind}; verified enforcement was required before writing.`
        : `Resource-version CAS is unavailable on ${backendKind}; refusing the append without its expected-parent check.`
    );
    this.name = "ResourceVersionCapabilityError";
  }
}

/** Validate before touching projections, receipts, queues, or persistence. */
export function assertResourceVersionOptions(
  report: Pick<StoreSchemaCompatibilityReport, "backendKind" | "resourceVersionCas">,
  options?: AppendResourceVersionOptions
): number | undefined {
  if (options?.requireEnforcementProof !== undefined && typeof options.requireEnforcementProof !== "boolean") {
    throw new TypeError("requireEnforcementProof must be a boolean when provided.");
  }
  const expected = options?.expectedParentVersion;
  if (expected !== undefined && (!Number.isSafeInteger(expected) || expected < 0)) {
    throw new RangeError(
      `expectedParentVersion must be a non-negative integer version (0 = empty lineage); received ${String(expected)}`
    );
  }
  if (options?.requireEnforcementProof && expected === undefined) {
    throw new RangeError("requireEnforcementProof requires expectedParentVersion.");
  }
  if (expected === undefined) return undefined;
  const compatibility = report.resourceVersionCas;
  if (options?.requireEnforcementProof && compatibility.enforcement !== "enforced") {
    throw new ResourceVersionCapabilityError(report.backendKind, compatibility, "enforcement-proof");
  }
  if (compatibility.presence === "absent" || compatibility.enforcement === "not-enforced") {
    throw new ResourceVersionCapabilityError(report.backendKind, compatibility, "cas-request");
  }
  return expected;
}
