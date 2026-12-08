import {
  executeHostCommandTicketV0,
  hostCommandRuntimeGateGuidance,
  invokeToolThroughHub,
  type AgentSurface,
  type EnrichedToolInvocationResult,
  type HostCommandExecutionTicketV0,
  type HostCommandRequestV0,
  type HostCommandRuntimeAdapterV0,
  type HostCommandScopeV0,
  type HubStore,
  type HostCommandRuntimeGate,
  type PolicyEngine,
  type UUID
} from "@serai/core";
import { assertSurface } from "../cli-validators.js";
import {
  createAvailableHostCommandRuntimeAdapter,
  type HostCommandRuntimeAdapterOptions
} from "../host-command-runtime.js";

const ALLOWED_HOST_COMMAND_FLAGS = new Set([
  "actor",
  "global",
  "help",
  "hubToken",
  "idempotencyKey",
  "input",
  "json",
  "project",
  "runId",
  "session",
  "surface",
  "workspace"
]);

type HostInvocationResult = EnrichedToolInvocationResult & { status?: string; resumeHandle?: string };

export interface HostCommandHandlerRuntimeOptions
  extends Omit<HostCommandRuntimeAdapterOptions, "store" | "scope"> {
  adapter?: HostCommandRuntimeAdapterV0;
}

export interface HostCommandCommandInput {
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  argv?: string[];
  runtime?: HostCommandHandlerRuntimeOptions;
  policyEngine?: PolicyEngine;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function suppliedLongFlags(argv: readonly string[]): string[] {
  return argv.flatMap((arg) => {
    if (!arg.startsWith("--")) return [];
    const name = arg.slice(2).split("=", 1)[0];
    return name ? [name] : [];
  });
}

function assertClosedCliSurface(argv: readonly string[] | undefined): void {
  if (!argv) return;
  if (suppliedLongFlags(argv).some((flag) => !ALLOWED_HOST_COMMAND_FLAGS.has(flag))) {
    throw new Error("invoke-host-command accepts only --input, scope, --idempotencyKey, and output-format flags.");
  }
}

function parseRequest(raw: unknown): HostCommandRequestV0 {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new Error("invoke-host-command requires --input with a HostCommandRequestV0 JSON object.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("invoke-host-command --input must be valid JSON.");
  }
  if (!isRecord(parsed)) throw new Error("invoke-host-command --input must be a JSON object.");
  return parsed as unknown as HostCommandRequestV0;
}

function hostScope(input: {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  sessionId?: UUID;
  runId?: UUID;
}): HostCommandScopeV0 {
  return {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    sessionId: input.sessionId,
    runId: input.runId
  };
}

function workspaceAllowsHostExecution(store: HubStore, workspaceId: UUID): boolean {
  return store.snapshot().workspaces.find((workspace) => workspace.id === workspaceId)?.settings?.allowHostExecution === true;
}

export type HostCommandUnavailableGate = HostCommandRuntimeGate;

export function hostCommandUnavailableEnvelope(gateOrReason: string = "host_command_runtime_unavailable"): Record<string, unknown> {
  if (gateOrReason !== "process-env" && gateOrReason !== "workspace.allowHostExecution" && gateOrReason !== "secure-config") {
    return { decision: "blocked", status: "unavailable", code: "host_command_runtime_unavailable", reason: gateOrReason };
  }
  const gate: HostCommandUnavailableGate = gateOrReason;
  const guidance = hostCommandRuntimeGateGuidance(gate);
  return {
    decision: "blocked",
    status: "unavailable",
    code: "host_command_runtime_unavailable",
    reason: `host_command_runtime_unavailable: ${guidance}`,
    gate,
    guidance
  };
}

export async function resolveCliHostCommandAdapter(input: {
  store: HubStore;
  scope: HostCommandScopeV0;
  runtime?: HostCommandHandlerRuntimeOptions;
}): Promise<HostCommandRuntimeAdapterV0 | undefined> {
  if (input.runtime?.adapter) return input.runtime.adapter;
  return await createAvailableHostCommandRuntimeAdapter({
    store: input.store,
    scope: input.scope,
    configPath: input.runtime?.configPath,
    env: input.runtime?.env,
    currentUid: input.runtime?.currentUid,
    resolveVaultCredential: input.runtime?.resolveVaultCredential,
    spawnImpl: input.runtime?.spawnImpl,
    killProcessGroup: input.runtime?.killProcessGroup,
    diagnosticsRedactor: input.runtime?.diagnosticsRedactor,
    killGraceMs: input.runtime?.killGraceMs
  });
}

function stripHostInternals(result: HostInvocationResult): Record<string, unknown> {
  const {
    normalizedHostCommand: _normalizedHostCommand,
    hostCommandTicket: _hostCommandTicket,
    hostExecutionTicket: _hostExecutionTicket,
    ...safe
  } = result;
  return safe;
}

function publicHostReceipt(receipt: unknown): Record<string, unknown> | undefined {
  if (!isRecord(receipt)) return undefined;
  const projected: Record<string, unknown> = {};
  for (const key of [
    "id",
    "toolName",
    "riskLevel",
    "inputHash",
    "outputHash",
    "status",
    "startedAt",
    "completedAt",
    "receiptHash",
    "safeSummary"
  ]) {
    if (receipt[key] !== undefined) projected[key] = receipt[key];
  }
  return projected;
}

function pendingAfterIssue(result: HostInvocationResult, reason: string): Record<string, unknown> {
  return {
    decision: "failed",
    status: "pending",
    code: "host_command_ticket_pending",
    reason,
    inputHash: result.inputHash,
    receipt: publicHostReceipt(result.receipt),
    enrichment: result.enrichment,
    inspection: result.inspection
  };
}

function ambiguousAfterClaim(result: HostInvocationResult): Record<string, unknown> {
  return {
    decision: "failed",
    status: "ambiguous",
    code: "claimed_ambiguous",
    reason: "The host command ticket was claimed, but final execution evidence is unavailable.",
    inputHash: result.inputHash,
    receipt: publicHostReceipt(result.receipt),
    enrichment: result.enrichment,
    inspection: result.inspection
  };
}

export async function executeHostCommandInvocationResult(input: {
  result: HostInvocationResult;
  store: HubStore;
  scope: HostCommandScopeV0;
  adapter?: HostCommandRuntimeAdapterV0;
}): Promise<Record<string, unknown>> {
  if (input.result.decision !== "host_execution_ticket") return stripHostInternals(input.result);
  const publicTicket = input.result.hostCommandTicket;
  const normalized = input.result.normalizedHostCommand;
  if (!publicTicket || !normalized || !input.adapter) {
    return pendingAfterIssue(input.result, "host_command_runtime_unavailable");
  }
  const approval = input.store.snapshot().approvals.find((candidate) => candidate.id === publicTicket.ticketId);
  if (!approval?.surface) {
    return pendingAfterIssue(input.result, "host_command_ticket_metadata_unavailable");
  }
  const claimScope: HostCommandScopeV0 = {
    workspaceId: approval.workspaceId,
    projectId: approval.projectId,
    actorId: approval.actorId,
    surface: approval.surface,
    sessionId: approval.sessionId,
    runId: approval.runId
  };
  if (
    claimScope.workspaceId !== input.scope.workspaceId ||
    claimScope.projectId !== input.scope.projectId ||
    claimScope.actorId !== input.scope.actorId ||
    claimScope.surface !== input.scope.surface
  ) {
    return pendingAfterIssue(input.result, "host_command_ticket_scope_mismatch");
  }
  let executed;
  try {
    executed = await executeHostCommandTicketV0({
      store: input.store,
      scope: claimScope,
      ticket: publicTicket as HostCommandExecutionTicketV0,
      adapter: input.adapter
    });
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (code === "host_command_runtime_unavailable") {
      return pendingAfterIssue(input.result, code);
    }
    if (code === "host_command_ticket_binding_unavailable" || code === "host_command_ticket_binding_invalid") {
      return pendingAfterIssue(input.result, "host_command_ticket_metadata_unavailable");
    }
    if (
      code === "host_command_execution_ambiguous" ||
      code === "host_command_finalization_failed" ||
      code === "host_command_finalization_rejected"
    ) return ambiguousAfterClaim(input.result);
    throw error;
  }
  if (executed.decision === "blocked") {
    const outcomeCode = executed.receipt.metadata?.outcomeCode;
    if (outcomeCode === "scope_mismatch") {
      return pendingAfterIssue(input.result, "host_command_ticket_scope_mismatch");
    }
    return {
      decision: "failed",
      status: "failed",
      code: "host_command_ticket_claim_rejected",
      reason: executed.reason,
      inputHash: input.result.inputHash,
      receipt: publicHostReceipt(executed.receipt),
      enrichment: input.result.enrichment,
      inspection: input.result.inspection
    };
  }
  const decision = executed.decision;
  return {
    decision,
    status: input.result.status === "resumed" ? "resumed" : decision,
    reason: executed.reason,
    inputHash: input.result.inputHash,
    output: executed.output,
    receipt: publicHostReceipt(executed.receipt),
    enrichment: input.result.enrichment,
    inspection: input.result.inspection
  };
}

/**
 * Shell exit status of `hub invoke-host-command` for the envelope it prints.
 *
 * Same rule as `hub invoke-tool`, and narrower: this verb claims and runs its own host ticket, so
 * `executed` is the only decision that proves the command ran. `needs_approval`, `blocked`
 * (including the runtime-unavailable gates), `failed` (pending, ambiguous, claim rejected) and any
 * missing or unrecognised decision exit 1, so `hub invoke-host-command ... && next` stops unless
 * the command ran. The envelope itself is printed unchanged by the caller.
 */
export function hostCommandExitStatus(payload: unknown): 0 | 1 {
  return isRecord(payload) && payload.decision === "executed" ? 0 : 1;
}

export async function handleHostCommandCommand(input: HostCommandCommandInput): Promise<Record<string, unknown>> {
  assertClosedCliSurface(input.argv);
  const request = parseRequest(input.flags.input);
  const surface = assertSurface(String(input.flags.surface));
  const scope = hostScope({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface,
    sessionId: input.flags.session ? String(input.flags.session) : undefined,
    runId: input.flags.runId ? String(input.flags.runId) : undefined
  });
  const env = input.runtime?.env ?? process.env;
  if (env.SERAI_HOST_COMMAND_ENABLED !== "1") return hostCommandUnavailableEnvelope("process-env");
  if (!workspaceAllowsHostExecution(input.runtimeStore, input.workspaceId)) return hostCommandUnavailableEnvelope("workspace.allowHostExecution");
  const adapter = await resolveCliHostCommandAdapter({ store: input.runtimeStore, scope, runtime: input.runtime });
  if (!adapter) return hostCommandUnavailableEnvelope("secure-config");

  let result: HostInvocationResult;
  try {
    result = await invokeToolThroughHub({
      store: input.runtimeStore,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      surface,
      sessionId: scope.sessionId,
      runId: scope.runId,
      hostCommand: request,
      idempotencyKey: input.flags.idempotencyKey ? String(input.flags.idempotencyKey) : undefined,
      policyEngine: input.policyEngine
    }, { hostCommandAdapter: adapter });
  } catch (error) {
    const message = error instanceof Error ? error.message : "host_command_failed";
    if (message.startsWith("host_command_runtime_unavailable")) {
      return {
        ...hostCommandUnavailableEnvelope(message),
        guidance: "Check the host process gate, workspace allowHostExecution setting, and secure resolver configuration. Per-call approval cannot enable host execution."
      };
    }
    throw error;
  }
  return await executeHostCommandInvocationResult({ result, store: input.runtimeStore, scope, adapter });
}
