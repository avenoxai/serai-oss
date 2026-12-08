import { buildToolInvocationEnrichment } from "../enrichment.js";
import type { ToolCatalogEntry } from "../types.js";
import type { ToolInvocationInput } from "./types.js";

export function buildEnrichment(input: ToolInvocationInput, tool: ToolCatalogEntry | undefined, inputHash: string) {
  return buildToolInvocationEnrichment({
    dataset: input.store.snapshot(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    sessionId: input.sessionId,
    tool,
    toolName: tool?.name ?? input.toolName,
    toolInput: input.toolInput,
    toolInputHash: inputHash,
    request: input.enrichment,
    providers: input.enrichmentProviders
  });
}
