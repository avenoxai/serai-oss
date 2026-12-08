/**
 * Resolve the session a CLI invocation belongs to.
 *
 * `--session` is optional by design (P0.R1: never force a fixture id onto an unattributed
 * run). The cost of that, measured 2026-07-25: 4,728 of 6,119 hub-verb receipts carried
 * `session_id = NULL` against 0.07% of non-hub receipts — every agent-chosen verb was 100%
 * unattributed, and the only fully-attributed verb was the hook-fired one that gets its id
 * from the hook payload. The adoption funnel is computed per session, so 77% of real hub
 * usage was invisible to it and read as "sessions that never touched the hub".
 *
 * The id already exists for session-bound callers: an explicit lane session may export
 * `SERAI_SESSION_ID`, Claude Code exports `CLAUDE_CODE_SESSION_ID`, and Codex exports a stable
 * `CODEX_THREAD_ID` plus a process-session fallback. Fleet lanes do not inherit the orchestrator's
 * parent session. Falling back to a real host carrier is not forcing a fixture id, so P0.R1 is
 * preserved: an invocation with neither an explicit flag nor an ambient session still records
 * NULL rather than inventing one.
 *
 * Precedence: explicit `--session` > ambient `SERAI_SESSION_ID` > host-native
 * `CLAUDE_CODE_SESSION_ID` > `CODEX_THREAD_ID` > `CODEX_SESSION_ID` > unattributed. Claude's
 * carrier deliberately wins over inherited Codex carriers when Claude Code is launched from a
 * Codex task; otherwise nested Claude work would be mislabeled as the parent Codex thread.
 */
export function resolveSessionId(
  flagValue: unknown,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  if (flagValue !== undefined && flagValue !== null) {
    const explicit = String(flagValue).trim();
    if (explicit) return explicit;
  }
  const ambient = env.SERAI_SESSION_ID?.trim();
  if (ambient) return ambient;
  const hostNative = env.CLAUDE_CODE_SESSION_ID?.trim()
    || env.CODEX_THREAD_ID?.trim()
    || env.CODEX_SESSION_ID?.trim();
  return hostNative ? hostNative : undefined;
}

export type SessionIdentitySource = "flag" | "env-serai" | "env-host" | "none";

export interface ResolvedSessionIdentity {
  id: string | null;
  source: SessionIdentitySource;
}

/** Resolve both the session id and the carrier that supplied it for bootstrap envelopes. */
export function resolveSessionIdentity(
  flagValue: unknown,
  env: NodeJS.ProcessEnv = process.env,
  explicitFlagProvided = false
): ResolvedSessionIdentity {
  const flagSession = flagValue !== undefined && flagValue !== null
    ? String(flagValue).trim()
    : "";
  if (explicitFlagProvided && flagSession) return { id: flagSession, source: "flag" };

  const seraiSession = env.SERAI_SESSION_ID?.trim();
  if (seraiSession) return { id: seraiSession, source: "env-serai" };

  const hostSession = env.CLAUDE_CODE_SESSION_ID?.trim()
    || env.CODEX_THREAD_ID?.trim()
    || env.CODEX_SESSION_ID?.trim();
  if (hostSession) return { id: hostSession, source: "env-host" };

  // Direct handler and harness callers can supply an already-resolved session value without
  // preserving argv. The public vocabulary has no payload source, so report that explicit
  // transport input as a flag rather than losing the id.
  if (flagSession) return { id: flagSession, source: "flag" };
  return { id: null, source: "none" };
}
