// Composite reads + agent tenancy — the final partition of the store surface.
// Unlike the per-capability repositories (repositories.ts), every interface here is a
// KERNEL-GRANTED read model or coordinator: it reads ACROSS capability boundaries
// (context assembly, diagnostics, policy timelines, run timelines) or anchors tenancy
// itself (agent enrollment). None of these are capabilities — a capability handler
// receives its own repository, never one of these — so they live beside, not inside,
// the repository contracts. Type-only by design: tier-0 contracts carry no runtime code.

import type {
  AgentEnrollmentResult,
  ClaimAgentInput,
  ClaimAgentResult,
  EnrollAgentInput,
  ReissueClaimCodeInput,
  ReissueClaimCodeResult,
  ResolvedAgentEnrollment,
  RevokeAgentEnrollmentInput
} from "../agent-enrollment.js";
import type { LoadSourcesInput, LoadSourcesResult } from "../delegation.js";
import type { EnrollmentPointValue, PointOpResult } from "../point-operations.js";
import type { DiagnosticsBundleInput, DiagnosticsBundleResult } from "../diagnostics.js";
import type { PolicyTimelineInput } from "../policy-timeline.js";
import type { ListRunEventsInput, ListRunsInput, RunTimeline } from "../run-events.js";
import type {
  AgentEnrollment,
  ContextBundle,
  ContextBundleInput,
  HubDataset,
  PolicyTimeline,
  RunEventRecord,
  RunRecord,
  UUID
} from "../types.js";

/**
 * The whole-dataset escape hatch. Every read that has not yet earned a scoped read
 * model goes through here (~370 call sites at carve time — all reads, zero mutations).
 * It survives deliberately: deleting it is a P1+ program gated on proven ReadModel
 * ports, not part of the contracts carve. New code should prefer a scoped read model
 * below; do not add mutation paths through the snapshot.
 */
export interface KernelReadModel {
  snapshot(): HubDataset;
}

/** Cross-capability context compilation — the hub's "what should this agent know" read. */
export interface ContextAssembler {
  getContext(input: ContextBundleInput): ContextBundle;
  getContextAsync?(input: ContextBundleInput): Promise<ContextBundle>;
}

export interface KernelScopeProbe {
  /**
   * Cheap existence probe for a workspace (and optionally a project inside it).
   * Lets callers distinguish a *stale* scope reference (binding pointing at a
   * wiped or provisional workspace — dogfood F2) from a genuine scope conflict
   * without paying for a full hydrate. Optional: hosts without it keep the
   * hard-failure behavior.
   */
  scopeExists?(input: { workspaceId: UUID | string; projectId?: UUID | string }): Promise<boolean>;
}

/** Run/run-event reads across every capability that emits into the kernel's event bus. */
export interface RunReadModel {
  listRuns(input: ListRunsInput): RunRecord[];
  listRunEvents(input: ListRunEventsInput): RunEventRecord[];
  getRunTimeline(input: ListRunEventsInput): RunTimeline;
}

/** Cross-capability diagnostics bundling (runs, receipts, approvals, harness state). */
export interface DiagnosticsReadModel {
  createDiagnosticsBundle(input: DiagnosticsBundleInput): DiagnosticsBundleResult;
}

/** Policy-decision audit timeline — reads the kernel's policy ledger plus tool context. */
export interface PolicyTimelineReadModel {
  getPolicyTimeline(input: PolicyTimelineInput): PolicyTimeline;
}

/** Delegation context-source hydration — reads memories/docs/skills for a delegated task. */
export interface DelegationReadModel {
  loadSources(input: LoadSourcesInput): LoadSourcesResult;
}

/**
 * Agent tenancy — kernel.tenancy, NOT a capability. Enrollment mints identity (the
 * holding-pen workspace, the hashed agent token, the human claim code) and re-homes
 * every workspace-scoped collection on claim, so it sits above the capability layer
 * by construction. A hosted worker enrolls through this exact surface.
 */
export interface AgentTenancy {
  enrollAgent(input: EnrollAgentInput): Promise<AgentEnrollmentResult>;
  resolveAgentEnrollment(tokenHash: string): Promise<ResolvedAgentEnrollment | null>;
  resolveAgentEnrollmentPoint(tokenHash: string): Promise<PointOpResult<EnrollmentPointValue>>;
  claimAgent(input: ClaimAgentInput): Promise<ClaimAgentResult>;
  reissueClaimCode(input: ReissueClaimCodeInput): Promise<ReissueClaimCodeResult>;
  listAgentEnrollments(input: { workspaceId: UUID }): Promise<AgentEnrollment[]>;
  revokeAgentEnrollment(input: RevokeAgentEnrollmentInput): Promise<AgentEnrollment>;
}
