import { CLAUDE_CODE_POSTTOOL_MATCHER, CLAUDE_CODE_PRETOOL_MATCHER } from "./connect-config.js";
import { harnessEventByCommand } from "./harness-hook.js";
import { HOOK_EVENT_BUDGETS, type HookBudgetEvent } from "./hook-budgets.js";
import type { OnboardSurface } from "./onboard.js";

/**
 * The single source of truth for what the harness *should* look like on disk —
 * the canonical, environment-independent form of every hub-owned config artifact
 * (hooks, MCP registration, memory body). `harness-manifest` hashes these to
 * detect drift; `hub doctor` / `hub update` reconcile against them.
 *
 * The two writers in `connect-config.ts` (`ensureClaudeSettings`,
 * `ensureCodexConfig`) still emit the hook entries inline — but a parity test
 * (`harness-canonical.test.ts`) asserts that what they write normalizes to
 * exactly these entries, so the installer and the drift detector can never
 * silently disagree. If you add a hook event to an installer, add it here too or
 * CI fails.
 */

export interface CanonicalHook {
  /** Hook event name as the surface's config keys it. */
  event: string;
  /** Optional matcher (Claude/Codex). Omitted entries are matcher-less. */
  matcher?: string;
  /**
   * The normalized command: the env-dependent prefix (`hub `/`tsx /abs`/
   * `node /abs`) is stripped, leaving the stable `session-start`/`hook-* --surface X --harness`
   * needle form. This is what gets hashed and compared — so the same harness on
   * a PATH-install box and a dev-tsx box reads as identical, not drifted.
   */
  command: string;
  /**
   * The host `timeout` (seconds) the installer writes beside the command, from the per-event
   * budget table (`hook-budgets.ts`). Present only where it is written; see CANONICAL_HOOKS for
   * why Codex entries carry none.
   */
  timeoutSec?: number;
}

const SESSION_MATCHER = "startup|resume|clear|compact";

/** Claude Code's host timeout for one event, from the single budget table. */
function claudeTimeout(event: HookBudgetEvent): number {
  return HOOK_EVENT_BUDGETS[event].harnessTimeoutSec;
}

/**
 * Canonical hooks per surface, in the exact order the installer writes them so a
 * round-tripped settings.json stays byte-identical. Hermes is intentionally
 * absent: its `serai.json` bakes in machine-specific paths/binding, so its hooks
 * are not part of the deterministic, cross-machine drift bundle (its skills and
 * memory block still are).
 *
 * HUBREV-P4 per-event timeouts. Claude Code entries carry the host `timeout` from the budget
 * table, replacing Claude's implicit defaults (600 s everywhere except UserPromptSubmit, whose
 * 30 s default killed 10 of 18 prompt hooks). Codex entries deliberately carry NONE: Codex hashes
 * the normalized handler — including `timeout` — into each hook's trust identity
 * (codex-rs/hooks/src/engine/discovery.rs `hook_hash`), so writing one flips every trusted Serai
 * hook to "modified" and Codex silently stops running them, the binding PreToolUse gate included,
 * until the operator re-trusts them with `/hooks`. `probeCodexHookTrust` detects only absent trust
 * records, so doctor could not see that outage. Codex hooks are bounded by the in-process deadline
 * (`hook-budgets.ts`) instead; writing Codex timeouts is an operator decision (accept one re-trust).
 */
export const CANONICAL_HOOKS: Partial<Record<OnboardSurface, CanonicalHook[]>> = {
  "claude-code": [
    { event: "SessionStart", matcher: SESSION_MATCHER, command: "session-start --surface claude-code --harness", timeoutSec: claudeTimeout("SessionStart") },
    { event: "UserPromptSubmit", command: "hook-prompt --surface claude-code --harness", timeoutSec: claudeTimeout("UserPromptSubmit") },
    { event: "PreToolUse", matcher: CLAUDE_CODE_PRETOOL_MATCHER, command: "hook-pretool --surface claude-code --harness", timeoutSec: claudeTimeout("PreToolUse") },
    { event: "PostToolUse", matcher: CLAUDE_CODE_POSTTOOL_MATCHER, command: "hook-posttool --surface claude-code --harness", timeoutSec: claudeTimeout("PostToolUse") },
    { event: "Stop", command: "hook-stop --surface claude-code --harness", timeoutSec: claudeTimeout("Stop") },
    { event: "PreCompact", command: "hook-precompact --surface claude-code --harness", timeoutSec: claudeTimeout("PreCompact") },
    { event: "PostCompact", command: "hook-postcompact --surface claude-code --harness", timeoutSec: claudeTimeout("PostCompact") }
  ],
  codex: [
    { event: "SessionStart", matcher: SESSION_MATCHER, command: "session-start --surface codex --harness" },
    { event: "UserPromptSubmit", command: "hook-prompt --surface codex --harness" },
    { event: "PreToolUse", matcher: ".*", command: "hook-pretool --surface codex --harness" },
    { event: "PermissionRequest", matcher: ".*", command: "hook-permission-request --surface codex --harness" },
    { event: "PostToolUse", matcher: ".*", command: "hook-posttool --surface codex --harness" },
    { event: "Stop", command: "hook-stop --surface codex --harness" },
    { event: "SessionEnd", command: "hook-session-end --surface codex --harness" },
    { event: "PreCompact", command: "hook-precompact --surface codex --harness" },
    { event: "PostCompact", command: "hook-postcompact --surface codex --harness" },
    { event: "SubagentStart", command: "hook-subagent-start --surface codex --harness" },
    { event: "SubagentStop", command: "hook-subagent-stop --surface codex --harness" }
  ]
};

/** Surfaces whose hooks are part of the deterministic drift bundle. */
export const HOOK_SURFACES: OnboardSurface[] = ["claude-code", "codex"];

/** The serai hook/bootstrap subcommands, longest-first so a prefix match never wins over a longer token. */
const HOOK_SUBCOMMANDS: string[] = ["session-start", ...Object.keys(harnessEventByCommand)].sort((a, b) => b.length - a.length);

/**
 * Strip the environment-dependent invocation prefix from a hook command so the
 * comparison keys off the stable `session-start`/`hook-* --surface X --harness` needle. Handles
 * all three install shapes (`hub `, an absolute `tsx <src>.ts`, an absolute
 * `node <dist>.js`). Returns the input trimmed if it carries no serai hook
 * subcommand (i.e. it is not one of our hooks).
 */
export function normalizeHookCommand(raw: unknown): string {
  if (typeof raw !== "string") return "";
  let earliest = -1;
  for (const sub of HOOK_SUBCOMMANDS) {
    const idx = raw.indexOf(`${sub} `);
    if (idx >= 0 && (earliest < 0 || idx < earliest)) earliest = idx;
  }
  return earliest >= 0 ? raw.slice(earliest).trim() : raw.trim();
}

/**
 * The stable, hashable JSON for a canonical hook entry. Captures exactly what we
 * treat as drift-relevant: the event, its matcher (null when matcher-less), and
 * the normalized command. A changed matcher, a `--json`→`--harness` flip, or a
 * renamed subcommand all change this string; an env-prefix difference does not.
 *
 * `timeout` joins the shape ONLY when present. An entry without one therefore hashes exactly as
 * it did before timeouts existed, which is what keeps a pre-HUBREV-P4 install classified
 * `stale` (its disk hash still equals the recorded install hash) and auto-healable, rather than
 * `locally-modified` and stuck behind an adoption decision.
 */
export function stableHookShape(input: { event: string; matcher?: string | null; command: string; timeout?: unknown }): string {
  const timeout = typeof input.timeout === "number" && Number.isFinite(input.timeout) ? input.timeout : undefined;
  return JSON.stringify({
    event: input.event,
    matcher: input.matcher ?? null,
    command: normalizeHookCommand(input.command),
    ...(timeout !== undefined ? { timeout } : {})
  });
}
