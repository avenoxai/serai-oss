export type ReservationAtomicity =
  | "process-local"
  | "local-file-linearizable"
  | "durable-global-linearizable";

export type StoreBackendKind = "in-memory" | "jsonl" | "mirror" | "sqlite" | "supabase";

export interface StoreBackendCapabilities {
  backendKind: StoreBackendKind;
  approvalReservationAtomicity: ReservationAtomicity;
  workflowClaimAtomicity: ReservationAtomicity;
  triggerDispatchAtomicity: ReservationAtomicity;
}

/** Object availability and enforcement are separate questions; neither defaults to success. */
export type CapabilityPresence = "present" | "absent" | "unknown";
export type CapabilityEnforcement = "enforced" | "not-enforced" | "unknown";

export interface CompatibilityEvidence {
  readonly class:
    | "backend-implementation"
    | "supabase-object-presence"
    | "supabase-enforcement"
    | "sqlite-schema-compatibility"
    | "sqlite-engine-integrity"
    | "sqlite-import-genesis";
  readonly state: "unknown" | "observed" | "verified" | "not-applicable";
  /** The scope is part of the claim: one RPC observation is not current-catalog verification. */
  readonly scope:
    | "backend-implementation"
    | "client-lifetime"
    | "one-rpc-rejection"
    | "current-catalog"
    | "opened-sqlite-file"
    | "runtime-import-base"
    | "verified-import";
  readonly detail: string;
  readonly schemaVersion?: number;
  readonly manifestVersion?: number;
  readonly manifestHash?: string;
}

export interface SchemaCapabilityCompatibility {
  readonly presence: CapabilityPresence;
  readonly enforcement: CapabilityEnforcement;
  readonly evidence: readonly CompatibilityEvidence[];
  readonly migration?: string;
}

/** Read-only evidence, not permission to mutate and not an attestation of a live deployment. */
export interface StoreSchemaCompatibilityReport {
  readonly schemaVersion: 1;
  readonly backendKind: StoreBackendKind;
  readonly resourceVersionCas: SchemaCapabilityCompatibility;
  /** Supabase object probes only. Other backends return an empty map, not optimistic presence. */
  readonly schemaCapabilities: Readonly<Record<string, SchemaCapabilityCompatibility>>;
  readonly evidence: readonly CompatibilityEvidence[];
}

export interface BackendCapabilityContract {
  readonly capabilities: StoreBackendCapabilities;
  /** No I/O: describes this store's existing evidence without probing or changing the backend. */
  getSchemaCompatibility(): StoreSchemaCompatibilityReport;
}
