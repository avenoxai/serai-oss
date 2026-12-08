import {
  isReservedSkillVerbName,
  redactAgentVisibleText,
  sha256,
  warRoomPollingConfig,
  cliDispatchHydrationOptions,
  hydrationSectionsForCliCommand,
  CLI_DISPATCH_REQUIRED_REFRESH_SECTIONS,
  type SkillForgeEvaluation,
  type HubStoreHydrationFacetName
} from "@serai/core";
import { harnessEventByCommand } from "../harness-hook.js";
import { runtimeStoreExtras } from "../runtime-store.js";

export function resolveRuntimeId(value: unknown): unknown {
  return typeof value === "string" ? (runtimeStoreExtras.resolveRuntimeId?.(value) ?? value) : value;
}

export function resolveRuntimeSessionId(
  explicit: unknown,
  env: NodeJS.ProcessEnv = process.env
): unknown {
  const explicitSession = typeof explicit === "string" ? explicit.trim() : explicit;
  const ambientSession = env.SERAI_SESSION_ID?.trim();
  const hostNativeSession = env.CLAUDE_CODE_SESSION_ID?.trim()
    || env.CODEX_THREAD_ID?.trim()
    || env.CODEX_SESSION_ID?.trim();
  return resolveRuntimeId(explicitSession || ambientSession || hostNativeSession || undefined);
}

/** Resolve a flag-or-lane correlation id without inventing one. Explicit non-empty values win. */
export function resolveRuntimeCorrelationId(explicit: unknown, ambient: string | undefined): unknown {
  if (typeof explicit === "string") {
    const normalized = explicit.trim();
    if (normalized) return resolveRuntimeId(normalized);
  } else if (explicit !== undefined && explicit !== null) {
    return resolveRuntimeId(explicit);
  }
  return resolveRuntimeId(ambient?.trim() || undefined);
}

export function normalizeRuntimeFlags(
  flags: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env
): Record<string, unknown> {
  return {
    ...flags,
    workspace: resolveRuntimeId(flags.workspace),
    project: resolveRuntimeId(flags.project),
    actor: resolveRuntimeId(flags.actor),
    session: resolveRuntimeSessionId(flags.session, env),
    resourceId: resolveRuntimeId(flags.resourceId),
    documentId: resolveRuntimeId(flags.documentId),
    runId: resolveRuntimeCorrelationId(flags.runId, env.SERAI_RUN_ID),
    scheduleId: resolveRuntimeId(flags.scheduleId),
    taskId: resolveRuntimeCorrelationId(flags.taskId, env.SERAI_TASK_ID),
    contextSource: resolveRuntimeId(flags.contextSource),
    contextSnapshotId: resolveRuntimeId(flags.contextSnapshotId),
    parentRevision: resolveRuntimeId(flags.parentRevision),
    payloadRef: resolveRuntimeId(flags.payloadRef),
    triggerId: resolveRuntimeId(flags.triggerId),
    checkpointId: resolveRuntimeId(flags.checkpointId),
    memberId: resolveRuntimeId(flags.memberId),
    targetActor: resolveRuntimeId(flags.targetActor),
    policyDecisionEventId: resolveRuntimeId(flags.policyDecisionEventId),
    hookEventId: resolveRuntimeId(flags.hookEventId),
    warRoomEventId: resolveRuntimeId(flags.warRoomEventId),
    catalogEntryId: resolveRuntimeId(flags.catalogEntryId),
    installId: resolveRuntimeId(flags.installId),
    bindingId: resolveRuntimeId(flags.bindingId),
    acpSessionId: resolveRuntimeId(flags.acpSessionId)
  };
}

export function isNonexistentFlagError(error: unknown): error is Error & { oclif?: { exit?: number } } {
  return error instanceof Error && error.message.startsWith("Nonexistent flag");
}

/** oclif rejected argv before any command ran: an unknown flag, an unparseable flag value, or a failed option or arg check. */
export function isArgvParseError(error: unknown): error is Error & { oclif?: { exit?: number } } {
  return error instanceof Error && (isNonexistentFlagError(error) || error.message.startsWith("Parsing --") || "parse" in error);
}

/** oclif's parse message on one line, without its tab layout and "See more help" tail. */
export function parseErrorMessage(error: Error): string {
  return error.message.replace(/\s*See more help with --help\s*$/, "").replace(/\s*\n\s*/g, " ").trim();
}

/**
 * A parse error quotes what the caller typed (`Expected an integer but received: <value>`, or the
 * unknown flag token itself), so a credential pasted into the wrong position would be echoed back
 * to the terminal and into any agent transcript reading it. Redact the message in place before
 * anything prints it; text that carries no secret-shaped span comes back unchanged.
 */
export function redactArgvParseError(error: Error): void {
  error.message = redactAgentVisibleText(error.message);
}

/** `--json` was typed as a flag: anything after a bare `--` terminator is a positional, not a flag. */
export function argvRequestsJson(argv: readonly string[]): boolean {
  const terminator = argv.indexOf("--");
  return (terminator < 0 ? argv : argv.slice(0, terminator)).includes("--json");
}

export function printParseError(
  error: Error & { oclif?: { exit?: number } },
  suggestion?: string
): void {
  process.stderr.write(`Error: ${error.message}\n`);
  // A bare "Nonexistent flag" costs a full retry round-trip; naming the nearest real
  // flag turns it into a one-line fix (G094).
  if (suggestion) process.stderr.write(`Did you mean --${suggestion}?\n`);
  process.exitCode = typeof error.oclif?.exit === "number" ? error.oclif.exit : 2;
}

export function isMachineOutputRequested(flags: Record<string, unknown>): boolean {
  return flags.json === true;
}

/**
 * Shell exit status of `hub invoke-tool` for a dispatched invocation envelope.
 *
 * Allowlist, fail closed: only a decision that proves the tool ran (`executed`), or that hands an
 * already-authorised call to the host to run (`host_execution_ticket`), exits 0. Every other
 * decision — `needs_approval`, `blocked`, `failed`, and any value this CLI does not recognise,
 * including a missing or malformed one — exits 1, so `hub invoke-tool ... && next` stops unless
 * execution is proven. The envelope itself is printed unchanged by the caller.
 */
const INVOKE_TOOL_EXIT_ZERO_DECISIONS: ReadonlySet<unknown> = new Set(["executed", "host_execution_ticket"]);

export function invokeToolExitStatus(payload: unknown): 0 | 1 {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return 1;
  return INVOKE_TOOL_EXIT_ZERO_DECISIONS.has((payload as Record<string, unknown>).decision) ? 0 : 1;
}

/**
 * The same allowlist for a payload that nests its one invocation envelope under `invocation`
 * (`hub acp invoke` prints `{ acpSession, capabilitySnapshot, invocation }`). Only the nested
 * decision counts: a missing, malformed or non-object `invocation` exits 1, and a `decision` key
 * anywhere else in the payload is ignored.
 */
export function nestedInvocationExitStatus(payload: unknown): 0 | 1 {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return 1;
  return invokeToolExitStatus((payload as Record<string, unknown>).invocation);
}

/**
 * Exit status the printed payload itself owes, for the verbs whose payload IS one invocation
 * envelope (`invoke-tool`, `invocation-resume`) or nests exactly one (`acp invoke`). `undefined`
 * for every other verb: their payloads are not invocation envelopes, and a `decision` key there
 * means something else.
 *
 * `invocation-resume` prints either the resumed invocation envelope or, when nothing was resumed,
 * a status envelope with no `decision` (`resume_pending`, `resume_denied`, `resume_expired`,
 * `resume_unknown`, `resume_already_executed`, ...) or a `blocked` one (binding mismatch, closed
 * host-command gate). The allowlist reads all of them the same way: only a call this invocation
 * ran (or handed to the host) exits 0. `invocation-status` is a read and claims no status here:
 * a status that was read exits 0 whatever it says.
 */
export function invocationEnvelopeExitStatus(commandVariant: string, payload: unknown): 0 | 1 | undefined {
  if (commandVariant === "invoke-tool" || commandVariant === "invocation-resume") return invokeToolExitStatus(payload);
  if (commandVariant === "acp:invoke" || commandVariant === "acp-invoke") return nestedInvocationExitStatus(payload);
  return undefined;
}

/** Exit status for validation verbs (manifests, skill packages) whose result is a `{ valid }` envelope. */
export function manifestValidationExitStatus(commandVariant: string, payload: unknown): 0 | 1 | undefined {
  if (!["recipes-validate", "recipes:validate", "templates-validate", "templates:validate", "skill-validate"].includes(commandVariant)) {
    return undefined;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return 1;
  return (payload as Record<string, unknown>).valid === true ? 0 : 1;
}

export function commandVariantFor(command: string, argv: string[]): string {
  if (command === "approval" && argv[1] === "decide") return "approval:decide";
  if (command === "approval" && argv[1] === "sweep") return "approval:sweep";
  if (command === "approval" && argv[1] === "deny-stale") return "approval:deny-stale";
  if (command === "approval" && argv[1] === "release-reservation") return "approval:release-reservation";
  if (command === "runs" && argv[1] === "reap") return "runs:reap";
  if (command === "fleet" && argv[1] && !argv[1].startsWith("--")) return `fleet:${argv[1]}`;
  if (command === "cache" && argv[1] && !argv[1].startsWith("--")) return `cache:${argv[1]}`;
  if (command === "lane" && argv[1] && !argv[1].startsWith("--")) return `lane:${argv[1]}`;
  if (command === "tool" && argv[1] === "register") return "tool:register";
  // Lifecycle subcommands are registered under their hyphenated forms (task-complete
  // etc.), not task:<sub>. Delegates naturally generalize `hub task complete` from the
  // working `hub task note`; without this mapping the two-word form dead-ends AFTER
  // auth, failing terminal closeout with a misleading credential error (fleet lanes,
  // 2026-07-11). Map it to the canonical case instead of leaving a trap.
  if (command === "task" && argv[1] && ["complete", "status", "claim", "cancel"].includes(argv[1])) return `task-${argv[1]}`;
  if (command === "task" && argv[1] && !argv[1].startsWith("--")) return `task:${argv[1]}`;
  // The worklog append verb is `hub log`; bare `hub worklog` is the list. Delegates
  // naturally generalize `hub worklog append ...` from the list verb, and the stray
  // positional used to fall through to the LIST path with exit 0 — a false success
  // that reads as "appended" (campaign closeout, 2026-08-06). Map the two-word form
  // to the canonical append verb and mint worklog:<sub> for anything else so command
  // validation rejects it instead of silently listing.
  if (command === "worklog" && argv[1] === "append") return "log";
  if (command === "worklog" && argv[1] && !argv[1].startsWith("--")) return `worklog:${argv[1]}`;
  // Without this mapping `hub tasks list` minted the variant `tasks`, which the registry does
  // not carry (only `tasks-list`/`tasks:list`), so cli-problem re-raised `Command "tasks" needs
  // a subcommand.` whose own hint is `Try: hub tasks list` — a remediation loop that pointed at
  // itself and left run→task discovery with no executable path (delegation lanes, 2026-08-20).
  if (command === "tasks" && argv[1] && !argv[1].startsWith("--")) return `tasks:${argv[1]}`;
  if (command === "memory" && argv[1] && !argv[1].startsWith("--")) return `memory:${argv[1]}`;
  if (command === "extensions" && argv[1] && !argv[1].startsWith("--")) return `extensions:${argv[1]}`;
  if (command === "recipes" && argv[1] && !argv[1].startsWith("--")) return `recipes:${argv[1]}`;
  if (command === "templates" && argv[1] && !argv[1].startsWith("--")) return `templates:${argv[1]}`;
  if (command === "schedules" && argv[1] && !argv[1].startsWith("--")) return `schedules:${argv[1]}`;
  if (command === "dataset" && argv[1] && !argv[1].startsWith("--")) return `dataset:${argv[1]}`;
  if (command === "operation" && argv[1] && !argv[1].startsWith("--")) return `operation:${argv[1]}`;
  if (command === "metrics" && argv[1] && !argv[1].startsWith("--")) return `metrics:${argv[1]}`;
  // Bare `hub hooks` stays the profile/event list; only the read-only `count` sub-verb is minted.
  if (command === "hooks" && argv[1] === "count") return "hooks:count";
  if (command === "acp" && argv[1] && !argv[1].startsWith("--")) return `acp:${argv[1]}`;
  if (command === "seat-template" && argv[1] && !argv[1].startsWith("--")) return `seat-template:${argv[1]}`;
  if (command === "mode" && argv[1] && !argv[1].startsWith("--")) return `mode:${argv[1]}`;
  if (command === "coach" && argv[1] && !argv[1].startsWith("--")) return `coach:${argv[1]}`;
  if (command === "skill-improvements" && argv[1] && !argv[1].startsWith("--")) return `skill-improvements:${argv[1]}`;
  // A14: `skill` is a real parent verb over EIGHT reserved sub-verbs. Before this the registry
  // carried no `skill:*` entry, so `subcommandsFor("skill")` was empty, `validateCliCommand`
  // passed `hub skill find deploy` clean, and dispatch fell through to the PROPOSE path — a read
  // minted a durable candidate named `agent-generated-skill` (W2 seam map §1). Only the eight
  // reserved names mint a variant; any other positional stays on `skill`, where it is a
  // slug-or-query LOAD and never a write.
  if (command === "skill" && argv[1] && isReservedSkillVerbName(argv[1])) return `skill:${argv[1]}`;
  if (command === "vault" && argv[1] && !argv[1].startsWith("--")) return `vault:${argv[1]}`;
  if (command === "tuning" && argv[1] && !argv[1].startsWith("--")) return `tuning:${argv[1]}`;
  if (command === "bench-l2" && argv[1] && !argv[1].startsWith("--")) return `bench-l2:${argv[1]}`;
  if (command === "bench-cycle" && argv[1] && !argv[1].startsWith("--")) return `bench-cycle:${argv[1]}`;
  if (command === "docs" && argv[1] && !argv[1].startsWith("--")) return `docs:${argv[1]}`;
  if (command === "mcp" && argv[1] && !argv[1].startsWith("--")) return `mcp:${argv[1]}`;
  return command;
}

export function hydrationEventNameForCliCommand(command: string, flags: Record<string, unknown>): string | undefined {
  if (!command.startsWith("hook-")) return undefined;
  return harnessEventByCommand[command] ?? (typeof flags.event === "string" ? flags.event : undefined);
}

/**
 * Bounded fallback diet for a dispatch label that core's `CLI_COMMAND_SECTIONS` map does not cover
 * (F-CLI-DISPATCH-MISSING-HYDRATION-DIETS-001). `commandVariantFor` mints colon/dash subcommand
 * labels — `skill-improvements:list`, `recipes:import`, `templates:install`, `bench-l2:run`,
 * `tool:register`, `runs:reap`, … — and several have NO entry in the core diet, so
 * `cliDispatchHydrationOptions(label).sections` is `undefined`. An undefined section list makes the
 * runtime store refresh EVERY facet = full-workspace hydration, which times out on a large
 * workspace (prod risk). Rather than let a real dispatch label pull the whole workspace, resolve a
 * BOUNDED diet: the parent command's diet when the label is a `parent:subcommand` variant, else the
 * required-refresh set (the identity/policy/execution facets a command needs to act safely). The
 * proper long-term home for these is core's `CLI_COMMAND_SECTIONS`; this CLI-side net guarantees no
 * label ever triggers whole-workspace hydration even when that map lags behind a new subcommand.
 */
export function fallbackDispatchHydrationSections(
  command: string,
  input: { eventName?: string } = {}
): HubStoreHydrationFacetName[] {
  if (command === "reconcile-delegation" || command === "reconcile-delegation:apply") {
    return [
      "kernel",
      "execution",
      "receipts",
      "versionLedger",
      "scratchpad",
      "skills",
      "goals",
      "host",
      "capabilities"
    ];
  }
  const colon = command.indexOf(":");
  if (colon > 0) {
    const parentDiet = hydrationSectionsForCliCommand(command.slice(0, colon), input);
    if (parentDiet && parentDiet.length) return [...parentDiet];
  }
  return [...CLI_DISPATCH_REQUIRED_REFRESH_SECTIONS];
}

/**
 * The closeout verbs whose hydration is latency-bounded and degrade-tolerant. Every genuine
 * end-of-session/compaction closeout belongs here: they run at the moment the agent is trying to
 * finish, so a cold network hydration is charged directly to the operator's exit latency, and their
 * broad evidence facets are all best-effort. Kept as a named set — not an inline `||` chain —
 * because `hook-session-end` was added as a fourth closeout verb (CD-7) and silently missed the
 * inline guard, which made it the one closeout that failed closed on a transient facet error.
 */
const CLOSEOUT_HYDRATION_BOUND_COMMANDS = new Set<string>([
  "hook-stop",
  "hook-session-end",
  "hook-precompact"
]);

const BOOTSTRAP_HYDRATION_BOUND_COMMANDS = new Set<string>(["session-start"]);

/**
 * `cliDispatchHydrationOptions` with the bounded-fallback net applied: when the core diet map has no
 * entry for `command` (so `sections` would be `undefined` → full-workspace hydration), substitute
 * `fallbackDispatchHydrationSections`. Closeout bounds and fleet requirements are resolved before
 * deriving the retry budget from the final hydration budget. Every dispatch site routes through
 * this so no label can silently fall into whole-workspace hydration.
 */
// Resume/status need the same tool catalog + approval + receipt facets as invoke-tool. Keep the
// new top-level verbs on that proven bounded diet without widening the core registry shared by
// another fleet lane. The five remote-host fleet verbs route their SSH/git spawns through
// invokeToolThroughHub, so a bare `kernel` diet would evaluate policy/approvals/receipts
// against facets that were never hydrated on the live store.
// Exported so the contract test can pin the precondition the fleet-preflight override depends
// on: every preflight verb must also sit in this map, or its base carries no diet at all.
export const GOVERNED_INVOKE_DIET_COMMANDS: ReadonlySet<string> = new Set([
  "invoke-host-command",
  "invocation-resume",
  "invocation-status",
  "ticket-finalize",
  "ticket-show",
  // One governed `hub.register_trigger` call: its core label diet (kernel/execution/receipts)
  // names neither the tool catalog nor policy, which the router's phase-one decision reads.
  "trigger-register",
  // One governed call each (`hub.record_seat_profile_event`, `hub.bind_agent_to_seat`,
  // `hub.revoke_agent_registration`): their core label diet (kernel/workspace/receipts) names
  // neither the tool catalog nor policy either.
  "seat-profile-event",
  "bind-agent",
  "revoke-binding",
  // Same for `hub.create_seat_profile` (kernel/workspace/receipts) and for the two resource-crew
  // tools (`hub.create_resource_crew`, `hub.add_resource_crew_member`): their audience-write diet
  // names neither the catalog nor policy, and the invoke diet already carries resourceAudience.
  "seat-profile",
  "create-crew",
  "add-crew-member",
  "fleet:hosts",
  "fleet:sync",
  "fleet:onboard",
  "fleet:remote",
  "fleet:collect"
]);

// Recovery verbs that borrow the governed invoke diet but read approvals (and, for a sealed
// replay, key material) before phase two. Recorded by apps/cli/test/invocation-resume.test.ts.
export const RECOVERY_PREFLIGHT_FACETS: Readonly<Record<string, readonly HubStoreHydrationFacetName[]>> = {
  "invocation-resume": ["approvals", "encryption"],
  "invocation-status": ["approvals", "encryption"],
  "ticket-show": ["approvals"],
  "ticket-finalize": ["approvals"]
};

export const FLEET_REMOTE_PREFLIGHT_COMMANDS: ReadonlySet<string> = new Set([
  "fleet:hosts",
  "fleet:sync",
  "fleet:onboard",
  "fleet:remote",
  "fleet:collect"
]);

/**
 * Resolve the final bounded hydration options for an already-selected `hydrationCommand`.
 *
 * Ordering is the contract (CD-37): the bounded-fallback net runs FIRST and unconditionally, and
 * every label-specific override then layers on top of an ALREADY bounded diet. Running a
 * special-case branch first is what produced both known instances of this bug — the closeout branch
 * returned `sections: undefined` (over-hydration, the whole workspace) and the fleet-preflight
 * branch shipped a two-element `[approvals, encryption]` diet (under-hydration) whenever `base`
 * carried no diet of its own.
 *
 * Exported as a seam because no registered label reaches the undieted preflight case today (all
 * five preflight verbs also sit in GOVERNED_INVOKE_DIET_COMMANDS, so their base is invoke-tool's
 * diet). The ordering is only observable with an undieted `base`, which is exactly the case a
 * future preflight verb would hit.
 */
export function boundDispatchHydrationOptions(
  command: string,
  hydrationCommand: string,
  base: ReturnType<typeof cliDispatchHydrationOptions>,
  input: { eventName?: string } = {}
): ReturnType<typeof cliDispatchHydrationOptions> {
  // An undefined/empty section list makes the runtime store refresh EVERY facet = full-workspace
  // hydration. Bound it before anything else reads `bounded.sections`.
  let bounded = base.sections && base.sections.length
    ? base
    : { ...base, sections: fallbackDispatchHydrationSections(hydrationCommand, input) };
  const recoveryFacets = Object.hasOwn(RECOVERY_PREFLIGHT_FACETS, command) ? RECOVERY_PREFLIGHT_FACETS[command] : undefined;
  if (recoveryFacets) {
    // Resume/status/ticket verbs look their approval up in the snapshot BEFORE any governed invoke
    // reaches its phase-two refresh; resume/status then open the sealed replay input
    // (tool-router/recovery.ts readPersistedInvocation: encryptedPayloads + keyRecords). The
    // borrowed invoke-tool phase-one diet names neither, so on the live store every handle read as
    // `resume_unknown` / an unknown ticket. Additive on top of the bounded diet, like fleet preflight.
    bounded = {
      ...bounded,
      sections: [...new Set([...(bounded.sections ?? []), ...recoveryFacets])],
      requiredSections: [...new Set([...bounded.requiredSections, ...recoveryFacets])]
    };
  }
  if (FLEET_REMOTE_PREFLIGHT_COMMANDS.has(command)) {
    // Fleet preflight validates a supplied approval and may recover a completed encrypted host
    // result before invokeToolThroughHub reaches its conditional phase-two refresh. A cold CLI
    // therefore needs these two facets in its initial cumulative projection; receipts already
    // belong to the invoke-tool phase-one diet. Additive on top of the bounded diet, never a
    // replacement for it.
    bounded = {
      ...bounded,
      sections: [...new Set([...(bounded.sections ?? []), "approvals", "encryption"])] as HubStoreHydrationFacetName[],
      requiredSections: [...new Set([...bounded.requiredSections, "approvals", "encryption"])] as HubStoreHydrationFacetName[]
    };
  }
  // Closeout and bootstrap share a bounded optional-read budget. Closeout requires identity;
  // context bootstrap keeps every authority section in its shared declaration. The normal
  // closeout path stays on the mirror and pays no network hydration at all.
  // Current hook labels already resolve through a direct diet or their known harness event;
  // core also bounds synthetic unknown hooks defensively, so they do not use this fallback.
  if (CLOSEOUT_HYDRATION_BOUND_COMMANDS.has(hydrationCommand) || BOOTSTRAP_HYDRATION_BOUND_COMMANDS.has(hydrationCommand)) {
    bounded = {
      ...bounded,
      requiredSections: bounded.contextReadRequirements
        ? [...bounded.contextReadRequirements.requiredSections]
        : ["kernel"],
      hydrationBudgetMs: 8_000,
      quietDegrade: true
    };
  }
  // Only the final resolved budget may bound the retry, including time spent in backoff.
  // Keep this after every label-specific override so a later override cannot restart the clock.
  return bounded.transientRetry
    ? { ...bounded, transientRetry: { ...bounded.transientRetry, budgetMs: bounded.hydrationBudgetMs } }
    : bounded;
}

export function cliDispatchHydrationOptionsForLabel(
  command: string,
  input: { eventName?: string; lifecycle?: string; machineOutput?: boolean; verbose?: boolean; include?: unknown; resourceKind?: unknown; contextSnapshotId?: unknown; taskScoped?: boolean; noSkillReason?: unknown; skillCloseoutUnavailable?: unknown } = {}
): ReturnType<typeof cliDispatchHydrationOptions> {
  const hydrationCommand = GOVERNED_INVOKE_DIET_COMMANDS.has(command) ? "invoke-tool" : command;
  return boundDispatchHydrationOptions(
    command,
    hydrationCommand,
    cliDispatchHydrationOptions(hydrationCommand, input),
    input
  );
}

// Verb/positional location lives in a dependency-free module so every handler can import it
// without pulling the runtime store in; re-exported here for existing dispatch callers.
export { locateVerbTokens, positionalAfterVerb, verbArgvStart } from "./verb-argv.js";

/** The active-role gate needs identity rows, but task dialogue does not need sessions. */
export function activeRoleKernelHydrationOptions(
  hydration?: { skipSessionWindow?: boolean; quietDegrade?: boolean; forceFresh?: boolean }
): {
  sections: HubStoreHydrationFacetName[];
  requiredSections: HubStoreHydrationFacetName[];
  skipSessionWindow?: boolean;
  quietDegrade?: boolean;
  forceFresh?: boolean;
} {
  return {
    sections: ["kernel"],
    requiredSections: ["kernel"],
    ...(hydration?.forceFresh ? { forceFresh: true } : {}),
    ...(hydration?.skipSessionWindow ? { skipSessionWindow: true } : {}),
    ...(hydration?.quietDegrade ? { quietDegrade: true } : {})
  };
}


/** Largest delay a Node timer honours; anything above it fires after 1 ms instead. */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * `setTimeout` for a delay that may exceed what one timer can span (2^31-1 ms, about 24.8
 * days): a TTL- or flag-derived wait above that overflows and fires after 1 ms. The delay is
 * armed in bounded slices and the callback runs once, after the last one. Slices are counted
 * rather than re-read from the clock, so a frozen or stepped clock cannot spin or strand it.
 * A non-finite or negative delay fires on the next timer turn, like `setTimeout(callback, 0)`.
 */
export function setLongTimeout(callback: () => void, delayMs: number): { clear: () => void } {
  let remainingMs = Number.isFinite(delayMs) ? Math.max(0, delayMs) : 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cleared = false;
  const arm = (): void => {
    const sliceMs = Math.min(remainingMs, MAX_TIMER_DELAY_MS);
    remainingMs -= sliceMs;
    timer = setTimeout(() => {
      if (cleared) return;
      if (remainingMs > 0) arm();
      else callback();
    }, sliceMs);
  };
  arm();
  return {
    clear: () => {
      cleared = true;
      clearTimeout(timer);
    }
  };
}

// Blocking-loop plumbing for `task ask --wait` / `task watch` (ADR delegation-bridge.v1).
// The sleep timer stays ref'd so polling remains alive between ticks, then clears on wake.
export function createPollWaiter(pollSecondsFlag: unknown) {
  let interrupted = false;
  let wake: (() => void) | undefined;
  const onSigint = () => {
    interrupted = true;
    wake?.();
  };
  process.once("SIGINT", onSigint);
  const intervalMs = (startedAtMs: number): number => {
    if (pollSecondsFlag !== undefined) {
      const seconds = Number(pollSecondsFlag);
      if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("--pollSeconds must be a positive number of seconds.");
      return Math.max(100, seconds * 1000);
    }
    const elapsed = Date.now() - startedAtMs;
    const base = elapsed < warRoomPollingConfig.fastWindowMs ? warRoomPollingConfig.fastIntervalMs : warRoomPollingConfig.slowIntervalMs;
    return base + Math.floor(Math.random() * warRoomPollingConfig.jitterMs);
  };
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      // `--pollSeconds` has no upper bound, so the interval can exceed what one timer spans.
      const timer = setLongTimeout(() => {
        wake = undefined;
        resolve();
      }, ms);
      wake = () => {
        timer.clear();
        wake = undefined;
        resolve();
      };
      if (interrupted) wake();
    });
  return {
    isInterrupted: () => interrupted,
    intervalMs,
    sleep,
    done: () => {
      process.removeListener("SIGINT", onSigint);
    }
  };
}

export function resolveModeScopeFlag(value: unknown, projectId?: string): "workspace" | "project" | "session" {
  if (value === undefined || value === null || value === "") return projectId ? "project" : "workspace";
  const candidate = String(value);
  if (candidate === "workspace" || candidate === "project" || candidate === "session") return candidate;
  throw new Error(`--scope must be one of: workspace, project, session (got "${candidate}").`);
}

export function surfaceFlagWasProvided(): boolean {
  return flagWasProvided("surface");
}

export function projectFlagWasProvided(): boolean {
  return flagWasProvided("project");
}

export function workspaceFlagWasProvided(): boolean {
  return flagWasProvided("workspace");
}

export function actorFlagWasProvided(): boolean {
  return flagWasProvided("actor");
}

export function flagWasProvided(name: string): boolean {
  const argv = process.argv.slice(2);
  const terminator = argv.indexOf("--");
  return (terminator < 0 ? argv : argv.slice(0, terminator))
    .some((arg) => arg === `--${name}` || arg.startsWith(`--${name}=`));
}

function summarizeIds(ids: readonly string[] | undefined, limit = 8) {
  const values = ids ?? [];
  return {
    count: values.length,
    sample: values.slice(0, limit),
    truncated: values.length > limit
  };
}

export function compactSkillForgeEvaluation(evaluation: SkillForgeEvaluation) {
  return {
    generatedAt: evaluation.generatedAt,
    workspaceId: evaluation.workspaceId,
    projectId: evaluation.projectId,
    actorId: evaluation.actorId,
    surface: evaluation.surface,
    task: evaluation.task,
    decision: {
      action: evaluation.decision.action,
      shouldCreateCandidate: evaluation.decision.shouldCreateCandidate,
      confidence: evaluation.decision.confidence,
      rationale: evaluation.decision.rationale,
      noSkillReason: evaluation.decision.noSkillReason,
      targetSkillId: evaluation.decision.targetSkillId,
      targetSkillName: evaluation.decision.targetSkillName,
      candidateName: evaluation.decision.candidateName,
      signalKinds: evaluation.decision.signals.map((signal) => signal.kind),
      sourceReceiptIds: summarizeIds(evaluation.decision.sourceReceiptIds),
      supportFileCount: evaluation.decision.supportFiles.length
    },
    recommendation: evaluation.recommendation
      ? {
          suggestedAction: evaluation.recommendation.suggestedAction,
          tier: evaluation.recommendation.tier,
          confidence: evaluation.recommendation.confidence,
          noSkillReason: evaluation.recommendation.noSkillReason,
          sourceReceiptIds: summarizeIds(evaluation.recommendation.evidence.sourceReceiptIds)
        }
      : undefined,
    receipt: {
      id: evaluation.receipt.id,
      toolName: evaluation.receipt.toolName,
      status: evaluation.receipt.status
    },
    policy: evaluation.policy
  };
}

export function compactSkillForgeAggregatePayload(payload: {
  clusters: Array<{
    id: string;
    recommendedAction: string;
    observationCount: number;
    sessionCount: number;
    actorIds: readonly string[];
    observationIds: readonly string[];
  }>;
  persisted: number;
  crossActorArtifacts: unknown[];
  policy: {
    cadence: string;
    noGenerativeModel: boolean;
  };
}) {
  return {
    persisted: payload.persisted,
    clusterCount: payload.clusters.length,
    clusters: payload.clusters.map((cluster) => ({
      id: cluster.id,
      recommendedAction: cluster.recommendedAction,
      observationCount: cluster.observationCount,
      sessionCount: cluster.sessionCount,
      actorCount: Array.isArray(cluster.actorIds) ? cluster.actorIds.length : undefined,
      observationIds: summarizeIds(Array.isArray(cluster.observationIds) ? cluster.observationIds.map(String) : [])
    })),
    crossActorArtifactCount: payload.crossActorArtifacts.length,
    crossActorArtifacts: payload.crossActorArtifacts,
    policy: payload.policy
  };
}
