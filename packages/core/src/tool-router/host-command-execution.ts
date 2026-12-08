import { HOST_EXECUTION_TICKET_METADATA_KEY } from "../approvals.js";
import type { HostCommandExecutionResultV0, HostCommandRuntimeAdapterV0, HostCommandScopeV0 } from "../host-commands.js";
import type { HubStore } from "../store.js";
import {
  claimHostCommandExecutionTicket,
  finalizeClaimedHostCommandExecution,
  type HostCommandExecutionTicketV0
} from "../transport-tickets.js";
import type { ToolCallReceipt } from "../types.js";
import { classifyHostCommandResult } from "./host-command-result.js";

interface StoredTicketBindingV0 {
  invocationId: string;
  approvalId: string;
  executableSha256: string;
  boundFileHashes: string[];
  credentialRefHashes: string[];
  timeoutMs: number;
}

export interface ExecuteHostCommandTicketV0Input {
  store: HubStore;
  scope: HostCommandScopeV0;
  ticket: HostCommandExecutionTicketV0;
  adapter: HostCommandRuntimeAdapterV0;
  /**
   * The caller's own cancellation. Aborting it stops the claimed child (see
   * `HostCommandRuntimeAdapterV0.executeClaimed`); the ticket still finalizes, as a failed run.
   */
  signal?: AbortSignal;
}

export interface ExecuteHostCommandTicketV0Result {
  decision: "executed" | "failed" | "blocked";
  reason: string;
  inputHash: string;
  receipt: ToolCallReceipt;
  output?: HostCommandExecutionResultV0;
}

function storedBinding(store: HubStore, ticket: HostCommandExecutionTicketV0): StoredTicketBindingV0 {
  const approval = store.snapshot().approvals.find((item) => item.id === ticket.ticketId);
  const raw = approval?.metadata?.[HOST_EXECUTION_TICKET_METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("host_command_ticket_binding_unavailable");
  }
  const record = raw as Record<string, unknown>;
  if (
    record.version !== 2 || record.kind !== "host-command-v0" ||
    typeof record.invocationId !== "string" || typeof record.approvalId !== "string" ||
    typeof record.executableSha256 !== "string" || typeof record.timeoutMs !== "number" ||
    !Array.isArray(record.boundFileHashes) || !record.boundFileHashes.every((value) => typeof value === "string") ||
    !Array.isArray(record.credentialRefHashes) || !record.credentialRefHashes.every((value) => typeof value === "string")
  ) {
    throw new Error("host_command_ticket_binding_invalid");
  }
  return record as unknown as StoredTicketBindingV0;
}

/** Surface-neutral claim -> execute -> secret-bound finalize composition. */
export async function executeHostCommandTicketV0(
  input: ExecuteHostCommandTicketV0Input
): Promise<ExecuteHostCommandTicketV0Result> {
  const binding = storedBinding(input.store, input.ticket);
  let hostId: string;
  try {
    hostId = await input.adapter.hostId();
  } catch {
    throw new Error("host_command_runtime_unavailable");
  }
  const claimed = await claimHostCommandExecutionTicket({
    store: input.store,
    scope: input.scope,
    ticketId: input.ticket.ticketId,
    invocationId: binding.invocationId,
    approvalId: binding.approvalId,
    hostId,
    inputHash: input.ticket.inputHash,
    descriptorHash: input.ticket.descriptorHash,
    argvHash: input.ticket.argvHash,
    executableSha256: binding.executableSha256,
    boundFileHashes: binding.boundFileHashes,
    credentialRefHashes: binding.credentialRefHashes,
    timeoutMs: binding.timeoutMs
  });
  if (claimed.status === "rejected") {
    return {
      decision: claimed.receipt.status === "failed" ? "failed" : "blocked",
      reason: claimed.reason,
      inputHash: input.ticket.inputHash,
      receipt: claimed.receipt
    };
  }

  let execution: HostCommandExecutionResultV0;
  try {
    execution = input.signal
      ? await input.adapter.executeClaimed(claimed.claim, { signal: input.signal })
      : await input.adapter.executeClaimed(claimed.claim);
  } catch {
    throw new Error("host_command_execution_ambiguous");
  }
  let finalized: ReturnType<typeof finalizeClaimedHostCommandExecution>;
  try {
    finalized = finalizeClaimedHostCommandExecution({
      store: input.store,
      scope: input.scope,
      ticketId: claimed.claim.ticketId,
      claimSecret: claimed.claim.claimSecret,
      inputHash: claimed.claim.descriptorHash,
      result: execution
    });
  } catch {
    throw new Error("host_command_finalization_failed");
  }
  if (finalized.status === "rejected") {
    throw new Error("host_command_finalization_rejected");
  }
  return {
    decision: finalized.receipt.status === "executed" ? "executed" : "failed",
    reason: finalized.reason,
    inputHash: input.ticket.inputHash,
    receipt: finalized.receipt,
    output: classifyHostCommandResult(claimed.claim.descriptor, execution)
  };
}
