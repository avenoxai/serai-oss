import type { HubStore, UUID } from "@serai/core";
import { assertSurface, parseMaybeJson, parseMetadata, parseRecordPayload } from "../cli-validators.js";

export interface AcpCommandInput {
  command: string;
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
}

export async function handleAcpCommand(input: AcpCommandInput): Promise<unknown> {
  const { command, flags, runtimeStore, workspaceId, projectId, actorId } = input;

  if (command === "acp" || command === "acp-descriptor" || command === "acp:descriptor") {
    return runtimeStore.createAcpDescriptor({
      workspaceId,
      projectId,
      actorId,
      surface: assertSurface(String(flags.surface)),
      sessionId: flags.session ? String(flags.session) : undefined,
      runId: flags.runId ? String(flags.runId) : undefined,
      idempotencyKey: flags.idempotencyKey ? String(flags.idempotencyKey) : undefined,
      metadata: parseMetadata(flags.metadata)
    });
  }

  if (command === "acp-session" || command === "acp:session") {
    const providerMcpServers = flags.providerMcpServers ? parseMaybeJson(String(flags.providerMcpServers)) : undefined;
    if (providerMcpServers !== undefined && !Array.isArray(providerMcpServers)) throw new Error("acp session --providerMcpServers must be a JSON array.");
    return runtimeStore.createAcpSession({
      workspaceId,
      projectId,
      actorId,
      surface: assertSurface(String(flags.surface)),
      sessionId: flags.session ? String(flags.session) : undefined,
      runId: flags.runId ? String(flags.runId) : undefined,
      providerAdapter: flags.providerAdapter ? String(flags.providerAdapter) : undefined,
      providerClaims: flags.providerClaims ? parseMaybeJson(String(flags.providerClaims)) : undefined,
      providerMcpServers,
      idempotencyKey: flags.idempotencyKey ? String(flags.idempotencyKey) : undefined,
      metadata: parseMetadata(flags.metadata)
    });
  }

  if (command === "acp-invoke" || command === "acp:invoke") {
    const acpSessionId = flags.acpSessionId ? String(flags.acpSessionId) : flags.resourceId ? String(flags.resourceId) : "";
    const toolName = flags.targetToolName ? String(flags.targetToolName) : flags.tool ? String(flags.tool) : flags.name ? String(flags.name) : "";
    if (!acpSessionId) throw new Error("acp invoke requires --acpSessionId or --resourceId.");
    if (!toolName) throw new Error("acp invoke requires --targetToolName, --tool, or --name.");
    return await runtimeStore.invokeAcpTool({
      workspaceId,
      projectId,
      actorId,
      surface: assertSurface(String(flags.surface)),
      acpSessionId,
      toolName,
      toolInput: parseRecordPayload(flags.input, "--input"),
      approvalId: flags.approvalId ? String(flags.approvalId) : undefined,
      idempotencyKey: flags.idempotencyKey ? String(flags.idempotencyKey) : undefined
    });
  }

  throw new Error(`Unsupported ACP command: ${command}`);
}
