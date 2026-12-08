import type { HubStore } from "../store.js";
import type { ComposioAdapter } from "../composio.js";
import type { Mem0ProviderAdapter } from "../mem0.js";
import type { ToolEnrichmentProviders } from "../enrichment.js";
import type { PolicyEngine, PolicyReasonCode } from "../policy.js";
import type { ToolInspectionOptions } from "../tool-inspectors.js";
import type {
  HostCommandRequestV0,
  HostCommandResolveResultV0,
  HostCommandResolverId,
  HostCommandRuntimeAdapterV0
} from "../host-commands.js";
import type {
  AgentSurface,
  ApprovalRequest,
  EntityRef,
  ReceiptUsageReport,
  ToolCallReceipt,
  ToolEnrichmentRequest,
  ToolExecutorBackend,
  ToolInspectionTrace,
  ToolInvocationEnrichment,
  ToolRoutePlan,
  ToolCatalogEntry,
  UUID
} from "../types.js";

export type ToolInvocationDecision = "executed" | "needs_approval" | "blocked" | "failed" | "host_execution_ticket";

export interface ToolInvocationInput {
  store: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  sessionId?: UUID;
  runId?: UUID;
  toolName: string;
  /** Catalog invocations cannot also carry host-command identity. */
  hostCommand?: never;
  toolInput?: unknown;
  approvalId?: UUID;
  idempotencyKey?: string;
  executorBackend?: ToolExecutorBackend;
  enrichment?: false | ToolEnrichmentRequest;
  enrichmentProviders?: ToolEnrichmentProviders;
  inspection?: false | ToolInspectionOptions;
  // P5.R8: host-injected vault resolver, forwarded to the local-mcp executor so a credentialed
  // tool runs with its secret in the child env only — never surfaced to the agent.
  resolveCredential?: (vaultRef: string) => Promise<string>;
  composioAdapter?: ComposioAdapter;
  // Kernel-ownership seam: a caller-owned policy engine for the policy stage. Absent,
  // the process-default engine applies (the pre-kernel behavior, unchanged).
  policyEngine?: PolicyEngine;
  // Cost telemetry seam: an optional caller-reported usage report (token/$ cost the agent or a
  // reporting host attributes to this governed call). When present it is normalized and stamped
  // into the FINAL executed/failed receipt's `metadata.usage`, where computeGovernanceRoi sums it
  // into reportedCost. The hub runs no model and prices nothing — it only records what a reporter
  // hands it. Absent → no `usage` key is written and the receipt is byte-identical to before.
  // An executor that measures its own model usage (execution.metadata.usage) takes precedence.
  usage?: ReceiptUsageReport;
  // Tier-2 grounding rail: agent-confirmed entity references this call touched. Normalized
  // (normalizeEntityRefs — trimmed, deduped, capped) and stamped into the FINAL receipt's
  // metadata.entityRefs and surfaced on the result run event, so the substrate gains an
  // action→entity index and a recorded fact's sourceReceiptId can be cross-checked against the
  // action that grounds it. Absent/empty → no entityRefs key is written and the receipt is
  // byte-identical to before. The hub records only what the agent confirms; it infers nothing.
  entityRefs?: EntityRef[];
  // R01-wire: opt-in durable outbox/saga around the executor-dispatch → final-receipt → consume
  // seam. DEFAULT OFF — when absent/false the execution path is byte-identical to before (same
  // receipts, same single consume, same return value). When true, a recoverable saga row is
  // recorded before the side effect, observed after, and finalized alongside the existing final
  // receipt; the receipts/consume produced are unchanged, the saga is additive bookkeeping.
  useOutboxLedger?: boolean;
  /** Opt in to host-owned transport when the hub cannot dispatch this local MCP call. */
  hostTransport?: "offer";
  /** Ticket lifetime override. Bounded by the ticket issuer; defaults to ten minutes. */
  hostTransportTtlMs?: number;
  /** Internal normalized passthrough context. Callers use ToolInvocationPassthroughInput instead. */
  passthrough?: {
    connectionRef: string;
    connectionId: UUID;
    providerToolName: string;
    schemaHash: string;
    schemaVerified: boolean;
    tool: ToolCatalogEntry;
    /** Provider-tool-only candidates that still require post-attempt live discovery. */
    deferredConnectionRefs?: UUID[];
  };
}

/** Additive authored identity for an MCP tool that has not been curated into the catalog. */
export type ToolInvocationPassthroughInput = Omit<ToolInvocationInput, "toolName" | "passthrough"> & {
  /** Optional when providerToolName resolves to exactly one enabled scoped MCP connection. */
  connectionRef?: string;
  providerToolName: string;
  toolName?: never;
  hostCommand?: never;
};

/** Additive authored identity for a resolver-gated governed host command. */
export type ToolInvocationHostCommandInput = Omit<ToolInvocationInput, "toolName" | "passthrough" | "hostCommand"> & {
  hostCommand: HostCommandRequestV0;
  toolName?: never;
  connectionRef?: never;
  providerToolName?: never;
};

export type ToolInvocationRequestInput =
  | ToolInvocationInput
  | ToolInvocationPassthroughInput
  | ToolInvocationHostCommandInput;

export interface ToolInvocationRuntimeOptions {
  hostCommandAdapter?: HostCommandRuntimeAdapterV0;
  mem0Adapter?: Mem0ProviderAdapter;
}

export type ToolInvocationIdentityKind = "catalog" | "mcp-passthrough" | "host-command";

/** Closed runtime identity check shared by CLI/MCP normalizers before routing. */
export function validateToolInvocationRequestIdentity(input: unknown): ToolInvocationIdentityKind {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Tool invocation request must be an object.");
  }
  const record = input as Record<string, unknown>;
  const catalog = typeof record.toolName === "string" && record.toolName.length > 0;
  const host = record.hostCommand !== undefined;
  const connection = typeof record.connectionRef === "string" && record.connectionRef.length > 0;
  const provider = typeof record.providerToolName === "string" && record.providerToolName.length > 0;
  if (connection !== provider) {
    throw new Error("MCP passthrough identity requires both connectionRef and providerToolName.");
  }
  const identities = Number(catalog) + Number(host) + Number(connection && provider);
  if (identities !== 1) {
    throw new Error("Tool invocation requires exactly one of catalog, MCP passthrough, or host-command identity.");
  }
  if (host) return "host-command";
  if (connection) return "mcp-passthrough";
  return "catalog";
}

export interface ToolInvocationResult {
  decision: ToolInvocationDecision;
  reason: string;
  /** Typed policy failure cause when this result directly reflects a policy evaluation. */
  policyReasonCode?: PolicyReasonCode;
  requiredAction?: "request_approval" | "connect_provider" | "register_tool" | "create_checkpoint" | "use_host_connector" | "capability_gap";
  plan?: ToolRoutePlan;
  inputHash: string;
  output?: unknown;
  receipt: ToolCallReceipt;
  /** False when advisory execution continued despite an unavailable audit/telemetry write. */
  auditPersisted?: false;
  /** Fixed local stage identifiers; raw store/provider exception text is never projected. */
  auditDiagnostics?: string[];
  approval?: ApprovalRequest;
  approvalReceipt?: ToolCallReceipt;
  /** Opaque handle for resuming the exact invocation after approval. */
  resumeHandle?: string;
  hostExecutionTicket?: {
    ticketId: UUID;
    expiresAt: string;
    connectionId: UUID;
    providerToolName: string;
    toolName: string;
    inputHash: string;
    resolvedDescriptor: Record<string, unknown>;
  };
  normalizedHostCommand?: HostCommandResolveResultV0;
  hostCommandTicket?: HostCommandExecutionTicketResultV0;
  enrichment: ToolInvocationEnrichment;
  inspection: ToolInspectionTrace;
}

export interface HostCommandExecutionTicketResultV0 {
  kind: "host-command-v0";
  ticketId: UUID;
  expiresAt: string;
  inputHash: string;
  descriptorHash: string;
  argvHash: string;
  // Must stay as narrow as transport-tickets' HostCommandExecutionTicketV0: a widened
  // `string` here makes a routed ticket unassignable back to the executor that claims it.
  resolverId: HostCommandResolverId;
  hostIdHash: string;
}

export type EnrichedToolInvocationResult = ToolInvocationResult;

/**
 * Resumable invocation metadata plus the host-hydrated tool input. Function-valued runtime
 * adapters are deliberately excluded. V2 stores only toolInputPayloadId on the approval row;
 * recovery decrypts toolInput from the scoped payload before returning this shape.
 */
export interface PersistedToolInvocation {
  version: 1 | 2;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  sessionId?: UUID;
  runId?: UUID;
  toolName: string;
  /** Present only after a sealed v2 payload (or a safe legacy v1 envelope) is hydrated. */
  toolInput?: unknown;
  /** EncryptedPayload id for v2 metadata. Never store the corresponding input inline. */
  toolInputPayloadId?: UUID;
  inputHash: string;
  idempotencyKey?: string;
  requestHash?: string;
  executorBackend?: ToolExecutorBackend;
  enrichment?: false | ToolEnrichmentRequest;
  inspection?: false | ToolInspectionOptions;
  usage?: ReceiptUsageReport;
  entityRefs?: EntityRef[];
  useOutboxLedger?: boolean;
  hostTransport?: "offer";
  hostTransportTtlMs?: number;
  connectionRef?: string;
  providerToolName?: string;
  createdAt: string;
}

export type InvocationResumeStatus =
  | "resume_pending"
  | "resume_resumable"
  | "resume_denied"
  | "resume_expired"
  | "resume_reserved"
  | "resume_outcome_ambiguous"
  | "resume_already_executed"
  /**
   * The approval row exists in the caller's scope, but its persisted invocation could not
   * be reconstructed — malformed metadata, a missing/rotated key, a payload that failed
   * to decrypt, or an input-hash mismatch. Distinct from `resume_unknown`, which means no
   * such handle exists in scope at all (G096, triage-0821).
   */
  | "resume_unreadable"
  | "resume_unknown";

export interface InvocationStatusResult {
  status: InvocationResumeStatus;
  resumeHandle: string;
  reason: string;
  approvalId?: UUID;
  toolName?: string;
  inputHash?: string;
  requestHash?: string;
  requestReceiptId?: UUID;
  decisionReceiptId?: UUID;
  consumedReceiptId?: UUID;
  reservationReceiptId?: UUID;
  finalReceiptId?: UUID;
}

/** Additive hub_invoke_tool input form. Authored invocation fields are forbidden on resume. */
export type ToolInvocationResumeInput = Pick<
  ToolInvocationInput,
  | "store"
  | "workspaceId"
  | "projectId"
  | "actorId"
  | "surface"
  | "resolveCredential"
  | "composioAdapter"
  | "policyEngine"
  | "enrichmentProviders"
> & {
  resumeHandle: string;
  now?: string;
  toolName?: never;
  toolInput?: never;
  approvalId?: never;
  idempotencyKey?: never;
  connectionRef?: never;
  providerToolName?: never;
  hostTransport?: never;
  hostTransportTtlMs?: never;
};

export type InvocationResumeResult =
  | InvocationStatusResult
  | (EnrichedToolInvocationResult & { status: "resumed"; resumeHandle: string });
