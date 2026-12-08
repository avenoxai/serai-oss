import { McpCredentialRefError, resolveMcpCredentialRef } from "../../extensions/mcp-connections.js";
import { Mem0ProviderError, mem0ProviderFailureReason } from "../../mem0-host.js";
import { resolveMem0Connection } from "../../mem0.js";
import type { ToolExecutionInput } from "../../tool-executors.js";
import { numberField, requireStringField, stringArrayField, stringField } from "../field-parsers.js";
import { getNativeStore } from "../native-context.js";

// Only pre-dispatch failures may use the router's definitive-no-effect contract. Every code means
// "this host/workspace is not correctly wired for the governed provider" (no credential, a
// credential bound to another workspace, or no transport), so the router labels them
// not_configured; "rejected" is reserved for decisions about the caller's input.
function unavailableMem0(code: "CREDENTIAL_UNRESOLVED" | "CREDENTIAL_BINDING_INVALID" | "TRANSPORT_CAPABILITY_UNAVAILABLE"): unknown {
  return {
    __seraiDefinitiveNoEffect: true,
    outcome: "not_configured" as const,
    code,
    output: {
      code,
      providerDelivery: "not-sent",
      nativeMemoryAccepted: false,
      retryable: false,
      doNotRetrySameRoute: true,
      recovery: code === "CREDENTIAL_UNRESOLVED"
        ? "Configure the scoped provider credential before retrying."
        : code === "CREDENTIAL_BINDING_INVALID"
          ? "The mem0 connection's credential reference names another workspace; re-bootstrap the provider in this workspace."
          : "Use a host with the governed memory provider adapter."
    }
  };
}

export async function handleMemory(input: ToolExecutionInput, toolInput: Record<string, unknown>): Promise<unknown | undefined> {
  if (input.tool.name !== "hub.offload_memory_to_mem0") return undefined;

  const sourceReceiptIds = stringArrayField(toolInput, "sourceReceiptIds") ?? [];
  if (sourceReceiptIds.length === 0) {
    return {
      __seraiDefinitiveNoEffect: true,
      outcome: "rejected" as const,
      code: "INVALID_TOOL_INPUT",
      output: { reason: "sourceReceiptIds requires at least one source receipt before memory offload.", field: "sourceReceiptIds" }
    };
  }

  const store = getNativeStore(input);
  const connection = resolveMem0Connection(store.snapshot(), input.workspaceId, input.projectId, input.actorId);
  if (!connection?.credentialRef) {
    return unavailableMem0("CREDENTIAL_UNRESOLVED");
  }
  if (!input.mem0Adapter) {
    return unavailableMem0("TRANSPORT_CAPABILITY_UNAVAILABLE");
  }
  let credential: string;
  try {
    credential = await resolveMcpCredentialRef({
      store, connection, credentialRef: connection.credentialRef, resolveCredential: input.resolveCredential
    });
  } catch (error) {
    // No candidate/write exists yet, so every typed resolver refusal is a definitive pre-dispatch
    // no-effect. Branch on the typed kind, not message text: a pending or unanswerable ref is the
    // setup gap CREDENTIAL_UNRESOLVED; a ref bound to another workspace is an invalid binding, not
    // a missing credential. Anything untyped is not a resolver refusal and stays an executor error.
    if (error instanceof McpCredentialRefError) {
      return unavailableMem0(error.kind === "invalid-binding" ? "CREDENTIAL_BINDING_INVALID" : "CREDENTIAL_UNRESOLVED");
    }
    throw error;
  }
  if (!credential.trim()) return unavailableMem0("CREDENTIAL_UNRESOLVED");
  const staged = store.createMem0OffloadCandidate({
    dataset: store.snapshot(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    namespace: requireStringField(toolInput, "namespace", input.tool.name),
    subject: requireStringField(toolInput, "subject", input.tool.name),
    content: requireStringField(toolInput, "content", input.tool.name),
    confidence: numberField(toolInput, "confidence"),
    originPath: stringField(toolInput, "originPath"),
    sourceReceiptIds
  });
  const providerAck = await input.mem0Adapter.addAndAwaitAcknowledgement({
    request: staged.providerRequest,
    credential,
    timeoutMs: 30_000
  }).catch((error: unknown) => {
    // Keep post-dispatch uncertainty in adapter_failed/timed_out, never definitive no-effect.
    throw error instanceof Mem0ProviderError ? error : new Mem0ProviderError(mem0ProviderFailureReason(error));
  });
  const confirmed = store.confirmMemoryOffload({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    candidateId: staged.candidate.id,
    providerAck
  });

  return {
    accepted: true,
    providerDelivery: "acknowledged",
    nativeMemoryAccepted: false,
    candidateId: staged.candidate.id,
    candidateStatus: confirmed.candidate.status,
    memoryId: confirmed.memory?.id,
    reconciliationRequired: true,
    reconciliationProposal: confirmed.reconciliationProposal,
    providerAcknowledgement: {
      eventId: providerAck.eventId,
      status: providerAck.status,
      providerStatus: providerAck.providerStatus,
      externalMemoryIds: providerAck.externalMemoryIds,
      attempts: providerAck.attempts
    },
    confirmationReceiptId: confirmed.receipt?.id
  };
}
