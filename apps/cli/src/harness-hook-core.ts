import { assertActiveHubTokenEnrollment } from "./hub-token-auth.js";
// Oclif-free harness hook decision core. Lifted verbatim out of the `Hub` oclif
// command class (index.ts) so the slim `hub-hook` entrypoint can resolve a governed
// hook decision WITHOUT importing the ~9k-line command graph + every unrelated
// subsystem an unrelated command pulls. The full `hub` CLI and the slim bin both
// call these same functions, so the governed decision (policy / approval /
// enforcement / fail-open / fail-closed) is byte-identical across both paths — the
// parity test (apps/cli/test/hook-parity.test.ts) is the load-bearing invariant.
//
// Design constraints: no oclif, no `this`, the runtime store comes in by parameter
// (no module singleton) so it unit-tests in-process with a fresh dataset and runs
// under the slim bin's own store. hydrate/flush operate on the passed store.
import { randomUUID } from "node:crypto";
import { appendFileSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, writeSync } from "node:fs";
import { homedir } from "node:os";

import { dirname, join, resolve, sep } from "node:path";
import * as nodePath from "node:path";
import {
  applyEnforcementPosture,
  activeYoloForInvocation,
  agentIdentityInScope,
  assertCurrentHubTokenActor,
  assertHubTokenBinding,
  aggregateSkillForgeObservations,
  benchTraceCaptureEnabled,
  classifyHarnessPreTool,
  CLOSEOUT_ENFORCEMENT_BLOCKED,
  CLOSEOUT_ENFORCEMENT_METADATA_KEY,
  createEmptyDataset,
  createHookExecutionContext,
  createReceipt,
  copyContextDeliverySource,
  hookReceiptProvenance,
  createBufferingBenchTraceCollector,
  evaluateHookEvent,
  finalizeSkillHintDeliveryOnHookEvaluation,
  extractToolFilePaths,
  effectiveModeEnforcement,
  findHarnessProfile,
  getHubTokenSecret,
  harnessEnforcementConfig,
  harnessUnreachableDecision,
  hashSecret,
  HUB_INVOKE_TOOL_INPUT_FIELD,
  hubTokenAuthIsRequired,
  isFailurePostToolEvent,
  loadMirrorSnapshot,
  listToolsForScope,
  MirrorSnapshotStore,
  mirrorSnapshotContractHash,
  MIRROR_CARRY_FORWARD_FACETS,
  MIRROR_PROJECTION_VERSION,
  parseEnforcementMode,
  planHookEvaluation,
  persistHookEvaluationOnHostStore,
  persistMirrorSnapshot,
  quickClassifyHarnessPreTool,
  readMirrorSnapshotStaleFacets,
  readSessionCloseoutOverlayOnStore,
  readSessionCloseoutSignalsOnStore,
  redactAgentVisibleText,
  renderClaudeCodeStop,
  renderCodexPermissionRequest,
  renderHarnessContext,
  renderPreToolOutput,
  resolveActorForSurface,
  resolveActorAccess,
  resolveToolForScope,
  remoteSkillHintEmbeddingEnabled,
  resolveCloseoutBlockDecision,
  resolveSessionlessSkillOutcomes,
  resolveSessionStartInjectionMaxTokens,
  resolveSkillAdvertisementMode,
  resolveSkillHintArmRequest,
  resolveSessionStartHubAdoptionWindowAuthorityCounts,
  resolveSkillHintPlan,
  resolveTestingStage,
  testingStageActivityForSession,
  resolveWorkspaceTuning,
  contextReadHydrationOptions,
  contextReadRequirementsForCliCommand,
  enforceContextReadRequirements,
  resolveContextReadTuning,
  sha256,
  skillHintAnnArmEnabled,
  stampSkillHintPlanTelemetryOnHookEvaluation,
  storedSessionIntentFromValue,
  validateSkillOutcomes,
  verifyHubToken
} from "@serai/core/hook";
import { assertHarnessEnforcementMode, assertSurface, goalIdFromFlag, parseMaybeJson, sessionIntentFromFlag } from "./harness-hook-validators.js";
import { probeCodexHookTrust } from "./codex-hook-trust.js";
import type {
  AgentSurface,
  BenchTraceCollector,
  HarnessHookOutput,
  HarnessPreToolDecision,
  HookEvaluation,
  HookExecutionContext,
  HookEvaluationInput,
  HookEvaluationOptions,
  HookEventName,
  HubDataset,
  HubTuning,
  SkillHintAnnCacheEntry,
  HubStoreHydrationFacetName,
  HubStore,
  HostSkillReflectionHandler,
  RiskLevel,
  SessionCloseoutOverlay,
  SessionCloseoutSignals,
  SkillForgeObservation,
  ToolCallReceipt,
  ToolCatalogEntry,
  BenchTraceTuningProvenance
} from "@serai/core/hook";
import { actorFlagWasProvided, applyProjectBindingDefault, commandExemptFromRepoUnbound, projectBindingFromCwd, projectFlagWasProvided, repoBindingIsUnbound, resolveAgentToken, resolveRepoBinding, resolveSeraiCacheDir, shouldIgnoreBindingInDemoMode, surfaceFlagWasProvided, workspaceFlagWasProvided, type RepoUnboundScope } from "./agent-config.js";
import { unresolvedAgentTokenMessage } from "./agent-token-diagnostic.js";
import { describeObservedRuntime, detectInvokingSurface, resolveEffectiveSurface, type EffectiveSurfaceResolution } from "./surface-detect.js";
import { harnessRefreshSections } from "./harness-sections.js";
import { armedHookDeadlineRemainingMs, HOOK_EVENT_BUDGETS, hookBudgetEventForCommand, recordLifecycleHydrationFailure, type HookBudgetEvent } from "./hook-budgets.js";
import { ensureSyncDaemon, shouldEnsureSessionSyncDaemon, takeUnsupervisedOutboxNote } from "./sync-daemon-ensure.js";
import {
  buildHarnessContextInjection,
  buildHarnessContextInjectionResult,
  stampHarnessEvidenceDelivery,
  harnessEventByCommand,
  harnessNudgeReportsAutoUpdateIncomplete,
  harnessTelemetry,
  isLocalSurfaceTokenCommand,
  parseHarnessHookPayload,
  persistedPrewarmSkillsFromHookMetadata,
  readHarnessStdin,
  renderSessionStartSkillsState,
  shouldFoldTestingStageBriefing,
  type HarnessHookPayload
} from "./harness-hook.js";
import { datasetWithTrustworthyMirrorApprovals, mirrorApprovalsReadAt } from "./harness-staleness.js";
import { enqueueFailureSearchSignatureBestEffort, resolveHookMem0FailureSearchConfig } from "./failure-search-queue.js";
import { collectTranscriptSkillLoads } from "./transcript-skills.js";
import { hubCliBundleExternalRuntimeError, runningFromHubCliBundle } from "./bundle-info.js";
import { resolveSessionId } from "./session-attribution.js";
import { countTokens, generateProxyToolSpecs } from "@serai/core/hook";
import {
  maybeAutoInvoke,
  renderAutoInvokeEnvelope,
  type AutoInvokeEnvelope,
  type AutoInvokeExecutor
} from "./harness-auto-invoke.js";
import {
  HERMES_CURATOR_TRANSITION_TOOL,
  decideHermesCuratorTransition
} from "./hermes-curator-governance.js";
import {
  findHarnessCatalogSnapshotTool,
  formatHarnessCatalogSnapshotAge,
  readHarnessCatalogSnapshot,
  writeHarnessCatalogSnapshot,
  type HarnessCatalogSnapshotRead,
  type HarnessCatalogSnapshotTool
} from "./harness-catalog-snapshot.js";

// Keep the slim hook bundle independent of the full @serai/core barrel. The typed core error
// carries this stable code across package/bundle boundaries where instanceof is not reliable.
function isSessionCloseoutEvidenceUnavailable(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && error.code === "session_closeout_evidence_corrupt";
}

export const SESSION_START_PROXY_ADVERTISEMENT_MAX_TOKENS = 300;
const SESSION_START_PROXY_ADVERTISEMENT_MAX_TOOLS = 8;

export function buildSessionStartProxyAdvertisement(
  store: Pick<HookStore, "snapshot">,
  scope: { workspaceId: string; projectId?: string; actorId: string; surface: AgentSurface }
): string {
  try {
    const specs = generateProxyToolSpecs(store.snapshot(), scope)
      .slice(0, SESSION_START_PROXY_ADVERTISEMENT_MAX_TOOLS);
    if (!specs.length) return "";
    const passthroughCalls = specs
      .filter((spec) => spec.connectionRef && spec.providerToolName)
      .map((spec) => `call: hub_invoke_tool({connectionRef:${JSON.stringify(spec.connectionRef)},providerToolName:${JSON.stringify(spec.providerToolName)},${HUB_INVOKE_TOOL_INPUT_FIELD}:{...}})`);
    if (!passthroughCalls.length) return "";
    while (passthroughCalls.length) {
      const advertisement = passthroughCalls.join("\n");
      if (countTokens(advertisement, "mixed") <= SESSION_START_PROXY_ADVERTISEMENT_MAX_TOKENS) {
        return advertisement;
      }
      passthroughCalls.pop();
    }
    return "";
  } catch {
    return "";
  }
}

/** The runtime store, passed by parameter so the core never reaches a module singleton. */
export type HookStore = RuntimeStoreExtras;

const HOOK_EXECUTION_CONTEXT = Symbol("serai.hookExecutionContext");
type HarnessHookOutputWithContext = HarnessHookOutput & {
  [HOOK_EXECUTION_CONTEXT]?: HookExecutionContext;
};

function attachHookExecutionContext(
  out: HarnessHookOutput,
  context: HookExecutionContext | undefined
): HarnessHookOutputWithContext {
  if (!context) return out;
  // Renderers may return the shared EMPTY_OUTPUT singleton. Decorate an invocation-private copy so
  // one fire cannot freeze or redefine hidden state on another invocation.
  const ownedOut = { ...out } as HarnessHookOutputWithContext;
  Object.defineProperty(ownedOut, HOOK_EXECUTION_CONTEXT, {
    value: context,
    enumerable: false,
    configurable: false,
    writable: false
  });
  return ownedOut;
}

export function hookExecutionContextFromOutput(out: HarnessHookOutput): HookExecutionContext | undefined {
  return (out as HarnessHookOutputWithContext)[HOOK_EXECUTION_CONTEXT];
}

export type RuntimeStoreExtras = HubStore & {
  // Loose on options/return so the core runtime store's richer contract (routing-v2 dual
  // refresh signature; perf-storage-v2 FlushOutcome) stays assignable — hooks only ever call
  // these with { sections } and ignore flush results.
  refresh?: (
    input?: { workspaceId?: string; projectId?: string; runId?: string; sinceSequence?: number },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    options?: any
  ) => Promise<unknown>;
  // Promise<unknown>, not Promise<void>: the Supabase store's flush returns FlushOutcome, and
  // Promise generics don't get the void-return assignability special case. Hook callers only await.
  flush?: () => Promise<unknown>;
  resolveRuntimeId?: (value: string | undefined) => string | undefined;
  syncFromDisk?: () => void;
  /** Snapshot header time carried by the local mirror store that seeded this hook. */
  mirrorSyncedAt?: string;
  /** Facets the most recent refresh degraded instead of failing (`SupabaseHubStore` sets it). */
  lastHydrationDegrade?: { facets?: readonly string[] };
};

/** Observed principal loss is an admission refusal, never a yolo availability fallback. */
class HookPrincipalAdmissionError extends Error {
  constructor(cause: unknown) {
    super(safeHarnessErrorMessage(cause), { cause });
    this.name = "HookPrincipalAdmissionError";
  }
}

/** Resolved authentication scope for a hook (or any CLI command). */
export interface HookScope {
  workspaceId: string;
  projectId?: string;
  actorId?: string;
  /** Canonical root of the bound repository that authorized this hook scope. */
  repositoryRoot?: string;
  auth?: { sub?: string };
  /** Internal admission proof, captured from verified JWT claims and resolved scope, never input. */
  assertCurrentPrincipal?: (snapshot: HubDataset) => void;
  /** Present agent token could not be verified because this hook has no authoritative backend. */
  identityUnverified?: boolean;
  /** Non-blocking identity warning when a hook proceeds without verified enrollment. */
  warning?: string;
  hydrated?: boolean;
  /** A scope hydrate rejected with a transient backend-unavailability error. */
  hydrateFailedHard?: boolean;
  repoUnbound?: RepoUnboundScope;
  identityUnbound?: {
    code: "identity_unbound";
    surface: AgentSurface;
    reason: "no-actor" | "ambiguous";
    candidates: string[];
    hint: string;
  };
}

interface HarnessPreToolCtx {
  surface: AgentSurface;
  workspaceId: string;
  projectId?: string;
  actorId: string;
  repositoryRoot?: string;
  flags: Record<string, unknown>;
  payload: HarnessHookPayload;
  /** True when scope resolution already hydrated this event's facets. */
  hydrated?: boolean;
  /** True when scope resolution already proved the backend unavailable. */
  hydrateFailedHard?: boolean;
  /** Recheck the admitted principal if a retry supplies newer identity rows. */
  assertCurrentPrincipal?: HookScope["assertCurrentPrincipal"];
  /** Unverified hook identity keeps risky quick-classified calls on the binding floor. */
  identityUnboundSafetyFloor?: boolean;
  /** Credential-less local recorders must persist the attempt promised by the identity warning. */
  identityUnverified?: boolean;
  /** Explicit cache root; omitted by in-process tests so they never touch the real repo cache. */
  catalogSnapshotCacheDir?: string;
  autoInvokeExecutor?: AutoInvokeExecutor;
  /** PermissionRequest reuses policy fields but must not perform advisory retrieval. */
  evaluationMode?: "full" | "decision-only";
}

interface HarnessLifecycleCtx extends HarnessPreToolCtx {
  eventName: HookEventName;
  /** Codex SessionEnd is the genuine thread closeout; trusted Codex Stop is only a turn boundary. */
  genuineSessionEnd?: boolean;
  /**
   * Test/host seam for the semantic hint arm's query embedding, mirroring `autoInvokeExecutor`.
   * Injecting it bypasses the remote-provider env gate so the ARM ITSELF can be driven end to end
   * over the real hook path. Production callers never pass it — the arm stays dormant unless a
   * remote provider is configured (G0).
   */
  skillHintEmbedQuery?: (text: string) => Promise<SkillHintAnnCacheEntry | undefined>;
}

const CODEX_TURN_BOUNDARY_LIFECYCLE = "turn.boundary";
const CODEX_SESSION_CLOSEOUT_LIFECYCLE = "session.closeout";
const CODEX_STOP_FALLBACK_CLOSEOUT_METADATA_KEY = "codexStopFallbackCloseout";

function deterministicLifecycleEventId(seed: string): string {
  const hash = sha256(seed);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-${((Number.parseInt(hash[16] ?? "0", 16) & 0x3) | 0x8).toString(16)}${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export function codexSessionCloseoutEventId(input: {
  workspaceId: string;
  projectId?: string;
  actorId: string;
  sessionId?: string;
  surface: AgentSurface;
}): string {
  return deterministicLifecycleEventId(`codex-session-closeout:${sha256({
    workspaceId: input.workspaceId,
    projectId: input.projectId ?? null,
    actorId: input.actorId,
    sessionId: input.sessionId ?? null,
    surface: input.surface
  })}`);
}

/** A verdict an explicit Codex closeout declared: a no-skill reason, or a closeout-unavailable code. */
export type CodexDeclaredCloseoutVerdict =
  | { kind: "no-skill"; reason: string }
  | { kind: "unavailable"; code: string };

/** Hook-event metadata key carrying the digest of the verdict a Codex closeout declared. */
export const CODEX_DECLARED_CLOSEOUT_VERDICT_METADATA_KEY = "declaredCloseoutVerdict";

export function codexDeclaredCloseoutVerdictDigest(verdict: CodexDeclaredCloseoutVerdict): string {
  return sha256(verdict.kind === "no-skill" ? `no-skill:${verdict.reason}` : `unavailable:${verdict.code}`);
}

/** The declared verdict a persisted closeout recorded, as a digest; undefined when it declared none. */
function recordedCodexCloseoutVerdictDigest(event: HubDataset["hookEvents"][number]): string | undefined {
  const stamped = event.metadata?.[CODEX_DECLARED_CLOSEOUT_VERDICT_METADATA_KEY];
  if (typeof stamped === "string") return stamped;
  // A closeout persisted before the stamp existed: fall back to the verdict it recorded.
  const closeout = event.metadata?.skillForgeCloseout;
  if (!closeout || typeof closeout !== "object" || Array.isArray(closeout)) return undefined;
  const record = closeout as Record<string, unknown>;
  const unavailable = record.closeoutUnavailable;
  if (unavailable && typeof unavailable === "object" && !Array.isArray(unavailable)) {
    const code = (unavailable as Record<string, unknown>).reasonCode;
    if (typeof code === "string") return codexDeclaredCloseoutVerdictDigest({ kind: "unavailable", code });
  }
  return typeof record.noSkillReason === "string"
    ? codexDeclaredCloseoutVerdictDigest({ kind: "no-skill", reason: record.noSkillReason })
    : undefined;
}

/**
 * The event id an explicit Codex closeout is recorded under — and so the id a retry of the SAME turn
 * resolves to. The session's first closeout holds the session slot. A later turn that declares a
 * verdict other than the one that slot recorded gets its own deterministic checkpoint, derived from
 * the verdict alone, so every retry of that turn lands on that turn's own checkpoint: a completed
 * turn replays under its own id, and a partial one resumes and writes its missing rows and event.
 * A declared verdict equal to the slot's own is the slot again. Undefined: no session slot.
 */
export function codexVerdictCloseoutEventId(input: {
  workspaceId: string;
  projectId?: string;
  actorId: string;
  sessionId?: string;
  surface: AgentSurface;
  sessionCloseoutEventId?: string;
  priorCloseout?: HubDataset["hookEvents"][number];
  verdict?: CodexDeclaredCloseoutVerdict;
}): string | undefined {
  if (!input.sessionCloseoutEventId || !input.priorCloseout || !input.verdict || !input.sessionId) {
    return input.sessionCloseoutEventId;
  }
  if (recordedCodexCloseoutVerdictDigest(input.priorCloseout) === codexDeclaredCloseoutVerdictDigest(input.verdict)) {
    return input.sessionCloseoutEventId;
  }
  const verdictSeed = input.verdict.kind === "no-skill"
    ? sha256(input.verdict.reason)
    : sha256(`unavailable:${input.verdict.code}`);
  return codexSessionCloseoutEventId({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    sessionId: `${input.sessionId}:verdict:${verdictSeed}`,
    surface: input.surface
  });
}

/**
 * Whether Codex will actually deliver the SessionEnd closeout on this host.
 *
 * Codex trusts hooks per event: a newly wired `SessionEnd` carries no `[hooks.state]` record until
 * the operator restarts Codex and runs `/hooks`, and until then Codex leaves it inert. Because CD-7
 * demotes the per-turn `Stop` to a turn boundary, believing SessionEnd fires when it does not turns
 * "one closeout per turn" into "no closeout at all". So the demotion is gated on this, and Stop
 * falls back to its pre-CD-7 full closeout whenever the answer is anything but a clear yes.
 *
 * `SERAI_CODEX_SESSION_END_TRUSTED` is the explicit override for hosts where trust cannot be read
 * from config.toml but the hook demonstrably runs — notably headless fleet lanes, which spawn with
 * `--dangerously-bypass-hook-trust`. Set it to "1" to assert delivery, "0" to assert the opposite.
 *
 * Fails SAFE (returns false) on any unreadable state: a missing config, an unmappable event, or a
 * throw. False costs a provisional Stop closeout that a later SessionEnd can collapse; true costs
 * the session its only closeout.
 */
function codexSessionEndDeliversCloseout(env: NodeJS.ProcessEnv = process.env): boolean {
  const override = env.SERAI_CODEX_SESSION_END_TRUSTED?.trim();
  if (override === "1") return true;
  if (override === "0") return false;
  try {
    return probeCodexHookTrust(homedir(), "SessionEnd").trust === "trusted";
  } catch {
    return false;
  }
}

function codexStopFallbackCoversSessionEnd(
  events: HubDataset["hookEvents"],
  input: {
    workspaceId: string;
    projectId?: string;
    actorId: string;
    sessionId: string;
    turnId?: string;
  }
): boolean {
  const scoped = events.filter((event) =>
    event.workspaceId === input.workspaceId &&
    event.projectId === input.projectId &&
    event.actorId === input.actorId &&
    event.surface === "codex" &&
    event.sessionId === input.sessionId
  );
  const isFallback = (event: HubDataset["hookEvents"][number]) =>
    event.eventName === "Stop" &&
    event.metadata?.[CODEX_STOP_FALLBACK_CLOSEOUT_METADATA_KEY] === true;
  if (input.turnId) {
    return scoped.some((event) => isFallback(event) && event.metadata?.turnId === input.turnId);
  }

  // Older Codex payloads can omit turn_id. In that case collapse only when the newest hook event
  // is unambiguously the provisional fallback. Any later lifecycle/tool activity keeps the
  // genuine SessionEnd eligible, favoring one redundant closeout over dropping the final one.
  const newestCreatedAt = scoped.reduce<string | undefined>(
    (latest, event) => !latest || event.createdAt > latest ? event.createdAt : latest,
    undefined
  );
  if (!newestCreatedAt) return false;
  const newest = scoped.filter((event) => event.createdAt === newestCreatedAt);
  return newest.length === 1 && isFallback(newest[0]!);
}

function lifecycleRefreshSections(input: {
  eventName: HookEventName;
  surface: AgentSurface;
  genuineSessionEnd?: boolean;
  harness?: boolean;
}): HubStoreHydrationFacetName[] | undefined {
  if (
    input.surface === "codex" &&
    input.eventName === "Stop" &&
    input.genuineSessionEnd !== true &&
    input.harness === true &&
    codexSessionEndDeliversCloseout()
  ) {
    // A per-turn Codex Stop needs only identity, the receipt ledger, and hook history. In
    // particular it must not hydrate skills/goals/memory/worklog/execution just to mark a turn.
    return ["kernel", "receipts", "host"];
  }
  return harnessRefreshSections(input.eventName);
}

export interface FleetHookScope {
  sessionId?: string;
  runId?: string;
  taskId?: string;
}

/**
 * Resolve advisory lane context without treating it as identity or authority. An explicit native
 * payload is closest to the event and therefore wins; the fleet spawn environment is the fallback.
 */
export function lifecycleLaneRole(
  payload: HarnessHookPayload,
  env: NodeJS.ProcessEnv
): string | undefined {
  return stringFlag(payload.laneRole) ?? stringFlag(env.SERAI_LANE_ROLE);
}

function stringFlag(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * Claude owns its native hook session id, while a detached fleet lane owns the
 * Serai session/run/task scope exported in its trusted spawn environment. Only
 * fleet hooks invert the normal payload-first precedence.
 */
export function fleetHookScope(
  payload: HarnessHookPayload,
  flags: Record<string, unknown>,
  env: NodeJS.ProcessEnv
): FleetHookScope {
  const fleet = Boolean(env.SERAI_FLEET_MANIFEST);
  return {
    sessionId: fleet
      ? stringFlag(flags.session) ?? stringFlag(env.SERAI_SESSION_ID) ?? stringFlag(payload.sessionId)
      : stringFlag(payload.sessionId) ?? stringFlag(flags.session),
    runId: fleet
      ? stringFlag(flags.runId) ?? stringFlag(env.SERAI_RUN_ID) ?? stringFlag(payload.runId)
      : stringFlag(payload.runId) ?? stringFlag(flags.runId),
    taskId: fleet
      ? stringFlag(flags.taskId) ?? stringFlag(env.SERAI_TASK_ID) ?? stringFlag(payload.delegationTaskId)
      : stringFlag(payload.delegationTaskId) ?? stringFlag(flags.taskId)
  };
}

export function fleetNativeSessionMetadata(
  payload: HarnessHookPayload,
  scope: FleetHookScope,
  env: NodeJS.ProcessEnv
): { nativeSessionId: string } | undefined {
  if (!env.SERAI_FLEET_MANIFEST) return undefined;
  const nativeSessionId = stringFlag(payload.sessionId);
  if (!nativeSessionId || nativeSessionId === scope.sessionId) return undefined;
  return { nativeSessionId };
}

function attachFleetNativeSessionMetadata(
  artifacts: {
    evaluation?: HookEvaluation;
    event?: HookEvaluation["event"];
    receipt?: ToolCallReceipt;
  },
  payload: HarnessHookPayload,
  scope: FleetHookScope,
  env: NodeJS.ProcessEnv
): void {
  const metadata = fleetNativeSessionMetadata(payload, scope, env);
  if (!metadata) return;
  const event = artifacts.evaluation?.event ?? artifacts.event;
  const receipt = artifacts.evaluation?.receipt ?? artifacts.receipt;
  if (event) event.metadata = {
    ...(event.metadata ?? {}),
    ...metadata
  };
  if (receipt) {
    receipt.metadata = {
      ...(receipt.metadata ?? {}),
      ...metadata
    };
  }
}

// --- Store-relative hydrate/flush (the singleton wrappers, parameterized) ---------

/**
 * Whether a hook event's hydrate may be cut short by the armed hook deadline. Only fail-open events
 * qualify: for them a refresh that gives up early lands on the same advisory degradation the
 * deadline would have rendered. Everything else keeps the unbounded read and lets the deadline
 * answer. For the binding gates (PreToolUse, PermissionRequest) that answer is the internal-error
 * ask/deny, which is at least as strict as the outage classifier a failed hydrate falls back to,
 * so a slow store must never be turned into a failed hydrate that the outage path may answer with
 * an allow. For SessionStart it is the bootstrap-incomplete line that tells the agent to bootstrap.
 */
export function hookHydrationDeadline(event: string | undefined): "bounded" | "unbounded" {
  if (!event || !Object.prototype.hasOwnProperty.call(HOOK_EVENT_BUDGETS, event)) return "unbounded";
  return HOOK_EVENT_BUDGETS[event as keyof typeof HOOK_EVENT_BUDGETS].onTimeout === "fail-open" ? "bounded" : "unbounded";
}

/** Leave enough of the hook deadline to render and persist its controlled degradation. */
export const HOOK_HYDRATION_DEADLINE_MARGIN_MS = 500;
/** Node timers above this signed 32-bit ceiling wrap to an effectively immediate timeout. */
export const HOOK_HYDRATION_MAX_BUDGET_MS = 2_147_483_647;
/**
 * How old this process's own kernel read may be for a fail-open hook's diet refresh to reuse it.
 * The diet refresh starts right after the identity checks that follow the kernel read, so the
 * real age is the time those checks take; the bound only has to cover that.
 */
export const HOOK_KERNEL_REUSE_MAX_AGE_MS = 2_000;

/**
 * Option for the refresh that follows a scoped hook's kernel-first refresh. A hosted store reads
 * the kernel tables on every refresh, so dropping `kernel` from the sections did not stop the
 * second refresh reading all eight of them again (#212). Fail-open hooks ask the store to reuse
 * the read it committed moments ago; the store honours that only for its own complete kernel read
 * of the same scope. The binding gates (PreToolUse, PermissionRequest) and SessionStart do not
 * ask: their decision keeps every read it had.
 */
export function hookKernelReuseOption(
  event: string | undefined,
  kernelHydrated: boolean
): { reuseKernelWithinMs?: number } {
  return kernelHydrated && hookHydrationDeadline(event) === "bounded"
    ? { reuseKernelWithinMs: HOOK_KERNEL_REUSE_MAX_AGE_MS }
    : {};
}

/**
 * `sections` scopes the refresh to the named store facets. Partial refresh is
 * non-destructive: unselected facets keep whatever rows they already hold. Fresh context
 * reads catch local primaries up from disk; resident in-memory stores need no I/O.
 */
async function hydrate(
  store: HookStore,
  input: { workspaceId?: string; projectId?: string },
  options?: {
    sections?: HubStoreHydrationFacetName[];
    degradeOnError?: boolean;
    requiredSections?: HubStoreHydrationFacetName[];
    reuseKernelWithinMs?: number;
    forceFresh?: boolean;
  },
  hookDeadline: "bounded" | "unbounded" = "unbounded"
): Promise<void> {
  if (!store.refresh) {
    if (options?.forceFresh) store.syncFromDisk?.();
    return;
  }
  const remainingMs = hookDeadline === "bounded" ? armedHookDeadlineRemainingMs() : undefined;
  if (remainingMs === undefined) {
    await store.refresh(input, options);
    return;
  }
  const hydrationBudgetMs = Math.min(
    HOOK_HYDRATION_MAX_BUDGET_MS,
    Math.floor(remainingMs - HOOK_HYDRATION_DEADLINE_MARGIN_MS)
  );
  if (hydrationBudgetMs < 1) throw new Error("hook hydration deadline exhausted");
  await store.refresh(input, { ...options, hydrationBudgetMs });
}

async function flush(store: HookStore): Promise<void> {
  if (store.flush) await store.flush();
}

// --- Runtime-id normalization (demo-id aliasing; passthrough in production) --------

export function resolveRuntimeId(store: HookStore, value: unknown): unknown {
  return typeof value === "string" ? (store.resolveRuntimeId?.(value) ?? value) : value;
}

function resolveAmbientCorrelationId(
  store: HookStore,
  explicit: unknown,
  ambient: string | undefined
): unknown {
  if (typeof explicit === "string") {
    const normalized = explicit.trim();
    if (normalized) return resolveRuntimeId(store, normalized);
  } else if (explicit !== undefined && explicit !== null) {
    return resolveRuntimeId(store, explicit);
  }
  return resolveRuntimeId(store, ambient?.trim() || undefined);
}

export function normalizeRuntimeFlags(
  store: HookStore,
  flags: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env
): Record<string, unknown> {
  return {
    ...flags,
    workspace: resolveRuntimeId(store, flags.workspace),
    project: resolveRuntimeId(store, flags.project),
    actor: resolveRuntimeId(store, flags.actor),
    session: resolveRuntimeId(store, resolveSessionId(flags.session, env)),
    resourceId: resolveRuntimeId(store, flags.resourceId),
    documentId: resolveRuntimeId(store, flags.documentId),
    runId: resolveAmbientCorrelationId(store, flags.runId, env.SERAI_RUN_ID),
    scheduleId: resolveRuntimeId(store, flags.scheduleId),
    taskId: resolveAmbientCorrelationId(store, flags.taskId, env.SERAI_TASK_ID),
    contextSource: resolveRuntimeId(store, flags.contextSource),
    contextSnapshotId: resolveRuntimeId(store, flags.contextSnapshotId),
    parentRevision: resolveRuntimeId(store, flags.parentRevision),
    payloadRef: resolveRuntimeId(store, flags.payloadRef),
    triggerId: resolveRuntimeId(store, flags.triggerId),
    checkpointId: resolveRuntimeId(store, flags.checkpointId),
    memberId: resolveRuntimeId(store, flags.memberId),
    targetActor: resolveRuntimeId(store, flags.targetActor),
    policyDecisionEventId: resolveRuntimeId(store, flags.policyDecisionEventId),
    hookEventId: resolveRuntimeId(store, flags.hookEventId),
    warRoomEventId: resolveRuntimeId(store, flags.warRoomEventId),
    catalogEntryId: resolveRuntimeId(store, flags.catalogEntryId),
    installId: resolveRuntimeId(store, flags.installId),
    bindingId: resolveRuntimeId(store, flags.bindingId),
    acpSessionId: resolveRuntimeId(store, flags.acpSessionId)
  };
}
function establishedHookSessionSurface(
  dataset: Pick<HubDataset, "hookEvents">,
  sessionId: string | undefined
): AgentSurface | undefined {
  if (!sessionId) return undefined;
  const sessionEvents = dataset.hookEvents.filter((event) => event.sessionId === sessionId);
  if (sessionEvents.length === 0) return undefined;

  // SessionStart is the host's identity boundary. Prefer it when present so one already-drifted
  // later event cannot make the session ambiguous forever; otherwise accept only unanimous history.
  const sessionStarts = new Set(
    sessionEvents.filter((event) => event.eventName === "SessionStart").map((event) => event.surface)
  );
  if (sessionStarts.size === 1) return [...sessionStarts][0];
  const observed = new Set(sessionEvents.map((event) => event.surface));
  return observed.size === 1 ? [...observed][0] : undefined;
}

function resolveHookSurfaceFlags(
  command: string,
  flags: Record<string, unknown>,
  establishedSessionSurface?: AgentSurface
): { flags: Record<string, unknown>; provenance?: EffectiveSurfaceResolution } {
  if (command !== "hook-start" && establishedSessionSurface === undefined) return { flags };
  const requestedSurface = assertSurface(String(flags.surface ?? "claude-code"));
  const provenance = resolveEffectiveSurface({
    requestedSurface,
    surfaceFlagProvided: surfaceFlagWasProvided(),
    strictSurface: flags.strictSurface === true,
    // Keep --forceSurface wired as a compatibility alias for older hook configs. The resolver now
    // treats hook-owned --surface as authoritative even without the alias, while still recording
    // contradictory ambient runtime markers for audit.
    forceSurface: flags.forceSurface === true,
    hookSurface: true,
    establishedSessionSurface,
    env: process.env
  });
  if (provenance.corrected && provenance.strict) {
    throw new Error(
      [
        "Surface mismatch",
        `This session is running on ${describeObservedRuntime(provenance)}, but ${command} requested ${provenance.requestedSurface}.`,
        "Correction was disabled by --strictSurface."
      ].join("\n")
    );
  }
  return {
    flags: {
      ...flags,
      surface: provenance.effectiveSurface,
      surfaceProvenance: provenance
    },
    provenance
  };
}

function attachSurfaceProvenance(evaluation: HookEvaluation, provenance: EffectiveSurfaceResolution | undefined, actorId: string, actorSurface?: AgentSurface): HookEvaluation {
  if (!provenance) return evaluation;
  const sessionProvenance = {
    observedMedium: provenance.observedMedium,
    observedMedia: provenance.observedMedia,
    requestedSurface: provenance.requestedSurface,
    effectiveSurface: provenance.effectiveSurface,
    policySurface: provenance.effectiveSurface,
    actorId,
    actorSurface,
    surfaceSource: provenance.surfaceSource,
    requestedSurfaceSource: provenance.requestedSurfaceSource,
    corrected: provenance.corrected,
    ...(provenance.warning ? { warning: provenance.warning } : {})
  };
  evaluation.event.metadata = {
    ...(evaluation.event.metadata ?? {}),
    sessionProvenance
  };
  if (evaluation.receipt) {
    evaluation.receipt.metadata = {
      ...(evaluation.receipt.metadata ?? {}),
      sessionProvenance
    };
  }
  return evaluation;
}


const MAX_TOOL_PATH_SYMLINK_HOPS = 40;
// A resolution error denies the write (`unresolved-write-target-guard`, and the lane-claim
// guard), so this ceiling MUST stay above the component count of any path the host could
// execute: below it the bound would refuse a write the filesystem accepts. 65,536 components
// is already longer than the supported hosts' executable path-length ceilings; it bounds
// adversarial expansion without refusing a valid `././.../alias` spelling.
const MAX_TOOL_PATH_RESOLUTION_STEPS = 65_536;

interface ToolPathResolutionState {
  steps: number;
  symlinkHops: number;
  visitedSymlinkStates: Set<string>;
}

/**
 * The path grammar and filesystem reads the resolver walks with. Production always uses the
 * host's own (`nodeToolPathHost`); the parameter exists so the Windows grammar (`path.win32`
 * over a described filesystem) can be exercised on any host.
 */
interface ToolPathHost {
  path: Pick<typeof nodePath, "sep" | "isAbsolute" | "resolve" | "parse" | "dirname" | "join" | "normalize">;
  lstatSync: (path: string) => { isSymbolicLink(): boolean };
  realpathSync: (path: string) => string;
  readlinkSync: (path: string) => string;
}

const nodeToolPathHost: ToolPathHost = { path: nodePath, lstatSync, realpathSync, readlinkSync };

/**
 * Windows grammar only. Some spellings name a different object than their text suggests, and the
 * write guards classify a target by its name, so such a tool path has no resolution a guard could
 * trust. It is reported as unresolvable (the caller turns the throw into the `error` result) rather
 * than walked literally:
 *   - a device namespace prefix (`\\?\`, `\\.\`, `\??\`), which bypasses Win32 name rules entirely;
 *   - a colon anywhere past the drive position: an alternate data stream of the file before it;
 *   - a segment ending in a dot or a space, which Win32 strips: `secrets.env.` is `secrets.env`,
 *     and `.. ` or `...` are not the names they look like. Exact `.` and `..` are ordinary steps.
 *   - a segment that is a reserved DOS device name (`NUL`, `CON`, `PRN`, `AUX`, `COM1`-`COM9`,
 *     `LPT1`-`LPT9`, `CONIN$`, `CONOUT$`), in any case, alone or followed by an extension: Win32
 *     opens the device, not a file of that name in the directory the text names.
 * Only the tool path's own text is checked. A link target is read back from the filesystem, which
 * stores what the link really points at.
 */
// Kept in step with the lane-claim reader's own copy (`fleet-lanes/claims.ts` in core), which is
// not on the hook subpath's pinned surface; `hook-core.test.ts` holds the two to one table of names.
const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]|conin\$|conout\$)(?: *\..*)?$/i;

function assertWindowsToolPathIsLiteral(originalPath: string): void {
  if (/^[\\/]{2}[?.](?:[\\/]|$)/.test(originalPath) || /^[\\/]\?\?(?:[\\/]|$)/.test(originalPath)) {
    throw new Error("windows-path-not-literal:device-namespace");
  }
  const pastDrive = /^[A-Za-z]:/.test(originalPath) ? originalPath.slice(2) : originalPath;
  if (pastDrive.includes(":")) throw new Error("windows-path-not-literal:colon-past-drive");
  for (const segment of pastDrive.split(/[\\/]/)) {
    if (segment === "." || segment === "..") continue;
    if (/[. ]$/.test(segment)) throw new Error("windows-path-not-literal:trailing-dot-or-space");
    if (WINDOWS_DEVICE_NAME.test(segment)) throw new Error("windows-path-not-literal:reserved-device-name");
  }
}

/**
 * Resolve the filesystem identity of a write target even when its final destination does
 * not exist yet. `realpathSync` cannot see a dangling leaf, while `existsSync` reports it
 * as absent. Walk the raw path components in filesystem order so each symlink is expanded
 * before a following `..` is applied; lexically normalizing the whole input first would turn
 * `link/../file` into the wrong target whenever `link` points outside its lexical parent.
 *
 * That is the POSIX rule, where the filesystem itself applies `..`. Under the Windows grammar
 * the `..` of the tool path is applied to the text first, because that is what Win32 does, and
 * only then are the remaining components walked through their links.
 *
 * A component boundary is whatever the host filesystem treats as one. POSIX has a single
 * separator. Windows accepts `/` and `\` interchangeably, in the tool path and in a link
 * target alike, so there both are boundaries: `claimed/generated.ts`, `claimed\generated.ts`
 * and a mix of the two are the same walk and resolve to the same target.
 */
function resolveToolPathThroughSymlinks(
  originalPath: string,
  cwd: string,
  state: ToolPathResolutionState,
  host: ToolPathHost
): string {
  const { sep, isAbsolute, resolve, parse, dirname, join } = host.path;
  const windowsGrammar = sep === "\\";
  const pathSegments = (value: string): string[] =>
    (windowsGrammar ? value.split(/[\\/]/) : value.split(sep)).filter((segment) => segment.length > 0);
  // Windows spells one root several ways (`C:/`, `C:\`); the walk starts from the canonical one.
  const rootOf = (value: string): string => windowsGrammar ? host.path.normalize(parse(value).root) : parse(value).root;
  // Windows only: a rooted path with no drive (`\\notes`, `/notes`) is on the drive, or share, of
  // whatever it is read against: the working directory for a tool path, the link's own location
  // for a link target. It is never the hook process's own current drive.
  const startOf = (value: string, readAgainst: string): string => {
    const root = parse(value).root;
    return windowsGrammar && (root === "\\" || root === "/") ? rootOf(readAgainst) : rootOf(value);
  };
  if (windowsGrammar) assertWindowsToolPathIsLiteral(originalPath);
  const absoluteCwd = resolve(cwd);
  let current: string;
  let pending: string[];
  if (isAbsolute(originalPath)) {
    current = startOf(originalPath, absoluteCwd);
    pending = pathSegments(originalPath.slice(parse(originalPath).root.length));
  } else {
    // Windows only: `C:generated.ts` is relative to a drive, not to the working directory's
    // path text. It continues from the working directory when that is on the named drive and
    // from the drive's root otherwise; it is never a file literally named `C:generated.ts`.
    const drive = windowsGrammar ? parse(originalPath).root : "";
    const cwdRoot = parse(absoluteCwd).root;
    const onCwdDrive = drive === "" || cwdRoot.slice(0, drive.length).toLowerCase() === drive.toLowerCase();
    current = onCwdDrive ? rootOf(absoluteCwd) : host.path.normalize(`${drive}\\`);
    pending = [
      ...(onCwdDrive ? pathSegments(absoluteCwd.slice(cwdRoot.length)) : []),
      ...pathSegments(originalPath.slice(drive.length))
    ];
  }

  if (windowsGrammar) {
    // Win32 removes `.` and `..` from the path text before the filesystem sees a single
    // component, and every writer inherits that (Node's fs resolves the path lexically before it
    // opens it): `alias\..\x` is written to the alias's lexical sibling `x`, not to the parent
    // of the alias's target. Resolving it the POSIX way would name a file nobody writes. A `..`
    // stored inside a link target is different: the filesystem applies it to the link's real
    // location, which the walk below still does.
    const collapsed: string[] = [];
    for (const segment of pending) {
      if (segment === ".") continue;
      if (segment === "..") collapsed.pop();
      else collapsed.push(segment);
    }
    pending = collapsed;
  }

  while (pending.length > 0) {
    state.steps += 1;
    if (state.steps > MAX_TOOL_PATH_RESOLUTION_STEPS) {
      throw new Error(`path-resolution-step-limit:${MAX_TOOL_PATH_RESOLUTION_STEPS}`);
    }

    const segment = pending.shift()!;
    if (segment === ".") continue;
    if (segment === "..") {
      current = dirname(current);
      continue;
    }

    const candidate = join(current, segment);
    // A component that is simply not there (the file a write is about to create, or the parents
    // the tool will create for it) is not a failure: the rest of the path is taken as spelled.
    // Every other failure (no search permission, an I/O error, a name the host rejects) leaves
    // the target unknown and is reported, and an unresolved target denies the write.
    const isMissing = (error: unknown): boolean => {
      const code = error && typeof error === "object" && "code" in error
        ? String((error as { code?: unknown }).code ?? "")
        : "";
      return code === "ENOENT" || code === "ENOTDIR";
    };
    let stat: { isSymbolicLink(): boolean };
    try {
      stat = host.lstatSync(candidate);
    } catch (error) {
      if (!isMissing(error)) throw error;
      current = candidate;
      continue;
    }

    if (!stat.isSymbolicLink()) {
      try {
        current = host.realpathSync(candidate);
      } catch (error) {
        // The component was there for lstat and gone for realpath (an editor replacing the file,
        // a build removing its output). It is missing now, exactly like one that never existed.
        if (!isMissing(error)) throw error;
        current = candidate;
      }
      continue;
    }

    const visitKey = `${candidate}\0${pending.join("\0")}`;
    if (state.visitedSymlinkStates.has(visitKey)) {
      throw new Error(`symlink-cycle:${candidate}`);
    }
    if (state.symlinkHops >= MAX_TOOL_PATH_SYMLINK_HOPS) {
      throw new Error(`symlink-hop-limit:${MAX_TOOL_PATH_SYMLINK_HOPS}`);
    }
    state.visitedSymlinkStates.add(visitKey);
    state.symlinkHops += 1;

    let linkTarget: string;
    try {
      linkTarget = host.readlinkSync(candidate);
    } catch (error) {
      if (!isMissing(error)) throw error;
      current = candidate;
      continue;
    }
    if (isAbsolute(linkTarget)) {
      current = startOf(linkTarget, current);
      pending.unshift(...pathSegments(linkTarget.slice(parse(linkTarget).root.length)));
    } else {
      pending.unshift(...pathSegments(linkTarget));
    }
  }

  return current;
}

/** `host` is a test seam for the path grammar; every production caller omits it. */
export function resolveToolPathResolutions(
  toolInput: unknown,
  cwd?: string,
  host: ToolPathHost = nodeToolPathHost
): Array<{ originalPath: string; resolvedPath?: string; error?: string }> | undefined {
  if (!cwd) return undefined;
  const filePaths = extractToolFilePaths(toolInput);
  if (filePaths.length === 0) return undefined;
  return filePaths.map((originalPath) => {
    try {
      return {
        originalPath,
        resolvedPath: resolveToolPathThroughSymlinks(originalPath, cwd, {
          steps: 0,
          symlinkHops: 0,
          visitedSymlinkStates: new Set<string>()
        }, host)
      };
    } catch (err) {
      return { originalPath, error: err instanceof Error ? err.message : "path-resolution-failed" };
    }
  });
}

// --- mem0 host search (failure-postool semantic anti-pattern leg) -----------------

// These helpers were extracted to ./mem0-host.ts (the single source) so the
// harness hook core and the sync daemon share one copy. Imported for local use
// (evaluateHookWithExternalAntiPatterns below uses fetchMem0SearchHits +
// resolveMem0HostCredential) and re-exported to preserve the historical export
// surface without keeping a divergent duplicate.
import { fetchMem0SearchHits, parseMem0SearchHits, resolveMem0HostCredential } from "./mem0-host.js";

export { fetchMem0SearchHits, parseMem0SearchHits, resolveMem0HostCredential };

type Mem0CoreModule = {
  resolveMem0Connection: (
    dataset: HubDataset,
    workspaceId: string,
    projectId: string | undefined,
    actorId: string
  ) => { credentialRef?: string } | undefined;
};

type Mem0LiveSearchModule = {
  evaluateHookEventWithMem0FailureSearch: (input: {
    dataset: HubDataset;
    hookInput: HookEvaluationInput;
    connection?: unknown;
    credentialAvailable?: boolean;
    enabled?: boolean;
    options?: { benchTrace?: BenchTraceCollector };
    fetchHits: (request: { url: string; body?: Record<string, unknown> }) => Promise<unknown[]>;
  }) => Promise<HookEvaluation>;
};

async function loadMem0CoreModule(): Promise<Mem0CoreModule> {
  const moduleUrl = new URL(
    import.meta.url.includes("/dist/")
      ? "../../../packages/core/dist/mem0.js"
      : "../../../packages/core/src/mem0.ts",
    import.meta.url
  ).href;
  try {
    return await import(moduleUrl) as Mem0CoreModule;
  } catch (error) {
    if (runningFromHubCliBundle()) {
      throw hubCliBundleExternalRuntimeError("mem0 core", moduleUrl, error);
    }
    throw error;
  }
}

async function loadMem0LiveSearchModule(): Promise<Mem0LiveSearchModule> {
  const moduleUrl = new URL(
    import.meta.url.includes("/dist/")
      ? "../../../packages/core/dist/mem0-live-search.js"
      : "../../../packages/core/src/mem0-live-search.ts",
    import.meta.url
  ).href;
  try {
    return await import(moduleUrl) as Mem0LiveSearchModule;
  } catch (error) {
    if (runningFromHubCliBundle()) {
      throw hubCliBundleExternalRuntimeError("mem0 live search", moduleUrl, error);
    }
    throw error;
  }
}

// --- Bench trace + hook evaluation ------------------------------------------------

// Bench-trace host wiring (hub-bench B2): SERAI_BENCH_TRACE=1 turns capture on.
// undefined (not a noop collector) when off, so instrumented call sites pay nothing.
export function newBenchTraceCollector(provenance: BenchTraceTuningProvenance): BenchTraceCollector | undefined {
  if (!benchTraceCaptureEnabled()) return undefined;
  return createBufferingBenchTraceCollector({
    codeVersion: process.env.SERAI_COMMIT ?? "dev",
    tuningProvenance: provenance
  });
}

// Capture must never break the operation: drain + append, swallow store errors.
export async function persistBenchTraces(store: HookStore, collector: BenchTraceCollector | undefined): Promise<void> {
  if (!collector?.enabled) return;
  const records = collector.drain();
  if (!records.length) return;
  try {
    await store.appendBenchTraces(records);
  } catch {
    // Observability exhaust is best-effort by design.
  }
}

// D6: failure-shaped hook events use local lexical precedents synchronously. The
// old remote mem0 semantic lookup remains available only behind an explicit debug
// flag; normal hooks enqueue a sanitized failure signature for the sync daemon.
//
// Known boundary (deliberate, not an oversight): this is the CLI's real PostToolUse path and it
// passes no `enforcementConfig`. An unpaired PostToolUse therefore re-classifies its capability
// gap against the profile-derived config and reports the honest `host-command.runtime`
// disjunction ("runtime disabled or secure config unavailable") even on a host that has the
// runtime on and profiles loaded — a less precise label, never a wrong permission decision.
// Threading it would widen this signature, the duplicate in index.ts, and the injected callback
// type in handlers/session.ts, so it is scoped as separate work. The MCP host
// (apps/mcp-server/src/tools/context.ts) already threads its resolved config.
export async function evaluateHookWithExternalAntiPatterns(
  store: HookStore,
  input: Parameters<typeof evaluateHookEvent>[1],
  collector?: BenchTraceCollector,
  // W0.3 fix 1: this signature had no options param at all, which is precisely why the semantic
  // skill-hint arm was wired on the hook-event VERB path and dead on the INSTALLED hook path
  // (0/314 UserPromptSubmit fires on claude-code). Mirrors the index.ts twin exactly.
  hookOptions: Omit<HookEvaluationOptions, "benchTrace"> = {}
): Promise<ReturnType<typeof evaluateHookEvent>> {
  let dataset = store.snapshot();
  if (input.eventName === "UserPromptSubmit" && store.capabilities.backendKind === "mirror") {
    const expectedScope = { workspaceId: input.workspaceId, projectId: input.projectId };
    const adoptedStore = store as HookStore & Partial<Pick<MirrorSnapshotStore, "adoptedMirrorApprovals">>;
    const adopted = typeof adoptedStore.adoptedMirrorApprovals === "function"
      ? adoptedStore.adoptedMirrorApprovals(expectedScope)
      : undefined;
    const mirrorDir = adopted ? undefined : resolveSeraiCacheDir();
    const snapshot = mirrorDir
      ? loadMirrorSnapshot(mirrorDir, { expectedScope })
      : undefined;
    const approvals = adopted ?? (snapshot ? {
      approvals: snapshot.dataset.approvals,
      syncedAt: mirrorApprovalsReadAt(snapshot.syncedAt, snapshot.staleFacets)
    } : undefined);
    // Pair the actionable approval rows with their facet timestamp from the exact same
    // atomic local snapshot (a carried facet predates the publication header). Preserve every
    // other in-process facet, perform no live read, and fail presentation-safe when unavailable.
    dataset = datasetWithTrustworthyMirrorApprovals(
      approvals ? { ...dataset, approvals: approvals.approvals } : dataset,
      approvals?.syncedAt
    );
  }
  const options: HookEvaluationOptions = { ...hookOptions, ...(collector ? { benchTrace: collector } : {}) };
  const failureSearchConfig = resolveHookMem0FailureSearchConfig();
  if (!isFailurePostToolEvent(input)
    || failureSearchConfig.mode !== "remote-debug"
    || failureSearchConfig.remoteSearchTimeoutMs === undefined) {
    return evaluateHookEvent(dataset, input, options);
  }
  const { resolveMem0Connection } = await loadMem0CoreModule();
  const { evaluateHookEventWithMem0FailureSearch } = await loadMem0LiveSearchModule();
  const connection = resolveMem0Connection(dataset, input.workspaceId, input.projectId, input.actorId);
  const credential = resolveMem0HostCredential(connection?.credentialRef, process.env, input.workspaceId);
  return evaluateHookEventWithMem0FailureSearch({
    dataset,
    hookInput: input,
    connection,
    credentialAvailable: Boolean(credential),
    enabled: process.env.SERAI_NO_EXTERNAL_MEMORY?.trim() === "1" ? false : undefined,
    options,
    fetchHits: async (request) => fetchMem0SearchHits({
      url: request.url,
      body: request.body,
      credential: credential ?? "",
      timeoutMs: failureSearchConfig.remoteSearchTimeoutMs
    })
  });
}

// --- Authentication + scope -------------------------------------------------------

// Mirror the dispatch path's transient classifier without importing the delegation
// handler (and its fleet/command graph) into this deliberately slim hook core.
const IDENTITY_TRANSIENT_ERROR_PATTERN =
  /store_hydration_failed|resolve failed|timeout|timed out|fetch failed|socket hang up|econnreset|econnrefused|etimedout|enetunreach|enotfound|temporarily unavailable|service unavailable|\bunavailable\b|too many connections|connection terminated|\b50[234]\b/i;
const IDENTITY_RESOLVE_RETRY_DELAY_MS = 25;

function safeHarnessErrorMessage(error: unknown, fallback = "internal failure"): string {
  if (typeof error === "string") return redactAgentVisibleText(error);
  if (error && typeof error === "object") {
    const descriptor = Object.getOwnPropertyDescriptor(error, "message");
    if (descriptor && "value" in descriptor && typeof descriptor.value === "string") {
      return redactAgentVisibleText(descriptor.value);
    }
  }
  return fallback;
}

function isTransientStoreAvailabilityError(error: unknown): boolean {
  const message = safeHarnessErrorMessage(error, "");
  return message.length > 0 && IDENTITY_TRANSIENT_ERROR_PATTERN.test(message);
}

function transientIdentityWarning(error: unknown): string {
  return (
    `agent token enrollment resolve failed on a transient store error: ${safeHarnessErrorMessage(error)}. ` +
    "The agent token IS present — retry shortly; do not rotate credentials. Proceeding with identity unverified."
  );
}

async function authenticateRequest(
  store: HookStore,
  command: string,
  flags: Record<string, unknown>,
  workspaceId: string,
  projectId: string | undefined,
  actorId: string | undefined,
  homeDir: string
) {
  if (command === "hub-token") return undefined;

  // 1) Hub JWT path (explicit --hubToken / SERAI_HUB_TOKEN).
  const hubToken = flags.hubToken ? String(flags.hubToken) : process.env.SERAI_HUB_TOKEN;
  const secret = getHubTokenSecret();
  const required = hubTokenAuthIsRequired();

  if (hubToken) {
    if (!secret) {
      throw new Error("Cannot verify hub token because SERAI_HUB_TOKEN_SECRET or SUPABASE_JWT_SECRET is not configured.");
    }
    const claims = verifyHubToken(hubToken, secret);
    // Project authority is resolved and repository conflicts are rejected before
    // credential selection, so every credential path authenticates the same scope.
    const effectiveProjectId = flags.global ? undefined : projectId;
    if (claims.project_id && effectiveProjectId && effectiveProjectId !== claims.project_id) {
      throw new Error(`Hub token project mismatch: token is bound to ${claims.project_id}, but repository/CLI scope resolves ${effectiveProjectId}.`);
    }
    if (claims.project_id && flags.global === true) {
      throw new Error(`--global conflicts with hub token project ${claims.project_id}. Use a workspace-scoped hub token for global commands.`);
    }
    const boundProjectId = flags.global ? undefined : effectiveProjectId ?? claims.project_id;
    assertHubTokenBinding(claims, { workspaceId, projectId: boundProjectId, actorId });
      await assertActiveHubTokenEnrollment(store, claims, boundProjectId);
    const actor = store.snapshot().actors.find((item) => item.workspaceId === workspaceId && item.id === actorId);
    if (actor && actor.ownerId !== claims.sub) {
      throw new Error(`Hub token user does not own actor ${actorId}.`);
    }
    return claims;
  }

  // 2) Agent token path — env first, then the per-surface token file
  //    (`agent.<surface>.json`). Resolving by the calling surface is what keeps
  //    Codex and Claude Code on the same machine from colliding on one identity.
  //    The EXPLICIT `--surface` (always passed by harness hooks) strictly selects
  //    a surface. Without the flag, an env-detected harness surface (CLAUDECODE=1
  //    → claude-code) is PREFERRED but falls back to machine-level so generic
  //    commands like `doctor`/`status` still work on a box connected under a
  //    different surface. The flag's "codex" default never selects a surface.
  //    We never THROW on a bad token: a stale file must not brick read-only
  //    commands.
  const explicitSurface = surfaceFlagWasProvided() && typeof flags.surface === "string" ? flags.surface : undefined;
  const detectedSurface = explicitSurface ?? detectInvokingSurface();
  const agentToken = explicitSurface
    ? resolveAgentToken(homeDir, explicitSurface)
    : detectedSurface
      ? resolveAgentToken(homeDir, detectedSurface) ?? resolveAgentToken(homeDir)
      : resolveAgentToken(homeDir);
  if (agentToken) {
    let lastTransientError: unknown;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const resolved = await store.resolveAgentEnrollment(hashSecret(agentToken));
        if (resolved) {
          return {
            sub: resolved.ownerId,
            workspaceId: resolved.workspaceId,
            actorId: resolved.agentId,
            source: "agent-token" as const,
            enrollmentStatus: resolved.status,
            enrollmentId: resolved.enrollmentId
          };
        }
        // A successful null resolve is enrollment-not-found, not a store failure.
        lastTransientError = undefined;
        break;
      } catch (error) {
        if (!isTransientStoreAvailabilityError(error)) {
          lastTransientError = undefined;
          break;
        }
        lastTransientError = error;
        if (attempt === 0) {
          await new Promise((resolve) => setTimeout(resolve, IDENTITY_RESOLVE_RETRY_DELAY_MS));
        }
      }
    }
    if (lastTransientError !== undefined) {
      const warning = transientIdentityWarning(lastTransientError);
      if (required) throw new Error(warning.replace(" Proceeding with identity unverified.", ""));
      if (harnessEventByCommand[command]) {
        return { source: "agent-token-unverified" as const, warning };
      }
    }
  }

  if (required) {
    // Mirror of the dispatch-path bypass (dogfood F6): a present surface token authenticates the
    // local closeout/observation verbs on the mirror backend without a hub JWT. The wired Stop hook
    // runs `hub hook-stop --harness`, so this --harness path is the one that fires on session end.
    if (isLocalSurfaceTokenCommand(command) && store.capabilities.backendKind === "mirror" && agentToken) {
      return undefined;
    }
    // A deliberately local recorder has no authoritative enrollment row. Hooks must still
    // classify and persist the attempt instead of returning an unaudited internal-error. The
    // caller marks this identity unverified and applies the binding safety floor; non-hook CLI
    // commands keep the hard failure and its existing environment diagnosis.
    if (agentToken && store.capabilities.backendKind !== "supabase") {
      const warning =
        "A durable agent token is present, but this process has no hub backend credentials " +
        `(runtime backend: ${store.capabilities.backendKind}; SUPABASE_* env not loaded — common in a detached worktree whose .env was never sourced). ` +
        "This is not a missing or invalid token: load the repo .env (e.g. --env-file-if-exists=<repo>/.env) or export SERAI_HUB_TOKEN, then retry.";
      if (harnessEventByCommand[command]) {
        return {
          source: "agent-token-unverified" as const,
          warning: `${warning} Continuing this hook with identity unverified and the binding safety floor so the attempt is recorded.`
        };
      }
      throw new Error(warning);
    }
    if (agentToken) {
      throw new Error(unresolvedAgentTokenMessage({ agentToken, homeDir, detectedSurface, command }));
    }
    throw new Error("Hub token is required. Pass --hubToken or set SERAI_HUB_TOKEN.");
  }
  return undefined;
}

/**
 * An in-memory store outside demo mode: this process was started with no store configured at all
 * (typically a client that did not inherit the shell's store env). Every scope lookup then fails,
 * so a failed binding lookup says nothing about the binding. Shared by the hook and the CLI.
 */
export function hasNoConfiguredStore(store: { capabilities?: { backendKind?: string } }, env: NodeJS.ProcessEnv = process.env): boolean {
  return store.capabilities?.backendKind === "in-memory" && env.SERAI_RUNTIME_MODE !== "demo";
}

export async function resolveAuthenticatedScope(
  store: HookStore,
  command: string,
  flags: Record<string, unknown>,
  // Harness hooks scope the agent-token hydrate to the event's facet diet and
  // degrade (hydrated: false) instead of throwing when the hub is unreachable,
  // so an outage lands on the designed hub-unreachable decision path rather
  // than the internal-error fallback. Human commands omit this and keep the
  // full hydrate + hard failure.
  hydration?: { sections?: HubStoreHydrationFacetName[]; bestEffort?: boolean; degradeOnError?: boolean; requiredSections?: HubStoreHydrationFacetName[]; forceFresh?: boolean; onAdmittedScope?: (scope: HookScope) => void }
): Promise<HookScope> {
  let workspaceId = String(flags.workspace);
  let projectId = flags.global ? undefined : flags.project ? String(flags.project) : undefined;
  // No hardcoded actor default (P0.R1): omitting --actor leaves the identity
  // unresolved so it can be derived from --surface below, rather than silently
  // attributing the session to agent_codex.
  let actorId = flags.actor ? String(flags.actor) : undefined;
  const authHome = flags.homeDir ? String(flags.homeDir) : homedir();
  const cwd = flags.projectRoot ? String(flags.projectRoot) : process.cwd();
  const ambientBinding = resolveRepoBinding(cwd, authHome);
  let repositoryRoot: string | undefined;
  if (ambientBinding.state === "bound") {
    try {
      repositoryRoot = realpathSync(ambientBinding.root);
    } catch {
      // A missing canonical root cannot authorize repository-local fake fixtures.
    }
  }
  const inactiveBinding = commandExemptFromRepoUnbound(command)
    ? undefined
    : ambientBinding.state === "bypassed"
      ? ambientBinding
      : repoBindingIsUnbound(flags, cwd, authHome);
  if (inactiveBinding) {
    return {
      workspaceId,
      projectId,
      actorId,
      hydrated: false,
      repoUnbound: {
        code: "repo_unbound",
        reason: inactiveBinding.reason,
        root: inactiveBinding.root,
        tokenPresent: inactiveBinding.tokenPresent,
        insideGitRepo: inactiveBinding.insideGitRepo,
        hint: "This directory isn't a Serai project. Run `hub connect` to govern it, or `hub connect --never` to silence Serai here."
      }
    };
  }
  const discoveredRepoBinding = flags.global === true ? undefined : projectBindingFromCwd(cwd);
  const repoBinding = discoveredRepoBinding && !shouldIgnoreBindingInDemoMode(discoveredRepoBinding)
    ? discoveredRepoBinding
    : undefined;
  const rebindsRepository = command === "connect" || command === "init";
  const authoritativeRepoBinding = rebindsRepository ? undefined : repoBinding;
  if (authoritativeRepoBinding) {
    if (
      workspaceFlagWasProvided() &&
      authoritativeRepoBinding.workspace &&
      workspaceId !== authoritativeRepoBinding.workspace
    ) {
      throw new Error(
        `--workspace ${workspaceId} conflicts with repo binding workspace ${authoritativeRepoBinding.workspace}. ` +
        "Repository-local config is authoritative; re-run `hub connect` to change it."
      );
    }
    if (projectFlagWasProvided() && projectId !== authoritativeRepoBinding.project) {
      throw new Error(
        `--project ${projectId ?? "(global)"} conflicts with repo binding project ${authoritativeRepoBinding.project}. ` +
        "Repository-local config is authoritative; re-run `hub connect` to change it."
      );
    }
    workspaceId = authoritativeRepoBinding.workspace ?? workspaceId;
    projectId = authoritativeRepoBinding.project;
  }
  const validatedProjectId = flags.global
    ? undefined
    : authoritativeRepoBinding?.project ?? (projectFlagWasProvided() ? projectId : undefined);
  let hydrated = false;
  const auth = await authenticateRequest(store, command, flags, workspaceId, validatedProjectId, actorId, authHome);
  if (auth && typeof auth === "object" && "source" in auth && auth.source === "agent-token") {
    if (workspaceFlagWasProvided() && workspaceId !== auth.workspaceId) {
      throw new Error(`--workspace ${workspaceId} conflicts with resolved agent token workspace ${auth.workspaceId}.`);
    }
    if (authoritativeRepoBinding?.workspace && authoritativeRepoBinding.workspace !== auth.workspaceId) {
      throw new Error(
        `Repo binding workspace ${authoritativeRepoBinding.workspace} conflicts with authenticated workspace ${auth.workspaceId}. ` +
        "The durable agent token authenticates identity only; re-run `hub connect` for this repo with the correct workspace."
      );
    }
    if (actorFlagWasProvided() && actorId !== auth.actorId) {
      process.stderr.write(
        `${redactAgentVisibleText(`[serai] --actor ${actorId} does not match the resolved agent token actor ${auth.actorId}; using the token-resolved actor ${auth.actorId}. Drop --actor (or re-run "hub connect") to silence this.`)}\n`
      );
    }
    workspaceId = auth.workspaceId;
    projectId = flags.global ? undefined : authoritativeRepoBinding?.project ?? validatedProjectId;
    actorId = auth.actorId;

    if (authoritativeRepoBinding && store.scopeExists) {
      const bindingAlive = await store.scopeExists({ workspaceId, projectId: authoritativeRepoBinding.project });
      if (!bindingAlive) {
        // An in-memory store outside demo mode means this process was started with no store
        // configured at all (typically a GUI-launched client that did not inherit the shell's
        // store env). The lookup then fails for every binding, so "stale" is the wrong
        // diagnosis and `hub connect` the wrong remedy. The refusal itself is unchanged.
        if (hasNoConfiguredStore(store)) {
          throw new Error(
            `Repo binding project ${authoritativeRepoBinding.project} cannot be verified in workspace ${workspaceId}: ` +
            "no durable store is configured in this process (runtime backend: in-memory; SERAI_STORE_PATH, SERAI_STORE_MODE and SUPABASE_* are unset here), " +
            "so the binding is not known to be stale. Refusing to fall back to the agent token's historical project; " +
            "start the client from an environment that carries the store configuration. Re-running `hub connect` does not fix an unset store."
          );
        }
        throw new Error(
          `Repo binding project ${authoritativeRepoBinding.project} is stale or unavailable in workspace ${workspaceId}. ` +
          "Refusing to fall back to the agent token's historical project; re-run `hub connect` for this repo."
        );
      }
    }

  } else if (auth && typeof auth === "object" && "workspace_id" in auth) {
    const projectClaim = "project_id" in auth && typeof auth.project_id === "string" ? auth.project_id : undefined;
    const actorClaim = "actor_id" in auth && typeof auth.actor_id === "string" && auth.actor_id ? auth.actor_id : undefined;
    if (!flags.global) projectId = validatedProjectId ?? projectClaim ?? projectId;
    if (!actorId && actorClaim) actorId = actorClaim;
  }

  // Keep verified credential provenance even if the first kernel read leaves an empty actor
  // window. A later successful hook retry must check the identity it actually observes. An
  // identity that stays unresolved keeps the existing advisory path; once observed, losing
  // that row is also a binding failure. Neither flags nor cached context can supply this proof.
  const principalBinding = { workspaceId, projectId, actorId };
  let principalActorObserved = false;
  const assertCurrentPrincipal = auth && typeof auth === "object" && "workspace_id" in auth && auth.actor_id
    ? (snapshot: HubDataset) => {
        if (!principalActorObserved && !snapshot.actors.some((actor) => actor.id === principalBinding.actorId)) return;
        principalActorObserved = true;
        try {
          assertCurrentHubTokenActor(auth, principalBinding,
            resolveActorAccess(snapshot, principalBinding.workspaceId, principalBinding.actorId), "repo-binding");
        } catch (error) {
          throw new HookPrincipalAdmissionError(error);
        }
      }
    : auth && typeof auth === "object" && "source" in auth && auth.source === "agent-token"
      ? (() => {
          // This identity came from resolveAgentEnrollment(tokenHash), never from flags or the
          // token file's cached actor. Keep the verified owner/enrollment and recheck current
          // kernel admission on every later fallback, just as the JWT path does.
          const enrolled = auth;
          let enrollmentObserved = false;
          return (snapshot: HubDataset) => {
            try {
              const access = resolveActorAccess(snapshot, principalBinding.workspaceId, principalBinding.actorId);
              if (!access.actor || !agentIdentityInScope(access.actor, principalBinding) || access.actor.workspaceId !== enrolled.workspaceId || access.actor.ownerId !== enrolled.sub || !access.role) {
                throw new Error("Authenticated agent no longer has its admitted workspace identity and active seat.");
              }
              const enrollment = snapshot.agentEnrollments.find((item) => item.id === enrolled.enrollmentId);
              if (enrollment) {
                enrollmentObserved = true;
                if (enrollment.agentId !== principalBinding.actorId || enrollment.status === "revoked") {
                  throw new Error("Authenticated agent enrollment is no longer active for this actor.");
                }
              } else if (enrollmentObserved) {
                throw new Error("Authenticated agent enrollment disappeared from the current identity snapshot.");
              }
            } catch (error) {
              throw new HookPrincipalAdmissionError(error);
            }
          };
        })()
      : undefined;

  // Identity is the first hydrated facet for every scoped hook. A roleless or
  // cross-owner actor must fail before project/global context, policy, or receipts.
  let kernelHydrated = false;
  let hydrateFailedHard = false;
  try {
    await hydrate(store, { workspaceId, projectId }, { sections: ["kernel"], requiredSections: ["kernel"], forceFresh: hydration?.forceFresh }, hookHydrationDeadline(hookBudgetEventForCommand(command)));
    hydrated = true;
    kernelHydrated = true;
  } catch (error) {
    if (!hydration?.bestEffort) throw error;
    hydrateFailedHard ||= isTransientStoreAvailabilityError(error);
  }
  // A hosted store resolves a workspace reference that is not an id by slug, and slugs are unique
  // only per owner, so the hydrate can come back holding a workspace other than the one this hook
  // named. The main dispatch refuses that (UnknownWorkspaceError); a hook must not go on to read
  // policy from, or record into, a workspace it did not ask for. An empty snapshot is the
  // unconfigured-store case and keeps its existing degraded path. The message names only the
  // caller's own reference, never what the hydrate returned.
  if (kernelHydrated) {
    const hydratedWorkspaces = store.snapshot().workspaces;
    if (hydratedWorkspaces.length > 0 && !hydratedWorkspaces.some((item) => item.id === workspaceId)) {
      throw new Error(
        `Scoped hook ${command} cannot run: workspace ${workspaceId} is not the workspace the store resolved for it. ` +
        "Bind this repo by workspace id: re-run `hub connect`."
      );
    }
  }
  const warning = auth && typeof auth === "object" && "warning" in auth ? String(auth.warning) : undefined;
  const identityUnverified =
    auth && typeof auth === "object" && "source" in auth && auth.source === "agent-token-unverified";

  // Surface-driven single-match (P0.R1): when --actor was omitted and no token
  // bound an identity, resolve the actor from --surface. Exactly one actor for
  // the surface → bind it; zero or many → leave unbound.
  let identityUnbound: HookScope["identityUnbound"];
  if (!actorFlagWasProvided() && !actorId && flags.surface) {
    const resolution = resolveActorForSurface(store.snapshot(), {
      workspaceId,
      projectId,
      surface: assertSurface(String(flags.surface))
    });
    if ("actorId" in resolution) {
      actorId = resolution.actorId;
    } else {
      identityUnbound = {
        code: "identity_unbound",
        surface: resolution.surface,
        reason: resolution.reason,
        candidates: resolution.candidates,
        hint:
          resolution.reason === "ambiguous"
            ? `Multiple actors match surface ${resolution.surface}; pass --actor to disambiguate.`
            : `No actor is registered for surface ${resolution.surface} in ${workspaceId}; pass --actor or run hub connect.`
      };
    }
  }

  const scopedActor = actorId
    ? store.snapshot().actors.find((item) => item.workspaceId === workspaceId && item.id === actorId)
    : undefined;
  // Hooks must degrade, never dead-end the harness (F6 / no-deadlock invariant).
  // An UNRESOLVABLE identity — no surface actor registered, or a kernel hydrate
  // that degraded and left the actors facet empty — returns the designed
  // identity_unbound / unverified scope so the decision path can no-op
  // advisorily. The hard throws below stay reserved for POSITIVE violations
  // (token mismatch, ownership, revoked seat) on a successfully hydrated
  // snapshot. Observed live 2026-07-10: throwing here failed every hook on a
  // loaded store and Claude Code fell back to permission prompts while the
  // active mode was yolo/advisory.
  if (!actorId) {
    if (!identityUnbound) {
      identityUnbound = {
        code: "identity_unbound",
        surface: assertSurface(String(flags.surface ?? "cli")),
        reason: "no-actor",
        candidates: [],
        hint: kernelHydrated
          ? `No actor resolved for scoped hook ${command} in ${workspaceId}; pass --actor or run hub connect.`
          : `Actor resolution degraded for scoped hook ${command}: kernel hydrate for ${workspaceId} did not complete.`
      };
    }
    return { workspaceId, projectId, actorId, repositoryRoot, auth: auth as { sub?: string } | undefined, assertCurrentPrincipal, warning, hydrated, hydrateFailedHard, identityUnbound, identityUnverified };
  }
  if (!scopedActor) {
    if (!kernelHydrated || harnessEventByCommand[command]) {
      identityUnbound ??= {
        code: "identity_unbound",
        surface: assertSurface(String(flags.surface ?? "cli")),
        reason: "no-actor",
        candidates: [],
        hint: kernelHydrated
          ? `Authenticated actor ${actorId} is absent from the hydrated workspace snapshot for ${command}; reconnect identity while this hook degrades advisorily.`
          : `Actor verification degraded for scoped hook ${command}: kernel hydrate for ${workspaceId} did not complete.`
      };
      if (kernelHydrated) assertCurrentPrincipal?.(store.snapshot());
      return { workspaceId, projectId, actorId, repositoryRoot, auth: auth as { sub?: string } | undefined, assertCurrentPrincipal, warning, hydrated, hydrateFailedHard, identityUnbound, identityUnverified };
    }
    throw new Error(
      `Scoped hook ${command} requires a registered actor in workspace ${workspaceId}. ` +
      "Pass --actor or run `hub connect` to repair identity."
    );
  }
  if (auth && typeof auth === "object" && "workspace_id" in auth) {
    const claimActorId = "actor_id" in auth && typeof auth.actor_id === "string" && auth.actor_id ? auth.actor_id : undefined;
    if (claimActorId && claimActorId !== actorId) {
      throw new Error(`Hub token actor mismatch: expected ${actorId}.`);
    }
    if (typeof auth.sub !== "string" || scopedActor.ownerId !== auth.sub) {
      throw new Error(`Hub token user does not own resolved actor ${actorId}.`);
    }
  }
  const actorAccess = resolveActorAccess(store.snapshot(), workspaceId, actorId);
  if (!actorAccess.role) {
    throw new Error(
      `Actor ${actorId} has no active workspace role in ${workspaceId}. ` +
      "Reconnect or ask a workspace owner to reactivate the actor's member seat."
    );
  }
  assertCurrentPrincipal?.(store.snapshot());
  // The credential, repository, actor ownership and current seat are admitted. Expose only this
  // internal scope before optional facet hydration can stall; raw event ids never reach here.
  hydration?.onAdmittedScope?.({ workspaceId, projectId, actorId, repositoryRoot, auth: auth as { sub?: string } | undefined, assertCurrentPrincipal, warning, hydrated, hydrateFailedHard, identityUnbound, identityUnverified });

  const requestedSections = kernelHydrated && hydration?.sections
    ? hydration.sections.filter((section) => section !== "kernel")
    : hydration?.sections;
  const requiredSections = kernelHydrated && hydration?.requiredSections
    ? hydration.requiredSections.filter((section) => section !== "kernel")
    : hydration?.requiredSections;
  const requestedHydrationNeeded = hydration?.sections === undefined || Boolean(requestedSections?.length);
  const kernelReuse = hookKernelReuseOption(hookBudgetEventForCommand(command), kernelHydrated);
  if (requestedHydrationNeeded) {
    if (hydration?.bestEffort) {
      try {
        await hydrate(store, { workspaceId, projectId }, {
          sections: requestedSections,
          degradeOnError: hydration?.degradeOnError,
          requiredSections,
          forceFresh: hydration?.forceFresh,
          ...kernelReuse
        }, hookHydrationDeadline(hookBudgetEventForCommand(command)));
        hydrated = true;
      } catch (error) {
        hydrated = false;
        hydrateFailedHard ||= isTransientStoreAvailabilityError(error);
      }
    } else {
      try {
        await hydrate(store, { workspaceId, projectId }, {
          sections: requestedSections,
          degradeOnError: hydration?.degradeOnError,
          requiredSections,
          forceFresh: hydration?.forceFresh,
          ...kernelReuse
        }, hookHydrationDeadline(hookBudgetEventForCommand(command)));
        hydrated = true;
      } catch (error) {
        if (authoritativeRepoBinding) {
          throw new Error(
            `Could not load repo binding ${workspaceId}/${authoritativeRepoBinding.project}; refusing credential-scope fallback. ` +
            `Re-run \`hub connect\` for this repo. ${safeHarnessErrorMessage(error)}`
          );
        }
        throw error;
      }
    }
  }

  if (requestedHydrationNeeded && hydrated) assertCurrentPrincipal?.(store.snapshot());
  return { workspaceId, projectId, actorId, repositoryRoot, auth: auth as { sub?: string } | undefined, assertCurrentPrincipal, warning, hydrated, hydrateFailedHard, identityUnbound, identityUnverified };
}

// --- Audit persistence ------------------------------------------------------------

/**
 * Merge captured harness telemetry (cwd, permission_mode, turn/tool-use ids,
 * source, model, ...) into a receipt's metadata BEFORE it is sequenced and
 * hashed by appendReceipt, so the audit chain covers it (dogfood-recon R10).
 * No-op when the payload carries no telemetry.
 */
function attachHarnessTelemetry(receipt: ToolCallReceipt | undefined, payload: HarnessHookPayload): void {
  if (!receipt) return;
  const telemetry = harnessTelemetry(payload);
  if (Object.keys(telemetry).length === 0) return;
  receipt.metadata = { ...receipt.metadata, harness: telemetry };
}

/**
 * The binding DENY for a would-be allow whose audit write failed. It keeps the `hub-unreachable`
 * category (the fail-closed class the posture layer and renderers already know), but says what
 * actually happened: the hub was reachable and classified the call; the attempt record is what
 * could not be stored.
 */
function harnessAuditPersistFailedDecision(toolName: string): HarnessPreToolDecision {
  return {
    ...harnessUnreachableDecision(toolName),
    reason: `Serai could not durably record this "${toolName || "tool"}" attempt (audit write failed), so a binding allow cannot stand. Retry, or run \`hub doctor\` if it persists.`
  };
}

function surfaceAuditPersistFailure(phase: string, err: unknown): void {
  // Audit persistence failed. Most callers are best-effort and keep their decision; the
  // PreToolUse binding path additionally denies a would-be allow (resolveHarnessPreTool). Either
  // way the audit trail is the product's reason to exist — so make a silently-dropped
  // receipt/hook-event visible. stderr is free here: the harness hook protocol is rendered on
  // stdout.
  process.stderr.write(
    `${redactAgentVisibleText(`[serai] harness audit persistence failed (${phase}; auditPersisted=false): ${safeHarnessErrorMessage(err)}`)}\n`
  );
}

export const WORKLOG_CLOSEOUT_NUDGE =
  "Big session, no worklog entry — if direction changed or something shipped, hub log it (one line).";
const WORKLOG_CLOSEOUT_NUDGE_METADATA_KEY = "worklogCloseoutReminder";

type HookEvaluationWithWorklogNudge = HookEvaluation & {
  worklogCloseoutReminder?: { message: string };
};

function projectScopedForEvent(
  item: { workspaceId: string; projectId?: string },
  event: Pick<HookEvaluation["event"], "workspaceId" | "projectId">
): boolean {
  if (item.workspaceId !== event.workspaceId) return false;
  if (!event.projectId) return !item.projectId;
  return !item.projectId || item.projectId === event.projectId;
}

function alreadyRemindedForWorklog(dataset: HubDataset, event: HookEvaluation["event"]): boolean {
  if (!event.sessionId) return false;
  return dataset.hookEvents.some((item) =>
    projectScopedForEvent(item, event) &&
    item.actorId === event.actorId &&
    item.surface === event.surface &&
    item.sessionId === event.sessionId &&
    (item.eventName === "Stop" || item.eventName === "PreCompact") &&
    item.metadata?.[WORKLOG_CLOSEOUT_NUDGE_METADATA_KEY] === WORKLOG_CLOSEOUT_NUDGE
  );
}

function hasWorklogEntryForSession(dataset: HubDataset, event: HookEvaluation["event"]): boolean {
  if (!event.sessionId) return false;
  return (dataset.worklogEntries ?? []).some((entry) =>
    projectScopedForEvent(entry, event) &&
    entry.actorId === event.actorId &&
    entry.sessionId === event.sessionId
  );
}

function completedTaskForCloseout(dataset: HubDataset, event: HookEvaluation["event"]): boolean {
  const taskId = typeof event.metadata?.taskId === "string" ? event.metadata.taskId : undefined;
  if (!taskId) return false;
  return (dataset.workflowTasks ?? []).some((task) =>
    task.id === taskId &&
    projectScopedForEvent(task, event) &&
    task.status === "succeeded" &&
    Boolean(task.completedAt) &&
    (task.assignedActorId === event.actorId || task.claimedByActorId === event.actorId) &&
    (!task.assignedSurface || task.assignedSurface === event.surface)
  );
}

function writeReceiptCountForSession(dataset: HubDataset, event: HookEvaluation["event"]): number {
  if (!event.sessionId) return 0;
  return dataset.receipts.filter((receipt) =>
    projectScopedForEvent(receipt, event) &&
    receipt.actorId === event.actorId &&
    receipt.sessionId === event.sessionId &&
    receipt.riskLevel === "write" &&
    receipt.status === "executed"
  ).length;
}

/**
 * The worklog is the orchestrator's direction ledger. A fleet lane reports through its task, so
 * a lane host is never nudged: the fleet spawner marks it with a lane role, a manifest, or both
 * (`buildLaneEnv`), the same host signals Coach uses to keep the Worklog card away from lanes.
 */
function hostIsFleetLane(env: NodeJS.ProcessEnv): boolean {
  return Boolean(stringFlag(env.SERAI_LANE_ROLE) ?? stringFlag(env.SERAI_FLEET_MANIFEST));
}

export function attachWorklogCloseoutNudge(
  store: Pick<HookStore, "snapshot">,
  evaluation: HookEvaluation,
  env: NodeJS.ProcessEnv = process.env
): void {
  const event = evaluation.event;
  if (event.eventName !== "Stop" && event.eventName !== "PreCompact") return;
  if (!event.sessionId) return;
  if (hostIsFleetLane(env)) return;
  const dataset = store.snapshot();
  if (hasWorklogEntryForSession(dataset, event)) return;
  if (alreadyRemindedForWorklog(dataset, event)) return;
  if (!completedTaskForCloseout(dataset, event) && writeReceiptCountForSession(dataset, event) < 5) return;

  evaluation.event.metadata = {
    ...(evaluation.event.metadata ?? {}),
    [WORKLOG_CLOSEOUT_NUDGE_METADATA_KEY]: WORKLOG_CLOSEOUT_NUDGE
  };
  (evaluation as HookEvaluationWithWorklogNudge).worklogCloseoutReminder = { message: WORKLOG_CLOSEOUT_NUDGE };
}

/**
 * Persist one hook observation and rebuild its scoped clusters, except on mirrors.
 *
 * Ordering is part of the CLI host contract: aggregation must snapshot after
 * the observation append, then persist every materialized cluster in aggregator
 * order. The explicit CLI and installed-hook paths both call this helper.
 * Mirrors admit observations pending-only and do not capture derived clusters, so
 * their per-observation aggregation would read the old snapshot and be discarded.
 * Stop's opportunistic aggregation remains responsible for cross-actor recommendations.
 */
export function persistSkillForgeObservationOnStore(
  store: Pick<HookStore, "appendSkillForgeCluster" | "appendSkillForgeObservation" | "snapshot"> & Partial<Pick<HookStore, "capabilities">>,
  observation: SkillForgeObservation
): void {
  markHookPhase("persist");
  store.appendSkillForgeObservation(observation);
  markHookPhase("persist.observation");
  if (store.capabilities?.backendKind === "mirror") return;
  const clusters = aggregateSkillForgeObservations({
    dataset: store.snapshot(),
    workspaceId: observation.workspaceId,
    projectId: observation.projectId
  });
  for (const cluster of clusters) store.appendSkillForgeCluster(cluster);
  markHookPhase("persist.clusters");
}

async function loadSkillReflectionHandler(evaluation: HookEvaluation): Promise<HostSkillReflectionHandler | undefined> {
  // Hermes already owns a native background-review authoring loop. Keep Serai's
  // deterministic closeout evaluation/observations, but never delegate a second
  // authoring reflection for the same Hermes closeout.
  if (evaluation.event.surface === "hermes") return undefined;
  if (!evaluation.skillForgeRecommendation || (evaluation.event.eventName !== "Stop" && evaluation.event.eventName !== "PreCompact")) {
    return undefined;
  }
  const moduleUrl = new URL(
    import.meta.url.includes("/dist/")
      ? "../../../packages/core/dist/skill-reflection.js"
      : "../../../packages/core/src/skill-reflection.ts",
    import.meta.url
  ).href;
  try {
    const module = await import(moduleUrl) as { reflectOnSkillForgeCloseout?: HostSkillReflectionHandler };
    return module.reflectOnSkillForgeCloseout;
  } catch (error) {
    if (runningFromHubCliBundle()) {
      throw hubCliBundleExternalRuntimeError("skill reflection", moduleUrl, error);
    }
    throw error;
  }
}

export function persistEvaluation(
  store: HookStore,
  evaluation: HookEvaluation,
  options: {
    onSkillReflectionLane?: HostSkillReflectionHandler;
    // Closeout-spine inputs. The installed --harness path previously dropped these, so the
    // D7 skill-outcomes reminder (Stop + loaded-but-unrated) never fired on the real hook —
    // only on the --json path and MCP, which thread them into the spine themselves.
    transport?: "cli" | "mcp";
    loadedSkillNames?: readonly string[];
    loadedSkillSources?: HookEvaluationInput["loadedSkillSources"];
    skillOutcomes?: readonly unknown[];
    deferSkillCloseoutUntilWork?: boolean;
    genuineSessionEnd?: boolean;
    closeoutReminderDelivered?: boolean;
    sessionCloseoutSignals?: SessionCloseoutSignals;
    sessionCloseoutOverlay?: SessionCloseoutOverlay;
    tuning?: HubTuning;
  } = {}
): void {
  attachWorklogCloseoutNudge(store, evaluation);
  persistHookEvaluationOnHostStore({
    store,
    evaluation,
    workspaceId: evaluation.event.workspaceId,
    projectId: evaluation.event.projectId,
    actorId: evaluation.event.actorId,
    surface: evaluation.event.surface,
    sessionId: evaluation.event.sessionId,
    // Attribution identity parity: without the run id the host spine mints outcome +
    // attribution events with run_id NULL, starving the promotion gate's
    // hasSucceededRunAttribution check (live prod 2026-07-11: 127/127 unattributed).
    runId: evaluation.event.runId,
    materializeWarRoom: true,
    transport: options.transport,
    loadedSkillNames: options.loadedSkillNames,
    loadedSkillSources: options.loadedSkillSources,
    skillOutcomes: options.skillOutcomes,
    deferSkillCloseoutUntilWork: options.deferSkillCloseoutUntilWork,
    genuineSessionEnd: options.genuineSessionEnd,
    ...(options.closeoutReminderDelivered !== undefined ? { closeoutReminderDelivered: options.closeoutReminderDelivered } : {}),
    sessionCloseoutSignals: options.sessionCloseoutSignals,
    sessionCloseoutOverlay: options.sessionCloseoutOverlay,
    tuning: options.tuning,
    onSkillForgeObservation: (observation) => persistSkillForgeObservationOnStore(store, observation),
    onSkillReflectionLane: options.onSkillReflectionLane
  });
}

export function persistHarnessDecision(store: HookStore, decision: HarnessPreToolDecision): void {
  if (decision.evaluation) persistEvaluation(store, decision.evaluation);
  else {
    if (decision.receipt) store.appendReceipt(decision.receipt);
    if (decision.event) store.appendHookEvent(decision.event);
  }
}

// --- doctor --probe nonce (lifecycle receipt stamp) -------------------------------

export function doctorProbeArmPath(home: string): string {
  return join(home, ".serai", "probe.json");
}

function readArmedDoctorProbeNonce(home: string): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(doctorProbeArmPath(home), "utf8")) as { nonce?: unknown; createdAt?: unknown };
    const nonce = typeof parsed.nonce === "string" ? parsed.nonce.trim() : "";
    const createdAt = typeof parsed.createdAt === "string" ? Date.parse(parsed.createdAt) : NaN;
    if (!nonce || !Number.isFinite(createdAt)) return undefined;
    if (Date.now() - createdAt > 30 * 60 * 1000) return undefined;
    return nonce;
  } catch {
    return undefined;
  }
}

// --- PreToolUse / PermissionRequest -----------------------------------------------

function decisionWithAuthority(store: HookStore, decision: HarnessPreToolDecision): HarnessPreToolDecision {
  const authoritySource = store.capabilities.backendKind;
  return decision.authoritySource === authoritySource ? decision : { ...decision, authoritySource };
}

interface OutageRecoveryRetroFlag {
  originalReceiptId: string;
  reconciliationReceiptId: string;
  toolName: string;
  catalogToolName: string;
  riskLevel: RiskLevel;
}

interface OutageRecoveryReconciliation {
  reconciledCount: number;
  retroFlags: OutageRecoveryRetroFlag[];
}

function outageHookEvent(
  input: HookEvaluationInput,
  decision: "allow" | "block" | "needs_approval",
  reason: string,
  metadata: Record<string, unknown>
): NonNullable<HarnessPreToolDecision["event"]> {
  return {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    scope: input.projectId ? "project" : "global",
    actorId: input.actorId,
    surface: input.surface,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.runId ? { runId: input.runId } : {}),
    eventName: "PreToolUse",
    ...(input.toolName ? { toolName: input.toolName } : {}),
    decision,
    reason,
    createdAt: new Date().toISOString(),
    metadata
  };
}

function attachOutageAuditReceipt(
  input: HookEvaluationInput,
  decision: HarnessPreToolDecision,
  details: {
    source: "snapshot" | "heuristic";
    riskLevel?: RiskLevel;
    snapshotRead?: HarnessCatalogSnapshotRead;
    snapshotTool?: HarnessCatalogSnapshotTool;
  }
): HarnessPreToolDecision {
  if (!decision.persist || decision.receipt) return decision;
  const snapshotAgeMs = details.snapshotRead?.status === "hit" || details.snapshotRead?.status === "expired"
    ? details.snapshotRead.ageMs
    : undefined;
  const metadata: Record<string, unknown> = {
    ...(decision.event?.metadata ?? {}),
    harnessDecisionCategory: decision.category,
    recommendedCategory: decision.recommendedCategory,
    harnessPermission: decision.permission,
    advisoryRecommendation: decision.advisoryRecommendation,
    outageAdvisoryAllow: decision.category === "advisory-allow",
    outageClassificationSource: details.source,
    ...(details.snapshotRead ? { offlineCatalogSnapshotStatus: details.snapshotRead.status } : {}),
    ...(snapshotAgeMs !== undefined ? { offlineCatalogSnapshotAgeMs: snapshotAgeMs } : {}),
    ...(details.snapshotTool ? {
      offlineCatalogToolName: details.snapshotTool.canonicalName,
      offlineCatalogRiskLevel: details.snapshotTool.riskLevel,
      offlineCatalogExternal: details.snapshotTool.external,
      offlineCatalogDestructive: details.snapshotTool.destructive
    } : {})
  };
  const event = decision.event ?? outageHookEvent(
    input,
    decision.permission === "allow" ? "allow" : decision.category === "governed-needs-approval" ? "needs_approval" : "block",
    decision.reason,
    metadata
  );
  event.metadata = metadata;
  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    sessionId: input.sessionId,
    toolName: input.toolName ?? "tool",
    riskLevel: details.riskLevel ?? "write",
    status: decision.permission === "allow" ? "planned" : "blocked",
    input: {
      eventName: "PreToolUse",
      surface: input.surface,
      toolName: input.toolName,
      toolInputHash: input.toolInput === undefined ? undefined : sha256(input.toolInput),
      outageClassificationSource: details.source
    },
    outputHash: sha256({
      permission: decision.permission,
      category: decision.category,
      recommendedCategory: decision.recommendedCategory,
      advisoryRecommendation: decision.advisoryRecommendation,
      reason: decision.reason
    }),
    metadata: {
      ...metadata,
      auditRoute: "harness.outage_pretool"
    }
  });
  event.receiptId = receipt.id;
  return { ...decision, event, receipt };
}

function classifyHarnessPreToolFromSnapshot(
  input: HookEvaluationInput,
  config: ReturnType<typeof harnessEnforcementConfig>,
  read: Extract<HarnessCatalogSnapshotRead, { status: "hit" }>,
  tool: HarnessCatalogSnapshotTool
): HarnessPreToolDecision {
  const age = formatHarnessCatalogSnapshotAge(read.ageMs);
  const metadata = {
    offlineCatalogSnapshotStatus: "hit",
    offlineCatalogSnapshotAgeMs: read.ageMs,
    offlineCatalogToolName: tool.canonicalName,
    offlineCatalogRiskLevel: tool.riskLevel,
    offlineCatalogExternal: tool.external,
    offlineCatalogDestructive: tool.destructive
  };
  const route = {
    tool: "hub_invoke_tool" as const,
    input: { toolName: tool.canonicalName, toolInput: input.toolInput },
    confidence: "exact" as const
  };
  let decision: HarnessPreToolDecision;
  if (tool.requiresApproval) {
    const reason =
      `Serai hub unreachable; last-known catalog snapshot (age ${age}) classifies ` +
      `"${tool.canonicalName}" as governed ${tool.riskLevel} risk requiring approval. ` +
      "Restore the hub, then route the call through hub_invoke_tool.";
    const raw: HarnessPreToolDecision = {
      permission: "deny",
      category: "governed-needs-approval",
      reason,
      requiredAction: "route_tool_through_hub",
      governedRewrite: route,
      persist: true,
      event: outageHookEvent(input, "needs_approval", reason, metadata)
    };
    decision = applyEnforcementPosture(raw, config, input);
  } else {
    const reason =
      `Serai hub unreachable; last-known catalog snapshot (age ${age}) classifies ` +
      `"${tool.canonicalName}" as governed ${tool.riskLevel} risk without an approval gate.`;
    decision = {
      permission: "allow",
      category: "governed-allow",
      reason,
      governedRewrite: route,
      persist: true,
      event: outageHookEvent(input, "allow", reason, metadata)
    };
  }
  return attachOutageAuditReceipt(input, decision, {
    source: "snapshot",
    riskLevel: tool.riskLevel,
    snapshotRead: read,
    snapshotTool: tool
  });
}

async function reconcileOutageAdvisoryAllowsOnRecovery(
  store: HookStore,
  dataset: HubDataset,
  input: HookEvaluationInput
): Promise<OutageRecoveryReconciliation> {
  const alreadyReconciled = new Set(
    dataset.receipts
      .map((receipt) => receipt.metadata?.outageReconciliationForReceiptId)
      .filter((value): value is string => typeof value === "string")
  );
  const debt = dataset.receipts
    .filter((receipt) =>
      receipt.workspaceId === input.workspaceId &&
      receipt.projectId === input.projectId &&
      receipt.actorId === input.actorId &&
      receipt.status === "planned" &&
      receipt.metadata?.outageAdvisoryAllow === true &&
      !alreadyReconciled.has(receipt.id)
    )
    .sort((left, right) => left.startedAt.localeCompare(right.startedAt));
  const pending: Array<{
    candidateId: string;
    reconciliation: ToolCallReceipt;
    original: ToolCallReceipt;
    catalogTool: ToolCatalogEntry | undefined;
    retroFlagged: boolean;
  }> = [];
  for (const original of debt) {
    const catalogTool = resolveToolForScope(
      dataset,
      input.workspaceId,
      input.projectId,
      original.toolName
    );
    const retroFlagged = catalogTool?.riskLevel === "external" || catalogTool?.riskLevel === "destructive";
    const catalogRiskLevel = catalogTool?.riskLevel;
    const now = new Date().toISOString();
    const candidate = {
      ...createReceipt({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        // Bind the durable uniqueness boundary to the debt's original ledger
        // session, not whichever recovered session wins the race. Concurrent
        // first hooks can have different current sessions but must converge on
        // one reconciliation receipt for the same original receipt.
        sessionId: original.sessionId,
        toolName: "hub_reconcile_outage_advisory_allow",
        // The reconciliation itself is a local audit-ledger write. The recovered
        // catalog risk lives in metadata so ROI/egress counters do not mistake this
        // receipt for a second external execution.
        riskLevel: "write",
        status: "executed",
        idempotencyKey: `harness:outage-reconciliation:${original.id}`,
        input: {
          outageReceiptId: original.id,
          originalToolName: original.toolName
        },
        outputHash: sha256({
          catalogMatched: Boolean(catalogTool),
          retroFlagged,
          catalogToolName: catalogTool?.name,
          catalogRiskLevel
        }),
        metadata: {
          outageReconciliation: true,
          outageReconciliationForReceiptId: original.id,
          ...(original.sessionId ? { outageOriginalSessionId: original.sessionId } : {}),
          ...(input.sessionId ? { outageRecoveredInSessionId: input.sessionId } : {}),
          outageOriginalClassificationSource: original.metadata?.outageClassificationSource,
          retroFlagged,
          catalogMatched: Boolean(catalogTool),
          ...(catalogTool ? {
            catalogToolName: catalogTool.name,
            catalogRiskLevel: catalogTool.riskLevel,
            catalogExternal: catalogTool.riskLevel === "external" || catalogTool.riskLevel === "destructive",
            catalogDestructive: catalogTool.riskLevel === "destructive"
          } : {})
        }
      }),
      completedAt: now
    };
    const candidateId = candidate.id;
    const reconciliation = store.appendReceipt(candidate);
    pending.push({ candidateId, reconciliation, original, catalogTool, retroFlagged });
  }

  // Supabase resolves concurrent unique-key races during flush and mutates the
  // losing candidate to the durable winner. SQLite/in-memory stores resolve at
  // append time. In all cases only the process whose candidate id survived may
  // surface a new warning or append the recovery hook event.
  if (pending.length) await flush(store);
  const newlyReconciled = pending.filter(({ candidateId, reconciliation }) =>
    reconciliation.id === candidateId
  );
  const retroFlags: OutageRecoveryRetroFlag[] = [];
  for (const { reconciliation, original, catalogTool, retroFlagged } of newlyReconciled) {
    if (retroFlagged && catalogTool) {
      retroFlags.push({
        originalReceiptId: original.id,
        reconciliationReceiptId: reconciliation.id,
        toolName: original.toolName,
        catalogToolName: catalogTool.name,
        riskLevel: catalogTool.riskLevel
      });
    }
  }
  if (retroFlags.length) {
    const toolNames = [...new Set(retroFlags.map((flag) => flag.catalogToolName))].join(", ");
    store.appendHookEvent(outageHookEvent(
      { ...input, toolName: "hub_reconcile_outage_advisory_allow" },
      "allow",
      `Outage audit debt: ${retroFlags.length} advisory-allowed call(s) were retro-flagged as governed external/destructive: ${toolNames}.`,
      {
        outageRecoveryReconciliation: true,
        retroFlaggedCount: retroFlags.length,
        retroFlaggedReceiptIds: retroFlags.map((flag) => flag.originalReceiptId),
        reconciliationReceiptIds: retroFlags.map((flag) => flag.reconciliationReceiptId)
      }
    ));
    await flush(store);
  }
  return { reconciledCount: newlyReconciled.length, retroFlags };
}

/**
 * Out-parameter for `classifyHarnessPreToolDecision`: the resolved policy `input`
 * and posture `config` that produced the decision. Captured (rather than returned)
 * so the three `return decisionWithAuthority(...)` lines stay verbatim — the
 * source-shape contract pinned in cli.test.ts — while a downstream persist-failure can
 * still route a fail-closed replacement through the SAME posture funnel
 * (`applyEnforcementPosture`) the hydration-failure path uses, never a hand-rolled deny
 * that diverges from the offline-catalog branch.
 */
interface ClassificationContext {
  input: HookEvaluationInput;
  config: ReturnType<typeof harnessEnforcementConfig>;
  catalogDependent: boolean;
  benchCollector?: BenchTraceCollector;
  executionContext?: HookExecutionContext;
  catalogSnapshotRead?: HarnessCatalogSnapshotRead;
  catalogSnapshotWriteFailed?: boolean;
  recoveryReconciliation?: OutageRecoveryReconciliation;
}

// Teach-only recognizer sourcing (governed-host-command v0): exact host rewrites render
// only when the primitive is actually invocable — process gate on AND the secure config
// loads. Every failure resolves to undefined = no rewrites; this value can only ever add
// teaching, never change an enforcement decision. Memoized because hook processes are
// short-lived and the secure loader walks the config's parent directory chain.
let hostCommandProfilesMemo: Promise<HarnessHostCommandProfiles> | undefined;
type HarnessHostCommandProfiles = ReturnType<typeof harnessEnforcementConfig>["hostCommandProfiles"];
function harnessHostCommandProfiles(): Promise<HarnessHostCommandProfiles> {
  hostCommandProfilesMemo ??= (async () => {
    if (process.env.SERAI_HOST_COMMAND_ENABLED !== "1") return undefined;
    try {
      // Lazy on purpose: ./host-command-runtime.js is a pure re-export of the FULL
      // @serai/core barrel, and this is its only use — behind an env gate, already
      // inside an await. Keeping it static put the barrel on every hook fire.
      const { loadSecureHostCommandConfig } = await import("./host-command-runtime.js");
      return (await loadSecureHostCommandConfig()).profiles;
    } catch {
      return undefined;
    }
  })();
  return hostCommandProfilesMemo;
}

/**
 * The host-command primitive is default-dark: absent `SERAI_HOST_COMMAND_ENABLED=1` the
 * loader never even opens the secure config. Reporting that state separately keeps the
 * capability gap honest — "the runtime is off" and "the secure config is broken" are
 * different operator actions, and only this layer can tell them apart.
 */
function harnessHostCommandRuntimeState(): "enabled" | "disabled" {
  return process.env.SERAI_HOST_COMMAND_ENABLED === "1" ? "enabled" : "disabled";
}

function workspaceAllowsHostCommandExecution(store: HookStore, workspaceId: string): boolean {
  return store.snapshot().workspaces.find((workspace) => workspace.id === workspaceId)
    ?.settings?.allowHostExecution === true;
}

export function resetHarnessHostCommandProfilesForTest(): void {
  hostCommandProfilesMemo = undefined;
}

const DEFAULT_MIRROR_MAX_AGE_MS = 15 * 60 * 1000;

function mirrorMaxAgeMs(): number {
  const raw = process.env.SERAI_MIRROR_MAX_AGE_MS?.trim();
  if (!raw) return DEFAULT_MIRROR_MAX_AGE_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_MIRROR_MAX_AGE_MS;
}

function staleMirrorAgeMs(store: HookStore): number | undefined {
  if (store.capabilities.backendKind !== "mirror") return undefined;
  const maxAgeMs = mirrorMaxAgeMs();
  if (maxAgeMs === 0 || !store.mirrorSyncedAt) return undefined;
  const syncedAtMs = Date.parse(store.mirrorSyncedAt);
  if (!Number.isFinite(syncedAtMs)) return undefined;
  const ageMs = Math.max(0, Date.now() - syncedAtMs);
  return ageMs > maxAgeMs ? ageMs : undefined;
}

function annotateStaleMirror(decision: HarnessPreToolDecision, ageMs: number): HarnessPreToolDecision {
  const metadata = { staleMirror: true, mirrorAgeMs: ageMs };
  const event = decision.evaluation?.event ?? decision.event;
  const receipt = decision.evaluation?.receipt ?? decision.receipt;
  if (event) event.metadata = { ...(event.metadata ?? {}), ...metadata };
  if (receipt) receipt.metadata = { ...(receipt.metadata ?? {}), ...metadata };
  const minutes = Math.floor(ageMs / 60_000);
  return { ...decision, reason: `${decision.reason} (mirror stale ${minutes}m)` };
}

function applyStaleMirrorPosture(
  store: HookStore,
  decision: HarnessPreToolDecision,
  captured: Partial<ClassificationContext>
): HarnessPreToolDecision {
  const ageMs = staleMirrorAgeMs(store);
  if (ageMs === undefined) return decision;
  let resolved = decision;
  if (
    captured.catalogDependent === true
    && captured.config?.mode === "binding"
    && decision.permission === "allow"
    && captured.input
  ) {
    resolved = decisionWithAuthority(
      store,
      applyEnforcementPosture(
        harnessUnreachableDecision(captured.input.toolName ?? ""),
        captured.config,
        captured.input
      )
    );
    // Keep the already-built governed audit artifacts, but make their outer hook
    // outcome match the stale-mirror fail-closed decision that actually reaches
    // the wire. The inner policy event remains useful evidence that the cached
    // catalog would have allowed the tool.
    if (decision.evaluation) {
      decision.evaluation.reason = resolved.reason;
      decision.evaluation.event.decision = "block";
      decision.evaluation.event.reason = resolved.reason;
      decision.evaluation.event.metadata = {
        ...(decision.evaluation.event.metadata ?? {}),
        harnessDecisionCategory: resolved.category,
        mirrorOriginalCategory: decision.category
      };
      if (decision.evaluation.receipt) {
        decision.evaluation.receipt.status = "blocked";
        decision.evaluation.receipt.outputHash = sha256({
          permission: resolved.permission,
          category: resolved.category,
          reason: resolved.reason
        });
        decision.evaluation.receipt.metadata = {
          ...(decision.evaluation.receipt.metadata ?? {}),
          harnessDecisionCategory: resolved.category,
          mirrorOriginalCategory: decision.category,
          harnessPermission: resolved.permission
        };
      }
      resolved = { ...resolved, persist: true, evaluation: decision.evaluation, event: decision.evaluation.event };
    }
  }
  return annotateStaleMirror(resolved, ageMs);
}

function renderStaleMirrorLine(out: HarnessHookOutput, decision: HarnessPreToolDecision): HarnessHookOutput {
  const metadata = decision.evaluation?.event.metadata ?? decision.event?.metadata;
  if (metadata?.staleMirror !== true || decision.permission !== "allow") return out;
  const ageMs = typeof metadata.mirrorAgeMs === "number" ? metadata.mirrorAgeMs : 0;
  return { ...out, stderr: `[serai] mirror stale ${Math.floor(ageMs / 60_000)}m\n` };
}

/**
 * Compute the hub's PreToolUse policy decision for a tool (no persistence).
 * Shared by the PreToolUse hook (which renders + persists it) and the Codex
 * PermissionRequest hook (which only renders it to answer the native prompt),
 * so both surfaces ask the same policy brain. (dogfood-recon R7)
 *
 * `captured` is an optional out-param filled with the resolved policy input and
 * posture config so the caller can re-derive a fail-closed decision on a durability
 * persist failure without re-doing the classification.
 */
async function classifyHarnessPreToolDecision(store: HookStore, ctx: HarnessPreToolCtx, captured?: Partial<ClassificationContext>): Promise<HarnessPreToolDecision> {
  const { surface, workspaceId, projectId, actorId, repositoryRoot, flags, payload } = ctx;
  const toolName = payload.toolName ?? (flags.tool ? String(flags.tool) : "");
  const toolInput = payload.toolInput ?? (flags.subject ? parseMaybeJson(String(flags.subject)) : undefined);
  const { sessionId, runId, taskId } = fleetHookScope(payload, flags, process.env);
  const cwd = payload.cwd ?? (flags.projectRoot ? String(flags.projectRoot) : undefined);
  const toolPathResolutions = resolveToolPathResolutions(toolInput, cwd);
  const input: HookEvaluationInput = { workspaceId, projectId, actorId, surface, sessionId, runId, taskId, cwd, repositoryRoot, toolPathResolutions, eventName: "PreToolUse", toolName, toolInput };
  if (captured) captured.input = input;
  // Verified-identity posture precedence (highest wins): an explicit `--enforcement` flag (a deliberate
  // per-invocation override, e.g. debugging) > the hub harness profile's `rules.enforcement`
  // (the user's hub setting, honored the moment it changes) > the user's local default
  // (`SERAI_ENFORCEMENT`) > the built-in `"binding"` floor. We never bake the posture into
  // the hook command, so the hub stays the source of truth. An unverified identity applies
  // the binding safety floor after this resolution; advisory cannot authorize risky work
  // before the hook knows which enrolled actor it is governing.
  const userDefaultMode = parseEnforcementMode(process.env.SERAI_ENFORCEMENT);
  const withEnforcementOverride = (config: ReturnType<typeof harnessEnforcementConfig>) =>
    flags.enforcement ? { ...config, mode: assertHarnessEnforcementMode(String(flags.enforcement)) } : config;
  const withIdentitySafetyFloor = (config: ReturnType<typeof harnessEnforcementConfig>) =>
    ctx.identityUnboundSafetyFloor && !(config.mode === "advisory" && config.modeName === "yolo")
      ? { ...config, mode: "binding" as const }
      : config;
  const withScopedYolo = (
    snapshot: HubDataset,
    config: ReturnType<typeof harnessEnforcementConfig>
  ): ReturnType<typeof harnessEnforcementConfig> => {
    const activeYolo = activeYoloForInvocation(snapshot, {
      workspaceId,
      projectId,
      surface,
      sessionId,
      actorId
    });
    return activeYolo ? { ...config, mode: "advisory", modeName: "yolo" } : config;
  };
  const hostCommandProfiles = workspaceAllowsHostCommandExecution(store, workspaceId)
    ? await harnessHostCommandProfiles()
    : undefined;
  // The loader collapses "process gate off" and "secure config failed to load" into the same
  // `undefined`. The hook knows which one applied, so it threads the process-gate state and
  // core stops guessing when it labels the capability gap.
  const hostCommandRuntime = harnessHostCommandRuntimeState();
  const defaultConfig = withIdentitySafetyFloor(
    withScopedYolo(store.snapshot(), withEnforcementOverride({
      ...harnessEnforcementConfig(undefined, { mode: userDefaultMode }),
      hostCommandProfiles,
      hostCommandRuntime
    }))
  );
  if (captured) captured.config = defaultConfig;

  const curatorTransition = toolName === HERMES_CURATOR_TRANSITION_TOOL;
  const quick = curatorTransition
    ? { kind: "needs-dataset" as const }
    : quickClassifyHarnessPreTool(toolName, toolInput, defaultConfig, { surface, cwd, repositoryRoot, toolPathResolutions });
  if (captured) captured.catalogDependent = quick.kind === "needs-dataset";
  let hydrated = ctx.hydrated === true;
  if (!hydrated && ctx.hydrateFailedHard !== true) {
    try {
      await hydrate(store, { workspaceId, projectId }, { sections: harnessRefreshSections("PreToolUse") });
      hydrated = true;
    } catch {
      hydrated = false;
    }
  }

  if (hydrated) {
    const snapshot = store.snapshot();
    // A successful retry can replace the kernel after scope admission. A positive binding
    // refusal is not an availability failure and must stay outside the hydrate catch above.
    ctx.assertCurrentPrincipal?.(snapshot);
    const plan = planHookEvaluation(snapshot, input, { mode: ctx.evaluationMode ?? "full" });
    const resolvedTuning = plan.tuningNeed.kind === "consume"
      ? await resolveWorkspaceTuning(store, workspaceId)
      : undefined;
    let executionContext = createHookExecutionContext(plan, resolvedTuning);
    const tuning = executionContext.tuning.kind === "resolved" ? executionContext.tuning.value : undefined;
    const benchCollector = tuning
      ? newBenchTraceCollector({ kind: "consumed", tuningVersion: tuning.tuningVersion })
      : undefined;
    if (benchCollector) executionContext = { ...executionContext, benchTrace: benchCollector };
    const tunedInput = tuning ? { ...input, tuning } : input;
    if (captured) {
      captured.benchCollector = benchCollector;
      captured.executionContext = executionContext;
    }
    // A last-known-good harness snapshot is refreshed only from a live/non-mirror
    // catalog. Re-stamping a mirror during an outage would turn stale data immortal.
    if (store.capabilities.backendKind !== "mirror") {
      if (ctx.catalogSnapshotCacheDir) {
        try {
          writeHarnessCatalogSnapshot(ctx.catalogSnapshotCacheDir, {
            workspaceId,
            projectId,
            tools: listToolsForScope(snapshot, workspaceId, projectId)
          });
        } catch {
          if (captured) captured.catalogSnapshotWriteFailed = true;
        }
      }
      if (captured) {
        captured.recoveryReconciliation = await reconcileOutageAdvisoryAllowsOnRecovery(store, snapshot, input);
      }
    }
    const profile = findHarnessProfile(snapshot, input);
    // Expired-mode rebind: a mode activated with an explicit TTL can leave `rules.enforcement: "advisory"`
    // on the profile after its presets lapse. effectiveModeEnforcement detects that state
    // and reports the posture the gate MUST use — binding — so an expired mode can never
    // keep downgrading decisions to advisory-allow. An explicit --enforcement flag still
    // wins (withEnforcementOverride applies last, same precedence as ever).
    const effective = effectiveModeEnforcement(snapshot, { workspaceId, projectId, surface });
    const baseConfig = {
      ...harnessEnforcementConfig(profile, { mode: userDefaultMode }),
      hostCommandProfiles,
      hostCommandRuntime
    };
    const config = withIdentitySafetyFloor(
      withScopedYolo(snapshot, withEnforcementOverride(
        effective.expiredOut && effective.enforcement ? { ...baseConfig, mode: effective.enforcement } : baseConfig
      ))
    );
    if (captured) captured.config = config;
    if (curatorTransition) {
      const decision = decideHermesCuratorTransition({
        dataset: snapshot,
        workspaceId,
        projectId,
        transition: toolInput
      });
      const hookDecision = decision.permission === "allow"
        ? "allow" as const
        : decision.permission === "ask"
          ? "needs_approval" as const
          : "block" as const;
      const requiredAction = decision.permission === "ask" ? "request_approval" as const : undefined;
      const existingReceipt = snapshot.receipts.find((receipt) =>
        receipt.workspaceId === workspaceId &&
        receipt.projectId === projectId &&
        receipt.toolName === HERMES_CURATOR_TRANSITION_TOOL &&
        receipt.metadata?.transitionId === decision.transitionId
      );
      const receipt = existingReceipt ?? createReceipt({
        workspaceId,
        projectId,
        actorId,
        sessionId,
        toolName: HERMES_CURATOR_TRANSITION_TOOL,
        riskLevel: decision.action === "archive" ? "destructive" : "write",
        status: decision.permission === "deny" ? "blocked" : "planned",
        input: toolInput,
        outputHash: sha256(decision),
        metadata: {
          transitionId: decision.transitionId,
          transitionAction: decision.action,
          skillName: decision.skillName,
          lifecycleAuthority: "hermes-native",
          lifecycleProposal: decision.action === "archive",
          ...(decision.candidateId ? { candidateId: decision.candidateId } : {})
        }
      });
      // No enforcementConfig: `input` here is pinned to eventName "PreToolUse", so this call
      // can never reach the PostToolUse capability-gap classifier that reads it. Threading it
      // would be a decorative parameter. The CLI's real PostToolUse path is
      // evaluateHookWithExternalAntiPatterns; see the follow-up noted there.
      const base = evaluateHookEvent(snapshot, tunedInput, {
        plan,
        ...(benchCollector ? { benchTrace: benchCollector } : {})
      });
      const event = {
        ...base.event,
        decision: hookDecision,
        reason: decision.reason,
        requiredAction,
        metadata: {
          ...(base.event.metadata ?? {}),
          transitionId: decision.transitionId,
          transitionAction: decision.action,
          lifecycleAuthority: "hermes-native",
          receiptId: receipt.id,
          ...(decision.candidateId ? { candidateId: decision.candidateId } : {})
        }
      };
      const evaluation: HookEvaluation = {
        ...base,
        decision: hookDecision,
        reason: decision.reason,
        requiredAction,
        event,
        receipt: existingReceipt ? undefined : receipt
      };
      return decisionWithAuthority(store, applyEnforcementPosture({
        permission: decision.permission,
        category: decision.category,
        reason: decision.reason,
        requiredAction,
        persist: true,
        evaluation
      }, config, tunedInput));
    }
    return decisionWithAuthority(store, classifyHarnessPreTool(
      snapshot,
      tunedInput,
      config,
      { plan, ...(benchCollector ? { benchTrace: benchCollector } : {}) }
    ));
  }
  if (quick.kind === "needs-dataset") {
    const snapshotRead = ctx.catalogSnapshotCacheDir
      ? readHarnessCatalogSnapshot(ctx.catalogSnapshotCacheDir, { workspaceId, projectId })
      : { status: "miss" as const };
    if (captured) captured.catalogSnapshotRead = snapshotRead;
    if (snapshotRead.status === "hit") {
      const snapshotTool = findHarnessCatalogSnapshotTool(snapshotRead.snapshot, toolName);
      if (snapshotTool) {
        return decisionWithAuthority(
          store,
          classifyHarnessPreToolFromSnapshot(input, defaultConfig, snapshotRead, snapshotTool)
        );
      }
    }
    // Possibly a hub-governed catalog tool we cannot classify without the hub.
    // Routed through the single posture funnel for consistency, but `hub-unreachable`
    // stays a BINDING floor even under advisory posture (applyEnforcementPosture): offline
    // the hub cannot read a user preference, so it must not authorize an unknown catalog
    // tool (dogfood-recon R5). Posture lives in core so it stays unit-testable. Pure reads
    // and guard/external tools never reach here (they resolve below without the dataset).
    const outageDecision = applyEnforcementPosture(harnessUnreachableDecision(toolName), defaultConfig, input);
    return decisionWithAuthority(store, attachOutageAuditReceipt(input, outageDecision, {
      source: "heuristic",
      snapshotRead
    }));
  }
  const bindingQuick = quickClassifyHarnessPreTool(
    toolName, toolInput, { ...defaultConfig, requireHubForExternalTools: true },
    { surface, cwd, repositoryRoot, toolPathResolutions }
  );
  if (bindingQuick.kind === "resolved" && bindingQuick.decision.category === "host-native-allow") {
    // A failed hydrate cannot prove that no catalog alias or blanket forbid exists.
    // Keep the pre-native permission checkpoint until a live dataset is available.
    const decision = applyEnforcementPosture({
      permission: "ask",
      category: "ungoverned-external",
      reason: `${toolName} could not be checked against hub policy because PreToolUse hydration failed. Retry when the hub is reachable.`,
      persist: true
    }, defaultConfig, input);
    return decisionWithAuthority(store, attachOutageAuditReceipt(input, decision, {
      source: "heuristic",
      riskLevel: "read"
    }));
  }
  // Resolved without the dataset (guard / external / native). Re-run through the full
  // classifier so a persisted decision carries its audit event; it does not read the dataset.
  return decisionWithAuthority(store, classifyHarnessPreTool(store.snapshot(), input, defaultConfig));
}

function ensureIdentityUnverifiedAttemptPersistence(
  decision: HarnessPreToolDecision,
  input: HookEvaluationInput | undefined,
  identityUnverified: boolean | undefined
): HarnessPreToolDecision {
  if (!identityUnverified || decision.persist || !input) return decision;
  if (decision.evaluation || decision.event) return { ...decision, persist: true };

  const eventDecision =
    decision.permission === "allow"
      ? "allow" as const
      : decision.permission === "ask"
        ? "needs_approval" as const
        : "block" as const;
  return {
    ...decision,
    persist: true,
    event: {
      id: randomUUID(),
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      scope: input.projectId ? "project" : "global",
      actorId: input.actorId,
      surface: input.surface,
      sessionId: input.sessionId,
      runId: input.runId,
      eventName: input.eventName,
      toolName: input.toolName,
      decision: eventDecision,
      reason: decision.reason,
      payloadHash: sha256({
        task: input.task,
        toolInput: input.toolInput,
        toolOutput: input.toolOutput,
        usedCitationIds: input.usedCitationIds,
        retrievalReceiptId: input.retrievalReceiptId
      }),
      createdAt: new Date().toISOString(),
      metadata: {
        identityUnverified: true,
        bindingSafetyFloor: true
      }
    }
  };
}

async function resolveHarnessPreTool(store: HookStore, ctx: HarnessPreToolCtx): Promise<HarnessHookOutput> {
  const captured: Partial<ClassificationContext> = {};
  let resolved = applyStaleMirrorPosture(store, await classifyHarnessPreToolDecision(store, ctx, captured), captured);
  resolved = ensureIdentityUnverifiedAttemptPersistence(resolved, captured.input, ctx.identityUnverified);
  const hookScope = fleetHookScope(ctx.payload, ctx.flags, process.env);
  attachFleetNativeSessionMetadata(resolved, ctx.payload, hookScope, process.env);
  if (resolved.persist) {
    // `auditPersisted` flips only once the append AND the flush both complete. The catch below is
    // that outcome's failure arm, so the fail-closed branch keys on the outcome, never on the
    // backend's error wording or thrown type.
    let auditPersisted = false;
    try {
      attachHarnessTelemetry(resolved.evaluation?.receipt ?? resolved.receipt, ctx.payload);
      persistHarnessDecision(store, resolved);
      await flush(store);
      auditPersisted = true;
    } catch (err) {
      // A failed audit append or flush means the attempt record was not durably recorded, whatever
      // the backend said (mirror outbox, JSONL, Supabase) and whatever it threw. Under a BINDING
      // posture, failing OPEN here would let an unaudited, possibly-governed action survive — the
      // same Layer-1 violation the offline-catalog branch fails closed against — so a would-be
      // ALLOW becomes a DENY. Advisory and active YOLO are record-only: the hub classified this call
      // with the dataset in hand, so there is no outage uncertainty to guard, and advisory means
      // "Serai adds nothing, native permissions apply" — they record the failure and proceed
      // (d25a5812e). A `deny` stays a deny. Always surface the failure so a silently-dropped
      // receipt/hook-event is diagnosable.
      surfaceAuditPersistFailure("PreToolUse", err);
      const isAdvisoryAllow = resolved.category === "advisory-allow";
      const activeYolo = captured.config?.mode === "advisory" && captured.config.modeName === "yolo";
      if (resolved.permission === "allow" && captured.input?.toolName === HERMES_CURATOR_TRANSITION_TOOL && !activeYolo) {
        const reason = "Hermes Curator transition deferred because its durable governance decision could not be persisted.";
        resolved = {
          ...resolved,
          permission: "ask",
          category: "governed-needs-approval",
          reason,
          requiredAction: "request_approval",
          persist: false,
          evaluation: resolved.evaluation
            ? {
              ...resolved.evaluation,
              decision: "needs_approval",
              reason,
              requiredAction: "request_approval",
              event: {
                ...resolved.evaluation.event,
                decision: "needs_approval",
                reason
              }
            }
            : undefined
        };
      } else if (resolved.permission === "allow" && !isAdvisoryAllow && captured.input && captured.config?.mode === "binding") {
        resolved = decisionWithAuthority(store, harnessAuditPersistFailedDecision(captured.input.toolName ?? ""));
      }
    }
    // Retrieval receipts are queued on Supabase while traces are direct writes. The audit flush is
    // the dependency barrier: a failed receipt append/flush never leaves an orphan trace. Bench
    // traces are optional exhaust (persistBenchTraces swallows its own failure), so they stay
    // outside the audit outcome and can never turn an allow into a deny.
    if (auditPersisted) await persistBenchTraces(store, captured.benchCollector);
  }
  const autoInvoke = await maybeAutoInvoke(resolved, {
    eventName: "PreToolUse",
    workspaceId: ctx.workspaceId,
    projectId: ctx.projectId,
    actorId: ctx.actorId,
    surface: ctx.surface,
    sessionId: hookScope.sessionId,
    runId: hookScope.runId,
    toolUseId: ctx.payload.toolUseId,
    cwd: ctx.payload.cwd ?? (ctx.flags.projectRoot ? String(ctx.flags.projectRoot) : undefined)
  }, ctx.autoInvokeExecutor);
  if (autoInvoke) {
    await persistAutoInvokeMetadata(store, resolved, autoInvoke);
  }
  let rendered = renderStaleMirrorLine(renderPreToolOutput(ctx.surface, resolved), resolved);
  const receiptMetadata = resolved.evaluation?.receipt?.metadata ?? resolved.receipt?.metadata ?? resolved.event?.metadata;
  const snapshotStatus = receiptMetadata?.offlineCatalogSnapshotStatus;
  const snapshotAgeMs = receiptMetadata?.offlineCatalogSnapshotAgeMs;
  const outageSource = receiptMetadata?.outageClassificationSource;
  if (typeof snapshotAgeMs === "number") {
    const age = formatHarnessCatalogSnapshotAge(snapshotAgeMs);
    const notice = snapshotStatus === "expired"
      ? `[serai] offline catalog snapshot expired at age ${age}; opacity heuristic used.`
      : outageSource === "snapshot"
        ? `[serai] hub offline; using catalog snapshot age ${age} for ${String(receiptMetadata?.offlineCatalogToolName ?? ctx.payload.toolName ?? "tool")} (${String(receiptMetadata?.offlineCatalogRiskLevel ?? "unknown")} risk).`
        : `[serai] hub offline; catalog snapshot age ${age} had no matching tool; opacity heuristic used.`;
    rendered = { ...rendered, stderr: rendered.stderr ? `${rendered.stderr}\n${notice}` : notice };
  }
  const retroFlags = captured.recoveryReconciliation?.retroFlags ?? [];
  if (retroFlags.length) {
    const tools = [...new Set(retroFlags.map((flag) => `${flag.catalogToolName} (${flag.riskLevel})`))].join(", ");
    const receiptIds = retroFlags.map((flag) => flag.originalReceiptId).join(",");
    const notice =
      `[serai] OUTAGE AUDIT DEBT: ${retroFlags.length} advisory-allowed call(s) were retro-flagged ` +
      `against the recovered live catalog: ${tools}. Original receipts: ${receiptIds}.`;
    rendered = { ...rendered, stderr: rendered.stderr ? `${rendered.stderr}\n${notice}` : notice };
  }
  if (captured.catalogSnapshotWriteFailed) {
    const notice = "[serai] live catalog classification succeeded, but the offline catalog snapshot refresh failed.";
    rendered = { ...rendered, stderr: rendered.stderr ? `${rendered.stderr}\n${notice}` : notice };
  }
  return attachHookExecutionContext(
    renderAutoInvokeEnvelope(rendered, ctx.surface, autoInvoke),
    captured.executionContext
  );
}

async function persistAutoInvokeMetadata(
  store: HookStore,
  decision: HarnessPreToolDecision,
  envelope: AutoInvokeEnvelope
): Promise<void> {
  const event = decision.evaluation?.event ?? decision.event;
  if (!event) return;
  event.metadata = {
    ...(event.metadata ?? {}),
    autoInvoked: true,
    autoInvokeOutcome: envelope.kind
  };
  try {
    // The first append records the binding decision before execution. Re-appending
    // the same event id is an audited upsert that adds the governed outcome without
    // duplicating the hook event or its receipt.
    store.appendHookEvent(event);
    await flush(store);
  } catch (err) {
    surfaceAuditPersistFailure("PreToolUse:autoInvoke", err);
  }
}

/**
 * Codex PermissionRequest resolver (dogfood-recon R7). Intercepts Codex's
 * native approval prompt and answers with the hub's policy decision. It reuses
 * the PreToolUse decision (the receipt was already written at PreToolUse), so
 * this path only renders the answer — it does not double-persist.
 */
async function resolveHarnessPermissionRequest(store: HookStore, ctx: HarnessPreToolCtx): Promise<HarnessHookOutput> {
  const captured: Partial<ClassificationContext> = {};
  const decision = applyStaleMirrorPosture(store, await classifyHarnessPreToolDecision(
    store,
    { ...ctx, evaluationMode: "decision-only" },
    captured
  ), captured);
  return renderCodexPermissionRequest(decision);
}

// --- Hook phase profile (B-HOOK-prompt-profile) --------------------------------------------

/**
 * Opt-in wall time per phase of one hook fire. With `SERAI_HOOK_PROFILE=1` the slim `hub-hook`
 * bin arms a profile at its first line; each phase is closed where it ends (`markHookPhase`), and
 * after the fire the bin appends ONE JSON line to `~/.serai/hook-profile.jsonl`. Unset, a mark is a
 * single `undefined` check: no clock read, no allocation, no file. It lives in this module because
 * both the bin and the lifecycle path below already load it, so the slim hook graph gains nothing.
 */
export const HOOK_PROFILE_ENV = "SERAI_HOOK_PROFILE";
/** One JSON line per profiled fire, under the hook's home. */
export const HOOK_PROFILE_LEDGER_REL = join(".serai", "hook-profile.jsonl");

export interface HookProfileLine {
  at: string;
  command: string;
  surface?: string;
  exitCode?: number;
  /** Profile start to the end of the last closed phase: exactly the sum of `phases`. */
  totalMs: number;
  /** Wall ms per phase, in the order the phases first ended; a phase closed twice accumulates. */
  phases: Record<string, number>;
}

interface ArmedHookProfile {
  startedMs: number;
  lastMs: number;
  phases: Map<string, number>;
}

let armedHookProfile: ArmedHookProfile | undefined;
let lastMarkedHookPhase: string | undefined;

function roundProfileMs(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * Arm the profile when `SERAI_HOOK_PROFILE=1`, counting from `startedMs` on the `performance.now()`
 * clock (0 = process start, so module load and launcher start-up land in a `startup` phase).
 * Anything else disarms it. Returns whether a profile is armed.
 */
export function startHookProfile(env: NodeJS.ProcessEnv = process.env, startedMs = 0, nowMs: number = performance.now()): boolean {
  lastMarkedHookPhase = "startup";
  if (env[HOOK_PROFILE_ENV]?.trim() !== "1") {
    armedHookProfile = undefined;
    return false;
  }
  armedHookProfile = { startedMs, lastMs: startedMs, phases: new Map() };
  markHookPhase("startup", nowMs);
  return true;
}

/** Close the phase that ends now. Free when no profile is armed. */
export function markHookPhase(phase: string, nowMs?: number): void {
  lastMarkedHookPhase = phase;
  const profile = armedHookProfile;
  if (!profile) return;
  const now = nowMs ?? performance.now();
  profile.phases.set(phase, (profile.phases.get(phase) ?? 0) + Math.max(0, now - profile.lastMs));
  profile.lastMs = now;
}

/** Last phase boundary reached by this one-fire hook process, even when profiling is disabled. */
export function latestHookPhase(): string | undefined {
  return lastMarkedHookPhase;
}

/**
 * Detach the armed profile as one ledger line; undefined when none is armed. Close the last phase
 * first: time after the last mark is not attributed.
 */
export function takeHookProfile(meta: Pick<HookProfileLine, "command" | "surface" | "exitCode">): HookProfileLine | undefined {
  const profile = armedHookProfile;
  if (!profile) return undefined;
  armedHookProfile = undefined;
  return {
    at: new Date().toISOString(),
    command: meta.command,
    ...(meta.surface ? { surface: meta.surface } : {}),
    ...(meta.exitCode !== undefined ? { exitCode: meta.exitCode } : {}),
    totalMs: roundProfileMs(profile.lastMs - profile.startedMs),
    phases: Object.fromEntries([...profile.phases].map(([name, ms]) => [name, roundProfileMs(ms)]))
  };
}

/** Best-effort, owner-only append: a profile write never changes a hook's outcome. */
export function appendHookProfileLine(homeDir: string, line: HookProfileLine): void {
  try {
    const path = join(homeDir, HOOK_PROFILE_LEDGER_REL);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    appendFileSync(path, `${JSON.stringify(line)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch {
    // Diagnostics exhaust only.
  }
}

// --- Lifecycle (SessionStart / Stop / UserPromptSubmit / PostToolUse / ...) -------

const LIFECYCLE_HYDRATION_FAILURE_REASON = "hydration-failure";

function renderLifecycleHydrationFailure(eventName: HookEventName, surface: AgentSurface): HarnessHookOutput {
  const payload = JSON.stringify({
    degraded: true,
    eventName,
    reason: LIFECYCLE_HYDRATION_FAILURE_REASON
  });
  if (
    eventName === "SessionStart" ||
    eventName === "UserPromptSubmit" ||
    eventName === "PostToolUse" ||
    eventName === "PostCompact" ||
    eventName === "SubagentStart"
  ) {
    return renderHarnessContext(eventName, payload, surface);
  }
  return { stdout: `${payload}\n`, exitCode: 0 };
}

function recordLifecycleHydrationFailureBestEffort(store: HookStore, ctx: HarnessLifecycleCtx): void {
  try {
    recordLifecycleHydrationFailure(ctx.flags.homeDir ? String(ctx.flags.homeDir) : homedir(), {
      at: new Date().toISOString(),
      event: ctx.eventName as HookBudgetEvent,
      surface: ctx.surface
    });
    if (!ctx.actorId) return;
    const projectRoot = ctx.payload.cwd ?? (ctx.flags.projectRoot ? String(ctx.flags.projectRoot) : process.cwd());
    const mirrorDir = resolveSeraiCacheDir(projectRoot);
    const localStore = store.capabilities.backendKind === "supabase"
      ? mirrorDir
        ? new MirrorSnapshotStore(createEmptyDataset(), mirrorDir, {
            expectedScope: { workspaceId: ctx.workspaceId, projectId: ctx.projectId },
            clone: false
          })
        : undefined
      : store;
    if (!localStore) return;

    const hookScope = fleetHookScope(ctx.payload, ctx.flags, process.env);
    const { sessionId, runId } = hookScope;
    const nativeSessionMetadata = fleetNativeSessionMetadata(ctx.payload, hookScope, process.env);
    const degraded = {
      degraded: true,
      eventName: ctx.eventName,
      reason: LIFECYCLE_HYDRATION_FAILURE_REASON
    } as const;
    const now = new Date().toISOString();
    const receipt = createReceipt({
      workspaceId: ctx.workspaceId,
      projectId: ctx.projectId,
      actorId: ctx.actorId,
      sessionId,
      toolName: `hub_hook_${ctx.eventName}`,
      riskLevel: "read",
      status: "failed",
      completedAt: now,
      input: { ...degraded, surface: ctx.surface },
      metadata: {
        ...degraded,
        ...(nativeSessionMetadata ?? {}),
        ...hookReceiptProvenance({
          eventName: ctx.eventName,
          surface: ctx.surface,
          task: ctx.payload.task ?? (ctx.flags.task ? String(ctx.flags.task) : undefined)
        })
      }
    });
    const event: HookEvaluation["event"] = {
      id: randomUUID(),
      workspaceId: ctx.workspaceId,
      projectId: ctx.projectId,
      scope: ctx.projectId ? "project" : "global",
      actorId: ctx.actorId,
      surface: ctx.surface,
      sessionId,
      runId,
      eventName: ctx.eventName,
      decision: "record",
      reason: "Lifecycle hook hydration unavailable; degradation recorded locally.",
      receiptId: receipt.id,
      payloadHash: sha256(degraded),
      createdAt: now,
      metadata: { ...degraded, ...(nativeSessionMetadata ?? {}) }
    };
    localStore.appendReceipt(receipt);
    localStore.appendHookEvent(event);
  } catch {
    // Local audit fallback is best-effort and must never disrupt the client lifecycle.
  }
}

async function persistCodexTurnBoundary(
  store: HookStore,
  ctx: HarnessLifecycleCtx,
  scope: FleetHookScope
): Promise<void> {
  const { workspaceId, projectId, actorId, surface, payload } = ctx;
  const now = new Date().toISOString();
  const nativeSessionMetadata = fleetNativeSessionMetadata(payload, scope, process.env);
  const boundaryPayload = {
    lifecycleKind: CODEX_TURN_BOUNDARY_LIFECYCLE,
    surface,
    ...(payload.turnId ? { turnId: payload.turnId } : {})
  } as const;
  const eventId = payload.turnId
    ? deterministicLifecycleEventId(`codex-turn-boundary:${sha256({
        workspaceId,
        projectId: projectId ?? null,
        actorId,
        sessionId: scope.sessionId ?? null,
        turnId: payload.turnId
      })}`)
    : randomUUID();
  if (store.snapshot().hookEvents.some((event) => event.id === eventId)) return;

  const receipt = createReceipt({
    workspaceId,
    projectId,
    actorId,
    sessionId: scope.sessionId,
    // Keep the existing hook receipt kind; the metadata carries the cheaper boundary subtype.
    // This avoids adding a new durable receipt kind for a host-local lifecycle distinction.
    toolName: "hub_hook_Stop",
    riskLevel: "read",
    status: "executed",
    completedAt: now,
    input: boundaryPayload,
    metadata: {
      ...boundaryPayload,
      ...(nativeSessionMetadata ?? {}),
      ...hookReceiptProvenance({
        eventName: "Stop",
        surface,
        task: ctx.payload.task ?? (ctx.flags.task ? String(ctx.flags.task) : undefined)
      })
    },
    idempotencyKey: `codex-turn-boundary:${eventId}`
  });
  attachHarnessTelemetry(receipt, payload);
  const persistedReceipt = store.appendReceipt(receipt);
  store.appendHookEvent({
    id: eventId,
    workspaceId,
    projectId,
    scope: projectId ? "project" : "global",
    actorId,
    surface,
    sessionId: scope.sessionId,
    runId: scope.runId,
    eventName: "Stop",
    decision: "record",
    reason: "Codex turn boundary recorded; the session remains open.",
    receiptId: persistedReceipt.id,
    payloadHash: sha256(boundaryPayload),
    createdAt: now,
    metadata: {
      ...boundaryPayload,
      ...(scope.taskId ? { taskId: scope.taskId } : {}),
      ...(nativeSessionMetadata ?? {})
    }
  });
  await flush(store);
}

async function resolveHarnessLifecycle(store: HookStore, ctx: HarnessLifecycleCtx): Promise<HarnessHookOutput> {
  const { surface, eventName, workspaceId, projectId, actorId, flags, payload } = ctx;
  const contextRequirements = contextReadRequirementsForCliCommand("", { eventName });
  if (ctx.hydrated !== true) {
    if (ctx.hydrateFailedHard === true) {
      recordLifecycleHydrationFailureBestEffort(store, ctx);
      return renderLifecycleHydrationFailure(eventName, surface);
    }
    try {
      await hydrate(store, { workspaceId, projectId }, contextRequirements
        ? contextReadHydrationOptions(contextRequirements)
        : { sections: lifecycleRefreshSections({ ...ctx, harness: flags.harness === true }) },
      hookHydrationDeadline(eventName));
    } catch {
      recordLifecycleHydrationFailureBestEffort(store, ctx);
      // Lifecycle hooks are session-safety boundaries: a nonzero exit can abort startup,
      // compaction, or closeout (and Stop can loop), so hydration failure must never hard-fail.
      return renderLifecycleHydrationFailure(eventName, surface);
    }
    markHookPhase("hydrate");
  }
  ctx.assertCurrentPrincipal?.(store.snapshot());
  if (contextRequirements) {
    try {
      enforceContextReadRequirements(store.snapshot(), contextRequirements, store.capabilities.backendKind,
        { workspaceId, projectId });
    } catch {
      recordLifecycleHydrationFailureBestEffort(store, ctx);
      return renderLifecycleHydrationFailure(eventName, surface);
    }
  }
  const hookScope = fleetHookScope(payload, flags, process.env);
  const { sessionId, runId, taskId: workflowTaskId } = hookScope;
  if (ctx.genuineSessionEnd === true && (surface !== "codex" || !sessionId)) {
    return {
      stdout: "",
      stderr: "[serai] ignored malformed Codex SessionEnd: expected surface=codex and a non-empty session_id.",
      exitCode: 0
    };
  }
  const installedCodexStop =
    surface === "codex" &&
    eventName === "Stop" &&
    ctx.genuineSessionEnd !== true &&
    flags.harness === true;
  const codexStopIsTurnBoundary = installedCodexStop && codexSessionEndDeliversCloseout();
  const codexStopFallbackCloseout = installedCodexStop && !codexStopIsTurnBoundary;
  // Demoting Stop to a turn boundary is only safe once SessionEnd can actually run. Codex trusts
  // hooks per event, and a newly wired SessionEnd has no trust record until the operator restarts
  // Codex and runs /hooks. Until then Stop keeps doing the full closeout and marks it provisional.
  if (codexStopIsTurnBoundary) {
    try {
      await persistCodexTurnBoundary(store, ctx, hookScope);
    } catch (error) {
      surfaceAuditPersistFailure("codex-turn-boundary", error);
    }
    return { stdout: "", exitCode: 0 };
  }
  const genuineSessionEndEventId = ctx.genuineSessionEnd === true && sessionId
    ? codexSessionCloseoutEventId({ workspaceId, projectId, actorId, sessionId, surface })
    : undefined;
  if (genuineSessionEndEventId && sessionId) {
    const lifecycleEvents = store.snapshot().hookEvents;
    if (
      lifecycleEvents.some((event) => event.id === genuineSessionEndEventId) ||
      codexStopFallbackCoversSessionEnd(lifecycleEvents, {
        workspaceId,
        projectId,
        actorId,
        sessionId,
        turnId: payload.turnId
      })
    ) {
      return { stdout: "", exitCode: 0 };
    }
  }
  // Identity parity with the PreToolUse path: the lifecycle input previously dropped the
  // parsed runId, so every closeout-minted skill outcome/attribution event persisted with
  // run_id NULL (live prod: 127/127 unattributed) and the promotion gate's
  // hasSucceededRunAttribution could never fire.
  const task = payload.task ?? (flags.task ? String(flags.task) : undefined);
  const baseTaskHint = payload.taskHint ?? payload.delegationTaskId ?? (flags.taskHint ? String(flags.taskHint) : undefined);
  // W0.3 F6: `baseTaskHint` falls back to `delegationTaskId` so a delegate lane's event is still
  // ATTRIBUTABLE — but that value is an opaque identifier, not a description of the work. Embedding
  // it would spend a full embed + ANN search on a UUID and report a real `annAttempted` row. The
  // semantic arm therefore sees only human-authored hint text.
  const semanticTaskHint = payload.taskHint ?? (flags.taskHint ? String(flags.taskHint) : undefined);
  const taskHint = eventName === "SessionStart" && payload.source === "compact"
    ? [baseTaskHint, "source:compact"].filter(Boolean).join(" ")
    : baseTaskHint;
  const goalId = payload.goalId !== undefined ? payload.goalId : goalIdFromFlag(flags.goal);
  const sessionIntent = payload.sessionIntent ?? (sessionIntentFromFlag(flags.intent));
  const toolName = payload.toolName ?? (flags.tool ? String(flags.tool) : undefined);
  const explicitLoadedSkillNames = payload.loadedSkillNames ?? (flags.loadedSkill ? String(flags.loadedSkill).split(",").map((item) => item.trim()).filter(Boolean) : undefined);
  // Claude Code's native Skill tool fires PostToolUse (the installed matcher includes `Skill`;
  // it did not on 2.1.206 in 2026-07, which is when this scan was added). The transcript the
  // hook already receives stays load-bearing on prompt/closeout boundaries: it gives the
  // boundary the session's complete loaded set and records a load whose PostToolUse fire was
  // missed. Parse it incrementally and union the derived loads with any explicit report.
  // Honesty rule: parsed-and-empty reports [] (licenses closeout ignore-scoring);
  // absent/unreadable transcript keeps undefined (unobservable sessions never score).
  let loadedSkillNames = explicitLoadedSkillNames;
  if (payload.transcriptPath && (eventName === "UserPromptSubmit" || eventName === "Stop" || eventName === "PreCompact")) {
    try {
      const transcriptCacheRoot = resolveSeraiCacheDir(payload.cwd ?? (flags.projectRoot ? String(flags.projectRoot) : process.cwd()));
      const scanned = collectTranscriptSkillLoads(payload.transcriptPath, {
        cacheDir: transcriptCacheRoot ? join(transcriptCacheRoot, "harness") : undefined,
        // Per-prompt fires ride the persisted offset (new bytes only); closeouts must
        // reach EOF so ignore-scoring never fires against a half-scanned transcript.
        maxPasses: eventName === "UserPromptSubmit" ? 1 : 32
      });
      if (scanned.reported) {
        loadedSkillNames = [...new Set([...(explicitLoadedSkillNames ?? []), ...scanned.slugs])];
      }
    } catch {
      // Fail-open: transcript capture must never break the lifecycle hook.
    }
    markHookPhase("transcript");
  }
  const loadedSkillSources = payload.loadedSkillSources;
  const usedCitationIds = payload.usedCitationIds ?? (flags.usedCitationIds ? String(flags.usedCitationIds).split(",").map((item) => item.trim()).filter(Boolean) : undefined);
  const retrievalReceiptId = payload.retrievalReceiptId ?? (flags.retrievalReceipt ? String(flags.retrievalReceipt) : undefined);
  const parsedSkillOutcomes = validateSkillOutcomes(
    payload.skillOutcomes ?? (flags.skillOutcomes ? parseMaybeJson(String(flags.skillOutcomes)) : undefined)
  );
  const sessionlessOutcomes = resolveSessionlessSkillOutcomes({
    eventName,
    skillOutcomes: parsedSkillOutcomes,
    sessionId,
    transport: "harness"
  });
  // Installed lifecycle hooks are fail-open for the event but fail-closed for unscoped ratings:
  // every downstream evaluation/persistence input sees undefined, so no usage, outcome, or
  // attribution row can be manufactured without a session identity.
  const skillOutcomes = sessionlessOutcomes.ok ? parsedSkillOutcomes : undefined;
  const withSessionlessOutcomeWarning = (out: HarnessHookOutput): HarnessHookOutput =>
    sessionlessOutcomes.ok
      ? out
      : {
          ...out,
          stderr: out.stderr
            ? `${out.stderr}\n[serai] ${sessionlessOutcomes.remediation}`
            : `[serai] ${sessionlessOutcomes.remediation}`
        };
  // Claude Code re-fires Stop with stop_hook_active:true after a stop-hook block — the primary
  // loop guard for D9 closeout enforcement (the persisted marker is the second, independent one).
  const stopHookActive = payload.stopHookActive === true;
  // W0.3: the arm decision is shared with the hook-event verb path (resolveSkillHintArmRequest) so
  // the two evaluators cannot drift on which events run it or what text gets embedded.
  // semanticTaskHint, NOT taskHint: a compact SessionStart appends a literal "source:compact"
  // marker to the hint, and embedding that would spend the arm's budget on a control token.
  const skillHintArm = resolveSkillHintArmRequest({ eventName, task, taskHint: semanticTaskHint });
  // Resolving tuning is a store round-trip, so pay it only for lifecycle branches named by the
  // core's shared consumer inventory. The provider gate remains only an ANN-arm preflight,
  // preserving skipped-no-provider without becoming a second, divergent needs-tuning predicate.
  const skillHintArmProviderReady = skillHintArm.eligible &&
    (Boolean(ctx.skillHintEmbedQuery) || remoteSkillHintEmbeddingEnabled());
  const lifecycleSnapshot = store.snapshot();
  let injectionInstalledSkillSlugs: ReadonlySet<string> | undefined;
  let injectionInstalledSkillPaths: ReadonlyMap<string, string> | undefined;
  let injectionInstalledSkillRoot: string | undefined;
  let injectionSkillHomeDir: string | undefined;
  if (
    (surface === "claude-code" || surface === "codex" || surface === "hermes" || surface === "openclaw") &&
    (eventName === "SessionStart" || eventName === "UserPromptSubmit" || eventName === "PostCompact" || eventName === "SubagentStart")
  ) {
    try {
      // C-OPT-prompt-hook-import-scan: a LITERAL specifier, so both bundles inline this
      // dependency-light probe. It used to be a computed `import-scan.js` specifier that loaded the
      // whole `@serai/core` barrel beside the bundle's own copy on every prompt (~184 ms p50).
      const { listInstalledSkillPathsForSurface, skillScanRootForSurface } = await import("./installed-skill-paths.js");
      const scanHomeDir = flags.homeDir ? String(flags.homeDir) : homedir();
      const flowlyPaths = (await import("./skill-roots.js")).hostFlowlyPathOptions(flags.homeDir);
      const installedPaths = listInstalledSkillPathsForSurface(scanHomeDir, surface, flowlyPaths);
      injectionInstalledSkillPaths = installedPaths;
      injectionInstalledSkillSlugs = new Set(installedPaths.keys());
      injectionInstalledSkillRoot = skillScanRootForSurface(scanHomeDir, surface, flowlyPaths);
      // The home the scan ran under, handed to core as a string so a pointer below it persists as
      // `~/…` wherever that home lives; core withholds any other absolute path (SKR-25-FU1).
      injectionSkillHomeDir = scanHomeDir;
    } catch {
      // Fail-open: a failed probe must not break the lifecycle hook.
    }
    markHookPhase("installed-skills");
  }
  const hookInputWithoutTuning = {
    workspaceId,
    projectId,
    actorId,
    surface,
    sessionId,
    runId,
    laneRole: lifecycleLaneRole(payload, process.env),
    eventName,
    taskId: workflowTaskId,
    task,
    taskHint,
    goalId,
    sessionIntent,
    toolName,
    toolInput: payload.toolInput,
    toolOutput: payload.toolOutput,
    // The host's working directory: repository-relative write policy already wants it, and the
    // A13 closeout identity is derived from the same value on the lifecycle receipt.
    cwd: payload.cwd ?? (flags.projectRoot ? String(flags.projectRoot) : undefined),
    usedCitationIds,
    retrievalReceiptId,
    fanOutGroupId: payload.fanOutGroupId,
    subagentSessionId: payload.subagentSessionId,
    loadedSkillNames,
    ...(injectionInstalledSkillSlugs ? {
      skillHintMaterialization: {
        installedSkillSlugs: injectionInstalledSkillSlugs,
        installedSkillRoot: injectionInstalledSkillRoot,
        installedSkillPaths: injectionInstalledSkillPaths,
        ...(injectionSkillHomeDir ? { homeDir: injectionSkillHomeDir } : {})
      }
    } : {}),
    loadedSkillSources,
    skillOutcomes,
    // SessionEnd owns one host-stable completion slot. Pass that identity into evaluation rather
    // than replacing only the hook event afterwards, so a retry after a partial non-atomic write
    // reuses the first attempt's Forge receipt and audit-row identities even without a verdict.
    ...(genuineSessionEndEventId ? { closeoutEventId: genuineSessionEndEventId } : {})
  } satisfies HookEvaluationInput;
  const executionPlan = planHookEvaluation(lifecycleSnapshot, hookInputWithoutTuning);
  const resolvedTuning = workspaceId && executionPlan.tuningNeed.kind === "consume"
    ? contextRequirements
      ? resolveContextReadTuning(lifecycleSnapshot, workspaceId)
      : await resolveWorkspaceTuning(store, workspaceId)
    : undefined;
  let executionContext = createHookExecutionContext(executionPlan, resolvedTuning);
  const lifecycleTuning = executionContext.tuning.kind === "resolved" ? executionContext.tuning.value : undefined;
  const benchCollector = newBenchTraceCollector(lifecycleTuning
    ? { kind: "consumed", tuningVersion: lifecycleTuning.tuningVersion }
    : { kind: "not-consumed" });
  if (benchCollector) executionContext = { ...executionContext, benchTrace: benchCollector };
  const hookInput = {
    ...hookInputWithoutTuning,
    tuning: lifecycleTuning
  } satisfies Parameters<typeof evaluateHookEvent>[1];
  markHookPhase("plan");
  // Closeout skill-outcome verdicts (Stop/PreCompact) may name a repo-local skill that is loaded
  // from `<boundRepo>/.agents/skills` but not registered in the hub — without the overlay that
  // verdict is dropped as an "unknown skill slug". The overlay statically pulls in import-scan.js,
  // which the slim hook bundle deliberately keeps out (dynamic-import pattern, mirroring the
  // SessionStart skill-sync probe below), so load it dynamically ONLY on the rare closeout that
  // actually carries outcomes. Fail-open: a scan miss falls through to the normal evaluation.
  // LOAD-REGRESSION-0925 F2: a lagging store (the local mirror) keeps this session's newest loads
  // and work outside its snapshot. The closeout's observed-evidence read unions them, and writes
  // observed rows only when the overlay proves it read every place they can sit. `undefined` on
  // every store whose snapshot is itself the authority.
  // UserPromptSubmit mints native load rows as well (review F3), so its ledger dedupe reads the
  // same union; only Stop/PreCompact hand it to the evaluation's observed-evidence read.
  const sessionRowsOverlay = eventName === "Stop" || eventName === "PreCompact" || eventName === "UserPromptSubmit"
    ? readSessionCloseoutOverlayOnStore(store, { workspaceId, sessionId })
    : undefined;
  const sessionCloseoutOverlay = eventName === "Stop" || eventName === "PreCompact" ? sessionRowsOverlay : undefined;
  if (sessionRowsOverlay) markHookPhase("closeout-overlay");
  let overlaidEvaluation: HookEvaluation | undefined;
  if (skillOutcomes && (eventName === "Stop" || eventName === "PreCompact")) {
    try {
      const overlayModuleName = "./" + "local-skill-outcome-overlay.js";
      const { evaluateHookWithLocalSkillOutcomeOverlay } = await import(overlayModuleName);
      overlaidEvaluation = evaluateHookWithLocalSkillOutcomeOverlay({
        dataset: store.snapshot(),
        hookInput,
        homeDir: flags.homeDir ? String(flags.homeDir) : homedir(),
        repoRoot: payload.cwd ?? (flags.projectRoot ? String(flags.projectRoot) : process.cwd()),
        // SKR-6 adoption call site: a rated SHIPPED bundle skill with no hub row is adopted here,
        // idempotently and under a deterministic id, so its outcome/usage/attribution rows persist
        // instead of being stripped. The `hook-stop`/`hook-precompact` diet already hydrates
        // `skills` + `skillUsage`, so this costs no extra hydration.
        store,
        benchTrace: benchCollector,
        ...(sessionCloseoutOverlay ? { hookOptions: { sessionCloseoutOverlay } } : {})
      });
    } catch {
      overlaidEvaluation = undefined;
    }
  }
  // W0.3 F10: SessionStart is arm-eligible by event NAME, but two of `evaluateHookEvent`'s branches
  // never look at the shortlist — a compact restore (postCompactRestoreEvaluation) and an event
  // with no matching harness profile (no-profile.record). Paying a remote embed + ANN search for a
  // result that is thrown away is pure hook latency, so those boots skip the arm with their own
  // counted reason instead.
  const armUnusedBoot = skillHintArm.eligible && (
    (eventName === "SessionStart" && payload.source === "compact") ||
    !findHarnessProfile(store.snapshot(), hookInput)
  );
  // W0.3 fix 1: the INSTALLED hook path now resolves the semantic hint arm itself. It stays dormant
  // unless the operator enabled it AND a remote embedding provider is configured (G0 — no
  // default-on flip), fails closed with no actor identity, and rides the split embed/search budget.
  // Without this the arm was reachable only from the `hub hook-event` verb, which installed hooks
  // never call.
  const hintPlan = skillHintArm.eligible
    ? await resolveSkillHintPlan({
        store,
        workspaceId,
        projectId,
        // Blank/absent is the explicit "unbound" sentinel the plan fails closed on (fix 4) — never
        // substitute a synthetic id, and never read identity back out of `sessionScope`.
        actorId: actorId ?? "",
        ...(skillHintArm.task ? { task: skillHintArm.task } : {}),
        ...(skillHintArm.lexicalOnly ? { lexicalOnly: true } : {}),
        ...(armUnusedBoot ? { armUnusedBoot: true } : {}),
        // The G0 off-switch is consulted only once the free provider gate has already passed, so an
        // unconfigured host neither pays the tuning round-trip nor loses its `skipped-no-provider`
        // label to a less specific one.
        ...(skillHintArmProviderReady ? { annArmEnabled: skillHintAnnArmEnabled(lifecycleTuning) } : {}),
        tuning: lifecycleTuning,
        sessionEvents: store.snapshot().hookEvents,
        ...(eventName === "UserPromptSubmit" && sessionId
          ? { sessionScope: { workspaceId, projectId, sessionId, actorId, surface } }
          : {}),
        ...(ctx.skillHintEmbedQuery ? { embedQuery: ctx.skillHintEmbedQuery } : {})
      })
    : undefined;
  if (hintPlan) markHookPhase("skill-hint-plan");
  const hubAdoptionNow = eventName === "SessionStart" && payload.source !== "compact" ? new Date() : undefined;
  const windowAuthorityCounts = hubAdoptionNow
    ? await resolveSessionStartHubAdoptionWindowAuthorityCounts(
        store,
        { workspaceId, projectId },
        { now: hubAdoptionNow }
      )
    : undefined;
  const hookEvaluationOptions: Omit<HookEvaluationOptions, "benchTrace"> = {
    plan: executionPlan,
    ...(hintPlan?.skillHintAnnCandidates.length ? { skillHintAnnCandidates: hintPlan.skillHintAnnCandidates } : {}),
    ...(hubAdoptionNow ? { hubAdoptionNow } : {}),
    ...(windowAuthorityCounts ? { windowAuthorityCounts } : {}),
    // autoskill-0912: a genuine session end (`hook-session-end`, Codex) is recorded under `Stop`
    // and is only stamped onto the event AFTER this evaluation, so the observed-closeout stamp
    // needs it here or the one transport that declares a real session end records nothing.
    ...(ctx.genuineSessionEnd === true ? { genuineSessionEnd: true as const } : {}),
    ...(sessionCloseoutOverlay ? { sessionCloseoutOverlay } : {})
  };
  const evaluation = attachSurfaceProvenance(
    overlaidEvaluation ?? await evaluateHookWithExternalAntiPatterns(store, hookInput, benchCollector, hookEvaluationOptions),
    flags.surfaceProvenance as EffectiveSurfaceResolution | undefined,
    actorId,
    store.snapshot().actors.find((actor) => actor.id === actorId && actor.workspaceId === workspaceId)?.surface
  );
  if (genuineSessionEndEventId) {
    // Stable event identity makes the host's existing atomic Stop checkpoint idempotent per
    // Codex session. The pre-evaluation lookup above avoids paying reflection/aggregation twice
    // in the common replay case; the atomic checkpoint remains the race-safe durability guard.
    evaluation.event.id = genuineSessionEndEventId;
    evaluation.event.metadata = {
      ...(evaluation.event.metadata ?? {}),
      lifecycleKind: CODEX_SESSION_CLOSEOUT_LIFECYCLE,
      genuineSessionEnd: true
    };
  } else if (codexStopFallbackCloseout) {
    // Until SessionEnd is trusted, installed Stop must retain the full closeout. Mark that work as
    // a provisional session closeout so a later genuine SessionEnd for the same final turn can
    // collapse it without suppressing fallback closeouts for earlier turns.
    const fallbackMetadata = {
      lifecycleKind: CODEX_SESSION_CLOSEOUT_LIFECYCLE,
      [CODEX_STOP_FALLBACK_CLOSEOUT_METADATA_KEY]: true,
      ...(payload.turnId ? { turnId: payload.turnId } : {})
    };
    evaluation.event.metadata = {
      ...(evaluation.event.metadata ?? {}),
      ...fallbackMetadata
    };
    if (evaluation.receipt) {
      evaluation.receipt.metadata = {
        ...(evaluation.receipt.metadata ?? {}),
        ...fallbackMetadata
      };
    }
  }
  markHookPhase("evaluate");
  attachFleetNativeSessionMetadata({ evaluation }, payload, hookScope, process.env);
  if (workflowTaskId && (eventName === "Stop" || eventName === "PreCompact")) {
    evaluation.event.metadata = { ...(evaluation.event.metadata ?? {}), taskId: workflowTaskId };
  }
  enqueueFailureSearchSignatureBestEffort(hookInput, payload.cwd ?? (flags.projectRoot ? String(flags.projectRoot) : process.cwd()));
  // M4: persist (or clear) an explicitly-supplied intent on a lifecycle event so a later
  // hook with no intent reuses the session-bound value (AD2).
  if (sessionIntent !== undefined && sessionId && (eventName === "SessionStart" || eventName === "UserPromptSubmit")) {
    store.setSessionIntentState({
      workspaceId,
      projectId,
      actorId,
      sessionId,
      intent: storedSessionIntentFromValue(sessionIntent, new Date().toISOString())
    });
  }
  // D9 bounded blocking Stop (claude-code only): decide BEFORE persisting so the blocked marker
  // lands on the hook event this persist appends — the once-per-session budget lives in the store.
  // Own try/catch: enforcement must fail open (non-blocking) without disturbing the persist path.
  let closeoutBlockReason: string | undefined;
  let activeYolo = false;
  try {
    activeYolo = activeYoloForInvocation(store.snapshot(), {
      workspaceId,
      projectId,
      actorId,
      surface,
      sessionId
    });
  } catch {
    activeYolo = false;
  }
  // Read once per Stop (any surface): the block decision consumes it below on claude-code, and the
  // persist spine uses it to suppress the non-blocking reminder for already-satisfied sessions.
  let sessionSignals: SessionCloseoutSignals | undefined;
  if (eventName === "Stop") {
    try {
      sessionSignals = await readSessionCloseoutSignalsOnStore(store, { workspaceId, sessionId });
    } catch (error) {
      if (isSessionCloseoutEvidenceUnavailable(error) && !activeYolo) throw error;
      sessionSignals = undefined;
    }
  }
  if (!activeYolo && surface === "claude-code" && eventName === "Stop") {
    try {
      const closeoutSnapshot = store.snapshot();
      const closeoutDecision = resolveCloseoutBlockDecision({
        dataset: closeoutSnapshot,
        // A13: the host identity a mid-run session re-key does not change. Supplied explicitly here
        // so the block budget follows the run even when the session's earlier events carry no
        // harness telemetry for `deriveCloseoutSessionIdentity` to recover it from.
        scope: {
          workspaceId,
          projectId,
          sessionId,
          actorId,
          surface,
          ...(payload.transcriptPath || payload.cwd
            ? {
                identity: {
                  ...(payload.transcriptPath ? { transcriptPath: payload.transcriptPath } : {}),
                  ...(payload.cwd ? { cwd: payload.cwd } : {})
                }
              }
            : {})
        },
        payloadLoadedSkillNames: loadedSkillNames,
        payloadSkillOutcomes: skillOutcomes,
        stopHookActive,
        sessionSignals,
        // Internal-testing stage rides an ALREADY-blocking closeout, so a missing hub-feedback
        // note costs no interruption of its own. Resolved here because this is where the
        // governing profile is reachable; the enforcement module stays dependency-light.
        testingStage: resolveTestingStage({
          profile: findHarnessProfile(closeoutSnapshot, {
            workspaceId,
            projectId,
            actorId,
            sessionId,
            surface,
            eventName: "Stop"
          }),
          activity: testingStageActivityForSession(closeoutSnapshot, { workspaceId, sessionId })
        })
      });
      if (closeoutDecision.blocked) {
        closeoutBlockReason = closeoutDecision.reason;
        evaluation.event.metadata = {
          ...(evaluation.event.metadata ?? {}),
          [CLOSEOUT_ENFORCEMENT_METADATA_KEY]: CLOSEOUT_ENFORCEMENT_BLOCKED
        };
      }
    } catch {
      closeoutBlockReason = undefined;
    }
  }
  markHookPhase("closeout-decision");
  // SessionStart's filesystem prewarm has its own atomic 600-token budget. Render it before
  // persistence and reuse the exact text below; only a normal SessionStart carries context for
  // this prewarm. Compact SessionStart is already finalized by the core restore renderer.
  let sessionStartInjectionResult: ReturnType<typeof buildHarnessContextInjectionResult> | undefined;
  // W0.2: the harness self-update verdict, resolved HERE rather than after the injection is
  // already rendered. It used to be computed below and appended to the finished text, which meant
  // the injection could not know that `hub update` had already run and not converged — and so the
  // skills nag underneath it recommended running it again. Emitting it at the same place as before
  // keeps the rendered order identical; only the decision now has the fact it needs.
  let sessionStartHarnessNudge: string | undefined;
  let sessionStartHarnessAttention: import("./harness-session-start.js").SessionStartHarnessAttention | undefined;
  // Resolved once, above the render, and re-read by the skills-sync branch below — see MAJOR-1.
  let sessionStartSkillsMode: string | undefined;
  if (
    (surface === "claude-code" || surface === "codex" || surface === "hermes" || surface === "openclaw") &&
    eventName === "SessionStart"
  ) {
    // Render the prewarm line FROM the hook's persisted selection (never a second, divergent
    // selection): the delivery observation below is finalized against `metadata.skillHints`,
    // so the two must be the same set or every persisted hint is recorded as dropped.
    const persistedPrewarmSkills = persistedPrewarmSkillsFromHookMetadata(evaluation.event.metadata);
    // hints.skillAdvertisementMode selects the render shape. It reads `lifecycleTuning`, which is
    // hoisted above and resolved at most once per hook — on this SessionStart branch unconditionally
    // (it already pays a dynamic import + disk scan) and on a prompt only when the semantic arm
    // could actually run. Its default is "hints", so an override-free workspace renders the
    // incumbent prewarm line byte-for-byte.
    const advertisementMode = resolveSkillAdvertisementMode(lifecycleTuning);
    // frame.sessionStartInjectionMaxTokens reads the SAME `lifecycleTuning` the advertisement mode
    // does — already resolved unconditionally on this SessionStart branch. Its default is the
    // builder's own INJECTION_TOKEN_CAP, so an override-free workspace renders identical bytes.
    const injectionTokenCap = resolveSessionStartInjectionMaxTokens(lifecycleTuning);
    // W0.2: the skills-artifact nags become ONE budgeted section instead of three unbudgeted
    // appends, so the facts behind that sentence have to exist before the render.
    // `harnessSessionStartNudge` is hoisted with them because its verdict decides whether a
    // `hub update*` verb is still a sensible recommendation at all.
    const skillsStateHome = flags.homeDir ? String(flags.homeDir) : homedir();
    const skillsStateFlowlyPaths = (await import("./skill-roots.js")).hostFlowlyPathOptions(flags.homeDir);
    const skillsStateProjectRoot = payload.cwd ?? (flags.projectRoot ? String(flags.projectRoot) : process.cwd());
    let sessionStartSkillsState: string | undefined;
    try {
      const sessionStartModuleName = "./" + "harness-session-start.js";
      const { harnessSessionStartUpdate, recordSessionStartHousekeeping } = await import(sessionStartModuleName) as typeof import("./harness-session-start.js");
      const harnessUpdate = harnessSessionStartUpdate(skillsStateHome, skillsStateProjectRoot, surface, payload.source, skillsStateFlowlyPaths);
      // HUBREV-P4: the full report is kept for `hub doctor`; the injection gets at most a pointer.
      recordSessionStartHousekeeping(skillsStateHome, surface, harnessUpdate, { projectRoot: skillsStateProjectRoot });
      sessionStartHarnessNudge = harnessUpdate.report;
      sessionStartHarnessAttention = harnessUpdate.attention;
    } catch (error) {
      if (runningFromHubCliBundle()) {
        throw hubCliBundleExternalRuntimeError("harness session-start helpers", "./harness-session-start.js", error);
      }
      throw error;
    }
    // Revise round 1 (review MAJOR-1): the `skillsMode` gate is restored. The first cut hoisted the
    // probes ABOVE the profile lookup and dropped the `else`, so a hub-owned workspace got a
    // `hub update` recommendation beside the hub's own sync summary — a verb that does not converge
    // anything in that mode — and `probeSkillSyncDrift` (which commits the local sync manifest)
    // started mutating state on a path that had never owned it. The profile lookup is a pure read
    // of the snapshot, so hoisting THAT is free; the probes stay behind it.
    sessionStartSkillsMode = findHarnessProfile(store.snapshot(), {
      workspaceId,
      projectId,
      actorId,
      sessionId,
      surface,
      eventName: "SessionStart",
      task,
      taskHint,
      goalId,
      sessionIntent
    })?.rules.skillsMode;
    if (sessionStartSkillsMode !== "hub-owned") {
      try {
        const skillSyncModuleName = "./" + "sync-skills.js";
        const { probeSkillSyncDrift, computeSkillProvenanceDrift } =
          await import(skillSyncModuleName) as typeof import("./sync-skills.js");
        const skillSyncSurface = surface === "claude-code" || surface === "codex" || surface === "hermes" || surface === "openclaw" ? surface : undefined;
        const skillDrift = probeSkillSyncDrift({ homeDir: skillsStateHome, ...skillsStateFlowlyPaths, ...(skillSyncSurface ? { surface: skillSyncSurface } : {}) });
        const provenance = computeSkillProvenanceDrift({ homeDir: skillsStateHome, ...skillsStateFlowlyPaths, ...(skillSyncSurface ? { surface: skillSyncSurface } : {}) });
        // W1-C: escalations come off the ledger rows the store ALREADY has in this snapshot —
        // no extra hub call on the SessionStart hot path (DESIGN §12 N4). The personal root comes
        // from the import-scan module this branch already warmed, so nothing new lands on the
        // per-tool-call hook path.
        const importScanForRoot = await import("./" + "import-scan.js") as typeof import("./import-scan.js");
        const personalSkillRoot = importScanForRoot.skillScanRootForSurface(skillsStateHome, "codex");
        const escalated = personalSkillRoot
          ? summarizeEscalatedPersonalSkillSync(store.snapshot().skillSyncStates ?? [], {
            personalRoot: personalSkillRoot,
            workspaceId,
            projectId
          })
          : undefined;
        sessionStartSkillsState = renderSessionStartSkillsState({
          ...(skillDrift.drifted ? { localChanges: skillDrift.changes } : {}),
          divergedSlugs: provenance.diverged.map((entry) => entry.slug),
          unstampedSlugs: provenance.unstamped.map((entry) => entry.slug),
          autoUpdateIncomplete: harnessNudgeReportsAutoUpdateIncomplete(sessionStartHarnessNudge),
          ...(escalated ? { escalated } : {}),
          surface
        });
      } catch (error) {
        if (runningFromHubCliBundle()) {
          throw hubCliBundleExternalRuntimeError("harness skill-sync probe", "./sync-skills.js", error);
        }
        // Fail-open: skill drift hints must never break lifecycle hooks.
      }
    }
    sessionStartInjectionResult = buildHarnessContextInjectionResult(evaluation.context, {
      installedSkillSlugs: injectionInstalledSkillSlugs,
      installedSkillPaths: injectionInstalledSkillPaths,
      ...(injectionInstalledSkillRoot ? { installedSkillRoot: injectionInstalledSkillRoot } : {}),
      ...(injectionSkillHomeDir ? { installedSkillHomeDir: injectionSkillHomeDir } : {}),
      advertisementMode,
      injectionTokenCap,
      ...(sessionStartSkillsState ? { skillsState: sessionStartSkillsState } : {}),
      // `resume`/`compact` restore or summarise the transcript, so the briefing the agent already
      // read is still in context and the one-liner suffices. `startup` and `clear` both start from
      // an empty window and get it in full (see shouldFoldTestingStageBriefing).
      ...(shouldFoldTestingStageBriefing(payload.source) ? { foldTestingStageBriefing: true } : {}),
      ...(persistedPrewarmSkills ? { prewarmSkills: persistedPrewarmSkills } : {})
    });
    if (evaluation.context) {
      stampHarnessEvidenceDelivery(evaluation, sessionStartInjectionResult);
      finalizeSkillHintDeliveryOnHookEvaluation(evaluation, {
        channels: {
          "filesystem-injection": {
            deliveredSkillSlugs: sessionStartInjectionResult.skillHintDelivery.deliveredSkillSlugs,
            ...(sessionStartInjectionResult.skillHintDelivery.dropReason
              ? { dropReason: sessionStartInjectionResult.skillHintDelivery.dropReason }
              : {})
          }
        }
      });
    }
  }
  // W0.3 F5: stamped AFTER the SessionStart delivery finalize above and before persistence. The
  // stamp derives candidateCounts.selected / selectedSkillIds from `metadata.skillHintDelivery`,
  // which only exists once delivery is finalized — stamping earlier made the installed SessionStart
  // (the one hook path that actually observes what it rendered) persist a pre-delivery `selected`
  // and never a `delivered` set. Every other path is unaffected: it has no delivery to observe.
  if (hintPlan) stampSkillHintPlanTelemetryOnHookEvaluation(evaluation, hintPlan.telemetry);
  markHookPhase("render");
  try {
    attachHarnessTelemetry(evaluation.receipt, payload);
    // dogfood-recon R11: stamp the doctor --probe nonce onto the lifecycle receipt so
    // `hub doctor --probe` can PROVE this hook actually fired (not just that it is
    // installed). No-op when SERAI_PROBE_NONCE is unset/blank -> zero change to normal runs.
    const home = flags.homeDir ? String(flags.homeDir) : homedir();
    const probeNonce = process.env.SERAI_PROBE_NONCE?.trim() || readArmedDoctorProbeNonce(home);
    if (probeNonce && evaluation.receipt) {
      evaluation.receipt.metadata = { ...evaluation.receipt.metadata, probeNonce };
    }
    persistEvaluation(store, evaluation, {
      onSkillReflectionLane: await loadSkillReflectionHandler(evaluation),
      transport: "cli",
      loadedSkillNames,
      loadedSkillSources,
      skillOutcomes,
      deferSkillCloseoutUntilWork:
        eventName === "Stop" &&
        ctx.genuineSessionEnd !== true &&
        !(surface === "codex" && flags.harness !== true),
      genuineSessionEnd: ctx.genuineSessionEnd,
      // B-SKILLEV-ASK-CAP NIT(1): only renderClaudeCodeStop shows the closeout reminder; this path
      // answers every other surface's Stop with empty stdout, so it must not spend a repair ask —
      // a bare codex Stop carries no harness telemetry for the core to infer that from.
      ...(eventName === "Stop" && surface !== "claude-code" ? { closeoutReminderDelivered: false } : {}),
      sessionCloseoutSignals: sessionSignals,
      sessionCloseoutOverlay: sessionRowsOverlay,
      tuning: lifecycleTuning
    });
    markHookPhase("persist");
    if (
      surface === "hermes" &&
      eventName === "PostToolUse" &&
      toolName === "skill_manage" &&
      payload.hermesSkillPendingId &&
      evaluation.receipt &&
      actorId
    ) {
      try {
        const moduleName = "./" + "hermes-skill-loop.js";
        const { ingestHermesSkillPendingOnStore } = await import(moduleName);
        ingestHermesSkillPendingOnStore(store, {
          homeDir: flags.homeDir ? String(flags.homeDir) : homedir(),
          hermesHome: (await import("./skill-roots.js")).hostFlowlyPathOptions(flags.homeDir).hermesHome,
          pendingId: payload.hermesSkillPendingId,
          workspaceId,
          projectId,
          actorId,
          sessionId,
          sourceReceiptId: evaluation.receipt.id,
          modelName: payload.model
        });
      } catch (error) {
        // Best-effort transport: the canonical PostToolUse receipt must still
        // flush even when a malformed/missing pending record cannot be ingested.
        // SessionStart recovery will retry the untouched outbox item.
        surfaceAuditPersistFailure("hermes-skill-pending-ingest", error);
      }
    }
    if (
      surface === "hermes" &&
      (eventName === "SessionStart" || eventName === "PostToolUse") &&
      evaluation.receipt &&
      actorId
    ) {
      try {
        const moduleName = "./" + "hermes-skill-loop.js";
        const {
          recoverHermesSkillPendingOutboxOnStore,
          reconcileHermesSkillPendingDecisionsOnStore
        } = await import(moduleName);
        const homeDir = flags.homeDir ? String(flags.homeDir) : homedir();
        const { hermesHome } = (await import("./skill-roots.js")).hostFlowlyPathOptions(flags.homeDir);
        if (eventName === "SessionStart") {
          recoverHermesSkillPendingOutboxOnStore(store, {
            homeDir,
            hermesHome,
            workspaceId,
            projectId,
            actorId,
            sessionId,
            sourceReceiptId: evaluation.receipt.id,
            modelName: payload.model,
            limit: 20
          });
        }
        await reconcileHermesSkillPendingDecisionsOnStore(store, {
          homeDir,
          hermesHome,
          workspaceId,
          projectId,
          actorId,
          sessionId,
          limit: 20,
          // The intent receipt is the durability boundary. Flush it before invoking
          // Hermes so restart recovery can distinguish a planned transition from an
          // ungoverned local mutation.
          flushBeforeExecute: async () => flush(store)
        });
      } catch (error) {
        // The hook remains fail-open; pending JSON stays recoverable and any planned
        // transition receipt is retried on the next bounded lifecycle boundary.
        surfaceAuditPersistFailure("hermes-skill-pending-reconcile", error);
      }
    }
    // Commit context artifacts and their retrieval receipt before a trace referring to that id.
    await flush(store);
    await persistBenchTraces(store, benchCollector);
  } catch (err) {
    // Best-effort persistence: never block the lifecycle, but surface the failure
    // so a silently-dropped receipt/hook-event is diagnosable.
    surfaceAuditPersistFailure("lifecycle", err);
  }

  if (
    (surface === "claude-code" || surface === "codex" || surface === "hermes" || surface === "openclaw") &&
    (eventName === "SessionStart" || eventName === "UserPromptSubmit" || eventName === "PostToolUse" || eventName === "PostCompact" || eventName === "SubagentStart")
  ) {
    // Inject scope/goal/governance into the session via additionalContext. Codex
    // consumes the same shape as Claude Code (dogfood-recon R9); the Hermes/OpenClaw
    // automation runtimes consume it too now that they ride --harness — previously a
    // hermes lifecycle fire fell through to the empty default and the model went in blind.
    const metadataContext = typeof evaluation.event.metadata?.additionalContext === "string"
      ? evaluation.event.metadata.additionalContext.trim()
      : "";
    let injection = eventName === "SessionStart"
      ? [
          sessionStartInjectionResult?.text ?? buildHarnessContextInjection(evaluation.context, {
            installedSkillSlugs: injectionInstalledSkillSlugs,
            installedSkillPaths: injectionInstalledSkillPaths,
            ...(injectionInstalledSkillRoot ? { installedSkillRoot: injectionInstalledSkillRoot } : {}),
            ...(injectionSkillHomeDir ? { installedSkillHomeDir: injectionSkillHomeDir } : {}),
            // Same workspace budget on the fallback render, so a surface that skipped the branch
            // above cannot silently fall back to a different ceiling than the one it was tuned to.
            injectionTokenCap: resolveSessionStartInjectionMaxTokens(lifecycleTuning)
          }),
          metadataContext
        ].filter(Boolean).join("\n\n")
      : eventName === "UserPromptSubmit"
      ? metadataContext
      : metadataContext;
    if (eventName === "SessionStart" && actorId) {
      const proxyAdvertisement = buildSessionStartProxyAdvertisement(store, {
        workspaceId,
        projectId,
        actorId,
        surface
      });
      if (proxyAdvertisement) injection = `${injection}\n\n${proxyAdvertisement}`;
    }
    // Harness self-update: at SessionStart only (a stale harness can't load
    // mid-session, so per-prompt nagging is noise), auto-heal Serai's own stale
    // copies and surface what needs the user. Fail-open — never break the hook.
    if (eventName === "SessionStart") {
      const sessionStartModuleName = "./" + "harness-session-start.js";
      let sessionStartModule: typeof import("./harness-session-start.js");
      try {
        sessionStartModule = await import(sessionStartModuleName);
      } catch (error) {
        if (runningFromHubCliBundle()) {
          throw hubCliBundleExternalRuntimeError("harness session-start helpers", sessionStartModuleName, error);
        }
        throw error;
      }
      const { renderSessionStartHousekeepingPointer, renderSkillsSyncSummary, runHermesSessionGlobalSkillPull, runHubOwnedSessionSkillSync } = sessionStartModule;
      const home = flags.homeDir ? String(flags.homeDir) : homedir();
      // HUBREV-P4: the self-update report was appended here in full and unbudgeted. It is recorded
      // for `hub doctor` above; the injection keeps one pointer line, and only when someone must act.
      const housekeepingPointer = renderSessionStartHousekeepingPointer(sessionStartHarnessAttention);
      if (housekeepingPointer) injection = `${injection}\n\n${housekeepingPointer}`;
      // The SAME `skillsMode` the skills-state decision above read, not a second lookup: two
      // `findHarnessProfile` calls over the same snapshot could not diverge today, but a single
      // resolved value is what makes "the probes ran iff this branch is the else" checkable.
      if (sessionStartSkillsMode === "hub-owned") {
        // Hub-owned: `renderSkillsSyncSummary` IS the state report for this mode, and the local
        // drift/provenance probes deliberately did not run (review MAJOR-1). On this path the sync
        // happens after the render, so the summary stays an append; the live `session-start
        // --harness` path syncs BEFORE the render and passes the summary into the builder as a
        // budgeted `skills-state` section (see handlers/session.ts).
        const summary = await runHubOwnedSessionSkillSync({ workspaceId, projectId, actorId, surface, homeDir: home, ...(await import("./skill-roots.js")).hostFlowlyPathOptions(flags.homeDir) });
        injection = `${injection}\n\n${renderSkillsSyncSummary(summary)}`;
      } else {
        if (surface === "hermes") {
          const summary = await runHermesSessionGlobalSkillPull({ workspaceId, projectId, actorId, homeDir: home });
          injection = `${injection}\n\n${renderSkillsSyncSummary(summary)}`;
        }
        // W0.2: the local-drift and provenance-drift nags used to be rendered and appended HERE,
        // outside the token cap, one sentence each and occasionally contradicting the auto-update
        // line above them. They are now probed before the render and collapsed into the single
        // budgeted `skills-state` section, ranked below `skill-prewarm` — so the injection says
        // which skill to load first, and says "your copies are stale" only if there is room.
      }
    }
    return copyContextDeliverySource(sessionStartInjectionResult, attachHookExecutionContext(
      withSessionlessOutcomeWarning(renderHarnessContext(eventName, injection, surface)),
      executionContext
    ));
  }
  if (surface === "claude-code" && eventName === "Stop") {
    // Non-blocking by default: the closeout already ran server-side (the enforcement);
    // hard-blocking a Stop risks a stop->block->stop loop. D9: under the opt-in block_once
    // mode this may spend the session's single block — resolveCloseoutBlockDecision
    // double-guards the bound (stop_hook_active + the persisted marker), so the second
    // Stop always falls through non-blocking.
    // STOP-REM-1: the ADVISORY reminder leaves on `additionalContext`, which Claude Code
    // answers as a new turn — so it re-fires Stop too. `stopHookActive` is the same guard-1
    // flag the block decision above already trusts; handing it to the renderer bounds the
    // advisory path to one turn even when the once-per-session marker never persisted.
    return attachHookExecutionContext(withSessionlessOutcomeWarning(
      renderClaudeCodeStop(
        closeoutBlockReason !== undefined,
        closeoutBlockReason ?? evaluation.reason,
        evaluation,
        { stopHookActive }
      )
    ), executionContext);
  }
  return attachHookExecutionContext(withSessionlessOutcomeWarning({ stdout: "", exitCode: 0 }), executionContext);
}

// --- Personal-tree sync escalations (W1-C; DESIGN §12 N4) ------------------------

/** One `skill_sync_state` ledger row, typed off the dataset so no new core export is needed. */
type SkillSyncLedgerRow = HubDataset["skillSyncStates"][number];

/**
 * Escalations waiting on a human in the PERSONAL skill tree (`~/.agents/skills`).
 *
 * DESIGN §12 N4: the escalation state of record is the ledger row itself —
 * `skill_sync_state.status = "conflict"` — with `lastSyncedAt` as the escalation time. There is
 * no `sync-conflict` work-item kind yet and the state line deliberately reads the ledger, not the
 * work items.
 *
 * Rows are filtered to the personal root by `rootPath` (the planner stores
 * `dirname(sourcePath)`, i.e. `~/.agents/skills/<slug>`), so a repo-tree or claude-code-tree
 * conflict is never counted against the tree the daemon's watcher actually owns. Pure and
 * snapshot-driven: the caller passes rows the store already hydrated, so this costs no hub call
 * on the SessionStart hot path. `personalRoot` is an argument rather than a `codexUserSkillRoot`
 * call so this module never gains a static import of `onboard.ts`, which would land on every
 * per-tool-call hook's cold start.
 */
export function summarizeEscalatedPersonalSkillSync(
  rows: readonly SkillSyncLedgerRow[],
  scope: { personalRoot: string; workspaceId: string; projectId?: string }
): { count: number; oldestAt?: string } | undefined {
  const personalRoot = resolve(scope.personalRoot);
  const withinPersonalRoot = (rootPath: string): boolean => {
    const resolved = resolve(rootPath);
    return resolved === personalRoot || resolved.startsWith(`${personalRoot}${sep}`);
  };
  // Revise round 1 (review MINOR-3): count distinct SLUGS, not ledger rows. One slug can legitimately
  // carry both a global row and a project row in the same workspace — both in scope — and reporting
  // that as "2 escalated" would overstate the queue. DESIGN §11 S8 reasons in per-slug ceilings, so
  // the slug is the unit the operator is being asked about.
  const escalatedSlugs = new Set<string>();
  let oldestMs = Number.POSITIVE_INFINITY;
  let oldestAt: string | undefined;
  for (const row of rows) {
    if (row.status !== "conflict") continue;
    // The SAME scoping predicate the skill-sync planner itself uses (packages/core skill-sync.ts
    // `inScope`): a global row applies everywhere, a project row only inside its own project.
    if (row.workspaceId !== scope.workspaceId) continue;
    if (row.scope !== "global" && row.projectId !== scope.projectId) continue;
    if (!withinPersonalRoot(row.rootPath)) continue;
    escalatedSlugs.add(row.slug);
    const at = Date.parse(row.lastSyncedAt);
    if (Number.isFinite(at) && at < oldestMs) {
      oldestMs = at;
      oldestAt = row.lastSyncedAt;
    }
  }
  if (escalatedSlugs.size === 0) return undefined;
  // Revise round 1 (review MAJOR-2): NO epoch sentinel. The first cut returned
  // `new Date(0).toISOString()` when nothing parsed, and the renderer dutifully aged it to
  // `oldest 20708d` — a fabricated 56-year-old escalation. `oldestAt` is optional and simply absent
  // when no row carried a parseable time; the renderer already has a count-without-age branch.
  return { count: escalatedSlugs.size, ...(oldestAt ? { oldestAt } : {}) };
}

// --- Internal-error fallback (fail open for PreTool, closed for PermissionRequest) -

/** A process-local proof built from authenticated scope, never harness payload or CLI flags. */
export type AuthenticatedHookAdvisory = (surface: AgentSurface) => boolean;

/**
 * Admit the current principal before remembering YOLO. Keep the admitted mode rows so a later
 * store outage cannot invent a gate, but re-evaluate expiry when the fallback is actually used.
 * A successful later read also rechecks principal admission and current mode/revocation state.
 */
export function captureAuthenticatedHookAdvisory(
  store: Pick<HookStore, "snapshot">,
  scope: HookScope,
  surface: AgentSurface,
  sessionId?: string
): AuthenticatedHookAdvisory | undefined {
  if (!scope.actorId || !scope.assertCurrentPrincipal || scope.identityUnverified || scope.identityUnbound || scope.repoUnbound) return undefined;
  try {
    const snapshot = store.snapshot();
    if (!snapshot.actors.some((actor) => actor.id === scope.actorId && actor.workspaceId === scope.workspaceId)) return undefined;
    scope.assertCurrentPrincipal(snapshot);
    const input = { workspaceId: scope.workspaceId, projectId: scope.projectId, actorId: scope.actorId, surface, sessionId };
    if (!activeYoloForInvocation(snapshot, input)) return undefined;
    // Only mode rows need a stable copy; copying a full workspace on every hook is expensive.
    const admitted = { ...snapshot, harnessProfiles: structuredClone(snapshot.harnessProfiles), toolTrustPresets: structuredClone(snapshot.toolTrustPresets) };
    const assertPrincipal = scope.assertCurrentPrincipal;
    return (requestedSurface) => {
      if (requestedSurface !== surface) return false;
      let current: HubDataset;
      try { current = store.snapshot(); } catch { return activeYoloForInvocation(admitted, input); }
      try {
        assertPrincipal(current);
        return activeYoloForInvocation(current, input);
      } catch { return false; }
    };
  } catch { return undefined; }
}

export function renderHarnessInternalError(command: string, surface: AgentSurface, error: unknown, advisory?: AuthenticatedHookAdvisory): HarnessHookOutput {
  const eventName = harnessEventByCommand[command];
  if (!(error instanceof HookPrincipalAdmissionError) && (eventName === "PreToolUse" || eventName === "PermissionRequest") && advisory?.(surface)) {
    return { stdout: "", exitCode: 0, stderr: redactAgentVisibleText(`[serai] ${safeHarnessErrorMessage(error)}; YOLO mode active, so Serai abstains. Control-plane decision unavailable; audit may be incomplete.`) };
  }
  const reason = redactAgentVisibleText(
    `Serai harness internal error; retry or route this action through the hub. ${safeHarnessErrorMessage(error)}`
  );
  if (eventName === "PreToolUse") {
    return renderPreToolOutput(surface, {
      permission: "ask",
      category: "internal-error",
      reason,
      requiredAction: "route_tool_through_hub",
      persist: false
    });
  }
  if (eventName === "PermissionRequest") {
    // Fail closed: an internal error must not silently allow the native prompt through.
    return renderCodexPermissionRequest({ permission: "deny", category: "internal-error", reason, persist: false });
  }
  return { stdout: "", exitCode: 1, stderr: reason };
}

/**
 * The surface a deadline renders for: the installed `--surface` flag, else the trusted runtime
 * surface from the environment (a Codex hook installed without `--surface` must still get a
 * Codex-shaped block, not a Claude-shaped ask Codex would ignore), else Claude Code.
 */
export function hookDeadlineSurface(flags: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): AgentSurface {
  if (flags.surface !== undefined && flags.surface !== null && String(flags.surface).trim()) {
    try {
      return assertSurface(String(flags.surface));
    } catch {
      // fall through to the environment
    }
  }
  return detectInvokingSurface(env) ?? "claude-code";
}

/**
 * HUBREV-P4: what a hook emits when its in-process budget (`hook-budgets.ts`) runs out before
 * the governed resolution finishes. Both entrypoints (`hub-hook` and the full `hub` adapter)
 * render through here, so a deadline degrades byte-identically on either path.
 *
 * - PreToolUse / PermissionRequest keep the posture contract the catch in
 *   `resolveHarnessHookOutput` already enforces for an internal fault: an active YOLO mode
 *   abstains with a degradation diagnostic after authenticated scope admission; otherwise the
 *   internal-error decision renders (ask on Claude Code/Hermes, block/deny on Codex).
 * - SessionStart emits one `Serai scope:` line that says bootstrap did NOT complete, so the
 *   agent follows the session contract's fallback and calls `hub session-start` itself.
 * - Every other event is advisory context: nothing on stdout, exit 0, a stderr note.
 *
 * A deadline before authenticated advisory capture keeps the binding fallback. Raw scope hints
 * and an unauthenticated snapshot never prove YOLO authority.
 */
export function renderHarnessHookDeadline(
  _store: Pick<HookStore, "snapshot"> | undefined,
  params: {
    command: string;
    surface: AgentSurface;
    budgetMs: number;
    /** Legacy scope hints cannot establish authenticated advisory authority. */
    scope?: { workspaceId?: string; projectId?: string; actorId?: string; sessionId?: string };
    advisory?: AuthenticatedHookAdvisory;
  }
): HarnessHookOutput {
  const event = hookBudgetEventForCommand(params.command);
  const policy = event ? HOOK_EVENT_BUDGETS[event].onTimeout : "fail-open";
  const label = event ?? params.command;
  const exceeded = `${label} hook exceeded its ${params.budgetMs}ms budget`;
  if (policy === "binding-posture" || policy === "fail-closed") {
    return renderHarnessInternalError(params.command, params.surface, new Error(exceeded), params.advisory);
  }
  if (policy === "bootstrap-incomplete") {
    const seconds = Math.max(1, Math.round(params.budgetMs / 1000));
    const line = `Serai scope: bootstrap=incomplete — SessionStart exceeded its ${seconds}s budget, so no Serai context was injected. `
      + `Call \`hub session-start --surface ${params.surface} --json\` once (MCP: hub_session_start) before governed work.`;
    return { ...renderHarnessContext("SessionStart", line, params.surface), stderr: `[serai] ${exceeded}; bootstrap deferred to the agent.` };
  }
  return { stdout: "", exitCode: 0, stderr: `[serai] ${exceeded}; skipped (fail-open).` };
}

// --- Local-first mirror finalize (post-resolve, best-effort) ----------------------

/**
 * Why this SessionStart must leave the mirror snapshot alone, or `undefined` when it may publish
 * (REFRESH-TIMEOUT-0925 F4). The SessionStart publish replaces `snapshot.json` with whatever the
 * network store holds, so it only publishes what this hydration actually read:
 *
 * - A degraded hydration kept last-known-good rows only in memory, which in a fresh hook process is
 *   nothing. Publishing would empty those facets for every hook in the session; the daemon's last
 *   good snapshot stays instead.
 * - A snapshot that carries a facet forward (`staleFacets`, a carry-forward facet) holds that
 *   facet's last rows actually read. SessionStart writes no marker and the hook does not track
 *   which facets its hydration read for this scope (the slim bin reads unsectioned, the oclif fast
 *   path reads the SESSION_BOOT_READ diet, which omits retrieval and the Forge window), so it could
 *   only drop the marker and replace those rows with unread ones. The sync daemon owns the marker:
 *   it clears it after a successful read and republishes.
 *
 * Header probe only: the multi-MB dataset is never parsed on this path.
 */
export function sessionStartMirrorPublishWithheld(store: Pick<HookStore, "lastHydrationDegrade">, mirrorDir: string): string | undefined {
  const degraded = [...new Set(store.lastHydrationDegrade?.facets ?? [])].sort();
  if (degraded.length > 0) {
    return `SessionStart kept the mirror snapshot: hydration degraded ${degraded.join(",")}.`;
  }
  const carryForward: readonly string[] = MIRROR_CARRY_FORWARD_FACETS;
  const carried = [...new Set(readMirrorSnapshotStaleFacets(mirrorDir)
    .map(({ facet }) => facet)
    .filter((facet) => carryForward.includes(facet)))].sort();
  if (carried.length > 0) {
    return `SessionStart kept the mirror snapshot: it carries ${carried.join(",")} forward until the sync daemon reads them.`;
  }
  return undefined;
}

/**
 * Local-first mirror maintenance, run after a harness hook resolves and before
 * the process exits. Best-effort and never throws — a hook must not fail on cache
 * I/O. On the SessionStart seed (`hook-start`, which runs on the network store) it
 * persists a fresh project-scoped snapshot so the rest of the session reads warm.
 * Then it registers this scope and ensures the persistent sync daemon is up (P2):
 * one long-lived process multiplexes every enrolled scope — Realtime pull + outbox
 * drain — off the hot path, superseding the per-hook one-shot tick.
 */
export async function finalizeHookMirror(
  store: HookStore,
  command: string,
  surface: AgentSurface,
  scope: { workspaceId: string; projectId?: string },
  projectRoot: string = process.cwd(),
  executionContext?: HookExecutionContext,
  dependencies: { ensureSyncDaemon?: typeof ensureSyncDaemon } = {}
): Promise<void> {
  try {
    if (!scope.workspaceId) return;
    const mirrorDir = resolveSeraiCacheDir(projectRoot);
    if (!mirrorDir) return;
    if (command === "hook-start" && store.capabilities.backendKind !== "mirror") {
      // SessionStart already paid a hydration; project + persist it so every
      // subsequent hook this session boots warm from disk — unless that would publish
      // rows this hydration never read (sessionStartMirrorPublishWithheld). Resolve the
      // workspace tuning identically to the sync daemon (sync-daemon.ts) so an
      // override-bearing workspace gets the same tuningVersion + contractHash from either
      // writer — otherwise last-writer divergence corrupts the shared cache header.
      const withheld = sessionStartMirrorPublishWithheld(store, mirrorDir);
      if (withheld) {
        writeSync(2, `[serai] ${redactAgentVisibleText(withheld)}\n`);
      } else {
        const projectionVersion = MIRROR_PROJECTION_VERSION;
        if (executionContext?.tuning.kind !== "resolved") {
          throw new Error("SessionStart mirror finalization requires the invocation-owned tuning snapshot.");
        }
        const tuningVersion = executionContext.tuning.value.tuningVersion;
        persistMirrorSnapshot(mirrorDir, store.snapshot(), { workspaceId: scope.workspaceId, projectId: scope.projectId }, {
          projectionVersion,
          tuningVersion,
          contractHash: mirrorSnapshotContractHash({ projectionVersion, tuningVersion })
        });
      }
    }
    // Register the scope and (re)spawn the daemon when it is down. Cheap and best-effort.
    //
    // The daemon's own O_EXCL acquire is the single-flight guard for daemons that REACH it —
    // a redundant spawn that gets there just exits. It is not a guard against a spawn that
    // never arrives: behind a tsx cold start a loser can wedge in the ESM bootstrap before
    // any Serai code runs, and having written no pidfile it is then invisible to every
    // pidfile-shaped recovery path we have (reapBenchDaemonHome, the honest-heartbeat wedge
    // detector). So the cheap refusals have to happen HERE, before spawning.
    //
    // `homeDir` is resolved and passed explicitly rather than left to ensureSyncDaemon's
    // `homedir()` fallback: this path runs under whatever `HOME` the caller exported, and a
    // bench harness that points HOME at a throwaway directory then deletes it used to strand
    // daemons for days (2026-07-30 → 2026-08-03). Explicit means the guard can see it.
    //
    // Every mirror-mode hook runs this, so it is also the rate-limited registration touch: while a
    // live daemon holds a registration younger than DEFAULT_SYNC_SCOPE_REFRESH_TTL_MS it returns
    // after file reads alone, and a dead daemon is re-registered and respawned through the contained
    // cooldown. A process that opted out with SERAI_SYNC_DAEMON=0 does neither, yet its writes
    // still queue in the outbox. Say so, at most every few minutes, instead of stranding them
    // silently (SYNCDAEMON-0924-IDLE).
    // Only the hosted store is "the network fallback": a recorded JSONL/SQLite store, the demo
    // runtime and the in-memory store are not mirrors either, but there is nothing for a daemon
    // to pull for them, so they must not register a scope or spawn one on every lifecycle fire.
    const coldLifecycleFallback = store.capabilities.backendKind === "supabase"
      && (command === "hook-prompt" || command === "hook-posttool" || command === "hook-stop");
    if (command === "hook-start" || process.env.SERAI_STORE_MODE === "mirror" || coldLifecycleFallback) {
      const daemonHomeDir = homedir();
      const daemonScope = { cacheDir: mirrorDir, workspaceId: scope.workspaceId, projectId: scope.projectId };
      if (shouldEnsureSessionSyncDaemon({ homeDir: daemonHomeDir })) {
        // Awaited on purpose: hub-hook calls process.exit right after the response, so an
        // un-awaited ensure would be killed before it registers or spawns. ensureSyncDaemon's
        // cooldown makes the common call a cheap no-op.
        await (dependencies.ensureSyncDaemon ?? ensureSyncDaemon)({ surface, homeDir: daemonHomeDir, scope: daemonScope });
      } else {
        const note = takeUnsupervisedOutboxNote({ homeDir: daemonHomeDir, scope: daemonScope });
        if (note) writeSync(2, `[serai] ${redactAgentVisibleText(note)}\n`);
      }
    }
  } catch {
    // Best-effort: an unwritable cache dir or a failed spawn must never fail a hook.
  }
}

// --- Top-level orchestration ------------------------------------------------------

/**
 * Dispatch a resolved scope + parsed payload to the per-event resolver, wrapped in
 * the fail-closed internal-error render. I/O-free + store-by-parameter, so it unit
 * tests in-process against a fresh dataset. The full `hub` CLI adapter and the slim
 * `hub-hook` bin both reach the governed decision through here.
 */
export async function resolveHarnessHookOutput(
  store: HookStore,
  params: {
    command: string;
    surface: AgentSurface;
    scope: HookScope;
    payload: HarnessHookPayload;
    flags: Record<string, unknown>;
    autoInvokeExecutor?: AutoInvokeExecutor;
    /** Authenticated proof already captured before optional scope hydration. */
    advisory?: AuthenticatedHookAdvisory;
    /** Explicit fixture/host cache root for the outage catalog snapshot. */
    catalogSnapshotCacheDir?: string;
    /** Test/host seam for the skill-hint ANN query embedding (see HarnessLifecycleCtx). */
    skillHintEmbedQuery?: (text: string) => Promise<SkillHintAnnCacheEntry | undefined>;
  }
): Promise<HarnessHookOutput> {
  const { command, surface, scope, payload, flags, autoInvokeExecutor } = params;
  const advisory = captureAuthenticatedHookAdvisory(store, scope, surface, fleetHookScope(payload, flags, process.env).sessionId) ?? params.advisory;
  try {
    const eventName = harnessEventByCommand[command]!;
    const workspaceId = scope.workspaceId;
    const projectId = scope.projectId;
    const hydrated = scope.hydrated === true;
    const hydrateFailedHard = scope.hydrateFailedHard === true;
    if (scope.repoUnbound) {
      return { stdout: "", exitCode: 0 };
    }
    // Attribution stays correct-or-absent on an unresolved identity. Ordinary local
    // calls still degrade gracefully, but PreToolUse receives a binding safety floor
    // so a bound payload cannot turn an unverified external/destructive/credentialed
    // call into an advisory silent allow.
    const actorId = scope.actorId ?? "";
    return eventName === "PreToolUse"
      ? await resolveHarnessPreTool(store, {
          surface,
          workspaceId,
          projectId,
          actorId,
          repositoryRoot: scope.repositoryRoot,
          flags,
          payload,
          hydrated,
          hydrateFailedHard,
          assertCurrentPrincipal: scope.assertCurrentPrincipal,
          identityUnboundSafetyFloor: Boolean(scope.identityUnbound || scope.identityUnverified),
          identityUnverified: scope.identityUnverified,
          ...(params.catalogSnapshotCacheDir ? { catalogSnapshotCacheDir: params.catalogSnapshotCacheDir } : {}),
          autoInvokeExecutor
        })
      : eventName === "PermissionRequest"
        ? await resolveHarnessPermissionRequest(store, { surface, workspaceId, projectId, actorId, repositoryRoot: scope.repositoryRoot, flags, payload, hydrated, hydrateFailedHard, assertCurrentPrincipal: scope.assertCurrentPrincipal })
        : await resolveHarnessLifecycle(store, {
            surface,
            eventName,
            ...(command === "hook-session-end" ? { genuineSessionEnd: true } : {}),
            workspaceId,
            projectId,
            actorId,
            flags,
            payload,
            hydrated,
            hydrateFailedHard,
            assertCurrentPrincipal: scope.assertCurrentPrincipal,
            ...(params.skillHintEmbedQuery ? { skillHintEmbedQuery: params.skillHintEmbedQuery } : {})
          });
  } catch (error) {
    return renderHarnessInternalError(command, surface, error, advisory);
  }
}

/**
 * Resolve a harness hook end to end: scope -> stdin payload -> dispatch, wrapped in
 * the same fail-closed internal-error contract the monolith had (a scope/payload
 * error renders the internal-error decision, never a silent allow). The caller owns
 * the final stdout/stderr write, the post-hook `finalizeHookMirror`, and the exit —
 * the only I/O the bin and the oclif adapter still hold. `readStdin` is injectable
 * for tests; it defaults to the real stdin reader.
 */
export async function resolveHarnessHook(
  store: HookStore,
  params: {
    command: string;
    flags: Record<string, unknown>;
    readStdin?: () => Promise<string>;
    autoInvokeExecutor?: AutoInvokeExecutor;
    onAuthenticatedAdvisory?: (advisory: AuthenticatedHookAdvisory | undefined) => void;
  }
): Promise<{ out: HarnessHookOutput; surface: AgentSurface; mirrorScope?: { workspaceId: string; projectId?: string }; projectRoot?: string; executionContext?: HookExecutionContext }> {
  const { command, flags } = params;
  let surface: AgentSurface = "claude-code";
  let mirrorScope: { workspaceId: string; projectId?: string } | undefined;
  let projectRoot: string | undefined;
  let advisory: AuthenticatedHookAdvisory | undefined;
  try {
    // Harness stdin is authoritative for repository scope. Parse it before any
    // binding, authentication, hydration, or persistence work.
    const payload = parseHarnessHookPayload(await (params.readStdin ?? readHarnessStdin)());
    projectRoot = payload.cwd ?? (flags.projectRoot ? String(flags.projectRoot) : process.cwd());
    const payloadScopedFlags = applyProjectBindingDefault({ ...flags, projectRoot });
    // Hook events persist under the resolved fleet scope, not the raw payload id: a detached fleet
    // lane carries its host harness's native session id in the payload. Keying the session pin on
    // `payload.sessionId` would look the lane up under the *hosting* session and inherit that
    // host's surface, overriding both the lane's explicit --surface and its own established history.
    const establishedSessionSurface = establishedHookSessionSurface(
      store.snapshot(),
      fleetHookScope(payload, payloadScopedFlags, process.env).sessionId
    );
    const resolved = resolveHookSurfaceFlags(command, payloadScopedFlags, establishedSessionSurface);
    const effectiveFlags = resolved.flags;
    surface = assertSurface(String(effectiveFlags.surface ?? "claude-code"));
    const eventName = harnessEventByCommand[command]!;
    const genuineSessionEnd = command === "hook-session-end";
    const contextRequirements = contextReadRequirementsForCliCommand(command, { eventName });
    const scope = await resolveAuthenticatedScope(store, command, effectiveFlags, {
      ...(contextRequirements ? contextReadHydrationOptions(contextRequirements) : { sections: lifecycleRefreshSections({
        eventName,
        surface,
        genuineSessionEnd,
        harness: effectiveFlags.harness === true
      }) }),
      bestEffort: true,
      onAdmittedScope: (admitted) => {
        advisory = captureAuthenticatedHookAdvisory(store, admitted, surface, fleetHookScope(payload, effectiveFlags, process.env).sessionId);
        params.onAuthenticatedAdvisory?.(advisory);
      }
    });
    markHookPhase("scope");
    advisory = captureAuthenticatedHookAdvisory(store, scope, surface, fleetHookScope(payload, effectiveFlags, process.env).sessionId) ?? advisory;
    params.onAuthenticatedAdvisory?.(advisory);
    mirrorScope = { workspaceId: scope.workspaceId, projectId: scope.projectId };
    const catalogSnapshotCacheDir = resolveSeraiCacheDir(projectRoot);
    let out = await resolveHarnessHookOutput(store, {
      command,
      surface,
      scope,
      payload,
      flags: effectiveFlags,
      advisory,
      ...(catalogSnapshotCacheDir ? { catalogSnapshotCacheDir } : {}),
      autoInvokeExecutor: params.autoInvokeExecutor
    });
    markHookPhase("resolve");
    const executionContext = hookExecutionContextFromOutput(out);
    if (scope.warning) {
      out = copyContextDeliverySource(out, { ...out, stderr: out.stderr ? `${out.stderr}\n[serai] ${scope.warning}` : `[serai] ${scope.warning}` });
    }
    return { out, surface, mirrorScope, projectRoot, executionContext };
  } catch (error) {
    return { out: renderHarnessInternalError(command, surface, error, advisory), surface, mirrorScope, projectRoot };
  }
}
