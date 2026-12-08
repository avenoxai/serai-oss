import {
  executeHostCommandTicketV0,
  HOST_COMMAND_MAX_ARGC,
  HOST_COMMAND_MAX_ARG_BYTES,
  HOST_COMMAND_MAX_CREDENTIAL_SLOTS,
  HOST_COMMAND_MAX_TIMEOUT_MS,
  HOST_COMMAND_REQUEST_VERSION,
  invokeToolThroughHub,
  type AgentSurface,
  type HostCommandRequestV0,
  type HostCommandRuntimeAdapterV0,
  type HostCommandScopeV0,
  type HubStore
} from "@serai/core";
import { z } from "zod";
import { HostCommandRuntimeUnavailableError, withLocalMcpFailureProvenance } from "../errors.js";

const hostCredentialReferenceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("vault"), ref: z.string().startsWith("vault://") }).strict(),
  z.object({ kind: z.literal("host-env"), name: z.string().min(1) }).strict()
]);

export const hostCommandRequestSchema = z.object({
  version: z.literal(HOST_COMMAND_REQUEST_VERSION),
  command: z.string().min(1).max(HOST_COMMAND_MAX_ARG_BYTES),
  argv: z.array(z.string().max(HOST_COMMAND_MAX_ARG_BYTES)).max(HOST_COMMAND_MAX_ARGC),
  credentialRefs: z.record(z.string(), hostCredentialReferenceSchema)
    .refine((value) => Object.keys(value).length <= HOST_COMMAND_MAX_CREDENTIAL_SLOTS)
    .optional(),
  timeoutMs: z.number().int().positive().max(HOST_COMMAND_MAX_TIMEOUT_MS).optional()
}).strict();

type _HostCommandSchemaParity = Exclude<keyof z.input<typeof hostCommandRequestSchema>, keyof HostCommandRequestV0> extends never
  ? Exclude<keyof HostCommandRequestV0, keyof z.input<typeof hostCommandRequestSchema>> extends never ? true : never
  : never;
export const HOST_COMMAND_SCHEMA_PARITY: _HostCommandSchemaParity = true;

export const hostCommandInvocationRequestShape = {
  version: hostCommandRequestSchema.shape.version.optional(),
  command: hostCommandRequestSchema.shape.command.optional(),
  argv: hostCommandRequestSchema.shape.argv.optional(),
  credentialRefs: hostCommandRequestSchema.shape.credentialRefs,
  timeoutMs: hostCommandRequestSchema.shape.timeoutMs
};

const HOST_COMMAND_HTTP_FIELDS = new Set([
  "workspaceId",
  "projectId",
  "actorId",
  "surface",
  "sessionId",
  "runId",
  "resumeHandle",
  "idempotencyKey",
  "version",
  "command",
  "argv",
  "credentialRefs",
  "timeoutMs",
  "hubToken"
]);

export function assertClosedHostCommandHttpInput(input: Record<string, unknown>): void {
  const extras = Object.keys(input).filter((field) => !HOST_COMMAND_HTTP_FIELDS.has(field));
  if (extras.length > 0) {
    throw new Error(`hub_invoke_host_command does not accept unknown field${extras.length === 1 ? "" : "s"}: ${extras.join(", ")}.`);
  }
}

export function parseHostCommandInvocationInput(input: Record<string, unknown>):
  | { resumeHandle: string }
  | { request: HostCommandRequestV0 } {
  if (input.resumeHandle !== undefined) {
    if (typeof input.resumeHandle !== "string" || !input.resumeHandle.trim()) {
      throw new Error("hub_invoke_host_command requires resumeHandle to be a non-empty string.");
    }
    const conflicting = Object.keys(hostCommandInvocationRequestShape)
      .filter((field) => input[field] !== undefined);
    if (conflicting.length > 0) {
      throw new Error(`resumeHandle combined with ${conflicting.join(", ")} is not accepted.`);
    }
    return { resumeHandle: input.resumeHandle.trim() };
  }

  return {
    request: hostCommandRequestSchema.parse({
      version: input.version,
      command: input.command,
      argv: input.argv,
      credentialRefs: input.credentialRefs,
      timeoutMs: input.timeoutMs
    }) as HostCommandRequestV0
  };
}

export async function invokeGovernedHostCommand(input: {
  store: HubStore;
  scope: { workspaceId: string; projectId?: string; actorId: string; surface: AgentSurface };
  request?: HostCommandRequestV0;
  resumeHandle?: string;
  sessionId?: string;
  runId?: string;
  idempotencyKey?: string;
  adapter?: HostCommandRuntimeAdapterV0;
}) {
  if (process.env.SERAI_HOST_COMMAND_ENABLED !== "1") {
    throw new HostCommandRuntimeUnavailableError("process-env");
  }
  if (input.store.snapshot().workspaces.find((workspace) => workspace.id === input.scope.workspaceId)?.settings?.allowHostExecution !== true) {
    throw new HostCommandRuntimeUnavailableError("workspace.allowHostExecution");
  }
  if (!input.adapter) throw new HostCommandRuntimeUnavailableError("secure-config");
  const runtime = { hostCommandAdapter: input.adapter };
  const scope: HostCommandScopeV0 = {
    ...input.scope,
    sessionId: input.sessionId,
    runId: input.runId
  };
  const routed = await (input.resumeHandle
    ? invokeToolThroughHub({
        store: input.store,
        ...scope,
        resumeHandle: input.resumeHandle
      }, runtime)
    : invokeToolThroughHub({
        store: input.store,
        ...scope,
        idempotencyKey: input.idempotencyKey,
        hostCommand: input.request!
      }, runtime)).catch((error: unknown) => {
        if (!(error instanceof Error)) throw error;
        const { message } = error;
        if (!message.startsWith("host_command_runtime_unavailable:")) throw error;
        const failureGate = /workspace does not allow host execution/i.test(message)
          ? "workspace.allowHostExecution"
          : /process policy/i.test(message) ? "process-env" : "secure-config";
        throw new HostCommandRuntimeUnavailableError(failureGate);
      });
  if (!("decision" in routed) || routed.decision !== "host_execution_ticket" || !routed.hostCommandTicket) {
    if (!("decision" in routed)) return withLocalMcpFailureProvenance(routed, {
      receiptId: routed.finalReceiptId ?? routed.decisionReceiptId ?? routed.consumedReceiptId
        ?? routed.reservationReceiptId ?? routed.requestReceiptId,
      receiptReferences: {
        requestReceiptId: routed.requestReceiptId,
        decisionReceiptId: routed.decisionReceiptId,
        consumedReceiptId: routed.consumedReceiptId,
        reservationReceiptId: routed.reservationReceiptId,
        finalReceiptId: routed.finalReceiptId
      }
    });
    const { normalizedHostCommand: _descriptor, hostCommandTicket: _ticket, ...safe } = routed;
    return withLocalMcpFailureProvenance(safe, { receipt: routed.receipt, approvalReceipt: routed.approvalReceipt });
  }
  if (!["db-q-v1", "db-cost-snapshot-v1", "gh-v1", "git-v1", "ssh-script-v1", "ssh-v1", "supabase-cli-v1"].includes(routed.hostCommandTicket.resolverId)) {
    throw new Error("host_command_ticket_binding_invalid");
  }
  const executed = await executeHostCommandTicketV0({
    store: input.store,
    scope,
    ticket: routed.hostCommandTicket as import("@serai/core").HostCommandExecutionTicketV0,
    adapter: input.adapter
  });
  if (!executed.output?.truncated) return withLocalMcpFailureProvenance(executed, { receipt: executed.receipt });
  return withLocalMcpFailureProvenance({
    ...executed,
    output: {
      durationMs: executed.output.durationMs,
      ...(executed.output.exitCode === undefined ? {} : { exitCode: executed.output.exitCode }),
      ...(executed.output.signal === undefined ? {} : { signal: executed.output.signal }),
      ...(executed.output.error === undefined ? {} : { error: executed.output.error }),
      truncated: true
    }
  }, { receipt: executed.receipt });
}
