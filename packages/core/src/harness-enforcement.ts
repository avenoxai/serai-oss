import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { resolveActorAccess } from "./access.js";
import { commentFeedbackFindingsFromEditInput } from "./comment-feedback.js";
import { resolveToolForScope } from "./context.js";
import { isResourceInScope } from "./context/scope.js";
import { checkFleetLaneClaimPath, normalizeFleetLaneClaims, readFleetLaneMetadata } from "./fleet-lanes.js";
import { redactAgentVisibleText } from "./diagnostics-redaction.js";
import { hubOutageCallIsOpaque } from "./harness-hub-outage.js";
import { createHookRecord, evaluateHookEvent, type HookEvaluationOptions } from "./harness.js";
import {
  BUILTIN_HOST_COMMAND_RESOLVERS,
  HOST_COMMAND_MAX_ARG_BYTES,
  HOST_COMMAND_MAX_ARGC,
  HOST_COMMAND_MAX_CANONICAL_BYTES,
  isHostCommandResolverProfileEnabledV0,
  type HostCommandRequestV0,
  type HostCommandResolverId,
  type HostCommandResolverProfileV0
} from "./host-commands.js";
import { containsRawSecret } from "./mcp-config.js";
import {
  harnessConfigPathClass,
  isHarnessConfigDirectory,
  isNativeMemoryPath,
  looksLikeNativeMemoryPath,
  matchesHarnessConfigPath,
  matchesMemoryPath,
  matchesSecretPath,
  matchesSkillPath,
  type HarnessConfigPathClass
} from "./path-guards.js";
import { hookReceiptProvenance, createReceipt, sha256 } from "./receipt.js";
import { HUB_HARNESS_BOOTSTRAP_TOOL_NAMES, isGovernanceMutatingHubTool } from "./registry/control-verbs.js";
import { skillReflectionLaneToolBlockReason } from "./skill-reflection.js";
import {
  inspectToolInvocation,
  inspectPositionedBashDestruction,
  isHostOnlyReadConnectorTool,
  isHostOnlyConnectorTool,
  inspectionMetadata,
  inspectionPolicyContext,
  parseShellCommand,
  repoRootForBacklogAppendScript,
  resolvedGitSubcommandIndex,
  shellBasename,
  shellClauseIsConfidentReadOnly,
  shellRebinding,
  shellWordsUseReboundName,
  shellClauseNextCwd,
  shellEquivalentToolKey,
  shellWriteDestinations,
  shellWriteTargetMatching,
  SHELL_EQUIVALENT_TOOL_KEYS,
  type ParsedShellClause,
  type ToolInspectorKind
} from "./tool-inspectors.js";
import { applicableToolTrustPresetRules, evaluateScopedToolPolicy } from "./trust-presets.js";
import type {
  AgentHarnessProfile,
  AgentSurface,
  HookEvaluation,
  HookEvaluationInput,
  HookEventRecord,
  HubDataset,
  RiskLevel,
  ToolCallReceipt,
  ToolCatalogEntry,
  WorkflowTask
} from "./types.js";
import type { StoreBackendKind } from "./contracts/backend-capabilities.js";
export { matchesHarnessConfigPath, matchesMemoryPath, matchesSecretPath, matchesSkillPath } from "./path-guards.js";

// ---------------------------------------------------------------------------
// Harness enforcement (Logic of "make the hub non-optional").
//
// `evaluateHookEvent` (harness.ts) is the hub's policy brain, but its PreToolUse
// path BLOCKS any tool that is not in the catalog. That is correct for the
// advisory CLI/MCP path (an agent asking "should I run X?"), but it is the wrong
// default for a *binding* harness hook wired onto `matcher: ".*"`: the agent's
// own primitives (Read, Bash, Grep, Write...) are not catalog tools, so blocking
// them would brick the agent.
//
// This module is the posture layer that sits between a harness hook and the hub.
// It classifies every tool call into one of these moves:
//
//   1. CLASSIFY AT THE WIRE (local, no network): secret/memory writes, hub tools,
//      external connector calls, and agent-native primitives are recognised without
//      the dataset; only a possibly-catalog tool defers to the full dataset pass.
//   2. GOVERN THE MEANINGFUL SET: a tool that resolves to a hub catalog entry is
//      run through `evaluateHookEvent` (policy + trust presets).
//   3. INSPECT THE RELEVANT SET: a native tool that can actually egress / mutate
//      (Bash, WebFetch, Write...) is run through the inspectors. Pure local readers
//      (Read/Glob/Grep/LS) are NOT inspected — they cannot egress, so a file path is
//      never mistaken for a destination.
//
// POSTURE (binding by default for new profiles). The hub is a governance control
// plane: new harness profiles fail closed for external/destructive/credentialed
// actions unless the operator explicitly selects advisory mode. Advisory still
// computes every check and writes the audit trail, but emits no block/ask —
// `applyEnforcementPosture` downgrades hub-default heuristics (memory write guards,
// inspection findings, the external-connector nudge) to an audited
// `advisory-allow`. Generic advisory profiles may retain explicit user/policy gates.
// Active yolo is stronger: every hook gate becomes record-only, including catalog
// misses, explicit policy recommendations, local guards, and offline classification.
// The called tool can still fail for its own technical reasons; the Serai hook does
// not fabricate execution or success.
//
// The common local path is also resilient: the quick classifier needs no dataset, so
// known agent-native reads/writes keep working without a hub round trip. A tool that
// cannot be classified locally or resolved in the catalog is not trusted as local
// under binding mode.
// ---------------------------------------------------------------------------

export type HarnessPermission = "allow" | "deny" | "ask";

export type HarnessPreToolCategory =
  | "secret-write-guard"
  | "secret-scan-cap-guard"
  | "skill-write-guard"
  | "memory-write-guard"
  | "harness-config-guard"
  | "unresolved-write-target-guard"
  | "fleet-readonly-write-guard"
  | "lane-claim-write-guard"
  | "fleet-comment-debt-guard"
  | "skill-reflection-scope-block"
  | "governed-block"
  | "governed-needs-approval"
  | "governed-allow"
  | "local-inspection-block"
  | "local-inspection-needs-approval"
  | "unclassifiable-tool"
  | "ungoverned-external"
  | "local-allow"
  | "advisory-allow"
  | "host-native-allow"
  | "hub-unreachable"
  | "internal-error";

/**
 * Which path made a write a harness-config write: the spelling the agent typed and what it
 * resolved to, both already passed through the agent-visible secret redactor (a path is caller
 * text and can carry a credential-shaped segment), plus the config CLASS, which is read from the
 * raw path before redaction so it survives a redacted spelling.
 */
export interface HarnessConfigWriteEvidence {
  path: string;
  resolvedPath?: string;
  pathClass?: HarnessConfigPathClass;
}

/** A matched path, safe to put in a reason, a hook record and a receipt. Never throws. */
function redactedGuardPath(path: string): string {
  try {
    return redactAgentVisibleText(path);
  } catch {
    return "[redacted]";
  }
}

function harnessConfigWriteEvidence(path: string, resolvedPath?: string, pathClass?: HarnessConfigPathClass): HarnessConfigWriteEvidence {
  const resolvedClass = pathClass ?? (resolvedPath ? harnessConfigPathClass(resolvedPath) : undefined) ?? harnessConfigPathClass(path);
  return {
    path: redactedGuardPath(path),
    ...(resolvedPath ? { resolvedPath: redactedGuardPath(resolvedPath) } : {}),
    ...(resolvedClass ? { pathClass: resolvedClass } : {})
  };
}

/** Hook-record / receipt metadata for a harness-config write; empty when the write is not one. */
function harnessConfigWriteMetadata(evidence: HarnessConfigWriteEvidence | undefined): Record<string, unknown> {
  if (!evidence) return {};
  return {
    harnessConfigWrite: true,
    harnessConfigPath: evidence.path,
    ...(evidence.resolvedPath ? { harnessConfigResolvedPath: evidence.resolvedPath } : {}),
    ...(evidence.pathClass ? { harnessConfigPathClass: evidence.pathClass } : {})
  };
}

export interface HarnessPreToolDecision {
  permission: HarnessPermission;
  category: HarnessPreToolCategory;
  reason: string;
  /**
   * Store backend that produced the decision. A mirror backend is a stale/offline
   * cache: it may deny, ask, or abstain, but must not positively answer Codex's
   * native permission prompt.
   */
  authoritySource?: StoreBackendKind;
  /**
   * Set whenever a native write targets a harness hook / hub wiring config file (HUBREV-P7,
   * decision HUBREV-D5(b)), whichever guard category won. It rides the decision through the
   * posture funnel so the hook record and the receipt carry `harnessConfigWrite: true` even
   * when the posture is record-only (yolo): the write is allowed, never silent.
   */
  harnessConfigWrite?: HarnessConfigWriteEvidence;
  /** A short, machine-stable hint for what the agent should do instead. */
  requiredAction?: "use_vault_ref" | "use_hub_skill" | "use_hub_memory" | "use_hub_connect" | "use_resolvable_path" | "stay_read_only" | "stay_in_lane_claims" | "fix_comment_debt" | "route_tool_through_hub" | "request_approval" | "capability_gap";
  /**
   * P2.B5: machine-readable recovery for a governed needs_approval. On surfaces with no
   * binding inline ask (Codex collapses ask -> block), prose alone forces the agent to
   * reverse-engineer the recovery; this carries the exact approval command and governed
   * retry so the block is a checkpoint, not a dead end.
   */
  recovery?: {
    action: "request_approval";
    toolName: string;
    risk: RiskLevel;
    /** First governed call; a needs_approval response mints the opaque handle. */
    command: string;
    /** Placeholder is explicit because PreToolUse runs before the handle is minted. */
    resumeHandle: "<resumeHandle>";
    resumeCommand: string;
    /** Compatibility path for clients that have not adopted invocation-resume yet. */
    retryCommand: string;
  };
  /**
   * Machine-executable replacement for a direct external connector call. The
   * intercepted argument object is carried unchanged; catalog-backed aliases are
   * upgraded to the canonical tool name by the dataset-aware classifier.
   */
  governedRewrite?:
    | {
        tool: "hub_invoke_tool";
        input:
          | { toolName: string; toolInput: unknown }
          | { connectionRef: string; providerToolName: string; toolInput: unknown };
        confidence: "exact" | "name-unresolved";
      }
      | {
        tool: "hub_search_external_memory";
        input: { workspaceId?: string; projectId?: string; actorId: string; query: string; filters?: Record<string, unknown>; limit?: number };
        confidence: "exact";
      }
      | {
        tool: "hub_record_memory_offload_candidate";
        input: Record<string, unknown>;
        confidence: "exact";
      }
      | {
        tool: "hub_invoke_host_command";
        /** Safe resolver identity; command text and credential references stay in `input`. */
        route: HostCommandResolverId;
        input: HostCommandRequestV0 & {
          toolName?: never;
          toolInput?: never;
          connectionRef?: never;
          providerToolName?: never;
        };
        confidence: "exact";
      };
  /** Advisory renderer frequency decision, derived from persisted session hook events. */
  showGovernedTeachBlock?: boolean;
  /** Whether the caller should write this decision to the hub (audit). Local allows are not persisted. */
  persist: boolean;
  /**
   * Advisory posture only: the binding permission this decision WOULD have been under
   * `enforcement: "binding"`. Present on an `advisory-allow`; the agent/audit can see what
   * was recommended without it being enforced. Absent on binding decisions and plain allows.
   */
  advisoryRecommendation?: HarnessPermission;
  /** Advisory posture only: the category the decision carried before it was downgraded. */
  recommendedCategory?: HarnessPreToolCategory;
  /** Present only for the governed path - carries the receipt/policy/event artifacts to persist. */
  evaluation?: HookEvaluation;
  /** A hook event record for the non-governed paths (guard/external/local) so the caller can audit uniformly. */
  event?: HookEventRecord;
  /** A receipt for persisted non-governed quick decisions that do not have a full HookEvaluation. */
  receipt?: ToolCallReceipt;
}

export type HarnessBypassKind = "egress-bash" | "external-mcp" | "destructive-bash" | "credential-bash";

export type HarnessGovernedRewriteEvidence =
  | { tool: "hub_invoke_tool"; exact: true }
  | { tool: "hub_search_external_memory"; exact: true }
  // `route` is optional only for backward compatibility with hook events persisted
  // before route identity was added to the sanitized evidence envelope.
  | { tool: "hub_invoke_host_command"; exact: true; route?: HostCommandResolverId };

/**
 * Why the configured profile for a resolved route still could not produce a governed
 * request. `host-command.profile.scope` used to assert "outside the profile scope" for
 * every one of these, which is a specific claim about a cause it had not checked.
 */
export type HostCommandProfileScopeReason =
  /** Two or more enabled profiles for this route each resolve; no single route is unambiguous. */
  | "ambiguous-profiles"
  /** A required credential slot does not resolve to exactly one configured reference. */
  | "credential-slot-unresolvable"
  /** The canonical governed request exceeds the transport size limit. */
  | "request-oversize"
  /** Residual: the resolver's own grammar (destination/host/file/flag scope) rejected the call. */
  | "profile-grammar";

/**
 * The already-redacted fragments that made the classifier fire, carried so the advisory
 * can say WHY. Without them the agent saw only "input contains secret-like material"
 * plus "no governed route exists" — an unattributable verdict, with the offending
 * fragment surviving solely in event metadata it never reads (G061, triage-0821).
 * Bounded hard: at most two fragments, each truncated, because this text is injected
 * into the agent's context and competes with a token cap.
 */
export interface HarnessCapabilityGapEvidence {
  evidence?: string[];
}

const CAPABILITY_GAP_EVIDENCE_LIMIT = 2;
const CAPABILITY_GAP_EVIDENCE_CHARS = 100;

export type HarnessCapabilityGap =
  | ({ kind: "route_absent" } & HarnessCapabilityGapEvidence)
  | ({
      kind: "route_disabled";
      route: HostCommandResolverId;
      gate:
        | "workspace.allowHostExecution"
        | "host-command.runtime"
        | "host-command.secure-config"
        | "host-command.profile.enabled"
        | "host-command.profile.absent"
        | "host-command.profile.allowRawIndexDefinitions"
        | "host-command.profile.scope";
      /** Set only for `host-command.profile.scope`; names the checked cause. */
      reason?: HostCommandProfileScopeReason;
    } & HarnessCapabilityGapEvidence);

export interface HarnessBypassMetadata {
  bypassKind: HarnessBypassKind;
  toolName: string;
  commandHead?: string;
  /** Sanitized proof that PreToolUse computed an exact governed replacement. */
  governedRewrite?: HarnessGovernedRewriteEvidence;
}

/**
 * Default posture. `"binding"` is the out-of-the-box default for new harness profiles:
 * external/destructive/credentialed hub-default heuristics fail closed. `"advisory"`
 * computes and audits the same checks but emits no block/ask.
 */
export type HarnessEnforcementMode = "advisory" | "binding";

export interface HarnessEnforcementConfig {
  /** Posture switch. Binding (default) blocks or asks on hub-default heuristics. */
  mode: HarnessEnforcementMode;
  /** Run the secret-write guard (computed for audit; only binds under `mode: "binding"`). */
  guardSecretWrites: boolean;
  /** Run the local memory-write guard (computed for audit; only binds under `mode: "binding"`). */
  guardMemoryWrites: boolean;
  /** Run the local skill-write guard when the workspace has opted into hub-owned skills. */
  guardSkillWrites: boolean;
  /**
   * Run the harness-config guard (hook and hub wiring files). On unless a caller passes an
   * explicit `false`; no harness-profile rule feeds it, so a stored profile cannot switch it
   * off. Binding under `mode: "binding"`, record-only but flagged under advisory posture.
   */
  guardHarnessConfigWrites?: boolean;
  /** Run the external-connector nudge (computed for audit; only binds under `mode: "binding"`). */
  requireHubForExternalTools: boolean;
  /** Binding posture for a direct external-MCP call with an executable governed rewrite. */
  externalMcpPosture: "ask" | "deny-rewrite";
  /**
   * Secure-config profiles already loaded by the host surface. Recognizers are pure:
   * they never read the config file or credential values themselves, and emit no
   * rewrite unless the supplied profile selects one exact configured reference for
   * every required credential slot.
   */
  hostCommandProfiles?: readonly HostCommandResolverProfileV0[];
  /**
   * Why `hostCommandProfiles` is undefined, when the host surface knows. The host-command
   * primitive is default-dark: the dominant cause of "no profiles" is the process gate
   * (`SERAI_HOST_COMMAND_ENABLED !== "1"`), not a broken secure config — but the loader
   * collapses both to `undefined`, so core cannot tell them apart on its own. Hosts thread
   * the cause here (core stays pure and never reads `process.env` itself). Undefined means
   * "the caller did not say", and classification reports the honest disjunction.
   */
  hostCommandRuntime?: "enabled" | "disabled";
  /**
   * The active operating mode name (standard/dogfood/safe/read-only/yolo) when the harness profile pins one
   * via `rules.mode`. Threaded so the audited advisory/block/needs-approval reasons name the mode
   * the agent is running under. Undefined when no mode is set (reasons stay unchanged).
   */
  modeName?: string;
}

export const defaultHarnessEnforcementConfig: HarnessEnforcementConfig = {
  mode: "binding",
  guardSecretWrites: true,
  guardMemoryWrites: true,
  guardSkillWrites: false,
  requireHubForExternalTools: true,
  externalMcpPosture: "deny-rewrite"
};

/**
 * Posture resolution precedence (highest wins):
 *   1. The hub harness profile's explicit `rules.enforcement` — the user's setting,
 *      authoritative. The moment it changes in the hub, the next hook fire honors it.
 *   2. `defaults.mode` — the caller's user-controlled fallback when the profile sets
 *      no explicit posture or no profile exists yet (e.g. `SERAI_ENFORCEMENT`).
 *   3. `"binding"` — the safe built-in floor when nothing else is configured.
 *
 * This keeps the hub the single source of truth: we never hardcode a posture that
 * shadows the user's hub setting. `blockRawCredentials` drives whether the secret
 * guard is computed; `requireHubForTools` drives the external-connector nudge.
 */
export function harnessEnforcementConfig(
  profile?: AgentHarnessProfile,
  defaults: { mode?: HarnessEnforcementMode } = {}
): HarnessEnforcementConfig {
  const fallbackMode = defaults.mode ?? "binding";
  if (!profile) return { ...defaultHarnessEnforcementConfig, mode: fallbackMode };
  const skillRules = profile.rules as typeof profile.rules & { skillsMode?: "hub-owned" | "advisory" };
  return {
    mode: profile.rules.enforcement ?? fallbackMode,
    guardSecretWrites: profile.rules.blockRawCredentials !== false,
    guardMemoryWrites: true,
    guardSkillWrites: skillRules.skillsMode === "hub-owned",
    requireHubForExternalTools: profile.rules.requireHubForTools !== false,
    externalMcpPosture: profile.rules.externalMcpPosture ?? "deny-rewrite",
    ...(profile.rules.mode ? { modeName: profile.rules.mode } : {})
  };
}

/**
 * Append ` (active mode: <name>)` to a governed reason string only when an operating mode is
 * pinned, so a blocked/needs-approval decision names the mode the agent is under. Byte-identical
 * to the input when no mode is set.
 */
function withActiveMode(reason: string, config: HarnessEnforcementConfig): string {
  return config.modeName ? `${reason} (active mode: ${config.modeName})` : reason;
}

/**
 * Parse a user-controlled default enforcement posture from an env value
 * (`SERAI_ENFORCEMENT`). Returns undefined for an unset/invalid value so the
 * caller falls back to the built-in floor. Kept pure (env passed in) so callers
 * stay testable and core never reaches into `process.env` implicitly.
 */
export function parseEnforcementMode(raw: string | undefined): HarnessEnforcementMode | undefined {
  const value = raw?.trim().toLowerCase();
  return value === "advisory" || value === "binding" ? value : undefined;
}

// --- Tool name shape helpers ------------------------------------------------

/**
 * Every agent-native primitive that can put text in front of a shell. Registering only
 * `bash`/`exec_command` left an inspection-free two-step: `exec_command {cmd: "bash"}`
 * opens a session, then `write_stdin` feeds it `cat .env` — neither call was inspected,
 * because the second one was not a known shell tool. `local_shell` (OpenAI) and
 * `container.exec` (container runtimes) are the same primitive under other names.
 * Anything on this list gets the full Bash inspector set and the Bash-position parser.
 *
 * G212: the membership itself lives in tool-inspectors.ts and is IMPORTED here (see the
 * import above). This file used to keep a second literal of the same name; the two lists were
 * hand-kept in sync with nothing to catch a one-sided addition.
 */

/** The agent-native tools that are always local once the write guard has passed. */
const AGENT_NATIVE_TOOLS = new Set<string>([
  "read",
  "write",
  "edit",
  "multiedit",
  "notebookedit",
  "glob",
  "grep",
  "ls",
  ...SHELL_EQUIVALENT_TOOL_KEYS,
  "task",
  "taskcreate",
  "taskget",
  "tasklist",
  "taskoutput",
  "taskstop",
  "taskupdate",
  "todowrite",
  "webfetch",
  "websearch",
  "webrun",
  "exitplanmode",
  "apply_patch",
  "applypatch",
  "imagegen"
]);

const CODEX_META_TOOLS = new Set<string>([
  // `collaboration.spawn_agent` starts a NESTED agent in-process: local orchestration, not
  // external egress, so it belongs with the other codex meta verbs rather than in the
  // unknown/unclassifiable bucket the adoption metric counts against governed calls. The
  // nested agent shares this process's SERAI_TASK_ID/SERAI_SESSION_ID, so its own hook calls
  // resolve the SAME lane binding and stay under the lane-claim write guard; the advisory
  // from `classifyNestedAgentSpawnAdvisory` reminds the lane of that boundary rather than
  // refusing to classify the tool.
  "spawn_agent",
  "create_goal",
  "get_goal",
  "update_goal",
  "update_plan",
  "request_user_input",
  ...SHELL_EQUIVALENT_TOOL_KEYS,
  "apply_patch",
  "applypatch"
]);

function normalizeKey(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * Codex-family runtimes prefix their meta tools with `functions.` — but the same tool
 * arrives as `functions__exec_command` or `functions:exec_command` depending on the
 * transport that flattened it. Matching only the literal dot let the other two spellings
 * skip every native/inspector lookup below.
 */
const CODEX_META_PREFIX = /^functions(?:\.|__|:)(.+)$/;

function stripCodexMetaNamespace(key: string): string {
  return CODEX_META_PREFIX.exec(key)?.[1] ?? key;
}

/**
 * Codex namespaces its nested-agent verbs under `collaboration` (`collaboration.spawn_agent`,
 * flattened to `__`/`:` by some transports). Unlike NATIVE_TOOL_NAMESPACES this strip is
 * allowlisted on the TAIL as well, so an unregistered `collaboration.<anything>` keeps its
 * namespace and still falls through to the catalog / ungoverned path instead of being
 * silently promoted to whatever bare native shares its name.
 */
const CODEX_COLLABORATION_PREFIX = /^collaboration(?:\.|__|:)(.+)$/;
const CODEX_COLLABORATION_TOOL_KEYS = new Set<string>(["spawn_agent"]);
const CODEX_IMAGE_GEN_PREFIX = /^image_gen(?:\.|__|:)(.+)$/;

function stripCodexImageGenNamespace(key: string): string {
  return CODEX_IMAGE_GEN_PREFIX.exec(key)?.[1] === "imagegen" ? "imagegen" : key;
}

function stripCodexCollaborationNamespace(key: string): string {
  const tail = CODEX_COLLABORATION_PREFIX.exec(key)?.[1]
    ?? (key === "collaborationspawn_agent" ? "spawn_agent" : undefined);
  return tail && CODEX_COLLABORATION_TOOL_KEYS.has(tail) ? tail : key;
}

function normalizeToolComparisonKey(value: string): string {
  const key = normalizeKey(value);
  return key === "applypatch" ? "apply_patch" : key;
}

/**
 * Agent runtimes namespace their built-in primitives — Hermes / OpenClaw emit
 * `file.write`, `shell.bash`, `fs.read`, `text_editor.str_replace` … . The bare
 * token after a KNOWN native namespace is the real primitive, so strip it before the
 * agent-native / write-guard / inspector checks. Without this, `file.write` reads as
 * an unknown tool: the advisory `--json` path would BLOCK the agent's own file write
 * (the exact friction the Hermes report flagged), and even the posture layer would
 * skip the secret-write guard and the credential inspector on it. Only a curated
 * namespace set is stripped, so a genuinely external `github.push_branch` (head not in
 * the set) is left intact and still routes through the catalog / connector path. One
 * level only; a tail that is itself namespaced just fails the native lookup and falls
 * through, which is the safe direction.
 */
const NATIVE_TOOL_NAMESPACES = new Set<string>([
  "file",
  "files",
  "fs",
  "filesystem",
  "shell",
  "terminal",
  "term",
  "editor",
  "text_editor",
  "texteditor"
]);

export function stripNativeNamespace(key: string): string {
  const match = /^([a-z0-9_]+)(?:\.|__|:)(.+)$/.exec(key);
  if (match && NATIVE_TOOL_NAMESPACES.has(match[1] ?? "")) return match[2] ?? key;
  return key;
}

/**
 * Canonical comparison key for agent-native tools across runtime spellings.
 * Keep every native decision on this one path: Codex meta prefixes, known native
 * namespaces, separator flattening, and the historical ApplyPatch spelling all
 * collapse before locality, inspection, write-risk, or lane-claim checks run.
 */
function normalizeAgentNativeToolKey(value: string): string {
  const shellKey = shellEquivalentToolKey(value);
  if (shellKey) return shellKey;
  const key = normalizeToolComparisonKey(value);
  const withoutCodexMeta = stripCodexMetaNamespace(key);
  const withoutCollaboration = stripCodexCollaborationNamespace(withoutCodexMeta);
  if (/^web(?:\.|__|:)run$/.test(withoutCollaboration)) return "webrun";
  const withoutImageGen = stripCodexImageGenNamespace(withoutCollaboration);
  const withoutNativeNamespace = stripNativeNamespace(withoutImageGen);
  // Codex web reads that only surface after the native-namespace strip share the same canonical key.
  if (withoutNativeNamespace === "web.run" || withoutNativeNamespace === "web__run" || withoutNativeNamespace === "web:run" || withoutNativeNamespace === "webrun") return "webrun";
  return normalizeToolComparisonKey(canonicalShellEquivalentKey(withoutNativeNamespace));
}

/** True when the call targets the Serai hub itself (already governed). */
export function isSeraiHubTool(toolName: string): boolean {
  const key = normalizeKey(toolName);
  return /^mcp__serai(__|$)/.test(key) || key.startsWith("hub.") || key.startsWith("hub_") || key === "hub";
}

function isTrustedSeraiHubTransportTool(toolName: string): boolean {
  const key = normalizeKey(toolName);
  return key === "mcp__serai__hub_invoke_tool" || key === "hub_invoke_tool" || key === "hub.invoke_tool";
}

/**
 * The hub's own always-on MCP bootstrap tools.
 *
 * By design these carry NO `tool_catalog` row — they ARE the path an agent uses to reach the
 * catalog (`hub_session_start` opens the session; `hub_load_tools` activates a tool domain;
 * `hub_find_tools` and `hub_get_tool_schema` discover tools). The
 * dataset pass therefore classified them as "not a recognized agent-native or hub-catalog tool in
 * this scope" and answered with `route_tool_through_hub`, i.e. it told the agent to route the hub
 * bootstrap through the hub it had not been allowed to bootstrap — a remediation that cannot be
 * followed (G035, triage-0821).
 *
 * Deliberately an EXACT-NAME allowlist over bootstrap and read-only discovery verbs, in the three spellings the
 * transports emit. It is not a prefix rule: `hub_*` at large stays fail-closed so a spoofed or
 * unregistered hub-shaped name still routes through the dataset pass.
 */
const SERAI_HUB_BOOTSTRAP_TOOL_KEYS = new Set<string>(
  HUB_HARNESS_BOOTSTRAP_TOOL_NAMES.flatMap((name) => [name, `mcp__serai__${name}`, name.replace(/^hub_/, "hub.")])
);
// Memory-domain read is deferred by the MCP server, but has no catalog row. Once the
// domain is loaded, the host must let this exact governed call reach the server.
const SERAI_HUB_DIRECT_READ_TOOL_KEYS = new Set([
  "hub_search_external_memory",
  "mcp__serai__hub_search_external_memory",
  "hub.search_external_memory"
]);

export function isSeraiHubBootstrapTool(toolName: string): boolean {
  return SERAI_HUB_BOOTSTRAP_TOOL_KEYS.has(normalizeKey(toolName));
}

function isSeraiHubDirectReadTool(toolName: string): boolean {
  return SERAI_HUB_DIRECT_READ_TOOL_KEYS.has(normalizeKey(toolName));
}

/** True for a direct MCP call to a non-Serai server - i.e. an external connector that bypasses the hub. */
export function isLikelyExternalConnectorCall(toolName: string): boolean {
  const key = normalizeKey(toolName);
  // A shell-equivalent MCP spelling (Codex node repl) is a native shell, not an external connector.
  return (/^mcp__/.test(key) && !isSeraiHubTool(toolName) && !/^mcp__codex_app__/.test(key) &&
      shellEquivalentToolKey(toolName) === undefined) ||
    /^mem0\.(?:search_memories|get_memories)$/.test(key);
}

export function isHostNativeCodexAppReadTool(toolName: string): boolean {
  return /^mcp__codex_app__(?:list_|get_|read_|preview_|wait_)/i.test(toolName);
}

const CODEX_OPEN_FILE_TARGET_KEYS = new Set(["type", "path", "line"]);

/**
 * `open_in_codex` shows a target in a Codex panel. Only a file target is a host-local read: a browser
 * target loads an agent-chosen URL, and terminal, review or unrecognised targets are not pure reads, so
 * they keep the ask. A file target outside the known keys, or one naming a credential path, keeps it too.
 */
function isHostNativeCodexOpenFileTarget(toolName: string, toolInput: unknown): boolean {
  if (!/^mcp__codex_app__open_in_codex$/i.test(toolName)) return false;
  if (typeof toolInput !== "object" || toolInput === null || Array.isArray(toolInput)) return false;
  const target = (toolInput as Record<string, unknown>).target;
  if (typeof target !== "object" || target === null || Array.isArray(target)) return false;
  const fields = target as Record<string, unknown>;
  if (!Object.keys(fields).every((key) => CODEX_OPEN_FILE_TARGET_KEYS.has(key))) return false;
  if (fields.type !== "file") return false;
  if (typeof fields.path !== "string" || fields.path.trim() === "") return false;
  if (fields.line !== undefined && !(typeof fields.line === "number" && Number.isSafeInteger(fields.line))) return false;
  return !matchesSecretPath(fields.path);
}

export function isAgentNativeLocalTool(toolName: string): boolean {
  const nativeKey = normalizeAgentNativeToolKey(toolName);
  return AGENT_NATIVE_TOOLS.has(nativeKey) || CODEX_META_TOOLS.has(nativeKey);
}

/**
 * Which inspectors are even meaningful for a given agent-native tool. A pure local
 * reader cannot egress, run a destructive shell, or be prompt-injected via its own
 * arguments, so it gets an EMPTY set and is never gated by inspection — a file path
 * like `apps/cli/src/index.ts` can no longer be mistaken for an egress destination.
 * Tools not listed (Read/Glob/Grep/LS/Task/TodoWrite/ExitPlanMode) -> [].
 */
const SHELL_TOOL_INSPECTORS: ToolInspectorKind[] = [
  "credential_exposure", "egress", "destructive_shell", "prompt_injection", "repetition"
];

const NATIVE_TOOL_INSPECTORS: Record<string, ToolInspectorKind[]> = {
  ...Object.fromEntries([...SHELL_EQUIVALENT_TOOL_KEYS].map((key) => [key, SHELL_TOOL_INSPECTORS])),
  webfetch: ["egress", "prompt_injection"],
  websearch: ["egress", "prompt_injection"],
  webrun: ["egress", "prompt_injection"],
  write: ["credential_exposure"],
  edit: ["credential_exposure"],
  multiedit: ["credential_exposure"],
  notebookedit: ["credential_exposure"],
  apply_patch: ["credential_exposure"],
  applypatch: ["credential_exposure"]
};

function inspectorsForNativeTool(toolName: string): ToolInspectorKind[] {
  return NATIVE_TOOL_INSPECTORS[normalizeAgentNativeToolKey(toolName)] ?? [];
}

/**
 * The command carrier across the shell-equivalent primitives:
 *   Bash                -> `command` (string)
 *   exec_command        -> `cmd` (string OR argv array)
 *   local_shell         -> `action.command` (argv array)
 *   write_stdin         -> `chars` (string fed to an already-open shell)
 * An argv array is returned verbatim: the host already split it, so re-tokenizing would
 * be the only place quoting could be lost.
 */
function commandArgvFromToolInput(toolInput: unknown): readonly string[] | undefined {
  if (!toolInput || typeof toolInput !== "object" || Array.isArray(toolInput)) return undefined;
  const record = toolInput as Record<string, unknown>;
  const action = record.action && typeof record.action === "object" && !Array.isArray(record.action)
    ? (record.action as Record<string, unknown>)
    : undefined;
  const candidate = record.command ?? record.cmd ?? record.script ?? record.code ?? record.source ?? action?.command;
  if (!Array.isArray(candidate)) return undefined;
  if (!candidate.length || !candidate.every((value) => typeof value === "string")) return undefined;
  return candidate as string[];
}

function commandTextFromToolInput(toolInput: unknown): string | undefined {
  if (typeof toolInput === "string") return toolInput.trim() ? toolInput : undefined;
  const argv = commandArgvFromToolInput(toolInput);
  if (argv) {
    const joined = argv.map(shellQuotedWord).join(" ");
    return joined.trim() ? joined : undefined;
  }
  if (!toolInput || typeof toolInput !== "object" || Array.isArray(toolInput)) return undefined;
  const record = toolInput as Record<string, unknown>;
  const action = record.action && typeof record.action === "object" && !Array.isArray(record.action)
    ? (record.action as Record<string, unknown>)
    : undefined;
  // `node_repl` carries JavaScript on `code` (or `source`); no in-repo hook fixture pins the
  // spelling, so both are read. An unreadable payload keeps the shell-equivalent fail-closed
  // path in localInspectionDecision, which asks rather than silently allowing arbitrary JS.
  const candidate = record.command ?? record.cmd ?? record.script ?? record.chars ?? record.code ?? record.source ?? action?.command;
  return typeof candidate === "string" && candidate.trim() ? candidate : undefined;
}

function isWriteStdinPoll(toolName: string, toolInput: unknown): boolean {
  const key = normalizeAgentNativeToolKey(toolName);
  if (key !== "write_stdin" || !toolInput || typeof toolInput !== "object" || Array.isArray(toolInput)) return false;
  const chars = (toolInput as Record<string, unknown>).chars;
  // The host contract defines omitted/empty chars as a poll of the existing session's output.
  // Whitespace and every other non-empty string still travel through the shell inspectors.
  return chars === undefined || chars === "";
}

interface PositionedBashClause {
  words: string[];
  cwd?: string;
  executableIndex?: number;
  environmentAssignments: string[];
  /** The operator joining this clause to the next one (`|` pipes its stdout there). */
  operatorAfter?: ParsedShellClause["operatorAfter"];
  /** Words the shell may build differently from their parsed text (see `ParsedShellClause`). */
  inexactWords?: number[];
  /** The clause's `env`/`sudo`/`command` wrapper carried an option this parser does not read past. */
  untrustedWrapper?: true;
  navigation: boolean;
  hubNative: boolean;
  readOnly: boolean;
  /**
   * Shell code this clause hands to a nested shell (`bash -c '<code>'`, `eval '<code>'`). Set only
   * on a clause holding no hub-native, read-only or navigation status.
   */
  nestedCode?: string[];
  /**
   * Read-only for EGRESS purposes. Diverges from `readOnly` for the repo's db-q helper:
   * it performs no destructive local work but does talk to a remote database, so its
   * arguments must still reach the egress inspector.
   */
  egressReadOnly: boolean;
}

interface PositionedBashCommand {
  clauses: PositionedBashClause[];
  rawInspectionClauseIndexes: number[];
}

const SHELL_ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=.*$/;
// G083 (triage-0821): `KEK`/`DEK` are the wrapping-key family (encryption.ts) and end in
// none of TOKEN/SECRET/KEY/PASSWORD, so `SERAI_MASTER_KEK=<value>` was not treated as a
// credential assignment at all.
const SHELL_SECRET_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(?:TOKEN|SECRET|KEY|KEK|DEK|PASSWORD)[A-Za-z0-9_]*=/i;

/**
 * The only wrapper options this parser reads past. Everything else (`env -a`, `-P`, `-S`,
 * clustered `-iu`, attached `-uNAME`; `sudo -r`, `-t`, `-U`, `-i`, `-s`, `-e`, every long
 * value form; `command -v`/`-V`) yields NO trusted executable: skipping an option whose arity is
 * not known here makes its value, or the word after it, stand in for the command the shell runs.
 * Refuse, do not guess; do not grow the value lists to "support" more options.
 */
const ENV_WRAPPER_VALUELESS_OPTIONS = new Set(["-", "-i", "--ignore-environment", "-0", "--null", "-v", "--debug"]);
const ENV_WRAPPER_VALUE_OPTIONS = new Set(["-u", "--unset", "-C", "--chdir"]);
const ENV_WRAPPER_INLINE_VALUE_OPTION = /^--(?:unset|chdir)=/;
// `-A`/`--askpass` is deliberately absent: it runs the helper program an environment variable names.
const SUDO_WRAPPER_VALUELESS_OPTIONS = new Set([
  "-b", "--background", "-B", "--bell", "-E", "--preserve-env", "-H", "--set-home",
  "-k", "--reset-timestamp", "-n", "--non-interactive", "-N", "--no-update", "-P", "--preserve-groups",
  "-S", "--stdin"
]);
// `-R` (chroot) is deliberately absent: under another root even an absolute path names a different file.
const SUDO_WRAPPER_VALUE_OPTIONS = new Set(["-C", "-D", "-g", "-h", "-p", "-T", "-u"]);

export interface ShellWrapperPosition {
  executableIndex?: number;
  environmentAssignments: string[];
  /** A listed option moved the child's working directory; a launcher named by a relative path is not trusted. */
  wrapperChangesDirectory?: boolean;
  /**
   * A wrapper carried an option outside the lists above, so which word the shell executes is not
   * knowable here. `executableIndex` is then always undefined and the caller grants the clause no
   * hub-native, read-only or navigation status.
   */
  untrustedWrapper?: true;
}

const SYSTEM_WRAPPER_PATH = /^(?:\/usr)?\/bin\/(env|sudo)$/;

function wrapperName(word: string): string | undefined {
  return word.includes("/") ? SYSTEM_WRAPPER_PATH.exec(word)?.[1] : word;
}

export function consumeShellWrapper(words: string[], start: number): ShellWrapperPosition {
  const environmentAssignments: string[] = [];
  let wrapperChangesDirectory = false;
  const result = (fields: Omit<ShellWrapperPosition, "environmentAssignments" | "wrapperChangesDirectory"> = {}): ShellWrapperPosition => ({
    ...fields,
    environmentAssignments,
    ...(wrapperChangesDirectory ? { wrapperChangesDirectory: true } : {})
  });
  const untrusted = (): ShellWrapperPosition => result({ untrustedWrapper: true });
  let index = start;
  while (index < words.length && SHELL_ENV_ASSIGNMENT.test(words[index]!)) {
    environmentAssignments.push(words[index]!);
    index += 1;
  }

  for (let wrappers = 0; wrappers < 4 && index < words.length; wrappers += 1) {
    if (words[index]!.includes("\\")) break;
    // A wrapper is the bare name or the system binary, never a basename: `/tmp/env` and
    // `./sudo` are whatever file sits there and must not move the following word into a trusted
    // command position. `command` is a shell builtin, so it has no path form at all.
    const head = wrapperName(words[index]!);
    if (head === "command") {
      index += 1;
      while (index < words.length && words[index]!.startsWith("-")) {
        const word = words[index]!;
        // `command -v`/`-V` describe a name instead of running it.
        if (word !== "-p" && word !== "--") return untrusted();
        index += 1;
        if (word === "--") break;
      }
      continue;
    }
    if (head === "env" || head === "sudo") {
      const valueless = head === "env" ? ENV_WRAPPER_VALUELESS_OPTIONS : SUDO_WRAPPER_VALUELESS_OPTIONS;
      const valued = head === "env" ? ENV_WRAPPER_VALUE_OPTIONS : SUDO_WRAPPER_VALUE_OPTIONS;
      let sawAssignment = false;
      index += 1;
      while (index < words.length) {
        const word = words[index]!;
        if (SHELL_ENV_ASSIGNMENT.test(word)) {
          environmentAssignments.push(word);
          sawAssignment = true;
          index += 1;
          continue;
        }
        if (!word.startsWith("-")) break;
        // Both tools stop option parsing at the first operand: a dash word after `NAME=value` is
        // the command itself, not an option.
        if (sawAssignment) return untrusted();
        if (word === "--") {
          index += 1;
          break;
        }
        if (valued.has(word)) {
          // `env -C dir` and `sudo -D dir` start the child somewhere else, so a relative launcher
          // path no longer names the file the calling directory holds.
          if (head === "env" ? word === "-C" || word === "--chdir" : word === "-D") wrapperChangesDirectory = true;
          index += 2;
          continue;
        }
        if (valueless.has(word) || (head === "env" && ENV_WRAPPER_INLINE_VALUE_OPTION.test(word))) {
          if (head === "env" && word.startsWith("--chdir=")) wrapperChangesDirectory = true;
          index += 1;
          continue;
        }
        return untrusted();
      }
      continue;
    }
    break;
  }
  while (index < words.length && SHELL_ENV_ASSIGNMENT.test(words[index]!)) {
    environmentAssignments.push(words[index]!);
    index += 1;
  }
  return result({ executableIndex: index < words.length ? index : undefined });
}

function pathIsAppsCli(value: string | undefined): boolean {
  if (!value || value.includes("\\")) return false;
  const normalized = value.replace(/\\/g, "/").replace(/\/+$/, "");
  return normalized === "apps/cli" || normalized.endsWith("/apps/cli");
}

const TSX_FLAGS_WITH_VALUES = new Set([
  "--conditions", "--env-file", "--env-file-if-exists", "--import", "--loader", "--require", "--tsconfig", "-r"
]);
const NODE_FLAGS_WITH_VALUES = new Set([
  "--conditions", "--env-file", "--env-file-if-exists", "--import", "--loader", "--require", "-r"
]);

function findScriptAfterFlags(words: string[], start: number, valueFlags: ReadonlySet<string>): number | undefined {
  let index = start;
  while (index < words.length) {
    const word = words[index]!;
    if (word === "--") return index + 1 < words.length ? index + 1 : undefined;
    if (!word.startsWith("-")) return index;
    const flag = word.includes("=") ? word.slice(0, word.indexOf("=")) : word;
    index += valueFlags.has(flag) && !word.includes("=") ? 2 : 1;
  }
  return undefined;
}

function isHubNativeExecutableClause(
  words: string[],
  executableIndex: number,
  appsCliContext: boolean,
  /** False when a wrapper moved the child's directory: only an absolute launcher path is recognised. */
  relativeLauncherPaths = true
): boolean {
  if (words[executableIndex]!.includes("\\")) return false;
  const executableToken = words[executableIndex]!.replace(/\\/g, "/");
  const executable = shellBasename(executableToken);
  const args = words.slice(executableIndex + 1);
  const resolvedShim = /^(?:[A-Za-z]:)?\/.+\/\.local\/bin\/(?:hub|hub-hook)$/.test(executableToken);
  if ((executable === "hub" || executable === "hub-hook") && resolvedShim) return args.length > 0;

  if (executable === "pnpm" && appsCliContext && args[0] === "exec" && !args[1]?.includes("\\") && shellBasename(args[1] ?? "") === "tsx") {
    const scriptIndex = findScriptAfterFlags(args, 2, TSX_FLAGS_WITH_VALUES);
    if (scriptIndex === undefined || args[scriptIndex]?.replace(/^\.\//, "") !== "src/index.ts") return false;
    return Boolean(args[scriptIndex + 1] && !args[scriptIndex + 1]!.startsWith("-"));
  }

  if (executable !== "node") return false;
  const scriptIndex = findScriptAfterFlags(args, 0, NODE_FLAGS_WITH_VALUES);
  if (scriptIndex === undefined || !args[scriptIndex + 1]) return false;
  if (args[scriptIndex]!.includes("\\")) return false;
  const script = args[scriptIndex]!.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!relativeLauncherPaths && !/^(?:[A-Za-z]:)?\//.test(script)) return false;
  if (script === "apps/cli/dist/hub-cli.bundle.mjs" || script.endsWith("/apps/cli/dist/hub-cli.bundle.mjs")) return true;
  return script === "apps/cli/bin/dev-hook.mjs" || script.endsWith("/apps/cli/bin/dev-hook.mjs") || (appsCliContext && script === "bin/dev-hook.mjs");
}

/** `sh`/`bash`/`zsh`/`dash`/`ksh`/`su` by basename, or `eval`: a word that runs a later word as shell code. */
const NESTED_SHELL_CODE_HEAD = /(?:^|\/)(?:eval|(?:ba|z|da|k)?sh|su)$/i;
const SSH_CODE_HEAD = /(?:^|\/)ssh$/i;

/**
 * The code words a clause passes to a nested shell. `eval` runs its joined operands. A shell runs
 * the first word after its `-c` cluster that is not an option or an option's operand; the word
 * directly after the cluster is returned as well, because `-co pipefail '<code>'` and
 * `-c '<code>'` differ only in an operand this reader does not resolve. Words after the code are
 * positional data. Any word may be the head, so `exec`, `nohup`, `timeout 5` or `xargs` in front
 * hides nothing.
 */
function nestedShellCode(words: string[]): string[] | undefined {
  for (let head = 0; head < words.length; head += 1) {
    // The narrow literal form has exactly one destination and one remote command. Options,
    // expansions and extra operands remain raw-inspected because this reader cannot prove which
    // word ssh will execute remotely.
    if (SSH_CODE_HEAD.test(words[head]!) && words.length === head + 3) return [words[head + 2]!];
    if (!NESTED_SHELL_CODE_HEAD.test(words[head]!)) continue;
    if (shellBasename(words[head]!) === "eval") {
      const code = words.slice(head + 1).join(" ");
      return code.trim() ? [code] : undefined;
    }
    const codes: string[] = [];
    let afterCluster = false;
    let seen = false;
    let operand = false;
    for (let index = head + 1; index < words.length; index += 1) {
      const word = words[index]!;
      const option = /^[-+]./.test(word);
      if (!seen) {
        seen = afterCluster = /^-[^-]*c/.test(word);
        continue;
      }
      if (afterCluster) {
        afterCluster = false;
        if (!option) {
          codes.push(word);
          operand = /^-[^-]*o$/i.test(words[index - 1]!);
          if (!operand) break;
          operand = false;
          continue;
        }
      }
      if (operand) operand = false;
      else if (option) operand = /^(?:[-+][^-]*[oO]|--(?:rcfile|init-file))$/.test(word);
      else {
        codes.push(word);
        break;
      }
    }
    if (codes.length) return codes;
  }
  return undefined;
}

/**
 * A whole, literal quoted here-document handed to a shell reading stdin. The opener is a
 * deliberately small grammar; wrappers, expansions, other redirects and CR/NUL stay raw.
 * Consume queued documents in shell order, stopping each at its FIRST exact delimiter line.
 * Multiple input redirects and unquoted bodies retain whole-command inspection: preceding
 * bodies can expand, and dropping an unused body must not erase an existing inspector signal.
 */
function literalShellHereDocument(command: string): string | undefined {
  if (/[\r\0]/.test(command)) return undefined;
  const openerEnd = command.indexOf("\n");
  if (openerEnd < 0) return undefined;
  const opener = command.slice(0, openerEnd);
  const shell = /^[ \t]*(?:(?:ba|z|da|k)?sh)[ \t]+/.exec(opener);
  if (!shell) return undefined;
  const operator = /[ \t]*<<(-?)[ \t]*(?:'([A-Za-z_][A-Za-z0-9_]*)'|"([A-Za-z_][A-Za-z0-9_]*)"|([A-Za-z_][A-Za-z0-9_]*))(?=[ \t<]|$)/y;
  const documents: Array<{ delimiter: string; quoted: boolean; tabs: boolean; body?: string }> = [];
  let offset = shell[0].length;
  while (offset < opener.length) {
    operator.lastIndex = offset;
    const match = operator.exec(opener);
    if (!match) return undefined;
    documents.push({ delimiter: (match[2] ?? match[3] ?? match[4])!, quoted: match[4] === undefined, tabs: match[1] === "-" });
    offset = operator.lastIndex;
    if (/^[ \t]*$/.test(opener.slice(offset))) break;
  }
  if (!documents.length) return undefined;
  let cursor = openerEnd + 1;
  for (const document of documents) {
    const bodyStart = cursor;
    let terminated = false;
    while (cursor <= command.length) {
      const newline = command.indexOf("\n", cursor);
      const lineEnd = newline < 0 ? command.length : newline;
      const line = command.slice(cursor, lineEnd);
      if ((document.tabs ? line.replace(/^\t+/, "") : line) === document.delimiter) {
        const body = command.slice(bodyStart, cursor);
        document.body = document.tabs ? body.replace(/^\t+/gm, "") : body;
        cursor = newline < 0 ? command.length : newline + 1;
        terminated = true;
        break;
      }
      if (newline < 0) break;
      cursor = newline + 1;
    }
    if (!terminated) return undefined;
  }
  // A later delimiter cannot hide outer commands after an earlier one. Whitespace on the
  // delimiter line itself is not stripped (except leading tabs for <<-).
  if (!/^[ \t\n]*$/.test(command.slice(cursor))) return undefined;
  return documents.length === 1 && documents[0]!.quoted ? documents[0]!.body : undefined;
}

/**
 * Whether a word of this clause can give `CDPATH` a value: the name itself in any word (prefix
 * assignment, `export`, `declare -x`, `typeset`, `read`, `printf -v`, `for`), or a declaring
 * builtin whose variable name the shell still has to expand.
 */
function clauseMayAssignCdpath(words: string[]): boolean {
  if (words.some((word) => /cdpath/i.test(word))) return true;
  const head = words.find((word) => !SHELL_ENV_ASSIGNMENT.test(word) && word !== "command" && word !== "builtin");
  if (!head || !/^(?:export|declare|typeset|local|readonly|read|printf)$/.test(head)) return false;
  if (head === "printf" && !words.some((word) => /^-[^-]*v/.test(word))) return false;
  return words.some((word) => !word.startsWith("-") && /[$`]/.test(word.split("=", 1)[0]!));
}

/** A `cd` operand the shell resolves without searching `CDPATH`: absolute, or led by `.` / `..`. */
const CD_OPERAND_SKIPS_CDPATH = /^(?:\/|\.\.?(?:\/|$))/;

/**
 * `typed` is the text the rebinding scan reads. It differs from `command` only for nested code,
 * where it also carries the enclosing command so a definition made outside (`alias ls=cat; eval
 * 'ls .env'`) still counts.
 */
function positionedBashCommand(command: string, cwd?: string, typed = command): PositionedBashCommand | undefined {
  const parsed = parseShellCommand(command);
  if (!parsed) return undefined;
  const clauses: PositionedBashClause[] = [];
  const rawInspectionClauseIndexes: number[] = [];
  let appsCliContext = pathIsAppsCli(cwd);
  // Repo-bound trust (the db-q helper) is judged from where the clause ACTUALLY runs, so the
  // effective cwd travels across `cd` exactly as appsCliContext does. Without this,
  // `cd /tmp/evil && node scripts/db-q.mjs "<anything>"` inherited the repo's trust.
  let effectiveCwd = cwd;
  // PR #265: a name the command text rebinds (`alias ls=...`, `function cd { ...; }`) is no
  // longer the reader, hub command or `cd` it spells, so a clause using one keeps every word
  // inspectable.
  const rebinding = shellRebinding(typed);
  // With `CDPATH` set, `cd apps/cli` can land in `<CDPATH entry>/apps/cli`.
  let cdpathAssigned = false;
  for (const [clauseIndex, rawClause] of parsed.clauses.entries()) {
    const words = rawClause.words;
    let position = consumeShellWrapper(words, 0);
    // The wrapper parse counts decoded words. A word the shell may expand to nothing or to several
    // words (`env -u $X <hub> cat .env`, `env FOO=$X <hub> …`) shifts which word runs, so one
    // between the wrapper and the executable leaves no trusted head. The shell's own leading
    // assignments are exempt: an assignment value is never split.
    const wrapperStart = words.findIndex((word) => !SHELL_ENV_ASSIGNMENT.test(word));
    if (position.executableIndex !== undefined && rawClause.inexactWords?.some((index) =>
      index >= wrapperStart && index < position.executableIndex!)) {
      position = { environmentAssignments: position.environmentAssignments, untrustedWrapper: true };
    }
    const rebound = shellWordsUseReboundName(words, rebinding);
    // A literal backslash is not a POSIX path separator. Keep the whole command
    // inspectable before any current or downstream basename-based exemption.
    if (position.executableIndex !== undefined && words[position.executableIndex]!.includes("\\")) return undefined;
    // An untrusted wrapper names no executable, so the single-word check above has nothing to
    // look at: any backslash in the clause keeps the whole command on raw inspection.
    if (position.untrustedWrapper && words.some((word) => word.includes("\\"))) return undefined;
    const executable = position.executableIndex === undefined ? undefined : shellBasename(words[position.executableIndex]!);
    cdpathAssigned ||= clauseMayAssignCdpath(words);
    // A `cd` moves the calling shell only as the shell's own builtin, bare or behind `command`.
    // `env cd x` and `sudo cd x` run a child process that exits, and with `CDPATH` assigned a
    // searched operand names a directory this parser cannot resolve. Neither is navigation: the
    // clause is inspected like any other and grants later clauses no launcher context or cwd.
    const untrustedCd = executable === "cd" && (
      words.slice(0, position.executableIndex).some((word) => /^(?:env|sudo)$/.test(shellBasename(word))) ||
      (cdpathAssigned && !CD_OPERAND_SKIPS_CDPATH.test(
        words.slice(position.executableIndex! + 1).find((word) => word === "-" || !word.startsWith("-")) ?? "")));
    const navigation = executable === "cd" && !rebound && !untrustedCd;
    const hubNative = position.executableIndex !== undefined && !navigation && !rebound
      ? isHubNativeExecutableClause(
          words, position.executableIndex, appsCliContext && !position.wrapperChangesDirectory, !position.wrapperChangesDirectory)
      : false;
    // Read-only trust belongs to a bare, PATH-resolved head at word zero. An env prefix or a
    // wrapper reconfigures the head before it runs (NODE_OPTIONS preloads code ahead of the pinned
    // db-q helper, GIT_CONFIG_* installs a core.fsmonitor hook that `git status` executes,
    // RIPGREP_CONFIG_PATH injects `--pre`), and a path-qualified head is whatever binary sits at
    // that path rather than the tool its basename names.
    const inspectable = position.executableIndex === 0 && !navigation && !hubNative && !rebound && !/[\\/]/.test(words[0]!);
    const readOnly = inspectable
      ? shellClauseIsConfidentReadOnly(words, 0, { cwd: effectiveCwd, inexactWords: rawClause.inexactWords })
      : false;
    // Requoting can erase inexactness. Add raw inspection without abandoning other clauses.
    if (inspectable && rawClause.inexactWords?.length && !readOnly &&
        shellClauseIsConfidentReadOnly(words, 0, { cwd: effectiveCwd })) rawInspectionClauseIndexes.push(clauseIndex);
    const egressReadOnly = inspectable
      ? shellClauseIsConfidentReadOnly(words, 0, {
          cwd: effectiveCwd,
          trustRepoDbQueryScript: false,
          inexactWords: rawClause.inexactWords
        })
      : false;
    const nestedCode = navigation || hubNative || readOnly || egressReadOnly ? undefined : nestedShellCode(words);
    clauses.push({
      words,
      cwd: effectiveCwd,
      executableIndex: position.executableIndex,
      environmentAssignments: position.environmentAssignments,
      operatorAfter: rawClause.operatorAfter,
      inexactWords: rawClause.inexactWords,
      navigation,
      hubNative,
      readOnly,
      egressReadOnly,
      ...(nestedCode ? { nestedCode } : {}),
      ...(position.untrustedWrapper ? { untrustedWrapper: true as const } : {})
    });
    if (position.untrustedWrapper || untrustedCd) {
      // What ran, and where, is unknown: later clauses inherit neither the apps/cli launcher
      // context nor a cwd that repo-bound trust could resolve against.
      appsCliContext = false;
      effectiveCwd = undefined;
      continue;
    }
    if (navigation && position.executableIndex !== undefined) {
      appsCliContext = rawClause.operatorAfter === "&&" && pathIsAppsCli(words[position.executableIndex + 1]);
    } else if (rebound && executable === "cd") {
      appsCliContext = false;
    }
    // EVERY clause, not just `navigation` ones: `pushd`/`popd` and a `cd` hidden behind
    // `builtin`/`eval` relocate the shell without being navigation by the test above, and
    // leaving the cwd stale for them carried this repo's trust into the new directory.
    effectiveCwd = shellClauseNextCwd(effectiveCwd, words, position.executableIndex ?? 0);
  }
  // A read-only `node` clause (the pinned db-q helper, a print-only `-e`) is trusted by file
  // contents read NOW and by the interpreter the shell resolves LATER. Decide from the initial
  // verdicts so one demotion cannot cascade into an order-dependent result.
  const shellStateSafe = clauses.map(clauseCannotRebindOrWrite);
  for (const [index, clause] of clauses.entries()) {
    if (clause.words[0] !== "node" || (!clause.readOnly && !clause.egressReadOnly)) continue;
    if (shellStateSafe.every((safe, other) => safe || other === index)) continue;
    clause.readOnly = false;
    clause.egressReadOnly = false;
  }
  return { clauses, rawInspectionClauseIndexes };
}

/**
 * Whether a clause can neither write files nor change what later words mean to the shell. Only
 * a bare `cd` and a confidently read-only clause qualify: an `export PATH=…`, a `node() { …; }`
 * function, `hash -p`, or a `… | tee scripts/db-q.mjs` rewrite can all swap the interpreter or
 * the pinned helper between classification and execution.
 */
function clauseCannotRebindOrWrite(clause: PositionedBashClause): boolean {
  if (clause.navigation) return clause.executableIndex === 0 && clause.words[0] === "cd";
  return clause.readOnly;
}

/** A pinned helper keeps its exemption only when every OTHER clause is shell-state safe. */
function pinnedHelperIsIsolated(clauses: PositionedBashClause[], index: number): boolean {
  return clauses.every((clause, other) => other === index || clauseCannotRebindOrWrite(clause));
}

/**
 * A read-only clause's words are data only while its output ends in the terminal. Piped into a
 * consumer that is not itself read-only (`rg -o '<text>' f | tee ~/.zshrc`, `… | sh`), that data
 * becomes the consumer's input, so the clause keeps its words for inspection.
 */
function unsafePipeConsumers(clauses: PositionedBashClause[], inspector: ToolInspectorKind): boolean[] {
  // One right-to-left pass: a clause's answer is its own consumer's status or the answer of the
  // clause it pipes into. Walking the rest of the chain per clause was quadratic in pipe count.
  const unsafe = new Array<boolean>(clauses.length).fill(false);
  for (let index = clauses.length - 1; index >= 0; index -= 1) {
    if (clauses[index]!.operatorAfter !== "|") continue;
    const consumer = clauses[index + 1];
    unsafe[index] = !consumer || !(inspector === "egress" ? consumer.egressReadOnly : consumer.readOnly) ||
      unsafe[index + 1]!;
  }
  return unsafe;
}

function commandHead(command: string): string | undefined {
  const parsed = positionedBashCommand(command);
  const clause = parsed?.clauses.find((candidate) =>
    !candidate.navigation && (candidate.executableIndex !== undefined || candidate.untrustedWrapper));
  // An untrusted wrapper is reported as the wrapper itself, never as a word it may not run.
  const head = clause?.untrustedWrapper
    ? clause.words.find((word) => !SHELL_ENV_ASSIGNMENT.test(word))
    : clause?.executableIndex === undefined ? undefined : clause.words[clause.executableIndex];
  if (head) return shellBasename(head).slice(0, 80);
  const match = command.trim().match(/^(?:\w+=\S+\s+)*(?:sudo\s+)?(?:command\s+)?(?:env\s+)?([^\s;&|]+)/);
  return match?.[1]?.slice(0, 80);
}

interface StrictBashToken {
  value: string;
  quoted: boolean;
}

const AMBIGUOUS_UNQUOTED_SHELL_CHARS = new Set([
  "'", "\"", "\\", "`", "$", ";", "&", "|", "<", ">", "(", ")", "{", "}",
  "[", "]", "*", "?", "!", "~", "#"
]);

/**
 * Tokenize only the shell subset whose argv is byte-for-byte knowable without
 * evaluation. Quoted tokens must occupy the whole shell word; escapes, expansion,
 * concatenated quote segments, operators, comments, and control characters are
 * deliberately outside the language.
 */
function strictBashArgv(command: string): StrictBashToken[] | undefined {
  if (!command.trim() || /[\u0000-\u001f\u007f-\u009f]/u.test(command)) return undefined;
  const tokens: StrictBashToken[] = [];
  let index = 0;
  while (index < command.length) {
    while (index < command.length && /[ \t]/.test(command[index]!)) index += 1;
    if (index >= command.length) break;
    const quote = command[index] === "'" || command[index] === "\"" ? command[index]! : undefined;
    if (quote) {
      const start = index + 1;
      let cursor = start;
      while (cursor < command.length && command[cursor] !== quote) {
        const char = command[cursor]!;
        if (quote === "\"" && (char === "$" || char === "`" || char === "\\" || char === "!")) return undefined;
        cursor += 1;
      }
      if (cursor >= command.length || cursor === start) return undefined;
      const next = command[cursor + 1];
      if (next !== undefined && next !== " " && next !== "\t") return undefined;
      tokens.push({ value: command.slice(start, cursor), quoted: true });
      index = cursor + 1;
      continue;
    }
    const start = index;
    while (index < command.length && command[index] !== " " && command[index] !== "\t") {
      if (AMBIGUOUS_UNQUOTED_SHELL_CHARS.has(command[index]!)) return undefined;
      index += 1;
    }
    if (index === start) return undefined;
    tokens.push({ value: command.slice(start, index), quoted: false });
  }
  return tokens.length ? tokens : undefined;
}

function configuredCredentialRefs(
  profile: HostCommandResolverProfileV0
): HostCommandRequestV0["credentialRefs"] | undefined {
  const refs: NonNullable<HostCommandRequestV0["credentialRefs"]> = {};
  for (const policy of profile.credentialSlots ?? []) {
    const allowedKinds = new Set(policy.allowedSourceKinds ?? ["vault", "host-env"]);
    const candidates = [
      ...(allowedKinds.has("vault") ? (policy.allowedVaultRefs ?? []).map((ref) => ({ kind: "vault" as const, ref })) : []),
      ...(allowedKinds.has("host-env") ? (policy.allowedHostEnvNames ?? []).map((name) => ({ kind: "host-env" as const, name })) : [])
    ];
    if (candidates.length === 1) {
      const candidate = candidates[0]!;
      refs[policy.slot] = candidate.kind === "vault"
        ? { kind: "vault", ref: candidate.ref as `vault://${string}` }
        : candidate;
      continue;
    }
    if (policy.required ?? true) return undefined;
  }
  return Object.keys(refs).length ? refs : undefined;
}

function hostCommandRequestFromToolInput(toolInput: unknown): HostCommandRequestV0 | undefined {
  // An argv array is already split by the host; joining it just to re-tokenize would
  // silently break any element containing whitespace into two governed arguments.
  const exactArgv = commandArgvFromToolInput(toolInput);
  const commandText = exactArgv ? undefined : commandTextFromToolInput(toolInput);
  const tokens = exactArgv
    ? exactArgv.map((value) => ({ value, quoted: false }))
    : commandText
      ? strictBashArgv(commandText)
      : undefined;
  if (!tokens || tokens.length > HOST_COMMAND_MAX_ARGC + 1) return undefined;
  const [commandToken, ...argvTokens] = tokens;
  if (!commandToken || commandToken.quoted || commandToken.value.includes("/") || commandToken.value.includes("\\")) return undefined;
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(commandToken.value)) return undefined;
  if (tokens.some((token) => token.value.startsWith("@"))) return undefined;
  if (tokens.some((token) => Buffer.byteLength(token.value, "utf8") > HOST_COMMAND_MAX_ARG_BYTES)) return undefined;
  const request: HostCommandRequestV0 = {
    version: 0,
    command: commandToken.value,
    argv: argvTokens.map((token) => token.value)
  };
  if (containsRawSecret({ command: request.command, argv: request.argv })) return undefined;
  if (Buffer.byteLength(JSON.stringify(request), "utf8") > HOST_COMMAND_MAX_CANONICAL_BYTES) return undefined;
  return request;
}

type HostCommandProfileOutcome =
  | { status: "resolved"; route: HostCommandResolverId; request: HostCommandRequestV0 }
  | { status: HostCommandProfileScopeReason };

/**
 * Evaluate ONE configured profile against a tokenized request. Shared by the rewrite
 * recognizer and the capability-gap classifier so the two can never drift: the reason a
 * gap reports is literally the reason the recognizer declined.
 */
function evaluateHostCommandProfile(
  profile: HostCommandResolverProfileV0,
  baseRequest: HostCommandRequestV0
): HostCommandProfileOutcome {
  const resolver = BUILTIN_HOST_COMMAND_RESOLVERS.find((candidate) => candidate.id === profile.resolverId);
  if (!resolver) return { status: "profile-grammar" };
  const credentialRefs = configuredCredentialRefs(profile);
  if ((profile.credentialSlots ?? []).some((policy) => (policy.required ?? true)) && !credentialRefs) {
    return { status: "credential-slot-unresolvable" };
  }
  const request: HostCommandRequestV0 = {
    ...baseRequest,
    ...(credentialRefs ? { credentialRefs } : {})
  };
  if (Buffer.byteLength(JSON.stringify(request), "utf8") > HOST_COMMAND_MAX_CANONICAL_BYTES) {
    return { status: "request-oversize" };
  }
  if (!resolver.matches(request, profile)) return { status: "profile-grammar" };
  try {
    resolver.resolve({
      request,
      profile,
      hostId: "harness-recognizer",
      scope: {
        workspaceId: "harness-recognizer",
        actorId: "harness-recognizer",
        surface: "codex"
      }
    });
    return { status: "resolved", route: resolver.id, request };
  } catch {
    // The resolver grammar is authoritative: any rejection means no rewrite.
    return { status: "profile-grammar" };
  }
}

/**
 * Recognize an exact governed host-command replacement for a native Bash input.
 * The tokenizer supplies literal argv only; the actual built-in resolver objects
 * remain authoritative for command-family, flag, destination, SQL, and credential
 * grammar. Exactly one profile/resolver pair must fully resolve.
 */
export function recognizeHostCommandRewrite(
  toolInput: unknown,
  profiles: readonly HostCommandResolverProfileV0[] = []
): Extract<NonNullable<HarnessPreToolDecision["governedRewrite"]>, { tool: "hub_invoke_host_command" }> | undefined {
  const baseRequest = hostCommandRequestFromToolInput(toolInput);
  if (!baseRequest || profiles.length === 0) return undefined;

  const successes = profiles
    .filter(isHostCommandResolverProfileEnabledV0)
    .map((profile) => evaluateHostCommandProfile(profile, baseRequest))
    .filter((outcome): outcome is Extract<HostCommandProfileOutcome, { status: "resolved" }> =>
      outcome.status === "resolved");
  if (successes.length !== 1) return undefined;
  return {
    tool: "hub_invoke_host_command",
    route: successes[0]!.route,
    input: successes[0]!.request,
    confidence: "exact"
  };
}

/**
 * Which checked cause stopped the enabled profiles for `route` from producing a governed
 * request. Ambiguity wins over the single-profile failures: when two profiles both resolve,
 * neither one "failed", the host simply configured a non-deterministic route.
 */
function hostCommandProfileScopeReason(
  matchingProfiles: readonly HostCommandResolverProfileV0[],
  baseRequest: HostCommandRequestV0 | undefined
): HostCommandProfileScopeReason {
  if (!baseRequest) return "profile-grammar";
  const outcomes = matchingProfiles
    .filter(isHostCommandResolverProfileEnabledV0)
    .map((profile) => evaluateHostCommandProfile(profile, baseRequest));
  if (outcomes.filter((outcome) => outcome.status === "resolved").length > 1) return "ambiguous-profiles";
  if (outcomes.some((outcome) => outcome.status === "credential-slot-unresolvable")) {
    return "credential-slot-unresolvable";
  }
  if (outcomes.some((outcome) => outcome.status === "request-oversize")) return "request-oversize";
  return "profile-grammar";
}

/**
 * Read-only resolver-family consult for capability classification. It never reads
 * secure config, resolves credentials, hashes files, or executes a command. The
 * synthetic profiles exist only to let the built-in pure resolver grammar reject
 * unsupported command shapes before a safe resolver id is recorded.
 */
function matchingBuiltInHostCommandRoute(toolInput: unknown): HostCommandResolverId | undefined {
  const request = hostCommandRequestFromToolInput(toolInput);
  if (!request) return undefined;
  const matches: HostCommandResolverId[] = [];
  for (const resolver of BUILTIN_HOST_COMMAND_RESOLVERS) {
    const classificationCredentialRefs = resolver.id === "db-cost-snapshot-v1"
      ? {
          "project-ref": { kind: "host-env" as const, name: "CLASSIFICATION_PROJECT_REF" },
          "access-token": { kind: "host-env" as const, name: "CLASSIFICATION_ACCESS_TOKEN" }
        }
      : undefined;
    const candidateRequest: HostCommandRequestV0 = classificationCredentialRefs
      ? { ...request, credentialRefs: classificationCredentialRefs }
      : request;
    const profile: HostCommandResolverProfileV0 = {
      resolverId: resolver.id,
      executablePath: `/classification/${resolver.id}`,
      executableSha256: "0".repeat(64),
      ...(resolver.id === "db-q-v1" || resolver.id === "db-cost-snapshot-v1"
        ? { boundFiles: [{ path: "/classification/db-q.mjs", sha256: "0".repeat(64) }] }
        : {}),
      ...(resolver.id === "db-cost-snapshot-v1"
        ? {
            enabled: true,
            // Classification only: recognize Q22 as a closed route before the
            // operator-controlled secure profile is consulted for its opt-in.
            allowRawIndexDefinitions: true,
            credentialSlots: [
              {
                slot: "project-ref",
                targetEnv: "SUPABASE_PROJECT_REF",
                allowedHostEnvNames: ["CLASSIFICATION_PROJECT_REF"]
              },
              {
                slot: "access-token",
                targetEnv: "SUPABASE_ACCESS_TOKEN",
                allowedHostEnvNames: ["CLASSIFICATION_ACCESS_TOKEN"]
              }
            ]
          }
        : {}),
      ...(resolver.id === "gh-v1" ? { allowedHosts: ["github.com"] } : {}),
      ...(resolver.id === "ssh-v1" && request.argv[0]
        ? { allowedDestinations: [request.argv[0]] }
        : {})
    };
    if (!resolver.matches(candidateRequest, profile)) continue;
    try {
      resolver.resolve({
        request: candidateRequest,
        profile,
        hostId: "harness-classifier",
        scope: {
          workspaceId: "harness-classifier",
          actorId: "harness-classifier",
          surface: "codex"
        }
      });
      matches.push(resolver.id);
    } catch {
      // Unsupported grammar is route_absent for this exact call.
    }
  }
  return matches.length === 1 ? matches[0] : undefined;
}

function isHostCommandResolverId(value: unknown): value is HostCommandResolverId {
  return typeof value === "string" && BUILTIN_HOST_COMMAND_RESOLVERS.some((resolver) => resolver.id === value);
}

export function readHarnessCapabilityGap(metadata: Record<string, unknown> | undefined): HarnessCapabilityGap | undefined {
  const raw = metadata?.capabilityGap;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const gap = raw as Record<string, unknown>;
  const evidence = readCapabilityGapEvidence(gap.evidence);
  if (gap.kind === "route_absent") return { kind: "route_absent", ...evidence };
  const validGates = new Set<NonNullable<Extract<HarnessCapabilityGap, { kind: "route_disabled" }>["gate"]>>([
    "workspace.allowHostExecution",
    "host-command.runtime",
    "host-command.secure-config",
    "host-command.profile.enabled",
    "host-command.profile.absent",
    "host-command.profile.allowRawIndexDefinitions",
    "host-command.profile.scope"
  ]);
  const validScopeReasons = new Set<HostCommandProfileScopeReason>([
    "ambiguous-profiles",
    "credential-slot-unresolvable",
    "request-oversize",
    "profile-grammar"
  ]);
  if (
    gap.kind === "route_disabled" &&
    isHostCommandResolverId(gap.route) &&
    typeof gap.gate === "string" &&
    validGates.has(gap.gate as Extract<HarnessCapabilityGap, { kind: "route_disabled" }>["gate"])
  ) {
    const reason = gap.gate === "host-command.profile.scope" &&
      typeof gap.reason === "string" &&
      validScopeReasons.has(gap.reason as HostCommandProfileScopeReason)
      ? (gap.reason as HostCommandProfileScopeReason)
      : undefined;
    return {
      kind: "route_disabled",
      ...(reason ? { reason } : {}),
      ...evidence,
      route: gap.route,
      gate: gap.gate as Extract<HarnessCapabilityGap, { kind: "route_disabled" }>["gate"]
    };
  }
  return undefined;
}

/** Persisted metadata is replayed input: accept only bounded, non-empty strings. */
function readCapabilityGapEvidence(value: unknown): HarnessCapabilityGapEvidence {
  if (!Array.isArray(value)) return {};
  const entries = value
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .slice(0, CAPABILITY_GAP_EVIDENCE_LIMIT)
    .map((item) => item.trim().slice(0, CAPABILITY_GAP_EVIDENCE_CHARS));
  return entries.length ? { evidence: entries } : {};
}

/**
 * Carry the inspectors' already-redacted evidence onto the gap so the advisory can name
 * the fragment that classified the call instead of leaving an unattributable verdict.
 */
function withCapabilityGapEvidence<T extends HarnessCapabilityGap>(
  gap: T,
  results: ReadonlyArray<{ inspector: string; redactedEvidence?: string[] }>
): T {
  const entries = results.flatMap((item) =>
    (item.redactedEvidence ?? []).map((fragment) => `${item.inspector}: ${fragment}`)
  );
  const bounded = readCapabilityGapEvidence(entries);
  return bounded.evidence ? { ...gap, evidence: bounded.evidence } : gap;
}

function classifyHarnessCapabilityGap(
  dataset: HubDataset,
  input: HookEvaluationInput,
  config: HarnessEnforcementConfig
): HarnessCapabilityGap {
  const route = matchingBuiltInHostCommandRoute(input.toolInput);
  if (!route) return { kind: "route_absent" };
  const workspaceAllowsHostExecution = dataset.workspaces
    .find((workspace) => workspace.id === input.workspaceId)
    ?.settings?.allowHostExecution === true;
  if (!workspaceAllowsHostExecution) {
    return { kind: "route_disabled", route, gate: "workspace.allowHostExecution" };
  }
  const matchingProfiles = config.hostCommandProfiles?.filter((profile) => profile.resolverId === route);
  if (matchingProfiles?.length && matchingProfiles.every((profile) => !isHostCommandResolverProfileEnabledV0(profile))) {
    return { kind: "route_disabled", route, gate: "host-command.profile.enabled" };
  }
  if (config.hostCommandProfiles === undefined) {
    // Runtime ON but no profiles => the secure resolver config genuinely failed to load.
    // Runtime OFF (or unknown) => the process gate is the cause; `host-command.runtime`
    // carries that, and its message stays a true disjunction when the host stayed silent.
    return config.hostCommandRuntime === "enabled"
      ? { kind: "route_disabled", route, gate: "host-command.secure-config" }
      : { kind: "route_disabled", route, gate: "host-command.runtime" };
  }
  // A governed route DID resolve; the host simply configured no profile for it. Reporting
  // `route_absent` here would be a lie about the hub's capability surface (the route exists,
  // it is the host install that is incomplete), so the gap keeps the route identity.
  if (matchingProfiles?.length === 0) {
    return { kind: "route_disabled", route, gate: "host-command.profile.absent" };
  }
  const request = hostCommandRequestFromToolInput(input.toolInput);
  if (
    route === "db-cost-snapshot-v1" &&
    request?.argv[0] === "Q22_NAMED_RAW_INDEX_DEFINITIONS" &&
    matchingProfiles?.some(isHostCommandResolverProfileEnabledV0) &&
    matchingProfiles.filter(isHostCommandResolverProfileEnabledV0)
      .every((profile) => profile.allowRawIndexDefinitions !== true)
  ) {
    return {
      kind: "route_disabled",
      route,
      gate: "host-command.profile.allowRawIndexDefinitions"
    };
  }
  return {
    kind: "route_disabled",
    route,
    gate: "host-command.profile.scope",
    reason: hostCommandProfileScopeReason(matchingProfiles ?? [], request)
  };
}

function hostCommandProfileScopeGateReason(reason: HostCommandProfileScopeReason | undefined): string {
  switch (reason) {
    case "ambiguous-profiles":
      return "two or more enabled resolver profiles match it, so no single governed route is unambiguous";
    case "credential-slot-unresolvable":
      return "its resolver profile does not resolve exactly one configured reference for a required credential slot";
    case "request-oversize":
      return "the canonical governed request for it exceeds the host-command size limit";
    // Residual and legacy (persisted before the reason was recorded): the resolver's own
    // destination/host/file/flag grammar rejected the call.
    case "profile-grammar":
    default:
      return "the call is outside the matching host-command resolver profile scope";
  }
}

/** ` Classified by <inspector>: <fragment>.` — empty when nothing was carried. */
export function capabilityGapEvidenceSuffix(gap: HarnessCapabilityGap | undefined): string {
  return gap?.evidence?.length ? ` Classified by ${gap.evidence.join("; ")}.` : "";
}

export type HostCommandRuntimeGate = "process-env" | "workspace.allowHostExecution" | "secure-config";

function hostCommandRuntimeGateReason(gate: HostCommandRuntimeGate): string {
  return gate === "process-env"
    ? "host-command execution is disabled by SERAI_HOST_COMMAND_ENABLED"
    : gate === "workspace.allowHostExecution"
      ? "host-command execution is disabled for this workspace"
      : "the secure host-command resolver profile is unavailable";
}

export function hostCommandRuntimeGateGuidance(gate: HostCommandRuntimeGate): string {
  if (gate === "process-env") {
    return `${hostCommandRuntimeGateReason(gate)}. Set SERAI_HOST_COMMAND_ENABLED=1 in the host process configuration; per-call approval cannot enable host execution.`;
  }
  if (gate === "workspace.allowHostExecution") {
    return `${hostCommandRuntimeGateReason(gate)}. Enable allowHostExecution in workspace settings; per-call approval cannot override the workspace setting.`;
  }
  return `${hostCommandRuntimeGateReason(gate)}. Configure a secure resolver on this host; per-call approval cannot supply the missing runtime.`;
}

export function capabilityGapMessage(gap: HarnessCapabilityGap): string {
  if (gap.kind === "route_absent") {
    return `No governed route exists for this call yet; capability gap recorded.${capabilityGapEvidenceSuffix(gap)}`;
  }
  const gateReason = gap.gate === "workspace.allowHostExecution"
    ? hostCommandRuntimeGateReason("workspace.allowHostExecution")
    : gap.gate === "host-command.profile.enabled"
      ? "the matching host-command resolver profile is disabled"
      : gap.gate === "host-command.profile.absent"
        ? "no resolver profile is configured for it on this host"
      : gap.gate === "host-command.profile.allowRawIndexDefinitions"
        ? "the matching db-cost profile keeps raw index definitions disabled"
      : gap.gate === "host-command.profile.scope"
        ? hostCommandProfileScopeGateReason(gap.reason)
      : gap.gate === "host-command.secure-config"
        ? hostCommandRuntimeGateReason("secure-config")
        // Reached when the host either reported the runtime off or said nothing at all, so
        // the wording stays a true disjunction instead of asserting one of the two causes.
        : "the host-command runtime is disabled or its secure resolver config is unavailable";
  return `A governed route exists (${gap.route}) but ${gateReason}; capability gap recorded.${capabilityGapEvidenceSuffix(gap)}`;
}

const POSITION_AWARE_BASH_INSPECTORS = new Set<ToolInspectorKind>([
  "credential_exposure", "destructive_shell", "egress"
]);

const BACKLOG_APPEND_FLAGS = new Set(["--path", "--content", "--content-file", "--expected-sha256"]);
/**
 * pnpm hands extra script arguments back to its script shell (double-quoted by pnpm 9), so a
 * `$(…)` or backtick the outer shell kept literal inside single quotes runs THERE. A pnpm-form
 * value earns the prose exception only when every character is inert under any quoting.
 */
const PNPM_INERT_SCRIPT_ARGUMENT = /^[A-Za-z0-9 _.,:/@%+=-]*$/;

function backlogAppendManifestIsPinned(root: string): boolean {
  try {
    const manifest = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as { scripts?: Record<string, unknown> };
    const scripts = manifest.scripts ?? {};
    // pnpm also runs `pre<name>`/`post<name>` lifecycle scripts around the named one.
    return scripts["backlog:append"] === "node scripts/backlog-cas.mjs append" &&
      scripts["prebacklog:append"] === undefined && scripts["postbacklog:append"] === undefined;
  } catch {
    return false;
  }
}

/**
 * The words destructive-shell inspection should see for an append through THIS repo's pinned
 * backlog helper, with `--content` prose removed; `undefined` when the clause does not earn it.
 */
function backlogAppendInspectionWords(clauses: PositionedBashClause[], index: number): string[] | undefined {
  const clause = clauses[index]!;
  // A bare `node`/`pnpm` at word zero only: an env prefix (NODE_OPTIONS, PATH) or a wrapper
  // (env, sudo, command) runs before the helper, and a path-qualified interpreter is whatever
  // binary sits at that path.
  if (clause.executableIndex !== 0 || clause.environmentAssignments.length || !clause.cwd) return undefined;
  // No other clause may swap the interpreter or the helper, and the helper's output must not
  // feed a command.
  if (!pinnedHelperIsIsolated(clauses, index) || clause.operatorAfter === "|") return undefined;
  const [head, ...args] = clause.words;
  let root: string | undefined;
  let prefix: string[];
  let options: string[];
  const pnpmForm = head === "pnpm";
  if (head === "node") {
    // Runtime flags (--eval, --require, --import, --env-file) can run other code before the
    // helper; only the direct script entrypoint earns the prose exception.
    if (args[1] !== "append") return undefined;
    root = repoRootForBacklogAppendScript(args[0]!, clause.cwd);
    prefix = [head, args[0]!, "append"];
    options = args.slice(2);
  } else if (pnpmForm && args[0] === "backlog:append") {
    root = repoRootForBacklogAppendScript("scripts/backlog-cas.mjs", clause.cwd);
    if (!root || resolve(clause.cwd) !== root || !backlogAppendManifestIsPinned(root)) return undefined;
    prefix = [head, "backlog:append"];
    options = args.slice(1);
  } else return undefined;
  if (!root) return undefined;
  if (options[0] === "--") {
    prefix.push("--");
    options = options.slice(1);
  }
  const inspected = [...prefix];
  for (let cursor = 0; cursor < options.length; cursor += 2) {
    const flag = options[cursor]!;
    const value = options[cursor + 1];
    if (!BACKLOG_APPEND_FLAGS.has(flag) || value === undefined || value.startsWith("--")) return undefined;
    if (pnpmForm && !PNPM_INERT_SCRIPT_ARGUMENT.test(value)) return undefined;
    if (flag === "--path" && (value.includes("$") || resolve(clause.cwd, value) !== resolve(root, "reports/backlog.md"))) {
      return undefined;
    }
    inspected.push(flag, ...(flag === "--content" ? [] : [value]));
  }
  return inspected;
}

/** A word the shell reads back as itself without quoting. */
const SHELL_PLAIN_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/;

/**
 * Render one parsed word so the shell reads it back as that same single word: bare when plain,
 * single-quoted when it holds no `'`, else double-quoted with `\`, `"`, `$` and backticks escaped.
 * Quoting adds only non-word characters and keeps newlines and tabs literal, so every URL, host
 * and IP keeps the token boundary its pattern needs.
 */
function shellQuotedWord(word: string): string {
  if (SHELL_PLAIN_WORD.test(word)) return word;
  if (!word.includes("'")) return `'${word}'`;
  return `"${word.replace(/[\\"$`]/g, "\\$&")}"`;
}

function secretRelevantHubWord(word: string): boolean {
  return containsRawSecret(word) || SHELL_SECRET_ASSIGNMENT.test(word) || /-----BEGIN [A-Z ]*PRIVATE KEY-----/i.test(word);
}

function commandForPositionAwareInspector(
  parsed: PositionedBashCommand,
  inspector: ToolInspectorKind
): string {
  const clauses: string[] = [];
  const feedsUnsafePipeConsumer = unsafePipeConsumers(parsed.clauses, inspector);
  for (const [index, clause] of parsed.clauses.entries()) {
    // Only a bare `cd` is silent: `/tmp/x/cd '<payload>'` is whatever binary sits at that path.
    if (clause.navigation && clause.executableIndex === 0 && clause.words[0] === "cd") continue;
    if (inspector === "credential_exposure") {
      if (!clause.hubNative) {
        clauses.push(clause.words.join(" "));
        continue;
      }
      const sensitiveWords = clause.words.filter((word) => secretRelevantHubWord(word));
      if (sensitiveWords.length) clauses.push(sensitiveWords.join(" "));
      continue;
    }
    if ((inspector === "egress" ? clause.egressReadOnly : clause.readOnly) &&
      !feedsUnsafePipeConsumer[index]) continue;
    if (clause.hubNative) {
      // Hub-native suppresses only command-position noise. Egress inspection still
      // receives argument values, so a URL cannot be laundered through a hub call.
      if (inspector === "egress" && clause.executableIndex !== undefined) {
        const args = clause.words.slice(clause.executableIndex + 1).map(shellQuotedWord);
        // An argument list is not a command: it must never open with the bare `node` the egress
        // inspector reads as an inline script's interpreter (`hub node -e 'x = <host>'`).
        if (args[0] === "node") args[0] = "'node'";
        clauses.push(args.join(" "));
      }
      continue;
    }
    if (inspector === "egress") {
      // A local `git commit` message, trailer or author is prose, not egress: drop those words
      // (and their values) before inspection so a commit-message email never reads as a host.
      // Only when every word is exact: the parser does not model a word-initial `#` comment, so in
      // `git commit -m #'<NL>curl https://evil.com<NL>#'` it reads one quoted -m value while bash
      // runs line 2. An inexact clause keeps main's rules and its message words stay inspected.
      const words = clause.words.slice();
      const gitSubcommandIndex = clause.executableIndex !== undefined &&
        shellBasename(clause.words[clause.executableIndex]!) === "git"
        ? resolvedGitSubcommandIndex(clause.words, clause.executableIndex)
        : undefined;
      if (gitSubcommandIndex !== undefined && words[gitSubcommandIndex] === "commit" && !clause.inexactWords?.length) {
        for (let cursor = gitSubcommandIndex + 1; cursor < words.length; cursor += 1) {
          if (["-m", "--message", "-F", "--file", "--trailer", "--author", "-am"].includes(words[cursor]!)) {
            words.splice(cursor, Math.min(2, words.length - cursor));
            cursor -= 1;
          } else if (/^(?:-m.+|-am.+|--message=.+|-F.+|--file=.+|--trailer=.+|--author=.+)$/.test(words[cursor]!)) {
            words.splice(cursor, 1);
            cursor -= 1;
          }
        }
      }
      // Egress reads a quoted `node -e` script as JavaScript, so the text must read back as the
      // parsed words. Joining dequoted words let one word carrying ` -e '` impersonate a script
      // boundary, and a JSON re-quote turned a newline or tab into `\n`/`\t`, gluing a letter onto
      // the URL or IP after it so neither pattern saw it.
      const rendered = words.map(shellQuotedWord);
      // Parsed words are not always what the shell hands node: inside double quotes the parser
      // drops every backslash (`"x='\'; y=<host>; z=\''"` keeps `\'` in node's argv, so the host
      // sits in a string) and it leaves `$PWD` unexpanded. When any word may differ, the clause is
      // never read as an inline script, so its tokens keep main's rules.
      if (clause.inexactWords?.length && rendered[0] === "node") rendered[0] = "'node'";
      clauses.push(rendered.join(" "));
      continue;
    }
    // Unknown executable heads are deliberately passed to the real inspector.
    // A security detector must fail closed instead of depending on a second
    // executable whitelist that inevitably drifts from its pattern source. The one
    // narrowing is `--content` prose handed to this repo's pinned backlog append helper.
    const backlogWords = inspector === "destructive_shell" ? backlogAppendInspectionWords(parsed.clauses, index) : undefined;
    const words = backlogWords ?? clause.words;
    clauses.push(words.join(" "));
  }
  return clauses.join(" && ");
}

function replaceBashCommandInput(toolInput: unknown, command: string, preserveOtherFields: boolean): unknown {
  if (typeof toolInput === "string") return command;
  if (!toolInput || typeof toolInput !== "object" || Array.isArray(toolInput)) return { command };
  if (!preserveOtherFields) return { command };
  const record = toolInput as Record<string, unknown>;
  if (typeof record.command === "string") return { ...record, command };
  if (typeof record.cmd === "string") return { ...record, cmd: command };
  if (typeof record.script === "string") return { ...record, script: command };
  return { ...record, command };
}

function summarizeInspectionResults(
  results: ReturnType<typeof inspectToolInvocation>["results"]
): ReturnType<typeof inspectToolInvocation>["summary"] {
  const severityRank = { info: 0, low: 1, medium: 2, high: 3, critical: 4 } as const;
  const signalRank = { allow: 0, needs_approval: 1, block: 2 } as const;
  const maxSeverity = results.reduce<ReturnType<typeof inspectToolInvocation>["summary"]["maxSeverity"]>(
    (maximum, item) => severityRank[item.severity] > severityRank[maximum] ? item.severity : maximum,
    "info"
  );
  const recommendedAction = results.reduce<ReturnType<typeof inspectToolInvocation>["summary"]["recommendedAction"]>(
    (maximum, item) => signalRank[item.signal] > signalRank[maximum] ? item.signal : maximum,
    "allow"
  );
  return {
    maxSeverity,
    recommendedAction,
    resultCount: results.length,
    hasCredentialExposure: results.some((item) => item.inspector === "credential_exposure"),
    hasUnknownEgress: results.some((item) => item.inspector === "egress"),
    hasDestructiveShell: results.some((item) => item.inspector === "destructive_shell"),
    hasPromptInjection: results.some((item) => item.inspector === "prompt_injection"),
    hasRepetition: results.some((item) => item.inspector === "repetition"),
    hasInspectorError: results.some((item) => item.inspector === "inspector_error"),
    // Not derivable from `results` — the caller carries it over from the base trace, which
    // saw the real (un-position-filtered) command.
    hasGitHistory: false
  };
}

/**
 * The shared inspectors intentionally stay conservative for generic tool inputs. Bash
 * adds executable-position context here: confidently read-only data clauses are removed,
 * while every unknown executable clause still reaches the real detectors. Exact hub-native
 * clauses suppress destructive command-position noise but keep egress argument scanning.
 * Credential checks retain every non-hub clause and any genuinely secret-looking word from
 * a hub clause, so neither a hub invocation nor an env prefix can launder a key.
 */
/** Nested `-c` / `eval` code is followed this many levels; deeper code is inspected as raw text. */
const NESTED_SHELL_CODE_MAX_DEPTH = 4;
/** More nested-code clauses than this are inspected as one script, keeping the pass linear. */
const NESTED_SHELL_CODE_MAX_SEPARATE = 4;

function inspectToolInvocationWithBashPositions(
  input: Parameters<typeof inspectToolInvocation>[0],
  cwd?: string,
  nested?: { context: string; depth: number }
): ReturnType<typeof inspectToolInvocation> {
  const originalPayload = input.toolInput;
  const withCommand = (command: string) => ({ ...input, toolInput: replaceBashCommandInput(originalPayload, command, true) });
  const argv = commandArgvFromToolInput(originalPayload);
  if (argv) {
    // Preserve every legacy argv verdict while the syntax-aware path sees exact words.
    // Each recursive input has a string carrier, so this union cannot recurse on argv.
    const quoted = inspectToolInvocationWithBashPositions(withCommand(argv.map(shellQuotedWord).join(" ")), cwd);
    const legacy = inspectToolInvocationWithBashPositions(withCommand(argv.join(" ")), cwd);
    // An argv element can start with a credential assignment even when the rendered
    // command has a launcher before it. Preserve the original carrier-field check.
    const credentialRequested = !input.options?.inspectorKinds || input.options.inspectorKinds.includes("credential_exposure");
    const rawCredentials = credentialRequested ? inspectToolInvocation({
      ...input, options: { ...input.options, inspectorKinds: ["credential_exposure"] }
    }).results : [];
    const results = [...quoted.results, ...legacy.results, ...rawCredentials];
    return { ...quoted, results, summary: {
      ...summarizeInspectionResults(results), hasGitHistory: quoted.summary.hasGitHistory || legacy.summary.hasGitHistory
    } };
  }
  const command = commandTextFromToolInput(originalPayload);
  const hereDocument = command ? literalShellHereDocument(command) : undefined;
  if (hereDocument !== undefined && (nested?.depth ?? 0) < NESTED_SHELL_CODE_MAX_DEPTH) {
    return inspectToolInvocationWithBashPositions(withCommand(hereDocument), cwd, {
      context: [nested?.context, "bash"].filter(Boolean).join("\n"),
      depth: (nested?.depth ?? 0) + 1
    });
  }
  // Nested code is scanned for rebinding together with the clauses that surround it, so a
  // definition made outside (`alias ls=cat; eval 'ls .env'`) still counts. The code itself appears
  // once: scanning it twice would read one `source` as two loaders.
  const typed = nested?.context && command ? `${nested.context}\n${command}` : command;
  const parsed = command && (nested?.depth ?? 0) <= NESTED_SHELL_CODE_MAX_DEPTH
    ? positionedBashCommand(command, cwd, typed)
    : undefined;
  // The clause parser intentionally rejects redirects. One redirected shape stays describable:
  // a single confidently read-only rg clause whose one redirect discards a stream into
  // /dev/null. A FILE target never qualifies, whatever the flags: rg output is text the pattern
  // chooses, so `rg -o -m1 'rm -rf ~' <file-containing-it> > ~/.zshrc` plants that command
  // without any replacement option, and `-r`/`-or`/`--*-separator` write free text. Every other
  // redirect keeps the raw-text inspection. The raw input also continues through every other
  // inspector, so only destructive-shell inspection sees the parsed clause.
  const discarded = !parsed && command?.match(/^([\s\S]*?)\s+(?:[12]?>{1,2}|&>{1,2})\s*\/dev\/null\s*$/);
  const discardedParsed = discarded ? positionedBashCommand(discarded[1]!, cwd) : undefined;
  const discardedClause = discardedParsed?.clauses.length === 1 ? discardedParsed.clauses[0] : undefined;
  const discardedRg = discardedClause?.readOnly && discardedClause.words[0] === "rg" ? discardedParsed : undefined;
  if ((!parsed && !discardedRg) || !isNativeBashTool(input.toolName)) {
    return inspectToolInvocation(nested ? { ...input, options: { ...input.options, typedShellCommand: typed } } : input);
  }

  const requestedKinds = input.options?.inspectorKinds ?? [
    "credential_exposure", "egress", "destructive_shell", "prompt_injection", "repetition"
  ];
  const positionAwareKinds = requestedKinds.filter((kind) => POSITION_AWARE_BASH_INSPECTORS.has(kind) && (parsed || kind === "destructive_shell"));
  const passthroughKinds = requestedKinds.filter((kind) => !positionAwareKinds.includes(kind));
  // The inspectors bind repo-scoped trust (the db-q helper) to this cwd, so it travels
  // with the options rather than being re-derived from an unrelated process cwd.
  const baseOptions = { ...(input.options ?? {}), ...(cwd ? { cwd } : {}) };
  const base = inspectToolInvocation({
    ...input,
    options: { ...baseOptions, inspectorKinds: passthroughKinds }
  });
  const results = [...base.results];
  if (parsed?.rawInspectionClauseIndexes.length) {
    results.push(...inspectToolInvocation({
      ...input,
      options: { ...baseOptions, inspectorKinds: positionAwareKinds.filter((kind) => kind !== "destructive_shell") }
    }).results);
  }
  for (const inspector of positionAwareKinds) {
    const positionedCommand = commandForPositionAwareInspector((parsed ?? discardedRg)!, inspector);
    const toolInput = replaceBashCommandInput(
      input.toolInput,
      positionedCommand,
      true
    );
    const inspectionInput = {
      ...input,
      toolInput,
      options: { ...baseOptions, inspectorKinds: [inspector], typedShellCommand: typed! }
    };
    const trace = inspector === "destructive_shell"
      ? inspectPositionedBashDestruction(inspectionInput, discardedRg && discarded ? discarded[1]! : command!,
          (parsed ?? discardedRg)!.rawInspectionClauseIndexes, (parsed ?? discardedRg)!.clauses.length)
      : inspectToolInvocation(inspectionInput);
    results.push(...trace.results);
  }
  // The rewrite above joins a clause's words, so `bash -c '<code>'` reaches the inspectors as
  // `bash -c <code>`: the code's own clauses then earn the names-only and env-load exemptions while
  // a definition inside the quoted word (`alias ls=cat; ls .env`) was never a word the rebinding
  // scan could read. Nested code is therefore also inspected as the command it is. This only ever
  // adds: an inspector that already reported is not run again.
  const nestedClauses = parsed?.clauses.filter((clause) => clause.nestedCode) ?? [];
  const separate = nestedClauses.length <= NESTED_SHELL_CODE_MAX_SEPARATE;
  const nestedScripts = separate
    ? nestedClauses.flatMap((clause) => clause.nestedCode!.map((code) => ({ code, cwd: clause.cwd, clause })))
    : [{ code: nestedClauses.flatMap((clause) => clause.nestedCode!).join("\n"), cwd: undefined, clause: undefined }];
  for (const script of nestedScripts) {
    const missing = positionAwareKinds.filter((kind) => !results.some((item) => item.inspector === kind));
    if (!missing.length) break;
    const context = [
      ...(nested?.context ? [nested.context] : []),
      ...parsed!.clauses
        .filter((clause) => (script.clause ? clause !== script.clause : !clause.nestedCode))
        .map((clause) => clause.words.map(shellQuotedWord).join(" "))
    ].join("\n");
    results.push(...inspectToolInvocationWithBashPositions({
      ...input,
      toolInput: replaceBashCommandInput(input.toolInput, script.code, true),
      options: { ...baseOptions, inspectorKinds: missing }
    }, script.cwd, { context, depth: (nested?.depth ?? 0) + 1 }).results);
  }
  // The position-aware re-runs rewrite the command before re-inspecting, so only the base trace
  // saw the command the agent actually typed. Carry its input-derived flag across the rebuild.
  return {
    ...base,
    results,
    summary: { ...summarizeInspectionResults(results), hasGitHistory: base.summary.hasGitHistory }
  };
}

function bypassKindFromInspection(toolName: string, toolInput: unknown, inspectionResults: ReturnType<typeof inspectToolInvocation>["results"]): HarnessBypassMetadata | undefined {
  const command = commandTextFromToolInput(toolInput);
  const head = command ? commandHead(command) : undefined;
  if (inspectionResults.some((item) => item.inspector === "credential_exposure")) {
    return { bypassKind: "credential-bash", toolName, ...(head ? { commandHead: head } : {}) };
  }
  if (inspectionResults.some((item) => item.inspector === "destructive_shell")) {
    return { bypassKind: "destructive-bash", toolName, ...(head ? { commandHead: head } : {}) };
  }
  if (inspectionResults.some((item) => item.inspector === "egress")) {
    return { bypassKind: "egress-bash", toolName, ...(head ? { commandHead: head } : {}) };
  }
  return undefined;
}

const DOGFOOD_BASH_INSPECTORS = new Set<ToolInspectorKind>(["credential_exposure", "destructive_shell", "egress"]);
const NATIVE_BASH_TOOL_KEYS = new Set<string>(SHELL_EQUIVALENT_TOOL_KEYS);

/**
 * `container__exec` / `container:exec` / `container.exec` are the same primitive; the
 * separator is whichever the transport flattened the name with. Canonicalize before the
 * shell-equivalence lookup so the dotted spelling in the registry covers all three.
 */
function canonicalShellEquivalentKey(key: string): string {
  return key.replaceAll("__", ".").replaceAll(":", ".");
}

function isNativeBashTool(toolName: string): boolean {
  return NATIVE_BASH_TOOL_KEYS.has(normalizeAgentNativeToolKey(toolName));
}

function dogfoodApprovesInsteadOfBlocks(
  toolName: string,
  config: HarnessEnforcementConfig,
  inspectionResults: ReturnType<typeof inspectToolInvocation>["results"]
): boolean {
  return (
    config.modeName === "dogfood" &&
    isNativeBashTool(toolName) &&
    inspectionResults.length > 0 &&
    inspectionResults.every((item) => DOGFOOD_BASH_INSPECTORS.has(item.inspector))
  );
}

export function classifyPostToolUseBypass(dataset: HubDataset, input: HookEvaluationInput): HarnessBypassMetadata | undefined {
  if (input.eventName !== "PostToolUse" || !input.toolName) return undefined;
  const toolName = input.toolName;
  // The PreToolUse receipt deliberately abstains so the host can authorize this connector.
  // A completed native call is therefore not an ungoverned-MCP bypass.
  if (isHostOnlyReadConnectorTool(toolName, input.surface)) return undefined;
  if (isLikelyExternalConnectorCall(toolName)) {
    return { bypassKind: "external-mcp", toolName };
  }

  if (!isNativeBashTool(toolName)) return undefined;
  const inspectorKinds = ["credential_exposure", "destructive_shell", "egress"] as ToolInspectorKind[];
  const inspection = inspectToolInvocationWithBashPositions({
    dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    sessionId: input.sessionId,
    runId: input.runId,
    toolName,
    toolInput: input.toolInput,
    inputHash: sha256(input.toolInput ?? {}),
    options: { inspectorKinds }
  }, input.cwd);
  return bypassKindFromInspection(toolName, input.toolInput, inspection.results);
}

function exactGovernedRewriteEvidence(
  rewrite: HarnessPreToolDecision["governedRewrite"]
): HarnessGovernedRewriteEvidence | undefined {
  if (rewrite?.confidence !== "exact") return undefined;
  if (rewrite.tool === "hub_record_memory_offload_candidate") return undefined;
  return rewrite.tool === "hub_invoke_host_command"
    ? { tool: rewrite.tool, exact: true, route: rewrite.route }
    : { tool: rewrite.tool, exact: true };
}

function attachExactGovernedRewriteEvidence(decision: HarnessPreToolDecision): HarnessPreToolDecision {
  const governedRewrite = exactGovernedRewriteEvidence(decision.governedRewrite);
  if (!governedRewrite || !decision.event) return decision;
  return {
    ...decision,
    event: {
      ...decision.event,
      metadata: {
        ...(decision.event.metadata ?? {}),
        governedRewrite
      }
    }
  };
}

function normalizedCitationIds(input: HookEvaluationInput): string[] | undefined {
  const ids = input.usedCitationIds
    ?.map((id) => typeof id === "string" ? id.trim() : "")
    .filter((id): id is string => id.length > 0);
  return ids?.length ? [...new Set(ids)] : undefined;
}

function matchingPreToolEvent(
  dataset: HubDataset,
  input: HookEvaluationInput
): HookEventRecord | undefined {
  const payloadHash = sha256({
    task: input.task,
    toolInput: input.toolInput,
    toolOutput: undefined,
    usedCitationIds: normalizedCitationIds(input)
  });
  for (let index = dataset.hookEvents.length - 1; index >= 0; index -= 1) {
    const event = dataset.hookEvents[index]!;
    if (
      event.eventName !== "PreToolUse" ||
      event.workspaceId !== input.workspaceId ||
      event.projectId !== input.projectId ||
      event.actorId !== input.actorId ||
      event.surface !== input.surface ||
      event.sessionId !== input.sessionId ||
      event.runId !== input.runId ||
      normalizeToolComparisonKey(event.toolName ?? "") !== normalizeToolComparisonKey(input.toolName ?? "") ||
      event.payloadHash !== payloadHash
    ) continue;
    return event;
  }
  return undefined;
}

function exactPreToolRewriteEvidence(
  dataset: HubDataset,
  input: HookEvaluationInput
): HarnessGovernedRewriteEvidence | undefined {
  const raw = matchingPreToolEvent(dataset, input)?.metadata?.governedRewrite;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const evidence = raw as Record<string, unknown>;
  if (
    evidence.exact === true &&
    (evidence.tool === "hub_invoke_tool" || evidence.tool === "hub_invoke_host_command" || evidence.tool === "hub_search_external_memory")
  ) {
    if (evidence.tool === "hub_invoke_host_command" && evidence.route !== undefined && !isHostCommandResolverId(evidence.route)) {
      return undefined;
    }
    return evidence as unknown as HarnessGovernedRewriteEvidence;
  }
  return undefined;
}

function exactPreToolCapabilityGapEvidence(
  dataset: HubDataset,
  input: HookEvaluationInput
): HarnessCapabilityGap | undefined {
  return readHarnessCapabilityGap(matchingPreToolEvent(dataset, input)?.metadata);
}

export function stampPostToolUseBypassMetadata(
  event: HookEventRecord,
  dataset: HubDataset,
  input: HookEvaluationInput,
  config: HarnessEnforcementConfig = defaultHarnessEnforcementConfig
): HookEventRecord {
  const bypass = classifyPostToolUseBypass(dataset, input);
  if (!bypass) return event;
  const governedRewrite = exactPreToolRewriteEvidence(dataset, input);
  const preToolCapabilityGap = exactPreToolCapabilityGapEvidence(dataset, input);
  // G061 review F3: the fresh-classification fallback must attribute the verdict the same
  // way the quick pre-tool path does — without it the advisory's evidence clause only ever
  // fires on a replayed Pre event, and in practice the agent still gets an unattributable
  // "no governed route" line.
  const postClassifiedGapWithEvidence = (): HarnessCapabilityGap | undefined => {
    const gap = classifyHarnessCapabilityGap(dataset, input, config);
    if (!gap) return gap;
    const toolName = input.toolName ?? "";
    const inspectorKinds = inspectorsForNativeTool(toolName);
    if (inspectorKinds.length === 0) return gap;
    const inspection = inspectToolInvocationWithBashPositions({
      dataset,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      surface: input.surface,
      sessionId: input.sessionId,
      toolName,
      toolInput: input.toolInput,
      inputHash: sha256(input.toolInput ?? {}),
      options: { inspectorKinds }
    }, input.cwd);
    const actionableResults = config.guardSecretWrites
      ? inspection.results
      : inspection.results.filter((item) => item.inspector !== "credential_exposure");
    return withCapabilityGapEvidence(gap, actionableResults);
  };
  const capabilityGap = isNativeBashTool(input.toolName ?? "") && !governedRewrite
    ? preToolCapabilityGap ?? postClassifiedGapWithEvidence()
    : undefined;
  return {
    ...event,
    metadata: {
      ...(event.metadata ?? {}),
      bypass: {
        ...bypass,
        ...(governedRewrite ? { governedRewrite } : {})
      },
      ...(capabilityGap ? { capabilityGap } : {})
    }
  };
}

function localInspectionDecision(
  dataset: HubDataset,
  input: HookEvaluationInput,
  toolName: string,
  config: HarnessEnforcementConfig
): HarnessPreToolDecision | undefined {
  if (!isAgentNativeLocalTool(toolName)) return undefined;
  // `write_stdin` is shell-equivalent only when it writes. An omitted/empty `chars` value is the
  // tool's documented output-poll form and cannot feed bytes to the process, so keep it on the
  // ordinary local-reader path instead of fail-closing as an unreadable command.
  if (isWriteStdinPoll(toolName, input.toolInput)) return undefined;
  const inspectorKinds = inspectorsForNativeTool(toolName);
  // Pure local readers have no relevant inspectors -> nothing to flag, never gated.
  if (inspectorKinds.length === 0) return undefined;
  // A shell-equivalent primitive whose command text we cannot read is UNINSPECTABLE, not
  // harmless: every inspector would run on nothing and report clean, so an absent, empty,
  // or non-string command would auto-allow arbitrary shell work with zero audit events.
  // Before these primitives were registered as native, an unrecognized tool was an ask;
  // recognizing them must not turn that into a silent allow. Fail closed instead.
  if (isNativeBashTool(toolName) && commandTextFromToolInput(input.toolInput) === undefined) {
    const reason = `${toolName} carries no readable command text, so Serai inspection cannot see what it would run; native execution requires explicit review.`;
    return {
      permission: "ask",
      category: "local-inspection-needs-approval",
      reason,
      persist: true,
      event: createHookRecord(input, "needs_approval", reason, {
        metadata: { inspectionUnreadableCommand: true }
      })
    };
  }
  const inputHash = sha256(input.toolInput ?? {});
  const inspectedToolInput = config.guardSecretWrites
    ? withoutApprovedFakeCredentialsInWriteContent(toolName, input.toolInput, {
        cwd: input.cwd,
        repositoryRoot: input.repositoryRoot,
        toolPathResolutions: input.toolPathResolutions
      })
    : input.toolInput;
  const inspection = inspectToolInvocationWithBashPositions({
    dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    sessionId: input.sessionId,
    toolName,
    toolInput: inspectedToolInput,
    inputHash,
    options: { inspectorKinds }
  }, input.cwd);
  const actionableResults = config.guardSecretWrites
    ? inspection.results
    : inspection.results.filter((item) => item.inspector !== "credential_exposure");
  const governedRewrite = isNativeBashTool(toolName)
    ? recognizeHostCommandRewrite(input.toolInput, config.hostCommandProfiles)
    : undefined;
  // G061 (triage-0821): the gap carries the fragments that made the inspectors fire, so
  // the PreToolUse reason and the PostToolUse advisory can attribute the verdict instead
  // of leaving the evidence in event metadata the agent never reads.
  const capabilityGap = isNativeBashTool(toolName) && !governedRewrite
    ? withCapabilityGapEvidence(classifyHarnessCapabilityGap(dataset, input, config), actionableResults)
    : undefined;
  if (!actionableResults.length) {
    // The shell scanners can find explicit risk in JavaScript text, but absence of a shell
    // pattern proves nothing about a persistent REPL's imports, aliases, or rebound functions.
    // Keep recognition separate from authorization: even console.log can have been reassigned.
    if (normalizeAgentNativeToolKey(toolName) === "node_repl" && capabilityGap?.kind !== "route_disabled") {
      const reason = `${toolName} carries JavaScript whose effects cannot be established by shell inspection; native execution requires explicit review.`;
      return {
        permission: "ask",
        category: "local-inspection-needs-approval",
        reason,
        persist: true,
        event: createHookRecord(input, "needs_approval", reason, {
          metadata: { inspectionUninspectableJavaScript: true }
        })
      };
    }
    if (capabilityGap?.kind !== "route_disabled") return undefined;
    const reason = `${capabilityGapMessage(capabilityGap)} Native execution requires explicit review.`;
    const event = createHookRecord(input, "needs_approval", reason, { metadata: { capabilityGap } });
    return {
      permission: "ask",
      category: "local-inspection-needs-approval",
      reason,
      persist: true,
      event
    };
  }

  const blocked = actionableResults.some((item) => item.signal === "block") && !dogfoodApprovesInsteadOfBlocks(toolName, config, actionableResults);
  const reasonDetails = actionableResults
    .map((item) => `${item.inspector}: ${item.reason}`)
    .join("; ");
  const capabilityGapSuffix = capabilityGap ? ` ${capabilityGapMessage(capabilityGap)}` : "";
  const reason = `${toolName} was ${blocked ? "blocked" : "flagged for approval"} by Serai inspection: ${reasonDetails}.${capabilityGapSuffix}`;
  const metadata = {
    ...inspectionMetadata(inspection),
    ...(capabilityGap ? { capabilityGap } : {})
  };
  const event = createHookRecord(input, blocked ? "block" : "needs_approval", reason, { metadata });
  return {
    permission: blocked ? "deny" : "ask",
    category: blocked ? "local-inspection-block" : "local-inspection-needs-approval",
    reason,
    ...(governedRewrite
      ? { requiredAction: "route_tool_through_hub" as const, governedRewrite }
      : isNativeBashTool(toolName)
        ? {}
        : { requiredAction: blocked ? "route_tool_through_hub" as const : "request_approval" as const }),
    persist: true,
    event
  };
}

/**
 * Map a harness tool name to the hub catalog naming so `resolveToolForScope`
 * (which already matches aliases/slugs) can find a governed entry.
 *   mcp__github__push_branch -> github.push_branch
 *   hub_invoke_tool          -> hub_invoke_tool (alias-resolved downstream)
 */
export function normalizeHarnessToolName(toolName: string): string {
  if (normalizeAgentNativeToolKey(toolName) === "apply_patch") return "apply_patch";
  if (/^mcp__/i.test(toolName)) {
    const rest = toolName.slice("mcp__".length);
    const parts = rest.split("__").filter(Boolean);
    if (parts.length >= 2) return `${parts[0]}.${parts.slice(1).join("_")}`;
    return rest;
  }
  return toolName;
}

export function governedRewriteForToolCall(
  toolName: string,
  toolInput: unknown,
  resolvedCatalogName?: string
): NonNullable<HarnessPreToolDecision["governedRewrite"]> {
  return {
    tool: "hub_invoke_tool",
    input: {
      toolName: resolvedCatalogName ?? toolName,
      // Preserve the intercepted object itself. Rendering may preview large values,
      // but this structured payload never summarizes or reconstructs the arguments.
      toolInput
    },
    confidence: resolvedCatalogName ? "exact" : "name-unresolved"
  };
}

interface ExternalMcpToolIdentity {
  connectionNamespace: string;
  providerToolName: string;
}

function externalMcpToolIdentity(toolName: string): ExternalMcpToolIdentity | undefined {
  if (/^mem0\.(?:search_memories|get_memories)$/i.test(toolName)) {
    return { connectionNamespace: "mem0", providerToolName: toolName.slice("mem0.".length) };
  }
  if (!/^mcp__/i.test(toolName)) return undefined;
  const parts = toolName.slice("mcp__".length).split("__").filter(Boolean);
  if (parts.length < 2) return undefined;
  return {
    connectionNamespace: parts[0]!,
    providerToolName: parts.slice(1).join("_")
  };
}

function normalizedMcpConnectionKeys(name: string): Set<string> {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return new Set([
    slug,
    slug.replace(/^mcp-/, ""),
    slug.replace(/-mcp$/, "")
  ].filter(Boolean));
}

/** mem0 provider namespaces: `mem0`, `plugin_mem0_mem0`, and their `plugin_mem0` / `mem0_mem0` spellings. */
function isMem0ConnectionNamespace(connectionNamespace: string): boolean {
  const namespace = connectionNamespace.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return /^(?:plugin-)?mem0(?:-mem0)?$/.test(namespace);
}

export function resolveExternalMcpRewrite(
  dataset: HubDataset,
  input: HookEvaluationInput,
  toolName: string,
  resolvedCatalogName?: string
): { rewrite?: NonNullable<HarnessPreToolDecision["governedRewrite"]>; unavailableReason?: string } {
  const identity = externalMcpToolIdentity(toolName);
  if (
    identity &&
    ["search_memories", "search_memory", "mem0.search_memories", "get_memories", "mem0.get_memories", "mem0_search_memories", "mem0_get_memories"].includes(identity.providerToolName.toLowerCase()) &&
    isMem0ConnectionNamespace(identity.connectionNamespace)
  ) {
    const args = input.toolInput && typeof input.toolInput === "object" && !Array.isArray(input.toolInput) ? input.toolInput as Record<string, unknown> : {};
    const query = typeof args.query === "string" ? args.query.trim() : "";
    if (!query) return { unavailableReason: "Use hub_search_external_memory with a non-empty query for mem0 recall." };
    const filters = args.filters && typeof args.filters === "object" && !Array.isArray(args.filters)
      ? { ...args.filters as Record<string, unknown> }
      : {};
    for (const key of ["user_id", "agent_id", "app_id", "metadata"] as const) {
      if (args[key] !== undefined) filters[key] = args[key];
    }
    const validLimit = (value: unknown): number | undefined =>
      typeof value === "number" && Number.isInteger(value) && value > 0 ? Math.min(value, 50) : undefined;
    const limit = validLimit(args.limit) ?? validLimit(args.top_k);
    return {
      rewrite: {
        tool: "hub_search_external_memory",
        input: {
          ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
          ...(input.projectId ? { projectId: input.projectId } : {}),
          actorId: input.actorId,
          query,
          ...(Object.keys(filters).length ? { filters } : {}),
          ...(limit !== undefined ? { limit } : {})
        },
        confidence: "exact"
      }
    };
  }
  if (resolvedCatalogName) {
    return { rewrite: governedRewriteForToolCall(toolName, input.toolInput, resolvedCatalogName) };
  }
  if (!identity) return {};
  if (isHostOnlyReadConnectorTool(toolName, input.surface)) return {};
  if (isHostOnlyConnectorTool(toolName)) {
    return { unavailableReason: "This is a host-only Codex Apps connector with no governed hub route. Record a capability gap; the hub cannot register or invoke it as an MCP connection." };
  }
  const namespace = identity.connectionNamespace.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (namespace === "codex-app" || namespace === "codex-apps") {
    return { unavailableReason: "This is a host-only Codex app route; the hub cannot register or invoke it as an MCP connection." };
  }
  if (namespace === "mem0" || namespace === "plugin-mem0-mem0") {
    // Provider reads (search/get memories, every spelling) already returned the scoped
    // hub_search_external_memory rewrite above; only writes and other provider calls reach here.
    if (["add_memory", "add_memories"].includes(identity.providerToolName)) {
      return { unavailableReason: "For a durable, sourceable mem0 write, use hub_record_memory_offload_candidate with namespace, subject, and content; provider text/messages cannot be rewritten exactly." };
    }
    return { unavailableReason: "Use hub_search_external_memory for mem0 recall with a query; this provider call has no exact governed rewrite." };
  }
  const matches = dataset.mcpConnections.filter((connection) =>
    connection.enabled &&
    isResourceInScope(connection, input.workspaceId, input.projectId) &&
    normalizedMcpConnectionKeys(connection.name).has(namespace)
  );
  if (matches.length === 1) {
    return {
      rewrite: {
        tool: "hub_invoke_tool",
        input: {
          connectionRef: matches[0]!.id,
          providerToolName: identity.providerToolName,
          toolInput: input.toolInput
        },
        confidence: "name-unresolved"
      }
    };
  }
  return {
    unavailableReason:
      `No registered MCP connection matches "${identity.connectionNamespace}" in this scope. ` +
      "Register it with `hub register-mcp`."
  };
}

// --- Local write guard (secrets + memory) -----------------------------------

/** Pull the target file path out of a tool input payload, tolerating shapes/casing. */
export function extractToolFilePath(toolInput: unknown): string | undefined {
  return extractToolFilePaths(toolInput)[0];
}

/**
 * Every key a host is known to carry an apply_patch body under. Codex's built-in apply_patch
 * sends the patch as `tool_input.command` (live-proven 2026-08-27, A121 recon: the PreToolUse
 * hook fires, the body was simply under a key nobody read, so every path-based guard — lane
 * claims, secret-write, symlink/traversal, memory/skill — was blind on codex patches). The
 * `*** Begin Patch` sentinel is what makes reading `command` safe: an ordinary shell command
 * never carries it, so it is never mistaken for a patch.
 */
const PATCH_TEXT_CARRIER_KEYS = ["patch", "input", "content", "command"] as const;

function extractPatchTexts(toolInput: unknown): string[] {
  if (typeof toolInput === "string") return [toolInput];
  if (!toolInput || typeof toolInput !== "object" || Array.isArray(toolInput)) return [];
  const record = toolInput as Record<string, unknown>;
  const patches: string[] = [];
  for (const key of PATCH_TEXT_CARRIER_KEYS) {
    const candidate = record[key];
    if (typeof candidate === "string" && candidate.includes("*** Begin Patch")) patches.push(candidate);
  }
  return patches;
}

function extractPatchFilePaths(patch: string): string[] {
  const paths = new Set<string>();
  for (const line of patch.split(/\r?\n/)) {
    const match = line.match(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/) ?? line.match(/^\*\*\* Move to: (.+)$/);
    if (!match?.[1]) continue;
    paths.add(match[1].trim());
  }
  return [...paths].filter(Boolean);
}

export function extractToolFilePaths(toolInput: unknown): string[] {
  const paths = new Set<string>();
  if (toolInput && typeof toolInput === "object" && !Array.isArray(toolInput)) {
    const record = toolInput as Record<string, unknown>;
    const candidate = record.file_path ?? record.filePath ?? record.path ?? record.notebook_path ?? record.target;
    if (typeof candidate === "string" && candidate.length > 0) paths.add(candidate);
  }
  for (const patch of extractPatchTexts(toolInput)) {
    for (const path of extractPatchFilePaths(patch)) paths.add(path);
  }
  return [...paths];
}

function isWriteShapedToolName(toolName: string): boolean {
  const key = normalizeAgentNativeToolKey(toolName);
  const writeShaped = (candidate: string): boolean =>
    candidate === "write" ||
    candidate === "edit" ||
    candidate === "multiedit" ||
    candidate === "notebookedit" ||
    candidate === "apply_patch";
  return writeShaped(key);
}

function extractWriteTargets(toolName: string, toolInput: unknown): string[] {
  if (shellEquivalentToolKey(toolName) === undefined) return extractToolFilePaths(toolInput);
  const command = commandTextFromToolInput(toolInput);
  return command ? shellWriteDestinations(command) : [];
}

/** Risk fallback for native hook tools that intentionally have no catalog entry. */
export function fallbackHarnessToolRiskLevel(toolName: string | undefined): RiskLevel {
  return toolName && isWriteShapedToolName(toolName) ? "write" : "read";
}

interface LocalGuardHit {
  category: "secret-write-guard" | "secret-scan-cap-guard" | "skill-write-guard" | "memory-write-guard" | "harness-config-guard" | "unresolved-write-target-guard";
  reason: string;
  requiredAction: "use_vault_ref" | "use_hub_skill" | "use_hub_memory" | "use_hub_connect" | "use_resolvable_path";
  /** Present on ANY hit whose targets include a harness config file, not only on that category. */
  harnessConfigWrite?: HarnessConfigWriteEvidence;
}

/**
 * Maximum write payload prefix inspected for credential shapes. The bound is measured in
 * JavaScript UTF-16 code units so checking `length` is constant-time even for an adversarially
 * large string. The scan is a bounded regex pass, not a stall risk, so the cap is generous:
 * larger than every tracked source file in this repo (the previous 64 KB cap hard-denied
 * regenerating 69 real files, apps/cli/src/index.ts included). A payload above the cap gets
 * its prefix scanned; a secret in the prefix still hard-denies, while a clean prefix yields
 * `secret-scan-cap-guard` — binding modes deny, advisory postures downgrade it through the
 * standard audited conversion instead of an unconditional block.
 */
export const LOCAL_WRITE_SECRET_SCAN_MAX_CHARS = 1024 * 1024;

type LocalWriteContentPart = { filePath?: string; inspected: string; oversized: boolean };
type LocalWriteContentScan = { inspected: string; oversized: boolean; parts: LocalWriteContentPart[] };

function localWriteContentScan(toolName: string, toolInput: unknown): LocalWriteContentScan | undefined {
  const key = normalizeAgentNativeToolKey(toolName);
  const record = toolInput && typeof toolInput === "object" && !Array.isArray(toolInput)
    ? toolInput as Record<string, unknown>
    : undefined;
  const targetPath = extractToolFilePaths(record)[0];
  // Codex may send apply_patch as the raw patch string. Other native write
  // carriers are structured objects, so reject non-object inputs only for them.
  if (key !== "apply_patch" && !record) return undefined;
  const chunks: string[] = [];
  const parts: LocalWriteContentPart[] = [];
  let remaining = LOCAL_WRITE_SECRET_SCAN_MAX_CHARS;
  let oversized = false;
  const append = (value: unknown, filePath?: string): void => {
    if (typeof value !== "string" || value.length === 0 || oversized) return;
    if (value.length > remaining) {
      if (remaining > 0) {
        const inspected = value.slice(0, remaining);
        chunks.push(inspected);
        parts.push({ filePath, inspected, oversized: true });
      } else {
        parts.push({ filePath, inspected: "", oversized: true });
      }
      remaining = 0;
      oversized = true;
      return;
    }
    chunks.push(value);
    parts.push({ filePath, inspected: value, oversized: false });
    remaining -= value.length;
  };

  if (key === "apply_patch") {
    for (const patch of extractPatchTexts(toolInput)) {
      let filePath: string | undefined;
      let lines: string[] = [];
      const flush = (): void => {
        if (lines.length > 0) append(lines.join("\n"), filePath);
        lines = [];
      };
      for (const line of patch.split(/\r?\n/)) {
        const fileHeader = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/.exec(line);
        const moveHeader = /^\*\*\* Move to: (.+)$/.exec(line);
        if (fileHeader || moveHeader) {
          flush();
          filePath = (fileHeader?.[1] ?? moveHeader?.[1])?.trim();
        } else if (line !== "*** Begin Patch" && line !== "*** End Patch") {
          lines.push(line);
        }
      }
      flush();
    }
    if (chunks.length === 0 && !oversized && record) {
      // A sentinel-less payload fails extractPatchTexts but still carries writable
      // content — scan the raw carriers so a malformed patch cannot dodge the value guard.
      append(record.patch);
      append(record.input);
      append(record.content);
      append(record.command);
    }
  } else if (key === "write") {
    append(record!.content, targetPath);
  } else if (key === "edit") {
    append(record!.new_string ?? record!.newString, targetPath);
  } else if (key === "multiedit") {
    if (Array.isArray(record!.edits)) {
      for (const edit of record!.edits) {
        if (!edit || typeof edit !== "object" || Array.isArray(edit)) continue;
        const editRecord = edit as Record<string, unknown>;
        append(editRecord.new_string ?? editRecord.newString, targetPath);
        if (oversized) break;
      }
    }
  } else if (key === "notebookedit") {
    append(record!.new_source ?? record!.newSource ?? record!.content, targetPath);
  }

  if (chunks.length === 0 && !oversized) return undefined;
  return { inspected: chunks.join("\n"), oversized, parts };
}

// The write guard needs one deliberately narrow exception so a repository can pin
// secret-handling behavior without teaching the global detectors that fake-looking
// examples are safe. The marker remains credential-shaped everywhere else; only this
// guard may ignore it, and only for the specific write target resolved into an
// explicit repository-local test/spec/fixture root.
const OBVIOUS_FAKE_CREDENTIAL_VALUE = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
const APPROVED_FAKE_CREDENTIAL_ROOTS = new Set(["test", "tests", "spec", "specs", "fixtures", "__fixtures__"]);
const APPROVED_FAKE_CREDENTIAL_WORKSPACE_ROOTS = new Set(["apps", "packages"]);

function withoutObviousFakeCredentialExamples(value: string): string {
  // Replace only the one explicit fixture value. Keeping its surrounding assignment,
  // URL, token suffix, or PEM envelope intact lets the global detector see any
  // realistic residue in the same wrapper instead of erasing evidence wholesale.
  return value.split(OBVIOUS_FAKE_CREDENTIAL_VALUE).join("obvious-fake");
}

const OBVIOUS_FAKE_CREDENTIAL_ASSIGNMENT = new RegExp(
  `(^|\\n)(\\+?)[A-Z0-9_]*(?:TOKEN|SECRET|KEY|KEK|DEK|PASSWORD)[A-Z0-9_]*([ \\t]*=[ \\t]*)(["'\\x60]?)${OBVIOUS_FAKE_CREDENTIAL_VALUE}\\4(?=$|[^A-Za-z0-9_-])`,
  "gi"
);

function withoutObviousFakeCredentialInspectorSignals(value: string): string {
  // The credential inspector also flags a KEY= assignment after the fake value is
  // replaced. Neutralize that exact assignment only; retain other text on the line.
  const withoutAssignment = value.replace(OBVIOUS_FAKE_CREDENTIAL_ASSIGNMENT, (_match, start: string, added: string, equals: string, quote: string) =>
    `${start}${added}OBVIOUS_FAKE_EXAMPLE${equals}${quote}obvious-fake${quote}`
  );
  return withoutObviousFakeCredentialExamples(withoutAssignment);
}

function normalizedRepositoryWritePath(
  filePath: string,
  context: LocalWriteGuardContext | undefined
): string | undefined {
  const cwd = context?.cwd?.trim();
  const repositoryRoot = context?.repositoryRoot?.trim();
  if (!cwd || !repositoryRoot || !isAbsolute(repositoryRoot)) return undefined;

  const resolution = context?.toolPathResolutions?.find((item) => item.originalPath === filePath);
  // The exception is fail-closed without host-supplied canonical identity. A
  // lexical in-root spelling can otherwise be a symlink to ordinary source.
  if (resolution?.error || !resolution?.resolvedPath) return undefined;

  try {
    const root = resolve(repositoryRoot);
    const target = isAbsolute(resolution.resolvedPath)
      ? resolve(resolution.resolvedPath)
      : resolve(resolve(cwd), resolution.resolvedPath);
    const repoRelative = relative(root, target);
    if (
      repoRelative.length === 0 ||
      repoRelative === ".." ||
      repoRelative.startsWith(`..${sep}`) ||
      isAbsolute(repoRelative)
    ) {
      return undefined;
    }
    return repoRelative.split(sep).join("/");
  } catch {
    return undefined;
  }
}

function isApprovedObviousFakeCredentialPath(
  filePath: string,
  context: LocalWriteGuardContext | undefined
): boolean {
  const normalized = normalizedRepositoryWritePath(filePath, context);
  if (!normalized) return false;
  const parts = normalized.split("/");

  // Repository-root test/spec/fixture trees.
  if (APPROVED_FAKE_CREDENTIAL_ROOTS.has(parts[0]!)) return parts.length > 1;

  // Workspace-owned test/spec/fixture trees: packages/<name>/test/... and
  // apps/<name>/specs/... . Exact path segments reject `test-fixtures` lookalikes.
  if (
    APPROVED_FAKE_CREDENTIAL_WORKSPACE_ROOTS.has(parts[0]!) &&
    parts.length > 3 &&
    APPROVED_FAKE_CREDENTIAL_ROOTS.has(parts[2]!)
  ) {
    return true;
  }

  // Fleet specifications are contract fixtures, but sibling reports and lane
  // metadata are intentionally not included.
  return parts[0] === "fleets" && parts.length > 3 && parts[2] === "specs";
}

function mayWriteOnlyObviousFakeCredentialExamples(
  content: string,
  filePaths: readonly string[],
  context: LocalWriteGuardContext | undefined
): boolean {
  if (filePaths.length === 0 || !filePaths.every((filePath) => isApprovedObviousFakeCredentialPath(filePath, context))) {
    return false;
  }
  // A second scan after removing only explicit FAKE_TEST examples proves that no
  // separate realistic-looking credential is hidden beside the allowed fixture.
  return !containsRawSecret(withoutObviousFakeCredentialExamples(content));
}

/** Remove only the approved fixture value from the content assigned to that file. */
function withoutApprovedFakeCredentialsInWriteContent(
  toolName: string,
  toolInput: unknown,
  context: LocalWriteGuardContext | undefined
): unknown {
  const key = normalizeAgentNativeToolKey(toolName);
  const stripForPath = (content: unknown, filePath: unknown): unknown =>
    typeof content === "string" && typeof filePath === "string" &&
    isApprovedObviousFakeCredentialPath(filePath, context)
      ? withoutObviousFakeCredentialInspectorSignals(content)
      : content;

  if (key === "apply_patch") {
    const stripPatch = (patch: unknown): unknown => {
      if (typeof patch !== "string" || !patch.includes("*** Begin Patch")) return patch;
      let filePath: string | undefined;
      return patch.split("\n").map((line) => {
        if (line === "*** End Patch") {
          filePath = undefined;
          return line;
        }
        const header = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/.exec(line) ??
          /^\*\*\* Move to: (.+)$/.exec(line);
        if (header) {
          filePath = header[1]?.trim();
          return line;
        }
        return stripForPath(line, filePath);
      }).join("\n");
    };
    if (typeof toolInput === "string") return stripPatch(toolInput);
    if (!toolInput || typeof toolInput !== "object" || Array.isArray(toolInput)) return toolInput;
    const record = toolInput as Record<string, unknown>;
    return Object.fromEntries(Object.entries(record).map(([name, value]) => [
      name, PATCH_TEXT_CARRIER_KEYS.includes(name as typeof PATCH_TEXT_CARRIER_KEYS[number]) ? stripPatch(value) : value
    ]));
  }
  if (!toolInput || typeof toolInput !== "object" || Array.isArray(toolInput)) return toolInput;
  const record = toolInput as Record<string, unknown>;
  const filePath = record.file_path ?? record.filePath ?? record.path ?? record.notebook_path ?? record.target;
  if (key === "write") return { ...record, content: stripForPath(record.content, filePath) };
  if (key === "edit") return {
    ...record,
    new_string: stripForPath(record.new_string, filePath),
    newString: stripForPath(record.newString, filePath)
  };
  if (key === "notebookedit") return {
    ...record,
    new_source: stripForPath(record.new_source, filePath),
    newSource: stripForPath(record.newSource, filePath),
    content: stripForPath(record.content, filePath)
  };
  if (key === "multiedit" && Array.isArray(record.edits)) return {
    ...record,
    edits: record.edits.map((edit) => edit && typeof edit === "object" && !Array.isArray(edit)
      ? {
          ...edit,
          new_string: stripForPath((edit as Record<string, unknown>).new_string, filePath),
          newString: stripForPath((edit as Record<string, unknown>).newString, filePath)
        }
      : edit)
  };
  return toolInput;
}

/**
 * Pure, network-free check for a write that must be redirected. Only Write/Edit-shaped
 * tools (those carrying a file path) are considered; everything else returns undefined.
 */
/**
 * Host-side path facts the guards need but cannot compute themselves: the realpath the
 * filesystem gave for each requested path, plus the invocation root a relative resolution
 * hangs off. Supplied by the hook (`toolPathResolutions`), never derived in core.
 */
export interface LocalWriteGuardContext {
  surface?: AgentSurface;
  cwd?: string;
  /** Canonical repository root discovered by the host, never inferred from invocation cwd. */
  repositoryRoot?: string;
  toolPathResolutions?: HookEvaluationInput["toolPathResolutions"];
}

/**
 * Every spelling of one write target: the literal path the agent typed AND whatever the
 * filesystem resolved it to. Without the second, a symlink is a complete bypass — point
 * `notes/today.md` at `~/.claude/projects/x/memory/facts.md` and the guard matched only
 * the harmless-looking alias. Same realpath seam `hubOutagePathIsOpaque` already uses.
 */
function localGuardPathAliases(filePath: string, context: LocalWriteGuardContext | undefined): string[] {
  const aliases = [filePath];
  const resolvedPath = context?.toolPathResolutions?.find((item) => item.originalPath === filePath)?.resolvedPath;
  if (!resolvedPath) return aliases;
  aliases.push(resolvedPath);
  const root = context?.cwd?.trim();
  if (root) {
    try {
      aliases.push(resolve(resolve(root), resolvedPath));
    } catch {
      // An unresolvable root leaves the raw resolved form, which is still checked.
    }
  }
  return aliases;
}

/**
 * Aliases for the harness-config guard: everything `localGuardPathAliases` yields plus the
 * LEXICAL resolution of the typed path against the invocation cwd. The extra spelling matters
 * here because these targets are matched by their parent directory: a bare `settings.local.json`
 * written from inside `.claude/` has no `.claude` segment, and a file that does not exist yet
 * has no realpath for the host to supply.
 */
function harnessConfigPathAliases(filePath: string, context: LocalWriteGuardContext | undefined): string[] {
  const aliases = localGuardPathAliases(filePath, context);
  const root = typeof context?.cwd === "string" ? context.cwd.trim() : undefined;
  if (!root) return aliases;
  try {
    const lexical = resolve(resolve(root), filePath);
    if (!aliases.includes(lexical)) aliases.push(lexical);
  } catch {
    // An unresolvable cwd leaves the literal and host-resolved spellings, which are still checked.
  }
  return aliases;
}

export function classifyLocalWriteGuard(
  toolName: string,
  toolInput: unknown,
  config: HarnessEnforcementConfig = defaultHarnessEnforcementConfig,
  context?: LocalWriteGuardContext
): LocalGuardHit | undefined {
  // A namespaced runtime write (`file.write`) is still a write for guard purposes, so a
  // secret/memory path is caught regardless of the runtime's tool-naming convention.
  if (!isWriteShapedToolName(toolName)) return undefined;
  // No early return on zero extractable paths: an apply_patch payload without the
  // `*** Begin Patch` sentinel (or under an unrecognized key) used to skip BOTH the
  // path guard and the value scan — the content scan below must still run.
  const filePaths = extractToolFilePaths(toolInput);

  const guarded = (matches: (candidate: string) => boolean): { path: string; via?: string } | undefined => {
    for (const filePath of filePaths) {
      const aliases = localGuardPathAliases(filePath, context);
      const hit = aliases.find(matches);
      if (hit === undefined) continue;
      return hit === filePath ? { path: filePath } : { path: filePath, via: hit };
    }
    return undefined;
  };
  const viaClause = (hit: { via?: string }): string => hit.via ? ` (which resolves to ${hit.via})` : "";

  // HUBREV-P7 / D5(b). Computed up front and stamped on EVERY hit below, so a config write
  // that a stronger category wins (a raw credential in settings.json) is still flagged.
  const harnessConfigPath = config.guardHarnessConfigWrites === false
    ? undefined
    : (() => {
        for (const filePath of filePaths) {
          const hit = harnessConfigPathAliases(filePath, context).find(matchesHarnessConfigPath);
          if (hit !== undefined) return hit === filePath ? { path: filePath } : { path: filePath, via: hit };
        }
        return undefined;
      })();
  const harnessConfigWrite: HarnessConfigWriteEvidence | undefined = harnessConfigPath
    ? harnessConfigWriteEvidence(harnessConfigPath.path, harnessConfigPath.via)
    : undefined;
  const flagged = (hit: LocalGuardHit): LocalGuardHit => harnessConfigWrite ? { ...hit, harnessConfigWrite } : hit;

  const guardedMemoryPath = (): { path: string; via?: string; resolutionError?: string } | undefined => {
    for (const filePath of filePaths) {
      const resolution = context?.toolPathResolutions?.find((item) => item.originalPath === filePath);
      const lexicalPath = context?.cwd?.trim() ? resolve(resolve(context.cwd), filePath) : filePath;
      const requestsNativeExemption = looksLikeNativeMemoryPath(filePath) || isNativeMemoryPath(lexicalPath);

      // A literal that asks for the native-memory exemption must prove that its filesystem
      // identity remains inside an allowed root. Missing/failed realpath evidence and a
      // symlink or traversal escape all fail closed as one path decision.
      if (requestsNativeExemption) {
        if (resolution?.error) return { path: filePath, resolutionError: resolution.error };
        if (!resolution?.resolvedPath) return { path: filePath, resolutionError: "canonical path unavailable" };
        try {
          const root = context?.cwd?.trim();
          const canonicalPath = root
            ? resolve(resolve(root), resolution.resolvedPath)
            : resolve(resolution.resolvedPath);
          if (!isNativeMemoryPath(canonicalPath)) return { path: filePath, via: canonicalPath };
          continue;
        } catch {
          return { path: filePath, resolutionError: "canonical path unavailable" };
        }
      }

      const aliases = localGuardPathAliases(filePath, context);
      const hit = aliases.find(matchesMemoryPath);
      if (hit !== undefined) return hit === filePath ? { path: filePath } : { path: filePath, via: hit };
    }
    return undefined;
  };

  const secretPath = guarded(matchesSecretPath);
  if (config.guardSecretWrites && secretPath) {
    return flagged({
      category: "secret-write-guard",
      reason:
        `Serai blocked a write to a secret-bearing file. ` +
        `Store credentials in the vault and reference them as vault://... ; route credential-bearing tools through the hub.`,
      requiredAction: "use_vault_ref"
    });
  }

  const contentScan = config.guardSecretWrites ? localWriteContentScan(toolName, toolInput) : undefined;
  const secretPart = contentScan?.parts.find((part) =>
    containsRawSecret(part.inspected) &&
    !mayWriteOnlyObviousFakeCredentialExamples(part.inspected, part.filePath ? [part.filePath] : [], context)
  );
  if (secretPart) {
    return flagged({
      category: "secret-write-guard",
      reason:
        `Serai blocked a write because its assigned content contains a raw credential value. ` +
        `Store credentials in the vault and reference them as vault://... ; route credential-bearing tools through the hub.`,
      requiredAction: "use_vault_ref"
    });
  }
  if (contentScan?.oversized) {
    return flagged({
      category: "secret-scan-cap-guard",
      reason:
        `Serai flagged a write because its content exceeds the ` +
        `${LOCAL_WRITE_SECRET_SCAN_MAX_CHARS}-character local inspection cap, so only the leading prefix was ` +
        `scanned for credential shapes (the scanned prefix is clean; the suffix is uninspected). ` +
        `Binding mode denies; split the write into smaller chunks or route it through the hub.`,
      requiredAction: "use_vault_ref"
    });
  }

  // After the secret guard (a credential in a config file is a secret block first), before the
  // skill and memory guards. Binding wherever the posture binds; `applyEnforcementPosture`
  // turns it record-only under advisory posture (yolo), where the flag keeps it loud.
  if (harnessConfigPath && harnessConfigWrite) {
    return {
      category: "harness-config-guard",
      reason:
        `Serai blocked a write to ${harnessConfigWrite.path}${viaClause({ via: harnessConfigWrite.resolvedPath })}: it is harness hook or hub wiring ` +
        `configuration, and an agent must not edit the instrument that records it. ` +
        `\`hub connect\` and \`hub update\` rewrite the hook wiring; any other change is the operator's to make by hand.`,
      requiredAction: "use_hub_connect",
      harnessConfigWrite
    };
  }

  const skillPath = guarded(matchesSkillPath);
  if (config.guardSkillWrites && skillPath) {
    return flagged({
      category: "skill-write-guard",
      reason:
        `Serai blocked a write because skills are hub-owned in this workspace. ` +
        `Edit through the hub (\`hub skill improve <slug>\`) or run \`hub sync-skills --apply\` after an intentional local change; ` +
        `switch back with \`hub skills-mode advisory\` if local skill edits should be advisory.`,
      requiredAction: "use_hub_skill"
    });
  }

  const memoryPath = guardedMemoryPath();
  if (config.guardMemoryWrites && memoryPath) {
    return flagged({
      category: "memory-write-guard",
      reason:
        `Serai blocked a write because durable memory must be governed. ` +
        `Use the hub memory tool (hub_record_memory / \`hub memory\`) so it is versioned, scoped, and shared.`,
      requiredAction: "use_hub_memory"
    });
  }

  // Every path guard above classifies a target by a name: the one the agent typed, and the one the
  // filesystem resolved it to. When the host reports that it could NOT resolve a target (a link
  // cycle, a component it may not read, a spelling that names a different object than its text),
  // the typed name alone proves nothing, so the write is a hit whenever at least one path guard is
  // enabled. It is reported under its own category: nothing shows the target IS a secret, a config
  // file, a skill or a memory, and saying so would send the agent to the vault for a path problem
  // and count a secret write in the audit trail. Paths the host was never asked about, and a
  // target whose tail simply does not exist yet (the host resolves that), are not errors.
  const anyPathGuard = config.guardSecretWrites || config.guardHarnessConfigWrites !== false ||
    config.guardSkillWrites || config.guardMemoryWrites;
  const unresolved = anyPathGuard
    ? filePaths
        .map((filePath) => ({ filePath, error: context?.toolPathResolutions?.find((item) => item.originalPath === filePath)?.error }))
        .find((item) => Boolean(item.error))
    : undefined;
  if (unresolved) {
    return {
      category: "unresolved-write-target-guard",
      reason:
        `Serai blocked a write to ${unresolved.filePath}: the host could not resolve which file that path names ` +
        `(canonical path resolution failed: ${unresolved.error}), so the write guards cannot tell whether it is a protected file. ` +
        `Nothing indicates that it is one. Write to the file by a plain path the filesystem can resolve: ` +
        `no link cycle, no component the hook may not read, no alternate spelling of the name.`,
      requiredAction: "use_resolvable_path"
    };
  }

  return undefined;
}

/**
 * Shell half of the harness-config guard (HUBREV-P7): a shell-equivalent tool call whose command
 * WRITES one of the files `matchesHarnessConfigPath` protects (redirect, tee, cp/mv/install onto
 * it, sed -i and the other in-place editors, or removing / renaming it away) is the same hit the
 * native write tools get. The shell inspectors say what a command writes
 * (`shellWriteTargetMatching`); the path predicate is the one the file-tool guard uses, so there
 * is no second list. The command is lexed as data, never run. Reads are not hits.
 *
 * Each target is checked as typed, joined to a directory the same command `cd`-ed into, and
 * resolved lexically against the invocation cwd (a bare `settings.json` written from inside
 * `.claude/`). A shell command carries no host realpath, so a symlink alias is not resolved here.
 */
export function classifyShellHarnessConfigWrite(
  toolName: string,
  toolInput: unknown,
  config: HarnessEnforcementConfig = defaultHarnessEnforcementConfig,
  context?: Pick<LocalWriteGuardContext, "cwd">
): LocalGuardHit | undefined {
  if (config.guardHarnessConfigWrites === false) return undefined;
  if (shellEquivalentToolKey(toolName) === undefined) return undefined;
  const command = commandTextFromToolInput(toolInput);
  if (!command) return undefined;
  // A cwd that is not a string is treated as absent (the hook coerces it; a direct caller may not).
  const root = typeof context?.cwd === "string" ? context.cwd.trim() : "";
  // The spellings of one candidate: as typed, and resolved lexically against the invocation
  // directory (`~/x` and `$HOME/x` are not relative to it).
  const spellings = (candidate: string): string[] => {
    if (!root || /^[~$]/.test(candidate)) return [candidate];
    try {
      return [candidate, resolve(resolve(root), candidate)];
    } catch {
      return [candidate];
    }
  };
  const path = shellWriteTargetMatching(
    command,
    (candidate) => spellings(candidate).some(matchesHarnessConfigPath),
    // `rm -rf .claude`, `mv .serai .serai.off`: the directory goes, and the wiring file with it.
    (candidate) => spellings(candidate).some(isHarnessConfigDirectory)
  );
  if (path === undefined) return undefined;
  const pathClass = spellings(path).map(harnessConfigPathClass).find((found) => found !== undefined);
  const harnessConfigWrite = harnessConfigWriteEvidence(path, undefined, pathClass);
  return {
    category: "harness-config-guard",
    reason:
      `Serai blocked a shell write to ${harnessConfigWrite.path}: it is harness hook or hub wiring ` +
      `configuration, and an agent must not edit the instrument that records it. ` +
      `\`hub connect\` and \`hub update\` rewrite the hook wiring; any other change is the operator's to make by hand.`,
    requiredAction: "use_hub_connect",
    harnessConfigWrite
  };
}

// --- Classification ----------------------------------------------------------

export type QuickClassifyResult =
  | { kind: "resolved"; decision: HarnessPreToolDecision }
  | { kind: "needs-dataset"; normalizedToolName: string };

function guardEvent(input: HookEvaluationInput, decision: HarnessPermission, reason: string): HookEventRecord {
  return createHookRecord(input, decision === "deny" ? "block" : decision === "ask" ? "needs_approval" : "allow", reason);
}

// HUBREV-P4 / P0-15: PreToolUse no longer appends a Coach capability-card citation to every ask.
// It repeated on each gated call (9,201 offers of one card, 0 acceptances at the 09-12 review) and
// was recorded as a `pretool-recovery-cite` offer. Coach keeps its own session-window moments
// (coach.ts), which dedupe and honor dismissals; the binding reason stays just the decision.

function receiptRiskForHarnessDecision(decision: HarnessPreToolDecision): RiskLevel {
  const category = decision.recommendedCategory ?? decision.category;
  if (category === "ungoverned-external" || category === "host-native-allow") return "external";
  if (category === "local-inspection-block" || category === "local-inspection-needs-approval") return "destructive";
  return "write";
}

function receiptForHarnessDecision(input: HookEvaluationInput, decision: HarnessPreToolDecision): ToolCallReceipt {
  const toolInputHash = input.toolInput === undefined ? undefined : sha256(input.toolInput);
  const capabilityGap = readHarnessCapabilityGap(decision.event?.metadata);
  return createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    sessionId: input.sessionId,
    toolName: input.toolName ?? `hub_hook_${input.eventName}`,
    riskLevel: receiptRiskForHarnessDecision(decision),
    status: decision.category === "advisory-allow" || decision.category === "host-native-allow" ? "planned" : "blocked",
    outputHash: sha256({
      permission: decision.permission,
      category: decision.category,
      recommendedCategory: decision.recommendedCategory,
      advisoryRecommendation: decision.advisoryRecommendation,
      requiredAction: decision.requiredAction,
      reason: decision.reason
    }),
    input: {
      eventName: input.eventName,
      surface: input.surface,
      toolName: input.toolName,
      toolInputHash,
      category: decision.category,
      recommendedCategory: decision.recommendedCategory,
      permission: decision.permission,
      advisoryRecommendation: decision.advisoryRecommendation,
      requiredAction: decision.requiredAction
    },
    metadata: {
      ...hookReceiptProvenance(input),
      auditRoute: "harness.quick_pretool",
      harnessDecisionCategory: decision.category,
      recommendedCategory: decision.recommendedCategory,
      harnessPermission: decision.permission,
      advisoryRecommendation: decision.advisoryRecommendation,
      requiredAction: decision.requiredAction,
      toolInputHash,
      ...(capabilityGap ? { capabilityGap } : {}),
      ...harnessConfigWriteMetadata(decision.harnessConfigWrite)
    }
  });
}

function attachQuickReceipt(input: HookEvaluationInput, decision: HarnessPreToolDecision): HarnessPreToolDecision {
  if (!decision.persist) return decision;
  if (decision.evaluation || decision.receipt) return decision;
  const receipt = receiptForHarnessDecision(input, decision);
  const event = decision.event ?? guardEvent(input, decision.permission, decision.reason);
  decision.receipt = receipt;
  decision.event = {
    ...event,
    receiptId: receipt.id,
    metadata: {
      ...(event.metadata ?? {}),
      auditRoute: "harness.quick_pretool",
      harnessDecisionCategory: decision.category,
      recommendedCategory: decision.recommendedCategory,
      requiredAction: decision.requiredAction,
      ...harnessConfigWriteMetadata(decision.harnessConfigWrite)
    }
  };
  return decision;
}

const TERMINAL_WORKFLOW_TASK_STATUSES = new Set(["blocked", "cancelled", "succeeded", "failed"]);

function recordStringField(record: unknown, ...keys: string[]): string | undefined {
  if (!record || typeof record !== "object" || Array.isArray(record)) return undefined;
  const object = record as Record<string, unknown>;
  for (const key of keys) {
    const value = object[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function inHookScope(resource: { workspaceId: string; projectId?: string; scope?: string }, input: HookEvaluationInput): boolean {
  if (resource.workspaceId !== input.workspaceId) return false;
  if (!input.projectId) return !resource.projectId || resource.scope === "global";
  return !resource.projectId || resource.scope === "global" || resource.projectId === input.projectId;
}

function actorMatchesLaneTask(task: WorkflowTask, actorId: string): boolean {
  if (task.assignedActorId) return task.assignedActorId === actorId;
  if (task.claimedByActorId) return task.claimedByActorId === actorId;
  return task.actorId === actorId;
}

/** The actor demonstrably holds the lane: it is the assignee, or (with no assignee) the claimer. */
function actorIsBoundToLaneTask(task: WorkflowTask, actorId: string): boolean {
  if (task.assignedActorId) return task.assignedActorId === actorId;
  return Boolean(task.claimedByActorId) && task.claimedByActorId === actorId;
}

/**
 * Which delegated lane a hook call belongs to.
 *  - `single`: an explicit task id, or exactly one live candidate for the run and actor.
 *  - `ambiguous`: two or more live lanes the actor is BOUND to (assignee/claimer). The guards
 *    must not treat this as "no lane" (HUBREV-P7 / P0-05): they fail closed on it.
 *  - `none`: no candidate, or the actor's only matches are unassigned, unclaimed tasks it
 *    merely created (an orchestrator that fanned lanes out holds none of them).
 */
type FleetGuardLaneIdentity =
  | { kind: "none" }
  | { kind: "single"; task: WorkflowTask }
  | { kind: "ambiguous"; candidates: WorkflowTask[] };

function findFleetGuardTask(dataset: HubDataset, input: HookEvaluationInput): FleetGuardLaneIdentity {
  const explicitTaskId =
    input.taskId ??
    recordStringField(input.toolInput, "delegation_task_id", "delegationTaskId", "task_id", "taskId");
  const tasks = (dataset.workflowTasks ?? []).filter(
    (task) => inHookScope(task, input) && ((task.laneClaims?.length ?? 0) > 0 || Boolean(readFleetLaneMetadata(task.metadata)))
  );

  if (explicitTaskId) {
    const explicit = tasks.find((task) => task.id === explicitTaskId);
    return explicit ? { kind: "single", task: explicit } : { kind: "none" };
  }

  const liveTasks = tasks.filter((task) => !TERMINAL_WORKFLOW_TASK_STATUSES.has(task.status));
  const runIds = new Set<string>();
  if (input.runId) runIds.add(input.runId);
  if (input.sessionId) {
    for (const run of dataset.runs ?? []) {
      if (inHookScope(run, input) && run.sessionId === input.sessionId) runIds.add(run.id);
    }
  }
  if (runIds.size === 0) return { kind: "none" };

  const candidates = liveTasks.filter((task) => task.runId && runIds.has(task.runId) && actorMatchesLaneTask(task, input.actorId));
  if (candidates.length === 0) return { kind: "none" };
  if (candidates.length === 1) return { kind: "single", task: candidates[0]! };
  // Several matches. A lane the actor is bound to outranks tasks it only created: a lane that
  // delegated children is still exactly one lane, and stays under its own claims.
  const bound = candidates.filter((task) => actorIsBoundToLaneTask(task, input.actorId));
  if (bound.length === 1) return { kind: "single", task: bound[0]! };
  if (bound.length > 1) return { kind: "ambiguous", candidates: bound };
  return { kind: "none" };
}

function laneTaskIsReadOnly(task: WorkflowTask): boolean {
  return readFleetLaneMetadata(task.metadata)?.readOnly === true;
}

/** Candidates "agree" when binding any one of them would produce the same boundary. */
function laneCandidatesAgree(candidates: WorkflowTask[]): boolean {
  const boundary = (task: WorkflowTask): string =>
    JSON.stringify([laneTaskIsReadOnly(task), [...normalizeFleetLaneClaims(task.laneClaims)].sort()]);
  const first = boundary(candidates[0]!);
  return candidates.every((task) => boundary(task) === first);
}

const LANE_IDENTITY_REMEDY =
  "Re-run the lane with its task id (SERAI_TASK_ID or --taskId) so the guard can bind exactly one lane";

/**
 * Lane-claim decision when the actor is bound to several live lanes and the hook carries no
 * task id. Fail closed: a write is allowed only where it is inside the claims of a WRITABLE
 * candidate (the actor demonstrably holds that claim); everything else is denied.
 */
function classifyAmbiguousLaneClaimWrite(
  input: HookEvaluationInput,
  toolName: string,
  filePaths: string[],
  candidates: WorkflowTask[]
): HarnessPreToolDecision | undefined {
  const candidateTaskIds = candidates.map((task) => task.id);
  const readOnlyCandidates = candidates.filter(laneTaskIsReadOnly);
  const writableCandidates = candidates.filter((task) => !laneTaskIsReadOnly(task));
  const claimedWritable = writableCandidates.filter((task) => (task.laneClaims?.length ?? 0) > 0);
  // No candidate restricts anything (writable lanes without claims): every reading agrees.
  if (readOnlyCandidates.length === 0 && claimedWritable.length === 0) return undefined;

  const cwd = input.cwd ?? recordStringField(input.toolInput, "cwd", "workingDirectory", "workdir");
  const insideAWritableClaim = (filePath: string): boolean => {
    const resolution = findToolPathResolution(input, filePath);
    // A target the host could not resolve cannot be shown to stay inside any claim.
    if (resolution?.error) return false;
    return claimedWritable.some((task) =>
      checkFleetLaneClaimPath({ filePath, laneClaims: task.laneClaims, cwd, resolvedPath: resolution?.resolvedPath }).allowed);
  };
  const offClaimPath = filePaths.find((filePath) => !insideAWritableClaim(filePath));
  if (filePaths.length > 0 && offClaimPath === undefined) return undefined;
  // A pathless write-shaped call cannot prove it is inside a claim. With claims-only
  // candidates the single-lane guard lets it through; only a read-only candidate denies it.
  if (filePaths.length === 0 && readOnlyCandidates.length === 0) return undefined;

  const allReadOnly = writableCandidates.length === 0;
  const claimUnion = [...new Set(claimedWritable.flatMap((task) => normalizeFleetLaneClaims(task.laneClaims)))];
  const target = offClaimPath ? ` to ${offClaimPath}` : "";
  const reason = allReadOnly
    ? `Serai blocked ${toolName}${target}: lane identity is ambiguous (${candidates.length} live delegated tasks match this run and actor: ` +
      `${candidateTaskIds.join(", ")}) and every one of them is a read-only fleet lane. ` +
      "Ask the orchestrator to hand the edit to a writable executor lane or explicitly re-delegate this task with write scope."
    : `Serai blocked ${toolName}${target}: lane identity is ambiguous (${candidates.length} live delegated tasks match this run and actor: ` +
      `${candidateTaskIds.join(", ")}) and the write is outside the laneClaims of every writable candidate` +
      `${claimUnion.length > 0 ? ` (${claimUnion.join(", ")})` : " (none holds a claim)"}` +
      `${readOnlyCandidates.length > 0 ? `; ${readOnlyCandidates.map((task) => task.id).join(", ")} is a read-only lane` : ""}. ` +
      `${LANE_IDENTITY_REMEDY}, or ask the orchestrator to widen the owning lane's claim ` +
      "(hub task claims-widen --taskId <task> --add <path> --json).";
  const event = createHookRecord(input, "block", reason, {
    metadata: {
      ...(allReadOnly ? { readOnlyFleetGuard: true } : { laneClaimGuard: true }),
      laneIdentityAmbiguous: true,
      candidateTaskIds,
      ...(readOnlyCandidates.length > 0 ? { readOnlyCandidateTaskIds: readOnlyCandidates.map((task) => task.id) } : {}),
      targetPath: offClaimPath ?? filePaths[0],
      touchedPaths: filePaths,
      cwd,
      laneClaims: claimUnion
    }
  });
  return {
    permission: "deny",
    category: allReadOnly ? "fleet-readonly-write-guard" : "lane-claim-write-guard",
    reason,
    requiredAction: allReadOnly ? "stay_read_only" : "stay_in_lane_claims",
    persist: true,
    event
  };
}

function findToolPathResolution(
  input: HookEvaluationInput,
  filePath: string
): NonNullable<HookEvaluationInput["toolPathResolutions"]>[number] | undefined {
  return input.toolPathResolutions?.find((item) => item.originalPath === filePath);
}

function classifyLaneClaimWriteGuard(dataset: HubDataset, input: HookEvaluationInput, toolName: string): HarnessPreToolDecision | undefined {
  const shellTool = shellEquivalentToolKey(toolName) !== undefined;
  if (!isWriteShapedToolName(toolName) && !shellTool) return undefined;
  const filePaths = extractWriteTargets(toolName, input.toolInput);
  if (shellTool && filePaths.length === 0) return undefined;
  const identity = findFleetGuardTask(dataset, input);
  if (identity.kind === "ambiguous") return classifyAmbiguousLaneClaimWrite(input, toolName, filePaths, identity.candidates);
  const task = identity.kind === "single" ? identity.task : undefined;
  const fleet = task ? readFleetLaneMetadata(task.metadata) : undefined;
  if (task && fleet?.readOnly) {
    const cwd = input.cwd ?? recordStringField(input.toolInput, "cwd", "workingDirectory", "workdir");
    const role = fleet.laneRole ? `${fleet.laneRole} ` : "";
    const touchedClause = filePaths.length > 0 ? ` touching ${filePaths.join(", ")}` : "";
    const reason =
      `Serai blocked ${toolName}${touchedClause}: delegated task ${task.id} is a read-only ${role}fleet lane. ` +
      "Ask the orchestrator to hand the edit to a writable executor lane or explicitly re-delegate this task with write scope.";
    const event = createHookRecord(input, "block", reason, {
      metadata: {
        readOnlyFleetGuard: true,
        delegationTaskId: task.id,
        laneRole: fleet.laneRole,
        fleetCategory: fleet.category,
        providerAdapter: fleet.providerAdapter,
        targetPath: filePaths[0],
        touchedPaths: filePaths,
        cwd,
        laneClaims: normalizeFleetLaneClaims(task.laneClaims)
      }
    });
    return {
      permission: "deny",
      category: "fleet-readonly-write-guard",
      reason,
      requiredAction: "stay_read_only",
      persist: true,
      event
    };
  }
  if (filePaths.length === 0) return undefined;
  if (!task?.laneClaims?.length) return undefined;
  const cwd = input.cwd ?? recordStringField(input.toolInput, "cwd", "workingDirectory", "workdir");
  const failedCheck = filePaths
    .map((filePath) => {
      const resolution = findToolPathResolution(input, filePath);
      return {
        filePath,
        resolution,
        check: checkFleetLaneClaimPath({
          filePath,
          laneClaims: task.laneClaims,
          cwd,
          resolvedPath: resolution?.resolvedPath
        })
      };
    })
    // The lexical spelling being inside a claim is not enough when the host could not resolve the
    // target: without its filesystem identity it cannot be shown to stay inside the claimed lane.
    .find((item) => !item.check.allowed || Boolean(item.resolution?.error));
  if (!failedCheck) return undefined;

  const laneClaims = normalizeFleetLaneClaims(task.laneClaims);
  const unresolvedTarget = failedCheck.check.allowed;
  const resolvedClause = unresolvedTarget
    ? ` The filesystem target of that path could not be resolved (${failedCheck.resolution?.error}), so it cannot be shown to stay inside the claimed lane.`
    : failedCheck.check.reason === "resolved-path-outside-claims" && failedCheck.check.resolvedPath
    ? ` The filesystem resolved that target to ${failedCheck.check.resolvedPath}, which is outside the claimed lane.`
    : "";
  const reason =
    `Serai blocked ${toolName} to ${failedCheck.filePath}: delegated task ${task.id} is limited to laneClaims ` +
    `(${laneClaims.join(", ")}).${resolvedClause} Ask the orchestrator to widen the lane claim ` +
    `(hub task claims-widen --taskId ${task.id} --add <path> --json) or hand the edit to the owning lane.`;
  const event = createHookRecord(input, "block", reason, {
    metadata: {
      laneClaimGuard: true,
      delegationTaskId: task.id,
      targetPath: failedCheck.filePath,
      touchedPaths: filePaths,
      cwd,
      laneClaims,
      laneClaimCheck: {
        reason: unresolvedTarget ? "path-resolution-failed" : failedCheck.check.reason,
        matchedClaim: failedCheck.check.matchedClaim,
        matchedCandidate: failedCheck.check.matchedCandidate,
        checkedPaths: failedCheck.check.checkedPaths,
        resolvedPath: failedCheck.check.resolvedPath,
        pathResolutionError: failedCheck.resolution?.error
      }
    }
  });
  return {
    permission: "deny",
    category: "lane-claim-write-guard",
    reason,
    requiredAction: "stay_in_lane_claims",
    persist: true,
    event
  };
}

/** True for codex's nested-agent spawn verb in any transport spelling. */
export function isNestedAgentSpawnTool(toolName: string): boolean {
  return normalizeAgentNativeToolKey(toolName) === "spawn_agent";
}

/**
 * `collaboration.spawn_agent` is local orchestration, so it stays an ALLOW with the same
 * shape every other CODEX_META_TOOLS member emits. But a nested agent starts with none of
 * this lane's claims and none of its read-only role: whatever the parent lane is forbidden
 * to write, the child is not. When the call happens inside a delegated fleet lane (read-only
 * role or explicit laneClaims) the allow therefore carries an audited advisory reason naming
 * that boundary instead of the generic "ordinary permissions still apply" line. No new
 * decision kind: permission/category are byte-identical to the plain native allow, only the
 * reason and the recorded event differ.
 */
function classifyNestedAgentSpawnAdvisory(
  dataset: HubDataset,
  input: HookEvaluationInput,
  toolName: string
): HarnessPreToolDecision | undefined {
  if (!isNestedAgentSpawnTool(toolName)) return undefined;
  const identity = findFleetGuardTask(dataset, input);
  if (identity.kind === "none") return undefined;
  if (identity.kind === "ambiguous" && !laneCandidatesAgree(identity.candidates)) {
    const candidateTaskIds = identity.candidates.map((candidate) => candidate.id);
    const ambiguousReason =
      `${toolName} spawns a nested agent locally - allowed; ordinary permissions still apply. ` +
      `Advisory: lane identity is ambiguous (${candidateTaskIds.length} live delegated tasks match this run and actor: ` +
      `${candidateTaskIds.join(", ")}) and their boundaries differ; the nested agent inherits the same ambiguity, ` +
      "so the write guard denies anything outside every writable candidate's laneClaims. " +
      `${LANE_IDENTITY_REMEDY}.`;
    return {
      permission: "allow",
      category: "local-allow",
      reason: ambiguousReason,
      persist: true,
      event: createHookRecord(input, "allow", ambiguousReason, {
        metadata: { nestedAgentSpawnAdvisory: true, laneIdentityAmbiguous: true, candidateTaskIds }
      })
    };
  }
  // Agreeing candidates share one boundary, so the first one describes all of them.
  const task = identity.kind === "single" ? identity.task : identity.candidates[0]!;
  const fleet = readFleetLaneMetadata(task.metadata);
  const laneClaims = normalizeFleetLaneClaims(task.laneClaims);
  if (!fleet?.readOnly && laneClaims.length === 0) return undefined;
  const boundary = fleet?.readOnly
    ? `a read-only ${fleet.laneRole ? `${fleet.laneRole} ` : ""}fleet lane`
    : `limited to laneClaims (${laneClaims.join(", ")})`;
  const reason =
    `${toolName} spawns a nested agent locally - allowed; ordinary permissions still apply. ` +
    `Advisory: delegated task ${task.id} is ${boundary}; the nested agent runs under the same ` +
    "task binding, so the same claim boundary and write guard apply to everything it does. " +
    "Keep the child's work inside those claims or ask the orchestrator to delegate a lane of its own.";
  return {
    permission: "allow",
    category: "local-allow",
    reason,
    persist: true,
    event: createHookRecord(input, "allow", reason, {
      metadata: {
        nestedAgentSpawnAdvisory: true,
        delegationTaskId: task.id,
        laneClaims,
        ...(fleet?.laneRole ? { laneRole: fleet.laneRole } : {}),
        ...(fleet?.readOnly ? { readOnlyFleetLane: true } : {})
      }
    })
  };
}

function classifyFleetCommentDebtGuard(dataset: HubDataset, input: HookEvaluationInput, toolName: string): HarnessPreToolDecision | undefined {
  if (!isWriteShapedToolName(toolName)) return undefined;
  const identity = findFleetGuardTask(dataset, input);
  // Ambiguous identity: the rule applies only when it would apply under EVERY candidate
  // (all are writable fleet lanes); the first one then stands for all of them.
  const everyCandidateIsWritableFleetLane = identity.kind === "ambiguous" &&
    identity.candidates.every((candidate) => {
      const candidateFleet = readFleetLaneMetadata(candidate.metadata);
      return Boolean(candidateFleet) && !candidateFleet?.readOnly;
    });
  const task = identity.kind === "single"
    ? identity.task
    : everyCandidateIsWritableFleetLane && identity.kind === "ambiguous" ? identity.candidates[0] : undefined;
  const fleet = task ? readFleetLaneMetadata(task.metadata) : undefined;
  if (!task || !fleet || fleet.readOnly) return undefined;
  const findings = commentFeedbackFindingsFromEditInput(toolName, input.toolInput, 8);
  if (findings.length === 0) return undefined;

  const markers = [...new Set(findings.map((finding) => finding.marker))].join(", ");
  const touchedPaths = [...new Set(findings.map((finding) => finding.filePath).filter((value): value is string => Boolean(value)))];
  const reason =
    `Serai blocked ${toolName}: delegated writable fleet task ${task.id} would introduce unresolved comment debt (${markers}). ` +
    "Fix the marker before editing, or ask the orchestrator to approve a tracked exception.";
  const event = createHookRecord(input, "block", reason, {
    metadata: {
      fleetCommentDebtGuard: true,
      delegationTaskId: task.id,
      laneRole: fleet.laneRole,
      fleetCategory: fleet.category,
      providerAdapter: fleet.providerAdapter,
      touchedPaths,
      commentFeedbackStatus: "block",
      commentFeedbackFindingCount: findings.length,
      commentFeedbackFindings: findings
    }
  });
  return {
    permission: "deny",
    category: "fleet-comment-debt-guard",
    reason,
    requiredAction: "fix_comment_debt",
    persist: true,
    event
  };
}

/**
 * Dataset-free pre-check. Resolves the cases that need no hub knowledge - guarded
 * writes and known agent-native local tools - so the common path stays fast and
 * survives a hub outage. Anything that *might* be governed defers to the full pass.
 */
export function quickClassifyHarnessPreTool(
  toolName: string,
  toolInput: unknown,
  config: HarnessEnforcementConfig = defaultHarnessEnforcementConfig,
  context?: LocalWriteGuardContext
): QuickClassifyResult {
  const guard = classifyLocalWriteGuard(toolName, toolInput, config, context);
  if (guard) {
    return {
      kind: "resolved",
      decision: {
        permission: "deny",
        category: guard.category,
        reason: guard.reason,
        requiredAction: guard.requiredAction,
        ...(guard.harnessConfigWrite ? { harnessConfigWrite: guard.harnessConfigWrite } : {}),
        persist: true
      }
    };
  }

  // Only the exact governed invocation transport is trusted without dataset/catalog proof.
  // Other hub-shaped names may be direct mutators or spoofed MCP names; route them through
  // the dataset pass so registered catalog tools are evaluated and unknown names fail closed.
  if (isTrustedSeraiHubTransportTool(toolName)) {
    return {
      kind: "resolved",
      decision: {
        permission: "allow",
        category: "local-allow",
        reason: "Serai governed invocation transport - governed server-side.",
        persist: false
      }
    };
  }

  // The hub's own always-on bootstrap verbs have no catalog row by construction, so the dataset
  // pass could only answer "route it through the hub" — the hub the agent was trying to reach.
  // Exact names only; every other hub-shaped name still falls through and fails closed.
  if (isSeraiHubBootstrapTool(toolName) || isSeraiHubDirectReadTool(toolName)) {
    return {
      kind: "resolved",
      decision: {
        permission: "allow",
        category: "local-allow",
        reason: "Serai hub bootstrap tool - always-on, governed server-side.",
        persist: false
      }
    };
  }

  if (/^mcp__codex_app__/i.test(toolName)) {
    if (!config.requireHubForExternalTools) {
      return { kind: "resolved", decision: {
        permission: "allow", category: "local-allow",
        reason: "Host-only Codex app route (hub routing not required).", persist: false
      } };
    }
    const hostRead = isHostNativeCodexAppReadTool(toolName) || isHostNativeCodexOpenFileTarget(toolName, toolInput);
    return {
      kind: "resolved",
      decision: {
        permission: hostRead ? "allow" : "ask",
        category: hostRead ? "local-allow" : "ungoverned-external",
        reason: "Host-only Codex app route; the hub cannot register or invoke it as an MCP connection.",
        persist: true
      }
    };
  }

  // A direct external connector call bypasses the hub: ask the human to route it through
  // the hub instead. `ask` (not deny) keeps this a checkpoint, not a brick wall.
  if (isLikelyExternalConnectorCall(toolName)) {
    if (!config.requireHubForExternalTools) {
      return {
        kind: "resolved",
        decision: { permission: "allow", category: "local-allow", reason: "External connector call (hub routing not required).", persist: false }
      };
    }
    if (isHostOnlyReadConnectorTool(toolName, context?.surface ?? "")) {
      return {
        kind: "resolved",
        decision: {
          permission: "allow",
          category: "host-native-allow",
          reason: `${toolName} is a read-only host-only Codex Apps connector. The native host permission flow controls this call; Serai records a planned receipt because hub registration and invoke-tool cannot execute it.`,
          persist: true
        }
      };
    }
    if (isHostOnlyConnectorTool(toolName)) {
      return {
        kind: "resolved",
        decision: {
          permission: "ask",
          category: "ungoverned-external",
          reason: `${toolName} is a host-only Codex Apps connector with no governed hub route on this surface. Record a capability gap; the hub cannot register or invoke it as an MCP connection.`,
          requiredAction: "capability_gap",
          persist: true
        }
      };
    }
    return {
      kind: "resolved",
      decision: {
        permission: "ask",
        category: "ungoverned-external",
        reason:
          `${toolName} calls an external connector directly, bypassing Serai governance. ` +
          `Prefer routing it through the hub (hub_invoke_tool) so it produces a receipt and honors approval gates.`,
        requiredAction: "route_tool_through_hub",
        governedRewrite: governedRewriteForToolCall(toolName, toolInput),
        persist: true
      }
    };
  }

  // Known agent-native primitive (after the write guard) -> ordinary local tool.
  if (isAgentNativeLocalTool(toolName)) {
    if (normalizeAgentNativeToolKey(toolName) === "imagegen") {
      return {
        kind: "resolved",
        decision: {
          permission: "allow",
          category: "local-allow",
          reason: "Host image generation is a native tool with no hub route by design; host permissions apply.",
          persist: true
        }
      };
    }
    return {
      kind: "resolved",
      decision: { permission: "allow", category: "local-allow", reason: "Local agent tool - allowed; ordinary permissions still apply.", persist: false }
    };
  }

  // Could be a hub catalog tool (e.g. a dotted provider name). Resolve against the dataset.
  return { kind: "needs-dataset", normalizedToolName: normalizeHarnessToolName(toolName) };
}

const HUB_OUTAGE_DEPENDENCIES = {
  extractToolFilePaths,
  isLikelyExternalConnectorCall,
  isSeraiHubTool
} as const;

export { harnessUnreachableDecision } from "./harness-hub-outage.js";

/**
 * Does an explicit, user-authored trust preset apply to this governed tool in scope?
 * A governed `needs_approval` that traces to a user preset is the user's OWN gate and
 * stays binding even under advisory posture; one that comes only from the hub-default
 * approval gate (riskLevel -> requiresApproval) is a hub default and downgrades.
 */
function governedDecisionIsUserBound(dataset: HubDataset, input: HookEvaluationInput, tool: ToolCatalogEntry): boolean {
  const actorRole = resolveActorAccess(dataset, input.workspaceId, input.actorId).role;
  if (!actorRole) return false;
  return applicableToolTrustPresetRules({
    dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    actorRole,
    surface: input.surface,
    sessionId: input.sessionId,
    tool
  }).length > 0;
}

/**
 * Apply an explicit advisory posture to a raw decision.
 *
 * `binding`  -> return unchanged (fail-closed).
 * `advisory` -> a deny/ask from a HUB-DEFAULT heuristic (memory write guards, inspection,
 *   external-connector nudge, the default approval gate) becomes an audited
 *   `advisory-allow`: it never blocks, but its event records what binding mode WOULD have done.
 *   These things STILL bind, because they are hard safety/user/policy intent, not soft hub defaults:
 *     - `secret-write-guard` decisions (raw credential writes are never silently allowed),
 *     - `unresolved-write-target-guard` decisions while the secret guard is on (the target the
 *       host could not resolve may be a secret-bearing file),
 *     - `fleet-readonly-write-guard` decisions (read-only delegated fleet roles cannot write),
 *     - `lane-claim-write-guard` decisions (a delegated fleet lane is bound to its explicit scope),
 *     - `fleet-comment-debt-guard` decisions (a delegated writable lane cannot add TODO/suppression debt),
 *     - `skill-reflection-scope-block` decisions (a reflection lane is bound to its declared allowlist),
 *     - `unclassifiable-tool` decisions (no name/carrier means the call cannot be inspected safely),
 *     - `userPreferenceBound` decisions (a trust preset applies to the tool), and
 *     - a hard `governed-block` (a forbid rule / access denial / catalog miss) — advisory
 *       never silently allows an explicit policy or user denial.
 *   `hub-unreachable` is a fail-closed classification recommendation, not a
 *   consulted policy decision. Advisory still honors it for an opaque call, but
 *   downgrades an inspectable inert call through the same audited conversion as
 *   every other hub-default recommendation (R5 / A9 posture split).
 *   An `allow` is always returned unchanged (we never manufacture a gate).
 */
export function applyEnforcementPosture(
  decision: HarnessPreToolDecision,
  config: HarnessEnforcementConfig,
  input: HookEvaluationInput,
  opts: { userPreferenceBound?: boolean } = {}
): HarnessPreToolDecision {
  if (config.mode === "binding") return decision;
  if (decision.permission === "allow") return decision;
  const activeYolo = config.modeName === "yolo";
  if (!activeYolo) {
    if (opts.userPreferenceBound) return decision;
    if (decision.category === "secret-write-guard") return decision;
    // An unresolved target stands in for the strongest path guard it could be hiding from. With
    // the secret guard on that is a secret-bearing file, which binds here; with it off, the
    // remaining path guards are hub defaults and the decision is recorded like theirs.
    if (decision.category === "unresolved-write-target-guard" && config.guardSecretWrites) return decision;
    if (decision.category === "fleet-readonly-write-guard") return decision;
    if (decision.category === "lane-claim-write-guard") return decision;
    if (decision.category === "fleet-comment-debt-guard") return decision;
    if (decision.category === "skill-reflection-scope-block") return decision;
    if (decision.category === "unclassifiable-tool") return decision;
    if (decision.category === "governed-block") return decision;
    if (isGovernanceMutatingHubTool(input.toolName)) return decision;
    if (decision.category === "hub-unreachable" && hubOutageCallIsOpaque(input, HUB_OUTAGE_DEPENDENCIES)) return decision;
  }

  const recommendationSource = decision.category === "hub-unreachable"
    ? {
        ...decision,
        reason:
          `Serai hub was unreachable, but "${input.toolName || "tool"}" showed no external, destructive, ` +
          "credential, or sensitive-path signal; the operator-selected advisory posture may let it proceed " +
          "while preserving the binding deny recommendation in the audit trail."
      }
    : decision;
  const recommendation = recommendationSource.permission; // "deny" | "ask"
  // The recorded HookDecision: a governed/inspection needs_approval carries permission "deny"
  // (Codex has no binding ask), so derive from the category/evaluation, not just the permission,
  // to keep the audit honest about what WOULD have happened.
  const isApprovalClass =
    recommendationSource.evaluation?.decision === "needs_approval" ||
    recommendationSource.category === "governed-needs-approval" ||
    recommendationSource.category === "local-inspection-needs-approval" ||
    recommendationSource.category === "ungoverned-external";
  const recommendedDecision = isApprovalClass ? "needs_approval" : "block";
  const advisoryPrefix = config.modeName ? `[advisory: mode ${config.modeName}]` : "[advisory]";
  const advisoryReason =
    `${advisoryPrefix} ${recommendationSource.reason} ` +
    `(Serai posture is advisory — not enforced. Set the harness profile rule enforcement:"binding" ` +
    `or add a trust preset to make this binding; your agent's own permission prompt still applies.)`;
  const event = createHookRecord(input, "allow", advisoryReason, {
    metadata: {
      advisory: true,
      advisoryRecommendation: recommendedDecision,
      recommendedCategory: recommendationSource.category,
      requiredAction: recommendationSource.requiredAction,
      // Record-only is not silent: a harness-config write stays flagged on the allow record.
      ...harnessConfigWriteMetadata(recommendationSource.harnessConfigWrite),
      // Preserve any audit metadata the source decision's event carried (inspection detail, alias...).
      ...(recommendationSource.event?.metadata ?? {})
    }
  });
  return {
    permission: "allow",
    category: "advisory-allow",
    reason: advisoryReason,
    advisoryRecommendation: recommendation,
    recommendedCategory: recommendationSource.category,
    ...(recommendationSource.governedRewrite ? { governedRewrite: recommendationSource.governedRewrite } : {}),
    ...(recommendationSource.harnessConfigWrite ? { harnessConfigWrite: recommendationSource.harnessConfigWrite } : {}),
    persist: true,
    event
  };
}

function applyGovernedTeachFrequency(
  dataset: HubDataset,
  input: HookEvaluationInput,
  decision: HarnessPreToolDecision
): HarnessPreToolDecision {
  if (decision.category !== "advisory-allow" || !decision.governedRewrite) return decision;
  const toolName = input.toolName ?? "";
  const inspectionMetadata = decision.event?.metadata;
  const inspectedExternalClass =
    inspectionMetadata?.inspectionCredentialExposure === true ||
    inspectionMetadata?.inspectionDestructiveShell === true ||
    inspectionMetadata?.inspectionEgress === true;
  // A raw `mcp__…` spelling that resolved to a catalog tool is governed by policy but was still
  // CALLED outside the hub, so it stays teach-eligible; without this, governing registered
  // aliases (F1) would silently retire the adoption hint for exactly the tools we can name.
  const calledThroughRawExternalAlias =
    /^mcp__/i.test(toolName) && decision.governedRewrite?.confidence === "exact";
  const eligible =
    input.eventName === "PreToolUse" &&
    !isSeraiHubTool(toolName) &&
    (
      decision.recommendedCategory === "ungoverned-external" ||
      calledThroughRawExternalAlias ||
      (isAgentNativeLocalTool(toolName) && inspectedExternalClass)
    );
  if (!eligible) {
    return { ...decision, governedRewrite: undefined, showGovernedTeachBlock: false };
  }
  if (!input.sessionId || !input.toolName) return { ...decision, showGovernedTeachBlock: true };
  const alreadyShown = dataset.hookEvents.some((event) =>
    event.sessionId === input.sessionId &&
    normalizeToolComparisonKey(event.toolName ?? "") === normalizeToolComparisonKey(input.toolName ?? "") &&
    event.metadata?.governedRouteTeachShown === true
  );
  if (decision.event) {
    decision.event = {
      ...decision.event,
      metadata: {
        ...(decision.event.metadata ?? {}),
        governedRouteTeachShown: !alreadyShown
      }
    };
  }
  return { ...decision, showGovernedTeachBlock: !alreadyShown };
}

/**
 * Full posture classification. Runs the quick pass first; only consults the dataset
 * when a tool might be hub-governed. Governed tools are evaluated by the hub policy
 * brain and block/needs_approval are surfaced as deny. Unknown non-native tools are
 * treated as ungoverned external/plugin calls: binding mode asks/routes through the
 * hub instead of manufacturing a trusted local allow.
 */
export function classifyHarnessPreTool(
  dataset: HubDataset,
  input: HookEvaluationInput,
  config: HarnessEnforcementConfig = defaultHarnessEnforcementConfig,
  hookOptions: HookEvaluationOptions = {}
): HarnessPreToolDecision {
  const toolName = input.toolName ?? "";
  // A command-shaped payload is not transport identity: external tools commonly use the same
  // fields as local shell primitives. Missing identity therefore fails closed before inspectors,
  // catalog lookup, or posture softening can promote untrusted input to a trusted local call.
  if (!toolName.trim()) {
    const reason =
      "Tool call has no tool name; payload fields cannot establish trusted transport identity. " +
      "Supply the original tool identity before retrying.";
    return attachQuickReceipt(input, applyEnforcementPosture({
      permission: "deny",
      category: "unclassifiable-tool",
      reason,
      persist: true,
      event: createHookRecord(input, "block", reason)
    }, config, input));
  }
  const quick = quickClassifyHarnessPreTool(toolName, input.toolInput, config, {
    surface: input.surface,
    cwd: input.cwd,
    repositoryRoot: input.repositoryRoot,
    toolPathResolutions: input.toolPathResolutions
  });
  // G173 review F1: `mcp__<namespace>__<name>` is only GENERICALLY external when the
  // scoped catalog genuinely misses it. The catalog lookup owns aliases (including the
  // generated MCP spelling) and must run before the quick external decision can become
  // terminal; otherwise advisory/yolo can downgrade a registered tool's real policy.
  const quickCatalogTool = quick.kind === "resolved" &&
    (quick.decision.category === "ungoverned-external" || quick.decision.category === "host-native-allow" ||
      (quick.decision.category === "local-allow" && isLikelyExternalConnectorCall(toolName)))
    ? resolveToolForScope(dataset, input.workspaceId, input.projectId, toolName) ??
      resolveToolForScope(dataset, input.workspaceId, input.projectId, normalizeHarnessToolName(toolName))
    : undefined;
  if (quick.kind === "resolved" && !quickCatalogTool) {
    // Host-only reads have no catalog row, but a scope-wide Cedar forbid still applies.
    // Evaluate against a call-local synthetic Tool so the normal policy path sees the
    // exact native resource without registering a route the hub cannot execute.
    if (isHostOnlyReadConnectorTool(toolName, input.surface)) {
      const canonicalName = normalizeHarnessToolName(toolName);
      const syntheticTool: ToolCatalogEntry = {
        id: `host-native:${canonicalName}`,
        workspaceId: input.workspaceId,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        scope: input.projectId ? "project" : "global",
        provider: "native",
        name: canonicalName,
        namespace: "codex_apps",
        description: "Host-only Codex Apps read for policy evaluation",
        riskLevel: "read",
        requiresApproval: false,
        inputSchema: {}
      };
      const actorRole = resolveActorAccess(dataset, input.workspaceId, input.actorId).role;
      // Same inspection facts the governed catalog path feeds Cedar (harness.ts PreToolUse):
      // without them the default inspector_block forbid never sees a raw credential.
      const inspection = inspectToolInvocation({
        dataset,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: input.surface,
        sessionId: input.sessionId,
        toolName: syntheticTool.name,
        tool: syntheticTool,
        toolInput: input.toolInput,
        inputHash: sha256(input.toolInput ?? {})
      });
      const inspectionContext = inspectionPolicyContext(inspection);
      const inspectionSafeMetadata = inspectionMetadata(inspection);
      const { policy } = evaluateScopedToolPolicy({
        dataset,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        actorRole,
        surface: input.surface,
        sessionId: input.sessionId,
        tool: syntheticTool,
        context: inspectionContext
      });
      const policyMetadata = { ...inspectionSafeMetadata, policyExplanation: policy.explanation };
      if (policy.decision === "block") {
        const reason = `${canonicalName} is blocked by policy: ${policy.reason}`;
        return attachQuickReceipt(input, applyEnforcementPosture({
          permission: "deny",
          category: "governed-block",
          reason,
          persist: true,
          event: createHookRecord(input, "block", reason, { metadata: policyMetadata })
        }, config, input));
      }
      if (policy.decision === "needs_approval") {
        const reason = `${canonicalName} requires approval by policy: ${policy.reason}`;
        return attachQuickReceipt(input, applyEnforcementPosture({
          permission: "ask",
          category: "governed-needs-approval",
          reason,
          requiredAction: "request_approval",
          persist: true,
          event: createHookRecord(input, "needs_approval", reason, { metadata: policyMetadata })
        }, config, input, { userPreferenceBound: governedDecisionIsUserBound(dataset, input, syntheticTool) }));
      }
    }
    const reflectionBlockReason = skillReflectionLaneToolBlockReason(dataset, input);
    if (reflectionBlockReason) {
      const decision = applyEnforcementPosture({
        permission: "deny",
        category: "skill-reflection-scope-block",
        reason: reflectionBlockReason,
        requiredAction: "route_tool_through_hub",
        persist: true,
        event: createHookRecord(input, "block", reflectionBlockReason)
      }, config, input);
      return attachQuickReceipt(input, decision);
    }

    // The harness-config guard resolves in the quick pass, ahead of the fleet guards, and is
    // record-only under advisory posture. The fleet guards (read-only lane, lane claims, comment
    // debt) still bind under a mode-less advisory profile, so when one of them would stop this same write and the
    // posture would soften the config guard, the fleet guard decides and the flag rides along.
    // Without this the config guard turned their deny into an allow for exactly these files.
    // An unresolved write target is softened the same way when the secret guard is off, and the
    // lane-claim guard denies an unresolved target on its own account.
    const softenedPathGuard = quick.decision.category === "harness-config-guard" ||
      quick.decision.category === "skill-write-guard" ||
      quick.decision.category === "memory-write-guard" ||
      quick.decision.category === "unresolved-write-target-guard";
    if (softenedPathGuard && config.mode !== "binding") {
      // Same order as the local-allow branch below: lane authority first, then comment debt.
      for (const classifyFleetGuard of [classifyLaneClaimWriteGuard, classifyFleetCommentDebtGuard]) {
        const fleetGuard = classifyFleetGuard(dataset, input, toolName);
        const fleetDecision = fleetGuard
          ? applyEnforcementPosture({
              ...fleetGuard,
              ...(quick.decision.harnessConfigWrite ? { harnessConfigWrite: quick.decision.harnessConfigWrite } : {})
            }, config, input)
          : undefined;
        if (fleetDecision && fleetDecision.permission !== "allow") {
          if (!fleetDecision.event && fleetDecision.persist) {
            fleetDecision.event = guardEvent(input, fleetDecision.permission, fleetDecision.reason);
          }
          return attachQuickReceipt(input, fleetDecision);
        }
      }
    }

    if (quick.decision.category === "local-allow") {
      const laneClaimDecision = classifyLaneClaimWriteGuard(dataset, input, toolName);
      if (laneClaimDecision) {
        const shellConfigWrite = classifyShellHarnessConfigWrite(toolName, input.toolInput, config, { cwd: input.cwd });
        const decision = applyEnforcementPosture({
          ...laneClaimDecision,
          ...(shellConfigWrite?.harnessConfigWrite ? { harnessConfigWrite: shellConfigWrite.harnessConfigWrite } : {})
        }, config, input);
        if (!decision.event && decision.persist) {
          decision.event = guardEvent(input, decision.permission, decision.reason);
        }
        return attachQuickReceipt(input, decision);
      }
      const nestedSpawnDecision = classifyNestedAgentSpawnAdvisory(dataset, input, toolName);
      if (nestedSpawnDecision) {
        return attachQuickReceipt(input, applyEnforcementPosture(nestedSpawnDecision, config, input));
      }
      const commentDebtDecision = classifyFleetCommentDebtGuard(dataset, input, toolName);
      if (commentDebtDecision) {
        const decision = applyEnforcementPosture(commentDebtDecision, config, input);
        if (!decision.event && decision.persist) {
          decision.event = guardEvent(input, decision.permission, decision.reason);
        }
        return attachQuickReceipt(input, decision);
      }
      // Shell half of the harness-config guard. It runs after the fleet guards above (they gate
      // write-shaped tools only, so none of them can have decided a shell call) and next to the
      // shell inspection it shares a scanner with.
      const shellConfigWrite = classifyShellHarnessConfigWrite(toolName, input.toolInput, config, { cwd: input.cwd });
      const flagged = (candidate: HarnessPreToolDecision): HarnessPreToolDecision =>
        shellConfigWrite?.harnessConfigWrite && !candidate.harnessConfigWrite
          ? { ...candidate, harnessConfigWrite: shellConfigWrite.harnessConfigWrite }
          : candidate;
      const inspected = localInspectionDecision(dataset, input, toolName, config);
      // An inspection that already DENIES keeps its own category and evidence and gains the flag.
      // Anything weaker (an ask, or no finding at all) becomes the guard's decision: the same one
      // a native write tool gets for the same file. What the inspection FOUND still belongs on the
      // record: its event metadata (destructive-shell / egress / credential signals, the
      // capability gap) and its governed rewrite ride along, so appending a config write to a
      // risky command cannot erase the risk from the audit trail.
      const inspectionDecision: HarnessPreToolDecision | undefined =
        shellConfigWrite && inspected?.permission !== "deny"
          ? {
              permission: "deny",
              category: shellConfigWrite.category,
              reason: shellConfigWrite.reason,
              requiredAction: shellConfigWrite.requiredAction,
              ...(shellConfigWrite.harnessConfigWrite ? { harnessConfigWrite: shellConfigWrite.harnessConfigWrite } : {}),
              ...(inspected?.governedRewrite ? { governedRewrite: inspected.governedRewrite } : {}),
              persist: true,
              ...(inspected?.event?.metadata
                ? { event: createHookRecord(input, "block", shellConfigWrite.reason, { metadata: inspected.event.metadata }) }
                : {})
            }
          : inspected ? flagged(inspected) : undefined;
      if (inspectionDecision) {
        const decision = applyEnforcementPosture(inspectionDecision, config, input);
        if (!decision.event && decision.persist) {
          decision.event = guardEvent(input, decision.permission, decision.reason);
        }
        return attachQuickReceipt(input, attachExactGovernedRewriteEvidence(decision));
      }
    }

    const quickDecision = quick.decision.category === "ungoverned-external"
      ? (() => {
          const catalogTool =
            resolveToolForScope(dataset, input.workspaceId, input.projectId, toolName) ??
            resolveToolForScope(dataset, input.workspaceId, input.projectId, normalizeHarnessToolName(toolName));
          const alternative = resolveExternalMcpRewrite(dataset, input, toolName, catalogTool?.name);
          const denyByRewrite = config.externalMcpPosture === "deny-rewrite" && Boolean(alternative.rewrite);
          return {
            ...quick.decision,
            permission: denyByRewrite ? "deny" as const : quick.decision.permission,
            reason: alternative.rewrite?.tool === "hub_search_external_memory"
              ? `${toolName} uses direct mem0 recall. Call hub_search_external_memory with the scoped query instead.`
              : alternative.rewrite?.tool === "hub_record_memory_offload_candidate"
              ? `${toolName} bypasses the governed memory route. Use ${alternative.rewrite.tool} instead.`
              : alternative.unavailableReason
              ? (/^mcp__codex_app(?:s)?__/i.test(toolName) || /^mcp__(?:mem0|plugin_mem0_mem0)__/i.test(toolName) ||
                  alternative.unavailableReason.includes("hub_search_external_memory")
                ? alternative.unavailableReason
                : `${quick.decision.reason} ${alternative.unavailableReason}`)
              : denyByRewrite
                ? `${quick.decision.reason} Approve the governed action, not the bypass.`
                : quick.decision.reason,
            governedRewrite: alternative.rewrite
          };
        })()
      : quick.decision;
    const decision = applyGovernedTeachFrequency(
      dataset,
      input,
      applyEnforcementPosture(quickDecision, config, input)
    );
    if (!decision.event && decision.persist) {
      decision.event = guardEvent(input, decision.permission, decision.reason);
    }
    return attachQuickReceipt(input, attachExactGovernedRewriteEvidence(decision));
  }

  const tool =
    quickCatalogTool ??
    resolveToolForScope(dataset, input.workspaceId, input.projectId, toolName) ??
    resolveToolForScope(dataset, input.workspaceId, input.projectId, normalizeHarnessToolName(toolName));

  // Governing a registered alias by its catalog policy (F1) decides the CALL, but the agent
  // still reached the tool directly. Resolve the alternative the same way as PostToolUse:
  // mem0 reads use scoped search; other catalog aliases use hub_invoke_tool.
  const aliasGovernedRewrite = tool && toolName && tool.name !== toolName
    ? resolveExternalMcpRewrite(dataset, input, toolName, tool.name).rewrite
    : undefined;

  const reflectionBlockReason = skillReflectionLaneToolBlockReason(dataset, input, tool);
  if (reflectionBlockReason) {
    const decision = applyEnforcementPosture({
      permission: "deny",
      category: "skill-reflection-scope-block",
      reason: reflectionBlockReason,
      requiredAction: "route_tool_through_hub",
      persist: true,
      event: createHookRecord(input, "block", reflectionBlockReason)
    }, config, input);
    return attachQuickReceipt(input, decision);
  }

  if (!tool) {
    const spawnShaped = normalizeKey(toolName).endsWith("spawn_agent");
    const decision = applyGovernedTeachFrequency(
      dataset,
      input,
      applyEnforcementPosture({
        permission: "ask",
        category: "ungoverned-external",
        reason:
          `${toolName || "tool"} is not a recognized agent-native or hub-catalog tool in this scope. ` +
          (spawnShaped
            ? "Use hub fleet launch for an agent spawn that this runtime does not recognize."
            : "Route it through the hub or register it before trusting it as local."),
        requiredAction: "route_tool_through_hub",
        ...(spawnShaped ? {} : { governedRewrite: governedRewriteForToolCall(toolName, input.toolInput) }),
        persist: true
      }, config, input)
    );
    if (!decision.event && decision.persist) {
      decision.event = guardEvent(input, decision.permission, decision.reason);
    }
    return attachQuickReceipt(input, decision);
  }

  const evaluation = evaluateHookEvent(dataset, { ...input, eventName: "PreToolUse", toolName: tool.name }, hookOptions);
  if (evaluation.decision === "block") {
    // A hard governed block (forbid / access denial) binds under any posture.
    return attachQuickReceipt(input, attachExactGovernedRewriteEvidence(applyEnforcementPosture({
      permission: "deny",
      category: "governed-block",
      reason: withActiveMode(evaluation.reason, config),
      persist: true,
      evaluation,
      event: evaluation.event
    }, config, input)));
  }
  if (evaluation.decision === "needs_approval") {
    // The soft approval gate binds only when a user trust preset is what gated it; the
    // hub-default riskLevel->requiresApproval gate downgrades to advisory.
    const userPreferenceBound = governedDecisionIsUserBound(dataset, input, tool);
    return attachQuickReceipt(input, attachExactGovernedRewriteEvidence(applyEnforcementPosture({
      permission: "deny",
      category: "governed-needs-approval",
      ...(aliasGovernedRewrite ? { governedRewrite: aliasGovernedRewrite } : {}),
      reason: withActiveMode(`${evaluation.reason} Request approval through the hub, then retry.`, config),
      requiredAction: "request_approval",
      // P2.B5: the exact recovery, machine-readable — surfaces that collapse ask -> block
      // (Codex) render this so the agent can recover without guessing the protocol.
      recovery: {
        action: "request_approval",
        toolName: tool.name,
        risk: tool.riskLevel,
        command: `hub invoke-tool --tool ${tool.name} --input '<json>' --json`,
        resumeHandle: "<resumeHandle>",
        resumeCommand: "hub invocation-resume --handle <resumeHandle> --json",
        retryCommand: `hub invoke-tool --tool ${tool.name} --input '<json>' --approvalId <approvalId> --json`
      },
      persist: true,
      evaluation,
      event: evaluation.event
    }, config, input, { userPreferenceBound })));
  }
  return attachExactGovernedRewriteEvidence({
    permission: "allow",
    category: "governed-allow",
    reason: evaluation.reason,
    ...(aliasGovernedRewrite ? { governedRewrite: aliasGovernedRewrite } : {}),
    persist: true,
    evaluation,
    event: evaluation.event
  });
}

export {
  GOVERNED_REWRITE_RENDER_BUDGET,
  renderClaudeCodePreTool,
  renderClaudeCodeStop,
  renderCodexPermissionRequest,
  renderCodexPreTool,
  renderGovernedRewriteLine,
  renderHarnessContext,
  renderHermesPreTool,
  renderPreToolOutput
} from "./harness-hook-output.js";
export type { HarnessHookOutput } from "./harness-hook-output.js";
