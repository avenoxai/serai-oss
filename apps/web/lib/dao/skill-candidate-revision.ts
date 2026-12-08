export const SKILL_CANDIDATE_CONFLICT_MESSAGE = "The skill candidate changed or was removed. Reload and try again.";

/** A zero-row guarded UPDATE means its server-read row is no longer current. */
export function skillCandidateWriteConflict(error: { code?: string } | null, matched: boolean) {
  return error?.code === "PGRST116" || (!error && !matched)
    ? { error: SKILL_CANDIDATE_CONFLICT_MESSAGE, status: 409 as const }
    : undefined;
}
