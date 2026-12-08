import type { ContextSource, HubDataset, UUID } from "./types.js";

export const DEFAULT_CONTEXT_SOURCE_EXCLUDE_GLOBS: readonly string[] = ["**/.mcp.json", "**/.env*", "**/node_modules/**"];

export function mergeContextSourceExcludeGlobs(caller?: string[]): string[] {
  return [...new Set([...DEFAULT_CONTEXT_SOURCE_EXCLUDE_GLOBS, ...(caller ?? [])])];
}

function metadataString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function contextSourceReferenceCandidates(source: ContextSource): Set<string> {
  const candidates = new Set<string>();
  const add = (value: string | undefined) => {
    if (value?.trim()) candidates.add(value.trim());
  };

  add(source.id);
  add(source.alias);
  add(source.rootUri);
  add(source.rootUri.replace(/\/$/, "").split("/").filter(Boolean).at(-1));

  const metadata = source.metadata ?? {};
  add(metadataString(metadata.originalId));
  add(metadataString(metadata.originalSourceId));
  add(metadataString(metadata.semanticId));

  const vaultSync = metadata.vaultSync;
  if (vaultSync && typeof vaultSync === "object" && !Array.isArray(vaultSync)) {
    const typed = vaultSync as Record<string, unknown>;
    add(metadataString(typed.originalId));
    add(metadataString(typed.originalSourceId));
    add(metadataString(typed.sourceId));
    add(metadataString(typed.contextSourceId));
  }

  return candidates;
}

export function contextSourceMatchesReference(source: ContextSource, reference: string | undefined): boolean {
  const normalized = reference?.trim();
  if (!normalized) return false;
  return contextSourceReferenceCandidates(source).has(normalized);
}

export function findContextSourceByReference(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  contextSourceId: UUID;
  enabledOnly?: boolean;
  inScope: (source: ContextSource, workspaceId: UUID, projectId?: UUID) => boolean;
}): ContextSource | undefined {
  return input.dataset.contextSources.find(
    (source) =>
      contextSourceMatchesReference(source, input.contextSourceId) &&
      (!input.enabledOnly || source.enabled) &&
      input.inScope(source, input.workspaceId, input.projectId)
  );
}
