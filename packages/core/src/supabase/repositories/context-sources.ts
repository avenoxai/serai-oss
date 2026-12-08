// Context source registrations (vaults, folders, repos, manual docs).
import type { SupabaseStoreContext } from "../context.js";
import { assertRowScopeUnchanged, deterministicUuid, isUuid, rowScopeBindingRefusal, scopedRow } from "../row-mappers.js";
import type { ContextSource } from "../../types.js";
import { enqueueOptimisticWrite, trackOptimisticRecord } from "./workspace.js";

export function appendContextSource(ctx: SupabaseStoreContext, source: ContextSource): ContextSource {
  const index = ctx.dataset.contextSources.findIndex((item) => item.id === source.id);
  const previous = index >= 0 ? ctx.dataset.contextSources[index] : undefined;
  if (index >= 0) {
    ctx.dataset.contextSources[index] = source;
  } else {
    ctx.dataset.contextSources.push(source);
  }
  trackOptimisticRecord(source, previous);
  // Shared with projects and workspaces: a refused write and a write skipped behind a failed
  // prerequisite both settle the record as failed.
  enqueueOptimisticWrite(ctx, ctx.dataset.contextSources, source, () => persistContextSource(ctx, source));
  return source;
}

export async function persistContextSource(ctx: SupabaseStoreContext, source: ContextSource) {
  const scope = await ctx.resolveScope(source.workspaceId, source.projectId);
  const sourceId = isUuid(source.id) ? source.id : deterministicUuid(`context-source:${source.id}`);
  // The graph mutation accepts a caller-chosen `target.id`, and the upsert conflicts on `id`: an
  // id another workspace already holds would move that source (and the documents under it) here.
  await assertRowScopeUnchanged(ctx, {
    table: "context_sources",
    id: sourceId,
    bound: { workspace_id: scope.workspaceId },
    refusal: () => rowScopeBindingRefusal("Context source", source.id, "workspace")
  });
  ctx.idAliases.set(source.id, sourceId);
  await ctx.upsert("context_sources", {
    id: sourceId,
    ...scopedRow(scope, source),
    source_type: source.type,
    name: source.name,
    root_uri: source.rootUri,
    alias: source.alias ?? null,
    launch_command: source.launchCommand ?? null,
    include_globs: source.includeGlobs,
    exclude_globs: source.excludeGlobs,
    index_strategy: source.indexStrategy,
    enabled: source.enabled,
    metadata: source.metadata ?? {},
    last_indexed_at: source.lastIndexedAt ?? null
  });
}
