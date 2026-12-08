/**
 * Keep client-side shell shadows from crossing workspace boundaries. React renders a new active
 * scope before effects can replace data loaded for the old one, so consumers must synchronously
 * hide rows whose loading scope no longer matches.
 */
export function rowsForActiveWorkspace<T>(
  rows: T[],
  loadedWorkspaceId: string | null,
  activeWorkspaceId: string | null
): T[] {
  return loadedWorkspaceId === activeWorkspaceId ? rows : [];
}
