// Pure, DB-free mapping from a failed claim_agent RPC error to clear, leak-free user copy.
//
// Lives outside the route module because Next.js constrains a `route.ts` file's exports to the
// known handlers (GET/POST/…); exporting an arbitrary helper there fails Next's generated route
// type-check. Keeping it here makes it unit-testable in isolation without a DB or Next runtime.

/** The signal fields Supabase/PostgREST surfaces on a failed RPC. All optional and untrusted. */
export interface ClaimRpcErrorSignal {
  message?: string | null;
  code?: string | null;
  details?: string | null;
}

// The claim_agent SQL function raises with explicit SQLSTATE errcodes (see
// 20260525000100_agent_first_enrollment.sql). We map those to clear, leak-free user copy that
// mirrors AgentEnrollmentError's vocabulary. Code is the primary signal; we also sniff the
// message as a fallback in case a wrapper drops the SQLSTATE. We never echo the raw DB string.
export function claimRpcErrorMessage(error: ClaimRpcErrorSignal | null | undefined): string {
  const code = error?.code?.trim() ?? "";
  const haystack = `${error?.message ?? ""} ${error?.details ?? ""}`.toLowerCase();

  // not_authorized — caller does not own/admin the target workspace (SQLSTATE 42501).
  if (code === "42501" || /not authorized|insufficient privilege|permission denied/.test(haystack)) {
    return "You are not authorized to claim into this workspace.";
  }
  // claim_code_expired — the one-time window closed (SQLSTATE P0003).
  if (code === "P0003" || /expired/.test(haystack)) {
    return "This claim code has expired.";
  }
  // invalid_or_used_claim_code — no pending enrollment for this code (SQLSTATE P0002), or a
  // bare no-rows outcome from the RPC.
  if (
    code === "P0002" ||
    code === "PGRST116" ||
    /already-used|already used|invalid or|no rows|\(or no\) rows|not found/.test(haystack)
  ) {
    return "Claim code not found or already used.";
  }
  // no_target_project — the workspace exists but has nothing to re-home into (SQLSTATE P0004).
  if (code === "P0004" || /no project to re-home|has no project/.test(haystack)) {
    return "No workspace found to claim into.";
  }
  // Fallback: surface that something went wrong without leaking the internal DB error.
  return "Could not claim this agent right now. Try again.";
}
