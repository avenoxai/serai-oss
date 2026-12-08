import { createHash, randomUUID } from "node:crypto";
import { isHostExecutionTicketApproval, validateApprovalForTool } from "./approvals.js";
import { resolveActorAccess } from "./access.js";
import {
  buildContextBundle,
  isResourceInScope,
  planToolRoute,
  resolveToolAccessForActor,
  normalizeSkillHintTokens,
  renderSkillAdvertisementBlock,
  resolveSkillAdvertisementMode,
  selectDelegationSkillPointers,
  selectSkillHintCandidatesDetailed,
  sessionSuppressedSkillSlugs,
  resolveSkillHintLoadPath,
  SKILL_HINT_DEFAULT_LOAD_ROOT,
  type RenderedSkillAdvertisementBlock,
  type RenderedSkillHintBlock,
} from "./context.js";
import { buildDelegationBrief } from "./delegation-messages.js";
import { readFleetLaneMetadata } from "./fleet-lanes.js";
import {
  capabilityGapEvidenceSuffix,
  capabilityGapMessage,
  governedRewriteForToolCall,
  fallbackHarnessToolRiskLevel,
  isLikelyExternalConnectorCall,
  resolveExternalMcpRewrite,
  harnessEnforcementConfig,
  normalizeHarnessToolName,
  readHarnessCapabilityGap,
  renderGovernedRewriteLine,
  stampPostToolUseBypassMetadata,
  type HarnessBypassMetadata,
  type HarnessCapabilityGap,
  type HarnessEnforcementConfig
} from "./harness-enforcement.js";
import {
  CONTEXT_INJECTION_TELEMETRY_METADATA_KEY,
  CONTEXT_INJECTION_TELEMETRY_VERSION,
  type ContextInjectionScoreStats,
  type ContextInjectionTelemetry,
  type ContextInjectionThresholdSource
} from "./context-stats.js";
import {
  CONTEXT_RULE_INJECTION_METADATA_KEY,
  renderContextRuleInjectionBlock,
  type ContextRuleInjectionBlock
} from "./context-rules.js";
import { scoreDocumentInjectionCandidate, type DocumentInjectionScore } from "./documents.js";
import { createPolicyDecisionEvent } from "./policy.js";
import { commentFeedbackFindingsFromEditInput, isEditLikeToolName, type PostEditCommentFinding } from "./comment-feedback.js";
import { evaluateScopedToolPolicy } from "./trust-presets.js";
import { hookReceiptProvenance, createReceipt, sha256, stableJson } from "./receipt.js";
import { buildSearchableRecords, retrieveForContext } from "./retrieval.js";
import { legacySessionIntentHash, normalizeSessionIntent, readBoundSessionIntent } from "./session-intent.js";
import { countTokens } from "./tokenizer.js";
import { USER_PROMPT_ADDITIONAL_CONTEXT_TOKEN_CAP } from "./prompt-token-budgets.js";
import { knobNumber } from "./tuning/index.js";
import { redactSecretsForEmbedding } from "./encryption.js";
import { createMem0OffloadCandidate } from "./mem0.js";
import {
  applySkillOutcomesToDataset,
  createSkillForgeObservation,
  declaredNoSkillReasonOf,
  evaluateSkillForge,
  replayableCloseoutReceiptId,
  resolveSkillCloseoutUnavailable,
  skillCloseoutUnavailableOf,
  type SkillCloseoutUnavailableRecord
} from "./skill-forge.js";
import { collectSessionLoadedSkillSlugs, planObservedCloseoutSkillEvidence } from "./skill-attribution.js";
import { SKILL_FORGE_OBSERVATION_MAX_SUMMARY_BYTES } from "./skill-forge/observation-admission.js";
import { assertNoSkillForgeSecrets } from "./skill-forge/internal.js";
import {
  AUTHORED_SKILL_NAMES_METADATA_KEY,
  CLOSEOUT_OBSERVED_FACTS_METADATA_KEY,
  resolveSessionSkillCloseoutFacts,
  stampObservedCloseout,
  type SessionSkillCloseoutFacts
} from "./skill-closeout-enforcement.js";
import { datasetWithSessionCloseoutOverlay, type SessionCloseoutOverlay } from "./session-closeout-overlay.js";
import { finalizeSkillHintDeliveryOnHookEvaluation } from "./skill-hint-delivery.js";
import { skillReflectionLaneToolBlockReason } from "./skill-reflection.js";
import { verifiedOutcomeReceiptMetadataFromToolCall } from "./skill-attribution.js";
import { slugifySkillName } from "./skills.js";
import { buildCoachSuggestions, coachSuggestionKey } from "./coach.js";
import { capabilityCardBySlug } from "./capability-cards/registry.js";
import { computeDomainUsage } from "./capability-cards/usage.js";
import { computeHubAdoption, type HubAdoptionWindowAuthorityCounts } from "./roi.js";
import type { LedgerWindowCountQuery } from "./metric-snapshots.js";
import {
  inspectToolInvocation,
  inspectionMetadata,
  inspectionPolicyContext,
  parseShellCommand,
  shellBasename,
  shellClauseIsConfidentReadOnly,
  shellEquivalentToolKey,
  toolCallInspectsGitHistory
} from "./tool-inspectors.js";
import {
  countTestingStageNotesForSession,
  nextTestingStageReinforcementBucket,
  renderTestingStageFrictionNudge,
  renderTestingStageReinforcement,
  resolveTestingStage,
  testingStageActivityForSession,
  testingStageTransportForSurface,
  TESTING_STAGE_REINFORCEMENT_BUCKET_KEY
} from "./testing-stage.js";
import { currentLatencyTracer } from "./latency/index.js";
import type { BenchHookDecisionPayload, BenchTraceCollector } from "./bench-trace/index.js";
import type { CapabilityCardOfferPointer } from "./capability-cards/adoption.js";
import type {
  AgentHarnessProfile,
  ApprovalRequest,
  CoachSuggestion,
  ContextBundle,
  HookDecision,
  HookEvaluation,
  HookEvaluationInput,
  HookEventRecord,
  HubDataset,
  MemoryOffloadCandidate,
  ResourceScope,
  RetrievalItem,
  RiskLevel,
  SkillAttributionEvent,
  SkillCandidate,
  SkillLoadSource,
  SkillForgeEvaluation,
  SkillForgeObservation,
  SkillForgeSignal,
  ToolCatalogEntry,
  ToolCallReceipt,
  UUID
} from "./types.js";
import type { HubTuning } from "./tuning/types.js";
import type { SkillAdvertisementMode } from "./tuning/knobs/hints.js";
import type {
  HookEvaluationMode,
  HookEvaluationPlan,
  HookTuningConsumer
} from "./harness-plan.js";

const FAILURE_PRECEDENT_TOKEN_CAP = 300;
const POST_COMPACT_RESTORE_TOKEN_CAP = 2000;
const SUBAGENT_BRIEF_TOKEN_CAP = knobNumber("delegate.contextTokenCap");
const USER_PROMPT_ESCALATION_TOKEN_CAP = 400;
export { USER_PROMPT_ADDITIONAL_CONTEXT_TOKEN_CAP };
const POST_TOOL_ADDITIONAL_CONTEXT_TOKEN_CAP = 1600;
const PROMPT_DOCUMENT_CONTEXT_TOKEN_CAP = 400;
const DEFAULT_PROMPT_DOC_INJECTION_MAX_DOCS = 3;
const PROMPT_DOC_INJECTION_MIN_SCORE_KNOB = "retrieval.promptDocumentInjectionMinScore";
const PROMPT_DOC_INJECTION_DISABLED_ENV = "SERAI_PROMPT_DOC_INJECTION_DISABLED";
const PROMPT_DOC_INJECTION_MAX_DOCS_ENV = "SERAI_PROMPT_DOC_INJECTION_MAX_DOCS";
const PROMPT_DOC_INJECTION_MIN_SCORE_ENV = "SERAI_PROMPT_DOC_INJECTION_MIN_SCORE";
const MANDATORY_PREWARM_SKILL_NAMES = ["serai-agent-bootstrap", "serai-skill-forge"] as const;
const SESSION_START_HUB_ADOPTION_WINDOW_DAYS = 7;
export const SESSION_START_HUB_ADOPTION_COUNT_TIMEOUT_MS = 8_000;
const SESSION_INSUFFICIENCY_HONESTY_CONTRACT_LINE =
  "If retrieved evidence is insufficient, conflicting, unverifiable, or n/a, say 'cannot verify — flagging it'; do not synthesize confidence.";

export type HookEvaluationOptions = {
  benchTrace?: BenchTraceCollector;
  /**
   * The caller's effective enforcement config. PostToolUse capability-gap classification
   * needs the host-supplied `hostCommandProfiles` / `hostCommandRuntime` to name the real
   * gate; core cannot derive either from the dataset. Absent → the profile-derived config,
   * which reports the honest "runtime disabled or secure config unavailable" disjunction
   * rather than inventing a specific cause.
   */
  enforcementConfig?: HarnessEnforcementConfig;
  // D4 (skills.continuous-learning.v1): live ANN top-K shortlist for skill-hint candidate
  // sourcing. A host caller holding the store resolves it OFF the sync hook path (bounded
  // timeout, remote-gated, cached — see resolveSkillHintAnnCandidates) and hands it in here.
  // Absent → the SessionStart/UserPromptSubmit hints keep today's lexical+retrieval sourcing.
  skillHintAnnCandidates?: readonly SkillCandidate[];
  /**
   * The timestamp used for both the authoritative count query and the adoption projection.
   * Hosts that supply authority counts must also supply this bound so the two windows are exact.
   */
  hubAdoptionNow?: string | Date;
  /** Authoritative store-side counts for the normal SessionStart adoption window. */
  windowAuthorityCounts?: HubAdoptionWindowAuthorityCounts;
  /**
   * autoskill-0912 — this closeout is a GENUINE session end, not a turn boundary.
   *
   * Codex's `SessionEnd` is recorded under `Stop` and distinguished by this flag (see
   * `types/hooks.ts`), and the CLI stamps it onto the event only AFTER the evaluator has run — so
   * the observed-closeout stamp could not see it and `hub hook-session-end` recorded no basis and no
   * marker while `block_once` no longer fires for loaded-but-unrated: the one transport that
   * declares a real session end was the one that recorded nothing.
   */
  genuineSessionEnd?: boolean;
  /** Invocation plan supplied by production hosts. Direct callers may omit it. */
  plan?: HookEvaluationPlan;
  /**
   * LOAD-REGRESSION-0925 F2: this session's rows a lagging store (the local hook mirror) holds
   * outside its snapshot — see `session-closeout-overlay.ts`. A Stop/PreCompact closeout unions them
   * into its observed-evidence read and writes observed evidence rows only when the overlay is
   * `complete`. Absent → the dataset is authoritative (every non-lagging store).
   */
  sessionCloseoutOverlay?: SessionCloseoutOverlay;
};

type SessionStartHubAdoptionWindowCounter = {
  countLedgerWindow(query: LedgerWindowCountQuery): Promise<HubAdoptionWindowAuthorityCounts>;
};

function validHubAdoptionWindowAuthorityCounts(value: unknown): value is HubAdoptionWindowAuthorityCounts {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const counts = value as Partial<HubAdoptionWindowAuthorityCounts>;
  return Number.isInteger(counts.hookEvents) &&
    Number(counts.hookEvents) >= 0 &&
    Number.isInteger(counts.toolCallReceipts) &&
    Number(counts.toolCallReceipts) >= 0;
}

/**
 * Resolves the same authoritative ledger-window COUNT(*) used by scheduled metric snapshots.
 * SessionStart stays fail-open: a backend without the capability, malformed counts, a store
 * failure, or a slow query returns undefined so the existing honest measurement gap survives.
 * A deadline also cancels the store reads instead of leaving them running after the caller exits.
 */
export async function resolveSessionStartHubAdoptionWindowAuthorityCounts(
  store: unknown,
  scope: Pick<HookEvaluationInput, "workspaceId" | "projectId">,
  options: { now?: string | Date; timeoutMs?: number } = {}
): Promise<HubAdoptionWindowAuthorityCounts | undefined> {
  if (!scope.workspaceId) return undefined;
  const countLedgerWindow = (store as Partial<SessionStartHubAdoptionWindowCounter> | null)?.countLedgerWindow;
  if (typeof countLedgerWindow !== "function") return undefined;

  const nowMs = options.now === undefined
    ? Date.now()
    : options.now instanceof Date
      ? options.now.getTime()
      : Date.parse(options.now);
  if (!Number.isFinite(nowMs)) return undefined;
  const timeoutMs = Number.isFinite(options.timeoutMs) && Number(options.timeoutMs) > 0
    ? Math.floor(Number(options.timeoutMs))
    : SESSION_START_HUB_ADOPTION_COUNT_TIMEOUT_MS;
  const until = new Date(nowMs).toISOString();
  const controller = new AbortController();
  const query: LedgerWindowCountQuery = {
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    since: new Date(nowMs - SESSION_START_HUB_ADOPTION_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString(),
    until,
    signal: controller.signal
  };
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const pending = Promise.resolve().then(() => countLedgerWindow.call(store, query));
    const counts = await Promise.race([
      pending,
      new Promise<undefined>((resolve) => {
        timeout = setTimeout(() => {
          // Settle the deadline before aborting, so cancellation cannot replace the fallback.
          // postgrest-js retries GET rejections unless the reason is named AbortError.
          resolve(undefined);
          controller.abort(new DOMException("hub adoption ledger count timed out", "AbortError"));
        }, timeoutMs);
        timeout.unref?.();
      })
    ]);
    return validHubAdoptionWindowAuthorityCounts(counts) ? counts : undefined;
  } catch {
    return undefined;
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

/**
 * Serai Coach closeout nudge. Shares the `skillEveryNToolCalls` budget (one counter):
 * it only surfaces at the same cadence the Skill Forge capture nudge does. To avoid
 * double-nudging on the SAME topic, the overlapping `skill-forge-cluster` coach signal
 * is dropped whenever Skill Forge is already recommending a skill — but orthogonal
 * signals (e.g. an unused safety checkpoint, which Skill Forge never covers) still
 * surface. Pure + advisory — the returned suggestion keeps `verdict: null`; the agent
 * decides and acts. Returns undefined when Coach is disabled, the budget isn't met, or
 * nothing clears the expected-value gate.
 */
function coachSuggestionForCloseout(
  dataset: HubDataset,
  input: HookEvaluationInput,
  receiptCount: number,
  threshold: number,
  recommendationRequiresAction: boolean,
  profile: AgentHarnessProfile
): CoachSuggestion | undefined {
  if (receiptCount < threshold) return undefined;
  if (profile.rules.coach?.enabled === false) return undefined;
  const suggestions = buildCoachSuggestions({
    dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    seatId: input.actorId,
    laneRole: input.laneRole,
    promptTokens: coachPromptTokens(input),
    domainUsage: coachDomainUsage(dataset, input),
    options: profile.rules.coach
  });
  const eligible = recommendationRequiresAction
    ? suggestions.filter((suggestion) => suggestion.signalClass !== "skill-forge-cluster")
    : suggestions;
  return eligible[0];
}

function capTextByTokens(text: string, tokenCap: number): string {
  let out = text.trim();
  if (!out || countTokens(out, "mixed") <= tokenCap) return out;
  out = out.slice(0, Math.min(out.length, Math.max(tokenCap * 4, 80))).trimEnd();
  while (out && countTokens(out, "mixed") > tokenCap) {
    out = out.slice(0, Math.floor(out.length * 0.9)).trimEnd();
  }
  return out;
}

interface CappedContextPart {
  id: string;
  text?: string;
  atomic?: boolean;
}

interface CappedContextJoinResult {
  text?: string;
  visibleCharactersByPart: Record<string, number>;
}

function joinCappedContextParts(parts: CappedContextPart[], tokenCap: number): CappedContextJoinResult {
  const normalized = parts.flatMap((part) => {
    const text = part.text?.trim();
    return text ? [{ id: part.id, text, atomic: part.atomic }] : [];
  });
  const fullText = normalized.map((part) => part.text).join("\n\n");
  let text = fullText ? capTextByTokens(fullText, tokenCap) : undefined;
  // Some context parts are meaningful only as a complete unit. In particular, a
  // skill pointer without its immutable load contract is not a renderable hint.
  // If the shared cap lands inside an atomic part, remove that whole part (and
  // the separator before it) instead of exposing a persuasive but incomplete
  // fragment. Later parts cannot be visible under the sequential cap either.
  let atomicStart = 0;
  for (const [index, part] of normalized.entries()) {
    if (index > 0) atomicStart += 2;
    const visible = Math.max(0, Math.min(part.text.length, (text?.length ?? 0) - atomicStart));
    if (part.atomic && visible > 0 && visible < part.text.length) {
      text = text?.slice(0, atomicStart).trimEnd() || undefined;
      break;
    }
    atomicStart += part.text.length;
  }
  const visibleCharactersByPart: Record<string, number> = {};
  let start = 0;
  for (const [index, part] of normalized.entries()) {
    if (index > 0) start += 2;
    visibleCharactersByPart[part.id] = Math.max(0, Math.min(part.text.length, (text?.length ?? 0) - start));
    start += part.text.length;
  }
  return { text, visibleCharactersByPart };
}

function postToolUseBypass(event: HookEventRecord): HarnessBypassMetadata | undefined {
  const bypass = event.metadata?.bypass;
  if (!bypass || typeof bypass !== "object" || Array.isArray(bypass)) return undefined;
  const record = bypass as Partial<HarnessBypassMetadata>;
  if (!record.bypassKind || !record.toolName) return undefined;
  return record as HarnessBypassMetadata;
}

function bypassNudgeDedupeMatch(
  prior: HookEventRecord,
  event: HookEventRecord,
  bypass: HarnessBypassMetadata,
  dedupe: "session-tool" | "session-tool-kind"
): boolean {
  if (prior.sessionId !== event.sessionId || prior.toolName !== event.toolName) return false;
  const priorBypass = postToolUseBypass(prior);
  if (!priorBypass) return false;
  return dedupe === "session-tool" || priorBypass.bypassKind === bypass.bypassKind;
}

function attachAdvisoryBypassNudge(
  dataset: HubDataset,
  input: HookEvaluationInput,
  profile: AgentHarnessProfile,
  event: HookEventRecord
): HookEventRecord {
  if (harnessEnforcementConfig(profile).mode !== "advisory") return event;
  const coach = profile.rules.coach;
  const knob = coach?.bypassNudge;
  if (coach?.enabled === false || knob?.enabled === false) return event;

  const bypass = postToolUseBypass(event);
  if (!bypass) return event;
  const dedupe = knob?.dedupe ?? "session-tool-kind";
  const matchingEvents = dataset.hookEvents.filter((prior) =>
    bypassNudgeDedupeMatch(prior, event, bypass, dedupe)
  );
  if (matchingEvents.some((prior) => prior.metadata?.bypassNudgeShown === true)) return event;
  if (knob?.everyN !== undefined && (matchingEvents.length + 1) % knob.everyN !== 0) return event;

  const alternative = bypass.bypassKind === "external-mcp"
    ? (() => {
        const normalizedName = normalizeHarnessToolName(bypass.toolName);
        const catalogTool = findTool(dataset, { ...input, toolName: normalizedName });
        // Mirror the PreToolUse teach path exactly: a rewrite renders only when the
        // catalog or a registered MCP connection actually resolves the target —
        // never teach an invocation the hub cannot execute.
        return resolveExternalMcpRewrite(dataset, input, bypass.toolName, catalogTool?.name);
      })()
    : {};
  // Empty when no evidence was carried, so a gap with nothing to attribute keeps its
  // exact previous wording (no stray punctuation).
  const capabilityGapEvidenceClause = (gap: HarnessCapabilityGap | undefined): string => {
    const suffix = capabilityGapEvidenceSuffix(gap);
    return suffix ? `.${suffix}` : "";
  };
  const rewrite = alternative.rewrite;
  const exactHostRoute = bypass.governedRewrite?.tool === "hub_invoke_host_command"
    ? bypass.governedRewrite.route
    : undefined;
  const capabilityGap = readHarnessCapabilityGap(event.metadata);
  const nudgeLine = rewrite
    ? `Serai: this ${bypass.bypassKind} call bypassed the governed route — ${renderGovernedRewriteLine(
        rewrite,
        input.surface === "codex" ? "codex" : "mcp"
      )} (advisory: proceeded; receipt recorded).`
    : bypass.governedRewrite?.tool === "hub_invoke_host_command"
      ? `Serai: this ${bypass.bypassKind} call bypassed the governed route${exactHostRoute ? ` (${exactHostRoute})` : ""} (advisory: proceeded; receipt recorded).`
    : alternative.unavailableReason
      ? `Serai: this ${bypass.bypassKind} call needs governed route setup — ${alternative.unavailableReason} (advisory: proceeded; receipt recorded).`
      : bypass.bypassKind === "external-mcp"
        ? `Serai: this external-mcp call may have a governed equivalent, but no exact route could be verified; classification gap recorded (advisory: proceeded; receipt recorded).`
        : capabilityGap?.kind === "route_disabled"
          ? `Serai: ${capabilityGapMessage(capabilityGap).replace(/^A /, "a ")} (advisory: proceeded under native host permissions; receipt recorded).`
          // G061 (triage-0821): name the fragment that classified the call. Without it the
          // advisory is unattributable — the agent is told the kind and the absence of a
          // route, but never which part of its own command produced the verdict.
          : `Serai: no governed route exists for this ${bypass.bypassKind} call yet; capability gap recorded${capabilityGapEvidenceClause(capabilityGap)} (advisory: proceeded under native host permissions; receipt recorded).`;
  const existingContext = typeof event.metadata?.additionalContext === "string"
    ? event.metadata.additionalContext
    : undefined;
  const additionalContext = [existingContext, nudgeLine]
    .filter((value): value is string => Boolean(value))
    .join("\n\n");
  if (countTokens(additionalContext, "mixed") > POST_TOOL_ADDITIONAL_CONTEXT_TOKEN_CAP) return event;

  return {
    ...event,
    metadata: {
      ...(event.metadata ?? {}),
      additionalContext,
      bypassNudgeShown: true
    }
  };
}

function oneLine(value: string | undefined, max = 180): string | undefined {
  const text = value?.replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

function receiptInCoachScope(receipt: ToolCallReceipt, input: Pick<HookEvaluationInput, "workspaceId" | "projectId">): boolean {
  if (receipt.workspaceId !== input.workspaceId) return false;
  return !input.projectId || !receipt.projectId || receipt.projectId === input.projectId;
}

function coachPromptTokens(input: HookEvaluationInput, bundle?: Pick<ContextBundle, "intent" | "relevanceTask" | "task">): string[] {
  return [
    input.task,
    input.taskHint,
    input.sessionIntent,
    bundle?.relevanceTask,
    bundle?.task,
    bundle?.intent?.text
  ].filter((value): value is string => Boolean(value && value.trim()));
}

function coachDomainUsage(dataset: HubDataset, input: HookEvaluationInput) {
  return computeDomainUsage(dataset.receipts.filter((receipt) => receiptInCoachScope(receipt, input)));
}

function isCapabilityTeachingSuggestion(
  suggestion: CoachSuggestion | undefined
): suggestion is CoachSuggestion & { signalClass: CapabilityCardOfferPointer["signalClass"] } {
  return suggestion?.signalClass === "capability-unused" || suggestion?.signalClass === "capability-moment";
}

function capabilitySlugFromSuggestion(suggestion: CoachSuggestion): string | undefined {
  const parts = suggestion.suggestionKey.split(":");
  if (parts[1] !== "capability-unused" && parts[1] !== "capability-moment") return undefined;
  return parts[2] || undefined;
}

function capabilityCardOffer(suggestion: CoachSuggestion | undefined, basis: string): CapabilityCardOfferPointer | undefined {
  if (!isCapabilityTeachingSuggestion(suggestion)) return undefined;
  const slug = capabilitySlugFromSuggestion(suggestion);
  return slug ? { slug, signalClass: suggestion.signalClass, basis } : undefined;
}

function capabilitySuggestionWithCardPitch(suggestion: CoachSuggestion): CoachSuggestion {
  const slug = capabilitySlugFromSuggestion(suggestion);
  const card = slug ? capabilityCardBySlug(slug) : undefined;
  return card ? { ...suggestion, reason: card.oneLiner } : suggestion;
}

function renderCapabilityTeachingLine(suggestion: CoachSuggestion | undefined, surface: HookEvaluationInput["surface"]): string | undefined {
  if (!isCapabilityTeachingSuggestion(suggestion)) return undefined;
  const withPitch = capabilitySuggestionWithCardPitch(suggestion);
  const pitch = oneLine(withPitch.reason, 180);
  const mcp = surface === "mcp" || surface === "chatgpt-desktop" || surface === "claude-desktop";
  if (!mcp && !withPitch.howTo.cli) return undefined;
  const path = mcp ? withPitch.howTo.durablePath : withPitch.howTo.cli;
  return pitch ? `Coach: ${withPitch.title} - ${pitch} (${path})` : undefined;
}

function topCapabilitySuggestion(input: {
  dataset: HubDataset;
  hookInput: HookEvaluationInput;
  profile: AgentHarnessProfile;
  bundle?: Pick<ContextBundle, "intent" | "relevanceTask" | "task">;
  signalClass?: CapabilityCardOfferPointer["signalClass"];
}): CoachSuggestion | undefined {
  if (input.profile.rules.coach?.enabled === false) return undefined;
  const suggestions = buildCoachSuggestions({
    dataset: input.dataset,
    workspaceId: input.hookInput.workspaceId,
    projectId: input.hookInput.projectId,
    seatId: input.hookInput.actorId,
    laneRole: input.hookInput.laneRole,
    intentTokens: input.bundle?.intent?.tokens,
    promptTokens: coachPromptTokens(input.hookInput, input.bundle),
    domainUsage: coachDomainUsage(input.dataset, input.hookInput),
    loadedSkillNames: input.hookInput.loadedSkillNames,
    options: { ...input.profile.rules.coach, maxSuggestions: Number.POSITIVE_INFINITY }
  }).find((suggestion) =>
    isCapabilityTeachingSuggestion(suggestion) &&
    (!input.signalClass || suggestion.signalClass === input.signalClass)
  );
  return suggestions ? capabilitySuggestionWithCardPitch(suggestions) : undefined;
}

function envValue(name: string): string | undefined {
  return typeof process === "undefined" ? undefined : process.env[name];
}

function positiveIntegerEnv(name: string, fallback: number): number {
  const raw = envValue(name);
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function nonNegativeNumberEnvOverride(name: string): { value: number; explicit: true } | { explicit: false } {
  const raw = envValue(name);
  if (!raw) return { explicit: false };
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0
    ? { value: parsed, explicit: true }
    : { explicit: false };
}

function traceHookDecision(
  dataset: HubDataset,
  input: HookEvaluationInput,
  evaluation: HookEvaluation,
  branch: string,
  collector: BenchTraceCollector | undefined,
  traceStartMs: number
): HookEvaluation {
  if (!collector?.enabled) return evaluation;
  const profile = findHarnessProfile(dataset, input);
  const payload: BenchHookDecisionPayload = {
    kind: "hook.decision",
    eventName: input.eventName,
    toolName: evaluation.event.toolName ?? input.toolName,
    inputEnvelopeHash: evaluation.event.payloadHash ?? sha256({
      task: input.task,
      toolInput: input.toolInput,
      toolOutput: input.toolOutput
    }),
    toolInputHash: input.toolInput === undefined ? undefined : sha256(input.toolInput),
    toolOutputHash: input.toolOutput === undefined ? undefined : sha256(input.toolOutput),
    decision: evaluation.decision,
    reason: evaluation.reason,
    requiredAction: evaluation.requiredAction,
    branch,
    harnessProfileId: profile?.id,
    approvalId: evaluation.event.approvalId ?? input.approvalId,
    receiptId: evaluation.event.receiptId ?? evaluation.receipt?.id,
    hookEventId: evaluation.event.id
  };
  collector.emit({
    at: evaluation.event.createdAt,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    sessionRef: input.sessionId,
    decisionKind: "hook.decision",
    inputsRef: {
      stateHash: evaluation.stateHash,
      contractHash: evaluation.contractHash,
      contextSnapshotId: evaluation.contextSnapshotId,
      goalId: input.goalId ?? undefined
    },
    payload,
    timingMs: Math.max(0, Date.now() - traceStartMs)
  });
  return evaluation;
}

function promptDocumentInjectionMinScore(tuning?: HubTuning): number {
  return knobNumber(PROMPT_DOC_INJECTION_MIN_SCORE_KNOB, tuning);
}

function promptDocumentInjectionOptions(tuning?: HubTuning) {
  const minScoreOverride = nonNegativeNumberEnvOverride(PROMPT_DOC_INJECTION_MIN_SCORE_ENV);
  return {
    disabled: envValue(PROMPT_DOC_INJECTION_DISABLED_ENV) === "1",
    maxDocs: positiveIntegerEnv(PROMPT_DOC_INJECTION_MAX_DOCS_ENV, DEFAULT_PROMPT_DOC_INJECTION_MAX_DOCS),
    minScore: minScoreOverride.explicit ? minScoreOverride.value : promptDocumentInjectionMinScore(tuning),
    minScoreExplicit: minScoreOverride.explicit
  };
}

function promptDocumentRetrievalMayProduceContext(dataset: HubDataset, input: HookEvaluationInput): boolean {
  if (promptDocumentInjectionOptions(input.tuning).disabled) return false;
  return dataset.documents.some((item) =>
    item.status === "active" &&
    isResourceInScope(item, input.workspaceId, input.projectId)
  );
}

function metadataString(item: RetrievalItem, key: string): string | undefined {
  const value = item.metadata?.[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function documentIdForRetrievalItem(item: RetrievalItem): string | undefined {
  const documentId = metadataString(item, "documentId");
  if (!documentId) return undefined;
  const resourceKind = metadataString(item, "resourceKind");
  if (item.sourceKind === "repo_code" && resourceKind !== "document") return undefined;
  if (item.sourceKind !== "docs" && item.sourceKind !== "repo_code") return undefined;
  return documentId;
}

function formatScore(score: number): string {
  return score.toFixed(3).replace(/0+$/, "").replace(/\.$/, "");
}

function stripChunkSuffix(title: string): string {
  return title.replace(/#\d+$/, "").trim();
}

function shellDoubleQuoted(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, "\\\"");
}

interface PromptDocumentInjectionCandidate {
  item: RetrievalItem;
  documentId: string;
  injectionScore: DocumentInjectionScore;
}

interface PromptDocumentInjectionRender {
  text?: string;
  deliveries?: { hash: string; lineHash: string }[];
  telemetry: ContextInjectionTelemetry;
}

function injectionMetadata(input: {
  documentContext?: PromptDocumentInjectionRender;
  contextRules?: ContextRuleInjectionBlock;
}): Record<string, unknown> | undefined {
  const metadata = {
    ...(input.documentContext ? { [CONTEXT_INJECTION_TELEMETRY_METADATA_KEY]: input.documentContext.telemetry } : {}),
    ...(input.documentContext?.deliveries?.length ? { documentContextDeliveries: input.documentContext.deliveries } : {}),
    ...(input.contextRules ? { [CONTEXT_RULE_INJECTION_METADATA_KEY]: input.contextRules.telemetry } : {})
  };
  return Object.keys(metadata).length > 0 ? metadata : undefined;
}

function receiptInjectionMetadata(receipt: Pick<ToolCallReceipt, "metadata">): Record<string, unknown> | undefined {
  const metadata = receipt.metadata ?? {};
  const injection = {
    ...(metadata.documentContextDeliveries ? { documentContextDeliveries: metadata.documentContextDeliveries } : {}),
    ...(metadata[CONTEXT_INJECTION_TELEMETRY_METADATA_KEY] !== undefined
      ? { [CONTEXT_INJECTION_TELEMETRY_METADATA_KEY]: metadata[CONTEXT_INJECTION_TELEMETRY_METADATA_KEY] }
      : {}),
    ...(metadata[CONTEXT_RULE_INJECTION_METADATA_KEY] !== undefined
      ? { [CONTEXT_RULE_INJECTION_METADATA_KEY]: metadata[CONTEXT_RULE_INJECTION_METADATA_KEY] }
      : {})
  };
  return Object.keys(injection).length > 0 ? injection : undefined;
}

function scorePercentile(scores: number[], ratio: number): number | undefined {
  const sorted = scores.filter(Number.isFinite).sort((left, right) => left - right);
  if (sorted.length === 0) return undefined;
  if (sorted.length === 1) return sorted[0];
  const index = Math.min(1, Math.max(0, ratio)) * (sorted.length - 1);
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  const lowerValue = sorted[lower]!;
  const upperValue = sorted[upper]!;
  if (lower === upper) return lowerValue;
  return lowerValue + (upperValue - lowerValue) * (index - lower);
}

function scoreStats(scores: number[]): ContextInjectionScoreStats | undefined {
  const finite = scores.filter(Number.isFinite);
  if (finite.length === 0) return undefined;
  return {
    min: Math.min(...finite),
    max: Math.max(...finite),
    p50: scorePercentile(finite, 0.5) ?? finite[0]!,
    p75: scorePercentile(finite, 0.75) ?? finite[0]!,
    p90: scorePercentile(finite, 0.9) ?? finite[0]!
  };
}

function promptDocumentAdaptivePercentile(corpusSize: number): number {
  if (corpusSize >= 1000) return 0.75;
  if (corpusSize >= 100) return 0.65;
  return 0.5;
}

function resolvePromptDocumentThreshold(input: {
  scores: number[];
  corpusSize: number;
  minScore: number;
  minScoreExplicit: boolean;
}): { effectiveThreshold: number; thresholdSource: ContextInjectionThresholdSource } {
  if (input.minScoreExplicit) {
    return {
      effectiveThreshold: input.minScore,
      thresholdSource: "env"
    };
  }
  if (input.corpusSize <= 10) {
    return {
      effectiveThreshold: input.minScore,
      thresholdSource: "fixed-small-corpus"
    };
  }
  const adaptive = scorePercentile(input.scores, promptDocumentAdaptivePercentile(input.corpusSize));
  return {
    effectiveThreshold: Math.max(input.minScore, adaptive ?? input.minScore),
    thresholdSource: "adaptive-corpus"
  };
}

function promptDocumentCandidates(bundle: ContextBundle): PromptDocumentInjectionCandidate[] {
  const sorted: PromptDocumentInjectionCandidate[] = bundle.items
    .flatMap((item): PromptDocumentInjectionCandidate[] => {
      const documentId = documentIdForRetrievalItem(item);
      if (!documentId) return [];
      return [{
        item,
        documentId,
        injectionScore: scoreDocumentInjectionCandidate({
          retrievalScore: item.score,
          metadata: item.metadata
        })
      }];
    })
    .sort((left, right) =>
      right.injectionScore.injectionScore - left.injectionScore.injectionScore ||
      right.item.score - left.item.score ||
      left.item.scopePath.localeCompare(right.item.scopePath) ||
      left.documentId.localeCompare(right.documentId)
    );
  const selectedByDocumentId = new Map<string, PromptDocumentInjectionCandidate>();
  for (const candidate of sorted) {
    if (!selectedByDocumentId.has(candidate.documentId)) {
      selectedByDocumentId.set(candidate.documentId, candidate);
    }
  }
  return [...selectedByDocumentId.values()];
}

function renderRelevantWorkspaceDocumentsBlock(bundle: ContextBundle, input: HookEvaluationInput, dataset: HubDataset): PromptDocumentInjectionRender | undefined {
  const options = promptDocumentInjectionOptions(input.tuning);
  if (options.disabled) return undefined;

  const candidates = promptDocumentCandidates(bundle);
  const corpusSize = Math.max(bundle.diagnostics.counts.documents.total ?? 0, candidates.length);
  const scores = candidates.map((candidate) => candidate.injectionScore.injectionScore);
  const threshold = resolvePromptDocumentThreshold({
    scores,
    corpusSize,
    minScore: options.minScore,
    minScoreExplicit: options.minScoreExplicit
  });
  const eligible = candidates.filter((candidate) => candidate.injectionScore.injectionScore >= threshold.effectiveThreshold);
  // Delivery is scoped to the native session AND authenticated identity. A selection alone
  // is not delivery: require the complete rendered line in the persisted hook context.
  // Hash content/revision rather than rank scores, which can change without new evidence.
  const delivered = new Set<string>();
  if (input.sessionId) {
    for (const event of dataset.hookEvents) {
      if (event.sessionId !== input.sessionId || event.workspaceId !== input.workspaceId ||
          event.projectId !== input.projectId || event.actorId !== input.actorId || event.surface !== input.surface) continue;
      const context = event.metadata?.additionalContext;
      const deliveries = event.metadata?.documentContextDeliveries;
      if (typeof context !== "string" || !Array.isArray(deliveries)) continue;
      const emittedLines = new Set(context.split("\n").filter(Boolean).map((line) => sha256(line)));
      for (const entry of deliveries) {
        if (isRecord(entry) && typeof entry.hash === "string" && typeof entry.lineHash === "string" &&
            emittedLines.has(entry.lineHash)) delivered.add(entry.hash);
      }
    }
  }
  const revisionById = new Map(dataset.documents.map((document) => [document.id, document.currentRevisionId]));
  const deliveryHash = ({ documentId, item }: PromptDocumentInjectionCandidate): string => sha256(stableJson({
    documentId, revision: revisionById.get(documentId), content: item.content, title: item.title, path: item.scopePath
  }));
  const selected = eligible.filter((candidate) => !delivered.has(deliveryHash(candidate))).slice(0, options.maxDocs);
  const candidateScoreStats = scoreStats(scores);
  const buildTelemetry = (
    documents: ContextInjectionTelemetry["documents"],
    tokensConsumed: number
  ): ContextInjectionTelemetry => ({
    version: CONTEXT_INJECTION_TELEMETRY_VERSION,
    hookKind: input.eventName,
    surface: input.surface,
    maxDocs: options.maxDocs,
    effectiveThreshold: threshold.effectiveThreshold,
    thresholdSource: threshold.thresholdSource,
    tokenBudget: PROMPT_DOCUMENT_CONTEXT_TOKEN_CAP,
    tokensConsumed,
    corpusSize,
    candidateCount: candidates.length,
    eligibleCount: eligible.length,
    selectedCount: documents.length,
    ...(candidateScoreStats ? { scoreStats: candidateScoreStats } : {}),
    documents
  });
  if (selected.length === 0) {
    return { telemetry: buildTelemetry([], 0) };
  }

  const query = oneLine(redactSecretsForEmbedding(input.task ?? input.taskHint ?? "<task>").text, 140) ?? "<task>";
  const lines = [
    "Relevant workspace documents (rank-fusion scores, typical top < 0.15 — not percentages):",
    `Fetch full content: CLI \`hub document-context --documentId <id> --query "${shellDoubleQuoted(query)}"\`; MCP \`hub_get_document_context\`.`
  ];
  const injectedDocuments: ContextInjectionTelemetry["documents"] = [];

  const deliveries: { hash: string; lineHash: string }[] = [];
  for (const candidate of selected) {
    const { documentId, item, injectionScore } = candidate;
    const title = oneLine(stripChunkSuffix(item.title), 90) ?? documentId;
    const path = oneLine(item.scopePath, 120) ?? "unknown path";
    const snippet = oneLine(item.content, 180) ?? "snippet unavailable";
    // T2b score honesty: label the RRF value as rankScore (a strong top hit is typically < 0.15
    // on this scale) so nobody reads 0.047 as "4.7% relevant"; surface cosine only when real.
    const similarity = item.semanticSimilarity !== undefined ? ` | similarity: ${formatScore(item.semanticSimilarity)}` : "";
    const fullLine = `- ${title} | path: ${path} | documentId: ${documentId} | score: ${formatScore(injectionScore.injectionScore)} | rankScore: ${formatScore(item.score)}${similarity} | snippet: ${snippet}`;
    if (countTokens([...lines, fullLine].join("\n"), "mixed") <= PROMPT_DOCUMENT_CONTEXT_TOKEN_CAP) {
      lines.push(fullLine);
      deliveries.push({ hash: deliveryHash(candidate), lineHash: sha256(fullLine) });
      injectedDocuments.push({
        documentId,
        score: injectionScore.injectionScore,
        retrievalScore: item.score,
        injectionScore: injectionScore.injectionScore,
        injectionScoreMultiplier: injectionScore.multiplier,
        injectionScoreFactors: injectionScore.factors,
        injectionScoreReasons: injectionScore.reasons,
        title,
        path
      });
      continue;
    }
    const shortSnippet = oneLine(item.content, 80) ?? "snippet unavailable";
    const shortLine = `- ${title} | path: ${path} | documentId: ${documentId} | score: ${formatScore(injectionScore.injectionScore)} | rankScore: ${formatScore(item.score)}${similarity} | snippet: ${shortSnippet}`;
    if (countTokens([...lines, shortLine].join("\n"), "mixed") <= PROMPT_DOCUMENT_CONTEXT_TOKEN_CAP) {
      lines.push(shortLine);
      deliveries.push({ hash: deliveryHash(candidate), lineHash: sha256(shortLine) });
      injectedDocuments.push({
        documentId,
        score: injectionScore.injectionScore,
        retrievalScore: item.score,
        injectionScore: injectionScore.injectionScore,
        injectionScoreMultiplier: injectionScore.multiplier,
        injectionScoreFactors: injectionScore.factors,
        injectionScoreReasons: injectionScore.reasons,
        title,
        path
      });
    } else {
      break;
    }
  }

  if (lines.length <= 2 || injectedDocuments.length === 0) {
    return { telemetry: buildTelemetry([], 0) };
  }
  const text = lines.join("\n");
  return {
    text,
    deliveries,
    telemetry: buildTelemetry(injectedDocuments, countTokens(text, "mixed"))
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function hasNonZeroNumberish(value: unknown): boolean {
  if (typeof value === "number") return Number.isFinite(value) && value !== 0;
  if (typeof value !== "string" || !/^-?\d+$/.test(value.trim())) return false;
  return Number(value) !== 0;
}

function outputIndicatesFailure(output: unknown): boolean {
  if (!isRecord(output)) return false;
  if (output.ok === false || output.success === false) return true;
  if (output.error !== undefined && output.error !== null && output.error !== false && output.error !== "") return true;
  if (Array.isArray(output.errors) && output.errors.length > 0) return true;
  if (hasNonZeroNumberish(output.exitCode) || hasNonZeroNumberish(output.exit_code)) return true;
  if (typeof output.statusCode === "number" && output.statusCode >= 400) return true;
  const status = typeof output.status === "string" ? output.status.toLowerCase() : undefined;
  return Boolean(status && ["failed", "failure", "error", "errored", "timeout", "timed_out", "cancelled"].includes(status));
}

// Exported for the mem0 failure-search wrapper (P6 semantic leg) — hosts must apply the
// exact same failure predicate the in-process precedent recall uses.
export function isFailurePostToolEvent(input: HookEvaluationInput): boolean {
  if (String(input.eventName) === "PostToolUseFailure") return true;
  return input.eventName === "PostToolUse" && outputIndicatesFailure(input.toolOutput);
}

interface PostEditCommentFeedback {
  findings: PostEditCommentFinding[];
  additionalContext: string;
  metadata: Record<string, unknown>;
}

function buildPostEditCommentFeedback(input: HookEvaluationInput): PostEditCommentFeedback | undefined {
  if (input.eventName !== "PostToolUse" || !isEditLikeToolName(input.toolName) || isFailurePostToolEvent(input)) return undefined;
  const findings = commentFeedbackFindingsFromEditInput(input.toolName, input.toolInput, 8);
  if (findings.length === 0) return undefined;
  const lines = [
    "Serai post-edit comment feedback: unresolved comment debt was introduced by this edit.",
    ...findings.map((finding) => {
      const location = [finding.filePath, finding.line ? `:${finding.line}` : ""].filter(Boolean).join("");
      return `- ${location || "edited content"} ${finding.marker}: ${finding.snippet}`;
    }),
    "Fix the marker now, or leave a deliberate tracked explanation before continuing."
  ];
  return {
    findings,
    additionalContext: lines.join("\n"),
    metadata: {
      postEditCommentFeedback: true,
      commentFeedbackStatus: "warning",
      commentFeedbackFindingCount: findings.length,
      commentFeedbackFindings: findings
    }
  };
}

function riskHasFailurePrecedentRecall(riskLevel: RiskLevel): boolean {
  return riskLevel === "write" || riskLevel === "destructive" || riskLevel === "external";
}

function receiptInScope(receipt: { workspaceId: UUID; projectId?: UUID }, input: HookEvaluationInput): boolean {
  if (receipt.workspaceId !== input.workspaceId) return false;
  if (!input.projectId) return !receipt.projectId;
  return !receipt.projectId || receipt.projectId === input.projectId;
}

function projectScopedItemInInputScope(item: { workspaceId: UUID; projectId?: UUID }, input: HookEvaluationInput): boolean {
  if (item.workspaceId !== input.workspaceId) return false;
  if (!input.projectId) return !item.projectId;
  return !item.projectId || item.projectId === input.projectId;
}

function receiptTime(receipt: { completedAt?: string; startedAt?: string; sequence?: number }): number {
  const parsed = Date.parse(receipt.completedAt ?? receipt.startedAt ?? "");
  if (!Number.isNaN(parsed)) return parsed;
  return receipt.sequence ?? 0;
}

function latestFailureReceipt(dataset: HubDataset, input: HookEvaluationInput, toolName: string) {
  return dataset.receipts
    .filter((receipt) => receipt.status === "failed" && receipt.toolName === toolName && receiptInScope(receipt, input))
    .sort((left, right) =>
      receiptTime(right) - receiptTime(left) ||
      (right.sequence ?? 0) - (left.sequence ?? 0) ||
      right.id.localeCompare(left.id)
    )[0];
}

function renderSafeSummary(receipt: NonNullable<ReturnType<typeof latestFailureReceipt>>): string {
  const summary = receipt.safeSummary;
  if (!summary) return "safeSummary unavailable";
  const parts = [
    summary.decision ? `decision=${oneLine(summary.decision, 80)}` : undefined,
    summary.argDigest ? `argDigest=${oneLine(summary.argDigest)}` : undefined,
    summary.resultDigest ? `resultDigest=${oneLine(summary.resultDigest)}` : undefined
  ].filter(Boolean);
  return parts.length > 0 ? parts.join("; ") : "safeSummary unavailable";
}

function antiPatternMemories(
  dataset: HubDataset,
  input: HookEvaluationInput,
  toolName: string,
  collector?: BenchTraceCollector
): {
  items: Array<Pick<RetrievalItem, "title" | "content">>;
  contextArtifacts: NonNullable<HookEvaluation["contextArtifacts"]>;
} {
  const query = `${toolName} failure failed error nonzero exit anti-pattern antipattern lesson`;
  const retrieval = retrieveForContext(dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    taskHint: query,
    eventName: input.eventName,
    tuning: input.tuning,
    budget: { tier: "low", maxItems: 12, maxTokens: 1000, budgetMode: "content" }
  }, new Date(), collector);
  const retrieved = retrieval.items
    .filter((item) => item.sourceKind === "memories")
    .slice(0, 2);
  const contextArtifacts = {
    retrievalReceipt: retrieval.receipt,
    skillUsage: [],
    items: retrieval.items
  };
  if (retrieved.length >= 2) return { items: retrieved, contextArtifacts };

  const toolNeedles = [toolName.toLowerCase(), toolName.replace(/[._-]+/g, " ").toLowerCase()];
  const failureNeedles = ["failure", "failed", "error", "nonzero", "exit", "anti-pattern", "antipattern", "lesson"];
  const seen = new Set(retrieved.map((item) => item.sourceId));
  const readableMemoryIds = new Set(buildSearchableRecords(dataset, {
    workspaceId: input.workspaceId, projectId: input.projectId, actorId: input.actorId, surface: input.surface
  }).filter(record => record.resourceKind === "memory").map(record => record.sourceId));
  const direct = dataset.memories
    .filter((memory) => readableMemoryIds.has(memory.id) && !seen.has(memory.id))
    .filter((memory) => {
      const haystack = `${memory.namespace} ${memory.subject} ${memory.content}`.toLowerCase();
      return toolNeedles.some((needle) => haystack.includes(needle)) && failureNeedles.some((needle) => haystack.includes(needle));
    })
    .sort((left, right) =>
      (right.confidence ?? 0) - (left.confidence ?? 0) ||
      Date.parse(right.createdAt) - Date.parse(left.createdAt) ||
      left.id.localeCompare(right.id)
    )
    .slice(0, 2 - retrieved.length)
    .map((memory) => ({ title: memory.subject, content: memory.content }));
  return { items: [...retrieved, ...direct], contextArtifacts };
}

function buildFailurePrecedentContext(
  dataset: HubDataset,
  input: HookEvaluationInput,
  toolName: string,
  collector?: BenchTraceCollector
): { additionalContext: string; contextArtifacts: NonNullable<HookEvaluation["contextArtifacts"]> } | undefined {
  const priorFailure = latestFailureReceipt(dataset, input, toolName);
  if (!priorFailure) return undefined;
  const memories = antiPatternMemories(dataset, input, toolName, collector);
  const lines = [
    `this failed before: ${toolName}`,
    `- prior failure safeSummary: ${renderSafeSummary(priorFailure)}`
  ];
  for (const item of memories.items) {
    const title = oneLine(item.title, 80);
    const content = oneLine(item.content, 180);
    if (title || content) lines.push(`- matching anti-pattern memory: ${[title, content].filter(Boolean).join(": ")}`);
  }
  return {
    additionalContext: capTextByTokens(lines.join("\n"), FAILURE_PRECEDENT_TOKEN_CAP),
    contextArtifacts: memories.contextArtifacts
  };
}

function objectiveRecitation(dataset: HubDataset, input: HookEvaluationInput): string {
  const parts: string[] = [];
  if (input.task) parts.push(`task="${oneLine(input.task, 220)}"`);
  if (input.goalId) {
    const goal = dataset.goalProfiles.find((item) => item.id === input.goalId && isResourceInScope(item, input.workspaceId, input.projectId));
    parts.push(`goal="${oneLine(goal?.name ?? input.goalId, 160)}"`);
  }
  const boundIntent = input.sessionIntent === undefined
    ? readBoundSessionIntent(dataset.sessions, input.sessionId, { workspaceId: input.workspaceId, projectId: input.projectId, actorId: input.actorId })
    : undefined;
  const intent = input.sessionIntent ?? boundIntent?.text;
  if (intent) parts.push(`sessionIntent="${oneLine(intent, 180)}"`);
  return parts.length > 0
    ? `Objective recitation: continue ${parts.join("; ")}.`
    : "Objective recitation: continue the current Serai-governed task in this scope.";
}

function latestCompactionArtifact(dataset: HubDataset, input: HookEvaluationInput) {
  // An actor is shared by many native threads (and their delegates). Automatic
  // re-anchor may only restore this session; cross-session handoff is explicit.
  if (!input.sessionId) return undefined;
  return (dataset.compactionArtifacts ?? [])
    .filter((artifact) =>
      artifact.workspaceId === input.workspaceId &&
      artifact.actorId === input.actorId &&
      artifact.surface === input.surface &&
      artifact.sessionId === input.sessionId &&
      (!input.runId || artifact.runId === input.runId || artifact.sourceRunId === input.runId) &&
      (!input.projectId ? !artifact.projectId : artifact.projectId === input.projectId)
    )
    .sort((left, right) =>
      Date.parse(right.createdAt) - Date.parse(left.createdAt) ||
      right.id.localeCompare(left.id)
    )[0];
}

interface PostCompactSiblingLaneClaim {
  index: number;
  laneRole?: string;
  readOnly?: boolean;
  laneClaims: string[];
}

function arrayOfStrings(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  if (typeof value === "string" && value.trim().length > 0) return [value.trim()];
  return [];
}

function readPostCompactSiblingLaneClaims(metadata?: Record<string, unknown>): PostCompactSiblingLaneClaim[] {
  const fleetBatch = metadata?.fleetBatch;
  if (!isRecord(fleetBatch) || fleetBatch.schemaVersion !== "fleet-batch-lanes.v1") return [];
  const rawSiblings = fleetBatch.siblingLaneClaims;
  if (!Array.isArray(rawSiblings)) return [];
  return rawSiblings.flatMap((item): PostCompactSiblingLaneClaim[] => {
    if (!isRecord(item)) return [];
    const index = typeof item.index === "number" && Number.isFinite(item.index) ? item.index : undefined;
    const laneClaims = arrayOfStrings(item.laneClaims);
    if (index === undefined || laneClaims.length === 0) return [];
    return [{
      index,
      laneRole: typeof item.laneRole === "string" && item.laneRole.trim() ? item.laneRole.trim() : undefined,
      readOnly: typeof item.readOnly === "boolean" ? item.readOnly : undefined,
      laneClaims
    }];
  });
}

function renderDelegationPostCompactRestore(dataset: HubDataset, input: HookEvaluationInput): string | undefined {
  const match = resolveDelegationTask(dataset, input);
  if (!match) return undefined;
  const laneClaims = match.task.laneClaims?.length ? match.task.laneClaims : match.delegation?.laneClaims ?? [];
  const fleet = readFleetLaneMetadata(match.task.metadata) ?? readFleetLaneMetadata(match.delegation?.metadata);
  const siblingClaims = readPostCompactSiblingLaneClaims(match.task.metadata).length > 0
    ? readPostCompactSiblingLaneClaims(match.task.metadata)
    : readPostCompactSiblingLaneClaims(match.delegation?.metadata);
  const requiredFields = new Set(fleet?.completionContract.requiredResultFields ?? []);
  const lines = [
    "Delegation lane restore:",
    `- task: ${match.task.id}${match.task.runId ? ` (run ${match.task.runId})` : ""}; status: ${match.task.status}.`
  ];
  if (laneClaims.length > 0) {
    lines.push(`- owned laneClaims: ${laneClaims.join(", ")}. Stay inside this lane; ask before crossing it.`);
  }
  if (siblingClaims.length > 0) {
    lines.push(
      "- sibling do-not-touch lanes: " +
      siblingClaims.map((lane) =>
        `batch item ${lane.index}${lane.laneRole ? ` ${lane.laneRole}` : ""}${lane.readOnly === true ? " read-only" : ""}: ${lane.laneClaims.join(", ")}`
      ).join("; ")
    );
  }
  if (fleet) {
    lines.push(`- fleet role: ${fleet.laneRole ?? "ad-hoc"}; category: ${fleet.category}; adapter: ${fleet.providerAdapter}; read-only: ${fleet.readOnly ? "yes" : "no"}.`);
    lines.push(`- completion fields: ${fleet.completionContract.requiredResultFields.join(", ")}.`);
    if (fleet.completionContract.externalVerifierRequired) {
      lines.push("- verifier required: a separate code-reviewer/gate-reviewer must approve this writable lane with evidence before join.");
    }
    if (requiredFields.has("diagnostics")) {
      lines.push("- diagnostics: successful executor completion needs at least one passed command/scope/evidenceRef covering touched files.");
    }
    if (requiredFields.has("reviewDecision")) {
      lines.push("- reviewDecision: use approve/pass/ready or reject/revise/changes-requested/blocked/fail; vague prose is not accepted.");
    }
    if (requiredFields.has("verificationStatus")) {
      lines.push("- verificationStatus: only passed can be ready; failed or blocked keeps the fleet not ready even with an approve verdict (verification_not_passed).");
    }
  }
  return lines.join("\n");
}

function renderPostCompactRestore(
  dataset: HubDataset,
  input: HookEvaluationInput,
  skillHintBlock?: RenderedSkillHintBlock
): { text: string; visibleSkillHintCharacters: number } {
  const identity =
    `Scoped identity: actor ${input.actorId} on ${input.surface}; ` +
    `workspace ${input.workspaceId}${input.projectId ? ` / project ${input.projectId}` : " / global scope"}.`;
  const artifact = latestCompactionArtifact(dataset, input);
  const restore = artifact
    ? [
        `Restore artifact: ${oneLine(artifact.title, 120) ?? artifact.id}.`,
        `Summary: ${oneLine(artifact.summary, 260) ?? "compaction summary unavailable"}.`,
        `Safe content: ${oneLine(stableJson(artifact.safeContent), 800) ?? "{}"}.`
      ].join("\n")
    : "No compaction artifact found for this actor and scope; re-anchor from scoped identity and the objective below.";
  const objective = objectiveRecitation(dataset, input);
  const delegationRestore = renderDelegationPostCompactRestore(dataset, input);
  const bodyParts = [identity, delegationRestore, restore, skillHintBlock?.text].filter((part): part is string => Boolean(part));
  const skillHintStart = skillHintBlock
    ? bodyParts.slice(0, -1).join("\n\n").length + (bodyParts.length > 1 ? 2 : 0)
    : undefined;
  let body = bodyParts.join("\n\n");
  while (countTokens(`${body}\n\n${objective}`, "mixed") > POST_COMPACT_RESTORE_TOKEN_CAP && body.includes("\n")) {
    body = body.split("\n").slice(0, -1).join("\n").trim();
  }
  if (countTokens(`${body}\n\n${objective}`, "mixed") > POST_COMPACT_RESTORE_TOKEN_CAP) {
    body = capTextByTokens(body, Math.max(1, POST_COMPACT_RESTORE_TOKEN_CAP - countTokens(objective, "mixed") - 8));
  }
  const visibleSkillHintCharacters = skillHintStart === undefined
    ? 0
    : Math.max(0, Math.min(skillHintBlock?.text.length ?? 0, body.length - skillHintStart));
  // The hint pointer and its immutable load contract are one delivery unit.
  // PostCompact trims from the end by line, so a cap can otherwise leave the
  // pointer visible after removing the contract line.
  if (
    skillHintStart !== undefined &&
    visibleSkillHintCharacters > 0 &&
    visibleSkillHintCharacters < (skillHintBlock?.text.length ?? 0)
  ) {
    body = body.slice(0, skillHintStart).trimEnd();
  }
  return {
    text: `${body}\n\n${objective}`,
    visibleSkillHintCharacters: skillHintStart === undefined
      ? 0
      : Math.max(0, Math.min(skillHintBlock?.text.length ?? 0, body.length - skillHintStart))
  };
}

function postCompactRestoreReceiptMetadata(dataset: HubDataset, input: HookEvaluationInput, additionalContext: string): Record<string, unknown> {
  const artifact = latestCompactionArtifact(dataset, input);
  const objective = objectiveRecitation(dataset, input);
  return {
    postCompactRestore: {
      schemaVersion: "postcompact-restore.v1",
      restored: true,
      artifact: artifact
        ? {
            found: true,
            id: artifact.id,
            kind: artifact.kind,
            title: artifact.title,
            runId: artifact.runId,
            sourceRunId: artifact.sourceRunId,
            sourceReceiptIds: artifact.sourceReceiptIds
          }
        : {
            found: false
          },
      missingArtifact: artifact
        ? { status: "not_missing" }
        : { status: "missing", reason: "No compaction artifact found for this actor and scope." },
      objective: {
        task: input.task ?? null,
        sessionIntent: input.sessionIntent ?? null,
        preserved: true,
        preservedLast: additionalContext.trim().endsWith(objective)
      }
    }
  };
}

export function isCompactSessionStart(input: HookEvaluationInput): boolean {
  return input.eventName === "SessionStart" && /\bsource:compact\b/.test(input.taskHint ?? "");
}

/** The exact installed-lifecycle branch that requires a resolved workspace tuning snapshot. */
/**
 * Build the pure execution plan beside the branch helpers it describes. Production hosts resolve
 * tuning from this plan before evaluation; the evaluator reuses the same failure-precedent plan,
 * so host prediction and core retrieval cannot drift into separate predicates.
 */
export function planHookEvaluation(
  dataset: HubDataset,
  input: HookEvaluationInput,
  options: { mode?: HookEvaluationMode } = {}
): HookEvaluationPlan {
  const mode = options.mode ?? "full";
  const none = (): HookEvaluationPlan => ({ input, mode, tuningNeed: { kind: "none" } });
  const consume = (consumer: HookTuningConsumer, failurePrecedent?: HookEvaluationPlan["failurePrecedent"]): HookEvaluationPlan => ({
    input,
    mode,
    tuningNeed: { kind: "consume", consumers: [consumer] },
    ...(failurePrecedent ? { failurePrecedent } : {})
  });
  if (mode === "decision-only") return none();
  if (input.eventName === "PostCompact" || isCompactSessionStart(input)) return consume("postcompact-context");
  if (input.eventName === "SessionStart") return consume("session-context-and-host-plan");
  if (input.eventName === "UserPromptSubmit") return consume("prompt-context-and-host-plan");
  if (input.eventName === "Stop") return consume("stop-closeout");

  const profile = findHarnessProfile(dataset, input);
  if (!profile) return none();
  if (input.eventName === "PreCompact") {
    return profile.rules.skillReviewMode !== "off" ? consume("precompact-skill-forge") : none();
  }
  if (input.eventName === "PreToolUse") {
    const tool = findTool(dataset, input);
    if (!tool || skillReflectionLaneToolBlockReason(dataset, input, tool)) return none();
    const toolInput = canonicalizeToolInput(input, tool);
    return riskHasFailurePrecedentRecall(tool.riskLevel) && latestFailureReceipt(dataset, toolInput, tool.name)
      ? consume("pretool-failure-precedent", { eventName: "PreToolUse", canonicalToolName: tool.name })
      : none();
  }
  if (input.eventName === "PostToolUse") {
    const tool = findTool(dataset, input);
    const toolInput = tool ? canonicalizeToolInput(input, tool) : input;
    return isFailurePostToolEvent(toolInput) &&
      Boolean(toolInput.toolName && latestFailureReceipt(dataset, toolInput, toolInput.toolName))
      ? consume("posttool-failure-precedent", { eventName: "PostToolUse", canonicalToolName: toolInput.toolName! })
      : none();
  }
  return none();
}

/** Compatibility projection retained for the frozen R3 callers/tests. */
export function resolveHarnessTuningConsumer(
  dataset: HubDataset,
  input: HookEvaluationInput
): HookTuningConsumer | undefined {
  const need = planHookEvaluation(dataset, input).tuningNeed;
  return need.kind === "consume" ? need.consumers[0] : undefined;
}

function postCompactRestoreEvaluation(
  dataset: HubDataset,
  input: HookEvaluationInput,
  collector?: BenchTraceCollector
): HookEvaluation {
  const bundle = buildContextBundle(dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    goalId: input.goalId,
    task: input.task,
    taskHint: input.taskHint,
    sessionIntent: input.sessionIntent,
    tuning: input.tuning,
    lifecycle: "compaction" as const
  }, {}, collector);
  const suppressSkillSlugs = [...sessionSuppressedSkillSlugs(dataset.hookEvents, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    sessionId: input.sessionId,
    actorId: input.actorId,
    surface: input.surface
  })];
  const skillHints = selectSkillHintsWithReasons(bundle, {
    limit: 2,
    materialization: input.skillHintMaterialization,
    ...(input.loadedSkillNames?.length ? { loadedSkillNames: input.loadedSkillNames } : {}),
    ...(suppressSkillSlugs.length ? { suppressSkillSlugs } : {})
  });
  const advertisementMode = resolveSkillAdvertisementMode(input.tuning);
  const skillHintBlock = renderSkillAdvertisementForHook(advertisementMode, bundle, skillHints);
  const restore = renderPostCompactRestore(dataset, input, skillHintBlock);
  const additionalContext = restore.text;
  const deliveredSkillHintIds = skillHintBlock?.hints
    .filter((hint) => hint.endOffset <= restore.visibleSkillHintCharacters)
    .map((hint) => hint.skillId) ?? [];
  const receipt = receiptForHook(input, "read", "executed", { restored: true }, postCompactRestoreReceiptMetadata(dataset, input, additionalContext));
  const reason = input.eventName === "SessionStart"
    ? "Compact SessionStart restored scoped identity, latest compaction artifact, and objective recitation."
    : "PostCompact restored scoped identity, latest compaction artifact, and objective recitation.";
  const event = createHookRecord(input, input.eventName === "SessionStart" ? "allow" : "record", reason, {
    receiptId: receipt.id,
    metadata: {
      additionalContext,
      ...(skillHints.length ? {
        skillHints: skillHints.map((hint) => skillHintMetadata(hint, bundle.intent.tokens))
      } : {})
    }
  });
  return finalizeSkillHintDeliveryOnHookEvaluation({
    decision: event.decision,
    reason,
    event,
    receipt,
    skillHints: compactSkillHints(skillHints)
  }, {
    advertisementMode,
    ...(advertisementMode === "hints" ? {} : { advertisedSkillIds: skillHintBlock?.advertisedSkillIds ?? [] }),
    channels: {
      "hook-additional-context": {
        deliveredSkillIds: deliveredSkillHintIds,
        ...(deliveredSkillHintIds.length < skillHints.length ? { dropReason: "budget" as const } : {})
      }
    }
  });
}

function taskMatchesSubagentContext(task: { assignedActorId?: UUID; assignedSurface?: HookEvaluationInput["surface"]; status?: string }, input: HookEvaluationInput): boolean {
  if (task.assignedActorId && task.assignedActorId !== input.actorId) return false;
  if (task.assignedSurface && task.assignedSurface !== input.surface) return false;
  return task.status === "waiting_agent" || task.status === "running";
}

function resolveDelegationTask(dataset: HubDataset, input: HookEvaluationInput) {
  // Native hooks carry taskId separately from semantic task text. In particular,
  // compact SessionStart adds source:compact to taskHint. Never infer ownership
  // from the number of tasks assigned to a shared actor/surface.
  const explicitId = input.taskId ?? [input.taskHint, input.task].find((value) =>
    Boolean(value && dataset.workflowTasks.some((task) => task.id === value))
  );
  if (explicitId) {
    const task = dataset.workflowTasks.find((item) =>
      item.id === explicitId &&
      item.kind === "delegation" &&
      isResourceInScope(item, input.workspaceId, input.projectId) &&
      (!input.runId || item.runId === input.runId) &&
      taskMatchesSubagentContext(item, input)
    );
    if (!task) return undefined;
    return { task, delegation: dataset.delegationRecords.find((item) => item.id === task.delegationId || item.taskId === task.id) };
  }
  return undefined;
}

function buildSubagentBriefContext(dataset: HubDataset, input: HookEvaluationInput): string | undefined {
  const match = resolveDelegationTask(dataset, input);
  if (!match) return undefined;
  const identity = `Delegate identity: actor ${input.actorId} on ${input.surface}; use only this delegated lane, not the parent context.`;
  // A99: lane execution context is host-known only — provider/surface/lane-role from the fleet
  // lane metadata or the task/delegation rows. mcpAvailable is deliberately never set here
  // (no trusted lane-capability fact exists), so that dimension fails open in the hint gate.
  const fleetLane = readFleetLaneMetadata(match.task.metadata) ?? readFleetLaneMetadata(match.delegation?.metadata);
  const laneProviderAdapter = fleetLane?.providerAdapter ?? match.task.providerAdapter ?? match.delegation?.providerAdapter;
  const laneProvider = fleetLane?.modelPolicy.provider ?? laneProviderAdapter?.split("/")[0];
  const laneSurface = match.task.assignedSurface ?? match.delegation?.assignedSurface ?? input.surface;
  const brief = buildDelegationBrief({
    task: match.task,
    delegation: match.delegation,
    // D9 delegate-brief convention, hub-owned (2026-07-11): delegates previously ran
    // skill-blind unless the orchestrator hand-pasted pointers into the lane content.
    skillPointers: selectDelegationSkillPointers(dataset, {
      workspaceId: input.workspaceId,
      projectId: match.task.projectId ?? input.projectId,
      actorId: input.actorId,
      text: [match.task.title, match.task.description, match.delegation?.instructions].filter(Boolean).join(" "),
      materialization: input.skillHintMaterialization,
      executionContext: {
        ...(laneProvider ? { provider: laneProvider } : {}),
        ...(laneSurface ? { surface: laneSurface } : {}),
        ...(fleetLane?.laneRole ? { taskKind: fleetLane.laneRole } : {})
      }
    })
  });
  return capTextByTokens(`${identity}\n\n${brief}`, SUBAGENT_BRIEF_TOKEN_CAP);
}

function compactSkillHints(hints: ReturnType<typeof selectSkillHintsWithReasons>): HookEvaluation["skillHints"] {
  return hints.map((hint) => ({ name: hint.name, loadPath: hint.loadPath, why: hint.why }));
}

/**
 * Detail-selected hints for filesystem renderers. Ranking may inspect authored skill fields
 * internally, but SEC-05A permits only bounded metadata and a body pointer to cross this passive
 * boundary.
 */
function selectSkillHintsWithReasons(
  bundle: ContextBundle,
  options: Parameters<typeof selectSkillHintCandidatesDetailed>[1]
) {
  return selectSkillHintCandidatesDetailed(bundle, options).filter((hint) => hint.selected);
}

/**
 * Mode-aware advertisement render for the live hook seam. The `hints` default delegates to the
 * incumbent `renderSkillHintBlock`, so the default bytes are unchanged by construction; every other
 * arm is opt-in through `hints.skillAdvertisementMode`.
 */
function renderSkillAdvertisementForHook(
  mode: SkillAdvertisementMode,
  bundle: ContextBundle,
  hints: ReturnType<typeof selectSkillHintsWithReasons>,
  maxTokens?: number
): RenderedSkillAdvertisementBlock | undefined {
  return renderSkillAdvertisementBlock({
    mode,
    eligibleSkills: bundle.skills,
    hints,
    ...(maxTokens !== undefined ? { maxTokens } : {})
  });
}

/**
 * The room a shared-cap context part actually has, given the parts rendered BEFORE it.
 *
 * W0.2: `joinCappedContextParts` caps the JOINED text, so a part rendered against the whole cap is
 * budgeting against room it does not own. The `\n\n` separator that will precede it is charged
 * here too, so the caller's ceiling is the real remainder rather than an optimistic one.
 */
export function remainingCappedContextTokens(
  precedingParts: readonly (string | undefined)[],
  tokenCap: number
): number {
  const rendered = precedingParts.map((part) => part?.trim()).filter((part): part is string => Boolean(part));
  if (rendered.length === 0) return tokenCap;
  const consumed = countTokens(`${rendered.join("\n\n")}\n\n`, "mixed");
  return Math.max(0, tokenCap - consumed);
}

function coachSuggestionKeyForSkillHint(skillId: string, intentTokens: string[]): string {
  const intentHash = sha256([...intentTokens].sort());
  return coachSuggestionKey("skill-match", `${skillId}:${intentHash}`);
}

function slugFallbackSkillId(slug: string): UUID {
  const stable = slug.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "skill";
  return `skill_${stable}`;
}

type PersistedSkillHintMetadata = {
  name: string;
  skillId: UUID;
  slug: string;
  why: string;
  matched?: string[];
  loadPath: string;
  score?: number;
  suggestionKey: string;
  basis?: "fallback";
};

function skillHintMetadata(
  hint: {
    name: string;
    skillId: UUID;
    slug: string;
    why: PersistedSkillHintMetadata["why"];
    matched?: string[];
    score?: number;
    loadPath?: string;
  },
  intentTokens: string[]
): PersistedSkillHintMetadata {
  return {
    name: hint.name,
    skillId: hint.skillId,
    slug: hint.slug,
    why: hint.why,
    matched: hint.matched,
    // Selected hints already carry a record-resolved pointer; the default only covers a caller
    // that hands us a hint with no pointer at all (no skill record in hand at this seam).
    loadPath: hint.loadPath ?? `${SKILL_HINT_DEFAULT_LOAD_ROOT}/${hint.slug}`,
    score: hint.score,
    suggestionKey: coachSuggestionKeyForSkillHint(hint.skillId, intentTokens)
  };
}

function fallbackSkillHintMetadata(
  bundle: ContextBundle,
  names: readonly string[],
  materialization?: HookEvaluationInput["skillHintMaterialization"]
): PersistedSkillHintMetadata[] {
  const skillsBySlug = new Map((bundle.skills ?? []).map((skill) => [slugifySkillName(skill.name), skill]));
  return names.map((name) => {
    const slug = slugifySkillName(name);
    const skill = skillsBySlug.get(slug);
    const skillId = skill?.id ?? slugFallbackSkillId(slug);
    return {
      name: skill?.name ?? name,
      skillId,
      slug,
      why: "fallback",
      // triage-0906 L3: the mandatory-prewarm fallback used to assert the repo path for skills it
      // had just looked up in the bundle — including user-level ones that live under `~`. Resolve
      // from the record when we have it; keep the byte-stable default for a name with no record.
      loadPath: skill ? resolveSkillHintLoadPath(skill, slug, materialization) : `${SKILL_HINT_DEFAULT_LOAD_ROOT}/${slug}`,
      score: 0,
      suggestionKey: coachSuggestionKeyForSkillHint(skillId, bundle.intent.tokens),
      basis: "fallback" as const
    };
  });
}

export const defaultHookEvents = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "PreCompact", "PostCompact"] as const;

// P3.R5: coding surfaces (codex, claude-code) additionally subscribe to SubagentStart/
// SubagentStop so a parent's fan-out children are visible to the audit chain + war room.
// defaultHookEvents stays at the base 6 for every other surface.
export const codingDefaultHookEvents = [...defaultHookEvents, "SubagentStart", "SubagentStop"] as const;

const codingSurfaces: ReadonlySet<AgentHarnessProfile["surface"]> = new Set(["codex", "claude-code"]);

export function createHarnessProfile(input: {
  id?: UUID;
  workspaceId: UUID;
  projectId?: UUID;
  surface?: AgentHarnessProfile["surface"];
  skillEveryNToolCalls?: number;
  enforcement?: AgentHarnessProfile["rules"]["enforcement"];
  skillActivationMode?: AgentHarnessProfile["rules"]["skillActivationMode"];
}): AgentHarnessProfile {
  const now = new Date().toISOString();
  const scope: ResourceScope = input.projectId ? "project" : "global";
  const events = input.surface && codingSurfaces.has(input.surface)
    ? [...codingDefaultHookEvents]
    : [...defaultHookEvents];

  return {
    id: input.id ?? randomUUID(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope,
    surface: input.surface ?? "all",
    enabled: true,
    events,
    rules: {
      requireHubForTools: true,
      requireReceipts: true,
      blockRawCredentials: true,
      enforcement: input.enforcement ?? "binding",
      skillEveryNToolCalls: input.skillEveryNToolCalls ?? 8,
      skillActivationMode: input.skillActivationMode ?? "manual-review",
      skillReviewMode: "passive",
      preferSkillUpdates: true,
      coach: { enabled: true, capabilityTeaching: true, adoptionWindowDays: 14 }
    },
    createdAt: now,
    updatedAt: now
  };
}

export interface HarnessProfileResolutionInput {
  workspaceId: UUID;
  projectId?: UUID;
  surface?: HookEvaluationInput["surface"] | "all";
  eventName?: HookEvaluationInput["eventName"];
  exactScope?: boolean;
}

function harnessProfileInExactScope(profile: AgentHarnessProfile, input: { workspaceId: UUID; projectId?: UUID }): boolean {
  if (profile.workspaceId !== input.workspaceId) return false;
  if (input.projectId) return profile.scope === "project" && profile.projectId === input.projectId;
  return profile.scope === "global" && !profile.projectId;
}

function compareHarnessProfileResolution(
  left: AgentHarnessProfile,
  right: AgentHarnessProfile,
  input: Pick<HarnessProfileResolutionInput, "surface">
): number {
  // T1-16: resolve by specificity, not array order — a broad workspace-global / `all`
  // profile must never shadow a project- or surface-specific one. Project beats global,
  // exact surface beats "all", newest updatedAt then id as deterministic tiebreaks.
  const scopeRank = (profile: AgentHarnessProfile) => (profile.scope === "project" ? 0 : 1);
  const surfaceRank = (profile: AgentHarnessProfile) => (
    input.surface === undefined ? 0 : profile.surface === input.surface ? 0 : profile.surface === "all" ? 1 : 2
  );
  return (
    scopeRank(left) - scopeRank(right) ||
    surfaceRank(left) - surfaceRank(right) ||
    Date.parse(right.updatedAt) - Date.parse(left.updatedAt) ||
    left.id.localeCompare(right.id)
  );
}

export function resolveHarnessProfiles(dataset: HubDataset, input: HarnessProfileResolutionInput): AgentHarnessProfile[] {
  return dataset.harnessProfiles
    .filter((profile) => {
      if (!profile.enabled) return false;
      if (input.exactScope) {
        if (!harnessProfileInExactScope(profile, input)) return false;
      } else if (!isResourceInScope(profile, input.workspaceId, input.projectId)) {
        return false;
      }
      if (input.surface !== undefined && profile.surface !== "all" && profile.surface !== input.surface) return false;
      if (input.eventName && !profile.events.includes(input.eventName)) return false;
      return true;
    })
    .sort((left, right) => compareHarnessProfileResolution(left, right, input));
}

/**
 * The row a writer must converge on for one harness-profile natural key, whether it is enabled or
 * not. Postgres carries two partial unique indexes on agent_harness_profiles
 * (`agent_harness_profiles_global_surface_idx` on (workspace_id, surface) where scope = 'global',
 * and `agent_harness_profiles_project_surface_idx` on (project_id, surface) where scope = 'project'),
 * while the repository upserts on the primary key only: a second row under a different id for the
 * same key is an insert, and it fails with 23505. The in-memory store does not enforce either
 * index, so every writer that creates a profile goes through this lookup. A disabled row still
 * owns its key; `resolveHarnessProfiles` skips it, which is exactly why writers used to miss it.
 */
export function findHarnessProfileByNaturalKey(
  dataset: Pick<HubDataset, "harnessProfiles">,
  key: { workspaceId: UUID; projectId?: UUID; surface: AgentHarnessProfile["surface"] }
): AgentHarnessProfile | undefined {
  return dataset.harnessProfiles
    .filter((profile) => harnessProfileInExactScope(profile, key) && profile.surface === key.surface)
    // One row per key in every durable store; the ordering only makes a legacy in-memory duplicate
    // deterministic (enabled first, then newest).
    .sort((left, right) =>
      Number(right.enabled) - Number(left.enabled) ||
      Date.parse(right.updatedAt) - Date.parse(left.updatedAt) ||
      left.id.localeCompare(right.id)
    )[0];
}

/**
 * A freshly created profile for a natural key that already has a DISABLED row takes that row's
 * identity instead of inserting a second one, and carries the row's runtime-only workspace consent
 * (`rules.jev`, see modes.ts / ADR jev-typed-scorer.v1) so re-enabling a profile never revokes it.
 * Everything else is the fresh profile the caller built: the dormant row's other rules are not
 * resurrected. Returns `fresh` unchanged when the key is free or held by an enabled row (callers
 * resolve enabled rows themselves before creating).
 */
export function adoptDormantHarnessProfile(
  dataset: Pick<HubDataset, "harnessProfiles">,
  fresh: AgentHarnessProfile
): AgentHarnessProfile {
  const dormant = findHarnessProfileByNaturalKey(dataset, fresh);
  if (!dormant || dormant.enabled) return fresh;
  return {
    ...fresh,
    id: dormant.id,
    createdAt: dormant.createdAt,
    rules: { ...fresh.rules, ...(dormant.rules.jev !== undefined ? { jev: dormant.rules.jev } : {}) }
  };
}

export function findHarnessProfile(dataset: HubDataset, input: HookEvaluationInput): AgentHarnessProfile | undefined {
  return resolveHarnessProfiles(dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    surface: input.surface,
    eventName: input.eventName
  })[0];
}

function findTool(dataset: HubDataset, input: HookEvaluationInput): ToolCatalogEntry | undefined {
  if (!input.toolName) return undefined;
  const access = resolveToolAccessForActor(dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    toolName: input.toolName
  });
  return access.decision === "allowed" ? access.tool : undefined;
}

function canonicalizeToolInput(input: HookEvaluationInput, tool: ToolCatalogEntry): HookEvaluationInput {
  if (input.toolName === tool.name) return input;
  return { ...input, toolName: tool.name };
}

function aliasMetadata(input: HookEvaluationInput, tool: ToolCatalogEntry): Pick<HookEventRecord, "metadata"> | undefined {
  if (input.toolName === tool.name) return undefined;
  return {
    metadata: {
      requestedToolName: input.toolName,
      canonicalToolName: tool.name
    }
  };
}

function findApproval(dataset: HubDataset, input: HookEvaluationInput, tool: ToolCatalogEntry): ApprovalRequest | undefined {
  const validation = validateApprovalForTool({
    dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    sessionId: input.sessionId,
    runId: input.runId,
    approvalId: input.approvalId,
    tool,
    inputHash: input.toolInput === undefined ? undefined : sha256(input.toolInput)
  });
  return validation.valid ? validation.approval : undefined;
}

function sessionReceiptIds(dataset: HubDataset, input: HookEvaluationInput): UUID[] {
  if (!input.sessionId) return [];
  return dataset.receipts
    .filter((receipt) =>
      projectScopedItemInInputScope(receipt, input) &&
      receipt.sessionId === input.sessionId
    )
    .map((receipt) => receipt.id);
}

function inPromptScope(
  item: { workspaceId: UUID; projectId?: UUID; actorId?: UUID; sessionId?: UUID; surface?: HookEvaluationInput["surface"] },
  input: HookEvaluationInput
): boolean {
  if (!projectScopedItemInInputScope(item, input)) return false;
  if (item.actorId && item.actorId !== input.actorId) return false;
  if (input.sessionId && item.sessionId && item.sessionId !== input.sessionId) return false;
  if (item.surface && item.surface !== input.surface) return false;
  return true;
}

// T6.2: the fallback age (for items without an explicit expiresAt) is the
// `approvals.pendingStalenessTtlMs` knob (default 30min, byte-identical to the old constant),
// per-workspace tunable so a slow-approval workspace can quiet the per-prompt nag.
function expiredOrAged(createdAt: string | undefined, expiresAt: string | undefined, nowMs: number, ttlMs: number): boolean {
  if (expiresAt) {
    const expiresAtMs = Date.parse(expiresAt);
    if (!Number.isNaN(expiresAtMs)) return expiresAtMs <= nowMs;
  }
  if (!createdAt) return false;
  const createdAtMs = Date.parse(createdAt);
  return !Number.isNaN(createdAtMs) && nowMs - createdAtMs >= ttlMs;
}

function pendingQuestionAgedPastTtl(message: HubDataset["delegationMessages"][number], nowMs: number, ttlMs: number): boolean {
  if (message.kind !== "question" || message.status !== "pending") return false;
  return expiredOrAged(message.createdAt, message.expiresAt, nowMs, ttlMs);
}

function skillHintTaskTokenHash(input: Pick<HookEvaluationInput, "task" | "taskHint">): string | undefined {
  const tokens = [
    ...normalizeSkillHintTokens(input.task),
    ...normalizeSkillHintTokens(input.taskHint)
  ];
  if (tokens.length === 0) return undefined;
  return sha256([...new Set(tokens)].sort());
}

function latestPromptDeltaMetadata(dataset: HubDataset, input: HookEvaluationInput): {
  promptLivenessHash?: string;
  skillHintTaskTokenHash?: string;
} {
  let promptLivenessHash: string | undefined;
  let promptLivenessHashCreatedAt = 0;
  let hasPromptLivenessHash = false;
  let skillHintTaskTokenHash: string | undefined;
  let skillHintTaskTokenHashCreatedAt = 0;
  let hasSkillHintTaskTokenHash = false;

  for (const event of dataset.hookEvents) {
    if (
      !projectScopedItemInInputScope(event, input) ||
      event.actorId !== input.actorId ||
      event.surface !== input.surface ||
      (input.sessionId && event.sessionId !== input.sessionId) ||
      event.eventName !== "UserPromptSubmit"
    ) {
      continue;
    }

    const createdAt = Date.parse(event.createdAt);
    const eventPromptLivenessHash = event.metadata?.promptLivenessHash;
    if (typeof eventPromptLivenessHash === "string" && (!hasPromptLivenessHash || createdAt > promptLivenessHashCreatedAt)) {
      promptLivenessHash = eventPromptLivenessHash;
      promptLivenessHashCreatedAt = createdAt;
      hasPromptLivenessHash = true;
    }

    const eventSkillHintTaskTokenHash = event.metadata?.skillHintTaskTokenHash;
    if (typeof eventSkillHintTaskTokenHash === "string" && (!hasSkillHintTaskTokenHash || createdAt > skillHintTaskTokenHashCreatedAt)) {
      skillHintTaskTokenHash = eventSkillHintTaskTokenHash;
      skillHintTaskTokenHashCreatedAt = createdAt;
      hasSkillHintTaskTokenHash = true;
    }
  }

  return { promptLivenessHash, skillHintTaskTokenHash };
}

function promptIntentDrifted(dataset: HubDataset, input: HookEvaluationInput): boolean {
  const boundIntent = readBoundSessionIntent(dataset.sessions, input.sessionId, { workspaceId: input.workspaceId, projectId: input.projectId, actorId: input.actorId });
  if (!boundIntent?.hash) return false;
  const promptValue = input.sessionIntent ?? input.taskHint ?? input.task;
  const promptIntent = normalizeSessionIntent({ value: promptValue ?? null, source: "argument" });
  if (!promptIntent.active || !promptIntent.hash) return false;
  if (input.sessionIntent !== undefined) {
    if (promptIntent.hash === boundIntent.hash) return false;
    // Cross-version guard (2026-09-20). The intent hash covers `{ text, tokens }`, and the
    // tokenizer changed on 2026-09-19, so a NON-ASCII intent bound before that re-hashes and
    // would report a drift that never happened. Recompute the same text with the legacy
    // tokenizer: if THAT is the stored hash, the text is unchanged and the intent has not
    // drifted. ASCII intents cannot reach a different verdict here — the two tokenizers agree on
    // ASCII, so the legacy hash equals the one just compared. Nothing stored is rewritten.
    // Remove together with `legacySessionIntentHash` once stored intents have turned over.
    return !promptIntent.text || legacySessionIntentHash(promptIntent.text) !== boundIntent.hash;
  }
  const boundTokens = new Set(boundIntent.tokens);
  return promptIntent.tokens.length > 0 && promptIntent.tokens.every((token) => !boundTokens.has(token));
}

function renderUserPromptEscalation(input: {
  surface: HookEvaluationInput["surface"];
  intentDrift: boolean;
  stateChanged: boolean;
  pendingApprovals: number;
  pendingQuestions: number;
  previousLivenessHash?: string;
  currentLivenessHash?: string;
}): string | undefined {
  const lines = ["Serai staleness check:"];
  if (input.intentDrift) lines.push("- Prompt intent/scope drifted from the bound session intent; re-anchor before relying on old context.");
  if (input.stateChanged) {
    const reanchor = input.surface === "mcp" || input.surface === "chatgpt-desktop" || input.surface === "claude-desktop"
      ? "call hub_get_context_frame with purpose reanchor"
      : "run hub context-frame --purpose reanchor";
    lines.push(`- Durable context changed since the last prompt frame (${input.previousLivenessHash?.slice(0, 12)} -> ${input.currentLivenessHash?.slice(0, 12)}); ${reanchor}.`);
  }
  if (input.pendingApprovals > 0 || input.pendingQuestions > 0) {
    const parts = [
      input.pendingApprovals > 0 ? `${input.pendingApprovals} pending approval(s)` : undefined,
      input.pendingQuestions > 0 ? `${input.pendingQuestions} pending delegate question(s)` : undefined
    ].filter(Boolean).join(", ");
    lines.push(`- ${parts} aged past TTL; resolve or explicitly continue with the default.`);
  }
  if (lines.length === 1) return undefined;
  let rendered = lines.join("\n");
  if (countTokens(rendered, "mixed") <= USER_PROMPT_ESCALATION_TOKEN_CAP) return rendered;
  rendered = lines.slice(0, 3).join("\n");
  return countTokens(rendered, "mixed") <= USER_PROMPT_ESCALATION_TOKEN_CAP ? rendered : lines[0];
}

// ctx-audit-v1 P4a: derive which skill a tool call LOADED from the session's own
// evidence, so skill-usage feedback no longer depends on the harness self-reporting
// loadedSkillNames. The signals: a native skill tool (Claude Code's `Skill` command/name arg,
// Hermes's `skill_view` name), a Read of a skill body (`.agents|.claude|.codex/skills/<slug>/SKILL.md`)
// and a read-only shell read of the same path (Codex's `cat`/`sed -n`, LOADREG-F8). Stamped
// onto the PostToolUse event metadata and later aggregated across the session by
// host-integration's persistSkillHintOutcomes. Fully-external harnesses that route skill
// loads through neither a hook-visible tool call nor a loadedSkillNames report stay
// unobservable — that boundary is documented where the metadata is read.
//
// F-HARNESS-SKILL-BODY-NESTED-PATHS-UNOBSERVED-001: skill roots can be nested (a category
// grouping directory before the skill dir, e.g. `.codex/skills/public/audit/SKILL.md`), so
// the pattern skips any number of intermediate segments and captures the LEAF directory
// (the segment immediately before /SKILL.md) as the slug. The leaf matches how an offered
// hint's slug is derived (slugifySkillName(name)); single-level roots capture identically.
const skillBodyReadPattern = /(?:^|\/)\.(?:agents|claude|codex)\/skills\/(?:[^/]+\/)*([^/]+)\/skill\.md$/i;

/**
 * LOAD-REGRESSION-0925: host tools that WRITE a file. A path that names a SKILL.md under one of
 * these is authoring, not a load: live 2026-09-24, `Edit` calls on a lane worktree's SKILL.md
 * files were recorded as `skill_body_read` loads, the native-load ledger minted phantom rows for
 * the session, and a genuine `Skill`-tool load of the same skill hours later was folded into them.
 *
 * Matched on the normalized leaf name (lowercase, MCP `server__tool` prefix dropped, `_`/`-`
 * removed), so `Write`, `write_file` and `mcp__filesystem__write_file` all resolve to `write…`.
 * A denylist rather than a read allowlist on purpose: an unrecognized reader must keep counting
 * as a load, because a missed load is invisible while a recorded one can still be audited.
 */
const SKILL_BODY_AUTHORING_TOOLS = new Set([
  "edit",
  "multiedit",
  "write",
  "notebookedit",
  "writefile",
  "editfile",
  "createfile",
  "applypatch",
  "patch",
  "deletefile",
  "movefile",
  // Cursor's `search_replace` and Gemini CLI's `replace` (review F7).
  "searchreplace",
  "replace"
]);
/** Text-editor tools that multiplex a read (`view`) and writes under one tool name. */
const SKILL_BODY_EDITOR_TOOLS = new Set(["strreplacebasededittool", "strreplaceeditor", "texteditor"]);

function normalizedHostToolLeaf(toolName: string): string {
  const normalized = toolName.trim().toLowerCase();
  const leaf = normalized.replace(/^functions(?:\.|:)/, "").split("__").pop() ?? "";
  return leaf.replace(/[^a-z0-9]/g, "");
}

function isSkillBodyAuthoringCall(toolName: string, record: Record<string, unknown>): boolean {
  const leaf = normalizedHostToolLeaf(toolName);
  if (SKILL_BODY_AUTHORING_TOOLS.has(leaf)) return true;
  if (SKILL_BODY_EDITOR_TOOLS.has(leaf)) {
    const command = typeof record.command === "string" ? record.command.trim().toLowerCase() : "";
    return command !== "view";
  }
  return false;
}

const skillLoadSourceKinds = new Set<SkillLoadSource["sourceKind"]>([
  "explicit_report",
  "native_skill_tool",
  "skill_body_read",
  "hub_get_skill",
  "hub_use_skill",
  "manual"
]);

function skillLoadSource(name: string, sourceKind: SkillLoadSource["sourceKind"], details: Omit<SkillLoadSource, "name" | "slug" | "sourceKind"> = {}): SkillLoadSource {
  const trimmed = name.trim();
  return {
    name: trimmed,
    slug: slugifySkillName(trimmed),
    sourceKind,
    ...details
  };
}

function normalizedSkillLoadSources(value: unknown): SkillLoadSource[] {
  if (!Array.isArray(value)) return [];
  const sources: SkillLoadSource[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const name = typeof record.name === "string" && record.name.trim()
      ? record.name.trim()
      : typeof record.slug === "string" && record.slug.trim() ? record.slug.trim() : undefined;
    const sourceKind = typeof record.sourceKind === "string" && record.sourceKind.trim()
      ? record.sourceKind as SkillLoadSource["sourceKind"]
      : undefined;
    if (!name || !sourceKind || !skillLoadSourceKinds.has(sourceKind)) continue;
    sources.push({
      name,
      slug: typeof record.slug === "string" && record.slug.trim() ? slugifySkillName(record.slug) : slugifySkillName(name),
      sourceKind,
      toolName: typeof record.toolName === "string" ? record.toolName : undefined,
      path: typeof record.path === "string" ? record.path : undefined,
      command: typeof record.command === "string" ? record.command : undefined,
      metadata: record.metadata && typeof record.metadata === "object" && !Array.isArray(record.metadata)
        ? record.metadata as Record<string, unknown>
        : undefined
    });
  }
  return sources;
}

function mergeSkillLoadSources(...groups: Array<readonly SkillLoadSource[] | undefined>): SkillLoadSource[] | undefined {
  const byKey = new Map<string, SkillLoadSource>();
  for (const group of groups) {
    for (const source of group ?? []) {
      const key = `${source.slug}:${source.sourceKind}:${source.path ?? ""}:${source.command ?? ""}`;
      if (!byKey.has(key)) byKey.set(key, source);
    }
  }
  return byKey.size > 0 ? [...byKey.values()] : undefined;
}

/**
 * LOADREG-F8: Hermes loads a skill through `skill_view {name, file_path?}`. Omitting `file_path`
 * returns the skill's SKILL.md; a `file_path` names a linked reference/template/script inside the
 * skill, which is reading skill material, not loading the skill. `name` is a bare skill name, a
 * nested `category/skill` path, or a plugin-qualified `plugin:skill`; the LEAF names the slug, as
 * `skillBodyReadPattern` captures the leaf directory.
 */
function hermesSkillViewLoadName(record: Record<string, unknown>): string | undefined {
  const raw = typeof record.name === "string" ? record.name.trim() : "";
  if (!raw) return undefined;
  const filePathValue = record.file_path ?? record.filePath;
  const filePath = typeof filePathValue === "string" ? filePathValue.trim().replace(/\\/g, "/") : "";
  if (filePath && (filePath.split("/").pop() ?? "").toLowerCase() !== "skill.md") return undefined;
  const leaf = (raw.split(":").pop() ?? "").split("/").filter((segment) => segment.trim()).pop()?.trim();
  return leaf || undefined;
}

/**
 * LOADREG-F8: Codex reads a skill body through its shell tools (`shell`, `exec_command`,
 * `local_shell`), and any host can do the same through `Bash`. Spelling variance (`functions.`
 * prefixes, `shell.` namespaces) resolves through the harness's own shell-carrier normalizer.
 * `run_shell_command` and `container.exec` carry complete POSIX commands too; interactive
 * `write_stdin`, language REPLs and PowerShell stay outside this lexer.
 */
const SHELL_SKILL_LOAD_TOOL_KEYS: ReadonlySet<string> = new Set([
  "shell", "bash", "exec_command", "local_shell", "terminal", "run_shell_command", "container.exec"
]);

function shellSkillLoadToolKey(toolName: string): string | undefined {
  const key = shellEquivalentToolKey(toolName) ??
    (/^(?:functions(?:\.|__|:))?(shell|terminal|run_shell_command)$/.exec(toolName.trim().toLowerCase())?.[1]);
  return key && SHELL_SKILL_LOAD_TOOL_KEYS.has(key) ? key : undefined;
}

/**
 * Every skill-body path ends in SKILL.md, so a command whose text never names one is skipped before
 * any parsing: the PostToolUse capture runs on every shell call.
 */
function shellCarrierMentionsSkillBody(carrier: string | readonly string[]): boolean {
  const text = typeof carrier === "string" ? carrier : carrier.join(" ");
  return /skill\.md/i.test(text);
}

/** The command a shell carrier ran: a script string, or an argv array the host already split. */
function shellCommandCarrier(toolInput: unknown): string | readonly string[] | undefined {
  if (typeof toolInput === "string") return toolInput.trim() ? toolInput : undefined;
  if (!toolInput || typeof toolInput !== "object" || Array.isArray(toolInput)) return undefined;
  const record = toolInput as Record<string, unknown>;
  const action = record.action && typeof record.action === "object" && !Array.isArray(record.action)
    ? record.action as Record<string, unknown>
    : undefined;
  const candidate = record.command ?? record.cmd ?? action?.command;
  if (typeof candidate === "string") return candidate.trim() ? candidate : undefined;
  if (Array.isArray(candidate) && candidate.length > 0 && candidate.every((item) => typeof item === "string")) {
    return candidate as string[];
  }
  return undefined;
}

const SHELL_SCRIPT_WRAPPERS: ReadonlySet<string> = new Set(["bash", "sh", "zsh"]);
/** Nesting bound for `bash -lc "<cmd>"` unwrapping; anything deeper is treated as unreadable. */
const SHELL_WRAPPER_MAX_DEPTH = 2;

/**
 * The script a `bash|sh|zsh [-flags] -c <script>` clause runs (`-c`, `-lc`, `-cl`, `--login -c`).
 * `undefined` = not a wrapper; `null` = a wrapper whose script cannot be read (`bash script.sh`).
 */
function shellWrappedScript(words: readonly string[]): string | null | undefined {
  if (!SHELL_SCRIPT_WRAPPERS.has(shellBasename(words[0] ?? ""))) return undefined;
  for (let index = 1; index < words.length; index += 1) {
    const word = words[index]!;
    if (/^-[a-z]*c[a-z]*$/.test(word)) return words[index + 1] ?? null;
    if (!word.startsWith("-")) return null;
  }
  return null;
}

/**
 * Every simple command a shell carrier runs, with `bash -lc "<cmd>"` wrappers unwrapped. `undefined`
 * means the command is outside what can be read with confidence: redirections and heredocs (the
 * parser refuses `<`/`>`), command substitution, grouping, comments, or wrappers nested past the
 * bound. Such a command is never a load.
 */
function shellSimpleCommands(carrier: string | readonly string[], depth = 0): string[][] | undefined {
  let clauses: string[][];
  if (typeof carrier === "string") {
    const parsed = parseShellCommand(stripLiteralStderrNullRedirections(carrier));
    if (!parsed) return undefined;
    clauses = parsed.clauses.map((clause) => clause.words);
  } else {
    clauses = [[...carrier]];
  }
  const commands: string[][] = [];
  for (const words of clauses) {
    const script = shellWrappedScript(words);
    if (script === undefined) {
      commands.push(words);
      continue;
    }
    if (script === null || depth >= SHELL_WRAPPER_MAX_DEPTH) return undefined;
    const nested = shellSimpleCommands(script, depth + 1);
    if (!nested) return undefined;
    commands.push(...nested);
  }
  return commands;
}

/**
 * Remove only the literal, unquoted shell clauses `2>/dev/null` and `2> /dev/null`. They suppress
 * diagnostics without changing the reader's file operand. Every other redirection remains in the
 * text and therefore keeps `parseShellCommand` fail-closed.
 */
function stripLiteralStderrNullRedirections(command: string): string {
  let quote: "'" | "\"" | undefined;
  let escaped = false;
  let output = "";
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (escaped) {
      output += char;
      escaped = false;
      continue;
    }
    if (char === "\\" && quote !== "'") {
      output += char;
      escaped = true;
      continue;
    }
    if (quote) {
      output += char;
      if (char === quote) quote = undefined;
      continue;
    }
    if (char === "'" || char === "\"") {
      quote = char;
      output += char;
      continue;
    }
    if (char === "2" && (index === 0 || /\s|[;&|]/.test(command[index - 1]!))) {
      const match = /^2>[ \t]*\/dev\/null(?=$|[ \t\n;&|])/.exec(command.slice(index));
      if (match) {
        output += " ".repeat(match[0].length);
        index += match[0].length - 1;
        continue;
      }
    }
    output += char;
  }
  return output;
}

/** Pagers and printers that only show a file. `sed` counts only as a `-n` bounded print. */
const SHELL_SKILL_BODY_READERS: ReadonlySet<string> = new Set(["cat", "head", "tail", "less", "more", "bat", "nl"]);
const SHELL_FILE_COPIERS: ReadonlySet<string> = new Set(["cp", "mv", "install", "ln", "rsync"]);
const SHELL_DIRECT_FILE_WRITERS: ReadonlySet<string> = new Set(["touch", "rm", "truncate", "patch"]);

function shellSkillBodyPath(word: string): RegExpExecArray | null {
  return skillBodyReadPattern.exec(word.replace(/\\/g, "/"));
}

/**
 * A clause that writes a file: `tee`, an in-place `sed -i`/`perl -i`, or `cp`/`mv`/`install` with a
 * skill body among its operands. Mirrors `isSkillBodyAuthoringCall`: one authoring clause makes the
 * whole command authoring, so `cat SKILL.md | tee SKILL.md` is never a load.
 */
function shellClauseAuthors(words: readonly string[]): boolean {
  const head = shellBasename(words[0] ?? "");
  const args = words.slice(1);
  if (head === "tee") return true;
  if (head === "sed") return args.some((word) => word.startsWith("--in-place") || /^-[a-zA-Z]*i/.test(word));
  if (head === "perl") return args.some((word) => /^-[^-\s]*i/.test(word));
  if (SHELL_FILE_COPIERS.has(head)) return args.some((word) => shellSkillBodyPath(word) !== null);
  if (SHELL_DIRECT_FILE_WRITERS.has(head)) return args.some((word) => shellSkillBodyPath(word) !== null);
  if (head === "dd") return args.some((word) => word.startsWith("of=") && shellSkillBodyPath(word.slice(3)) !== null);
  if (head === "git" && shellBasename(args[0] ?? "") === "mv") {
    return args.slice(1).some((word) => shellSkillBodyPath(word) !== null);
  }
  return false;
}

function shellClauseIsSedBoundedPrint(words: readonly string[]): boolean {
  if (!words.slice(1).includes("-n")) return false;
  return shellClauseIsConfidentReadOnly([...words]);
}

/**
 * LOADREG-F8: a shell read of a skill body — `cat ~/.codex/skills/x/SKILL.md`,
 * `bash -lc "sed -n 1,80p .agents/skills/x/SKILL.md"` — is a `skill_body_read`. Only read-only
 * readers count, and any authoring clause, redirection or heredoc makes the whole command a
 * non-load: a false load inflates attention and repair-ask eligibility, a missed one is only quiet.
 */
function shellSkillBodyReadSources(toolName: string, toolInput: unknown): SkillLoadSource[] {
  const carrier = shellCommandCarrier(toolInput);
  if (carrier === undefined || !shellCarrierMentionsSkillBody(carrier)) return [];
  const commands = shellSimpleCommands(carrier);
  if (!commands || commands.some(shellClauseAuthors)) return [];
  const sources: SkillLoadSource[] = [];
  for (const words of commands) {
    const head = shellBasename(words[0] ?? "");
    const reader = SHELL_SKILL_BODY_READERS.has(head) || (head === "sed" && shellClauseIsSedBoundedPrint(words));
    if (!reader) continue;
    for (const word of words.slice(1)) {
      const match = shellSkillBodyPath(word);
      if (match?.[1]) sources.push(skillLoadSource(match[1], "skill_body_read", { toolName, path: word.replace(/\\/g, "/") }));
    }
  }
  return sources;
}

export function loadedSkillSourcesFromToolCall(toolName: string | undefined, toolInput: unknown): SkillLoadSource[] {
  if (!toolName) return [];
  const name = toolName.trim().toLowerCase();
  const record = toolInput && typeof toolInput === "object" && !Array.isArray(toolInput)
    ? toolInput as Record<string, unknown>
    : {};
  const sources: SkillLoadSource[] = [];
  if (name === "skill") {
    for (const key of ["command", "skill", "name", "skill_name", "skillName"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) {
        sources.push(skillLoadSource(value, "native_skill_tool", { toolName }));
      }
    }
  }
  if (name === "skill_view") {
    const viewed = hermesSkillViewLoadName(record);
    if (viewed) sources.push(skillLoadSource(viewed, "native_skill_tool", { toolName }));
  }
  if (shellSkillLoadToolKey(toolName)) sources.push(...shellSkillBodyReadSources(toolName, toolInput));
  // Writing a skill body is authoring it, never loading it (LOAD-REGRESSION-0925).
  const bodyPathKeys = isSkillBodyAuthoringCall(toolName, record) ? [] : ["file_path", "filePath", "path", "notebook_path"];
  for (const key of bodyPathKeys) {
    const value = record[key];
    if (typeof value !== "string") continue;
    const path = value.replace(/\\/g, "/");
    const match = skillBodyReadPattern.exec(path);
    if (match?.[1]) sources.push(skillLoadSource(match[1], "skill_body_read", { toolName, path }));
  }
  return mergeSkillLoadSources(sources) ?? [];
}

export function loadedSkillNamesFromToolCall(toolName: string | undefined, toolInput: unknown): string[] {
  return loadedSkillSourcesFromToolCall(toolName, toolInput).map((source) => source.name);
}

/** `*** Add|Update|Delete File: <path>` and `*** Move to: <path>` lines of an apply_patch body. */
const PATCH_FILE_HEADER = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm;
/** The fields a multiplexed `patch` tool carries its patch text in; its other fields are edit data. */
const PATCH_TEXT_KEYS: readonly string[] = ["input", "patch", "patchText", "patch_text"];
/**
 * The file headers of a patch. `keys` restricts an object input to those fields; without it every
 * string field (and string array) is read, which is right only for a genuine apply_patch call —
 * hosts disagree on the carrier key (`input`, `patch`, `patchText`, an argv `command`).
 */
function patchHeaderPaths(toolInput: unknown, keys?: readonly string[]): string[] {
  const texts: string[] = [];
  const collect = (value: unknown): void => {
    if (typeof value === "string") texts.push(value);
    else if (Array.isArray(value)) for (const item of value) if (typeof item === "string") texts.push(item);
  };
  if (toolInput && typeof toolInput === "object" && !Array.isArray(toolInput)) {
    const record = toolInput as Record<string, unknown>;
    for (const value of keys ? keys.map((key) => record[key]) : Object.values(record)) collect(value);
  } else {
    collect(toolInput);
  }
  return texts.flatMap((text) => text.includes("*** ") ? [...text.matchAll(PATCH_FILE_HEADER)].map((match) => match[1]!.trim()) : []);
}

/** One command of a script as the authoring scan sees it: its words and the heredoc bodies fed to it. */
interface ShellAuthoringClause {
  words: string[];
  heredocs: string[];
}

/**
 * The end of the arithmetic `(( ... ))` that opens at `start`, or `undefined` when the parentheses
 * do not close on `))` or the text names a skill body: arithmetic never names a file, while nested
 * subshells written without a space (`((echo hi > X); (cmd))`) do, and those stay lexed as commands.
 */
function shellArithmeticEnd(script: string, start: number): number | undefined {
  let depth = 0;
  for (let index = start; index < script.length; index += 1) {
    const char = script[index]!;
    if (char === "(") depth += 1;
    else if (char === ")" && (depth -= 1) === 0) {
      if (script[index - 1] !== ")") return undefined;
      return shellCarrierMentionsSkillBody(script.slice(start, index + 1)) ? undefined : index + 1;
    }
  }
  return undefined;
}

const SHELL_ANSI_C_ESCAPES: Readonly<Record<string, string>> = { n: "\n", t: "\t", r: "\r" };

/**
 * One shell word starting at `start`, decoded: quotes removed, escapes applied, a `$(...)` inside
 * double quotes and an arithmetic `$((...))` kept as opaque text. `undefined` = an unterminated quote.
 */
function readShellAuthoringWord(script: string, start: number): { text: string; end: number } | undefined {
  let text = "";
  let index = start;
  while (index < script.length) {
    const char = script[index]!;
    if (char === "\\") {
      const next = script[index + 1];
      if (next === undefined) { text += char; index += 1; continue; }
      if (next !== "\n") text += next;
      index += 2;
      continue;
    }
    if (char === "$" && script[index + 1] === "'") {
      // ANSI-C quoting: a backslash escapes the next character, so `\'` does not close the quote.
      let closed = false;
      index += 2;
      while (index < script.length) {
        const inner = script[index]!;
        const next = script[index + 1];
        if (inner === "\\" && next !== undefined) {
          text += SHELL_ANSI_C_ESCAPES[next] ?? next;
          index += 2;
          continue;
        }
        index += 1;
        if (inner === "'") { closed = true; break; }
        text += inner;
      }
      if (!closed) return undefined;
      continue;
    }
    if (char === "$" && script.startsWith("((", index + 1)) {
      // `<<` and `>` inside an arithmetic expansion are operators of the expression, not redirections.
      const end = shellArithmeticEnd(script, index + 1);
      if (end !== undefined) {
        text += script.slice(index, end);
        index = end;
        continue;
      }
    }
    if (char === "'") {
      const end = script.indexOf("'", index + 1);
      if (end < 0) return undefined;
      text += script.slice(index + 1, end);
      index = end + 1;
      continue;
    }
    if (char === "\"") {
      let closed = false;
      index += 1;
      while (index < script.length) {
        const inner = script[index]!;
        const next = script[index + 1];
        if (inner === "\\" && next !== undefined) {
          if ("$`\"\\".includes(next)) text += next;
          else if (next !== "\n") text += inner + next;
          index += 2;
          continue;
        }
        if (inner === "\"") { closed = true; index += 1; break; }
        if (inner === "$" && next === "(") {
          // A quoted substitution is one opaque piece of the word, whatever it holds.
          const from = index;
          let depth = 0;
          for (index += 1; index < script.length; index += 1) {
            if (script[index] === "(") depth += 1;
            else if (script[index] === ")" && (depth -= 1) === 0) { index += 1; break; }
          }
          text += script.slice(from, index);
          continue;
        }
        text += inner;
        index += 1;
      }
      if (!closed) return undefined;
      continue;
    }
    if (/[\s<>|;&()`]/.test(char)) break;
    text += char;
    index += 1;
  }
  return { text, end: index };
}

/**
 * Evidence-only shell lexing for AUTHORING. Unlike the load side, which refuses anything it cannot
 * read with confidence, this scan is tolerant: a missed authoring turns the read before it into a
 * phantom load (LOADREG-F7), so a redirection target that is lexically proven stays proven whatever
 * else the script holds — substitutions, grouping, comments, fd duplications (`2>&1`), here-strings,
 * an unterminated heredoc. What it never does is read DATA as syntax: quoted text, comments,
 * heredoc bodies and argv operands are not scanned for redirections or writers.
 */
function scanShellAuthoringScript(script: string): { targets: string[]; clauses: ShellAuthoringClause[] } {
  const targets: string[] = [];
  const clauses: ShellAuthoringClause[] = [];
  let clause: ShellAuthoringClause = { words: [], heredocs: [] };
  const pending: Array<{ delimiter: string; stripTabs: boolean; clause: ShellAuthoringClause }> = [];
  const endClause = (): void => {
    if (clause.words.length > 0 || clause.heredocs.length > 0 || pending.some((doc) => doc.clause === clause)) clauses.push(clause);
    clause = { words: [], heredocs: [] };
  };
  let index = 0;
  while (index < script.length) {
    const char = script[index]!;
    if (char === "\\" && script[index + 1] === "\n") { index += 2; continue; }
    if (char === " " || char === "\t" || char === "\r") { index += 1; continue; }
    if (char === "\n") {
      endClause();
      index += 1;
      // Heredoc bodies start on the line after their command. A delimiter line is matched with its
      // trailing blanks and CR dropped; a body with no delimiter runs to the end of the script.
      for (const doc of pending) {
        const body: string[] = [];
        while (index < script.length) {
          const end = script.indexOf("\n", index);
          const line = script.slice(index, end < 0 ? script.length : end);
          index = end < 0 ? script.length : end + 1;
          if ((doc.stripTabs ? line.replace(/^\t+/, "") : line).replace(/[ \t\r]+$/, "") === doc.delimiter) break;
          body.push(line);
        }
        doc.clause.heredocs.push(body.join("\n"));
      }
      pending.length = 0;
      continue;
    }
    // Words are consumed whole below, so a `#` seen here opens a comment.
    if (char === "#") {
      const end = script.indexOf("\n", index);
      index = end < 0 ? script.length : end;
      continue;
    }
    const redirection = /^(?:&>>?|<<<|<<-?|<>|>>|>\||>&|<&|>|<)/.exec(script.slice(index))?.[0];
    if (redirection) {
      index += redirection.length;
      // `[[ a > b ]]` compares; `<(cmd)` / `>(cmd)` substitute a process, lexed as its own clause.
      if (clause.words[0] === "[[" && (redirection === ">" || redirection === "<")) continue;
      if ((redirection === "<" || redirection === ">") && script[index] === "(") continue;
      while (script[index] === " " || script[index] === "\t") index += 1;
      const operand = readShellAuthoringWord(script, index);
      if (!operand) break;
      if (operand.end === index) continue;
      index = operand.end;
      if (redirection === "<<" || redirection === "<<-") {
        pending.push({ delimiter: operand.text, stripTabs: redirection === "<<-", clause });
      } else if (redirection === ">&") {
        // `>&2` / `>&-` duplicate or close a descriptor; `>& file` writes one.
        if (!/^(?:\d+|-)$/.test(operand.text)) targets.push(operand.text);
      } else if (redirection.includes(">") && redirection !== "<>") {
        targets.push(operand.text);
      }
      continue;
    }
    // An arithmetic command (`(( y = x << 1 ))`, `for ((i=0; i<n; i++))`) holds no redirection.
    if (char === "(" && script[index + 1] === "(" && clause.words.every((word) => word === "for" || SHELL_COMPOUND_KEYWORDS.has(word))) {
      const end = shellArithmeticEnd(script, index);
      if (end !== undefined) {
        endClause();
        index = end;
        continue;
      }
    }
    if (char === ";" || char === "|" || char === "&" || char === "(" || char === ")" || char === "`") {
      endClause();
      index += 1;
      continue;
    }
    const word = readShellAuthoringWord(script, index);
    // An unterminated quote: nothing after it can be read. What was proven before it stands.
    if (!word) break;
    if (word.end === index) { index += 1; continue; }
    index = word.end;
    // A descriptor number glued to a redirection (`2>`, `1>>`) is part of the operator.
    if (/^\d+$/.test(word.text) && (script[index] === ">" || script[index] === "<")) continue;
    clause.words.push(word.text);
  }
  for (const doc of pending) doc.clause.heredocs.push("");
  endClause();
  return { targets, clauses };
}

/**
 * How a prefix command's own arguments are skipped: `values` are the short options that consume the
 * next word (`sudo -u root`, `nice -n 10`), `longValues` the long ones written without `=`,
 * `operands` the positional words before the command (`timeout DURATION`), and `split` the option
 * whose value is itself the start of the command, split on blanks (`env -S "tee FILE"`).
 */
interface ShellCommandPrefixRule {
  values?: string;
  longValues?: readonly string[];
  operands?: number;
  split?: string;
  splitLong?: string;
}

/** Words that run the command after them (`sudo tee`, `xargs tee`, `timeout 5 tee`). */
const SHELL_COMMAND_PREFIXES: ReadonlyMap<string, ShellCommandPrefixRule> = new Map<string, ShellCommandPrefixRule>([
  ["sudo", {
    values: "ughpCDRTUrt",
    longValues: ["--user", "--group", "--host", "--prompt", "--close-from", "--chdir", "--chroot", "--command-timeout", "--other-user", "--role", "--type"]
  }],
  ["doas", { values: "uC" }],
  ["time", { values: "fo", longValues: ["--format", "--output"] }],
  ["env", { values: "uC", longValues: ["--unset", "--chdir"], split: "S", splitLong: "--split-string" }],
  ["xargs", {
    values: "nPILsdEa",
    longValues: ["--max-args", "--max-procs", "--max-lines", "--max-chars", "--delimiter", "--arg-file"]
  }],
  ["nohup", {}],
  ["nice", { values: "n", longValues: ["--adjustment"] }],
  ["command", {}],
  ["exec", { values: "a" }],
  ["builtin", {}],
  ["timeout", { values: "ks", longValues: ["--kill-after", "--signal"], operands: 1 }],
  ["stdbuf", { values: "ioe", longValues: ["--input", "--output", "--error"] }],
  ["ionice", { values: "cnpPu", longValues: ["--class", "--classdata", "--pid", "--pgid", "--uid"] }],
  ["chrt", { values: "TPD", longValues: ["--sched-runtime", "--sched-period", "--sched-deadline"], operands: 1 }]
]);
const SHELL_COMPOUND_KEYWORDS: ReadonlySet<string> = new Set(["if", "then", "elif", "else", "while", "until", "do", "{", "!"]);

/** The command a clause actually runs: leading `NAME=value` assignments, keywords and prefix commands dropped. */
function shellAuthoringCommandWords(clauseWords: readonly string[]): string[] {
  const words = [...clauseWords];
  // The value of a split option replaces it and whatever preceded it.
  const splitAt = (at: number, value: string | undefined): string[] =>
    shellAuthoringCommandWords([...(value ?? "").split(/\s+/).filter(Boolean), ...words.slice(at)]);
  let index = 0;
  while (index < words.length) {
    const word = words[index]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word) || SHELL_COMPOUND_KEYWORDS.has(word)) { index += 1; continue; }
    const prefix = shellBasename(word);
    const rule = SHELL_COMMAND_PREFIXES.get(prefix);
    if (!rule) break;
    index += 1;
    // `command -v/-V NAME...` queries names; it does not execute the first NAME. Treat the whole
    // clause as non-authoring rather than promoting a queried writer name to the command head.
    // Stop at `--`, after which a word named `-v` is an executable operand instead of an option.
    if (prefix === "command") {
      for (let optionIndex = index; optionIndex < words.length; optionIndex += 1) {
        const option = words[optionIndex]!;
        if (option === "--" || !/^-[A-Za-z]+$/.test(option)) break;
        if (/[vV]/.test(option.slice(1))) return [];
      }
    }
    while (index < words.length) {
      const option = words[index]!;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(option)) { index += 1; continue; }
      if (!option.startsWith("-")) break;
      index += 1;
      if (option === "--") break;
      if (option.startsWith("--")) {
        if (rule.splitLong !== undefined && option === rule.splitLong) return splitAt(index + 1, words[index]);
        if (rule.splitLong !== undefined && option.startsWith(`${rule.splitLong}=`)) return splitAt(index, option.slice(rule.splitLong.length + 1));
        if (rule.longValues?.includes(option)) index += 1;
        continue;
      }
      // A short cluster: the first value-taking letter ends it, and takes the next word as its
      // value only when nothing is glued to it (`-u root`, `-Eu root`, but `-n10`, `-oL`).
      for (let letter = 1; letter < option.length; letter += 1) {
        if (rule.split?.includes(option[letter]!)) {
          const glued = option.slice(letter + 1);
          return glued ? splitAt(index, glued) : splitAt(index + 1, words[index]);
        }
        if (!rule.values?.includes(option[letter]!)) continue;
        if (letter === option.length - 1) index += 1;
        break;
      }
    }
    for (let operand = 0; operand < (rule.operands ?? 0) && index < words.length; operand += 1) index += 1;
  }
  return words.slice(index);
}

/**
 * What a `bash|sh|zsh` clause runs, read for AUTHORING only (the load side keeps the stricter
 * `shellWrappedScript`): options may precede `-c` in any form bash takes them — a cluster
 * (`-euo pipefail -c`), separate words (`-e -o pipefail -c`), `+x`, `--login`. `script` is the
 * `-c` command string; `readsStdin` says the shell has no script operand (or runs `-s`), so a
 * heredoc fed to it is the script. `undefined` = not a shell wrapper.
 */
function shellAuthoringWrappedScript(words: readonly string[]): { script?: string; readsStdin: boolean } | undefined {
  if (!SHELL_SCRIPT_WRAPPERS.has(shellBasename(words[0] ?? ""))) return undefined;
  let commandString = false;
  let stdin = false;
  let index = 1;
  for (; index < words.length; index += 1) {
    const word = words[index]!;
    if (word === "--" || word === "-") { index += 1; break; }
    if (word === "--rcfile" || word === "--init-file") { index += 1; continue; }
    if (word.startsWith("--")) continue;
    if (!/^[-+][A-Za-z]+$/.test(word)) break;
    for (const letter of word.slice(1)) {
      if (letter === "o" || letter === "O") index += 1;
      else if (word[0] === "-" && letter === "c") commandString = true;
      else if (word[0] === "-" && letter === "s") stdin = true;
    }
  }
  const operand = words[index];
  if (commandString && operand !== undefined) return { script: operand, readsStdin: false };
  return { readsStdin: stdin || operand === undefined };
}

/** The files a shell carrier writes: redirection targets, writer operands and apply_patch headers. */
function shellAuthoringTargets(carrier: string | readonly string[], depth = 0): string[] {
  const { targets, clauses } = typeof carrier === "string"
    ? scanShellAuthoringScript(carrier)
    : { targets: [] as string[], clauses: [{ words: [...carrier], heredocs: [] as string[] }] };
  for (const clause of clauses) {
    const words = shellAuthoringCommandWords(clause.words);
    const wrapped = shellAuthoringWrappedScript(words);
    if (wrapped !== undefined) {
      if (depth >= SHELL_WRAPPER_MAX_DEPTH) continue;
      if (wrapped.script !== undefined) targets.push(...shellAuthoringTargets(wrapped.script, depth + 1));
      // `bash <<'EOF'` runs its heredoc; `bash script.sh <<'EOF'` only feeds it data.
      else if (wrapped.readsStdin) {
        for (const body of clause.heredocs) targets.push(...shellAuthoringTargets(body, depth + 1));
      }
      continue;
    }
    if (shellBasename(words[0] ?? "") === "apply_patch") {
      for (const text of [...words.slice(1), ...clause.heredocs]) targets.push(...patchHeaderPaths(text));
    } else {
      targets.push(...shellClauseWriteTargets(words));
    }
  }
  // A target built from an expansion still names its skill when the slug itself is literal
  // (`> "$ROOT/.agents/skills/x/SKILL.md"`); an expanded slug attests nothing.
  return targets.filter((target) => {
    const slug = shellSkillBodyPath(target.trim())?.[1];
    return slug !== undefined && !/[$`*?[\]{}]/.test(slug);
  });
}

/** Only writer file operands, never sed/perl programs or option values. */
function shellClauseWriteTargets(words: readonly string[]): string[] {
  const head = shellBasename(words[0] ?? "");
  const args = words.slice(1);
  if (head === "cp" || head === "install") {
    // `-t DIR` names the directory; every other operand is a source that lands in it.
    const flag = args.findIndex((word) => /^-[A-Za-z]*t$/.test(word) || word === "--target-directory");
    const glued = args.find((word) => word.startsWith("--target-directory="));
    const directory = glued !== undefined ? glued.slice("--target-directory=".length) : flag >= 0 ? args[flag + 1] : undefined;
    if (directory !== undefined) {
      return args
        .filter((word, index) => !word.startsWith("-") && (glued !== undefined || index !== flag + 1))
        .map((source) => `${directory.replace(/\/+$/, "")}/${source.replace(/\\/g, "/").split("/").pop() ?? ""}`);
    }
  }
  if (!shellClauseAuthors(words)) return [];
  if (head === "cp" || head === "install") return args.slice(-1);
  const operands: string[] = [];
  let explicitProgram = false;
  let skipValue = false;
  let optionsEnded = false;
  for (const word of args) {
    if (skipValue) { skipValue = false; continue; }
    if (!optionsEnded && word === "--") { optionsEnded = true; continue; }
    if (!optionsEnded && word.startsWith("-")) {
      if ((head === "sed" || head === "perl") && (word === "-e" || word === "-f" || word === "--expression" || word === "--file")) {
        explicitProgram = true;
        skipValue = true;
      } else if ((head === "sed" || head === "perl") && /^(?:-[^-]*[ef].+|--(?:expression|file)=)/.test(word)) {
        explicitProgram = true;
      }
      continue;
    }
    operands.push(word);
  }
  if ((head === "sed" || head === "perl") && !explicitProgram) operands.shift();
  return operands;
}

/**
 * LOADREG-F7 — the skills a tool call AUTHORED: a file-writing tool (`isSkillBodyAuthoringCall`) whose
 * path or apply_patch header names a SKILL.md, or a shell command that writes one (a redirection or
 * heredoc target, `tee`, `sed -i`/`perl -i`, `cp`/`install` onto it, `mv`, or an apply_patch body run
 * through the shell). Stamped as `authoredSkillNames` on the PostToolUse event so the session's
 * body-read-only loads of the same skill stop counting as loads.
 */
export function authoredSkillNamesFromToolCall(toolName: string | undefined, toolInput: unknown): string[] {
  if (!toolName) return [];
  const record = toolInput && typeof toolInput === "object" && !Array.isArray(toolInput)
    ? toolInput as Record<string, unknown>
    : {};
  const slugs = new Set<string>();
  const add = (value: string): void => {
    const slug = shellSkillBodyPath(value.trim())?.[1];
    if (slug) slugs.add(slugifySkillName(slug));
  };
  if (isSkillBodyAuthoringCall(toolName, record)) {
    for (const key of ["file_path", "filePath", "path", "notebook_path"]) {
      const value = record[key];
      if (typeof value === "string") add(value);
    }
    // Only a patch tool carries patch text; an editor's `new_string` that quotes a header is data.
    const leaf = normalizedHostToolLeaf(toolName);
    if (leaf === "applypatch") for (const path of patchHeaderPaths(toolInput)) add(path);
    else if (leaf === "patch") for (const path of patchHeaderPaths(toolInput, PATCH_TEXT_KEYS)) add(path);
  } else if (shellSkillLoadToolKey(toolName)) {
    const carrier = shellCommandCarrier(toolInput);
    if (carrier !== undefined && shellCarrierMentionsSkillBody(carrier)) {
      for (const target of shellAuthoringTargets(carrier)) add(target);
    }
  }
  return [...slugs].sort();
}

export function createHookRecord(input: HookEvaluationInput, decision: HookDecision, reason: string, extra?: Partial<HookEventRecord>): HookEventRecord {
  const extraMetadata = extra?.metadata ?? {};
  const usedCitationIds = normalizedUsedCitationIds(input);
  // ctx-audit-v1 P4a feedback loop:
  // F-SKILL-HINT-EMPTY-LOADED-REPORT-DROPPED-001 — the skill-usage feedback loop keys
  //   "the harness reported a load" on the PRESENCE of a loadedSkillNames array (even an
  //   empty one). So an explicit empty report `[]` must survive as metadata (use
  //   Array.isArray, not `?.length`), otherwise a closeout can never license ignored-hint
  //   scoring because `reported` reads false.
  // F-HARNESS-SKILL-REPORT-OVERWRITES-EXPLICIT-001 — the derived skill-body capture that
  //   PostToolUse stamps into extra.metadata.loadedSkillNames must UNION with (not clobber)
  //   an explicit harness report; a single event can carry both an explicit report and a
  //   skill-body Read.
  const explicitLoaded = Array.isArray(input.loadedSkillNames) ? input.loadedSkillNames : undefined;
  const explicitSources = input.loadedSkillSources?.length
    ? input.loadedSkillSources
    : explicitLoaded?.map((name) => skillLoadSource(name, "explicit_report"));
  const derivedLoaded = Array.isArray(extraMetadata.loadedSkillNames)
    ? (extraMetadata.loadedSkillNames as unknown[]).filter((name): name is string => typeof name === "string")
    : undefined;
  const derivedSources = normalizedSkillLoadSources(extraMetadata.loadedSkillSources);
  const loadedSkillSources = mergeSkillLoadSources(
    explicitSources,
    derivedSources.length ? derivedSources : derivedLoaded?.map((name) => skillLoadSource(name, "manual"))
  );
  const loadedSkillNames = explicitLoaded !== undefined || derivedLoaded !== undefined || loadedSkillSources !== undefined
    ? [...new Set([...(explicitLoaded ?? []), ...(derivedLoaded ?? []), ...(loadedSkillSources ?? []).map((source) => source.name)])]
    : undefined;
  const metadata = {
    ...extraMetadata,
    ...(loadedSkillNames !== undefined ? { loadedSkillNames } : {}),
    ...(loadedSkillSources !== undefined ? { loadedSkillSources } : {}),
    ...(usedCitationIds ? { usedCitationIds } : {}),
    ...(input.retrievalReceiptId ? { retrievalReceiptId: input.retrievalReceiptId } : {})
  };
  return {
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
    decision,
    reason,
    payloadHash: sha256({
      task: input.task,
      toolInput: input.toolInput,
      toolOutput: input.toolOutput,
      usedCitationIds,
      retrievalReceiptId: input.retrievalReceiptId
    }),
    createdAt: new Date().toISOString(),
    ...extra,
    ...(Object.keys(metadata).length ? { metadata } : {})
  };
}

function normalizedUsedCitationIds(input: Pick<HookEvaluationInput, "usedCitationIds">): UUID[] | undefined {
  const ids = input.usedCitationIds
    ?.map((id) => typeof id === "string" ? id.trim() : "")
    .filter((id): id is UUID => id.length > 0);
  return ids?.length ? [...new Set(ids)] : undefined;
}

/**
 * Closeout metadata for a DECLARED no-skill closeout on a harness profile with Skill Forge review
 * switched off. There is no evaluation to summarize, but the caller's sentence is still the
 * closeout, so it must be recorded rather than replaced by the "review is disabled" line.
 */
function declaredCloseoutHookMetadata(receiptId: UUID, noSkillReason: string): Record<string, unknown> {
  return {
    receiptId,
    action: "record-no-skill",
    shouldCreateCandidate: false,
    noSkillReason,
    explicitNoSkillCloseout: true
  };
}

/**
 * Same shape for a closeout the lane COULD NOT rate (skr-p0-0905 SKR-2). No `noSkillReason` and no
 * `record-no-skill` action: the caller reported a plumbing condition, not a verdict, and the
 * closeout enforcement reads the code off this envelope to decide the contract is satisfied.
 */
function unavailableCloseoutHookMetadata(
  receiptId: UUID,
  unavailable: SkillCloseoutUnavailableRecord
): Record<string, unknown> {
  return {
    receiptId,
    action: "closeout-unavailable",
    shouldCreateCandidate: false,
    closeoutUnavailable: unavailable,
    explicitNoSkillCloseout: true
  };
}

function skillForgeCloseoutHookMetadata(skillForge: SkillForgeEvaluation): Record<string, unknown> {
  // A declared no-skill reason replaces the validation-block WORDING on `noSkillReason`, so the
  // block has to be stamped as its own field or it vanishes from the operator-facing closeout.
  // `validateSkillCandidatePackage` is the seam that rejects secrets, destructive commands and
  // prompt injection in candidate content — a safety verdict must not be buried under the caller's
  // own sentence. The receipt status is computed BEFORE the declaration is applied, so it is the
  // authoritative signal here.
  const validationBlocked = skillForge.receipt.status === "blocked";
  const validationErrors = validationBlocked
    ? (skillForge.receipt.metadata?.validationErrors as unknown[] | undefined)
        ?.filter((error): error is string => typeof error === "string")
    : undefined;
  const closeoutUnavailable = skillCloseoutUnavailableOf(skillForge.decision);
  return {
    receiptId: skillForge.receipt.id,
    action: skillForge.decision.action,
    ...(closeoutUnavailable ? { closeoutUnavailable } : {}),
    shouldCreateCandidate: skillForge.decision.shouldCreateCandidate,
    targetSkillId: skillForge.decision.targetSkillId,
    targetSkillName: skillForge.decision.targetSkillName,
    candidateName: skillForge.decision.candidateName,
    noSkillReason: skillForge.decision.noSkillReason,
    ...(validationBlocked
      ? { validationBlocked: true, ...(validationErrors?.length ? { validationErrors } : {}) }
      : {}),
    recommendation: {
      tier: skillForge.recommendation?.tier,
      suggestedAction: skillForge.recommendation?.suggestedAction,
      confidence: skillForge.recommendation?.confidence,
      candidateName: skillForge.recommendation?.candidateName,
      noSkillReason: skillForge.recommendation?.noSkillReason
    }
  };
}

function receiptForHook(
  input: HookEvaluationInput,
  riskLevel: RiskLevel,
  status: "planned" | "blocked" | "executed" | "failed",
  output?: unknown,
  metadata?: Record<string, unknown>
) {
  const usedCitationIds = normalizedUsedCitationIds(input);
  const receiptMetadata = {
    ...(metadata ?? {}),
    ...hookReceiptProvenance(input),
    ...(usedCitationIds ? { usedCitationIds } : {}),
    ...(input.retrievalReceiptId ? { retrievalReceiptId: input.retrievalReceiptId } : {})
  };
  return createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    sessionId: input.sessionId,
    toolName: input.toolName ?? `hub_hook_${input.eventName}`,
    riskLevel,
    status,
    approvalId: input.approvalId,
    outputHash: output === undefined ? undefined : sha256(output),
    input: {
      eventName: input.eventName,
      surface: input.surface,
      task: input.task,
      toolName: input.toolName,
      toolInput: input.toolInput,
      usedCitationIds,
      retrievalReceiptId: input.retrievalReceiptId
    },
    metadata: Object.keys(receiptMetadata).length ? receiptMetadata : undefined
  });
}

const HOOK_OBSERVATION_TASK_SUMMARY_MAX_BYTES = 4_096;

function boundedHookObservationText(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const hash = createHash("sha256").update(text).digest("hex").slice(0, 16);
  const suffix = ` … [truncated; sha256:${hash}]`;
  const bytes = Buffer.from(text, "utf8");
  let end = maxBytes - Buffer.byteLength(suffix, "utf8");
  // Exclude any partial code point at the byte boundary.
  while ((bytes[end]! & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString("utf8") + suffix;
}

/**
 * autoskill-0912 W3-A (DESIGN §13 N15) — `correction` is an OPTIONAL PARAMETER, not a
 * `HookEvaluationInput` field.
 *
 * `correction_hash` was NULL on every observation row ever written because this function is the only
 * production caller of `createSkillForgeObservation` and passed no correction: every `correction` in
 * the tree feeds `evaluateSkillForge` (the decision path), which mints no row. The hub therefore had
 * a correction column, a correction component in the cluster key, and a correction clause in the
 * coalescer identity — all fed by nothing.
 *
 * It stays a parameter rather than an input field on purpose: a caller-supplied `correction` would
 * let any host claim a correction it did not observe. The two suppliers below are both facts the hub
 * computed itself (a FAILED receipt for a call that loaded a skill; W2-C's `linkedFailure`).
 *
 * `signalKinds` ADDS `workflow-correction` to whatever the event already sets — it never replaces it,
 * because the event class (`tool-sequence` / `receipt-threshold`) is what the aggregator scores.
 */
function observationForHook(
  dataset: HubDataset,
  input: HookEvaluationInput,
  eventName: "UserPromptSubmit" | "PostToolUse" | "Stop" | "PreCompact",
  sourceReceiptIds: UUID[],
  event: HookEventRecord,
  reviewMode: NonNullable<AgentHarnessProfile["rules"]["skillReviewMode"]> = "passive",
  correction?: string
): SkillForgeObservation | undefined {
  const boundIntent = input.task === undefined
    ? readBoundSessionIntent(dataset.sessions, input.sessionId, { workspaceId: input.workspaceId, projectId: input.projectId, actorId: input.actorId })
    : undefined;
  const resolvedTask = input.task ?? boundIntent?.text;
  const taskSummary = resolvedTask === undefined
    ? undefined
    : boundedHookObservationText(resolvedTask, HOOK_OBSERVATION_TASK_SUMMARY_MAX_BYTES);
  const receiptToolNames = input.sessionId && (eventName === "Stop" || eventName === "PreCompact")
    ? Array.from(new Set(dataset.receipts
      .filter((receipt) =>
        receipt.workspaceId === input.workspaceId &&
        (!input.projectId || !receipt.projectId || receipt.projectId === input.projectId) &&
        receipt.sessionId === input.sessionId &&
        typeof receipt.toolName === "string" &&
        receipt.toolName.trim().length > 0
      )
      .map((receipt) => receipt.toolName.trim())
    )).slice(0, 3)
    : [];
  const details = [
    eventName,
    taskSummary ? `task ${taskSummary}` : undefined,
    input.toolName ? `tool ${input.toolName}` : undefined,
    receiptToolNames.length > 0 ? `session tools ${receiptToolNames.join(", ")}` : undefined
  ].filter(Boolean);
  const lowSignal = details.length === 1 && !input.sessionId;
  const unboundedSummary = details.length > 0
    ? details.join(" · ")
    : eventName === "PostToolUse"
      ? `Tool result recorded for ${input.toolName ?? "unknown tool"}`
      : eventName === "Stop"
        ? "Session stopped for untitled task"
        : eventName === "PreCompact"
          ? "Session compacted for untitled task"
          : "Prompt submitted for untitled task";
  const summary = boundedHookObservationText(unboundedSummary, SKILL_FORGE_OBSERVATION_MAX_SUMMARY_BYTES);
  const eventSignalKinds: SkillForgeSignal["kind"][] = eventName === "PostToolUse"
    ? ["tool-sequence"]
    : eventName === "Stop" || eventName === "PreCompact"
      ? ["receipt-threshold"]
      : ["workflow-correction"];
  const trimmedCorrection = correction?.trim();
  const signalKinds = trimmedCorrection
    ? Array.from(new Set([...eventSignalKinds, "workflow-correction" as const]))
    : eventSignalKinds;
  try {
    // Check the original task so clipping cannot hide or split secret-looking material.
    assertNoSkillForgeSecrets("observation", resolvedTask ?? "");
    return createSkillForgeObservation({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      sessionId: input.sessionId,
      surface: input.surface,
      eventName,
      task: taskSummary,
      toolName: input.toolName,
      summary,
      signalKinds,
      ...(trimmedCorrection ? { correction: trimmedCorrection } : {}),
      sourceReceiptIds,
      metadata: {
        reviewMode,
        midSessionNudge: eventName === "UserPromptSubmit" ? reviewMode : undefined,
        passiveByDefault: true,
        lowSignal: lowSignal ? true : undefined,
        sessionToolNames: receiptToolNames.length > 0 ? receiptToolNames : undefined
      }
    });
  } catch (error) {
    const reasonCode = error instanceof Error && error.name === "PermanentOutboxError"
      ? "admission_refused"
      : error instanceof Error && error.message.startsWith("Skill Forge observation contains secret-looking material")
        ? "secret_material_refused"
        : undefined;
    if (!reasonCode) throw error;
    // Observation evidence is optional; retain the hook record without copying refused content.
    event.metadata = { ...(event.metadata ?? {}), skillForgeObservationRefusal: { reasonCode } };
    return undefined;
  }
}

/**
 * N15 supplier (b) — the Stop path's correction, read off W2-C's closeout facts.
 *
 * `linkedFailure` is only ever set for an `observed` load (there is a load boundary, so "the failure
 * came after the skill was opened" is an ordering claim rather than a coin flip), and W2-C already
 * requires the failing tool to be named in the skill's own body. That is a far stronger predicate
 * than "something failed this session", which is why this is the only Stop-side supplier.
 *
 * A pure read over the same evaluation-local facts used by observed stamping. A distinct
 * overlay view is resolved separately rather than borrowing the snapshot's evidence.
 */
function linkedFailureCorrection(facts: SessionSkillCloseoutFacts | undefined): string | undefined {
  const linked = facts?.facts.find((fact) => fact.linkedFailure);
  return linked?.linkedFailure
    ? `linked-failure:${linked.slug}:${linked.linkedFailure.toolName}`
    : undefined;
}

function closeoutFactsForInput(
  dataset: HubDataset,
  input: HookEvaluationInput,
  options: Pick<HookEvaluationOptions, "genuineSessionEnd">
): SessionSkillCloseoutFacts | undefined {
  if (!input.sessionId) return undefined;
  return resolveSessionSkillCloseoutFacts({
    dataset,
    scope: {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      sessionId: input.sessionId,
      actorId: input.actorId,
      surface: input.surface
    },
    payloadLoadedSkillNames: input.loadedSkillNames,
    ...(options.genuineSessionEnd === true ? { genuineSessionEnd: true } : {})
  });
}

/**
 * P1.R4 — when a Stop/PreCompact closeout decides NOT to forge a skill (a learning
 * below the skill bar), assemble a scoped mem0 offload candidate so the durable
 * lesson does not evaporate. The hub only *assembles* the candidate (pure, no LLM,
 * no disk write) and surfaces it; the agent persists it via the mem0 provider path.
 * Degrades to undefined if the lesson can't be safely offloaded (e.g. secret-looking
 * content or oversized payload throws) so a below-bar closeout never breaks.
 */
function belowBarMemoryCandidate(
  dataset: HubDataset,
  input: HookEvaluationInput,
  skillForge: SkillForgeEvaluation,
  sourceReceiptIds: UUID[]
): MemoryOffloadCandidate | undefined {
  if (skillForge.recommendation?.suggestedAction && skillForge.recommendation.suggestedAction !== "record-no-skill") return undefined;
  if (skillForge.decision.shouldCreateCandidate) return undefined;
  // A caller who DECLARED "no reusable skill, here is why" asked the hub to record that sentence —
  // not to mint a durable memory out of it (hub-tool-issue 47584369: a sessionless fleet lane's
  // administrative closeout reason came back as a memory-offload candidate it never requested).
  // The lesson-salvage path stays fully live for the evaluator's own below-bar closeouts.
  if (declaredNoSkillReasonOf({ declaredNoSkillReason: input.noSkillReason })) return undefined;
  // Same doctrine for a closeout that could not be RATED (skr-p0-0905 SKR-2): the lane reported a
  // plumbing condition, so the hub must not mint a durable "lesson" out of the hub's own sentence.
  if (skillCloseoutUnavailableOf(skillForge.decision)) return undefined;
  const content = [skillForge.decision.noSkillReason, skillForge.decision.rationale]
    .filter((part): part is string => Boolean(part && part.trim()))
    .join(" ")
    .trim();
  if (!content) return undefined;
  try {
    return createMem0OffloadCandidate({
      dataset,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      namespace: "harness/lessons",
      subject: input.task ?? "session-lesson",
      content,
      sourceReceiptIds: [...sourceReceiptIds, skillForge.receipt.id]
    }).candidate;
  } catch {
    return undefined;
  }
}

/**
 * CD-32: a closeout under a HOST-STABLE closeout id is replayable. Its Forge
 * receipt id is derived from its key (evaluate.ts), so a retry of the closeout recognises the
 * receipt its first attempt stored, and re-derives the closeout's other rows exactly as that
 * attempt did, so the host can write only the rows still missing (`persistHookEvaluationOnHostStore`).
 * A closeout id minted per evaluation can never name an earlier attempt: nothing else replays.
 *
 * `dataset` is the store as the first attempt saw it: without the stored receipt, which that
 * attempt had not written when it evaluated (closeout bookkeeping, never work). `closeoutAt` is the
 * one clock the closeout's rating rows and Forge observation carry: the stored receipt's start on a
 * retry, this evaluation's receipt start the first time.
 */
interface ReplayableCloseout {
  receiptId: UUID;
  storedReceipt?: ToolCallReceipt;
  dataset: HubDataset;
}

function replayableCloseout(dataset: HubDataset, input: HookEvaluationInput, closeoutEventId: UUID): ReplayableCloseout | undefined {
  if (!input.closeoutEventId) return undefined;
  const receiptId = replayableCloseoutReceiptId({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    sessionId: input.sessionId,
    closeoutEventId,
    declaredNoSkillReason: input.noSkillReason,
    declaredCloseoutUnavailable: input.skillCloseoutUnavailable
  });
  if (!receiptId) return undefined;
  const storedReceipt = dataset.receipts.find((receipt) => receipt.id === receiptId);
  if (!storedReceipt) return { receiptId, dataset };
  return {
    receiptId,
    storedReceipt,
    dataset: { ...dataset, receipts: dataset.receipts.filter((receipt) => receipt.id !== receiptId) }
  };
}

function replayableCloseoutAt(replay: ReplayableCloseout | undefined, receipt: ToolCallReceipt): string | undefined {
  if (!replay || replay.receiptId !== receipt.id) return undefined;
  return replay.storedReceipt?.startedAt ?? receipt.startedAt;
}

/**
 * The Forge observation of a replayable closeout carries an identity and a clock bound to its
 * receipt, as the rating detector binds a correction to its outcome event (usage.ts): a retry
 * re-derives the same source row instead of minting a second one.
 */
function bindReplayableCloseoutObservation(
  observation: SkillForgeObservation,
  receiptId: UUID,
  closeoutAt: string | undefined
): SkillForgeObservation {
  if (!closeoutAt) return observation;
  const id = `skill_forge_closeout_observation_${sha256(receiptId).slice(0, 32)}`;
  return { ...observation, id, sourceObservationId: id, createdAt: closeoutAt };
}

/**
 * `now` pins the rating clock: a replayable closeout stamps its rating rows at its Forge receipt's
 * start (see `replayableCloseout`), so a retry re-derives them byte-identically. Absent: the wall
 * clock, as before.
 */
function applyCloseoutSkillOutcomes(
  dataset: HubDataset,
  input: HookEvaluationInput,
  receipt: ToolCallReceipt,
  now?: string
): HookEvaluation["skillOutcomeSummary"] {
  const run = input.runId ? dataset.runs.find((item) => item.id === input.runId) : undefined;
  // Cumulative session evidence, not just the current report: PostToolUse-observed
  // loads on non-transcript surfaces live only on prior hook events, and the v2
  // application/upgrade emissions are gated on the skill having actually been loaded.
  const loaded = collectSessionLoadedSkillSlugs({
    hookEvents: dataset.hookEvents,
    currentLoadedNames: input.loadedSkillNames,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    sessionId: input.sessionId,
    actorId: input.actorId,
    surface: input.surface
  });
  const summary = applySkillOutcomesToDataset({
    dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    skillOutcomes: input.skillOutcomes,
    sessionId: input.sessionId,
    runId: input.runId,
    sourceReceiptId: receipt.id,
    runSucceeded: run?.status === "succeeded",
    loadedSkillSlugs: loaded.slugs,
    ...(now ? { now } : {})
  });
  if (!summary) return undefined;
  receipt.metadata = {
    ...(receipt.metadata ?? {}),
    skillOutcomesApplied: summary.applied.length,
    skillOutcomesIgnored: summary.ignored.length
  };
  return summary;
}

/**
 * autoskill-0912 D11/S4 — the closeout with zero required calls.
 *
 * Every Stop/PreCompact computes the READ-TIME load→work join for the session's loaded skills,
 * attaches it to the closeout receipt as FACTS, and — when the agent declared nothing and the
 * closeout is genuinely eligible — stamps the satisfied marker itself. The hub records what it
 * observed; the agent's only remaining job is to contradict it (`hub skill rate <slug>
 * misled|stale`) or declare no skill.
 *
 * DEC0924-C-NEW-2 (wave-vq-0924): it now also RETURNS the observed evidence rows the caller
 * persists with the closeout unit (`planObservedCloseoutSkillEvidence`) — one labeled application
 * row when work followed an observed load, one verdict-free outcome row — because writing nothing
 * starved every evidence family from 2026-09-13. It still writes no rating: no
 * `skill_outcome_events` row, no counter bump and no inferred verdict. "Load + any later receipt ⇒
 * outcome" is the mechanism deleted on 2026-07-11 (DESIGN §11 S4; see the
 * `persistVerifiedReceiptSkillAttributions is GONE` note in host-integration.ts); the rows here are
 * labeled `evidenceKind: "observed"` so no promotion, gardener or adoption count can read them as
 * one. An explicit rating, no-skill reason, or governed unavailable code always takes precedence,
 * and a named tool that FAILED after a load is deliberately left owing.
 */
function stampObservedSkillCloseout(
  dataset: HubDataset,
  input: HookEvaluationInput,
  event: HookEventRecord,
  receipt: ToolCallReceipt,
  options: Pick<HookEvaluationOptions, "genuineSessionEnd" | "sessionCloseoutOverlay"> = {},
  skillOutcomeSummary?: HookEvaluation["skillOutcomeSummary"],
  resolvedFacts?: SessionSkillCloseoutFacts
): SkillAttributionEvent[] | undefined {
  if (input.eventName !== "Stop" && input.eventName !== "PreCompact") return undefined;
  if (!input.sessionId) return undefined;
  // LOAD-REGRESSION-0925 F2: on a lagging store the snapshot misses this session's newest loads and
  // work; the overlay carries them (pending outbox, drain sidecar, a newer snapshot generation).
  const overlay = options.sessionCloseoutOverlay;
  const view = datasetWithSessionCloseoutOverlay(dataset, overlay);
  const facts = resolvedFacts ?? closeoutFactsForInput(view, input, options)!;
  const declared =
    (input.skillOutcomes?.length ?? 0) > 0 ||
    (input.noSkillReason?.trim().length ?? 0) > 0 ||
    (input.skillCloseoutUnavailable?.trim().length ?? 0) > 0;
  stampObservedCloseout({ event, receipt, facts, declared });
  if (overlay) {
    const closeoutFacts = receipt.metadata?.[CLOSEOUT_OBSERVED_FACTS_METADATA_KEY];
    if (closeoutFacts && typeof closeoutFacts === "object" && !Array.isArray(closeoutFacts)) {
      receipt.metadata = {
        ...(receipt.metadata ?? {}),
        [CLOSEOUT_OBSERVED_FACTS_METADATA_KEY]: {
          ...(closeoutFacts as Record<string, unknown>),
          observedEvidenceCoverage: overlay.complete ? "complete" : "incomplete"
        }
      };
    }
    // Fail closed: a lagging view that could not prove it read every place this session's rows can
    // sit may undercount work, miss a linked failure, or miss an observed row a peer Stop already
    // wrote. Write nothing; a later closeout with complete coverage writes the rows once.
    if (!overlay.complete) return undefined;
  }
  // A slug this closeout's payload rated — applied or ignored — carries the agent's verdict, which
  // always wins over an observed row.
  const ratedSlugs = new Set([
    ...(skillOutcomeSummary?.applied ?? []).map((item) => item.slug),
    ...(skillOutcomeSummary?.ignored ?? []).map((item) => item.slug)
  ]);
  const observed = planObservedCloseoutSkillEvidence({
    dataset: view,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    sessionId: input.sessionId,
    runId: input.runId,
    closeoutReceiptId: receipt.id,
    facts,
    ratedSlugs
  });
  return observed.length > 0 ? observed : undefined;
}

// P2.R2: the SessionStart/UserPromptSubmit evaluation, factored out so it can run
// against a PRE-BUILT context bundle. hub_session_start builds the bundle once for its
// frame and reuses it here (via evaluateHookEventFromBundle) instead of letting
// evaluateHookEvent re-run buildContextBundle — avoiding a duplicate retrieval +
// incrementSkillUsage per session start. Behaviour is identical to the previous inline
// branch (existing harness tests pin it).
function sessionContextEvaluation(
  dataset: HubDataset,
  input: HookEvaluationInput,
  profile: AgentHarnessProfile,
  bundle: ContextBundle,
  collector?: BenchTraceCollector,
  annCandidates?: readonly SkillCandidate[],
  hubAdoptionOptions: Pick<HookEvaluationOptions, "hubAdoptionNow" | "windowAuthorityCounts"> = {}
): HookEvaluation {
  const safeSessionIntent = bundle.intent.active && bundle.intent.text ? bundle.intent.text : undefined;
  // Push-only active-mode surfacing: mirror the resolved mode (bundle.ts's single resolution point,
  // carried on policy.activeMode) onto the top-level context object the SessionStart injection reads,
  // so the CLI can render the posture line without reaching into policy. Additive + backward
  // compatible: undefined when no mode is set.
  bundle.activeMode = bundle.policy.activeMode;
  const suggestedContextCall = {
    tool: "hub_get_context_frame" as const,
    arguments: {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      surface: input.surface,
      goalId: input.goalId ?? undefined,
      task: input.task,
      taskHint: input.taskHint,
      sessionIntent: safeSessionIntent,
      lifecycle: input.eventName === "SessionStart" ? "session-start" as const : "manual" as const
    }
  };
  const relevantDocumentContext = renderRelevantWorkspaceDocumentsBlock(bundle, input, dataset);
  const contextRuleContext = renderContextRuleInjectionBlock({ dataset, workspaceId: input.workspaceId, projectId: input.projectId, task: input.task, taskHint: input.taskHint });
  const additionalContext = [
    SESSION_INSUFFICIENCY_HONESTY_CONTRACT_LINE,
    contextRuleContext?.text,
    relevantDocumentContext?.text
  ].filter(Boolean).join("\n\n");
  const metadataForInjection = injectionMetadata({ documentContext: relevantDocumentContext, contextRules: contextRuleContext });
  const receipt = receiptForHook(input, "read", "executed", {
    contextSnapshotId: bundle.contextSnapshotId,
    contractHash: bundle.contractHash,
    stateHash: bundle.stateHash,
    suggestedContextCall
  }, metadataForInjection);
  const reason = "Agent received scoped context handle and hub policy before acting.";
  // ctx-audit-v1 P4a (F-SKILL-HINT-SESSIONSTART-PREWARM-FEEDBACK-BLIND-001): the CLI
  // SessionStart injection prewarms skills by relevance (apps/cli harness-hook), but those
  // offers were never persisted as skillHints metadata (the skillHints path was
  // UserPromptSubmit-only), so the accept/ignore feedback loop was blind to them. Stamp the
  // same prewarm selection here (mirroring UserPromptSubmit), or the same fallback offers the
  // CLI renders when selection is empty/no-query, so persistSkillHintOutcomes can score an
  // offered hint that later loads (accept) or is ignored at closeout. The selection basis
  // matches the CLI prewarm: an active intent OR a task/taskHint lens.
  // D4 injection discipline: the SessionStart (first) frame is UNAFFECTED by the session-adaptive
  // throttle by design — it has no prior same-session offers to throttle against. It still honors
  // the already-loaded dedup (a harness that reports loaded skills at SessionStart) and consumes
  // the live ANN shortlist when the host resolved one.
  const hasSessionStartSkillHintQueryBasis = bundle.intent.active || Boolean(bundle.relevanceTask ?? bundle.task);
  const prewarmHints = input.eventName === "SessionStart" && hasSessionStartSkillHintQueryBasis
    ? selectSkillHintsWithReasons(bundle, {
        limit: 3,
        materialization: input.skillHintMaterialization,
        ...(annCandidates ? { annCandidates } : {}),
        ...(input.loadedSkillNames?.length ? { loadedSkillNames: input.loadedSkillNames } : {})
      })
    : [];
  const sessionStartSkillHints = input.eventName === "SessionStart"
    ? prewarmHints.length
      ? prewarmHints.map((hint) => skillHintMetadata(hint, bundle.intent.tokens))
      : fallbackSkillHintMetadata(
          bundle,
          hasSessionStartSkillHintQueryBasis
            ? MANDATORY_PREWARM_SKILL_NAMES
            : (bundle.skills ?? []).slice(0, 3).map((skill) => skill.name),
          input.skillHintMaterialization
        )
    : [];
  const sessionStartCapabilitySuggestion = input.eventName === "SessionStart"
    ? topCapabilitySuggestion({ dataset, hookInput: input, profile, bundle, signalClass: "capability-unused" })
    : undefined;
  const sessionStartCapabilityOffer = capabilityCardOffer(sessionStartCapabilitySuggestion, "session-start-spotlight");
  let hubAdoption: ContextBundle["hubAdoption"] | undefined;
  if (input.eventName === "SessionStart") {
    try {
      hubAdoption = computeHubAdoption(dataset, { workspaceId: input.workspaceId, projectId: input.projectId }, {
        windowDays: SESSION_START_HUB_ADOPTION_WINDOW_DAYS,
        now: hubAdoptionOptions.hubAdoptionNow,
        windowAuthorityCounts: hubAdoptionOptions.windowAuthorityCounts
      });
    } catch {
      hubAdoption = undefined;
    }
  }
  if (hubAdoption) {
    bundle.hubAdoption = hubAdoption;
  }
  const contextForInjection = sessionStartCapabilitySuggestion
    ? {
        ...bundle,
        coachSuggestions: [
          sessionStartCapabilitySuggestion,
          ...bundle.coachSuggestions.filter((suggestion) => suggestion.suggestionKey !== sessionStartCapabilitySuggestion.suggestionKey)
        ]
      }
    : bundle;
  // Lens attribution for boot offers (2026-07-11): stamp the task-token lens next to the
  // SessionStart skillHints so the lens-scoped session throttle can tell "already offered for
  // THIS task" (suppress) from "offered under an older lens" (re-eligible after a pivot).
  // Fallback offers with no task basis stamp nothing and stay suppressed session-wide.
  const sessionStartSkillHintLens = input.eventName === "SessionStart" && sessionStartSkillHints.length
    ? skillHintTaskTokenHash(input)
    : undefined;
  const event = createHookRecord(input, "allow", reason, {
    receiptId: receipt.id,
    metadata: {
      contextSnapshotId: bundle.contextSnapshotId,
      contractHash: bundle.contractHash,
      stateHash: bundle.stateHash,
      ...(sessionStartSkillHints.length ? { skillHints: sessionStartSkillHints } : {}),
      ...(sessionStartSkillHintLens ? { skillHintTaskTokenHash: sessionStartSkillHintLens } : {}),
      ...(sessionStartCapabilityOffer ? { capabilityCardOffers: [sessionStartCapabilityOffer] } : {}),
      ...(receiptInjectionMetadata(receipt) ?? {})
    }
  });
  const sourceReceiptIds = receipt.id ? [receipt.id] : [];
  const reviewMode = profile.rules.skillReviewMode ?? "passive";
  const skillForgeObservation = input.eventName === "UserPromptSubmit" && reviewMode !== "off"
    ? observationForHook(dataset, input, "UserPromptSubmit", sourceReceiptIds, event, reviewMode)
    : undefined;
  return {
    decision: "allow",
    reason,
    event,
    receipt,
    contextSnapshotId: bundle.contextSnapshotId,
    contractHash: bundle.contractHash,
    stateHash: bundle.stateHash,
    suggestedContextCall,
    // P1.R3: surface the already-computed bundle so the SessionStart injection
    // can fold its ranked memories/skills/goal/snapshot into additionalContext
    // instead of discarding them and re-prosing only the governance string.
    // The agent still decides; the hub only surfaces what it already aggregated.
    context: contextForInjection,
    contextArtifacts: {
      retrievalReceipt: bundle.retrievalReceipt,
      skillUsage: bundle.skillUsage,
      items: bundle.items
    },
    ...(additionalContext ? {
      event: {
        ...event,
        metadata: {
          ...(event.metadata ?? {}),
          additionalContext
        }
      }
    } : {}),
    skillForgeObservation
  };
}

function userPromptSubmitEvaluation(
  dataset: HubDataset,
  input: HookEvaluationInput,
  profile: AgentHarnessProfile,
  collector?: BenchTraceCollector,
  annCandidates?: readonly SkillCandidate[]
): HookEvaluation {
  const livenessContextInput = {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    goalId: input.goalId,
    task: input.task,
    taskHint: input.taskHint,
    sessionIntent: input.sessionIntent,
    tuning: input.tuning,
    lifecycle: "manual" as const
  };
  const retrievalOptions = promptDocumentRetrievalMayProduceContext(dataset, input)
    ? {
        retrieval: retrieveForContext(dataset, livenessContextInput, new Date(), collector)
      }
    : {};
  const livenessBundle = buildContextBundle(dataset, {
    ...livenessContextInput,
    framePurpose: "liveness"
  } as Parameters<typeof buildContextBundle>[1] & { framePurpose: "liveness" }, retrievalOptions, collector);
  // Loop 5 / ctx·A5: compare the DURABLE liveness hash, not stateHash. stateHash churns on every
  // prompt (retrieval/task/intent), which spammed false "state changed → re-anchor" advisories;
  // livenessHash flips only when the underlying hub state actually changed.
  const previousPromptDeltaMetadata = latestPromptDeltaMetadata(dataset, input);
  const previousPromptLivenessHash = previousPromptDeltaMetadata.promptLivenessHash;
  const stateChanged = Boolean(previousPromptLivenessHash && previousPromptLivenessHash !== livenessBundle.livenessHash);
  const currentSkillHintTaskTokenHash = skillHintTaskTokenHash(input);
  const previousSkillHintTaskTokenHash = previousPromptDeltaMetadata.skillHintTaskTokenHash;
  // Skills adoption run 2026-07-11: the FIRST task-bearing prompt of a session must count as a
  // lens change (previous hash absent ≠ current hash present). Requiring BOTH hashes meant most
  // short sessions never saw a single mid-session offer — live prod measured 4 UserPromptSubmit
  // offer events in 14 days across 620 sessions. Repeat prompts still stay silent (previous ===
  // current), and per-skill nag-prevention is owned by the lens-scoped session throttle.
  const taskTokenLensChanged = Boolean(
    currentSkillHintTaskTokenHash &&
    previousSkillHintTaskTokenHash !== currentSkillHintTaskTokenHash
  );
  const nowMs = Date.now();
  const pendingTtlMs = knobNumber("approvals.pendingStalenessTtlMs", input.tuning);
  const agedApprovals = dataset.approvals.filter((approval) =>
    approval.status === "pending" &&
    !isHostExecutionTicketApproval(approval) &&
    inPromptScope(approval, input) &&
    expiredOrAged(approval.requestedAt, approval.expiresAt, nowMs, pendingTtlMs)
  );
  const agedQuestions = dataset.delegationMessages.filter((message) =>
    pendingQuestionAgedPastTtl(message, nowMs, pendingTtlMs) &&
    inPromptScope(message, input)
  );
  const intentDrift = promptIntentDrifted(dataset, input);
  const stalenessContext = renderUserPromptEscalation({
    surface: input.surface,
    intentDrift,
    stateChanged,
    pendingApprovals: agedApprovals.length,
    pendingQuestions: agedQuestions.length,
    previousLivenessHash: previousPromptLivenessHash,
    currentLivenessHash: livenessBundle.livenessHash
  });
  // ADR dogfood-injection-enforcement-v1 §2: intent remains the deliberate, permissive path.
  // Without active intent, a task-bearing prompt may re-anchor skill hints only on cheap deltas:
  // a new top selection plus durable liveness movement or a materially changed task-token lens.
  // Identical no-delta prompts stay silent; no retrieval/network is added beyond the existing
  // liveness bundle already built for this hook.
  // D4 injection discipline (skills.continuous-learning.v1): a UserPromptSubmit is a LATER frame
  // of the session, so it applies the session-adaptive throttle (lens-scoped since 2026-07-11: a
  // skill offered earlier this session under the SAME task lens is not re-offered; a material
  // task pivot makes it re-eligible) AND the already-loaded dedup (loadedSkillNames /
  // Skill-tool evidence). Both derive deterministically from the SAME-session hook events that
  // stamp offers as metadata.skillHints + loads as metadata.loadedSkillNames. The ANN shortlist,
  // when the host resolved one, scales candidate sourcing past a fully-hydrated catalog.
  const hasSkillHintQueryBasis = livenessBundle.intent.active || Boolean(livenessBundle.relevanceTask ?? livenessBundle.task);
  const shouldEvaluateSkillHints = livenessBundle.intent.active || (hasSkillHintQueryBasis && (stateChanged || taskTokenLensChanged));
  const suppressSkillSlugs = shouldEvaluateSkillHints
    ? [...sessionSuppressedSkillSlugs(dataset.hookEvents, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        sessionId: input.sessionId,
        actorId: input.actorId,
        surface: input.surface
      }, {
        // Lens-scoped throttle (2026-07-11): an offer suppresses re-offers only under the SAME
        // task-token lens. The old session-wide fatality meant one mistimed offer silenced a
        // skill for the whole session even after the task pivoted toward it.
        currentTaskTokenHash: currentSkillHintTaskTokenHash
      })]
    : [];
  const candidateSkillHints = shouldEvaluateSkillHints
    ? selectSkillHintsWithReasons(livenessBundle, {
        limit: 3,
        materialization: input.skillHintMaterialization,
        ...(annCandidates ? { annCandidates } : {}),
        ...(input.loadedSkillNames?.length ? { loadedSkillNames: input.loadedSkillNames } : {}),
        ...(suppressSkillSlugs.length ? { suppressSkillSlugs } : {})
      })
    : [];
  const skillHints = candidateSkillHints;
  const advertisementMode = resolveSkillAdvertisementMode(input.tuning);
  const contextRuleContext = renderContextRuleInjectionBlock({ dataset, workspaceId: input.workspaceId, projectId: input.projectId, task: input.task, taskHint: input.taskHint });
  // W0.2: the hint block is the ONE part of this injection that answers "which capability applies
  // to this prompt", and it was the part guaranteed to lose. It rendered against the full shared
  // cap with no knowledge of what `staleness` and `context-rules` had already spent, and — being
  // atomic — any overshoot deleted it whole. Rendering it against the REAL remainder makes it
  // degrade (fewer hints, then one hint, then a one-line pointer) instead of vanishing, so a
  // rendered staleness escalation can no longer silence the hints by construction.
  const skillHintRemainingTokens = remainingCappedContextTokens(
    [stalenessContext, contextRuleContext?.text],
    USER_PROMPT_ADDITIONAL_CONTEXT_TOKEN_CAP
  );
  const skillHintBlock = renderSkillAdvertisementForHook(
    advertisementMode,
    livenessBundle,
    skillHints,
    skillHintRemainingTokens
  );
  const skillHintContext = skillHintBlock?.text;
  const relevantDocumentContext = renderRelevantWorkspaceDocumentsBlock(livenessBundle, input, dataset);
  const coachSuggestions = buildCoachSuggestions({
    dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    seatId: input.actorId,
    laneRole: input.laneRole,
    // SEC-05A: passive matches remain untrusted evidence and cannot synthesize a directive card.
    skillHints: [],
    intentTokens: livenessBundle.intent.tokens,
    promptTokens: coachPromptTokens(input, livenessBundle),
    domainUsage: coachDomainUsage(dataset, input),
    loadedSkillNames: input.loadedSkillNames,
    options: { ...profile.rules.coach, maxSuggestions: Number.POSITIVE_INFINITY }
  });
  const coachSuggestion = coachSuggestions[0];
  const capabilitySuggestion = coachSuggestions.find(isCapabilityTeachingSuggestion);
  const capabilityTeachingLine = renderCapabilityTeachingLine(capabilitySuggestion, input.surface);
  // Internal-testing stage reinforcement. A session-start briefing is read once and then
  // buried by the actual task, so restate the expectation later in the session — but only
  // while this session is short of target (an agent already reporting is never nagged) and
  // only once per tool-call bucket, so real work earns the restatement and a burst of short
  // prompts does not.
  const testingStageConfig = resolveTestingStage({
    profile,
    activity: testingStageActivityForSession(dataset, {
      workspaceId: input.workspaceId,
      sessionId: input.sessionId
    })
  });
  const testingStageNotes = countTestingStageNotesForSession(dataset, {
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    actorId: input.actorId
  });
  const testingStageBucket = nextTestingStageReinforcementBucket(dataset, {
    config: testingStageConfig,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    notesThisSession: testingStageNotes
  });
  const testingStageReinforcement = testingStageBucket === undefined
    ? undefined
    : renderTestingStageReinforcement(testingStageConfig, {
        notesThisSession: testingStageNotes,
        transport: testingStageTransportForSurface(input.surface)
      });
  const baseAdditionalContextParts: CappedContextPart[] = [
    { id: "staleness", text: stalenessContext },
    { id: "context-rules", text: contextRuleContext?.text },
    { id: "skill-hints", text: skillHintContext, atomic: true },
    { id: "documents", text: relevantDocumentContext?.text },
    { id: "testing-stage", text: testingStageReinforcement }
  ];
  const baseAdditionalContextResult = joinCappedContextParts(baseAdditionalContextParts, USER_PROMPT_ADDITIONAL_CONTEXT_TOKEN_CAP);
  const baseAdditionalContext = baseAdditionalContextResult.text;
  const candidateAdditionalContext = capabilityTeachingLine
    ? baseAdditionalContextParts
        .concat({ id: "capability-teaching", text: capabilityTeachingLine })
        .map((part) => part.text?.trim())
        .filter((part): part is string => Boolean(part))
        .join("\n\n")
    : undefined;
  const capabilityTeachingRendered = Boolean(
    candidateAdditionalContext &&
    capabilityTeachingLine &&
    countTokens(candidateAdditionalContext, "mixed") <= USER_PROMPT_ADDITIONAL_CONTEXT_TOKEN_CAP
  );
  const capabilityOffer = capabilityTeachingRendered
    ? capabilityCardOffer(capabilitySuggestion, "user-prompt-fold-in")
    : undefined;
  const additionalContext = capabilityTeachingRendered
    ? candidateAdditionalContext
    : baseAdditionalContext;
  // Advertised set = the incumbent hint selection under `hints`, the rendered catalog under a dense
  // arm. Delivery accounting must reconcile against what the ACTIVE arm actually advertised.
  const advertisedSkillHintIds = advertisementMode === "hints"
    ? skillHints.map((hint) => hint.skillId)
    : skillHintBlock?.advertisedSkillIds ?? [];
  const deliveredSkillHintIds = capabilityTeachingRendered
    ? advertisedSkillHintIds
    : skillHintBlock?.hints
        .filter((hint) => hint.endOffset <= (baseAdditionalContextResult.visibleCharactersByPart["skill-hints"] ?? 0))
        .map((hint) => hint.skillId) ?? [];
  const suggestedContextCall = {
    tool: "hub_get_context_frame" as const,
    arguments: {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      surface: input.surface,
      goalId: input.goalId ?? undefined,
      task: input.task,
      taskHint: input.taskHint,
      sessionIntent: input.sessionIntent ?? undefined,
      lifecycle: "manual" as const
    }
  };
  const metadataForInjection = injectionMetadata({ documentContext: relevantDocumentContext, contextRules: contextRuleContext });
  const receipt = receiptForHook(input, "read", "executed", {
    stateHash: livenessBundle.stateHash,
    promptStateHash: livenessBundle.stateHash,
    promptLivenessHash: livenessBundle.livenessHash,
    stale: Boolean(additionalContext)
  }, metadataForInjection);
  const reason = additionalContext
    ? stalenessContext
      ? "Prompt staleness check found changed context that should be re-anchored."
      : contextRuleContext
        ? "Prompt context-rule check found matching project rules."
        : skillHintContext
        ? "Prompt skill hint check found likely relevant skills."
        : relevantDocumentContext?.text
        ? "Prompt document context check found relevant workspace documents."
        : capabilityTeachingRendered
        ? "Prompt coach capability check found a relevant capability card."
        : "Prompt document context check found relevant workspace documents."
    : "Prompt staleness check found no context drift; staying silent.";
  const event = createHookRecord(input, "allow", reason, {
    receiptId: receipt.id,
    metadata: {
      contextSnapshotId: livenessBundle.contextSnapshotId,
      contractHash: livenessBundle.contractHash,
      stateHash: livenessBundle.stateHash,
      promptStateHash: livenessBundle.stateHash,
      promptLivenessHash: livenessBundle.livenessHash,
      ...(currentSkillHintTaskTokenHash ? { skillHintTaskTokenHash: currentSkillHintTaskTokenHash } : {}),
      intentDrift,
      stateChanged,
      taskTokenLensChanged,
      agedPendingApprovals: agedApprovals.length,
      agedPendingDelegateQuestions: agedQuestions.length,
      ...(skillHints.length ? {
        skillHints: skillHints.map((hint) => skillHintMetadata(hint, livenessBundle.intent.tokens))
      } : {}),
      ...(capabilityOffer ? { capabilityCardOffers: [capabilityOffer] } : {}),
      // Spend the reinforcement bucket only when the line actually SURVIVED the token cap —
      // a truncated nudge the agent never saw must not burn the bucket that would have
      // restated it later.
      ...(testingStageBucket !== undefined && testingStageReinforcement && additionalContext?.includes(testingStageReinforcement)
        ? { [TESTING_STAGE_REINFORCEMENT_BUCKET_KEY]: testingStageBucket }
        : {}),
      ...(additionalContext ? { additionalContext } : {}),
      ...(receiptInjectionMetadata(receipt) ?? {})
    }
  });
  const sourceReceiptIds = receipt.id ? [receipt.id] : [];
  const reviewMode = profile.rules.skillReviewMode ?? "passive";
  const skillForgeObservation = reviewMode !== "off"
    ? observationForHook(dataset, input, "UserPromptSubmit", sourceReceiptIds, event, reviewMode)
    : undefined;
  return finalizeSkillHintDeliveryOnHookEvaluation({
    decision: "allow",
    reason,
    event,
    receipt,
    contextSnapshotId: livenessBundle.contextSnapshotId,
    contractHash: livenessBundle.contractHash,
    stateHash: livenessBundle.stateHash,
    suggestedContextCall,
    skillHints: compactSkillHints(skillHints),
    contextArtifacts: {
      retrievalReceipt: livenessBundle.retrievalReceipt,
      skillUsage: livenessBundle.skillUsage,
      items: livenessBundle.items
    },
    skillForgeObservation,
    coachSuggestion
  }, {
    advertisementMode,
    ...(advertisementMode === "hints" ? {} : { advertisedSkillIds: advertisedSkillHintIds }),
    channels: {
      "hook-additional-context": {
        deliveredSkillIds: deliveredSkillHintIds,
        ...(deliveredSkillHintIds.length < advertisedSkillHintIds.length ? { dropReason: "budget" as const } : {})
      }
    }
  });
}

/**
 * P2.R2 — evaluate a hook event reusing a pre-built context bundle. For
 * SessionStart/UserPromptSubmit with an active profile, runs the context evaluation
 * on the supplied bundle (no second buildContextBundle). For every other case
 * (no profile, or a non-context event) nothing rebuilds a bundle anyway, so it
 * delegates to evaluateHookEvent — the passed bundle is simply unused there.
 */
export function evaluateHookEventFromBundle(
  dataset: HubDataset,
  input: HookEvaluationInput,
  bundle: ContextBundle,
  options: HookEvaluationOptions = {}
): HookEvaluation {
  const latencySpan = currentLatencyTracer()?.startSpan({
    unitKind: "hook",
    unitName: `hook.${input.eventName}`,
    metadata: { source: "context-bundle" }
  });
  try {
  const traceStartMs = options.benchTrace?.enabled ? Date.now() : 0;
  const profile = findHarnessProfile(dataset, input);
  if (profile && input.eventName === "SessionStart") {
    if (isCompactSessionStart(input)) {
      return traceHookDecision(dataset, input, postCompactRestoreEvaluation(dataset, input, options.benchTrace), "session-start.postcompact-restore", options.benchTrace, traceStartMs);
    }
    return traceHookDecision(dataset, input, sessionContextEvaluation(dataset, input, profile, bundle, options.benchTrace, options.skillHintAnnCandidates, options), "session-start.context", options.benchTrace, traceStartMs);
  }
  if (profile && input.eventName === "UserPromptSubmit") {
    return traceHookDecision(dataset, input, userPromptSubmitEvaluation(dataset, input, profile, options.benchTrace, options.skillHintAnnCandidates), "userprompt.context", options.benchTrace, traceStartMs);
  }
  return evaluateHookEvent(dataset, input, options);
  } catch (error) {
    latencySpan?.end("error", { error: error instanceof Error ? error.message : String(error) });
    throw error;
  } finally {
    latencySpan?.end();
  }
}

type HookFailurePrecedentArtifacts = NonNullable<HookEvaluation["contextArtifacts"]>;

/**
 * One event evaluator's result: the evaluation, the branch label the bench trace records for it,
 * and (PreToolUse/PostToolUse only) the failure-precedent retrieval artifacts that
 * `evaluateHookEvent`'s `finish()` stamps onto the event, receipt and policy decision.
 */
type HookBranchEvaluation = {
  evaluation: HookEvaluation;
  branch: string;
  failurePrecedentArtifacts?: HookFailurePrecedentArtifacts;
};

function hookBranch(
  evaluation: HookEvaluation,
  branch: string,
  failurePrecedentArtifacts?: HookFailurePrecedentArtifacts
): HookBranchEvaluation {
  return failurePrecedentArtifacts ? { evaluation, branch, failurePrecedentArtifacts } : { evaluation, branch };
}

/** The Stop/PreCompact closeout inputs `evaluateHookEvent` computes once, after the tool events. */
type HookCloseoutInputs = {
  sourceReceiptIds: UUID[];
  threshold: number;
};

/**
 * PreToolUse: the reflection-lane and unregistered-tool blocks, then inspection, the
 * failure-precedent recall (built before policy evaluation), and tool policy.
 */
function preToolUseEvaluation(
  dataset: HubDataset,
  input: HookEvaluationInput,
  executionPlan: HookEvaluationPlan,
  options: HookEvaluationOptions
): HookBranchEvaluation {
  const tool = findTool(dataset, input);
  if (!tool) {
    const reflectionBlockReason = skillReflectionLaneToolBlockReason(dataset, input);
    if (reflectionBlockReason) {
      const receipt = receiptForHook(input, "destructive", "blocked", { reason: reflectionBlockReason });
      const event = createHookRecord(input, "block", reflectionBlockReason, { receiptId: receipt.id });
      return hookBranch({ decision: "block", reason: reflectionBlockReason, requiredAction: "route_tool_through_hub", event, receipt }, "pretool.reflection-scope-block");
    }
    const reason = "Tool is not registered in this workspace/project scope. Route it through Serai before execution.";
    const riskLevel = isLikelyExternalConnectorCall(input.toolName ?? "")
      ? "external"
      : shellEquivalentToolKey(input.toolName ?? "") === "node_repl"
        ? "write"
        : "destructive";
    const receipt = receiptForHook(input, riskLevel, "blocked", { reason });
    const event = createHookRecord(input, "block", reason, { receiptId: receipt.id });
    // Rewrite parity with the enforcement path: hand the caller the exact governed
    // call instead of prose homework (the tool name is unregistered here by definition).
    const governedRewrite = input.toolName
      ? governedRewriteForToolCall(input.toolName, input.toolInput)
      : undefined;
    return hookBranch({ decision: "block", reason, requiredAction: "route_tool_through_hub", event, receipt, ...(governedRewrite ? { governedRewrite } : {}) }, "pretool.unregistered-block");
  }

  const reflectionBlockReason = skillReflectionLaneToolBlockReason(dataset, input, tool);
  if (reflectionBlockReason) {
    const receipt = receiptForHook(input, tool.riskLevel, "blocked", { reason: reflectionBlockReason });
    const event = createHookRecord(input, "block", reflectionBlockReason, { receiptId: receipt.id });
    return hookBranch({ decision: "block", reason: reflectionBlockReason, requiredAction: "route_tool_through_hub", event, receipt }, "pretool.reflection-scope-block");
  }

  const toolInput = canonicalizeToolInput(input, tool);
  const metadata = aliasMetadata(input, tool);
  const plan = planToolRoute(tool);
  const approval = findApproval(dataset, toolInput, tool);
  const actorAccess = resolveActorAccess(dataset, toolInput.workspaceId, toolInput.actorId);
  const inputHash = sha256(toolInput.toolInput ?? {});
  const inspection = inspectToolInvocation({
    dataset,
    workspaceId: toolInput.workspaceId,
    projectId: toolInput.projectId,
    actorId: toolInput.actorId,
    surface: toolInput.surface,
    sessionId: toolInput.sessionId,
    toolName: tool.name,
    tool,
    toolInput: toolInput.toolInput,
    inputHash
  });
  const inspectionContext = inspectionPolicyContext(inspection);
  const inspectionSafeMetadata = inspectionMetadata(inspection);
  const failurePrecedent = executionPlan.failurePrecedent?.eventName === "PreToolUse"
    ? buildFailurePrecedentContext(dataset, toolInput, executionPlan.failurePrecedent.canonicalToolName, options.benchTrace)
    : undefined;
  const failurePrecedentArtifacts = failurePrecedent?.contextArtifacts;
  const { policy, evaluationInput: policyInput } = evaluateScopedToolPolicy({
    dataset,
    workspaceId: toolInput.workspaceId,
    projectId: toolInput.projectId,
    actorId: toolInput.actorId,
    actorRole: actorAccess.role,
    surface: toolInput.surface,
    sessionId: toolInput.sessionId,
    tool,
    approvalPresent: Boolean(approval),
    context: inspectionContext
  });
  const policyMetadata = { ...inspectionSafeMetadata, policyExplanation: policy.explanation };
  const hookMetadata = {
    ...(metadata?.metadata ?? {}),
    ...policyMetadata,
    ...(failurePrecedent ? { additionalContext: failurePrecedent.additionalContext } : {})
  };

  if (policy.decision === "block") {
    const reason = `${tool.name} is blocked by policy: ${policy.reason}`;
    const receipt = receiptForHook(toolInput, tool.riskLevel, "blocked", { plan, reason }, policyMetadata);
    const event = createHookRecord(toolInput, "block", reason, { receiptId: receipt.id, metadata: hookMetadata });
    return hookBranch({ decision: "block", reason, requiredAction: "route_tool_through_hub", event, receipt }, "pretool.policy-block", failurePrecedentArtifacts);
  }

  if (policy.decision === "needs_approval") {
    const reason = `${tool.name} is gated (${tool.riskLevel}); approval is required before the agent can run it.`;
    const receipt = receiptForHook(toolInput, tool.riskLevel, "blocked", { plan, reason }, policyMetadata);
    const event = createHookRecord(toolInput, "needs_approval", reason, { receiptId: receipt.id, metadata: hookMetadata });
    return hookBranch({ decision: "needs_approval", reason, requiredAction: "request_approval", event, receipt }, "pretool.needs-approval", failurePrecedentArtifacts);
  }

  const reason = approval
    ? `${tool.name} is approved for this run; agent may execute through the hub route.`
    : `${tool.name} is allowed without approval in this scope.`;

  const policyDecisionEvent = createPolicyDecisionEvent({
    evaluationInput: policyInput,
    result: policy,
    sessionId: toolInput.sessionId,
    inputHash: toolInput.toolInput === undefined ? undefined : sha256(toolInput.toolInput),
    metadata: {
      toolName: tool.name,
      surface: toolInput.surface,
      ...policyMetadata
    }
  });
  if (policyDecisionEvent) {
    const event = createHookRecord(toolInput, "allow", reason, {
      metadata: {
        ...hookMetadata,
        policyDecisionEventId: policyDecisionEvent.id
      }
    });
    return hookBranch({ decision: "allow", reason, event, policyDecisionEvent }, "pretool.allow-policy-event", failurePrecedentArtifacts);
  }

  const receipt = receiptForHook(toolInput, tool.riskLevel, "planned", { plan, approvalId: approval?.id }, policyMetadata);
  const event = createHookRecord(toolInput, "allow", reason, {
    receiptId: receipt.id,
    approvalId: approval?.id,
    metadata: hookMetadata
  });
  return hookBranch({ decision: "allow", reason, event, receipt }, "pretool.allow", failurePrecedentArtifacts);
}

/** PostToolUse: the result receipt, failure-precedent recall, adoption stamps and observation. */
function postToolUseEvaluation(
  dataset: HubDataset,
  input: HookEvaluationInput,
  profile: AgentHarnessProfile,
  executionPlan: HookEvaluationPlan,
  options: HookEvaluationOptions
): HookBranchEvaluation {
  const tool = findTool(dataset, input);
  const toolInput = tool ? canonicalizeToolInput(input, tool) : input;
  const metadata = tool ? aliasMetadata(input, tool) : undefined;
  const riskLevel = tool?.riskLevel ?? fallbackHarnessToolRiskLevel(input.toolName);
  const failed = isFailurePostToolEvent(toolInput);
  const commentFeedback = buildPostEditCommentFeedback(toolInput);
  const outcomeReceiptMetadata = verifiedOutcomeReceiptMetadataFromToolCall(input.toolName, input.toolInput);
  // The alias pair goes on the RECEIPT too, not just the hook event: the receipt is
  // stored under the canonical toolName, so a caller querying receipts by the
  // spelling it actually invoked finds nothing unless the requested name rides along
  // (live friction 2026-07-11: a direct hook-posttool receipt was undiscoverable).
  // Coach v2's retro-question moment reads `inspectionGitHistory` off the RECEIPT, and a
  // benign `git log` never trips an inspection (no finding => no enforcement receipt), so the
  // PostToolUse receipt is the only place the signal can be born (dogfood G120). Classified
  // from the native identifier/input, before canonicalization, like the bypass stamp below.
  const gitHistoryReceiptMetadata = toolCallInspectsGitHistory(input.toolName ?? "", input.toolInput)
    ? { inspectionGitHistory: true }
    : undefined;
  const receiptAliasMetadata = {
    ...(metadata?.metadata ?? {}),
    ...(commentFeedback?.metadata ?? {}),
    ...(outcomeReceiptMetadata ?? {}),
    ...(gitHistoryReceiptMetadata ?? {})
  };
  const receipt = receiptForHook(
    toolInput,
    riskLevel,
    failed ? "failed" : "executed",
    input.toolOutput,
    Object.keys(receiptAliasMetadata).length ? receiptAliasMetadata : undefined
  );
  const failurePrecedent = executionPlan.failurePrecedent?.eventName === "PostToolUse"
    ? buildFailurePrecedentContext(dataset, toolInput, executionPlan.failurePrecedent.canonicalToolName, options.benchTrace)
    : undefined;
  const failurePrecedentArtifacts = failurePrecedent?.contextArtifacts;
  // Internal-testing stage: a failed call is the one moment the agent holds a concrete,
  // still-fresh report. Asking here — naming the tool that just failed — is worth far more
  // than the same ask at closeout, when the specifics are already gone.
  // Names the tool AS THE AGENT INVOKED IT (input.toolName), not the canonicalized
  // spelling: the report verb takes the native/MCP identifier, and an agent handed back
  // a name it did not type has to work out which of its calls this even refers to.
  const testingStageFrictionNudge = failed
    ? renderTestingStageFrictionNudge(
        resolveTestingStage({ profile }),
        {
          toolName: input.toolName ?? toolInput.toolName,
          transport: testingStageTransportForSurface(input.surface)
        }
      )
    : undefined;
  const additionalContext = [failurePrecedent?.additionalContext, commentFeedback?.additionalContext, testingStageFrictionNudge]
    .filter((value): value is string => Boolean(value))
    .join("\n\n") || undefined;
  const reason = failed
    ? "Tool failure recorded as a receipt candidate before retry; precedent recall was checked."
    : commentFeedback
    ? "Tool result recorded and post-edit comment feedback was surfaced before it can become shared context."
    : "Tool result recorded as a receipt candidate before it can become shared context.";
  // ctx-audit-v1 P4a: capture a skill load from this tool call so the closeout can
  // reconstruct loadedSkillNames from session evidence without a harness report, while also
  // preserving the source taxonomy (native Skill tool vs skill body read) for adoption audits.
  const loadedSkillSources = loadedSkillSourcesFromToolCall(input.toolName, input.toolInput);
  const loadedSkillNames = loadedSkillSources.map((source) => source.name);
  // LOADREG-F7: a call that wrote a SKILL.md names the skill it authored, so the session's
  // read-before-edit of the same body is not counted as a load.
  const authoredSkillNames = authoredSkillNamesFromToolCall(input.toolName, input.toolInput);
  const recordedEvent = createHookRecord(toolInput, "record", reason, {
    receiptId: receipt.id,
    ...(metadata ?? {}),
    metadata: {
      ...(metadata?.metadata ?? {}),
      ...(commentFeedback?.metadata ?? {}),
      ...(outcomeReceiptMetadata ?? {}),
      ...(additionalContext ? { additionalContext } : {}),
      ...(loadedSkillNames.length ? { loadedSkillNames, loadedSkillSources } : {}),
      ...(authoredSkillNames.length ? { [AUTHORED_SKILL_NAMES_METADATA_KEY]: authoredSkillNames } : {})
    }
  });
  // Bypass classification stamps PostToolUse metadata at the event's birthplace so every
  // host (CLI hooks, tests, future surfaces) persists the adoption signal.
  // Inspect the native identifier/input, not the canonical catalog alias. Canonicalization is
  // correct for receipts, but would turn `mcp__provider__verb` into `provider.verb` here and
  // erase the direct-connector bypass before its exact governed rewrite can be attributed.
  // The stamp classifies the capability gap when no PreToolUse event carries one (a
  // PostToolUse that arrived without its pair). That classification reads the host-command
  // state, so it must see the CALLER's config, not the built-in default — otherwise a host
  // with the runtime on and profiles loaded still gets a "runtime disabled" gap stamped.
  const bypassStampedEvent = stampPostToolUseBypassMetadata(
    recordedEvent,
    dataset,
    input,
    options.enforcementConfig ?? harnessEnforcementConfig(profile)
  );
  const event = attachAdvisoryBypassNudge(dataset, toolInput, profile, bypassStampedEvent);
  const capabilityGap = readHarnessCapabilityGap(event.metadata);
  if (capabilityGap) {
    receipt.metadata = { ...(receipt.metadata ?? {}), capabilityGap };
  }
  const reviewMode = profile.rules.skillReviewMode ?? "passive";
  // N15 supplier (a): a tool call that FAILED on a call which also carried a skill load is the
  // cheapest correction signal in the tree — both halves are already computed above for other
  // reasons (`failed` for the receipt status, `loadedSkillSources` for the adoption ledger), so
  // this costs one string and no new scan. The canonical tool name is used, not the native
  // spelling, because the observation this correction rides on is built from `toolInput`.
  const postToolCorrection = failed && loadedSkillSources.length > 0
    ? `tool-failure:${toolInput.toolName ?? input.toolName ?? "unknown-tool"}`
    : undefined;
  const skillForgeObservation = reviewMode === "off"
    ? undefined
    : observationForHook(dataset, toolInput, "PostToolUse", [receipt.id], event, reviewMode, postToolCorrection);
  return hookBranch({
    decision: "record",
    reason,
    requiredAction: "record_receipt",
    event,
    receipt,
    skillForgeObservation
  }, failed ? "posttool.failure-record" : "posttool.record", failurePrecedentArtifacts);
}

/** Stop: the Skill Forge closeout (or the review-off record). */
function stopEvaluation(
  dataset: HubDataset,
  input: HookEvaluationInput,
  profile: AgentHarnessProfile,
  { sourceReceiptIds, threshold }: HookCloseoutInputs,
  options: HookEvaluationOptions
): HookBranchEvaluation {
  const reviewMode = profile.rules.skillReviewMode ?? "passive";
  if (reviewMode === "off") {
    const receipt = receiptForHook(input, "read", "executed");
    const skillOutcomeSummary = applyCloseoutSkillOutcomes(dataset, input, receipt);
    const unavailable = resolveSkillCloseoutUnavailable({
      declaredCloseoutUnavailable: input.skillCloseoutUnavailable,
      declaredNoSkillReason: input.noSkillReason
    });
    const declared = unavailable ? undefined : declaredNoSkillReasonOf({ declaredNoSkillReason: input.noSkillReason });
    const reason = unavailable
      ? `Skill Forge closeout unavailable (${unavailable.reasonCode}): ${unavailable.explanation}`
      : declared
        ? `Skill Forge recorded no_skill_reason: ${declared}`
        : "Skill Forge review is disabled for this harness profile; stop event recorded without proposal.";
    const event = createHookRecord(input, "record", reason, {
      receiptId: receipt.id,
      ...(unavailable
        ? { metadata: { skillForgeCloseout: unavailableCloseoutHookMetadata(receipt.id, unavailable) } }
        : declared
          ? { metadata: { skillForgeCloseout: declaredCloseoutHookMetadata(receipt.id, declared) } }
          : {})
    });
    const observedSkillEvidence = stampObservedSkillCloseout(dataset, input, event, receipt, options, skillOutcomeSummary);
    return hookBranch({ decision: "record", reason, event, receipt, skillOutcomeSummary, observedSkillEvidence }, "stop.no-review");
  }

  // CD-32: the closeout event's id is fixed BEFORE the Forge evaluation so the verdict receipt is
  // keyed on the very event that will cite it. A retry of a replayable closeout evaluates the store
  // as its first attempt saw it, so every row it re-derives matches the one that attempt wrote.
  const closeoutEventId = input.closeoutEventId ?? randomUUID();
  const replay = replayableCloseout(dataset, input, closeoutEventId);
  const closeoutDataset = replay?.dataset ?? dataset;
  const closeoutReceiptIds = replay?.storedReceipt
    ? sourceReceiptIds.filter((receiptId) => receiptId !== replay.receiptId)
    : sourceReceiptIds;
  const skillForge = evaluateSkillForge({
    dataset: closeoutDataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    sessionId: input.sessionId,
    surface: input.surface,
    task: input.task,
    sourceReceiptIds: closeoutReceiptIds,
    toolCallCount: closeoutReceiptIds.length,
    usedCitationIds: normalizedUsedCitationIds(input),
    declaredNoSkillReason: input.noSkillReason,
    declaredCloseoutUnavailable: input.skillCloseoutUnavailable,
    closeoutEventId,
    ...(input.closeoutEventId ? { closeoutEventHostStable: true } : {}),
    allowNewSkillCandidate: false,
    tuning: input.tuning
  });
  const closeoutAt = replayableCloseoutAt(replay, skillForge.receipt);
  const skillForgeRecommendation = skillForge.recommendation;
  const recommendationRequiresAction = Boolean(skillForgeRecommendation && skillForgeRecommendation.suggestedAction !== "record-no-skill");
  const closeoutUnavailable = skillCloseoutUnavailableOf(skillForge.decision);
  const reason = recommendationRequiresAction
    ? `Skill Forge recommendation ${skillForgeRecommendation?.suggestedAction}: ${skillForge.decision.rationale}`
    : closeoutUnavailable
      ? `Skill Forge closeout unavailable (${closeoutUnavailable.reasonCode}): ${closeoutUnavailable.explanation}`
      : `Skill Forge recorded no_skill_reason: ${skillForge.decision.noSkillReason}`;
  const event = createHookRecord(input, "record", reason, {
    id: closeoutEventId,
    receiptId: skillForge.receipt.id,
    metadata: { skillForgeCloseout: skillForgeCloseoutHookMetadata(skillForge) }
  });
  // N15 supplier (b): W2-C already computes "a FAILED, non-`hub_hook_*` receipt after this
  // skill's load whose tool the skill's own body names" on every Stop and throws the result away
  // after rendering. That IS a correction detector; this reuses its verdict instead of scanning
  // again. ONE observation is minted per Stop (the result carries a single
  // `skillForgeObservation`), so when several skills are linked the first — lowest slug, the
  // fact list's own order — wins.
  const correctionFacts = closeoutFactsForInput(closeoutDataset, input, options);
  const stopCorrection = linkedFailureCorrection(correctionFacts);
  const observation = observationForHook(closeoutDataset, input, "Stop", [...closeoutReceiptIds, skillForge.receipt.id], event, reviewMode, stopCorrection);
  const skillForgeObservation = observation
    ? bindReplayableCloseoutObservation(observation, skillForge.receipt.id, closeoutAt)
    : undefined;
  const durableMemoryCandidate = belowBarMemoryCandidate(closeoutDataset, input, skillForge, closeoutReceiptIds);
  const coachSuggestion = coachSuggestionForCloseout(closeoutDataset, input, closeoutReceiptIds.length, threshold, recommendationRequiresAction, profile);
  const coachOffer = capabilityCardOffer(coachSuggestion, "stop-closeout");
  if (coachOffer) {
    event.metadata = { ...(event.metadata ?? {}), capabilityCardOffers: [coachOffer] };
  }
  const skillOutcomeSummary = applyCloseoutSkillOutcomes(closeoutDataset, input, skillForge.receipt, closeoutAt);
  const observedSkillEvidence = stampObservedSkillCloseout(
    closeoutDataset, input, event, skillForge.receipt, options, skillOutcomeSummary,
    options.sessionCloseoutOverlay ? undefined : correctionFacts
  );
  return hookBranch({
    decision: "record",
    reason,
    requiredAction: recommendationRequiresAction
      ? "propose_skill"
      : durableMemoryCandidate
        ? "record_memory_offload_candidate"
        : undefined,
    event,
    receipt: skillForge.receipt,
    skillForgeRecommendation,
    skillForge,
    skillForgeObservation,
    durableMemoryCandidate,
    coachSuggestion,
    skillOutcomeSummary,
    observedSkillEvidence
  }, recommendationRequiresAction ? "stop.propose-skill" : "stop.closeout");
}

/** PreCompact: the Stop closeout framed as a pre-compaction state offload. */
function preCompactEvaluation(
  dataset: HubDataset,
  input: HookEvaluationInput,
  profile: AgentHarnessProfile,
  { sourceReceiptIds, threshold }: HookCloseoutInputs,
  options: HookEvaluationOptions
): HookBranchEvaluation {
  // The agent's context window is about to be compacted: run the same closeout as Stop so
  // durable learnings are offloaded to the hub before they are lost, framed as a state offload.
  const reviewMode = profile.rules.skillReviewMode ?? "passive";
  if (reviewMode === "off") {
    const receipt = receiptForHook(input, "read", "executed");
    const skillOutcomeSummary = applyCloseoutSkillOutcomes(dataset, input, receipt);
    const unavailable = resolveSkillCloseoutUnavailable({
      declaredCloseoutUnavailable: input.skillCloseoutUnavailable,
      declaredNoSkillReason: input.noSkillReason
    });
    const declared = unavailable ? undefined : declaredNoSkillReasonOf({ declaredNoSkillReason: input.noSkillReason });
    const reason = unavailable
      ? `Pre-compaction offload - skill closeout unavailable (${unavailable.reasonCode}): ${unavailable.explanation}; session receipts remain the audit trail.`
      : declared
        ? `Pre-compaction offload - no durable skill (${declared}); session receipts remain the audit trail.`
        : "Skill Forge review is disabled; pre-compaction event recorded without an offload proposal.";
    const event = createHookRecord(input, "record", reason, {
      receiptId: receipt.id,
      ...(unavailable
        ? { metadata: { skillForgeCloseout: unavailableCloseoutHookMetadata(receipt.id, unavailable) } }
        : declared
          ? { metadata: { skillForgeCloseout: declaredCloseoutHookMetadata(receipt.id, declared) } }
          : {})
    });
    const observedSkillEvidence = stampObservedSkillCloseout(dataset, input, event, receipt, options, skillOutcomeSummary);
    return hookBranch({ decision: "record", reason, requiredAction: "offload_session_state", event, receipt, skillOutcomeSummary, observedSkillEvidence }, "precompact.no-review");
  }

  // CD-32: same event-first keying, and the same replay view, as the Stop closeout above.
  const closeoutEventId = input.closeoutEventId ?? randomUUID();
  const replay = replayableCloseout(dataset, input, closeoutEventId);
  const closeoutDataset = replay?.dataset ?? dataset;
  const closeoutReceiptIds = replay?.storedReceipt
    ? sourceReceiptIds.filter((receiptId) => receiptId !== replay.receiptId)
    : sourceReceiptIds;
  const skillForge = evaluateSkillForge({
    dataset: closeoutDataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    sessionId: input.sessionId,
    surface: input.surface,
    task: input.task,
    sourceReceiptIds: closeoutReceiptIds,
    toolCallCount: closeoutReceiptIds.length,
    usedCitationIds: normalizedUsedCitationIds(input),
    declaredNoSkillReason: input.noSkillReason,
    declaredCloseoutUnavailable: input.skillCloseoutUnavailable,
    closeoutEventId,
    ...(input.closeoutEventId ? { closeoutEventHostStable: true } : {}),
    allowNewSkillCandidate: false,
    tuning: input.tuning
  });
  const closeoutAt = replayableCloseoutAt(replay, skillForge.receipt);
  const skillForgeRecommendation = skillForge.recommendation;
  const recommendationRequiresAction = Boolean(skillForgeRecommendation && skillForgeRecommendation.suggestedAction !== "record-no-skill");
  const closeoutUnavailable = skillCloseoutUnavailableOf(skillForge.decision);
  const reason = recommendationRequiresAction
    ? `Pre-compaction offload - Skill Forge recommendation ${skillForgeRecommendation?.suggestedAction}: ${skillForge.decision.rationale}`
    : closeoutUnavailable
      ? `Pre-compaction offload - skill closeout unavailable (${closeoutUnavailable.reasonCode}): ${closeoutUnavailable.explanation}; session receipts remain the audit trail.`
      : `Pre-compaction offload - no durable skill (${skillForge.decision.noSkillReason}); session receipts remain the audit trail.`;
  const event = createHookRecord(input, "record", reason, {
    id: closeoutEventId,
    receiptId: skillForge.receipt.id,
    metadata: { skillForgeCloseout: skillForgeCloseoutHookMetadata(skillForge) }
  });
  const observation = observationForHook(closeoutDataset, input, "PreCompact", [...closeoutReceiptIds, skillForge.receipt.id], event, reviewMode);
  const skillForgeObservation = observation
    ? bindReplayableCloseoutObservation(observation, skillForge.receipt.id, closeoutAt)
    : undefined;
  const durableMemoryCandidate = belowBarMemoryCandidate(closeoutDataset, input, skillForge, closeoutReceiptIds);
  const coachSuggestion = coachSuggestionForCloseout(closeoutDataset, input, closeoutReceiptIds.length, threshold, recommendationRequiresAction, profile);
  const coachOffer = capabilityCardOffer(coachSuggestion, "precompact-closeout");
  if (coachOffer) {
    event.metadata = { ...(event.metadata ?? {}), capabilityCardOffers: [coachOffer] };
  }
  const skillOutcomeSummary = applyCloseoutSkillOutcomes(closeoutDataset, input, skillForge.receipt, closeoutAt);
  const observedSkillEvidence = stampObservedSkillCloseout(closeoutDataset, input, event, skillForge.receipt, options, skillOutcomeSummary);
  return hookBranch({
    decision: "record",
    reason,
    requiredAction: recommendationRequiresAction ? "propose_skill" : "offload_session_state",
    event,
    receipt: skillForge.receipt,
    skillForgeRecommendation,
    skillForge,
    skillForgeObservation,
    durableMemoryCandidate,
    coachSuggestion,
    skillOutcomeSummary,
    observedSkillEvidence
  }, recommendationRequiresAction ? "precompact.propose-skill" : "precompact.closeout");
}

/** SubagentStart/SubagentStop: the audit receipt plus a war-room live-item descriptor. */
function subagentEvaluation(dataset: HubDataset, input: HookEvaluationInput): HookBranchEvaluation {
  // P3.R5: sub-agent lifecycle → fan-out lane. The hub records the audit receipt and
  // DESCRIBES the war-room live item; it never spawns or terminates the sub-agent and
  // never advances the parent run. This evaluator is pure over a dataset snapshot, so it
  // cannot emit the event itself — the MCP/CLI hook handler materializes the descriptor
  // via runtimeStore.emitWarRoomEvent (guarded by projectId).
  const started = input.eventName === "SubagentStart";
  const groupLabel = input.fanOutGroupId ?? "unknown";
  const additionalContext = started ? buildSubagentBriefContext(dataset, input) : undefined;
  const receipt = receiptForHook(input, "read", "executed", {
    eventName: input.eventName,
    fanOutGroupId: input.fanOutGroupId,
    subagentSessionId: input.subagentSessionId
  });
  const reason = `Sub-agent ${started ? "started" : "stopped"} in fan-out ${groupLabel}; recorded to the war room.`;
  const event = createHookRecord(input, "record", reason, {
    receiptId: receipt.id,
    ...(additionalContext ? { metadata: { additionalContext } } : {})
  });
  return hookBranch({
    decision: "record",
    reason,
    event,
    receipt,
    warRoomLiveItemDescriptor: {
      kind: "subagent",
      status: started ? "running" : "succeeded",
      title: `Sub-agent ${started ? "started" : "stopped"} (${groupLabel})`,
      fanOutGroupId: input.fanOutGroupId,
      subagentSessionId: input.subagentSessionId,
      safeSummary: {
        eventName: input.eventName,
        fanOutGroupId: input.fanOutGroupId,
        subagentSessionId: input.subagentSessionId
      }
    }
  }, started ? "subagent.start" : "subagent.stop");
}

export function evaluateHookEvent(dataset: HubDataset, input: HookEvaluationInput, options: HookEvaluationOptions = {}): HookEvaluation {
  const latencySpan = currentLatencyTracer()?.startSpan({
    unitKind: "hook",
    unitName: `hook.${input.eventName}`,
    metadata: { source: "dataset" }
  });
  try {
  const traceStartMs = options.benchTrace?.enabled ? Date.now() : 0;
  const executionPlan = options.plan ?? planHookEvaluation(dataset, input);
  const finish = ({ evaluation, branch, failurePrecedentArtifacts }: HookBranchEvaluation): HookEvaluation => {
    if (failurePrecedentArtifacts) {
      const retrievalReceipt = failurePrecedentArtifacts.retrievalReceipt;
      const retrievalMetadata = {
        failurePrecedentRetrievalReceiptId: retrievalReceipt.id,
        failurePrecedentConsumedTuning: retrievalReceipt.metadata?.consumedTuning
      };
      evaluation.contextArtifacts = failurePrecedentArtifacts;
      evaluation.event.metadata = { ...(evaluation.event.metadata ?? {}), ...retrievalMetadata };
      if (evaluation.receipt) {
        evaluation.receipt.metadata = { ...(evaluation.receipt.metadata ?? {}), ...retrievalMetadata };
      }
      if (evaluation.policyDecisionEvent) {
        evaluation.policyDecisionEvent.metadata = {
          ...(evaluation.policyDecisionEvent.metadata ?? {}),
          ...retrievalMetadata
        };
      }
    }
    if (options.sessionCloseoutOverlay && (input.eventName === "Stop" || input.eventName === "PreCompact")) {
      evaluation.observedSkillEvidenceCoverage = options.sessionCloseoutOverlay.complete ? "complete" : "incomplete";
    }
    return traceHookDecision(dataset, input, evaluation, branch, options.benchTrace, traceStartMs);
  };
  const profile = findHarnessProfile(dataset, input);

  if (input.eventName === "PostCompact" || isCompactSessionStart(input)) {
    return finish(hookBranch(postCompactRestoreEvaluation(dataset, input, options.benchTrace), "postcompact.restore"));
  }

  if (!profile) {
    const receipt = receiptForHook(input, "read", "executed");
    const reason = "No active harness profile matched this surface; event recorded without extra gating.";
    const event = createHookRecord(input, "record", reason, { receiptId: receipt.id });
    return finish(hookBranch({ decision: "record", reason, event, receipt }, "no-profile.record"));
  }

  if (input.eventName === "SessionStart") {
    // AD2 read-fallback: an explicit sessionIntent (string OR null) wins; only when omitted do
    // we reuse the session-bound intent. Resolving it HERE (before buildContextBundle) keeps the
    // resolved text inside the retrieval cache key (PRD §12.4).
    const boundIntent = input.sessionIntent === undefined
      ? readBoundSessionIntent(dataset.sessions, input.sessionId, { workspaceId: input.workspaceId, projectId: input.projectId, actorId: input.actorId })
      : undefined;
    const bundle = buildContextBundle(dataset, {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      surface: input.surface,
      goalId: input.goalId,
      task: input.task,
      taskHint: input.taskHint,
      sessionIntent: input.sessionIntent !== undefined ? input.sessionIntent : boundIntent?.text,
      sessionIntentSource: boundIntent ? "session-state" : "argument",
      tuning: input.tuning,
      lifecycle: input.eventName === "SessionStart" ? "session-start" : "manual"
    }, {}, options.benchTrace);
    return finish(hookBranch(sessionContextEvaluation(dataset, input, profile, bundle, options.benchTrace, options.skillHintAnnCandidates, options), "session-start.context"));
  }

  if (input.eventName === "UserPromptSubmit") {
    return finish(hookBranch(userPromptSubmitEvaluation(dataset, input, profile, options.benchTrace, options.skillHintAnnCandidates), "userprompt.context"));
  }

  if (input.eventName === "PreToolUse") {
    return finish(preToolUseEvaluation(dataset, input, executionPlan, options));
  }

  if (input.eventName === "PostToolUse") {
    return finish(postToolUseEvaluation(dataset, input, profile, executionPlan, options));
  }

  const closeoutInputs: HookCloseoutInputs = {
    sourceReceiptIds: sessionReceiptIds(dataset, input),
    threshold: profile.rules.skillEveryNToolCalls ?? 8
  };

  if (input.eventName === "Stop") {
    return finish(stopEvaluation(dataset, input, profile, closeoutInputs, options));
  }

  if (input.eventName === "PreCompact") {
    return finish(preCompactEvaluation(dataset, input, profile, closeoutInputs, options));
  }

  if (input.eventName === "SubagentStart" || input.eventName === "SubagentStop") {
    return finish(subagentEvaluation(dataset, input));
  }

  const receipt = receiptForHook(input, "read", "executed");
  const reason = "Harness event recorded without extra action.";
  const event = createHookRecord(input, "record", reason, { receiptId: receipt.id });
  return finish(hookBranch({ decision: "record", reason, event, receipt }, "hook.record"));
  } catch (error) {
    latencySpan?.end("error", { error: error instanceof Error ? error.message : String(error) });
    throw error;
  } finally {
    latencySpan?.end();
  }
}
