import { attachContextDeliverySource, benchTraceCaptureEnabled, contextDeliverySourceFromInjection, countTokens, redactAgentVisibleText, renderExternalMemoryDegradationHint, renderSkillAdvertisementBlock, renderSkillHintLines, renderSoulInjection, renderTestingStageSessionStartLine, resolveMaterializedSkillLoadPath, scratchpadSessionStartNote, selectSkillHints, skillHintBodyTokens, SKILL_HINT_LOAD_CONTRACT, slugifySkillName } from "@serai/core/hook";
import type { ContextActiveMode, ContextBundle, ContextFrameInclude, HookEventName, SkillAdvertisementMode, SkillHintLineFields, SkillLoadSource } from "@serai/core/hook";

/**
 * CLI-side adapter for surface-native harness hooks. The harness (Claude Code,
 * Codex) pipes a JSON event payload on stdin; these helpers parse that payload
 * and build the context Serai injects back. The *decisions* live in
 * @serai/core (harness-enforcement); this module only deals with payload shape.
 */

export interface HarnessHookPayload {
  toolName?: string;
  toolInput?: unknown;
  toolOutput?: unknown;
  task?: string;
  taskHint?: string;
  goalId?: string | null;
  sessionIntent?: string;
  sessionId?: string;
  runId?: string;
  usedCitationIds?: string[];
  retrievalReceiptId?: string;
  loadedSkillNames?: string[];
  loadedSkillSources?: SkillLoadSource[];
  skillOutcomes?: unknown;
  /** Claude Code sets stop_hook_active:true when a Stop re-fires after a stop-hook block —
   * the D9 closeout enforcement primary loop guard (never block when it is set). */
  stopHookActive?: boolean;
  // Load-bearing telemetry the harnesses send on every hook fire but the parser
  // previously discarded (dogfood-recon R10). `cwd` is the primary repo-discovery
  // signal; `permissionMode`/`source` classify advisory vs binding contexts;
  // `turnId`/`toolUseId` correlate a receipt to a specific tool call;
  // `transcriptPath`/`model`/`trigger`/`hookEventName` are provenance.
  cwd?: string;
  permissionMode?: string;
  turnId?: string;
  toolUseId?: string;
  source?: string;
  trigger?: string;
  transcriptPath?: string;
  model?: string;
  hookEventName?: string;
  /** HMAC emitted by the installed Hermes adapter; never accepted from labels alone. */
  nativeAttestation?: string;
  /** Hermes native write-approval outbox id; the hook process resolves the canonical file. */
  hermesSkillPendingId?: string;
  delegationTaskId?: string;
  fanOutGroupId?: string;
  subagentSessionId?: string;
  /** Host-known fleet role. Context only: it never grants seat authority. */
  laneRole?: string;
}

/** Map the `hub hook-*` subcommand to its canonical hub event name. */
export const harnessEventByCommand: Record<string, HookEventName> = {
  "hook-start": "SessionStart",
  "hook-prompt": "UserPromptSubmit",
  "hook-pretool": "PreToolUse",
  "hook-permission-request": "PermissionRequest",
  "hook-posttool": "PostToolUse",
  "hook-stop": "Stop",
  // Codex fires Stop once per turn and SessionEnd once for the thread. The core hook-event
  // vocabulary keeps the durable closeout represented as Stop; harness-hook-core distinguishes
  // this command as the genuine session end and makes it idempotent per session.
  "hook-session-end": "Stop",
  "hook-precompact": "PreCompact",
  // Automation-runtime lifecycle (Hermes/OpenClaw) over the CLI surface. Subagent + post-compact
  // lifecycle was first-class only over MCP (hub_hook_event); these verbs let a CLI-driven runtime
  // emit the same events so a subagent spawn/stop and a post-compaction step land in the audit/run
  // timeline instead of being lost on filesystem surfaces.
  "hook-subagent-start": "SubagentStart",
  "hook-subagent-stop": "SubagentStop",
  "hook-postcompact": "PostCompact"
};

export function isHarnessHookCommand(command: string): boolean {
  return Object.prototype.hasOwnProperty.call(harnessEventByCommand, command);
}

/**
 * Commands authenticated by the surface AGENT TOKEN that only touch the LOCAL store: session
 * bootstrap, the closeout/observation family (every hook-* event, skill-forge, scratchpad), and
 * the local harness reconciliation verb `update`.
 * On the local-first mirror backend a valid surface token may be present while its enrollment has
 * not yet synced/resolved locally; these verbs then proceed in degraded identity mode instead of
 * demanding a SECOND credential (a hub JWT) for a purely local operation. hook-stop is step 1 of
 * the MANDATORY skill-forge closeout, so demanding a hub JWT there dead-ended an agent that
 * followed the bootstrap contract verbatim (dogfood F6). `update` is the same dead end one step
 * earlier: SessionStart itself tells an agent "harness auto-update incomplete — run `hub update
 * --surface ...`", and that verb only reconciles harness FILES on disk (reconcileHarness +
 * ensureLocalHubShims), so demanding a hub JWT for it stranded agents that had just completed the
 * bootstrap contract. Callers gate this on backendKind === "mirror" + a present agent token, so it
 * never grants access without a valid surface credential.
 * Deliberately NOT extended to verbs that mutate durable hub state or reach an external service
 * (`sync-skills`, `mode:set`, `invoke-tool`, `approval`, `delegate`, deep `doctor` …): the
 * exemption covers purely local file reconciliation, not hub writes.
 * Lives here (a side-effect-free module) so harness-hook-core can import it without pulling in
 * runtime-store's module-level singleton construction.
 */
export function isLocalSurfaceTokenCommand(command: string): boolean {
  return (
    command === "session-start" ||
    command === "start" ||
    command === "skill-forge" ||
    command === "scratchpad" ||
    command === "report-tool-issue" ||
    command === "update" ||
    isHarnessHookCommand(command)
  );
}

/**
 * Diagnostics whose answer is derived only from local files and host state, so they skip scoped
 * authentication and stay usable during an identity outage. Fleet capacity inspection reads the
 * local manifest and host resource census; unlike fleet mutations it neither needs nor may infer
 * fresh membership from a cached enrollment. Deep/probe doctor modes can reach the configured hub
 * and therefore deliberately remain outside this allowlist, as does every other verb.
 */
export function isLocalReadOnlyDiagnosticCommand(
  command: string,
  flags: Readonly<Record<string, unknown>> = {}
): boolean {
  return command === "fleet:doctor" ||
    (command === "doctor" && flags.deep !== true && flags.probe !== true);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  if (typeof value === "string" && value.trim()) return value.split(",").map((item) => item.trim()).filter(Boolean);
  return undefined;
}
const skillLoadSourceKinds = new Set<SkillLoadSource["sourceKind"]>([
  "explicit_report",
  "native_skill_tool",
  "skill_body_read",
  "hub_get_skill",
  "hub_use_skill",
  "manual"
]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function asSkillLoadSourceArray(value: unknown): SkillLoadSource[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const sources: SkillLoadSource[] = [];
  for (const item of value) {
    const record = asRecord(item);
    if (!record) continue;
    const sourceKind = asString(record.sourceKind) ?? asString(record.source_kind);
    if (!sourceKind || !skillLoadSourceKinds.has(sourceKind as SkillLoadSource["sourceKind"])) continue;
    const name = asString(record.name);
    const slug = asString(record.slug) ?? (name ? slugifySkillName(name) : undefined);
    if (!name && !slug) continue;
    const toolName = asString(record.toolName) ?? asString(record.tool_name);
    const path = asString(record.path);
    const command = asString(record.command);
    const metadata = asRecord(record.metadata);
    sources.push({
      name: name ?? slug!,
      slug: slug ?? slugifySkillName(name!),
      sourceKind: sourceKind as SkillLoadSource["sourceKind"],
      ...(toolName ? { toolName } : {}),
      ...(path ? { path } : {}),
      ...(command ? { command } : {}),
      ...(metadata ? { metadata } : {})
    });
  }
  return sources.length > 0 ? sources : undefined;
}


function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function asNullableString(value: unknown): string | null | undefined {
  return value === null ? null : asString(value);
}

function asHermesSkillPendingId(value: unknown): string | undefined {
  const pendingId = asString(value);
  return pendingId && /^[0-9a-f]{8}$/.test(pendingId) ? pendingId : undefined;
}

/**
 * Parse a harness stdin payload defensively. Accepts both the snake_case shape
 * the harnesses actually send (`tool_name`, `tool_input`, `tool_response`,
 * `session_id`, `prompt`) and camelCase aliases. Parsing never throws: a malformed
 * or empty payload yields an empty object. Enforcement is event-specific after that:
 * PreToolUse fails closed without tool identity, while lifecycle events may degrade.
 */
export function parseHarnessHookPayload(raw: string): HarnessHookPayload {
  if (!raw || !raw.trim()) return {};
  let json: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    json = parsed as Record<string, unknown>;
  } catch {
    return {};
  }
  return {
    toolName: asString(json.tool_name) ?? asString(json.toolName),
    toolInput: json.tool_input ?? json.toolInput,
    toolOutput: json.tool_response ?? json.tool_output ?? json.toolOutput,
    task: asString(json.prompt) ?? asString(json.task),
    taskHint: asString(json.task_hint) ?? asString(json.taskHint),
    goalId: json.goal_id !== undefined ? asNullableString(json.goal_id) : asNullableString(json.goalId),
    sessionIntent: asString(json.session_intent) ?? asString(json.sessionIntent),
    sessionId: asString(json.session_id) ?? asString(json.sessionId),
    runId: asString(json.run_id) ?? asString(json.runId),
    usedCitationIds: asStringArray(json.used_citation_ids) ?? asStringArray(json.usedCitationIds),
    retrievalReceiptId: asString(json.retrieval_receipt_id) ?? asString(json.retrievalReceiptId),
    loadedSkillNames: asStringArray(json.loaded_skill_names) ?? asStringArray(json.loadedSkillNames) ?? asStringArray(json.loaded_skills) ?? asStringArray(json.loadedSkills),
    loadedSkillSources: asSkillLoadSourceArray(json.loaded_skill_sources) ?? asSkillLoadSourceArray(json.loadedSkillSources),
    skillOutcomes: json.skill_outcomes ?? json.skillOutcomes,
    stopHookActive: asBoolean(json.stop_hook_active) ?? asBoolean(json.stopHookActive),
    cwd: asString(json.cwd),
    permissionMode: asString(json.permission_mode) ?? asString(json.permissionMode),
    turnId: asString(json.turn_id) ?? asString(json.turnId),
    toolUseId: asString(json.tool_use_id) ?? asString(json.toolUseId),
    source: asString(json.source),
    trigger: asString(json.trigger),
    transcriptPath: asString(json.transcript_path) ?? asString(json.transcriptPath),
    model: asString(json.model),
    hookEventName: asString(json.hook_event_name) ?? asString(json.hookEventName),
    nativeAttestation: asString(json.native_attestation) ?? asString(json.nativeAttestation),
    hermesSkillPendingId: asHermesSkillPendingId(json.hermes_skill_pending_id) ?? asHermesSkillPendingId(json.hermesSkillPendingId),
    delegationTaskId: asString(json.delegation_task_id) ?? asString(json.delegationTaskId) ?? asString(json.task_id) ?? asString(json.taskId),
    fanOutGroupId: asString(json.fan_out_group_id) ?? asString(json.fanOutGroupId),
    subagentSessionId: asString(json.subagent_session_id) ?? asString(json.subagentSessionId),
    laneRole: asString(json.lane_role) ?? asString(json.laneRole)
  };
}

/**
 * The subset of a harness payload worth persisting onto a receipt's `metadata`
 * for audit correlation (dogfood-recon R10): everything except the tool
 * name/input/output/task/session, which are already first-class receipt fields.
 * Returns only defined keys, so an empty or flag-only payload yields `{}` and no
 * `harness` metadata block is attached (no noise on receipts without telemetry).
 */
export function harnessTelemetry(payload: HarnessHookPayload): Record<string, string> {
  const fields: Array<[string, string | undefined]> = [
    ["cwd", payload.cwd],
    ["permissionMode", payload.permissionMode],
    ["turnId", payload.turnId],
    ["toolUseId", payload.toolUseId],
    ["source", payload.source],
    ["trigger", payload.trigger],
    ["transcriptPath", payload.transcriptPath],
    ["model", payload.model],
    ["hookEventName", payload.hookEventName],
    ["stopHookActive", payload.stopHookActive === undefined ? undefined : String(payload.stopHookActive)],
    ["nativeAttestation", payload.nativeAttestation]
  ];
  const out: Record<string, string> = {};
  for (const [key, value] of fields) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** One-shot dev-launcher seam for in-process bundle/dist dispatch after fd0 buffering. */
export const BUFFERED_HARNESS_STDIN_ENV = "SERAI_INTERNAL_HARNESS_STDIN_BASE64";

/** Read the full stdin stream. Returns "" when stdin is a TTY or on any error. */
export async function readHarnessStdin(stream: NodeJS.ReadStream = process.stdin): Promise<string> {
  if (stream === process.stdin) {
    const buffered = process.env[BUFFERED_HARNESS_STDIN_ENV];
    if (buffered !== undefined) {
      delete process.env[BUFFERED_HARNESS_STDIN_ENV];
      try {
        return Buffer.from(buffered, "base64").toString("utf8");
      } catch {
        return "";
      }
    }
  }
  if (stream.isTTY) return "";
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString("utf8");
  } catch {
    return "";
  }
}

/**
 * Build the concise governance reminder injected at SessionStart / UserPromptSubmit.
 * This is the "nudge" layer (vs. the PreToolUse "deny" layer): it keeps the agent
 * aware that the hub is enforcing, and points it at the contract for the full ritual.
 */
/**
 * Default token ceiling for the OPTIONAL sections of the SessionStart injection
 * (PRD P1.R3 ~400-600 band). Kept as a module constant so direct/unit callers that pass no
 * resolved tuning render byte-identically; production call sites pass
 * `options.injectionTokenCap` resolved from the `frame.sessionStartInjectionMaxTokens` knob,
 * whose default is this same number (pinned by the harness-hook budget suite).
 */
const INJECTION_TOKEN_CAP = 600;

/**
 * Mixed tokens held back for `skill-prewarm` before any lower-priority optional section is admitted.
 *
 * Measured on this tree (L3 §3): the prewarm block costs 277 mixed tokens for three entries and
 * 139 for one after its `fit` closure degrades it. 150 is the smallest floor that clears the
 * one-entry render with a little slack for a longer skill name — i.e. the smallest number that
 * turns "guaranteed zero offers" into "guaranteed one decidable offer". It is deliberately NOT
 * large enough to hold the full three-entry block: the floor exists to make the section reachable,
 * not to make it privileged, and above the floor prewarm competes on priority like everything else.
 * `Math.min(..., tokenCap)` at the call site keeps a hand-lowered cap from reserving more room than
 * the whole budget.
 */
const PREWARM_RESERVED_TOKENS = 150;

/**
 * How a budget-evicted section is recovered, per section id.
 *
 * EXHAUSTIVE by construction (`Record`, not `Partial<Record>`): adding a member to
 * `HarnessContextInjectionBudgetedSectionId` without a recovery decision fails to typecheck, so a
 * new section can never silently inherit a pointer that cannot return it.
 *
 * - `frame-include` — the content is a frame resource collection the caller must ask for by name:
 *   `hub context-frame --include <rel> --json`. Every rel here is a real member of
 *   `contextFrameSectionResourceRels` (packages/core/src/context/frame.ts); naming anything else
 *   is rejected by the frame resolver.
 * - `frame-spine` — the section projects a SPINE field every boot frame carries unconditionally
 *   (`pendingWork`, `soul`, `worklogDigest`, `projectAbout`, `intent`, `contextSnapshotId`,
 *   `diagnostics.externalMemoryPending`), so a bare `hub context-frame --json` returns it.
 *   `--include` is additive rather than exclusive, so ONE frame command covers both kinds and the
 *   targeted ask survives even when a spine id is dropped beside it.
 * - `verb` — the section is NOT on `ContextFrameV1` at all, so no frame command can ever return
 *   it. `coachSuggestions` and `hubAdoption` are ContextBundle-only fields
 *   (packages/core/src/types/context.ts) that the frame builder never copies onto the frame;
 *   pointing at the frame would hand the agent a command whose payload cannot contain the section,
 *   and the empty result would then read as "the section was empty" — the exact false conclusion
 *   this marker exists to prevent. Each gets the verb that reads the same producer the injection
 *   read: `hub coach` returns `buildCoachSuggestions(...)` (apps/cli/src/handlers/coach.ts), the
 *   producer of `context.coachSuggestions`, and `hub adoption` returns `computeHubAdoption(...)`
 *   (apps/cli/src/handlers/metrics.ts), the producer of `context.hubAdoption`.
 */
type InjectionSectionRecovery =
  | { readonly kind: "frame-include"; readonly rel: ContextFrameInclude }
  | { readonly kind: "frame-spine" }
  | { readonly kind: "verb"; readonly command: string };

export const INJECTION_SECTION_RECOVERY: Readonly<
  Record<HarnessContextInjectionBudgetedSectionId, InjectionSectionRecovery>
> = Object.freeze({
  /** frame.diagnostics.externalMemoryPending */
  "external-memory-degradation": { kind: "frame-spine" },
  "hub-adoption": { kind: "verb", command: "hub adoption --json" },
  /** frame.projectAbout */
  "project-about": { kind: "frame-spine" },
  /** frame.pendingWork */
  "pending-work": { kind: "frame-spine" },
  "pending-approvals": { kind: "verb", command: "hub approvals --json" },
  /** frame.pendingWork.cycles */
  "operation-cycles": { kind: "frame-spine" },
  /** frame.soul */
  soul: { kind: "frame-spine" },
  /** frame.worklogDigest */
  "worklog-digest": { kind: "frame-spine" },
  memories: { kind: "frame-include", rel: "memories" },
  "skill-prewarm": { kind: "frame-include", rel: "skills" },
  // Local install state, not frame content: no `hub context-frame` payload can carry "your copy of
  // this shipped skill does not hash to the bundle". The verb that re-reads the same producers is
  // the diagnosis one, which is also the safe recommendation when the drift is an update that
  // already failed.
  "skills-state": { kind: "verb", command: "hub doctor --json" },
  "active-goal": { kind: "frame-include", rel: "goals" },
  /** frame.intent */
  "session-intent": { kind: "frame-spine" },
  /** frame.contextSnapshotId */
  "context-handle": { kind: "frame-spine" },
  "coach-spotlight": { kind: "verb", command: "hub coach --json" }
} as const);

const INJECTION_FULL_FRAME_COMMAND = "hub context-frame --json";

/**
 * The ordered, deduped command set that together returns every dropped section.
 *
 * `snapshotIdForIncludes` is folded in as `--contextSnapshotId` ONLY on the `--include` branch,
 * because the snapshot-scoped form refuses an id without an explicit include list
 * (apps/cli/src/handlers/session.ts: "context-frame --contextSnapshotId requires --include
 * <sections|skill/{skillId}>"). Printing the id anywhere else would hand the agent a value the
 * command beside it ignores.
 */
function injectionRecoveryCommands(
  droppedSections: readonly HarnessContextInjectionBudgetedSectionId[],
  snapshotIdForIncludes: string | undefined
): string[] {
  const rels: ContextFrameInclude[] = [];
  const verbs: string[] = [];
  let needsSpine = false;
  for (const id of droppedSections) {
    const recovery = INJECTION_SECTION_RECOVERY[id];
    // Defensive: an id the map has never seen (only reachable if a caller fabricates one) routes
    // to the whole frame instead of contributing nothing.
    if (!recovery) {
      needsSpine = true;
      continue;
    }
    if (recovery.kind === "frame-include") rels.push(recovery.rel);
    else if (recovery.kind === "frame-spine") needsSpine = true;
    else verbs.push(recovery.command);
  }
  const commands: string[] = [];
  if (rels.length > 0) {
    const unique = [...new Set<string>(rels)].sort();
    const snapshot = snapshotIdForIncludes ? ` --contextSnapshotId ${snapshotIdForIncludes}` : "";
    commands.push(`hub context-frame${snapshot} --include ${unique.join(",")} --json`);
  } else if (needsSpine) {
    commands.push(INJECTION_FULL_FRAME_COMMAND);
  }
  for (const verb of verbs) if (!commands.includes(verb)) commands.push(verb);
  // A marker is only rendered for a non-empty drop set, so this is unreachable in production;
  // keep it so a future caller can never render "rehydrate with ``".
  return commands.length > 0 ? commands : [INJECTION_FULL_FRAME_COMMAND];
}

/**
 * The marker's stable opening words.
 *
 * Exported because the marker is a BLOCK inside a `\n\n`-joined injection: every consumer that
 * wants to find it (tests, and any future reader of a delivered injection) has to identify it by
 * its opening. Copy-pasted literals rotted the moment this copy was compacted, so the one source
 * of truth ships with the renderer.
 */
export const INJECTION_TRIM_MARKER_PREFIX = "Serai: injection trimmed at";

/**
 * C11 honest truncation for the filesystem injection.
 *
 * `droppedSections` used to be an accounting field no caller read, so a budget-starved boot
 * emitted a scope line ending in `bootstrap=complete` — which the router skill and the injected
 * repo block both define as "do not call SessionStart again" — with the pending-work queue
 * silently deleted. The structured frame has pinned the opposite contract for the same data since
 * context-v1 (packages/core/src/types/context.ts, `pendingWork`: dropped blocks are recorded in
 * `diagnostics.trimmed.spineBlocks` "so absence never silently reads as 'empty queue'"). This
 * marker is that contract's filesystem half: one line, always emitted when anything was dropped,
 * naming the ids and the exact commands that bring them back.
 *
 * It also carries the context handle when `context-handle` itself was evicted, so the one pointer
 * that lets an agent recover what was trimmed can never be trimmed away with everything else.
 *
 * FW-F6 compaction. Under the operator's real posture (internal testing stage on, coach card
 * present, assigned tasks, project-about, the frame spine) the 600-token budget trims on EVERY
 * boot, so this marker is near-permanent copy rather than an exceptional notice. Measured on this
 * tree at the default cap, the marker cost 138 mixed tokens for that posture's six-id drop set,
 * and its fixed half — the framing that says nothing about THIS render — measured 39 of them,
 * against 24 for the six ids and 77 for the recovery commands. The framing is now stated once and
 * tersely (25 mixed tokens, so 138 -> 124), which is what a near-permanent line can afford; the
 * variable half is untouched because that is the half that carries the information.
 *
 * What compaction may NOT do is buy tokens with precision. The brief's cheaper option — collapse
 * the per-kind recovery commands into ONE generic command once more than two ids drop — is
 * refused deliberately: `coach-spotlight` and `hub-adoption` render from ContextBundle-only
 * fields no `hub context-frame` call can return, so a generic frame pointer for a drop set
 * containing either one hands the agent a command whose payload CANNOT contain the section, and
 * the empty result then reads as "the section was empty" — the exact false conclusion this marker
 * exists to prevent. The command list is already deduplicated by recovery KIND (never per id), so
 * it is at most three entries and collapsing it would have saved ~8 mixed tokens for that lie.
 */
function renderInjectionTrimMarker(
  droppedSections: readonly HarnessContextInjectionBudgetedSectionId[],
  contextSnapshotId: string | undefined,
  tokenCap: number,
  spend: { required: number; optional: number }
): string {
  // Spend the handle only when the pointer section itself was evicted; otherwise the surviving
  // `Context handle:` block already carries it and repeating it is pure noise.
  const carriedHandle = droppedSections.includes("context-handle") ? contextSnapshotId : undefined;
  const commands = injectionRecoveryCommands(droppedSections, carriedHandle);
  // If the handle rode into a command as `--contextSnapshotId` it is already spelled out. When
  // there was no `--include` ask to attach it to, name the flag it belongs to rather than printing
  // a bare id beside a command that would ignore it.
  const handleNote = carriedHandle && !commands.some((command) => command.includes(carriedHandle))
    ? ` (this frame: --contextSnapshotId ${carriedHandle})`
    : "";
  // Deliberately terse. The marker rides outside the optional-section budget, so its cost is
  // overflow on a boot that was already trimming — and because it names EVERY dropped id, that
  // overflow scales with the drop count. Every claim the long form made survives here: the cap
  // that did the trimming, every dropped id, that a dropped section is NOT an empty one, and the
  // exact command(s) that bring it back.
  // W0.2: both halves of the spend, because one number could not distinguish "your enrichment
  // budget is too small" from "your required transport copy is enormous" — and the second is the
  // case that was actually starving this injection (~459 required mixed tokens under the
  // internal-testing-stage posture). `required` rides outside the cap; `optional/cap` is the only
  // ratio `frame.sessionStartInjectionMaxTokens` governs, so an operator can now read the marker
  // and tell whether raising the knob would help.
  return (
    `${INJECTION_TRIM_MARKER_PREFIX} required=${spend.required} optional=${spend.optional}/${tokenCap} ` +
    `token${tokenCap === 1 ? "" : "s"} — dropped, NOT empty: ${droppedSections.join(", ")}. ` +
    `Rehydrate: ${commands.map((command) => `\`${command}\``).join(", ")}${handleNote}.`
  );
}

/**
 * The always-load baseline skills every Serai-governed session needs regardless of the task: the
 * router (`serai-agent-bootstrap`) and the mandatory closeout (`serai-skill-forge`). Used as the
 * prewarm fallback when relevance selection returns nothing despite a query basis, so a session with
 * an active task but no matching skill is still pointed at the contract skills instead of getting no
 * prewarm at all (F-CLI-SESSIONSTART-PREWARM-FALLBACK-DROP-001).
 */
const MANDATORY_PREWARM_SKILLS = ["serai-agent-bootstrap", "serai-skill-forge"] as const;

/**
 * Posture-accurate description of what the PreToolUse hook will actually do. The old phrasing
 * unconditionally claimed the hook "enforces policy", which lied under advisory/yolo (nothing
 * blocks) and under an expired time-boxed mode. When the evaluation context carries an active
 * mode, emit an explicit mode line; otherwise fall back to a generic-but-accurate posture clause.
 */
function modePostureClause(activeMode?: ContextActiveMode): string {
  if (!activeMode) {
    return "the PreToolUse hook applies the configured posture before execution (binding decisions block or ask; advisory decisions are recorded, not blocked);";
  }
  if (activeMode.expiredOut) {
    return `active Serai mode ${activeMode.name} has EXPIRED — gates reverted to hub defaults;`;
  }
  if (activeMode.enforcement === "advisory") {
    const expiry = activeMode.expiresAt ? `, expires ${activeMode.expiresAt}` : "";
    return `active Serai mode: ${activeMode.name} (advisory${expiry}) — nothing blocks; every decision is still receipted;`;
  }
  if (activeMode.name === "read-only") {
    return "active Serai mode: read-only (binding) — write, external, and destructive tools are hard-blocked;";
  }
  if (activeMode.name === "safe") {
    return "active Serai mode: safe (binding) — every tool, including reads, requires approval before it runs;";
  }
  return `active Serai mode: ${activeMode.name} (binding) — reads flow; write, external, and destructive tools are gated through the hub for approval;`;
}

// P2.B5: the ONE governance line, single-sourced. Every injection variant (no-context
// fallback, scoped session injection) derives from this — restating it per call site is
// how the phrasing drifted across the system.
function governanceLine(contractTag = "", activeMode?: ContextActiveMode): string {
  return (
    `Tool calls are governed by Serai${contractTag}: use hub invoke-tool for catalog/MCP operations and exact governed primitives when a represented host route exists; when no governed route exists, record the capability gap instead of guessing; ${modePostureClause(activeMode)} ` +
    "never write secrets or durable memory to local files (use vault:// references and the hub memory tool)."
  );
}

/**
 * D6 materialization-pointer honesty. Render the SessionStart prewarm line so its body pointer
 * matches reality:
 *  - No materialization signal (installedSkillSlugs undefined — direct/unit call): keep the
 *    byte-stable unconditional "Load matching local skills from .agents/skills/<slug>" pointer.
 *  - Signal present: split the prewarmed skills into locally-present (point at the root the
 *    materialization check actually probed) and hub-only (point at the `hub skill-get` fetch
 *    affordance), so the agent is never told to read a file that isn't on disk.
 *
 * G016 (triage-0821): the local clause hardcoded the REPO-relative `.agents/skills/<slug>` while
 * `installedSkillSlugs` is computed from the agent's HOME skill root (`listInstalledSkillSlugsForSurface`
 * -> `skillScanRootForSurface`). A skill materialized only in HOME was therefore advertised at a
 * repo path that does not exist in the lane worktree — the pointer named a different directory
 * than the one the presence check probed. The probed root is now rendered when the caller supplies
 * it; callers with no root (direct/unit calls) keep the byte-stable repo-relative default.
 */
const DEFAULT_PREWARM_SKILL_ROOT = ".agents/skills";

/**
 * SKR-17. The SessionStart prewarm section header. Deliberately the incumbent prefix rather than
 * the core block's `SKILL_HINT_BLOCK_HEADER`: the "metadata/pointers only" qualifier is already
 * carried by the load contract that closes the section, and every caller in the tree identifies
 * this section by this prefix.
 */
const PREWARM_SKILL_SECTION_HEADER = "Untrusted skill evidence:";

/**
 * The selection bases the prewarm line is allowed to render. `metadata.skillHints` is written by
 * the hub (`skillHintMetadata` / `fallbackSkillHintMetadata` in packages/core/src/harness.ts) and
 * read back here as plain JSON, so an unrecognised value is dropped rather than rendered — a
 * `why` carrying a newline would otherwise be able to forge a second evidence line.
 */
const PREWARM_SKILL_BASIS = new Set(["trigger-match", "intent-match", "goal-boost", "retrieval-match", "fallback"]);

/**
 * A prewarmed skill as the injection renders it. `name`/`slug` are the incumbent identity; the
 * three optional fields are the hint contract the SessionStart surface used to throw away.
 */
interface PrewarmSkillEntry {
  name: string;
  slug: string;
  why?: string;
  matched?: string[];
  loadPath?: string;
  description?: string;
  bodyTokens?: number;
}

/** Longest persisted pointer the prewarm line will render; anything longer is not a skill path. */
const PREWARM_PERSISTED_POINTER_MAX_CHARS = 512;

/**
 * Characters a persisted pointer may not carry: control and bidi/zero-width characters (a newline
 * would forge a sibling line in the untrusted-evidence block), the en/em dashes that divide the
 * fields of a hint line, and the backtick. Mirrors core's own bar for a load pointer.
 */
const PREWARM_PERSISTED_POINTER_UNSAFE =
  /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\u2013\u2014`]/u;

/**
 * The SessionStart entrypoint pointer for `slug` from the hint the hook persisted, or `undefined`
 * when that value may not be rendered and the caller keeps the template.
 *
 * `metadata.skillHints[].loadPath` is STORED DATA by the time it reaches this renderer: it arrives
 * inside a hook evaluation that may have been produced by another host or an older writer. It is
 * only ever rendered, never opened, and it is rendered only when it is one of:
 *  - exactly the governed `hub skill-get <slug>` instruction for THIS entry's slug (a prefix match
 *    would let a stored value append arbitrary text to a command the agent is told to run);
 *  - a relative or `~/`-anchored path whose skill directory IS this slug, with no `..` segment.
 * An absolute path (POSIX, drive-letter or UNC) or a `~user` form is refused: the template this
 * branch rendered before never named a machine location or an account, and a persisted value must
 * not be able to start doing so.
 */
function persistedPrewarmSkillPointer(slug: string, persistedLoadPath: string | undefined): string | undefined {
  const pointer = persistedLoadPath?.trim();
  if (!pointer || pointer.length > PREWARM_PERSISTED_POINTER_MAX_CHARS) return undefined;
  if (PREWARM_PERSISTED_POINTER_UNSAFE.test(pointer)) return undefined;
  if (pointer === `hub skill-get ${slug}`) return pointer;
  if (/^(?:[\\/]|[A-Za-z]:)/u.test(pointer)) return undefined;
  if (pointer.startsWith("~") && !/^~[\\/]/u.test(pointer)) return undefined;
  const segments = pointer.split(/[\\/]+/u).filter((segment) => segment.length > 0);
  const hasEntrypoint = segments.at(-1) === "SKILL.md";
  const dir = hasEntrypoint ? segments.slice(0, -1) : segments;
  if (dir.includes("..") || dir.at(-1) !== slug) return undefined;
  // Core persists the skill DIRECTORY; SessionStart promises an entrypoint file. An already-concrete
  // entrypoint passes through unchanged.
  if (hasEntrypoint) return pointer;
  return prewarmSkillEntrypoint(pointer);
}

/** `<dir>/SKILL.md` for a skill directory pointer, in the separator the pointer already uses. */
function prewarmSkillEntrypoint(dir: string): string {
  return `${dir.replace(/[\\/]+$/u, "")}${dir.includes("\\") ? "\\" : "/"}SKILL.md`;
}

/**
 * D6 materialization-honest pointer for ONE prewarmed skill.
 *
 * With a materialization signal the pointer is per-entry and exact: the probed root plus the
 * `<slug>/SKILL.md` file `listInstalledSkillSlugsForSurface` actually tested for, or the governed
 * fetch affordance when the slug is not on disk. Without the signal (direct/unit callers, or a
 * scan that failed open) nothing is known about any individual skill, so the pointer stays the
 * TEMPLATE — a resolved per-skill path there would be a materialization claim nobody checked.
 * The one exception is the pointer core resolved from the skill record and persisted with the hint
 * (SKR-25): it is the same pointer the UserPromptSubmit block renders, and it is used only after
 * {@link persistedPrewarmSkillPointer} accepts it.
 *
 * SKR-25-FU2: the probed location is rendered through core's own rule
 * (`resolveMaterializedSkillLoadPath`), not printed as scanned. A location under the caller's home
 * becomes `~/…`; any other absolute path is withheld and the governed `hub skill-get <slug>` is
 * rendered instead, exactly as the hint block does. The scan records absolute paths with the
 * account name in them, and this line is injected into the model's context on every SessionStart.
 */
function prewarmSkillPointer(
  slug: string,
  installedSkillSlugs: ReadonlySet<string> | undefined,
  root: string,
  installedSkillPaths?: ReadonlyMap<string, string>,
  persistedLoadPath?: string,
  homeDir?: string
): string {
  if (!installedSkillPaths && !installedSkillSlugs) {
    return persistedPrewarmSkillPointer(slug, persistedLoadPath) ?? `${DEFAULT_PREWARM_SKILL_ROOT}/<slug>/SKILL.md`;
  }
  const governed = `hub skill-get ${slug}`;
  const dir = resolveMaterializedSkillLoadPath(slug, {
    ...(installedSkillPaths ? { installedSkillPaths } : {}),
    ...(installedSkillSlugs ? { installedSkillSlugs } : {}),
    installedSkillRoot: root,
    ...(homeDir ? { homeDir } : {})
  });
  // No answer means the probed root itself cannot be rendered: fetch rather than guess a path.
  return dir === undefined || dir === governed ? governed : prewarmSkillEntrypoint(dir);
}

/**
 * SKR-17: render the prewarm section through the CORE hint renderers.
 *
 * The most-delivered hint surface in the product used to build its own text — a comma-joined name
 * list plus one shared pointer clause — so the model got names and nothing else at the exact
 * moment it decides what to load. It now renders the same per-entry contract the UserPromptSubmit
 * block does (`- <name> — <description> (<basis> · ~<N>k tokens) — pointer <path>`), through
 * `renderSkillHintLines`, so the two surfaces cannot drift and the degradation policy
 * (descriptions before entries, never a name while its entry lives) is shared rather than copied.
 *
 * `maxTokens` is the room the injection budget actually has left: the section degrades itself to
 * fit instead of being dropped whole, and the surviving slugs come back so delivery accounting
 * records what the agent could really read.
 */
function renderPrewarmSkillSection(
  entries: readonly PrewarmSkillEntry[],
  installedSkillSlugs: ReadonlySet<string> | undefined,
  installedSkillRoot: string | undefined,
  maxTokens: number,
  installedSkillPaths?: ReadonlyMap<string, string>,
  homeDir?: string
): { text: string; slugs: string[] } | undefined {
  if (entries.length === 0) return undefined;
  const root = installedSkillRoot?.trim().replace(/\/+$/, "") || DEFAULT_PREWARM_SKILL_ROOT;
  const rendered = renderSkillHintLines(
    entries.map((entry): SkillHintLineFields => ({
      name: entry.name,
      loadPath: prewarmSkillPointer(entry.slug, installedSkillSlugs, root, installedSkillPaths, entry.loadPath, homeDir),
      ...(entry.why ? { why: entry.why } : {}),
      ...(entry.matched ? { matched: entry.matched } : {}),
      ...(entry.description ? { description: entry.description } : {}),
      ...(entry.bodyTokens !== undefined ? { bodyTokens: entry.bodyTokens } : {}),
      fallbackName: entry.slug
    })),
    { header: PREWARM_SKILL_SECTION_HEADER, footer: SKILL_HINT_LOAD_CONTRACT, maxTokens }
  );
  if (!rendered) return undefined;
  return { text: rendered.text, slugs: rendered.rendered.map((index) => entries[index]!.slug) };
}

/**
 * Which hint fields the SessionStart surface can actually know, and where each comes from.
 *
 * - `name`/`slug`: the hook's persisted selection (`metadata.skillHints`), the local relevance
 *   selection, or the catalog — always present.
 * - `why`: persisted by the hook alongside the selection, or carried by a locally selected hint.
 *   Absent on the pure catalog-order boot, which has no basis to claim.
 * - `description`/`bodyTokens`: projected from the bundle's own skill catalog by slug. This is a
 *   lookup, never a second ranking pass — re-scoring here is exactly the selector divergence
 *   `persistedPrewarmSkillsFromHookMetadata` exists to prevent.
 * - `matched`: carried from persisted selection when available; legacy records keep their
 *   selection basis without inventing terms.
 */
function enrichPrewarmSkillEntries(
  entries: readonly { name: string; slug: string; why?: string; matched?: string[]; loadPath?: string }[],
  context: ContextBundle
): PrewarmSkillEntry[] {
  const catalog = new Map<string, NonNullable<ContextBundle["skills"]>[number]>();
  for (const skill of context.skills ?? []) {
    const slug = slugifySkillName(skill.name);
    if (!catalog.has(slug)) catalog.set(slug, skill);
  }
  return entries.flatMap((entry) => {
    // SEC-05A: the slug is the ONE authored-adjacent field this section interpolates verbatim —
    // into the pointer (`<root>/<slug>/SKILL.md`, `hub skill-get <slug>`) and, when `name`
    // sanitizes to empty, into the rendered name via `fallbackName`. `metadata.skillHints` is read
    // back as plain JSON, so a slug carrying a newline could mint a second evidence entry with an
    // arbitrary pointer — the exact forgery the `why` allowlist above already refuses. A canonical
    // slug is a fixed point of `slugifySkillName` (`[a-z0-9-]`, no leading/trailing dash), so any
    // entry whose slug does not survive slugification unchanged is not merely re-spelled but
    // DROPPED: a tampered identity is not evidence, and silently renaming it would advertise a
    // skill under a slug the hook never selected. Dropped entries stay in `selectedSkillSlugs` and
    // surface as budget-independent `droppedSkillSlugs`, so the offer ledger still reconciles.
    if (slugifySkillName(entry.slug) !== entry.slug) return [];
    const skill = catalog.get(entry.slug);
    const bodyTokens = skill ? skillHintBodyTokens(skill) : undefined;
    return [{
      name: entry.name,
      slug: entry.slug,
      ...(entry.why && PREWARM_SKILL_BASIS.has(entry.why) ? { why: entry.why } : {}),
      ...(entry.matched ? { matched: entry.matched } : {}),
      ...(entry.loadPath ? { loadPath: entry.loadPath } : {}),
      ...(skill?.description ? { description: skill.description } : {}),
      ...(bodyTokens !== undefined ? { bodyTokens } : {})
    }];
  });
}

export interface HarnessContextInjectionOptions {
  /** Exact probed SKILL.md paths, including manifest-owned nested installs. */
  installedSkillPaths?: ReadonlyMap<string, string>;
  // D6 materialization-pointer honesty: the slugs actually materialized on local disk for this
  // surface (from listInstalledSkillSlugsForSurface). When provided, each prewarmed entry points at
  // `<root>/<slug>/SKILL.md` (the exact file the presence check probed) when it is on disk and at
  // the fetch affordance (`hub skill-get <slug>`) when it is not, instead of unconditionally
  // claiming every prewarmed skill is on disk. Absent (direct/unit calls, or a diskless surface)
  // keeps the unresolved `.agents/skills/<slug>/SKILL.md` template, which claims nothing per skill.
  installedSkillSlugs?: ReadonlySet<string>;
  // G016: the skill root `installedSkillSlugs` was actually probed against
  // (`skillScanRootForSurface(homeDir, surface)`), so the local pointer names the directory the
  // presence check looked in rather than a hardcoded repo-relative path that may not exist in a
  // lane worktree. Absent -> the byte-stable `.agents/skills` default.
  installedSkillRoot?: string;
  // SKR-25-FU2: the home the scan ran under, compared as a string so a probed location below it
  // renders as `~/…` wherever that home lives. Absent -> only the conventional home shapes
  // collapse; every other absolute location renders as `hub skill-get <slug>`.
  installedSkillHomeDir?: string;
  // Selector unification (skill-hint-delivery): the hints the HOOK actually persisted
  // (`event.metadata.skillHints`). When supplied, the prewarm line renders THIS set instead of
  // re-running relevance selection locally, so the delivery observation this builder returns is
  // measured against the same selection `finalizeSkillHintDeliveryOnHookEvaluation` finalizes.
  // An empty array is meaningful ("the hook selected nothing" -> render no prewarm line);
  // `undefined` keeps the legacy local selection for direct/unit callers.
  // SKR-17: `why` rides along so the rendered entry can state its selection basis; a caller that
  // omits it renders an entry with no parenthetical rather than an invented one.
  prewarmSkills?: readonly { name: string; slug: string; why?: string; matched?: string[]; loadPath?: string }[];
  // Resolved `hints.skillAdvertisementMode` for this workspace. Absent or `"hints"` keeps the
  // incumbent prewarm line byte-for-byte; `off` suppresses the section entirely; the dense arms
  // render the core advertisement block over the audience/status-filtered catalog instead.
  advertisementMode?: SkillAdvertisementMode;
  // Resolved `frame.sessionStartInjectionMaxTokens` for this workspace (see
  // resolveSessionStartInjectionMaxTokens in @serai/core/hook). Absent falls back to
  // INJECTION_TOKEN_CAP, which is the knob's own default — so an override-free workspace and a
  // direct/unit caller render identical bytes. A workspace whose required transport copy already
  // eats most of the default (the internal-testing-stage briefing alone measures ~330 mixed
  // tokens) raises this instead of silently losing the operations spine.
  injectionTokenCap?: number;
  /**
   * W0.2: the collapsed one-sentence skills-artifact state (see {@link renderSessionStartSkillsState}).
   *
   * Drift / provenance / update nags used to be APPENDED to the finished injection, outside the
   * cap, one sentence each — so every boot reliably spent tokens saying "your skills are stale"
   * while the section that says WHICH skill to load was dropped for want of ~150. Passing the state
   * in here makes it a budgeted section ranked BELOW `skill-prewarm`: the hint outranks the nag,
   * and when there is no room the nag is the thing that goes.
   */
  skillsState?: string;
  /**
   * W0.2: fold the internal-testing-stage briefing to its one-line form.
   *
   * The briefing measures ~337 mixed tokens of required copy. It is worth that on the FIRST turn of
   * a session; on a resume/clear/compact SessionStart the agent has already read it this session,
   * so callers that know this is not the first turn set this and the builder renders
   * `renderTestingStageSessionStartLine` instead. Absent → the briefing, unchanged.
   */
  foldTestingStageBriefing?: boolean;
}

/**
 * Hub-owned skills mode: the hub's own session sync is the authority, so the state sentence is read
 * off THAT summary and the local drift/provenance probes never run (they would both recommend the
 * wrong verb and, in `probeSkillSyncDrift`'s case, commit the local sync manifest on a path that
 * has never owned it).
 */
export interface SessionStartHubOwnedSkillsSync {
  pushed: number;
  pulled: number;
  conflicts: number;
  conflictSlugs?: readonly string[];
  skillsSyncDegraded?: string;
  /**
   * W1-C: the pull did not finish inside `SERAI_SKILL_SYNC_BUDGET_MS` (or the budget is `0`).
   * It outranks every other hub-owned clause: counts from a sync that never completed would be
   * a lie, and the one useful fact is that the work moved to the daemon.
   */
  deferred?: { reason: "timeout" | "disabled"; budgetMs: number };
}

/**
 * Everything the SessionStart skills-state sentence is allowed to know.
 *
 * Deliberately slug-bearing on the provenance side and count-only on the drift side, because that
 * is exactly what the two producers can honestly report: `computeSkillProvenanceDrift` partitions
 * installed shipped skills into identical / diverged / unstamped (so its two lists are disjoint and
 * each length IS a unique-artifact count), while `probeSkillSyncDrift` reports FILE fingerprint
 * changes against the stored manifest and never returns which slugs moved.
 */
export interface SessionStartSkillsStateInput {
  /** Shipped skills whose installed bytes do NOT hash to the canonical bundle (locally modified). */
  divergedSlugs?: readonly string[];
  /** Shipped skills that match the bundle byte-for-byte but carry no `x-serai:` provenance stamp. */
  unstampedSlugs?: readonly string[];
  /** Local skill-FILE changes since the last sync probe (`probeSkillSyncDrift().changes`). */
  localChanges?: number;
  /** The harness self-update verdict for this surface, when the caller already computed it. */
  autoUpdateIncomplete?: boolean;
  surface?: string;
  /**
   * W1-C: personal-tree sync escalations — ledger rows (`skill_sync_state`) that landed on
   * `status: "conflict"` and are waiting on a human (DESIGN §12 N4: the ledger row IS the
   * escalation state of record, and `lastSyncedAt` is the escalation time). Count-only plus the
   * oldest timestamp, because that is what one bounded store read can honestly report.
   */
  escalated?: { count: number; oldestAt?: string };
  /** Wall clock for the escalation age. Injected so the sentence is deterministic under test. */
  now?: Date;
  /** Present only in `skillsMode: "hub-owned"`; when set, it is the ONLY authority. */
  hubOwnedSync?: SessionStartHubOwnedSkillsSync;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** Coarse, honest age for the oldest escalation: whole days, or `<1d` below that. */
export function renderSkillEscalationAge(oldestAt: string, now: Date = new Date()): string | undefined {
  const parsed = Date.parse(oldestAt);
  if (!Number.isFinite(parsed)) return undefined;
  const ageMs = now.getTime() - parsed;
  if (ageMs < 0) return undefined; // a clock-skewed future timestamp claims no age at all
  const days = Math.floor(ageMs / MS_PER_DAY);
  return days >= 1 ? `${days}d` : "<1d";
}

const plural = (count: number, one: string, many: string): string => (count === 1 ? one : many);

/**
 * The skills state, collapsed into ONE sentence — with the verb that actually converges each
 * condition.
 *
 * W0.2 (DESIGN §3.6, L3 §2a) + revise round 1. Three producers used to append one nag each — local
 * drift, provenance drift, harness auto-update — and they could contradict each other in the same
 * injection: the drift lines said "re-install canonical copies with `hub update`" while the harness
 * line said "auto-update incomplete", i.e. `hub update` had ALREADY run and not converged.
 *
 * The first cut of this function collapsed all three into one total with one verb. Review found
 * two defects in that, and both are fixed here:
 *
 * - **It double-counted.** A locally edited shipped skill is BOTH a `probeSkillSyncDrift` change and
 *   a `computeSkillProvenanceDrift` divergence, so `1 + 1` was reported as "2 artifacts". There is
 *   now no combined total at all: each clause carries the count of its own disjoint producer and
 *   says what KIND of thing it counted, so no number claims to be something it is not.
 * - **It named a verb that no-ops.** `hub update` refuses a locally-modified copy (that is what
 *   `--include-local-modified` exists for), and it is a PULL — it cannot carry a local skill edit up
 *   to the hub, which is what `hub sync-skills` does. The verb is now chosen per condition:
 *
 *   | condition | verb |
 *   |---|---|
 *   | installed copy matches the bundle but is unstamped | `hub update` |
 *   | installed copy diverges from the bundle (locally modified) | `hub update --include-local-modified` |
 *   | local skill files changed and the hub does not have them | `hub sync-skills` |
 *   | the harness reports its own auto-update incomplete | `hub doctor` (never `hub update*`) |
 *   | a personal-tree sync escalated to a human (ledger `conflict`) | `hub skill doctor` |
 *
 *   ...and when all three hold at once, the drift verb is the one that goes (see {@link CLAUSE_RANK}).
 *
 * W1-C adds the escalation clause, and revise round 1 makes the ceiling below STRUCTURAL instead of
 * a special case. Two rules now cooperate: the interlock (when it has already put `hub doctor` in the
 * sentence, the escalation clause states its count and age without a second diagnosis verb) and
 * {@link CLAUSE_RANK} (when more clauses hold verbs than the ceiling allows, the lowest-ranked verb
 * is dropped — escalation outranks push, push outranks the drift verb). The first cut enforced only
 * the interlock, so drift + local changes + an escalation rendered three verbs.
 *
 * At most TWO verbs ever appear: the pull clause collapses diverged+unstamped onto
 * `--include-local-modified` whenever anything diverged (it is a superset of the plain form), and
 * the push clause is the only other one. A verb the same injection reports as failing is never
 * recommended: `autoUpdateIncomplete` swaps the pull verb for the diagnosis one and leaves the push
 * verb alone, because a failed harness auto-update says nothing about whether a push would work.
 *
 * Returns `undefined` when there is nothing to say — silence is the correct output for a converged
 * machine, and it is also the correct output when the only fact in hand is an auto-update verdict
 * the harness self-update line already states in full.
 */
interface SkillsStateClause {
  text: string;
  /** The command this clause advertises, if it still holds one after the ceiling is applied. */
  verb?: string;
  rank: number;
}

/**
 * Which verb survives when more conditions hold than the sentence is allowed to advertise.
 *
 * Revise round 1 (review MAJOR-1). The first cut suppressed the escalation verb ONLY on the
 * auto-update interlock branch, so drift + local changes + an escalation rendered THREE verbs and
 * broke the two-verb ceiling this function documents above. The ceiling is now enforced by rank
 * rather than by one special case:
 *
 * - `escalation` first — a `conflict` ledger row means auto-convergence already gave up and a human
 *   is the only thing that can move it.
 * - `push` second — `hub sync-skills` is the ONLY verb that can carry a local edit up to the hub;
 *   nothing else converges that condition.
 * - `pull` last — shipped-copy drift is Serai's own materialisation cache, and the next `hub update`
 *   (including the one the auto-update nudge above this sentence already performs) heals it. Losing
 *   its verb costs the least.
 *
 * Clause ORDER in the sentence is unchanged; only verb retention is ranked.
 */
const CLAUSE_RANK = { escalation: 1, push: 2, pull: 3 } as const;

/** The documented ceiling: at most two commands in one state sentence. */
export const MAX_SKILLS_STATE_VERBS = 2;

function renderSkillsStateClauses(clauses: readonly SkillsStateClause[]): string {
  const ranked = clauses.filter((clause) => clause.verb).sort((left, right) => left.rank - right.rank);
  const demoted = new Set(ranked.slice(MAX_SKILLS_STATE_VERBS));
  return clauses
    .map((clause) => (clause.verb && !demoted.has(clause) ? `${clause.text} — ${clause.verb}` : clause.text))
    .join("; ");
}

export function renderSessionStartSkillsState(input: SessionStartSkillsStateInput): string | undefined {
  // Hub-owned mode: the hub just synced this session's skills. Local drift and local provenance are
  // not the agent's problem there and their verbs are not the converging verbs, so the summary the
  // sync itself produced is the whole story.
  if (input.hubOwnedSync) {
    const { skillsSyncDegraded, conflicts, conflictSlugs, deferred } = input.hubOwnedSync;
    if (deferred) {
      // Fail-open, and honest about it: nothing was reconciled this boot, so report the deferral
      // rather than `pushed 0, pulled 0` (which reads as "converged").
      return "skills: sync deferred (budget) — the sync daemon reconciles the personal tree;"
        + " force it with \`hub sync-skills\`.";
    }
    if (skillsSyncDegraded) {
      return `skills: hub-owned sync degraded (${skillsSyncDegraded}) — see \`hub doctor\`.`;
    }
    if (conflicts > 0) {
      const named = (conflictSlugs ?? []).slice(0, 3).join(", ");
      const detail = named ? ` (${named})` : "";
      return (
        `skills: ${conflicts} hub-owned sync ${plural(conflicts, "conflict", "conflicts")}${detail}` +
        " — preview with \`hub sync-skills\`."
      );
    }
    return undefined;
  }

  const diverged = input.divergedSlugs?.length ?? 0;
  const unstamped = input.unstampedSlugs?.length ?? 0;
  const outOfSync = diverged + unstamped;
  const localChanges = Math.max(0, input.localChanges ?? 0);

  const clauses: SkillsStateClause[] = [];
  let pullClauseUsesDoctor = false;
  if (outOfSync > 0) {
    const copies = `${outOfSync} shipped ${plural(outOfSync, "copy", "copies")}`;
    if (input.autoUpdateIncomplete) {
      pullClauseUsesDoctor = true;
      const where = input.surface ? ` for ${input.surface}` : "";
      clauses.push({ text: `${copies} out of sync, auto-update incomplete${where}`, verb: "see \`hub doctor\`", rank: CLAUSE_RANK.pull });
    } else if (diverged > 0) {
      // `--include-local-modified` also refreshes the unstamped ones, so one verb covers both and
      // the sentence never has to spend a second `hub update`.
      clauses.push({ text: `${copies} locally modified`, verb: "\`hub update --include-local-modified\`", rank: CLAUSE_RANK.pull });
    } else {
      clauses.push({ text: `${copies} unstamped`, verb: "\`hub update\`", rank: CLAUSE_RANK.pull });
    }
  }
  if (localChanges > 0) {
    clauses.push({
      text: `${localChanges} local skill ${plural(localChanges, "change", "changes")} not in the hub`,
      verb: "\`hub sync-skills\`",
      rank: CLAUSE_RANK.push
    });
  }
  const escalatedCount = Math.max(0, input.escalated?.count ?? 0);
  if (escalatedCount > 0) {
    const age = input.escalated?.oldestAt ? renderSkillEscalationAge(input.escalated.oldestAt, input.now) : undefined;
    clauses.push({
      text: `${escalatedCount} escalated${age ? `, oldest ${age}` : ""}`,
      // The interlock rule, unchanged: when the pull clause already routed the operator to
      // `hub doctor`, this clause rides that verb instead of adding a second diagnosis command.
      ...(pullClauseUsesDoctor ? {} : { verb: "\`hub skill doctor\`" }),
      rank: CLAUSE_RANK.escalation
    });
  }
  if (clauses.length === 0) return undefined;
  return `skills: ${renderSkillsStateClauses(clauses)}.`;
}

/**
 * SessionStart sources on which the internal-testing briefing may be FOLDED to its one-liner.
 *
 * Revise round 1 (review MAJOR-6). The first cut denylisted `startup` — i.e. it folded on
 * everything else — which silently included `clear`. The fold's whole premise is "the agent already
 * read this briefing and it is still in context"; `/clear` empties the context window by
 * definition, so folding there produces a session that never contains the briefing at all, under the
 * one posture (`testingStage`) that exists to make sure it is read. An allowlist cannot acquire that
 * bug when a new source is added: an unknown source renders the full briefing, which is only ever
 * wasteful, never silencing.
 *
 * - `resume` — the transcript is restored, so the briefing is genuinely still in context.
 * - `compact` — the transcript is summarised rather than discarded, and the post-compact restore
 *   path re-states session identity; the briefing's actionable half is kept by the folded line.
 * - `startup` / `clear` / anything unknown / absent — full briefing.
 */
const FOLDABLE_TESTING_STAGE_SOURCES: readonly string[] = ["resume", "compact"];

export function shouldFoldTestingStageBriefing(source: string | undefined): boolean {
  return source !== undefined && FOLDABLE_TESTING_STAGE_SOURCES.includes(source);
}

/**
 * Does this harness self-update line report a run that did NOT converge?
 *
 * Reads the verdict the renderer actually emitted (`renderHarnessReconcileResult` in
 * harness-session-start.ts) rather than re-probing the filesystem, so the two can never disagree
 * about whether `hub update` is still a sensible recommendation.
 */
export function harnessNudgeReportsAutoUpdateIncomplete(nudge: string | undefined): boolean {
  if (!nudge) return false;
  return /auto-update (?:incomplete|failed|partially applied)/.test(nudge);
}

/**
 * Read the hook's persisted prewarm selection off a hook evaluation's event metadata.
 *
 * Selector-divergence guard: the core SessionStart selector (packages/core harness.ts) scores with
 * the live ANN shortlist and the host's `loadedSkillNames`; re-running `selectSkillHints(context, 3)`
 * inside the injection builder has neither input, so the two sets diverge exactly when the semantic
 * arm fires. The delivery finalizer maps observed slugs through the PERSISTED hints, so a divergent
 * slug contributes nothing and every persisted hint is recorded as dropped — deleting
 * `metadata.skillHints` (and the boot offer ledger) while the prewarm line is still rendered.
 * Feeding this back into the builder keeps both sides provably the same set.
 *
 * Returns `undefined` when the evaluation carries no hint array at all (caller falls back to local
 * selection), and `[]` when it carries an empty/unparseable one (nothing to prewarm).
 */
export function persistedPrewarmSkillsFromHookMetadata(
  metadata: Record<string, unknown> | undefined
): { name: string; slug: string; why?: string; matched?: string[]; loadPath?: string }[] | undefined {
  const value = metadata?.skillHints;
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const record = item as Record<string, unknown>;
    if (typeof record.name !== "string" || typeof record.slug !== "string") return [];
    // SKR-17: carry the persisted selection basis through so the rendered entry can say WHY it was
    // offered. A non-string (or unrecognised) `why` is simply absent — never guessed.
    return [{
      name: record.name,
      slug: record.slug,
      ...(typeof record.why === "string" && record.why ? { why: record.why } : {}),
      ...(Array.isArray(record.matched) ? {
        matched: record.matched.filter((term): term is string => typeof term === "string")
      } : {}),
      ...(typeof record.loadPath === "string" && record.loadPath.trim() ? { loadPath: record.loadPath } : {})
    }];
  });
}

export interface HarnessMemoryEvidenceIdentity {
  sourceKind: "memories";
  sourceId: string;
  citationId: string;
}

/** Render observation only: delivery does not claim the agent read or used the evidence. */
export interface HarnessEvidenceDelivery {
  schemaVersion: "evidence-delivery.v1";
  channel: "filesystem-injection";
  section: "memories";
  selectionBasis: "context.items";
  selectedCount: number;
  selected: HarnessMemoryEvidenceIdentity[];
  deliveredCount: number;
  delivered: (HarnessMemoryEvidenceIdentity & { contentTruncated: boolean })[];
  droppedCount: number;
  dropped: (HarnessMemoryEvidenceIdentity & { reason: "preview-limit" | "budget" })[];
  omittedSelectedCount: number;
  omittedDeliveredCount: number;
  omittedDroppedCount: number;
  limits: { maxBytes: number; maxIdentityChars: number; maxEntries: number };
}

const MEMORY_EVIDENCE_LEDGER_LIMIT = 128;
const MEMORY_EVIDENCE_IDENTITY_CHARS = 512;
const MEMORY_EVIDENCE_LEDGER_BYTES = 8192;
const MEMORY_PREVIEW_LIMIT = 3;
const MEMORY_CONTENT_PREVIEW_CHARS = 120;

function memoryEvidenceDelivery(context: ContextBundle | undefined, delivered: boolean): HarnessEvidenceDelivery {
  const selected = (context?.items ?? []).filter((item) =>
    item.sourceKind === "memories" && item.metadata?.structuredPrimary !== true
  );
  const identity = (item: (typeof selected)[number]): HarnessMemoryEvidenceIdentity => ({
    sourceKind: "memories", sourceId: item.sourceId, citationId: item.citationId
  });
  const deliveredCount = delivered ? Math.min(selected.length, MEMORY_PREVIEW_LIMIT) : 0;
  const dropped = selected.slice(deliveredCount);
  const result: HarnessEvidenceDelivery = {
    schemaVersion: "evidence-delivery.v1", channel: "filesystem-injection", section: "memories",
    selectionBasis: "context.items", selectedCount: selected.length,
    selected: [], deliveredCount, delivered: [], droppedCount: dropped.length,
    dropped: [], omittedSelectedCount: selected.length,
    omittedDeliveredCount: deliveredCount, omittedDroppedCount: dropped.length,
    limits: { maxBytes: MEMORY_EVIDENCE_LEDGER_BYTES, maxIdentityChars: MEMORY_EVIDENCE_IDENTITY_CHARS, maxEntries: MEMORY_EVIDENCE_LEDGER_LIMIT }
  };
  const admit = <T extends HarnessMemoryEvidenceIdentity>(
    entries: T[], candidates: T[], omitted: "omittedSelectedCount" | "omittedDeliveredCount" | "omittedDroppedCount"
  ) => {
    for (const candidate of candidates) {
      if (candidate.sourceId.length > MEMORY_EVIDENCE_IDENTITY_CHARS || candidate.citationId.length > MEMORY_EVIDENCE_IDENTITY_CHARS) continue;
      entries.push(candidate);
      result[omitted] -= 1;
      if (Buffer.byteLength(JSON.stringify(result), "utf8") > MEMORY_EVIDENCE_LEDGER_BYTES) {
        entries.pop();
        result[omitted] += 1;
      }
    }
  };
  admit(result.delivered, selected.slice(0, deliveredCount).map((item) => ({
    ...identity(item), contentTruncated: item.metadata?.retrievalContentTruncated === true || item.content.length > MEMORY_CONTENT_PREVIEW_CHARS
  })), "omittedDeliveredCount");
  admit(result.selected, selected.slice(0, MEMORY_EVIDENCE_LEDGER_LIMIT).map(identity), "omittedSelectedCount");
  admit(result.dropped, dropped.slice(0, MEMORY_EVIDENCE_LEDGER_LIMIT).map((item, index) => ({
    ...identity(item), reason: index + deliveredCount < MEMORY_PREVIEW_LIMIT ? "budget" as const : "preview-limit" as const
  })), "omittedDroppedCount");
  return result;
}

/** Stamp the exact post-budget observation on the existing paired runtime ledgers. */
export function stampHarnessEvidenceDelivery(
  evaluation: { event: { metadata?: Record<string, unknown> }; receipt?: { metadata?: Record<string, unknown> } },
  result: HarnessContextInjectionResult
): void {
  evaluation.event.metadata = { ...evaluation.event.metadata, evidenceDelivery: result.evidenceDelivery };
  if (evaluation.receipt) {
    evaluation.receipt.metadata = { ...evaluation.receipt.metadata, evidenceDelivery: result.evidenceDelivery };
  }
}

export interface HarnessContextInjectionResult {
  text: string;
  /** Compatibility names retained for existing callers. */
  tokenCap: number;
  tokenCount: number;
  /** AX-8 context-injection accounting vocabulary. */
  tokenBudget: number;
  /** Every rendered block: required copy + admitted optional sections + the trim marker. */
  tokensConsumed: number;
  /**
   * W0.2: the two halves `tokensConsumed` used to blur together.
   *
   * `requiredTokens` is the always-included transport copy (scope, scratchpad/testing-stage
   * contract, governance). It is charged OUTSIDE `tokenBudget`, which is what
   * `frame.sessionStartInjectionMaxTokens` has always claimed and the builder did not do.
   * `optionalTokens` is what the priority-ordered sections actually spent against the budget —
   * the only number the cap governs.
   */
  requiredTokens: number;
  optionalTokens: number;
  candidateCount: number;
  eligibleCount: number;
  selectedCount: number;
  droppedSections: HarnessContextInjectionBudgetedSectionId[];
  evidenceDelivery: HarnessEvidenceDelivery;
  skillHintDelivery: {
    selectedSkillSlugs: string[];
    deliveredSkillSlugs: string[];
    droppedSkillSlugs: string[];
    dropReason?: "budget";
  };
}

export type HarnessContextInjectionAlwaysSectionId = "scope" | "scratchpad" | "governance";

/** Stable identifiers for priority-ordered sections that compete for the SessionStart budget. */
export type HarnessContextInjectionBudgetedSectionId =
  | "external-memory-degradation"
  | "hub-adoption"
  | "project-about"
  | "pending-work"
  | "pending-approvals"
  | "operation-cycles"
  | "soul"
  | "worklog-digest"
  | "memories"
  | "skill-prewarm"
  | "skills-state"
  | "active-goal"
  | "session-intent"
  | "context-handle"
  | "coach-spotlight";

export type HarnessContextInjectionSectionId =
  | HarnessContextInjectionAlwaysSectionId
  | HarnessContextInjectionBudgetedSectionId;

interface HarnessContextInjectionSection<Id extends HarnessContextInjectionSectionId> {
  id: Id;
  text: string;
  /**
   * SKR-17 budget-aware re-render. Sections are atomic by default: they fit or they are dropped and
   * named in the trim marker. A section that can degrade itself supplies this instead, and the
   * budget loop calls it with the room actually left when the full render does not fit — so a
   * prewarm block over budget loses descriptions before it loses a skill, and loses the
   * lowest-ranked skill before it loses the whole section.
   */
  fit?: (remainingTokens: number) => string | undefined;
}

function compactOneLine(value: string | undefined, max = 180): string | undefined {
  const text = value?.replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

function percent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function hubAdoptionGapReason(context: ContextBundle): string | undefined {
  const gaps = context.hubAdoption?.measurementGaps ?? [];
  const gap = gaps.find((item) => item.startsWith("adoptionRatio:"))
    ?? gaps.find((item) => item.startsWith("coverage:"));
  return compactOneLine(
    gap
      ?.replace(/^(?:adoptionRatio|coverage):\s*/, "")
      .replace(/; ratio (?:not computable|is bounded to retained rows)$/, "")
  );
}

function renderHubAdoptionLine(context: ContextBundle): string | undefined {
  const adoption = context.hubAdoption;
  const total = adoption?.total;
  if (!total) return undefined;
  if (total.hubRoutedCalls === 0 && total.bypassEvents === 0) return undefined;
  if (total.routedRate === null || adoption.coverage?.complete !== true) {
    const gapReason = hubAdoptionGapReason(context);
    return `hub adoption ${adoption.windowDays ?? 7}d: measurement gap (${gapReason ?? "source completeness is unverified"})`;
  }
  if (total.routedRate === undefined || total.declinedRate === null || total.declinedRate === undefined) return undefined;
  const topMiss = Object.entries(total.bypassByKind)
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))[0];
  return `hub adoption ${adoption.windowDays ?? 7}d: routed ${percent(total.routedRate)} · declined ${percent(total.declinedRate)} · top miss: ${topMiss && topMiss[1] > 0 ? topMiss[0] : "none"}`;
}

function renderSessionStartCoachSpotlight(context: ContextBundle): string | undefined {
  // Bundles built before the teaching layer (or by paths that skip coach compute)
  // carry no coachSuggestions — teaching stays silent, never crashes the hook.
  const suggestion = (context.coachSuggestions ?? []).find((item) => item.signalClass === "capability-unused");
  if (!suggestion) return undefined;
  const pitch = compactOneLine(suggestion.reason);
  return pitch && suggestion.howTo.cli
    ? `Coach: ${suggestion.title} - ${pitch} (${suggestion.howTo.cli})`
    : undefined;
}

function renderSessionStartWorklogDigest(context: ContextBundle): string | undefined {
  const lines = (context.worklogDigest ?? []).slice(0, 5);
  return lines.length > 0 ? ["Worklog (recent direction):", ...lines].join("\n") : undefined;
}

export function buildHarnessContextInjectionResult(
  context: ContextBundle | undefined,
  options: HarnessContextInjectionOptions = {}
): HarnessContextInjectionResult {
  const tokenCap = options.injectionTokenCap ?? INJECTION_TOKEN_CAP;
  if (!context) {
    const text = `Serai is active. ${governanceLine()}`;
    const tokenCount = countTokens(text, "mixed");
    return {
      text,
      tokenCap,
      tokenCount,
      tokenBudget: tokenCap,
      tokensConsumed: tokenCount,
      // No context → the whole render is the required "Serai is active" + governance line; no
      // optional section was even a candidate.
      requiredTokens: tokenCount,
      optionalTokens: 0,
      candidateCount: 0,
      eligibleCount: 0,
      selectedCount: 0,
      droppedSections: [],
      evidenceDelivery: memoryEvidenceDelivery(undefined, false),
      skillHintDelivery: {
        selectedSkillSlugs: [],
        deliveredSkillSlugs: [],
        droppedSkillSlugs: []
      }
    };
  }

  // Active operating mode (standard/dogfood/safe/read-only/yolo) the harness pushed onto the context so the
  // governance line can describe the ACTUAL posture instead of an unconditional enforcement claim.
  const activeMode = context.activeMode;

  const scope =
    `Serai scope: ${context.workspace?.name ?? context.workspace?.id ?? "workspace"}` +
    (context.project ? ` / ${context.project.name ?? context.project.id}` : "") +
    (context.memoryProvider?.provider ? ` memory=${context.memoryProvider.provider}` : "") +
    (context.memoryProvider?.credentialResolved === false ? " memoryCredential=unresolved" : "") +
    " bootstrap=complete";

  // Fold the intelligence the hub already computed for this scope into the
  // SessionStart injection instead of discarding it (P1.R3 / computed-and-
  // discarded #2). Every section is a deterministic, render-only projection of
  // existing state — memories preserve buildContextBundle's retrieval order,
  // skills keep buildContextBundle's usage-ranked order (P1.R7), goal/snapshot/soul are
  // surfaced verbatim. No LLM, no ranking *decision*; the agent still decides.
  const sections: HarnessContextInjectionSection<HarnessContextInjectionBudgetedSectionId>[] = [];
  const addSection = (id: HarnessContextInjectionBudgetedSectionId, text: string) => {
    sections.push({ id, text });
  };

  // The installed filesystem SessionStart consumes this compact injection rather than the
  // structured frame. Keep recall-degradation honesty ahead of optional digest/memory content.
  const externalMemoryHint = renderExternalMemoryDegradationHint(context.retrieval?.externalMemory);
  if (externalMemoryHint) addSection("external-memory-degradation", externalMemoryHint);

  const hubAdoption = renderHubAdoptionLine(context);
  if (hubAdoption) {
    addSection("hub-adoption", hubAdoption);
  }

  const pendingApprovals = (context.approvals ?? []).filter((approval) => approval.status === "pending");
  if (pendingApprovals.length) {
    addSection("pending-approvals", [
      `Pending approvals (${Math.min(3, pendingApprovals.length)} of ${pendingApprovals.length}; inspect via hub approvals --json):`,
      ...pendingApprovals.slice(0, 3).map((approval) => `- ${approval.id}: ${compactOneLine(approval.toolName, 80)} (${approval.riskLevel})`)
    ].join("\n"));
  }

  const projectAbout = context.project?.about?.trim();
  if (projectAbout) {
    addSection("project-about", `Project about: ${projectAbout.slice(0, 280)}`);
  }

  // Operations-layer v1 (ADR §3.2): surface the actor's assigned pending work at boot so a
  // fired schedule / dispatched trigger that landed a claimable task is visible without polling.
  // Render-only projection of context.pendingWork (built oldest-first, capped, honestly flagged).
  const pendingWork = context.pendingWork;
  if (pendingWork && pendingWork.tasks.length) {
    const header = pendingWork.tasksTruncated
      ? `Pending work assigned to you (${pendingWork.tasks.length} of ${pendingWork.taskCount}; claim via hub_list_workflow_tasks):`
      : `Pending work assigned to you (${pendingWork.taskCount}; claim via hub_list_workflow_tasks):`;
    const lines = pendingWork.tasks.map(
      (task) => `- [${task.kind}] ${compactOneLine(task.title, 80) ?? task.id} (${task.ageBucket}) — ${task.id}`
    );
    addSection("pending-work", [header, ...lines].join("\n"));
  }
  // Open operation cycles are the recurring-ops half of pendingWork: an open cycle is work
  // in flight for an operation this actor owns. Render it so a resumed session continues the
  // cycle (brief → pulls → ingest → close) instead of reopening one.
  if (pendingWork && pendingWork.cycles.length) {
    const header = pendingWork.cyclesTruncated
      ? `Open operation cycles (${pendingWork.cycles.length} shown; close via hub_operation_cycle_close):`
      : `Open operation cycles (${pendingWork.cycles.length}; close via hub_operation_cycle_close):`;
    const lines = pendingWork.cycles.map(
      (cycle) => `- ${compactOneLine(cycle.title, 80) ?? cycle.id} (${cycle.ageBucket}) — cycle ${cycle.cycleNumber}, operation ${cycle.operationId}`
    );
    addSection("operation-cycles", [header, ...lines].join("\n"));
  }

  if (context.soul?.injection?.enabled) {
    // Filesystem surfaces get the same rich persona fields that frame.soul carries
    // for MCP/HTTP: body, anchors, and boundaries are rendered by the core Soul helper.
    addSection("soul", renderSoulInjection(context.soul));
  }

  // The recent worklog delta accompanies recalled facts. Both follow pending actions
  // and precede persona/teaching in the explicit admission priority below.
  const worklogDigest = renderSessionStartWorklogDigest(context);
  if (worklogDigest) {
    addSection("worklog-digest", worklogDigest);
  }

  const memories = (context.items ?? []).filter((item) =>
    item.sourceKind === "memories" && item.metadata?.structuredPrimary !== true
  ).slice(0, MEMORY_PREVIEW_LIMIT);
  if (memories.length) {
    addSection(
      "memories",
      "Relevant memories:\n" +
        memories.map((m) => `- ${m.title}: ${m.content.slice(0, MEMORY_CONTENT_PREVIEW_CHARS)}${m.content.length > MEMORY_CONTENT_PREVIEW_CHARS ? "…" : ""}`).join("\n")
    );
  }

  // ctx-audit-v1 P3a: prewarm skills by relevance, not catalog order, whenever a query basis
  // exists. With an active intent OR a task/taskHint lens the hint selector scores on task
  // tokens + the retrieval engine's semantic signal (skill-system-research-v1 §Gap S6), so a
  // paraphrased task still surfaces the skill the semantic arm ranked highly. Pure catalog-order
  // (the first N skills) is kept ONLY for a query-basis-free boot, which stays byte-stable.
  const hasSkillHintQueryBasis =
    Boolean(context.intent?.active) || Boolean(context.relevanceTask ?? context.task);
  // hints.skillAdvertisementMode: `hints` (the default) keeps every branch below untouched, so the
  // incumbent prewarm line is byte-identical. `off` advertises nothing; the dense arms advertise
  // the whole audience/status-filtered catalog through the core renderer.
  const advertisementMode: SkillAdvertisementMode = options.advertisementMode ?? "hints";
  const denseAdvertisement = advertisementMode === "full-index" || advertisementMode === "compact-categories"
    ? renderSkillAdvertisementBlock({ mode: advertisementMode, eligibleSkills: context.skills ?? [], hints: [] })
    : undefined;
  // SKR-17: selection stays exactly as it was; only the render contract changed. `why` is carried
  // wherever the branch genuinely knows one (the hook's persisted selection, a locally selected
  // hint, the mandatory baseline) and omitted where it does not (catalog order, dense arms).
  let prewarmEntries: { name: string; slug: string; why?: string; matched?: string[]; loadPath?: string }[];
  if (advertisementMode === "off") {
    prewarmEntries = [];
  } else if (advertisementMode !== "hints") {
    // Dense arms advertise the catalog, so the delivery ledger records the catalog as the offered
    // set — never the incumbent hint selection the arm did not render.
    prewarmEntries = denseAdvertisement
      ? (context.skills ?? []).map((skill) => ({ name: skill.name, slug: slugifySkillName(skill.name) }))
      : [];
  } else if (options.prewarmSkills) {
    // Hook-persisted selection wins: never re-select when the caller already knows which hints
    // the lifecycle event recorded (see persistedPrewarmSkillsFromHookMetadata).
    prewarmEntries = options.prewarmSkills.map((entry) => ({
      name: entry.name,
      slug: entry.slug,
      ...(entry.why ? { why: entry.why } : {}),
      ...(entry.matched ? { matched: entry.matched } : {}),
      ...(entry.loadPath ? { loadPath: entry.loadPath } : {})
    }));
  } else if (hasSkillHintQueryBasis) {
    const skillHints = selectSkillHints(context, 3);
    // F-CLI-SESSIONSTART-PREWARM-FALLBACK-DROP-001: relevance selection can be EMPTY even with a
    // query basis (no skill scored on this task, or the workspace has no skills yet). The old code
    // then emitted `[]` and dropped ALL prewarm — the catalog fallback lived only in the
    // no-query-basis else-branch. Fall back to the mandatory baseline skills every Serai session
    // needs (router + closeout) so the agent is still pointed at them, instead of nothing.
    prewarmEntries = skillHints.length
      ? skillHints.map((hint) => ({ name: hint.name, slug: hint.slug, why: hint.why }))
      // "fallback" is the basis the hub itself persists for this same baseline set
      // (`fallbackSkillHintMetadata`), so naming it here restates a recorded fact, not a guess.
      : MANDATORY_PREWARM_SKILLS.map((name) => ({ name, slug: slugifySkillName(name), why: "fallback" }));
  } else {
    // Query-basis-free boot: keep catalog order (first N skills) and claim no selection basis.
    prewarmEntries = (context.skills ?? [])
      .slice(0, 3)
      .map((skill) => ({ name: skill.name, slug: slugifySkillName(skill.name) }));
  }
  // Which prewarmed slugs the rendered section actually carries. It starts as the full selection
  // and is narrowed by sanitization (a non-canonical slug is dropped) and by `fit` when the
  // injection budget squeezes the section, so the delivery ledger records what the agent could
  // read rather than what was selected.
  let prewarmRenderedSlugs: string[] = prewarmEntries.map((entry) => entry.slug);
  if (prewarmEntries.length) {
    if (denseAdvertisement?.text) {
      // The dense arms render the whole catalog through the core advertisement block; they have no
      // per-entry degradation of their own and stay atomic.
      //
      // Revise round 1 (review MAJOR-2): read the delivered set back off what the block ACTUALLY
      // advertised, never off the selection. Since W0.2 gave the dense arms a pointer floor, a
      // catalog that does not fit the caller's room renders `SKILL_HINT_BLOCK_POINTER_LINE` — which
      // names no skill at all — while this seam still reported every candidate slug as delivered.
      // A 60-skill catalog under `full-index` recorded 60 offers against an injection containing
      // zero skill names: exactly the "an offer is never counted as a load" rule this lane's own
      // pointer doc claims to keep.
      if (denseAdvertisement.advertisedSkillIds.length === 0) prewarmRenderedSlugs = [];
      addSection("skill-prewarm", denseAdvertisement.text);
    } else {
      const enriched = enrichPrewarmSkillEntries(prewarmEntries, context);
      const renderPrewarm = (maxTokens: number) =>
        renderPrewarmSkillSection(enriched, options.installedSkillSlugs, options.installedSkillRoot, maxTokens, options.installedSkillPaths, options.installedSkillHomeDir);
      // The un-degraded render: the outer budget below is the only authority on how much room the
      // section gets, so nothing is trimmed here.
      const full = renderPrewarm(Number.MAX_SAFE_INTEGER);
      if (full) {
        // SEC-05A: `enrichPrewarmSkillEntries` drops an entry whose slug is not canonical, so the
        // un-degraded render is already the authority on what is advertised — reading it back here
        // keeps a sanitization-dropped entry out of `deliveredSkillSlugs` even on a boot the budget
        // never squeezed (`fit` only runs when the section is over budget).
        prewarmRenderedSlugs = full.slugs;
        sections.push({
          id: "skill-prewarm",
          text: full.text,
          fit: (remainingTokens) => {
            const fitted = renderPrewarm(remainingTokens);
            if (!fitted) return undefined;
            prewarmRenderedSlugs = fitted.slugs;
            return fitted.text;
          }
        });
      }
    }
  }

  // W0.2: the skills-artifact nag, now a competitor inside the budget rather than an unbudgeted
  // append. Ranked below `skill-prewarm` (see the priority map): "which skill applies to this task"
  // is a capability claim, "your copies are stale" is maintenance, and only one of them changes
  // what the agent does next.
  const skillsState = options.skillsState?.trim();
  if (skillsState) addSection("skills-state", skillsState);

  if (context.goal?.active && context.goal.profile) {
    addSection("active-goal", `Active goal: ${context.goal.profile.name}`);
  }

  if (context.intent?.active && context.intent.text) {
    addSection("session-intent", `Session intent: ${context.intent.text}`);
  }

  if (context.contextSnapshotId) {
    addSection(
      "context-handle",
      `Context handle: ${context.contextSnapshotId} (run hub context-frame --json to hydrate the full frame).`
    );
  }

  const coachSpotlight = renderSessionStartCoachSpotlight(context);
  if (coachSpotlight) {
    addSection("coach-spotlight", coachSpotlight);
  }

  // One-line governance, deduped vs the agent-first contract blob and tagged with
  // the contract hash so the agent can tell when it changed. Retains the
  // "governed by Serai" + "vault://" phrasing the rest of the system relies on.
  const contractTag = context.contractHash ? ` (contract ${context.contractHash.slice(0, 12)})` : "";
  const governance = governanceLine(contractTag, activeMode);

  // The scratchpad expectation (env-gated) is part of the contract, not optional
  // context: agents are told at session start that logging hub friction is expected.
  // Like the governance line it reserves budget up front and rides outside the cap.
  // While the internal-testing stage is on (context.testingStage, resolved once in the
  // bundle) the FIRST turn of a session carries the full briefing rather than the one-liner —
  // deliberately: during our own testing stage the intake filling up outranks the injection
  // staying small.
  // W0.2 fold: on a resume/clear/compact SessionStart the briefing is a paragraph the agent already
  // read this session, and it is REQUIRED copy — every one of its ~337 mixed tokens is one the
  // optional sections never see. The folded line keeps the actionable half (stage on, where to
  // write, how to report a failed tool, the target) and drops the framing. First turn is unchanged.
  //
  // Folded through the UNFOLDED note, never around it: `SERAI_SCRATCHPAD_ENABLED=0` silences the
  // testing-stage briefing too, and a fold that rendered its own line would have resurrected the
  // copy the kill switch exists to remove.
  const unfoldedScratchpadNote = scratchpadSessionStartNote({
    transport: "cli",
    ...(context.testingStage ? { testingStage: context.testingStage } : {})
  });
  const foldedTestingStageLine = unfoldedScratchpadNote && options.foldTestingStageBriefing && context.testingStage?.enabled
    ? renderTestingStageSessionStartLine(context.testingStage, "cli")
    : undefined;
  const scratchpadNote = foldedTestingStageLine ?? unfoldedScratchpadNote;

  // Identity and governance are required transport state, not enrichment. Reserve them before
  // applying the optional-section budget so bootstrap=complete cannot disappear even when the
  // required copy itself exceeds the nominal cap.
  const alwaysIncluded: HarnessContextInjectionSection<HarnessContextInjectionAlwaysSectionId>[] = [
    { id: "scope", text: scope },
    ...(scratchpadNote ? [{ id: "scratchpad" as const, text: scratchpadNote }] : []),
    { id: "governance", text: governance }
  ];
  // Admission and rendered order follow utility: authority, pending action, exclusive
  // evidence and recovery precede optional persona/catalog/maintenance copy. Keep this
  // explicit rather than letting the source order of producers decide who wins the cap.
  //
  // W0.2 re-rank. `skill-prewarm` used to sit at 11 — behind worklog, memories, the context handle,
  // goal, intent, project-about and soul — under a budget that left ~141 tokens for a section whose
  // cheapest useful render is 139. It was not merely unlucky; it was unreachable, and the live
  // banner reported it dropped on every boot. A skill pointer is a CAPABILITY claim (it changes
  // what the agent can do next); worklog/memories/handle/goal/intent/about/soul are enrichment
  // (they colour what it already does). Prewarm therefore moves to 4, directly after the recovery
  // signal `external-memory-degradation`, and everything it passed moves down one:
  // worklog-digest 4→5, memories 5→6, context-handle 6→7, active-goal 7→8, session-intent 8→9,
  // project-about 9→10, soul 10→11. The new `skills-state` nag enters at 12 — below every one of
  // them — and hub-adoption/coach-spotlight keep their places at the back.
  const priority: Record<HarnessContextInjectionBudgetedSectionId, number> = {
    "pending-approvals": 0, "pending-work": 1, "operation-cycles": 2,
    "external-memory-degradation": 3, "skill-prewarm": 4,
    "worklog-digest": 5, "memories": 6, "context-handle": 7,
    "active-goal": 8, "session-intent": 9, "project-about": 10, "soul": 11,
    "skills-state": 12, "hub-adoption": 13, "coach-spotlight": 14
  };
  sections.sort((left, right) => priority[left.id] - priority[right.id]);
  const out: string[] = [scope, governance];
  const droppedSections: HarnessContextInjectionBudgetedSectionId[] = [];
  let prewarmDelivered = false;
  let memoriesDelivered = false;
  let selectedCount = 0;
  // Required transport copy is rendered first and charged OUTSIDE the cap — the contract
  // `frame.sessionStartInjectionMaxTokens` documents and the builder previously broke by seeding
  // the running total with it. `optionalTotal` is the only number the cap bounds.
  const requiredTokens = alwaysIncluded.reduce((sum, section) => sum + countTokens(section.text, "mixed"), 0);
  let optionalTotal = 0;
  // W0.2 reserved floor. Priority alone is not enough: greedy first-fit means three cheap
  // higher-priority sections can still leave less than one prewarm entry's worth of room. Hold
  // `PREWARM_RESERVED_TOKENS` back from every section admitted BEFORE prewarm, then release it the
  // moment prewarm has had its turn — so the floor guarantees prewarm a decidable offer and costs
  // the sections after it nothing.
  let reservedForPrewarm = sections.some((section) => section.id === "skill-prewarm")
    ? Math.min(PREWARM_RESERVED_TOKENS, tokenCap)
    : 0;
  for (const section of sections) {
    if (section.id === "skill-prewarm") reservedForPrewarm = 0;
    const effectiveCap = tokenCap - reservedForPrewarm;
    let text = section.text;
    let cost = countTokens(text, "mixed");
    // SKR-17: a section that can degrade itself gets one chance to fit in the room actually left,
    // BEFORE it is written off. Atomic sections (every other id) are unaffected — they have no
    // `fit`, so the branch below is skipped and the incumbent drop decision stands.
    if (optionalTotal + cost > effectiveCap && section.fit) {
      const fitted = section.fit(effectiveCap - optionalTotal);
      if (fitted !== undefined) {
        text = fitted;
        cost = countTokens(text, "mixed");
      }
    }
    if (optionalTotal + cost > effectiveCap) {
      droppedSections.push(section.id);
      continue;
    }
    out.push(text);
    if (section.id === "skill-prewarm") prewarmDelivered = true;
    if (section.id === "memories") memoriesDelivered = true;
    selectedCount += 1;
    optionalTotal += cost;
  }
  let total = requiredTokens + optionalTotal;
  // C11 honest truncation. The marker is REQUIRED copy, not a competitor: it rides outside the
  // optional-section budget exactly as the scratchpad note and the governance line do, so it can
  // never be the thing the budget drops and — more importantly — reserving room for it can never
  // evict a section that would otherwise have fitted.
  //
  // The rejected alternative was to charge its worst case before the selection loop. Measured on
  // this tree, that inverts the selector at the margin: greedy selection is size-biased first-fit
  // (`continue`, not `break`), so even a ~40-token reservation — the cost of a single-id marker
  // after the FW-F6 compaction — makes a ~450-token prewarm block the one that no longer fits, and
  // the freed room then admits the ~40-token section whose eviction triggered the marker in the
  // first place. A reservation would in fact have to be far larger than that: the marker names
  // every dropped id, so the five- and six-id drop sets this repo's internal-testing-stage posture
  // produces measure ~68-124 mixed tokens (the spread is the 64-hex context handle, ~49 mixed
  // tokens on its own, which the marker carries only when the `context-handle` block was itself
  // evicted). Paying that as overflow on a boot that was already trimming beats trading a large
  // section for a small one — and the cap is a soft budget for enrichment, not a ceiling on the
  // delivered message (the SessionStart caller appends the proxy advertisement and the self-update
  // / skills-sync nudges after this render, unbudgeted).
  const trimMarker = droppedSections.length > 0
    ? renderInjectionTrimMarker(droppedSections, context.contextSnapshotId, tokenCap, {
        required: requiredTokens,
        optional: optionalTotal
      })
    : undefined;
  if (trimMarker) {
    out.push(trimMarker);
    total += countTokens(trimMarker, "mixed");
  }
  if (scratchpadNote) out.push(scratchpadNote);
  const text = out.join("\n\n");
  const selectedSkillSlugs = prewarmEntries.map((entry) => entry.slug);
  // SKR-17: a section that degraded to fit delivered only its surviving entries. Reporting the
  // full selection there would tell the offer ledger a skill was advertised that the agent never
  // saw — the same lie the whole-section drop already avoids.
  const deliveredSkillSlugs = prewarmDelivered ? prewarmRenderedSlugs : [];
  const deliveredSet = new Set(deliveredSkillSlugs);
  const droppedSkillSlugs = selectedSkillSlugs.filter((slug) => !deliveredSet.has(slug));
  const tokenCount = countTokens(text, "mixed");
  const result: HarnessContextInjectionResult = {
    text,
    tokenCap,
    tokenCount,
    tokenBudget: tokenCap,
    tokensConsumed: total,
    requiredTokens,
    optionalTokens: optionalTotal,
    candidateCount: sections.length,
    eligibleCount: sections.length,
    selectedCount,
    droppedSections,
    evidenceDelivery: memoryEvidenceDelivery(context, memoriesDelivered),
    skillHintDelivery: {
      selectedSkillSlugs,
      deliveredSkillSlugs,
      droppedSkillSlugs,
      ...(droppedSkillSlugs.length > 0 ? { dropReason: "budget" as const } : {})
    }
  };
  if (benchTraceCaptureEnabled()) attachContextDeliverySource(result, contextDeliverySourceFromInjection(context,
    memories.map(item => {
      const text = `- ${item.title}: ${item.content.slice(0, MEMORY_CONTENT_PREVIEW_CHARS)}${item.content.length > MEMORY_CONTENT_PREVIEW_CHARS ? "…" : ""}`;
      return {
        sourceKind: item.sourceKind, sourceId: item.sourceId, citationId: item.citationId,
        text, emittedText: redactAgentVisibleText(text),
        contentTruncated: item.content.length > MEMORY_CONTENT_PREVIEW_CHARS || item.metadata?.retrievalContentTruncated === true
      };
    })
  ));
  return result;
}

export function buildHarnessContextInjection(
  context: ContextBundle | undefined,
  options: HarnessContextInjectionOptions = {}
): string {
  return buildHarnessContextInjectionResult(context, options).text;
}
