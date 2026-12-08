export type ResourceVersionRpcArgs = Record<string, unknown>;

export function resourceVersionLineageKey(args: ResourceVersionRpcArgs): string {
  return `${String(args.p_workspace_id)}:${String(args.p_resource_kind)}:${String(args.p_resource_id)}`;
}

export function resourceVersionRowFromRpcArgs(
  args: ResourceVersionRpcArgs,
  previous?: Record<string, unknown>
): Record<string, unknown> {
  return {
    id: args.p_id,
    workspace_id: args.p_workspace_id,
    project_id: args.p_project_id ?? null,
    owner_id: args.p_owner_id,
    scope: args.p_scope,
    resource_kind: args.p_resource_kind,
    resource_id: args.p_resource_id,
    resource_name: args.p_resource_name,
    version: Number(previous?.version ?? 0) + 1,
    operation: args.p_operation,
    status: args.p_status,
    actor_id: args.p_actor_id ?? null,
    parent_version_id: previous?.id ?? null,
    source_receipt_ids: args.p_source_receipt_ids ?? [],
    content_hash: args.p_content_hash,
    previous_content_hash: previous?.content_hash ?? null,
    snapshot: args.p_snapshot,
    change_summary: args.p_change_summary,
    created_at: args.p_created_at
  };
}
