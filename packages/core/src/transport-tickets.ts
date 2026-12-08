import { Buffer } from "node:buffer";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { HOST_EXECUTION_TICKET_METADATA_KEY } from "./approvals.js";
import { redactDiagnosticsValue } from "./diagnostics-redaction.js";
import { decryptPayload, encryptPayload, resolveActiveKey } from "./encryption.js";
import {
  DB_COST_SNAPSHOT_STATEMENTS,
  hostCommandSafeEnvelopeV0,
  type ClaimedHostCommandExecutionV0,
  type HostCredentialReferenceV0,
  type HostCommandExecutionResultV0,
  type HostCommandResolverId,
  type HostCommandScopeV0,
  type NormalizedHostCommandDescriptorV0
} from "./host-commands.js";
import { buildReceiptSafeSummary, createReceipt, sha256, stableJson } from "./receipt.js";
import { resolveOrCreateWorkspaceKey } from "./secrets.js";
import { HUB_INTERNAL_SEALED_RESOURCE_TYPE } from "./sealed-resource-types.js";
import type { HubStore } from "./store.js";
import { reserveApprovalConsumption } from "./tool-router/approval-reservation.js";
import type { ToolInvocationInput } from "./tool-router/types.js";
import type { ApprovalRequest, EncryptedPayload, ToolCallReceipt, ToolCatalogEntry, UUID } from "./types.js";

export { HOST_EXECUTION_TICKET_METADATA_KEY } from "./approvals.js";
export const DEFAULT_HOST_EXECUTION_TICKET_TTL_MS = 10 * 60_000;
export const MIN_HOST_EXECUTION_TICKET_TTL_MS = 60_000;
export const MAX_HOST_EXECUTION_TICKET_TTL_MS = 30 * 60_000;
export const DEFAULT_HOST_COMMAND_TICKET_TTL_MS = 2 * 60_000;
export const MIN_HOST_COMMAND_TICKET_TTL_MS = 15_000;
export const MAX_HOST_COMMAND_TICKET_TTL_MS = 5 * 60_000;
const HOST_COMMAND_TICKET_RESOURCE_TYPE = HUB_INTERNAL_SEALED_RESOURCE_TYPE.hostCommandTicket;
const HOST_COMMAND_RESULT_RESOURCE_TYPE = HUB_INTERNAL_SEALED_RESOURCE_TYPE.hostCommandResult;

export interface HostExecutionTicket {
  ticketId: UUID;
  expiresAt: string;
  connectionId: UUID;
  providerToolName: string;
  toolName: string;
  inputHash: string;
  resolvedDescriptor: Record<string, unknown>;
}

interface StoredHostExecutionTicket extends HostExecutionTicket {
  version: 1;
  attemptReceiptId: UUID;
  attemptReceiptHash?: string;
  finalReceiptId: UUID;
  originalApprovalId?: UUID;
  invocationId: UUID;
}

interface StoredHostCommandExecutionTicketV2 {
  version: 2;
  kind: "host-command-v0";
  ticketId: UUID;
  expiresAt: string;
  toolName: string;
  inputHash: string;
  descriptorHash: string;
  argvHash: string;
  resolverId: HostCommandResolverId;
  hostIdHash: string;
  executableSha256: string;
  boundFileHashes: string[];
  credentialRefHashes: string[];
  timeoutMs: number;
  outputLimitBytes: number;
  payloadId: UUID;
  claimSecretHash: string;
  attemptReceiptId: UUID;
  attemptReceiptHash?: string;
  finalReceiptId: UUID;
  approvalId: UUID;
  invocationId: UUID;
}

interface StoredHostCommandExecutionPayloadV0 {
  version: 0;
  ticketId: UUID;
  expiresAt: string;
  requestedAt?: string;
  requestReceiptId?: UUID;
  scope: HostCommandScopeV0;
  invocationId: UUID;
  approvalId: UUID;
  inputHash: string;
  descriptorHash: string;
  attemptReceiptId?: UUID;
  attemptReceiptHash?: string;
  finalReceiptId?: UUID;
  descriptor: NormalizedHostCommandDescriptorV0;
  credentialRefs: Record<string, HostCredentialReferenceV0>;
  claimSecret: string;
}

interface StoredHostCommandExecutionResultPayloadV0 {
  version: 0;
  receiptId: UUID;
  approvalId: UUID;
  descriptorHash: string;
  resolverId: HostCommandResolverId;
  resultHash: string;
  result: HostCommandExecutionResultV0;
}

export type HostCommandExecutionTicketStatusV0 =
  | "pending"
  | "claimed_ambiguous"
  | "consumed"
  | "expired"
  | "cancelled"
  | "unknown"
  | "scope_mismatch";

export interface HostCommandExecutionTicketV0 {
  kind: "host-command-v0";
  ticketId: UUID;
  expiresAt: string;
  inputHash: string;
  descriptorHash: string;
  argvHash: string;
  resolverId: HostCommandResolverId;
  hostIdHash: string;
}

export interface HostCommandExecutionTicketViewV0 {
  status: HostCommandExecutionTicketStatusV0;
  reason: string;
  ticket?: HostCommandExecutionTicketV0;
  consumedReceiptId?: UUID;
}

export type ClaimHostCommandExecutionTicketResultV0 =
  | { status: "claimed"; reason: string; claim: ClaimedHostCommandExecutionV0; receipt: ToolCallReceipt }
  | { status: "rejected"; reason: string; receipt: ToolCallReceipt; ticket?: HostCommandExecutionTicketV0 };

export type FinalizeClaimedHostCommandExecutionResultV0 =
  | { status: "finalized" | "idempotent"; reason: string; receipt: ToolCallReceipt; ticket: HostCommandExecutionTicketV0 }
  | { status: "rejected"; reason: string; receipt: ToolCallReceipt; ticket?: HostCommandExecutionTicketV0 };

export type HostExecutionTicketStatus = "pending" | "consumed" | "expired" | "cancelled" | "unknown" | "scope_mismatch";

export interface HostExecutionTicketView {
  status: HostExecutionTicketStatus;
  reason: string;
  ticket?: HostExecutionTicket;
  consumedReceiptId?: UUID;
}

function boundedTtlMs(value: number | undefined): number {
  if (value === undefined) return DEFAULT_HOST_EXECUTION_TICKET_TTL_MS;
  if (!Number.isFinite(value)) throw new Error("hostTransportTtlMs must be a finite number.");
  return Math.min(MAX_HOST_EXECUTION_TICKET_TTL_MS, Math.max(MIN_HOST_EXECUTION_TICKET_TTL_MS, Math.trunc(value)));
}

function boundedHostCommandTtlMs(value: number | undefined): number {
  if (value === undefined) return DEFAULT_HOST_COMMAND_TICKET_TTL_MS;
  if (!Number.isFinite(value)) throw new Error("host command ticket ttlMs must be a finite number.");
  return Math.min(MAX_HOST_COMMAND_TICKET_TTL_MS, Math.max(MIN_HOST_COMMAND_TICKET_TTL_MS, Math.trunc(value)));
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function storedTicket(approval: ApprovalRequest): StoredHostExecutionTicket | undefined {
  const raw = recordValue(approval.metadata?.[HOST_EXECUTION_TICKET_METADATA_KEY]);
  if (
    raw?.version !== 1 ||
    typeof raw.ticketId !== "string" ||
    raw.ticketId !== approval.id ||
    typeof raw.expiresAt !== "string" ||
    typeof raw.connectionId !== "string" ||
    typeof raw.providerToolName !== "string" ||
    typeof raw.toolName !== "string" ||
    typeof raw.inputHash !== "string" ||
    raw.inputHash !== approval.inputHash ||
    typeof raw.attemptReceiptId !== "string" ||
    typeof raw.finalReceiptId !== "string" ||
    typeof raw.invocationId !== "string" ||
    !recordValue(raw.resolvedDescriptor)
  ) return undefined;
  return raw as unknown as StoredHostExecutionTicket;
}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function hostCommandResolverId(value: unknown): value is HostCommandResolverId {
  return value === "db-q-v1" ||
    value === "db-cost-snapshot-v1" ||
    value === "git-v1" ||
    value === "gh-v1" ||
    value === "ssh-script-v1" ||
    value === "ssh-v1" ||
    value === "supabase-cli-v1";
}

function storedHostCommandTicket(approval: ApprovalRequest): StoredHostCommandExecutionTicketV2 | undefined {
  const raw = recordValue(approval.metadata?.[HOST_EXECUTION_TICKET_METADATA_KEY]);
  if (
    raw?.version !== 2 ||
    raw.kind !== "host-command-v0" ||
    typeof raw.ticketId !== "string" ||
    raw.ticketId !== approval.id ||
    typeof raw.expiresAt !== "string" ||
    typeof raw.toolName !== "string" ||
    typeof raw.inputHash !== "string" ||
    raw.inputHash !== approval.inputHash ||
    typeof raw.descriptorHash !== "string" ||
    typeof raw.argvHash !== "string" ||
    !hostCommandResolverId(raw.resolverId) ||
    typeof raw.hostIdHash !== "string" ||
    typeof raw.executableSha256 !== "string" ||
    !stringArray(raw.boundFileHashes) ||
    !stringArray(raw.credentialRefHashes) ||
    typeof raw.timeoutMs !== "number" ||
    typeof raw.outputLimitBytes !== "number" ||
    typeof raw.payloadId !== "string" ||
    typeof raw.claimSecretHash !== "string" ||
    typeof raw.attemptReceiptId !== "string" ||
    typeof raw.finalReceiptId !== "string" ||
    typeof raw.approvalId !== "string" ||
    typeof raw.invocationId !== "string"
  ) return undefined;
  return raw as unknown as StoredHostCommandExecutionTicketV2;
}

function publicTicket(ticket: StoredHostExecutionTicket): HostExecutionTicket {
  return {
    ticketId: ticket.ticketId,
    expiresAt: ticket.expiresAt,
    connectionId: ticket.connectionId,
    providerToolName: ticket.providerToolName,
    toolName: ticket.toolName,
    inputHash: ticket.inputHash,
    resolvedDescriptor: ticket.resolvedDescriptor
  };
}

function publicHostCommandTicket(ticket: StoredHostCommandExecutionTicketV2): HostCommandExecutionTicketV0 {
  return {
    kind: "host-command-v0",
    ticketId: ticket.ticketId,
    expiresAt: ticket.expiresAt,
    inputHash: ticket.inputHash,
    descriptorHash: ticket.descriptorHash,
    argvHash: ticket.argvHash,
    resolverId: ticket.resolverId,
    hostIdHash: ticket.hostIdHash
  };
}

function hashClaimSecret(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

function secretHashMatches(secret: string, expectedHash: string): boolean {
  const actual = Buffer.from(hashClaimSecret(secret), "hex");
  const expected = Buffer.from(expectedHash, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function sameOptional(left: string | undefined, right: string | undefined): boolean {
  return left === right;
}

function exactHostCommandScope(approval: ApprovalRequest, scope: HostCommandScopeV0): boolean {
  return approval.workspaceId === scope.workspaceId &&
    sameOptional(approval.projectId, scope.projectId) &&
    approval.actorId === scope.actorId &&
    approval.surface === scope.surface &&
    sameOptional(approval.sessionId, scope.sessionId) &&
    sameOptional(approval.runId, scope.runId);
}

function finalReceiptForTicket(store: HubStore, ticket: StoredHostExecutionTicket): ToolCallReceipt | undefined {
  return store.snapshot().receipts.find((receipt) => receipt.id === ticket.finalReceiptId);
}

function approvalOwnsTicketFinalization(approval: ApprovalRequest, ticket: StoredHostExecutionTicket): boolean {
  return approval.consumedReceiptId === ticket.finalReceiptId ||
    approval.consumptionReservationId === ticket.finalReceiptId;
}

export function issueHostExecutionTicket(input: {
  store: HubStore;
  invocation: ToolInvocationInput;
  tool: ToolCatalogEntry;
  inputHash: string;
  attemptReceipt: ToolCallReceipt;
  finalReceiptId: UUID;
  invocationId: UUID;
  originalApprovalId?: UUID;
  connectionId: UUID;
  providerToolName: string;
  resolvedDescriptor: Record<string, unknown>;
}): { ticket: HostExecutionTicket; receipt: ToolCallReceipt } {
  const ticketId = randomUUID();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + boundedTtlMs(input.invocation.hostTransportTtlMs)).toISOString();
  const descriptor = redactDiagnosticsValue(input.resolvedDescriptor) as Record<string, unknown>;
  const ticket: StoredHostExecutionTicket = {
    version: 1,
    ticketId,
    expiresAt,
    connectionId: input.connectionId,
    providerToolName: input.providerToolName,
    toolName: input.tool.name,
    inputHash: input.inputHash,
    resolvedDescriptor: descriptor,
    attemptReceiptId: input.attemptReceipt.id,
    attemptReceiptHash: input.attemptReceipt.receiptHash,
    finalReceiptId: input.finalReceiptId,
    originalApprovalId: input.originalApprovalId,
    invocationId: input.invocationId
  };
  const receiptId = randomUUID();
  const requestHash = sha256({ ticketId, workspaceId: input.invocation.workspaceId, projectId: input.invocation.projectId, actorId: input.invocation.actorId, inputHash: input.inputHash });
  const approval: ApprovalRequest = {
    id: ticketId,
    workspaceId: input.invocation.workspaceId,
    projectId: input.invocation.projectId,
    actorId: input.invocation.actorId,
    surface: input.invocation.surface,
    sessionId: input.invocation.sessionId,
    runId: input.invocation.runId,
    toolName: input.tool.name,
    reason: "Authorized host-owned transport awaiting finalization.",
    riskLevel: input.tool.riskLevel,
    status: "pending",
    requestHash,
    inputHash: input.inputHash,
    reusable: false,
    metadata: {
      [HOST_EXECUTION_TICKET_METADATA_KEY]: ticket
    },
    requestedAt: now.toISOString(),
    expiresAt,
    requestReceiptId: receiptId
  };
  const receipt = input.store.appendReceipt(createReceipt({
    id: receiptId,
    workspaceId: input.invocation.workspaceId,
    projectId: input.invocation.projectId,
    actorId: input.invocation.actorId,
    sessionId: input.invocation.sessionId,
    toolName: "hub_issue_host_execution_ticket",
    riskLevel: input.tool.riskLevel,
    status: "planned",
    outputHash: sha256(publicTicket(ticket)),
    requestHash,
    input: { ticketId, inputHash: input.inputHash },
    metadata: {
      hostTransport: true,
      ticketId,
      expiresAt,
      connectionId: input.connectionId,
      providerToolName: input.providerToolName,
      toolInvocationAttemptId: input.attemptReceipt.id,
      toolInvocationAttemptHash: input.attemptReceipt.receiptHash
    }
  }));
  input.store.appendApproval(approval);
  return { ticket: publicTicket(ticket), receipt };
}

export function issueHostCommandExecutionTicket(input: {
  store: HubStore;
  scope: HostCommandScopeV0;
  descriptor: NormalizedHostCommandDescriptorV0;
  descriptorHash: string;
  inputHash: string;
  credentialRefs: Record<string, HostCredentialReferenceV0>;
  attemptReceipt: ToolCallReceipt;
  finalReceiptId: UUID;
  invocationId: UUID;
  approvalId: UUID;
  ttlMs?: number;
  now?: string;
}): { ticket: HostCommandExecutionTicketV0; receipt: ToolCallReceipt } {
  if (sha256(input.descriptor) !== input.descriptorHash || input.descriptor.argvHash !== sha256(input.descriptor.argv) || input.inputHash !== input.descriptorHash) {
    throw new Error("Host command descriptor hashes are inconsistent.");
  }
  const originalApproval = input.store.snapshot().approvals.find((approval) => approval.id === input.approvalId);
  if (!originalApproval || originalApproval.status !== "approved" ||
      !exactHostCommandScope(originalApproval, input.scope) ||
      originalApproval.toolName !== `host.command.${input.descriptor.resolverId}` ||
      originalApproval.inputHash !== input.inputHash ||
      originalApproval.consumedAt || originalApproval.consumedReceiptId || originalApproval.consumptionReservationId) {
    throw new Error("Host command ticket requires an exact, unused approval.");
  }
  const credentialRefs = new Map(Object.entries(input.credentialRefs).map(([slot, ref]) => [slot.trim().toLowerCase(), ref]));
  if (credentialRefs.size !== Object.keys(input.credentialRefs).length || credentialRefs.size !== input.descriptor.credentials.length) {
    throw new Error("Host command credential references do not match the normalized descriptor.");
  }
  for (const credential of input.descriptor.credentials) {
    const ref = credentialRefs.get(credential.slot);
    const source = ref?.kind === "vault" ? ref.ref : ref?.kind === "host-env" ? ref.name : undefined;
    if (!ref || ref.kind !== credential.sourceKind || !source || sha256({ kind: ref.kind, source }) !== credential.sourceRefHash) {
      throw new Error("Host command credential references do not match the normalized descriptor.");
    }
  }
  const safeEnvelope = hostCommandSafeEnvelopeV0(input.descriptor, input.descriptorHash);
  const credentialRefHashes = Object.entries(input.credentialRefs)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([slot, ref]) => sha256({ slot: slot.trim().toLowerCase(), ref }));
  const issuanceIdempotencyKey = `host-command-issue:${sha256({ scope: input.scope, invocationId: input.invocationId })}`;
  const issuanceSnapshot = input.store.snapshot();
  const retryReceipts = issuanceSnapshot.receipts.filter((receipt) =>
    receipt.idempotencyKey === issuanceIdempotencyKey
  );
  const retryApprovals = issuanceSnapshot.approvals.filter((approval) => {
    const retryTicket = recordValue(approval.metadata?.[HOST_EXECUTION_TICKET_METADATA_KEY]);
    return retryTicket?.invocationId === input.invocationId;
  });
  const retryPayloads = issuanceSnapshot.encryptedPayloads.filter((payload) =>
    payload.resourceType === HOST_COMMAND_TICKET_RESOURCE_TYPE && payload.aad.invocationId === input.invocationId
  );
  if (retryPayloads.length > 0 || retryReceipts.length > 0 || retryApprovals.length > 0) {
    if (retryPayloads.length !== 1 || retryReceipts.length > 1 || retryApprovals.length > 1) {
      throw new Error("Host command ticket issuance retry evidence is incomplete or ambiguous.");
    }
    const payload = retryPayloads[0]!;
    const storedPayload = parseHostCommandIssuancePayload(input.store, payload);
    const persistedApproval = retryApprovals[0];
    let ticket = persistedApproval ? storedHostCommandTicket(persistedApproval) : undefined;
    if (!ticket) {
      if (
        typeof storedPayload.requestedAt !== "string" || typeof storedPayload.requestReceiptId !== "string" ||
        typeof storedPayload.attemptReceiptId !== "string" || typeof storedPayload.finalReceiptId !== "string"
      ) {
        throw new Error("Host command ticket issuance retry evidence is incomplete or ambiguous.");
      }
      const reconstructedEnvelope = hostCommandSafeEnvelopeV0(
        storedPayload.descriptor,
        storedPayload.descriptorHash
      );
      ticket = {
        version: 2,
        kind: "host-command-v0",
        ticketId: storedPayload.ticketId,
        expiresAt: storedPayload.expiresAt,
        toolName: `host.command.${storedPayload.descriptor.resolverId}`,
        inputHash: storedPayload.inputHash,
        descriptorHash: storedPayload.descriptorHash,
        argvHash: storedPayload.descriptor.argvHash,
        resolverId: storedPayload.descriptor.resolverId,
        hostIdHash: reconstructedEnvelope.hostIdHash,
        executableSha256: storedPayload.descriptor.executableSha256,
        boundFileHashes: reconstructedEnvelope.boundFileHashes,
        credentialRefHashes: Object.entries(storedPayload.credentialRefs)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([slot, ref]) => sha256({ slot: slot.trim().toLowerCase(), ref })),
        timeoutMs: storedPayload.descriptor.timeoutMs,
        outputLimitBytes: storedPayload.descriptor.outputLimitBytes,
        payloadId: payload.id,
        claimSecretHash: hashClaimSecret(storedPayload.claimSecret),
        attemptReceiptId: storedPayload.attemptReceiptId,
        attemptReceiptHash: storedPayload.attemptReceiptHash,
        finalReceiptId: storedPayload.finalReceiptId,
        approvalId: storedPayload.approvalId,
        invocationId: storedPayload.invocationId
      };
    }
    const receiptId = storedPayload.requestReceiptId ?? retryReceipts[0]?.id ?? persistedApproval?.requestReceiptId;
    const requestedAt = storedPayload.requestedAt ?? persistedApproval?.requestedAt;
    if (!receiptId || !requestedAt || payload.resourceId !== ticket.ticketId || payload.id !== ticket.payloadId) {
      throw new Error("Host command ticket issuance retry evidence is incomplete or ambiguous.");
    }
    const expectedRequestHash = sha256({
      ticketId: ticket.ticketId,
      workspaceId: storedPayload.scope.workspaceId,
      projectId: storedPayload.scope.projectId,
      actorId: storedPayload.scope.actorId,
      inputHash: storedPayload.inputHash,
      descriptorHash: storedPayload.descriptorHash
    });
    const publicView = publicHostCommandTicket(ticket);
    const expectedReceiptInputHash = sha256({
      ticketId: ticket.ticketId,
      inputHash: storedPayload.inputHash,
      descriptorHash: storedPayload.descriptorHash,
      attemptReceiptId: ticket.attemptReceiptId
    });
    const receipt = retryReceipts[0] ?? createReceipt({
      id: receiptId,
      workspaceId: storedPayload.scope.workspaceId,
      projectId: storedPayload.scope.projectId,
      actorId: storedPayload.scope.actorId,
      sessionId: storedPayload.scope.sessionId,
      toolName: "hub_issue_host_execution_ticket",
      riskLevel: storedPayload.descriptor.riskLevel,
      status: "planned",
      idempotencyKey: issuanceIdempotencyKey,
      outputHash: sha256(publicView),
      requestHash: expectedRequestHash,
      input: {
        ticketId: ticket.ticketId,
        inputHash: storedPayload.inputHash,
        descriptorHash: storedPayload.descriptorHash,
        attemptReceiptId: ticket.attemptReceiptId
      },
      metadata: {
        hostCommand: true,
        ticketKind: ticket.kind,
        ticketId: ticket.ticketId,
        hostCommandPayloadId: payload.id,
        expiresAt: ticket.expiresAt,
        resolverId: ticket.resolverId,
        hostIdHash: ticket.hostIdHash,
        argvHash: ticket.argvHash,
        executableSha256: ticket.executableSha256,
        boundFileHashes: ticket.boundFileHashes,
        credentialCount: ticket.credentialRefHashes.length,
        toolInvocationAttemptId: ticket.attemptReceiptId,
        toolInvocationAttemptHash: ticket.attemptReceiptHash
      }
    });
    const approval: ApprovalRequest = persistedApproval ?? {
      id: ticket.ticketId,
      workspaceId: storedPayload.scope.workspaceId,
      projectId: storedPayload.scope.projectId,
      actorId: storedPayload.scope.actorId,
      surface: storedPayload.scope.surface,
      sessionId: storedPayload.scope.sessionId,
      runId: storedPayload.scope.runId,
      toolName: ticket.toolName,
      reason: "Authorized governed host command awaiting an internal pre-spawn claim.",
      riskLevel: storedPayload.descriptor.riskLevel,
      status: "pending",
      requestHash: expectedRequestHash,
      inputHash: storedPayload.inputHash,
      reusable: false,
      metadata: { [HOST_EXECUTION_TICKET_METADATA_KEY]: ticket },
      requestedAt,
      expiresAt: ticket.expiresAt,
      requestReceiptId: receipt.id
    };
    const requestedAtMs = Date.parse(approval.requestedAt);
    const expiresAtMs = Date.parse(ticket.expiresAt);
    const retryAtMs = Date.parse(input.now ?? new Date().toISOString());
    const expectedTtlMs = boundedHostCommandTtlMs(input.ttlMs);
    const retryBindingFailures: string[] = [];
    const recordBindingFailure = (label: string, failed: boolean): void => {
      if (failed) retryBindingFailures.push(label);
    };
    recordBindingFailure("approval",
      approval.id !== ticket.ticketId || approval.status !== "pending" ||
      !exactHostCommandScope(approval, input.scope) ||
      approval.toolName !== `host.command.${input.descriptor.resolverId}` ||
      approval.riskLevel !== input.descriptor.riskLevel || approval.requestReceiptId !== receipt.id ||
      approval.requestHash !== expectedRequestHash || approval.inputHash !== input.inputHash ||
      approval.expiresAt !== ticket.expiresAt || approval.consumedAt !== undefined ||
      approval.consumedReceiptId !== undefined || approval.consumptionReservationId !== undefined
    );
    recordBindingFailure("lifetime",
      !Number.isFinite(requestedAtMs) || !Number.isFinite(expiresAtMs) || !Number.isFinite(retryAtMs) ||
      expiresAtMs - requestedAtMs !== expectedTtlMs || expiresAtMs <= retryAtMs
    );
    recordBindingFailure("ticket",
      ticket.approvalId !== input.approvalId || ticket.finalReceiptId !== input.finalReceiptId ||
      ticket.invocationId !== input.invocationId || ticket.inputHash !== input.inputHash ||
      ticket.descriptorHash !== input.descriptorHash || ticket.argvHash !== input.descriptor.argvHash ||
      ticket.resolverId !== input.descriptor.resolverId || ticket.hostIdHash !== safeEnvelope.hostIdHash ||
      ticket.executableSha256 !== input.descriptor.executableSha256 ||
      stableJson(ticket.boundFileHashes) !== stableJson(safeEnvelope.boundFileHashes) ||
      stableJson(ticket.credentialRefHashes) !== stableJson(credentialRefHashes) ||
      ticket.timeoutMs !== input.descriptor.timeoutMs || ticket.outputLimitBytes !== input.descriptor.outputLimitBytes ||
      ticket.attemptReceiptId !== input.attemptReceipt.id || ticket.attemptReceiptHash !== input.attemptReceipt.receiptHash
    );
    recordBindingFailure("receipt-kind",
      receipt.id !== receiptId || receipt.toolName !== "hub_issue_host_execution_ticket" ||
      receipt.riskLevel !== input.descriptor.riskLevel || receipt.status !== "planned" ||
      receipt.inputHash !== expectedReceiptInputHash
    );
    recordBindingFailure("receipt-request", receipt.requestHash !== expectedRequestHash);
    recordBindingFailure("receipt-output", receipt.outputHash !== sha256(publicView));
    recordBindingFailure("receipt-idempotency", receipt.idempotencyKey !== issuanceIdempotencyKey);
    recordBindingFailure("receipt",
      receipt.metadata?.hostCommand !== true || receipt.metadata.ticketId !== ticket.ticketId ||
      receipt.metadata.hostCommandPayloadId !== ticket.payloadId ||
      receipt.metadata.ticketKind !== ticket.kind || receipt.metadata.expiresAt !== ticket.expiresAt ||
      receipt.metadata.resolverId !== ticket.resolverId || receipt.metadata.hostIdHash !== ticket.hostIdHash ||
      receipt.metadata.argvHash !== ticket.argvHash || receipt.metadata.executableSha256 !== ticket.executableSha256 ||
      stableJson(receipt.metadata.boundFileHashes) !== stableJson(ticket.boundFileHashes) ||
      receipt.metadata.credentialCount !== ticket.credentialRefHashes.length ||
      receipt.metadata.toolInvocationAttemptId !== input.attemptReceipt.id ||
      receipt.metadata.toolInvocationAttemptHash !== input.attemptReceipt.receiptHash
    );
    recordBindingFailure("payload",
      payload.workspaceId !== input.scope.workspaceId || payload.projectId !== input.scope.projectId ||
      payload.sensitivity !== "secret" || payload.expiresAt !== ticket.expiresAt ||
      payload.aad.ticketId !== ticket.ticketId || payload.aad.actorId !== input.scope.actorId ||
      payload.aad.toolName !== ticket.toolName || payload.aad.inputHash !== input.inputHash ||
      payload.aad.descriptorHash !== input.descriptorHash || payload.aad.invocationId !== input.invocationId ||
      payload.aad.approvalId !== input.approvalId
    );
    recordBindingFailure("payload-audit",
      (storedPayload.requestedAt !== undefined && storedPayload.requestedAt !== approval.requestedAt) ||
      (storedPayload.requestReceiptId !== undefined && storedPayload.requestReceiptId !== receipt.id) ||
      (storedPayload.attemptReceiptId !== undefined && storedPayload.attemptReceiptId !== input.attemptReceipt.id) ||
      (storedPayload.attemptReceiptHash !== undefined && storedPayload.attemptReceiptHash !== input.attemptReceipt.receiptHash) ||
      (storedPayload.finalReceiptId !== undefined && storedPayload.finalReceiptId !== input.finalReceiptId)
    );
    if (retryBindingFailures.length > 0) {
      throw new Error(`Host command ticket issuance retry evidence is bound to a different invocation (${retryBindingFailures.join(", ")}).`);
    }
    if (
      storedPayload.expiresAt !== ticket.expiresAt || stableJson(storedPayload.scope) !== stableJson(input.scope) ||
      storedPayload.invocationId !== input.invocationId || storedPayload.approvalId !== input.approvalId ||
      storedPayload.inputHash !== input.inputHash || storedPayload.descriptorHash !== input.descriptorHash ||
      stableJson(storedPayload.descriptor) !== stableJson(input.descriptor) ||
      stableJson(storedPayload.credentialRefs) !== stableJson(input.credentialRefs) ||
      hashClaimSecret(storedPayload.claimSecret) !== ticket.claimSecretHash ||
      payload.contentHash !== sha256(stableJson(storedPayload))
    ) {
      throw new Error("Host command ticket issuance retry payload binding is invalid.");
    }
    if (input.store.capabilities.backendKind === "supabase") {
      const keyRecord = input.store.snapshot().keyRecords.find((key) => key.id === payload.keyId);
      if (!keyRecord) throw new Error("Host command ticket issuance retry has no bound encryption key.");
      input.store.appendKeyRecord(keyRecord);
      input.store.appendEncryptedPayload(payload);
      const replayedReceipt = input.store.appendReceipt(receipt);
      const replayedApproval = input.store.appendApproval(approval);
      if (
        replayedReceipt.id !== receipt.id || replayedReceipt.requestHash !== receipt.requestHash ||
        replayedReceipt.outputHash !== receipt.outputHash || replayedReceipt.idempotencyKey !== receipt.idempotencyKey ||
        replayedApproval.id !== approval.id || replayedApproval.requestHash !== approval.requestHash
      ) {
        throw new Error("Host command ticket issuance retry diverged from its immutable evidence.");
      }
      return { ticket: publicView, receipt: replayedReceipt };
    }
    return { ticket: publicView, receipt };
  }
  const now = new Date(input.now ?? new Date().toISOString());
  const expiresAt = new Date(now.getTime() + boundedHostCommandTtlMs(input.ttlMs)).toISOString();
  const ticketId = randomUUID();
  const receiptId = randomUUID();
  const claimSecret = randomBytes(32).toString("base64url");
  const keyRecord = resolveOrCreateWorkspaceKey(input.store, { workspaceId: input.scope.workspaceId });
  const payloadPlaintext: StoredHostCommandExecutionPayloadV0 = {
    version: 0,
    ticketId,
    expiresAt,
    requestedAt: now.toISOString(),
    requestReceiptId: receiptId,
    scope: input.scope,
    invocationId: input.invocationId,
    approvalId: input.approvalId,
    inputHash: input.inputHash,
    descriptorHash: input.descriptorHash,
    attemptReceiptId: input.attemptReceipt.id,
    attemptReceiptHash: input.attemptReceipt.receiptHash,
    finalReceiptId: input.finalReceiptId,
    descriptor: input.descriptor,
    credentialRefs: input.credentialRefs,
    claimSecret
  };
  const payload = encryptPayload({
    workspaceId: input.scope.workspaceId,
    projectId: input.scope.projectId,
    resourceType: HOST_COMMAND_TICKET_RESOURCE_TYPE,
    resourceId: ticketId,
    sensitivity: "secret",
    plaintext: stableJson(payloadPlaintext),
    aad: {
      ticketId,
      actorId: input.scope.actorId,
      toolName: `host.command.${input.descriptor.resolverId}`,
      inputHash: input.inputHash,
      descriptorHash: input.descriptorHash,
      invocationId: input.invocationId,
      approvalId: input.approvalId
    },
    expiresAt,
    keyRecord
  });
  input.store.appendEncryptedPayload(payload);
  const ticket: StoredHostCommandExecutionTicketV2 = {
    version: 2,
    kind: "host-command-v0",
    ticketId,
    expiresAt,
    toolName: `host.command.${input.descriptor.resolverId}`,
    inputHash: input.inputHash,
    descriptorHash: input.descriptorHash,
    argvHash: input.descriptor.argvHash,
    resolverId: input.descriptor.resolverId,
    hostIdHash: safeEnvelope.hostIdHash,
    executableSha256: input.descriptor.executableSha256,
    boundFileHashes: safeEnvelope.boundFileHashes,
    credentialRefHashes,
    timeoutMs: input.descriptor.timeoutMs,
    outputLimitBytes: input.descriptor.outputLimitBytes,
    payloadId: payload.id,
    claimSecretHash: hashClaimSecret(claimSecret),
    attemptReceiptId: input.attemptReceipt.id,
    attemptReceiptHash: input.attemptReceipt.receiptHash,
    finalReceiptId: input.finalReceiptId,
    approvalId: input.approvalId,
    invocationId: input.invocationId
  };
  const requestHash = sha256({
    ticketId,
    workspaceId: input.scope.workspaceId,
    projectId: input.scope.projectId,
    actorId: input.scope.actorId,
    inputHash: input.inputHash,
    descriptorHash: input.descriptorHash
  });
  const approval: ApprovalRequest = {
    id: ticketId,
    workspaceId: input.scope.workspaceId,
    projectId: input.scope.projectId,
    actorId: input.scope.actorId,
    surface: input.scope.surface,
    sessionId: input.scope.sessionId,
    runId: input.scope.runId,
    toolName: ticket.toolName,
    reason: "Authorized governed host command awaiting an internal pre-spawn claim.",
    riskLevel: input.descriptor.riskLevel,
    status: "pending",
    requestHash,
    inputHash: input.inputHash,
    reusable: false,
    metadata: { [HOST_EXECUTION_TICKET_METADATA_KEY]: ticket },
    requestedAt: now.toISOString(),
    expiresAt,
    requestReceiptId: receiptId
  };
  const publicView = publicHostCommandTicket(ticket);
  const receipt = input.store.appendReceipt(createReceipt({
    id: receiptId,
    workspaceId: input.scope.workspaceId,
    projectId: input.scope.projectId,
    actorId: input.scope.actorId,
    sessionId: input.scope.sessionId,
    toolName: "hub_issue_host_execution_ticket",
    riskLevel: input.descriptor.riskLevel,
    status: "planned",
    idempotencyKey: issuanceIdempotencyKey,
    outputHash: sha256(publicView),
    requestHash,
    input: {
      ticketId,
      inputHash: input.inputHash,
      descriptorHash: input.descriptorHash,
      attemptReceiptId: input.attemptReceipt.id
    },
    metadata: {
      hostCommand: true,
      ticketKind: ticket.kind,
      ticketId,
      hostCommandPayloadId: payload.id,
      expiresAt,
      resolverId: ticket.resolverId,
      hostIdHash: ticket.hostIdHash,
      argvHash: ticket.argvHash,
      executableSha256: ticket.executableSha256,
      boundFileHashes: ticket.boundFileHashes,
      credentialCount: ticket.credentialRefHashes.length,
      toolInvocationAttemptId: input.attemptReceipt.id,
      toolInvocationAttemptHash: input.attemptReceipt.receiptHash
    }
  }));
  input.store.appendApproval(approval);
  return { ticket: publicView, receipt };
}

function hostCommandTicketReceipt(input: {
  store: HubStore;
  scope: HostCommandScopeV0;
  ticketId: UUID;
  toolName: "hub_claim_host_execution_ticket" | "hub_invoke_host_command";
  status: "blocked" | "executed" | "failed";
  code: string;
  ticket?: StoredHostCommandExecutionTicketV2;
  receiptId?: UUID;
  approvalId?: UUID;
  metadata?: Record<string, unknown>;
}): ToolCallReceipt {
  return input.store.appendReceipt(createReceipt({
    ...(input.receiptId ? { id: input.receiptId } : {}),
    workspaceId: input.scope.workspaceId,
    projectId: input.scope.projectId,
    actorId: input.scope.actorId,
    sessionId: input.scope.sessionId,
    toolName: input.toolName,
    riskLevel: "write",
    status: input.status,
    ...(input.approvalId ? { approvalId: input.approvalId } : {}),
    outputHash: sha256({ ticketId: input.ticketId, code: input.code }),
    input: {
      ticketId: input.ticketId,
      inputHash: input.ticket?.inputHash,
      descriptorHash: input.ticket?.descriptorHash
    },
    metadata: {
      hostCommand: true,
      ticketKind: "host-command-v0",
      ticketId: input.ticketId,
      outcomeCode: input.code,
      hostIdHash: input.ticket?.hostIdHash,
      descriptorHash: input.ticket?.descriptorHash,
      ...input.metadata
    }
  }));
}

export function showHostCommandExecutionTicket(input: {
  store: HubStore;
  scope: HostCommandScopeV0;
  ticketId: UUID;
  now?: string;
}): HostCommandExecutionTicketViewV0 {
  const approval = input.store.snapshot().approvals.find((item) => item.id === input.ticketId);
  if (!approval) return { status: "unknown", reason: "Host command ticket not found." };
  if (!exactHostCommandScope(approval, input.scope)) {
    return { status: "scope_mismatch", reason: "Host command ticket scope does not match the caller." };
  }
  const ticket = storedHostCommandTicket(approval);
  if (!ticket) return { status: "unknown", reason: "Record is not a host command ticket." };
  const publicView = publicHostCommandTicket(ticket);
  if (approval.status !== "pending") {
    return { status: "cancelled", reason: `Host command ticket is ${approval.status}.`, ticket: publicView };
  }
  const finalReceipt = input.store.snapshot().receipts.find((receipt) => receipt.id === ticket.finalReceiptId);
  if (finalReceipt) {
    return { status: "consumed", reason: "Host command ticket has been finalized.", ticket: publicView, consumedReceiptId: finalReceipt.id };
  }
  if (approval.consumedAt || approval.consumedReceiptId || approval.consumptionReservationId) {
    return { status: "claimed_ambiguous", reason: "Host command ticket was claimed; execution outcome is ambiguous until internal finalization.", ticket: publicView };
  }
  if (Date.parse(ticket.expiresAt) <= Date.parse(input.now ?? new Date().toISOString())) {
    return { status: "expired", reason: "Host command ticket has expired.", ticket: publicView };
  }
  return { status: "pending", reason: "Host command ticket is ready for an internal pre-spawn claim.", ticket: publicView };
}

function parseHostCommandPayload(input: {
  store: HubStore;
  approval: ApprovalRequest;
  ticket: StoredHostCommandExecutionTicketV2;
}): StoredHostCommandExecutionPayloadV0 {
  const payload = input.store.snapshot().encryptedPayloads.find((item) => item.id === input.ticket.payloadId);
  if (!payload || payload.resourceType !== HOST_COMMAND_TICKET_RESOURCE_TYPE || payload.resourceId !== input.ticket.ticketId) {
    throw new Error("Host command ticket encrypted payload is unavailable.");
  }
  const record = parseHostCommandIssuancePayload(input.store, payload);
  if (record.ticketId !== input.ticket.ticketId || record.descriptorHash !== input.ticket.descriptorHash || record.inputHash !== input.ticket.inputHash) {
    throw new Error("Host command ticket encrypted payload binding is invalid.");
  }
  return record;
}

function parseHostCommandIssuancePayload(
  store: HubStore,
  payload: EncryptedPayload
): StoredHostCommandExecutionPayloadV0 {
  if (payload.resourceType !== HOST_COMMAND_TICKET_RESOURCE_TYPE || payload.sensitivity !== "secret") {
    throw new Error("Host command ticket encrypted payload is unavailable.");
  }
  const key = resolveActiveKey(store.snapshot(), {
    // The payload carries the encrypted artifact's canonical persistence scope. A Supabase
    // upsert may alias-mutate the optimistic approval to database UUIDs while the payload/key
    // objects retain their caller-facing ids; resolving through the approval would then reject
    // the same exact key on a settled same-store retry.
    workspaceId: payload.workspaceId,
    projectId: payload.projectId,
    keyId: payload.keyId
  });
  const plaintext = decryptPayload(payload, key);
  if (payload.contentHash !== sha256(plaintext)) {
    throw new Error("Host command ticket encrypted payload binding is invalid.");
  }
  const parsed = JSON.parse(plaintext) as unknown;
  const record = recordValue(parsed);
  const scope = recordValue(record?.scope);
  if (
    !record || record.version !== 0 || typeof record.ticketId !== "string" || record.ticketId !== payload.resourceId ||
    typeof record.expiresAt !== "string" || payload.expiresAt !== record.expiresAt || !scope ||
    typeof scope.workspaceId !== "string" || scope.workspaceId !== payload.workspaceId ||
    scope.projectId !== payload.projectId || typeof scope.actorId !== "string" ||
    typeof record.invocationId !== "string" || typeof record.approvalId !== "string" ||
    typeof record.inputHash !== "string" || typeof record.descriptorHash !== "string" ||
    !recordValue(record.descriptor) || !recordValue(record.credentialRefs) || typeof record.claimSecret !== "string" ||
    payload.aad.ticketId !== record.ticketId || payload.aad.actorId !== scope.actorId ||
    payload.aad.inputHash !== record.inputHash || payload.aad.descriptorHash !== record.descriptorHash ||
    payload.aad.invocationId !== record.invocationId || payload.aad.approvalId !== record.approvalId
  ) {
    throw new Error("Host command ticket encrypted payload binding is invalid.");
  }
  return record as unknown as StoredHostCommandExecutionPayloadV0;
}

function parsedHostCommandExecutionResult(value: unknown): HostCommandExecutionResultV0 | undefined {
  const result = recordValue(value);
  if (
    !result || typeof result.durationMs !== "number" || !Number.isFinite(result.durationMs) || result.durationMs < 0 ||
    (result.exitCode !== undefined && typeof result.exitCode !== "number") ||
    (result.signal !== undefined && typeof result.signal !== "string") ||
    (result.stdout !== undefined && typeof result.stdout !== "string") ||
    (result.stderr !== undefined && typeof result.stderr !== "string") ||
    (result.error !== undefined && typeof result.error !== "string") ||
    (result.truncated !== undefined && result.truncated !== true)
  ) return undefined;
  return result as unknown as HostCommandExecutionResultV0;
}

function parseBoundHostCommandResultPayload(input: {
  store: HubStore;
  scope: HostCommandScopeV0;
  ticket: StoredHostCommandExecutionTicketV2;
  payload: EncryptedPayload;
  readableAt?: string;
}): StoredHostCommandExecutionResultPayloadV0 {
  const { payload, scope, ticket } = input;
  if (
    payload.resourceType !== HOST_COMMAND_RESULT_RESOURCE_TYPE ||
    payload.resourceId !== ticket.finalReceiptId ||
    payload.workspaceId !== scope.workspaceId ||
    payload.projectId !== scope.projectId ||
    payload.sensitivity !== "secret" ||
    payload.aad.receiptId !== ticket.finalReceiptId ||
    payload.aad.approvalId !== ticket.approvalId ||
    payload.aad.descriptorHash !== ticket.descriptorHash ||
    payload.aad.resolverId !== ticket.resolverId ||
    typeof payload.aad.resultHash !== "string"
  ) {
    throw new Error(`Host command ticket ${ticket.ticketId} result payload binding is invalid.`);
  }
  if (input.readableAt !== undefined) {
    const readableAt = Date.parse(input.readableAt);
    const expiresAt = typeof payload.expiresAt === "string" ? Date.parse(payload.expiresAt) : Number.NaN;
    if (!Number.isFinite(readableAt) || !Number.isFinite(expiresAt) || expiresAt <= readableAt) {
      throw new Error(`Host command ticket ${ticket.ticketId} result payload is expired or unavailable.`);
    }
  }
  const key = resolveActiveKey(input.store.snapshot(), {
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    keyId: payload.keyId
  });
  const plaintext = decryptPayload(payload, key);
  if (payload.contentHash !== sha256(plaintext)) {
    throw new Error(`Host command ticket ${ticket.ticketId} result payload integrity check failed.`);
  }
  const parsed = recordValue(JSON.parse(plaintext) as unknown);
  const result = parsedHostCommandExecutionResult(parsed?.result);
  if (
    !parsed || parsed.version !== 0 || parsed.receiptId !== ticket.finalReceiptId ||
    parsed.approvalId !== ticket.approvalId || parsed.descriptorHash !== ticket.descriptorHash ||
    parsed.resolverId !== ticket.resolverId || parsed.resultHash !== payload.aad.resultHash || !result
  ) {
    throw new Error(`Host command ticket ${ticket.ticketId} result payload integrity check failed.`);
  }
  return { ...parsed, result } as unknown as StoredHostCommandExecutionResultPayloadV0;
}

export function readCompletedHostCommandExecutionResultV0(input: {
  store: HubStore;
  scope: HostCommandScopeV0;
  approvalId: UUID;
  receiptId: UUID;
  descriptorHash: string;
  resolverId: HostCommandResolverId;
  now?: string;
}): HostCommandExecutionResultV0 | undefined {
  try {
    const checkedAt = Date.parse(input.now ?? new Date().toISOString());
    if (!Number.isFinite(checkedAt)) return undefined;
    const approval = input.store.snapshot().approvals.find((candidate) => candidate.id === input.approvalId);
    const receipt = input.store.snapshot().receipts.find((candidate) => candidate.id === input.receiptId);
    if (
      !approval || !exactHostCommandScope(approval, input.scope) || approval.consumedReceiptId !== input.receiptId ||
      !receipt || (receipt.status !== "executed" && receipt.status !== "failed") || receipt.approvalId !== input.approvalId ||
      receipt.workspaceId !== input.scope.workspaceId || receipt.projectId !== input.scope.projectId ||
      receipt.actorId !== input.scope.actorId || receipt.sessionId !== input.scope.sessionId ||
      receipt.metadata?.hostCommand !== true || receipt.metadata.descriptorHash !== input.descriptorHash ||
      receipt.metadata.resolverId !== input.resolverId
    ) return undefined;
    const payloadId = receipt.metadata.hostCommandResultPayloadId;
    const payload = typeof payloadId === "string"
      ? input.store.snapshot().encryptedPayloads.find((candidate) => candidate.id === payloadId)
      : undefined;
    if (
      !payload || payload.resourceType !== HOST_COMMAND_RESULT_RESOURCE_TYPE || payload.resourceId !== input.receiptId ||
      payload.workspaceId !== input.scope.workspaceId || payload.projectId !== input.scope.projectId ||
      payload.sensitivity !== "secret" || typeof payload.expiresAt !== "string" ||
      !Number.isFinite(Date.parse(payload.expiresAt)) || Date.parse(payload.expiresAt) <= checkedAt ||
      payload.aad.receiptId !== input.receiptId || payload.aad.approvalId !== input.approvalId ||
      payload.aad.descriptorHash !== input.descriptorHash || payload.aad.resolverId !== input.resolverId ||
      payload.aad.resultHash !== receipt.metadata.hostCommandResultHash
    ) return undefined;
    const key = resolveActiveKey(input.store.snapshot(), {
      workspaceId: input.scope.workspaceId,
      projectId: input.scope.projectId,
      keyId: payload.keyId
    });
    const plaintext = decryptPayload(payload, key);
    if (payload.contentHash !== sha256(plaintext)) return undefined;
    const parsed = recordValue(JSON.parse(plaintext) as unknown);
    if (
      !parsed || parsed.version !== 0 || parsed.receiptId !== input.receiptId ||
      parsed.approvalId !== input.approvalId || parsed.descriptorHash !== input.descriptorHash ||
      parsed.resolverId !== input.resolverId || parsed.resultHash !== receipt.metadata.hostCommandResultHash
    ) return undefined;
    return parsedHostCommandExecutionResult(parsed.result);
  } catch {
    return undefined;
  }
}

function isValidDbCostSnapshotResult(input: {
  store: HubStore;
  approval: ApprovalRequest;
  ticket: StoredHostCommandExecutionTicketV2;
  result: HostCommandExecutionResultV0;
}): boolean {
  let payload: StoredHostCommandExecutionPayloadV0;
  try {
    payload = parseHostCommandPayload(input);
  } catch {
    return false;
  }
  if (payload.descriptor.resolverId !== "db-cost-snapshot-v1") return false;
  const statementId = payload.descriptor.inspection.statementId;
  if (typeof statementId !== "string") return false;
  const statement = DB_COST_SNAPSHOT_STATEMENTS[statementId as keyof typeof DB_COST_SNAPSHOT_STATEMENTS];
  if (!statement || statement.id !== statementId) return false;
  if (typeof input.result.stdout !== "string" || Buffer.byteLength(input.result.stdout, "utf8") >= input.ticket.outputLimitBytes) {
    return false;
  }
  if (input.result.stderr !== undefined && input.result.stderr !== "") return false;

  let rows: unknown;
  try {
    rows = JSON.parse(input.result.stdout) as unknown;
  } catch {
    return false;
  }
  if (!Array.isArray(rows) || rows.length > statement.maxRows) return false;
  const expectedColumns: ReadonlySet<string> = new Set(statement.resultSchema);
  return rows.every((row) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return false;
    const keys = Object.keys(row);
    return keys.length === expectedColumns.size && keys.every((key) => expectedColumns.has(key));
  });
}

export async function claimHostCommandExecutionTicket(input: {
  store: HubStore;
  scope: HostCommandScopeV0;
  ticketId: UUID;
  invocationId: UUID;
  approvalId: UUID;
  hostId: string;
  inputHash: string;
  descriptorHash: string;
  argvHash: string;
  executableSha256: string;
  boundFileHashes: string[];
  credentialRefHashes: string[];
  timeoutMs: number;
  now?: string;
}): Promise<ClaimHostCommandExecutionTicketResultV0> {
  const approval = input.store.snapshot().approvals.find((item) => item.id === input.ticketId);
  const ticket = approval ? storedHostCommandTicket(approval) : undefined;
  const reject = (code: string, reason: string): ClaimHostCommandExecutionTicketResultV0 => ({
    status: "rejected",
    reason,
    ticket: ticket && publicHostCommandTicket(ticket),
    receipt: hostCommandTicketReceipt({
      store: input.store,
      scope: input.scope,
      ticketId: input.ticketId,
      toolName: "hub_claim_host_execution_ticket",
      status: "blocked",
      code,
      ticket
    })
  });
  const terminalReject = (
    code: string,
    reason: string,
    consumeOriginalApproval: boolean
  ): ClaimHostCommandExecutionTicketResultV0 => {
    if (!ticket) return reject(code, reason);
    const receipt = hostCommandTicketReceipt({
      store: input.store,
      scope: input.scope,
      ticketId: input.ticketId,
      toolName: "hub_invoke_host_command",
      status: "failed",
      code,
      ticket,
      receiptId: ticket.finalReceiptId,
      ...(consumeOriginalApproval ? { approvalId: ticket.approvalId } : {}),
      metadata: {
        preSpawnFailure: true,
        toolInvocationAttemptId: ticket.attemptReceiptId,
        toolInvocationAttemptHash: ticket.attemptReceiptHash,
        invocationId: ticket.invocationId,
        approvalId: ticket.approvalId
      }
    });
    if (!input.store.consumeApproval(ticket.ticketId, receipt.id)) {
      throw new Error(`Host command ticket ${ticket.ticketId} could not be terminally failed.`);
    }
    if (consumeOriginalApproval && !input.store.consumeApproval(ticket.approvalId, receipt.id)) {
      throw new Error(`Approval ${ticket.approvalId} could not be terminally failed with host command ticket ${ticket.ticketId}.`);
    }
    return {
      status: "rejected",
      reason,
      ticket: publicHostCommandTicket(ticket),
      receipt
    };
  };
  if (!approval || !ticket) return reject("unknown", "Host command ticket not found.");
  if (!exactHostCommandScope(approval, input.scope)) return reject("scope_mismatch", "Host command ticket scope does not match the caller.");
  if (approval.status !== "pending") return reject("cancelled", "Host command ticket is not pending.");
  if (approval.consumedAt || approval.consumedReceiptId || approval.consumptionReservationId) {
    return reject("already_claimed", "Host command ticket has already been claimed.");
  }
  if (Date.parse(ticket.expiresAt) <= Date.parse(input.now ?? new Date().toISOString())) {
    return reject("expired", "Host command ticket has expired.");
  }
  const originalApproval = input.store.snapshot().approvals.find((item) => item.id === ticket.approvalId);
  if (!originalApproval || originalApproval.status !== "approved" ||
      !exactHostCommandScope(originalApproval, input.scope) ||
      originalApproval.toolName !== ticket.toolName ||
      originalApproval.inputHash !== ticket.inputHash ||
      originalApproval.consumedAt || originalApproval.consumedReceiptId || originalApproval.consumptionReservationId) {
    return reject("approval_invalid", "Host command approval is unavailable, changed, or already consumed.");
  }
  const exactArrays = (left: string[], right: string[]): boolean =>
    left.length === right.length && left.every((value, index) => value === right[index]);
  const hashMatches = ticket.invocationId === input.invocationId &&
    ticket.approvalId === input.approvalId &&
    ticket.hostIdHash === sha256(input.hostId) &&
    ticket.inputHash === input.inputHash &&
    ticket.descriptorHash === input.descriptorHash &&
    ticket.argvHash === input.argvHash &&
    ticket.executableSha256 === input.executableSha256 &&
    exactArrays(ticket.boundFileHashes, input.boundFileHashes) &&
    exactArrays(ticket.credentialRefHashes, input.credentialRefHashes) &&
    ticket.timeoutMs === input.timeoutMs;
  if (!hashMatches) return reject("execution_scope_drift", "Host command ticket execution scope changed before claim.");
  const reserved = await reserveApprovalConsumption(input.store, ticket.ticketId, ticket.finalReceiptId);
  if (!reserved) return reject("already_claimed", "Host command ticket claim lost the atomic reservation race.");
  const reservedOriginalApproval = await reserveApprovalConsumption(
    input.store,
    ticket.approvalId,
    ticket.finalReceiptId
  );
  if (!reservedOriginalApproval) {
    return terminalReject(
      "approval_claim_race",
      "Host command ticket claim lost the original approval reservation race.",
      false
    );
  }
  let payload: StoredHostCommandExecutionPayloadV0;
  try {
    payload = parseHostCommandPayload({ store: input.store, approval, ticket });
  } catch {
    return terminalReject(
      "claimed_payload_unavailable",
      "Host command ticket was claimed but its sealed payload could not be recovered.",
      true
    );
  }
  if (!exactHostCommandScope({ ...approval, ...payload.scope }, input.scope) ||
      payload.invocationId !== ticket.invocationId ||
      payload.approvalId !== ticket.approvalId ||
      payload.expiresAt !== ticket.expiresAt ||
      payload.descriptorHash !== ticket.descriptorHash ||
      payload.inputHash !== ticket.inputHash ||
      sha256(payload.descriptor) !== ticket.descriptorHash ||
      payload.descriptor.argvHash !== ticket.argvHash ||
      !secretHashMatches(payload.claimSecret, ticket.claimSecretHash)) {
    return terminalReject(
      "claimed_payload_mismatch",
      "Host command ticket was claimed but its sealed payload binding is invalid.",
      true
    );
  }
  const receipt = hostCommandTicketReceipt({
    store: input.store,
    scope: input.scope,
    ticketId: input.ticketId,
    toolName: "hub_claim_host_execution_ticket",
    status: "executed",
    code: "claimed",
    ticket
  });
  return {
    status: "claimed",
    reason: "Host command ticket claimed before spawn.",
    claim: {
      ticketId: ticket.ticketId,
      finalReceiptId: ticket.finalReceiptId,
      scope: payload.scope,
      descriptor: payload.descriptor,
      descriptorHash: payload.descriptorHash,
      credentialRefs: payload.credentialRefs,
      claimSecret: payload.claimSecret,
      expiresAt: payload.expiresAt
    },
    receipt
  };
}

function ticketRejection(input: {
  store: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  sessionId?: UUID;
  ticketId: UUID;
  code: string;
  reason: string;
  inputHash?: string;
}): ToolCallReceipt {
  return input.store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    sessionId: input.sessionId,
    toolName: "hub_ticket_finalize",
    riskLevel: "write",
    status: "blocked",
    outputHash: sha256({ ticketId: input.ticketId, code: input.code }),
    input: { ticketId: input.ticketId, inputHash: input.inputHash },
    metadata: { hostTransport: true, ticketId: input.ticketId, rejectionCode: input.code, reason: input.reason }
  }));
}

export function showHostExecutionTicket(input: {
  store: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  ticketId: UUID;
  sessionId?: UUID;
  now?: string;
}): HostExecutionTicketView {
  const approval = input.store.snapshot().approvals.find((item) => item.id === input.ticketId);
  if (!approval) return { status: "unknown", reason: "Host execution ticket not found." };
  if (approval.workspaceId !== input.workspaceId || (approval.projectId ?? undefined) !== (input.projectId ?? undefined) || approval.actorId !== input.actorId || (approval.sessionId && approval.sessionId !== input.sessionId)) {
    return { status: "scope_mismatch", reason: "Host execution ticket scope does not match the caller." };
  }
  const ticket = storedTicket(approval);
  if (!ticket) return { status: "unknown", reason: "Record is not a host execution ticket." };
  if (approval.status !== "pending") {
    return { status: "cancelled", reason: `Host execution ticket is ${approval.status}.`, ticket: publicTicket(ticket) };
  }
  const ownsFinalization = approvalOwnsTicketFinalization(approval, ticket);
  const finalReceipt = finalReceiptForTicket(input.store, ticket);
  if (ownsFinalization && !finalReceipt) {
    return { status: "pending", reason: "Host execution ticket finalization is reserved and can be resumed.", ticket: publicTicket(ticket) };
  }
  if (approval.consumedAt || approval.consumedReceiptId || approval.consumptionReservationId) {
    return { status: "consumed", reason: "Host execution ticket has already been consumed.", ticket: publicTicket(ticket), consumedReceiptId: approval.consumedReceiptId };
  }
  if (Date.parse(ticket.expiresAt) <= Date.parse(input.now ?? new Date().toISOString())) {
    return { status: "expired", reason: "Host execution ticket has expired.", ticket: publicTicket(ticket) };
  }
  return { status: "pending", reason: "Host execution ticket is ready for finalization.", ticket: publicTicket(ticket) };
}

export interface FinalizeHostExecutionResult {
  status: "finalized" | "rejected";
  reason: string;
  receipt: ToolCallReceipt;
  ticket?: HostExecutionTicket;
}

export async function finalizeHostExecution(input: {
  store: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  sessionId?: UUID;
  ticketId: UUID;
  inputHash?: string;
  output?: unknown;
  error?: string;
  durationMs: number;
  now?: string;
}): Promise<FinalizeHostExecutionResult> {
  const approval = input.store.snapshot().approvals.find((item) => item.id === input.ticketId);
  if (approval && storedHostCommandTicket(approval)) {
    const reason = "Host command tickets require secret-bound internal finalization.";
    return {
      status: "rejected",
      reason,
      receipt: ticketRejection({ ...input, code: "host_command_ticket_requires_internal_claim", reason })
    };
  }
  const stored = approval ? storedTicket(approval) : undefined;
  const existingFinalReceipt = stored ? finalReceiptForTicket(input.store, stored) : undefined;
  const originalApproval = stored?.originalApprovalId
    ? input.store.snapshot().approvals.find((item) => item.id === stored.originalApprovalId)
    : undefined;
  const reconciliationNeeded = Boolean(
    approval?.status === "pending" &&
    stored &&
    approvalOwnsTicketFinalization(approval, stored) &&
    (
      !existingFinalReceipt ||
      approval.consumedReceiptId !== stored.finalReceiptId ||
      (stored.originalApprovalId && originalApproval?.consumedReceiptId !== stored.finalReceiptId)
    )
  );
  const view = showHostExecutionTicket(input);
  if ((view.status !== "pending" && !reconciliationNeeded) || !view.ticket || !approval || !stored) {
    const receipt = ticketRejection({ ...input, code: view.status, reason: view.reason });
    return { status: "rejected", reason: view.reason, receipt, ticket: view.ticket };
  }
  if (input.inputHash !== undefined && input.inputHash !== view.ticket.inputHash) {
    const reason = "Host execution ticket inputHash does not match the authorized invocation.";
    return { status: "rejected", reason, ticket: view.ticket, receipt: ticketRejection({ ...input, code: "input_hash_mismatch", reason }) };
  }
  if (!Number.isFinite(input.durationMs) || input.durationMs < 0) {
    const reason = "durationMs must be a finite non-negative number.";
    return { status: "rejected", reason, ticket: view.ticket, receipt: ticketRejection({ ...input, code: "invalid_duration", reason }) };
  }
  if (!approvalOwnsTicketFinalization(approval, stored)) {
    const reserved = await reserveApprovalConsumption(input.store, input.ticketId, stored.finalReceiptId);
    if (!reserved) {
      const reason = "Host execution ticket has already been reserved or consumed.";
      return { status: "rejected", reason, ticket: view.ticket, receipt: ticketRejection({ ...input, code: "already_consumed", reason }) };
    }
  }
  const failed = input.error !== undefined;
  const redactedResult = redactDiagnosticsValue(failed ? { error: input.error } : input.output);
  const outputHash = sha256(redactedResult);
  const receipt = existingFinalReceipt ?? input.store.appendReceipt(createReceipt({
      id: stored.finalReceiptId,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      sessionId: input.sessionId,
      toolName: "hub_invoke_tool",
      riskLevel: approval.riskLevel,
      status: failed ? "failed" : "executed",
      approvalId: stored.originalApprovalId,
      outputHash,
      idempotencyKey: `host-execution-final:${input.ticketId}`,
      input: { ticketId: input.ticketId, inputHash: view.ticket.inputHash, durationMs: input.durationMs, result: failed ? "error" : "output" },
      safeSummary: buildReceiptSafeSummary({ decision: failed ? "failed" : "executed", result: redactedResult }),
      metadata: {
        hostTransport: true,
        ticketId: input.ticketId,
        outputHash,
        executorDurationMs: input.durationMs,
        toolInvocationAttemptId: stored.attemptReceiptId,
        toolInvocationAttemptHash: stored.attemptReceiptHash,
        invocationId: stored.invocationId
      },
      completedAt: input.now ?? new Date().toISOString()
    }));
  if (receipt.metadata?.ticketId !== input.ticketId || receipt.toolName !== "hub_invoke_tool") {
    throw new Error(`Host execution ticket ${input.ticketId} final receipt id is bound to unrelated evidence.`);
  }
  if (approval.consumedReceiptId !== receipt.id && !input.store.consumeApproval(input.ticketId, receipt.id)) {
    throw new Error(`Host execution ticket ${input.ticketId} could not be consumed for receipt ${receipt.id}.`);
  }
  if (
    stored.originalApprovalId &&
    originalApproval?.consumedReceiptId !== receipt.id &&
    !input.store.consumeApproval(stored.originalApprovalId, receipt.id)
  ) {
    throw new Error(`Approval ${stored.originalApprovalId} could not be consumed during host finalization for receipt ${receipt.id}.`);
  }
  return { status: "finalized", reason: failed ? "Host execution failure finalized." : "Host execution output finalized.", receipt, ticket: view.ticket };
}

export function finalizeClaimedHostCommandExecution(input: {
  store: HubStore;
  scope: HostCommandScopeV0;
  ticketId: UUID;
  claimSecret: string;
  inputHash: string;
  result: HostCommandExecutionResultV0;
  now?: string;
}): FinalizeClaimedHostCommandExecutionResultV0 {
  const approval = input.store.snapshot().approvals.find((item) => item.id === input.ticketId);
  const ticket = approval ? storedHostCommandTicket(approval) : undefined;
  const reject = (code: string, reason: string): FinalizeClaimedHostCommandExecutionResultV0 => ({
    status: "rejected",
    reason,
    ticket: ticket && publicHostCommandTicket(ticket),
    receipt: hostCommandTicketReceipt({
      store: input.store,
      scope: input.scope,
      ticketId: input.ticketId,
      toolName: "hub_invoke_host_command",
      status: "blocked",
      code,
      ticket
    })
  });
  if (!approval || !ticket) return reject("unknown", "Host command ticket not found.");
  if (!exactHostCommandScope(approval, input.scope)) return reject("scope_mismatch", "Host command ticket scope does not match the caller.");
  if (ticket.inputHash !== input.inputHash) return reject("input_hash_mismatch", "Host command finalization input hash does not match.");
  if (!secretHashMatches(input.claimSecret, ticket.claimSecretHash)) {
    return reject("claim_secret_mismatch", "Host command claim secret is invalid.");
  }
  if (approval.consumptionReservationId !== ticket.finalReceiptId && approval.consumedReceiptId !== ticket.finalReceiptId) {
    return reject("not_claimed", "Host command ticket was not claimed before finalization.");
  }
  if (!Number.isFinite(input.result.durationMs) || input.result.durationMs < 0) {
    return reject("invalid_duration", "Host command duration must be finite and non-negative.");
  }
  if (input.result.truncated === true) {
    delete input.result.stdout;
    delete input.result.stderr;
  }
  let invalidDbCostResult = false;
  if (ticket.resolverId === "db-cost-snapshot-v1" && input.result.truncated !== true) {
    const cleanExit = input.result.error === undefined && !input.result.signal && input.result.exitCode === 0;
    invalidDbCostResult = cleanExit && !isValidDbCostSnapshotResult({
      store: input.store,
      approval,
      ticket,
      result: input.result
    });
    if (!cleanExit || invalidDbCostResult) {
      delete input.result.stdout;
      delete input.result.stderr;
    }
    if (invalidDbCostResult) input.result.error = "invalid_db_cost_result";
  }
  const sanitized = redactDiagnosticsValue({
    exitCode: input.result.exitCode,
    signal: input.result.signal,
    ...(input.result.truncated ? {} : { stdout: input.result.stdout, stderr: input.result.stderr }),
    error: input.result.error,
    truncated: input.result.truncated ?? false
  }) as Record<string, unknown>;
  if (Buffer.byteLength(stableJson(sanitized), "utf8") > ticket.outputLimitBytes) {
    return reject("output_limit_exceeded", "Sanitized host command output exceeds the approved byte limit.");
  }
  const exitCategory = input.result.truncated === true
    ? "truncated"
    : invalidDbCostResult
      ? "invalid_result"
      : input.result.error !== undefined
        ? "error"
        : input.result.signal
          ? "signal"
          : input.result.exitCode === 0
            ? "exit_0"
            : "nonzero_exit";
  const outputHash = sha256(sanitized);
  const resultHash = sha256({
    inputHash: input.inputHash,
    durationMs: input.result.durationMs,
    exitCategory,
    sanitized,
    truncated: input.result.truncated ?? false
  });
  const completedAt = input.now ?? new Date().toISOString();
  const existing = input.store.snapshot().receipts.find((receipt) => receipt.id === ticket.finalReceiptId);
  if (existing) {
    const finalIdempotencyKey = `host-command-final:${ticket.ticketId}`;
    const payloads = input.store.snapshot().encryptedPayloads.filter((payload) =>
      payload.resourceType === HOST_COMMAND_RESULT_RESOURCE_TYPE && payload.resourceId === ticket.finalReceiptId
    );
    const payloadId = existing.metadata?.hostCommandResultPayloadId;
    if (
      existing.workspaceId !== input.scope.workspaceId || existing.projectId !== input.scope.projectId ||
      existing.actorId !== input.scope.actorId || existing.sessionId !== input.scope.sessionId ||
      existing.toolName !== "hub_invoke_host_command" || existing.approvalId !== ticket.approvalId ||
      existing.metadata?.hostCommand !== true || existing.metadata.ticketId !== ticket.ticketId ||
      existing.metadata.descriptorHash !== ticket.descriptorHash || existing.metadata.inputHash !== ticket.inputHash ||
      existing.metadata.resolverId !== ticket.resolverId || typeof payloadId !== "string" ||
      (existing.idempotencyKey !== undefined && existing.idempotencyKey !== finalIdempotencyKey) ||
      payloads.length !== 1 || payloads[0]?.id !== payloadId
    ) {
      throw new Error(`Host command ticket ${ticket.ticketId} final receipt is bound to unrelated evidence.`);
    }
    const storedResult = parseBoundHostCommandResultPayload({
      store: input.store,
      scope: input.scope,
      ticket,
      payload: payloads[0],
      readableAt: completedAt
    });
    if (
      existing.metadata.hostCommandResultHash !== resultHash ||
      storedResult.resultHash !== resultHash ||
      stableJson(storedResult.result) !== stableJson(input.result)
    ) {
      return reject("finalize_result_mismatch", "Host command ticket was already finalized with a different result.");
    }
    // A Supabase flush can fail the encrypted payload and skip its dependent receipt/consume
    // after all three optimistic records have already entered the in-memory projection. The
    // queue then settles and clears its sequence ledger, so merely returning this matching
    // receipt would make every retry a durable no-op. Re-arm the exact immutable chain on the
    // same store: key -> existing ciphertext -> same receipt -> same one-time consumptions.
    // The deterministic receipt idempotency key makes the receipt re-append an upsert/replay,
    // never a second ledger event. Restarted stores without the optimistic receipt take the
    // normal creation path below.
    const reconstructDurableEvidence = input.store.capabilities.backendKind === "supabase"
      && existing.idempotencyKey === finalIdempotencyKey;
    if (reconstructDurableEvidence) {
      const payload = payloads[0]!;
      const keyRecord = input.store.snapshot().keyRecords.find((key) => key.id === payload.keyId);
      if (!keyRecord) {
        throw new Error(`Host command ticket ${ticket.ticketId} final payload has no bound encryption key.`);
      }
      input.store.appendKeyRecord(keyRecord);
      input.store.appendEncryptedPayload(payload);
      const replayedReceipt = input.store.appendReceipt(existing);
      if (replayedReceipt.id !== existing.id || replayedReceipt.receiptHash !== existing.receiptHash) {
        throw new Error(`Host command ticket ${ticket.ticketId} final receipt replay diverged from its immutable evidence.`);
      }
    }
    if (
      (reconstructDurableEvidence || approval.consumedReceiptId !== existing.id)
      && !input.store.consumeApproval(approval.id, existing.id)
    ) {
      throw new Error(`Host command ticket ${ticket.ticketId} could not reconcile its final receipt.`);
    }
    const original = input.store.snapshot().approvals.find((item) => item.id === ticket.approvalId);
    if (
      original
      && (reconstructDurableEvidence || original.consumedReceiptId !== existing.id)
      && !input.store.consumeApproval(original.id, existing.id)
    ) {
      throw new Error(`Approval ${ticket.approvalId} could not reconcile host command finalization.`);
    }
    return {
      status: "idempotent",
      reason: "Host command result was already finalized identically.",
      receipt: existing,
      ticket: publicHostCommandTicket(ticket)
    };
  }
  const succeeded = exitCategory === "exit_0";
  const resultPayloadPlaintext: StoredHostCommandExecutionResultPayloadV0 = {
    version: 0,
    receiptId: ticket.finalReceiptId,
    approvalId: ticket.approvalId,
    descriptorHash: ticket.descriptorHash,
    resolverId: ticket.resolverId,
    resultHash,
    result: input.result
  };
  const pendingPayloads = input.store.snapshot().encryptedPayloads.filter((payload) =>
    payload.resourceType === HOST_COMMAND_RESULT_RESOURCE_TYPE && payload.resourceId === ticket.finalReceiptId
  );
  if (pendingPayloads.length > 1) {
    throw new Error(`Host command ticket ${ticket.ticketId} has ambiguous encrypted result evidence.`);
  }
  let resultPayload = pendingPayloads[0];
  if (resultPayload) {
    const storedResult = parseBoundHostCommandResultPayload({
      store: input.store,
      scope: input.scope,
      ticket,
      payload: resultPayload,
      readableAt: completedAt
    });
    if (storedResult.resultHash !== resultHash || stableJson(storedResult.result) !== stableJson(input.result)) {
      return reject("finalize_result_mismatch", "Host command ticket finalization was already attempted with a different result.");
    }
  } else {
    resultPayload = encryptPayload({
      workspaceId: input.scope.workspaceId,
      projectId: input.scope.projectId,
      resourceType: HOST_COMMAND_RESULT_RESOURCE_TYPE,
      resourceId: ticket.finalReceiptId,
      sensitivity: "secret",
      plaintext: stableJson(resultPayloadPlaintext),
      aad: {
        receiptId: ticket.finalReceiptId,
        approvalId: ticket.approvalId,
        descriptorHash: ticket.descriptorHash,
        resolverId: ticket.resolverId,
        resultHash
      },
      keyRecord: resolveOrCreateWorkspaceKey(input.store, { workspaceId: input.scope.workspaceId })
    });
    parseBoundHostCommandResultPayload({
      store: input.store,
      scope: input.scope,
      ticket,
      payload: resultPayload,
      readableAt: completedAt
    });
    input.store.appendEncryptedPayload(resultPayload);
  }
  const receipt = input.store.appendReceipt(createReceipt({
    id: ticket.finalReceiptId,
    workspaceId: input.scope.workspaceId,
    projectId: input.scope.projectId,
    actorId: input.scope.actorId,
    sessionId: input.scope.sessionId,
    toolName: "hub_invoke_host_command",
    riskLevel: approval.riskLevel,
    status: succeeded ? "executed" : "failed",
    approvalId: ticket.approvalId,
    idempotencyKey: `host-command-final:${ticket.ticketId}`,
    outputHash,
    input: {
      ticketId: ticket.ticketId,
      descriptorHash: ticket.descriptorHash,
      inputHash: ticket.inputHash,
      durationMs: input.result.durationMs,
      exitCategory,
      outputHash
    },
    safeSummary: buildReceiptSafeSummary({
      decision: succeeded ? "executed" : "failed",
      result: { resolverId: ticket.resolverId, exitCategory, output: sanitized }
    }),
    metadata: {
      hostCommand: true,
      ticketKind: ticket.kind,
      ticketId: ticket.ticketId,
      descriptorHash: ticket.descriptorHash,
      inputHash: ticket.inputHash,
      argvHash: ticket.argvHash,
      resolverId: ticket.resolverId,
      hostIdHash: ticket.hostIdHash,
      outputHash,
      hostCommandResultHash: resultHash,
      hostCommandResultPayloadId: resultPayload.id,
      executorDurationMs: input.result.durationMs,
      exitCategory,
      signalCategory: input.result.signal ? "signaled" : "none",
      truncated: input.result.truncated ?? false,
      toolInvocationAttemptId: ticket.attemptReceiptId,
      toolInvocationAttemptHash: ticket.attemptReceiptHash,
      invocationId: ticket.invocationId,
      approvalId: ticket.approvalId
    },
    completedAt
  }));
  if (!input.store.consumeApproval(ticket.ticketId, receipt.id)) {
    throw new Error(`Host command ticket ${ticket.ticketId} could not be consumed for its final receipt.`);
  }
  const original = input.store.snapshot().approvals.find((item) => item.id === ticket.approvalId);
  if (original && original.consumedReceiptId !== receipt.id && !input.store.consumeApproval(original.id, receipt.id)) {
    throw new Error(`Approval ${ticket.approvalId} could not be consumed during host command finalization.`);
  }
  return {
    status: "finalized",
    reason: succeeded ? "Host command execution finalized." : "Host command failure finalized.",
    receipt,
    ticket: publicHostCommandTicket(ticket)
  };
}

export function countExpiredUnfinalizedHostExecutionTickets(input: {
  store: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  now?: string;
}): number {
  const nowMs = Date.parse(input.now ?? new Date().toISOString());
  return input.store.snapshot().approvals.filter((approval) => {
    if (approval.workspaceId !== input.workspaceId || (approval.projectId ?? undefined) !== (input.projectId ?? undefined)) return false;
    const ticket = storedTicket(approval);
    return Boolean(ticket && !approval.consumedAt && !approval.consumedReceiptId && !approval.consumptionReservationId && Date.parse(ticket.expiresAt) <= nowMs);
  }).length;
}
