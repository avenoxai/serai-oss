import {
  getInvocationStatus,
  resumeInvocation,
  type EnrichedToolInvocationResult,
  type HubStore,
  type UUID
} from "@serai/core";
import { assertSurface } from "../cli-validators.js";
import {
  executeHostCommandInvocationResult,
  hostCommandUnavailableEnvelope,
  resolveCliHostCommandAdapter,
  type HostCommandHandlerRuntimeOptions
} from "./host-command.js";

type ResumeInput = Parameters<typeof resumeInvocation>[0];
type ResumeRuntime = NonNullable<Parameters<typeof resumeInvocation>[1]>;

export interface InvocationResumeHostCommandBinding {
  toolName: string;
  resolverId: string;
  statementId: string;
  offset: number;
  idempotencyKey: string;
  descriptorHash: string;
  argvHash: string;
}

export interface InvocationResumeCommandInput {
  command: "invocation-resume" | "invocation-status";
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  composioAdapter?: ResumeInput["composioAdapter"];
  resolveCredential?: ResumeInput["resolveCredential"];
  mem0Adapter?: ResumeRuntime["mem0Adapter"];
  policyEngine?: ResumeInput["policyEngine"];
  hostCommandRuntime?: HostCommandHandlerRuntimeOptions;
  /** Internal caller contract: refuse before execution unless the sealed replay is this exact page. */
  expectedHostCommand?: InvocationResumeHostCommandBinding;
}

function hostCommandBindingMismatch(
  input: InvocationResumeCommandInput,
  handle: string
): Record<string, unknown> | undefined {
  const expected = input.expectedHostCommand;
  if (!expected) return undefined;
  const approval = input.runtimeStore.snapshot().approvals.find((candidate) =>
    candidate.id === handle &&
    candidate.workspaceId === input.workspaceId &&
    (candidate.projectId ?? undefined) === (input.projectId ?? undefined) &&
    candidate.actorId === input.actorId
  );
  const metadata = approval?.metadata;
  const safe = metadata?.hostCommandSafeEnvelope;
  const replay = metadata?.resumableInvocation;
  const safeRecord = safe && typeof safe === "object" && !Array.isArray(safe)
    ? safe as Record<string, unknown>
    : undefined;
  const replayRecord = replay && typeof replay === "object" && !Array.isArray(replay)
    ? replay as Record<string, unknown>
    : undefined;
  const matches = approval?.toolName === expected.toolName &&
    metadata?.idempotencyKey === `${expected.idempotencyKey}:approval-request` &&
    safeRecord?.resolverId === expected.resolverId &&
    safeRecord.descriptorHash === expected.descriptorHash &&
    safeRecord.argvHash === expected.argvHash &&
    approval.inputHash === expected.descriptorHash &&
    replayRecord?.toolName === expected.toolName &&
    replayRecord.idempotencyKey === expected.idempotencyKey &&
    replayRecord.inputHash === expected.descriptorHash;
  if (matches) return undefined;
  return {
    decision: "blocked",
    status: "binding_mismatch",
    code: "invocation_resume_binding_mismatch",
    reason: "The resume handle is not bound to the expected resolver, statement, offset, batch, and capture.",
    resumeHandle: handle
  };
}

export async function handleInvocationResumeCommand(input: InvocationResumeCommandInput): Promise<unknown> {
  const handle = input.flags.handle ? String(input.flags.handle).trim() : "";
  if (!handle) throw new Error(`${input.command} requires --handle.`);
  const common = {
    store: input.runtimeStore,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    handle
  };
  if (input.command === "invocation-status") {
    return getInvocationStatus({
      ...common,
      now: input.flags.now ? String(input.flags.now) : undefined
    });
  }
  const status = getInvocationStatus(common);
  const bindingMismatch = hostCommandBindingMismatch(input, handle);
  if (bindingMismatch) return bindingMismatch;
  const surface = assertSurface(String(input.flags.surface));
  const isHostCommand = status.toolName?.startsWith("host.command.") === true;
  const scope = {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface,
    sessionId: input.flags.session ? String(input.flags.session) : undefined,
    runId: input.flags.runId ? String(input.flags.runId) : undefined
  };
  let hostCommandAdapter;
  if (isHostCommand) {
    const env = input.hostCommandRuntime?.env ?? process.env;
    const allowed = input.runtimeStore.snapshot().workspaces
      .find((workspace) => workspace.id === input.workspaceId)?.settings?.allowHostExecution === true;
    if (env.SERAI_HOST_COMMAND_ENABLED !== "1") return hostCommandUnavailableEnvelope("process-env");
    if (!allowed) return hostCommandUnavailableEnvelope("workspace.allowHostExecution");
    hostCommandAdapter = await resolveCliHostCommandAdapter({
      store: input.runtimeStore,
      scope,
      runtime: input.hostCommandRuntime
    });
    if (!hostCommandAdapter) return hostCommandUnavailableEnvelope("secure-config");
  }
  const result = await resumeInvocation({
    store: input.runtimeStore,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface,
    resumeHandle: handle,
    composioAdapter: input.composioAdapter,
    resolveCredential: input.resolveCredential,
    policyEngine: input.policyEngine
  }, {
    ...(hostCommandAdapter ? { hostCommandAdapter } : {}),
    ...(input.mem0Adapter ? { mem0Adapter: input.mem0Adapter } : {})
  });
  if (!isHostCommand || !("decision" in result)) return result;
  return await executeHostCommandInvocationResult({
    result: result as EnrichedToolInvocationResult & { status?: string },
    store: input.runtimeStore,
    scope,
    adapter: hostCommandAdapter
  });
}
