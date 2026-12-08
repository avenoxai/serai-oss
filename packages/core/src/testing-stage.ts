// Internal-testing stage: the hub's "we are still dogfooding this" feature flag.
//
// While the stage is ON, every governed surface tells its agent — loudly, at session
// start and again at the moments friction actually happens — that the hub itself is
// under test and that logging friction is part of the job, not an optional courtesy.
// The point is data: the scratchpad and tool-issue intake only fill up if agents are
// told, repeatedly and specifically, that filling them is expected.
//
// Where the flag lives: `AgentHarnessProfile.rules.testingStage`. That is the durable,
// workspace/project-scoped, receipted-and-versioned jsonb the harness profile already
// carries `mode`, `skillsMode`, and `coach` in — so flipping it needs no migration and
// takes effect for every surface (Claude Code, Codex, Hermes, OpenClaw, MCP) at once.
// `SERAI_TESTING_STAGE` is a local override for a laptop or a CI run that wants the
// stage on/off without touching hub state.
//
// FAIL-QUIET BY DEFAULT: an unset flag resolves to OFF. A workspace that never opted in
// must never get testing-stage nagging — the loud copy below is for us, during our own
// internal testing stage, not for a customer's agents.
//
// Deliberately pure and dependency-free (types only, no store, no dataset traversal) so
// it is free to import into the slim CLI hook bundle and trivial to unit test — the same
// discipline apps/web/lib/access-control.ts follows for the pre-launch gate.

import type { AgentHarnessProfile, AgentSurface, ContextTestingStage, HubDataset, UUID } from "./types.js";

/** Env override; recognized on every surface that resolves the stage. */
export const TESTING_STAGE_ENV = "SERAI_TESTING_STAGE";

/** Reports per session the briefing asks for when the profile does not set its own target. */
export const DEFAULT_TESTING_STAGE_MIN_NOTES = 2;

/** How many tool calls apart the per-prompt reinforcement may repeat within one session. */
export const DEFAULT_TESTING_STAGE_NUDGE_EVERY_N = 12;

/** Sessionless hosts may still prove compliance through a recent note from the same actor. */
export const DEFAULT_TESTING_STAGE_SESSIONLESS_LOOKBACK_MS = 6 * 60 * 60 * 1_000;

/**
 * Shape stored under `AgentHarnessProfile.rules.testingStage`. Derived from the entity
 * rather than redeclared, so the durable jsonb contract has exactly one definition.
 */
export type TestingStageRules = NonNullable<AgentHarnessProfile["rules"]["testingStage"]>;

/**
 * Resolved, fully-defaulted stage config. `enabled: false` means every renderer stays
 * silent. Aliases the context-layer type so the bundle field and this module's inputs are
 * the same contract rather than two shapes that can drift.
 */
export type TestingStageConfig = ContextTestingStage;

export const TESTING_STAGE_OFF: TestingStageConfig = {
  enabled: false,
  minNotesPerSession: DEFAULT_TESTING_STAGE_MIN_NOTES,
  nudgeEveryNToolCalls: DEFAULT_TESTING_STAGE_NUDGE_EVERY_N,
  source: "default"
};

export type TestingStageEnv = Record<string, string | undefined>;

export interface TestingStageActivity {
  governedToolCallCount: number;
  writeRiskReceiptCount: number;
}

/**
 * Parse the env override. Returns undefined when unset/blank so the durable hub flag
 * stays authoritative — only an explicit value overrides it. Anything unrecognized is
 * treated as "not set" rather than as "on", so a typo cannot silently switch the stage
 * on for a workspace that never asked for it.
 */
export function parseTestingStageOverride(raw: string | null | undefined): boolean | undefined {
  if (typeof raw !== "string") return undefined;
  const value = raw.trim().toLowerCase();
  if (value === "") return undefined;
  if (value === "1" || value === "true" || value === "on" || value === "yes") return true;
  if (value === "0" || value === "false" || value === "off" || value === "no") return false;
  return undefined;
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function normalizeLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const label = value.trim().replace(/\s+/g, " ").slice(0, 120);
  return label.length ? label : undefined;
}

/**
 * Resolve the stage from the durable harness-profile rules plus the env override.
 *
 * Precedence: env override (either direction) > durable `rules.testingStage.enabled` >
 * off. The tuning knobs (label, counts) always come from the profile, so an env override
 * that switches the stage ON still honors whatever the hub configured for it.
 */
export function resolveTestingStage(input: {
  profile?: Pick<AgentHarnessProfile, "rules"> | undefined;
  env?: TestingStageEnv;
  activity?: TestingStageActivity;
} = {}): TestingStageConfig {
  const rules = input.profile?.rules.testingStage;
  // Runtime callers normally have a profile but no explicit env bag. Falling
  // back to process.env here makes the documented local override reachable on
  // those real paths; an explicit env object remains the deterministic test/host
  // boundary and can deliberately suppress inheritance with `{}`.
  const runtimeEnv = input.env ?? (typeof process !== "undefined" ? process.env : {});
  const override = parseTestingStageOverride(runtimeEnv[TESTING_STAGE_ENV]);
  const enabled = override ?? rules?.enabled ?? false;
  if (!enabled) {
    return { ...TESTING_STAGE_OFF, source: override === false ? "env" : rules ? "profile" : "default" };
  }
  const configuredMinimum = clamp(rules?.minNotesPerSession, 0, 10, DEFAULT_TESTING_STAGE_MIN_NOTES);
  const minNotesPerSession = input.activity
    ? effectiveTestingStageMinimum(configuredMinimum, input.activity)
    : configuredMinimum;
  return {
    enabled: true,
    label: normalizeLabel(rules?.label),
    minNotesPerSession,
    nudgeEveryNToolCalls: clamp(rules?.nudgeEveryNToolCalls, 1, 100, DEFAULT_TESTING_STAGE_NUDGE_EVERY_N),
    source: override === true ? "env" : "profile"
  };
}

/**
 * Scale dogfood mutation pressure to demonstrated session activity. A short read-only
 * inspection owes no synthetic write; sustained tool use or actual write-risk work ramps
 * toward the configured ceiling. The configured value remains an upper bound.
 */
export function effectiveTestingStageMinimum(
  configuredMinimum: number,
  activity: TestingStageActivity
): number {
  const ceiling = clamp(configuredMinimum, 0, 10, 0);
  const governedCalls = clamp(activity.governedToolCallCount, 0, Number.MAX_SAFE_INTEGER, 0);
  const writeRiskReceipts = clamp(activity.writeRiskReceiptCount, 0, Number.MAX_SAFE_INTEGER, 0);
  if (ceiling === 0 || (governedCalls < 3 && writeRiskReceipts === 0)) return 0;
  const callTarget = governedCalls < 3 ? 0 : 1 + Math.floor((governedCalls - 3) / 5);
  return Math.min(ceiling, Math.max(callTarget, writeRiskReceipts));
}

/** Read the stage straight off `process.env` with no durable profile in hand. */
export function testingStageFromEnv(
  env: TestingStageEnv = typeof process !== "undefined" ? process.env : {}
): TestingStageConfig {
  return resolveTestingStage({ env });
}

/**
 * How many scratchpad-backed notes this session has already produced — the signal the
 * reinforcement and closeout renderers throttle on, so an agent that IS reporting never
 * gets nagged. Counts tool-issue reports too: they land in the same table under an
 * `area: "tool:…"` prefix and are the same contribution.
 *
 * Kept here (a plain filter over the snapshot) rather than in scratchpad.ts so the hook
 * path can count without pulling the scratchpad write machinery into the slim bundle.
 */
export function countTestingStageNotesForSession(
  dataset: Pick<HubDataset, "scratchpadNotes">,
  input: {
    workspaceId: UUID;
    sessionId?: string;
    actorId?: UUID;
    now?: string;
    sessionlessLookbackMs?: number;
  }
): number {
  const notes = dataset.scratchpadNotes ?? [];
  const sessionId = input.sessionId?.trim();
  if (sessionId) {
    return notes.filter(
      (note) => note.workspaceId === input.workspaceId && note.sessionId === sessionId
    ).length;
  }
  const actorId = input.actorId?.trim();
  if (!actorId) return 0;
  const nowMs = Date.parse(input.now ?? new Date().toISOString());
  const requestedLookback = input.sessionlessLookbackMs ?? DEFAULT_TESTING_STAGE_SESSIONLESS_LOOKBACK_MS;
  const lookbackMs = Number.isFinite(requestedLookback) ? Math.max(0, requestedLookback) : 0;
  if (!Number.isFinite(nowMs) || lookbackMs === 0) return 0;
  const cutoffMs = nowMs - lookbackMs;
  return notes.filter((note) => {
    if (note.workspaceId !== input.workspaceId || note.createdBy !== actorId) return false;
    const createdAtMs = Date.parse(note.createdAt);
    return Number.isFinite(createdAtMs) && createdAtMs >= cutoffMs && createdAtMs <= nowMs;
  }).length;
}

/** Read-only activity projection used whenever a session-scoped stage target is rendered. */
export function testingStageActivityForSession(
  dataset: Pick<HubDataset, "hookEvents" | "receipts">,
  input: { workspaceId: UUID; sessionId?: string }
): TestingStageActivity {
  const sessionId = input.sessionId?.trim();
  if (!sessionId) return { governedToolCallCount: 0, writeRiskReceiptCount: 0 };
  const inSession = (record: { workspaceId: UUID; sessionId?: string }) =>
    record.workspaceId === input.workspaceId && record.sessionId === sessionId;
  return {
    governedToolCallCount: (dataset.hookEvents ?? []).filter(
      (event) => inSession(event) && event.eventName === "PostToolUse"
    ).length,
    writeRiskReceiptCount: (dataset.receipts ?? []).filter(
      (receipt) => inSession(receipt) && (receipt.riskLevel === "write" || receipt.riskLevel === "destructive")
    ).length
  };
}

/** Hook-event metadata key stamping which reinforcement bucket a prompt already spent. */
export const TESTING_STAGE_REINFORCEMENT_BUCKET_KEY = "testingStageReinforcementBucket";

/**
 * Should this prompt carry a reinforcement line, and which bucket does it spend?
 *
 * Throttled on TOOL CALLS, not prompts: a long session of real work earns a restatement,
 * three quick clarifying messages do not. The first fires after `nudgeEveryNToolCalls`
 * calls, the next at twice that, and so on. Each bucket is spent at most once — the
 * emitting prompt stamps its bucket into hook-event metadata, so two prompts landing at
 * the same tool count (a user sending two messages back to back) cannot double-nudge.
 *
 * Returns undefined when the stage is off, when the session is at/over target already, or
 * when no fresh bucket is due.
 */
export function nextTestingStageReinforcementBucket(
  dataset: Pick<HubDataset, "hookEvents">,
  input: {
    config: TestingStageConfig;
    workspaceId: UUID;
    sessionId?: string;
    notesThisSession: number;
  }
): number | undefined {
  const { config } = input;
  if (!config.enabled) return undefined;
  if (input.notesThisSession >= config.minNotesPerSession) return undefined;
  const sessionId = input.sessionId?.trim();
  if (!sessionId) return undefined;
  const sessionEvents = (dataset.hookEvents ?? []).filter(
    (event) => event.workspaceId === input.workspaceId && event.sessionId === sessionId
  );
  const toolCalls = sessionEvents.filter((event) => event.eventName === "PostToolUse").length;
  const bucket = Math.floor(toolCalls / config.nudgeEveryNToolCalls);
  if (bucket < 1) return undefined;
  const spent = sessionEvents.some(
    (event) => event.metadata?.[TESTING_STAGE_REINFORCEMENT_BUCKET_KEY] === bucket
  );
  return spent ? undefined : bucket;
}

// ---------------------------------------------------------------------------
// Rendering — the copy agents actually read.
// ---------------------------------------------------------------------------

export type TestingStageTransport = "cli" | "mcp";

/**
 * Which call flavor an agent on this surface can actually make. Filesystem harnesses drive
 * the `hub` CLI verb; desktop/MCP clients call the tool. Getting this wrong is not cosmetic
 * — it hands an agent a command it has no way to run.
 */
export function testingStageTransportForSurface(surface: AgentSurface | undefined): TestingStageTransport {
  return surface === "claude-code" || surface === "codex" || surface === "hermes" ||
    surface === "openclaw" || surface === "cli" || surface === "skill"
    ? "cli"
    : "mcp";
}

interface StageCalls {
  write: string;
  report: string;
  list: string;
}

function callsFor(transport: TestingStageTransport): StageCalls {
  if (transport === "mcp") {
    return {
      write: "`hub_scratchpad_write`",
      report: "`hub_report_tool_issue`",
      list: "`hub_scratchpad_list`"
    };
  }
  return {
    write: 'hub scratchpad write --kind <friction|bug|improvement|idea|praise> --area "<hub part>" --content "<note>"',
    report: 'hub report-tool-issue --tool "<native-or-MCP identifier>" --content "<what happened>"',
    list: "hub scratchpad list"
  };
}

/**
 * The report call with a known tool name already filled in. Built per transport rather than
 * patched into the generic string, so the placeholder wording in {@link callsFor} can change
 * without silently breaking the filled-in form.
 */
function reportCallForTool(transport: TestingStageTransport, toolName: string): string {
  return transport === "mcp"
    ? `\`hub_report_tool_issue\` (toolName: ${toolName})`
    : `hub report-tool-issue --tool "${toolName}" --content "<what happened>"`;
}

/**
 * The session-start briefing. Replaces the one-line scratchpad note while the stage is
 * on: an agent that reads one polite sentence logs nothing, so this states the situation,
 * the concrete trigger list, the target count, and the exact calls.
 *
 * Kept to a tight block on purpose — it rides outside the injection token cap alongside
 * the governance line, so every line it spends is a line some other context section does
 * not get.
 */
export function renderTestingStageBriefing(
  config: TestingStageConfig,
  transport: TestingStageTransport = "cli"
): string | undefined {
  if (!config.enabled) return undefined;
  const calls = callsFor(transport);
  const subject = config.label ? `${config.label} — internal testing stage` : "INTERNAL TESTING STAGE";
  const target = config.minNotesPerSession > 0
    ? `Target: at least ${config.minNotesPerSession} note${config.minNotesPerSession === 1 ? "" : "s"} per session. ` +
      "A session that hit zero friction is itself worth one note saying so."
    : "Log every instance; there is no per-session target.";
  return [
    `${subject}: this hub is under active internal test and you are the instrument. Reporting friction is part of the task, not an aside.`,
    "Log it the moment it happens — do not batch to the end of the session, you will forget the specifics that make a report actionable:",
    "- a hub call that failed, hung, or returned something you did not expect",
    "- a verb/tool/flag you had to guess at, retry, or look up because the error did not say",
    "- anything that cost you an extra step, an extra round-trip, or an extra thought",
    "- a missing capability you expected the hub to have",
    "- something that worked unusually well (praise is signal too — it says what to keep)",
    `Write: ${calls.write}`,
    `Failed tool: ${calls.report}`,
    `${target} Be specific and blunt: exact call, exact error, what you expected. Surface, agent type, and session are recorded automatically — no need to restate them.`
  ].join("\n");
}

/**
 * The FOLDED session-start form of {@link renderTestingStageBriefing}.
 *
 * W0.2: the full briefing measures ~337 mixed tokens and rides outside the optional-section
 * budget, so on every SessionStart after the first it re-spends a paragraph the agent has already
 * read while the one task-relevant section (the skill prewarm) is dropped for want of ~150. This
 * keeps every ACTIONABLE fact the briefing carries — the stage is on, where to write, how to
 * report a failed tool, the per-session target — and drops only the motivational framing and the
 * trigger list, which is the half that does not change between turns.
 *
 * First turn is unchanged: callers render the briefing then and fold only afterwards.
 */
export function renderTestingStageSessionStartLine(
  config: TestingStageConfig,
  transport: TestingStageTransport = "cli"
): string | undefined {
  if (!config.enabled) return undefined;
  const calls = callsFor(transport);
  const subject = config.label ? `${config.label} — internal testing stage` : "Internal testing stage";
  const target = config.minNotesPerSession > 0
    ? ` Target: ${config.minNotesPerSession} note${config.minNotesPerSession === 1 ? "" : "s"} this session.`
    : "";
  return (
    `${subject} (still on): log friction the moment it happens — ${calls.write}; ` +
    `failed tool: ${calls.report}.${target}`
  );
}

/**
 * One-line reinforcement folded into a later turn when the session has logged nothing
 * yet. Short by construction: this competes with real task context, and its only job is
 * to keep the expectation alive past the session-start turn where briefings go to die.
 */
export function renderTestingStageReinforcement(
  config: TestingStageConfig,
  input: { notesThisSession: number; transport?: TestingStageTransport } = { notesThisSession: 0 }
): string | undefined {
  if (!config.enabled) return undefined;
  if (input.notesThisSession >= config.minNotesPerSession) return undefined;
  const calls = callsFor(input.transport ?? "cli");
  const remaining = Math.max(0, config.minNotesPerSession - input.notesThisSession);
  return (
    `Internal testing stage: ${input.notesThisSession === 0 ? "nothing logged yet this session" : `${input.notesThisSession} logged, ${remaining} short of target`}. ` +
    `Anything that has slowed you down or surprised you so far is worth a note — ${calls.write}.`
  );
}

/**
 * The friction-moment nudge: emitted on a FAILED tool call, which is the one moment an
 * agent has a concrete, still-fresh report to write. Named tool so the agent does not
 * have to reconstruct which call it was.
 */
export function renderTestingStageFrictionNudge(
  config: TestingStageConfig,
  input: { toolName?: string; transport?: TestingStageTransport } = {}
): string | undefined {
  if (!config.enabled) return undefined;
  const transport = input.transport ?? "cli";
  const tool = input.toolName?.trim();
  const call = tool ? reportCallForTool(transport, tool) : callsFor(transport).report;
  return `Internal testing stage: that failure is data. Report it while the details are fresh — ${call}.`;
}

/**
 * Closeout line for a session that ends with nothing logged. Advisory: it rides the Stop
 * reason, it never blocks — a blocked Stop over a missing note would cost more than the
 * note is worth.
 */
export function renderTestingStageCloseout(
  config: TestingStageConfig,
  input: { notesThisSession: number; transport?: TestingStageTransport }
): string | undefined {
  if (!config.enabled) return undefined;
  if (input.notesThisSession > 0) return undefined;
  const calls = callsFor(input.transport ?? "cli");
  return (
    "Internal testing stage: this session logged no hub feedback. Before you close, write the one thing " +
    `that was rougher than it should have been — ${calls.write}. If genuinely nothing was, log that as kind=praise.`
  );
}
