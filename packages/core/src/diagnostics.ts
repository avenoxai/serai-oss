import { randomUUID } from "node:crypto";
import { buildPolicyTimeline, type PolicyTimelineInput } from "./policy-timeline.js";
import { createReceipt, sha256 } from "./receipt.js";
import { redactDiagnosticsValue } from "./diagnostics-redaction.js";
import { buildRecoveryAdvice, RECOVERY_HISTORY_LIMIT, type RunFailureEvidence } from "./run-recovery.js";
import type {
  AgentSurface,
  ApprovalRequest,
  DiagnosticsBundle,
  DiagnosticsRedactionPolicy,
  DiagnosticsSection,
  FeatureCheckpoint,
  HookEventRecord,
  HubDataset,
  PolicyDecisionEvent,
  PolicyTimeline,
  ResourceVersionRecord,
  RunEventRecord,
  ToolCallReceipt,
  UUID,
  WarRoomEvent
} from "./types.js";
import type { AppendPersistOptions } from "./contracts/kernel-ledgers.js";

export interface DiagnosticsBundleInput {
  workspaceId: UUID;
  projectId?: UUID;
  runId?: UUID;
  sessionId?: UUID;
  actorId?: UUID;
  surface?: AgentSurface;
  createdBy: UUID;
  redactionPolicy?: DiagnosticsRedactionPolicy;
  doctor?: unknown;
  configRedacted?: unknown;
  packageVersions?: Record<string, unknown>;
  deployment?: Record<string, unknown>;
  limit?: number;
  now?: Date;
}

export interface DiagnosticsBundleResult {
  bundle: DiagnosticsBundle;
  receipt: ToolCallReceipt;
  timeline: PolicyTimeline;
}

export interface DiagnosticsStoreLike {
  snapshot(): HubDataset;
  appendReceipt(receipt: ToolCallReceipt, options?: AppendPersistOptions): ToolCallReceipt;
}

function inScope(record: { workspaceId: UUID; projectId?: UUID; scope?: string }, input: Pick<DiagnosticsBundleInput, "workspaceId" | "projectId">): boolean {
  if (record.workspaceId !== input.workspaceId) return false;
  if (!input.projectId) return true;
  if (record.scope === "global") return true;
  return record.projectId === input.projectId;
}

function receiptInScope(receipt: ToolCallReceipt, input: DiagnosticsBundleInput, linkedReceiptIds: Set<UUID>): boolean {
  if (receipt.workspaceId !== input.workspaceId) return false;
  if (input.projectId && receipt.projectId && receipt.projectId !== input.projectId) return false;
  if (input.runId && !linkedReceiptIds.has(receipt.id)) return false;
  if (input.sessionId && receipt.sessionId !== input.sessionId) return false;
  if (input.actorId && receipt.actorId !== input.actorId) return false;
  return true;
}

function runEventInScope(event: RunEventRecord, input: DiagnosticsBundleInput): boolean {
  if (!inScope(event, input)) return false;
  if (input.runId && event.runId !== input.runId) return false;
  if (input.sessionId && event.sessionId !== input.sessionId) return false;
  if (input.actorId && event.actorId !== input.actorId) return false;
  if (input.surface && event.surface !== input.surface) return false;
  return true;
}

function hookInScope(event: HookEventRecord, input: DiagnosticsBundleInput, linkedHookIds: Set<UUID>): boolean {
  if (!inScope(event, input)) return false;
  if (input.runId && !linkedHookIds.has(event.id)) return false;
  if (input.sessionId && event.sessionId !== input.sessionId) return false;
  if (input.actorId && event.actorId !== input.actorId) return false;
  if (input.surface && event.surface !== input.surface) return false;
  return true;
}

function approvalInScope(approval: ApprovalRequest, input: DiagnosticsBundleInput, linkedApprovalIds: Set<UUID>): boolean {
  if (!inScope(approval, input)) return false;
  if (input.runId && approval.runId !== input.runId && !linkedApprovalIds.has(approval.id)) return false;
  if (input.sessionId && approval.sessionId !== input.sessionId) return false;
  if (input.actorId && approval.actorId !== input.actorId) return false;
  if (input.surface && approval.surface !== input.surface) return false;
  return true;
}

function policyInScope(event: PolicyDecisionEvent, input: DiagnosticsBundleInput, linkedPolicyIds: Set<UUID>): boolean {
  if (!inScope(event, input)) return false;
  if (input.runId && !linkedPolicyIds.has(event.id)) return false;
  if (input.sessionId && event.sessionId !== input.sessionId) return false;
  if (input.actorId && event.actorId !== input.actorId) return false;
  return true;
}

function warRoomInScope(event: WarRoomEvent, input: DiagnosticsBundleInput, linkedReceiptIds: Set<UUID>, linkedApprovalIds: Set<UUID>): boolean {
  if (!inScope(event, input)) return false;
  if (input.runId && !event.receiptId && !event.approvalId) return false;
  if (input.runId && event.receiptId && !linkedReceiptIds.has(event.receiptId)) return false;
  if (input.runId && event.approvalId && !linkedApprovalIds.has(event.approvalId)) return false;
  if (input.sessionId && event.sessionId !== input.sessionId) return false;
  if (input.actorId && event.actorId !== input.actorId) return false;
  if (input.surface && event.surface !== input.surface) return false;
  return true;
}

function section<T>(data: T, count?: number, truncated = false): DiagnosticsSection<T> {
  return {
    status: "available",
    data: redactDiagnosticsValue(data) as T,
    count,
    truncated
  };
}

function unavailable(reason: string): DiagnosticsSection {
  return { status: "unavailable", reason };
}

function compactVersions(versions: ResourceVersionRecord[], checkpoints: FeatureCheckpoint[]) {
  // Supabase hydration supplies one head per lineage here, intentionally bounding diagnostics;
  // historical rows remain available through per-lineage on-demand version history reads.
  return {
    resourceVersions: versions.map((version) => ({
      id: version.id,
      resourceKind: version.resourceKind,
      resourceId: version.resourceId,
      version: version.version,
      operation: version.operation,
      actorId: version.actorId,
      sourceReceiptIds: version.sourceReceiptIds,
      createdAt: version.createdAt,
      contentHash: version.contentHash
    })),
    checkpoints: checkpoints.map((checkpoint) => ({
      id: checkpoint.id,
      name: checkpoint.name,
      actorId: checkpoint.actorId,
      status: checkpoint.status,
      resourceKinds: checkpoint.resourceKinds,
      versionIds: checkpoint.versionIds,
      createdAt: checkpoint.createdAt,
      sourceReceiptIds: checkpoint.sourceReceiptIds
    }))
  };
}

function contextHashes(runs: HubDataset["runs"], runEvents: RunEventRecord[]) {
  return [
    ...runs
      .filter((run) => run.contextSnapshotId || run.contractHash || run.stateHash)
      .map((run) => ({
        source: "run",
        runId: run.id,
        contextSnapshotId: run.contextSnapshotId,
        contractHash: run.contractHash,
        stateHash: run.stateHash,
        updatedAt: run.updatedAt
      })),
    ...runEvents
      .filter((event) => event.contextSnapshotId || event.contractHash || event.stateHash)
      .map((event) => ({
        source: "run_event",
        runId: event.runId,
        runEventId: event.id,
        sequence: event.sequence,
        contextSnapshotId: event.contextSnapshotId,
        contractHash: event.contractHash,
        stateHash: event.stateHash,
        occurredAt: event.occurredAt
      }))
  ];
}

function compactAgentWiring(dataset: HubDataset, input: DiagnosticsBundleInput) {
  return {
    actors: (dataset.actors ?? [])
      .filter((actor) => inScope(actor, input))
      .map((actor) => ({
        id: actor.id,
        label: actor.label,
        surface: actor.surface,
        runtimeFamily: actor.runtimeFamily,
        connectionMode: actor.connectionMode,
        capabilities: actor.capabilities,
        projectId: actor.projectId
      })),
    harnessProfiles: (dataset.harnessProfiles ?? [])
      .filter((profile) => inScope(profile, input))
      .map((profile) => ({
        id: profile.id,
        surface: profile.surface,
        enabled: profile.enabled,
        events: profile.events,
        rules: profile.rules
      })),
    mcpConnections: (dataset.mcpConnections ?? [])
      .filter((connection) => inScope(connection, input))
      .map((connection) => ({
        id: connection.id,
        name: connection.name,
        transport: connection.transport,
        endpoint: connection.endpoint,
        enabled: connection.enabled,
        projectId: connection.projectId
      }))
  };
}

function compactConnectorReadiness(dataset: HubDataset, input: DiagnosticsBundleInput) {
  return {
    integrations: (dataset.integrations ?? [])
      .filter((integration) => inScope(integration, input))
      .map((integration) => ({
        id: integration.id,
        provider: integration.provider,
        appSlug: integration.appSlug,
        displayName: integration.displayName,
        status: integration.status,
        projectId: integration.projectId
      })),
    mcpConnections: (dataset.mcpConnections ?? [])
      .filter((connection) => inScope(connection, input))
      .map((connection) => ({
        id: connection.id,
        name: connection.name,
        transport: connection.transport,
        enabled: connection.enabled,
        readiness: connection.enabled ? "ready" : "disabled"
      })),
    tools: (dataset.tools ?? [])
      .filter((tool) => inScope(tool, input))
      .map((tool) => ({
        id: tool.id,
        name: tool.name,
        provider: tool.provider,
        namespace: tool.namespace,
        executorBackend: tool.executorBackend,
        riskLevel: tool.riskLevel,
        status: tool.status ?? "active",
        requiresApproval: tool.requiresApproval,
        allowedSurfaces: tool.allowedSurfaces
      }))
  };
}

function compactReceipts(receipts: ToolCallReceipt[]) {
  return receipts.map((receipt) => ({
    id: receipt.id,
    projectId: receipt.projectId,
    actorId: receipt.actorId,
    sessionId: receipt.sessionId,
    toolName: receipt.toolName,
    riskLevel: receipt.riskLevel,
    status: receipt.status,
    approvalId: receipt.approvalId,
    inputHash: receipt.inputHash,
    outputHash: receipt.outputHash,
    requestHash: receipt.requestHash,
    receiptHash: receipt.receiptHash,
    startedAt: receipt.startedAt,
    completedAt: receipt.completedAt,
    metadata: receipt.metadata
  }));
}

/** Recovery reads already-scoped receipt links, never event prose or worker results. */
function recoveryProjection(receipts: ToolCallReceipt[], events: RunEventRecord[], runs: HubDataset["runs"], limit?: number) {
  const receiptById = new Map(receipts.map((receipt) => [receipt.id, receipt]));
  const runById = new Map(runs.map((run) => [run.id, run]));
  const seen = new Set<string>();
  const observations: RunFailureEvidence[] = [];
  for (const event of [...events].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.sequence - b.sequence || a.id.localeCompare(b.id))) {
    const receipt = event.receiptId ? receiptById.get(event.receiptId) : undefined;
    const run = runById.get(event.runId);
    if (!receipt || !run || seen.has(receipt.id)) continue;
    // A forged foreign link cannot contribute a fingerprint or reveal its receipt.
    if (receipt.workspaceId !== event.workspaceId || receipt.projectId !== event.projectId
      || run.workspaceId !== event.workspaceId || run.projectId !== event.projectId
      || (event.actorId && receipt.actorId !== event.actorId)
      || (event.sessionId && receipt.sessionId !== event.sessionId)) continue;
    seen.add(receipt.id);
    const metadata = receipt.metadata ?? {};
    const outcome = metadata.verificationOutcome;
    const verificationOutcome = outcome === "verifier-error" || outcome === "behavioral-reject" || outcome === "pass" || outcome === "skipped" ? outcome : undefined;
    if (receipt.status !== "failed" && receipt.status !== "blocked"
      && verificationOutcome !== "verifier-error" && verificationOutcome !== "behavioral-reject") continue;
    const versionValue = metadata.verificationInput;
    const versions = versionValue && typeof versionValue === "object" && !Array.isArray(versionValue)
      ? versionValue as RunFailureEvidence["versions"] : undefined;
    const failureValue = metadata.providerFailure;
    const providerFailure = failureValue && typeof failureValue === "object" && !Array.isArray(failureValue)
      ? failureValue as Record<string, unknown> : {};
    const policy = metadata.policyDecision;
    observations.push({
      workspaceId: event.workspaceId, projectId: event.projectId, runId: event.runId,
      subject: receipt.toolName, receiptId: receipt.id, status: receipt.status, verificationOutcome, versions,
      executorOutcome: typeof metadata.executorOutcome === "string" ? metadata.executorOutcome : undefined,
      failureCode: typeof metadata.rejectionCode === "string" ? metadata.rejectionCode : undefined,
      blockCode: typeof metadata.blockCode === "string" ? metadata.blockCode : undefined,
      policyDecision: policy === "block" || policy === "needs_approval" ? policy : receipt.status === "blocked" && receipt.approvalId ? "needs_approval" : undefined,
      retryable: typeof providerFailure.retryable === "boolean" ? providerFailure.retryable : undefined,
      doNotRetrySameRoute: typeof providerFailure.doNotRetrySameRoute === "boolean" ? providerFailure.doNotRetrySameRoute : undefined
    });
  }
  const cap = typeof limit === "number" && Number.isFinite(limit)
    ? Math.min(RECOVERY_HISTORY_LIMIT, Math.max(1, Math.floor(limit))) : RECOVERY_HISTORY_LIMIT;
  const truncated = observations.length > cap;
  const selected = observations.slice(-cap);
  // Snapshot hydration does not expose complete run/receipt history. A short local
  // window is unknown coverage, never evidence of zero earlier failures.
  const historyCoverage = truncated ? "partial" as const : "unknown" as const;
  const items = selected.map((current, index) => ({
    runId: current.runId, receiptId: current.receiptId,
    ...buildRecoveryAdvice(current, selected.slice(0, index), historyCoverage)
  }));
  return { items, historyCoverage, truncated };
}

export function buildDiagnosticsBundle(
  dataset: HubDataset,
  input: DiagnosticsBundleInput & { receiptId: UUID }
): { bundle: DiagnosticsBundle; timeline: PolicyTimeline } {
  const createdAt = (input.now ?? new Date()).toISOString();
  const runEvents = (dataset.runEvents ?? []).filter((event) => runEventInScope(event, input));
  const linkedReceiptIds = new Set(runEvents.map((event) => event.receiptId).filter(Boolean) as UUID[]);
  const linkedApprovalIds = new Set(runEvents.map((event) => event.approvalId).filter(Boolean) as UUID[]);
  const linkedPolicyIds = new Set(runEvents.map((event) => event.policyDecisionEventId).filter(Boolean) as UUID[]);
  const linkedHookIds = new Set(runEvents.map((event) => event.hookEventId).filter(Boolean) as UUID[]);
  const approvals = (dataset.approvals ?? []).filter((approval) => approvalInScope(approval, input, linkedApprovalIds));
  for (const approval of approvals) {
    if (approval.requestReceiptId) linkedReceiptIds.add(approval.requestReceiptId);
    if (approval.decisionReceiptId) linkedReceiptIds.add(approval.decisionReceiptId);
    if (approval.policyDecisionEventId) linkedPolicyIds.add(approval.policyDecisionEventId);
  }

  const hooks = (dataset.hookEvents ?? []).filter((event) => hookInScope(event, input, linkedHookIds));
  const policies = (dataset.policyDecisionEvents ?? []).filter((event) => policyInScope(event, input, linkedPolicyIds));
  const receipts = (dataset.receipts ?? []).filter((receipt) => receiptInScope(receipt, input, linkedReceiptIds));
  const warRoomEvents = (dataset.warRoomEvents ?? []).filter((event) => warRoomInScope(event, input, linkedReceiptIds, linkedApprovalIds));
  const harnessReports = warRoomEvents.filter((event) => event.safePayload.schemaVersion === "harness-run-report.v1");
  const runs = (dataset.runs ?? []).filter((run) => inScope(run, input)).filter((run) => (input.runId ? run.id === input.runId : true));
  const versions = (dataset.resourceVersions ?? []).filter((version) => inScope(version, input));
  const checkpoints = (dataset.checkpoints ?? []).filter((checkpoint) => inScope(checkpoint, input));
  const timelineInput: PolicyTimelineInput = {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    runId: input.runId,
    sessionId: input.sessionId,
    actorId: input.actorId,
    surface: input.surface,
    limit: input.limit,
    now: input.now
  };
  const timeline = buildPolicyTimeline(dataset, timelineInput);

  const recovery = recoveryProjection(receipts, runEvents, runs, input.limit);
  const sections: DiagnosticsBundle["sections"] = {
    doctor: input.doctor === undefined ? unavailable("Doctor output was not provided by this surface.") : section(input.doctor),
    versions: section({
      ...compactVersions(versions, checkpoints),
      packageVersions: input.packageVersions ?? {},
      deployment: input.deployment ?? {}
    }, versions.length + checkpoints.length),
    contextFrameHashes: section(contextHashes(runs, runEvents)),
    agentWiring: section(compactAgentWiring(dataset, input)),
    connectorReadiness: section(compactConnectorReadiness(dataset, input)),
    policyDecisions: section(policies, policies.length),
    approvals: section(approvals, approvals.length),
    receipts: section(compactReceipts(receipts), receipts.length),
    recoveryAdvice: section(recovery, recovery.items.length, recovery.truncated),
    hookEvents: section(hooks, hooks.length),
    runEvents: section(runEvents, runEvents.length),
    policyTimeline: section(timeline, timeline.items.length, timeline.truncated),
    harnessReports: section(harnessReports, harnessReports.length),
    configRedacted: input.configRedacted === undefined ? unavailable("No redacted config summary was provided.") : section(input.configRedacted)
  };

  return {
    bundle: {
      id: randomUUID(),
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      runId: input.runId,
      createdAt,
      createdBy: input.createdBy,
      redactionPolicy: input.redactionPolicy ?? "support_safe",
      sections,
      receiptId: input.receiptId
    },
    timeline
  };
}

export function createDiagnosticsBundleOnStore(
  store: DiagnosticsStoreLike,
  input: DiagnosticsBundleInput
): DiagnosticsBundleResult {
  const dataset = store.snapshot();
  const draft = buildDiagnosticsBundle(dataset, { ...input, receiptId: "pending_diagnostics_receipt" });
  const receipt = store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.createdBy,
    sessionId: input.sessionId,
    toolName: "hub_generate_diagnostics_bundle",
    riskLevel: "read",
    status: "executed",
    outputHash: sha256(draft.bundle.sections),
    input: {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      runId: input.runId,
      sessionId: input.sessionId,
      actorId: input.actorId,
      surface: input.surface,
      redactionPolicy: input.redactionPolicy ?? "support_safe"
    }
  }));
  return {
    bundle: { ...draft.bundle, receiptId: receipt.id },
    receipt,
    timeline: draft.timeline
  };
}

export { redactDiagnosticsValue };
