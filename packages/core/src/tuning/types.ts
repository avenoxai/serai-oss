// HubTuning contract (hub-bench B3) — docs/architecture/hub-tuning-v1.md §4.
// Every knob the bench may read or the optimizer may touch lives in ONE typed
// registry. Class P (protocol invariants) stays OUT of this object entirely —
// those remain code constants with a comment naming the design doc.

export type HubTuningKnobClass = "SEC" | "S" | "T" | "C";

export type HubTuningSubsystem =
  | "retrieval"
  | "frame"
  | "hints"
  | "skillForge"
  | "delegation"
  | "memory"
  | "policyTtl"
  | "embedding"
  | "emission"
  | "tokenizer"
  | "documents"
  | "security"
  | "health";

export interface HubTuningKnobBounds<T> {
  min?: number;
  max?: number;
  enum?: readonly T[];
  scale?: "linear" | "log";
  /** List knobs: the value must be a permutation of exactly this set... */
  permutationOf?: readonly string[];
  /** ...with these elements pinned, in order, at the END of the list. Encodes the
   * frame.sectionDropOrder ruling: the optimizer may permute the head, but
   * governance text outlives knowledge under pressure (frozen tail). */
  frozenTail?: readonly string[];
}

export interface HubTuningKnob<T> {
  value: T;
  /** SEC = security invariant (bench reads + regression-tests it; NEVER the
   * optimizer), S = safety cap (border of the search space), T = optimizer-
   * eligible within declared bounds, C = copy tunable (human-gated, A/B only). */
  class: HubTuningKnobClass;
  /** true iff class is "T" — validateTuningRegistry enforces the coupling. */
  mutable: boolean;
  bounds?: HubTuningKnobBounds<T>;
  subsystem: HubTuningSubsystem;
  /** One line: why this value, what 2x does (carried from the R2 inventory). */
  rationale: string;
  /** TTL/exposure knobs — proposals surface with a distinct approval banner;
   * they change exposure windows, not ranking. */
  governance?: boolean;
}

export interface HubTuning {
  /** Semver; every bench trace records it. Workspace overrides append build
   * metadata: `<base>+ws.<revision>` — replay can always name the exact knobs. */
  tuningVersion: string;
  knobs: Record<string, HubTuningKnob<unknown>>;
}

/** Content-addressed identity for one effective tuning snapshot. The revision label
 * remains useful provenance, while contentHash proves the knob values a consumer
 * actually received instead of trusting that independently resolved label. */
export interface ResolvedTuningSnapshotIdentity {
  tuningVersion: string;
  contentHash: string;
}

/** The sparse knob-key → value map a workspace override stores. Promoted mutable
 * knobs only, in bounds only — enforced at WRITE time
 * (assertValidTuningOverrideValues), not review time. The open map remains for
 * compatibility with callers that consume tuning values dynamically. */
export type HubTuningOverrideValues = Record<string, unknown>;

export type HubTuningValidationCode =
  | "unknown-knob"
  | "immutable-knob"
  | "type-mismatch"
  | "out-of-bounds"
  | "class-mutability-mismatch"
  | "missing-bounds"
  | "invalid-key"
  | "missing-rationale";

export interface HubTuningValidationIssue {
  knobKey: string;
  code: HubTuningValidationCode;
  message: string;
}

export type WorkspaceTuningOverrideStatus = "proposed" | "active" | "superseded" | "rejected";

export interface WorkspaceTuningOverrideRecord {
  id: string;
  workspaceId: string;
  projectId?: string;
  revision: number;
  values: HubTuningOverrideValues;
  status: WorkspaceTuningOverrideStatus;
  proposedBy: string;
  approvalId?: string;
  proposalReceiptId?: string;
  activationReceiptId?: string;
  resourceVersionId?: string;
  proposedAt: string;
  activatedAt?: string;
  supersededAt?: string;
  supersededById?: string;
  rejectedAt?: string;
  reason?: string;
  governanceKnobs?: string[];
}

export interface ProposeWorkspaceTuningOverrideInput {
  workspaceId: string;
  projectId?: string;
  actorId: string;
  surface?: string;
  sessionId?: string;
  runId?: string;
  values: HubTuningOverrideValues;
  reason?: string;
}

export interface ActivateWorkspaceTuningOverrideInput {
  workspaceId: string;
  projectId?: string;
  actorId: string;
  revisionId: string;
  approvalId: string;
  sessionId?: string;
}

export interface ListWorkspaceTuningOverridesInput {
  workspaceId: string;
  projectId?: string;
  status?: WorkspaceTuningOverrideStatus[];
  limit?: number;
}
