/**
 * Stable string identity for the active hub scope (workspace + project).
 *
 * Used to tag locally-shadowed dashboard data and — crucially — to detect a scope switch
 * mid-mutation: a write captures the scope key it originated under, and a `fetch` that
 * resolves after the operator changed workspace is dropped instead of overwriting (or posting
 * a success notice against) the scope now on screen.
 */
export function scopeKeyOf(
  workspaceId: string | null | undefined,
  projectId: string | null | undefined
): string {
  return `${workspaceId ?? ""}:${projectId ?? ""}`;
}
