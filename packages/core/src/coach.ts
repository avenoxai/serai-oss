import { suppressedSuggestionKeys } from "./coach-suppression.js";
import { capabilityMomentForKind, type CapabilityMomentKind } from "./capability-cards/moments.js";
import { CAPABILITY_CARDS } from "./capability-cards/registry.js";
import { normalizeSkillHintTokens } from "./context/skill-hints.js";
import { readFleetLaneMetadata } from "./fleet-lanes.js";
import { retainedReceiptSlice } from "./receipt-slice.js";
import { SCRATCHPAD_WRITE_TOOL, TOOL_ISSUE_REPORT_TOOL } from "./scratchpad.js";
import { forgeClusterProposalName, slugifySkillName } from "./skills.js";
import type { CapabilityCard, HubToolDomain } from "./capability-cards/types.js";
import type {
  CoachSignalClass,
  CoachSuggestion,
  CoachSuggestionAction,
  ContextFrameV1,
  HookEventRecord,
  HubDataset,
  ScopedResource,
  SkillForgeCluster,
  ToolCallReceipt,
  UUID
} from "./types.js";

/**
 * Serai Coach — the deterministic suggestion generator.
 *
 * The hub computes NO LLM inference: it scans its own audit/observability
 * substrate (Skill Forge clusters, the receipt ledger, checkpoint counts, capability cards) for
 * teachable moments and emits advisory {@link CoachSuggestion}s. Every suggestion
 * keeps `verdict: null` — the hub surfaces evidence + a durable invocation path,
 * and the connected agent decides and acts.
 *
 * Two guarantees make this safe and non-annoying:
 *  1. Expected-value gating — a suggestion is surfaced only when
 *     `P(accept) * utility - interruptionCost >= showThreshold` (work-seconds).
 *  2. Suppression anti-join — any `suggestionKey` with an active dismissal is
 *     never regenerated (see {@link ./coach-suppression.js}).
 *
 * The generator is pure and clock-injectable (`now`) so it is fully deterministic
 * under `vi.setSystemTime`.
 */

export interface CoachGeneratorOptions {
  /** Master switch — when false the generator returns no suggestions. */
  enabled?: boolean;
  /** Minimum Skill Forge cluster confidence to suggest forging. Default 0.7. */
  minClusterConfidence?: number;
  /** Minimum in-scope receipts before the checkpoint-safety nudge fires. Default 5. */
  minReceiptsForCheckpointNudge?: number;
  /** Expected-value show threshold, in work-seconds-equivalent units. Default 15. */
  showThreshold?: number;
  /** Hard cap on concurrently surfaced suggestions (decision-fatigue guard). Default 2. */
  maxSuggestions?: number;
  /** Capability-card teaching switch — when false, legacy v1 signals still run. Default true. */
  capabilityTeaching?: boolean;
}

export interface BuildCoachSuggestionsInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  /** The viewing seat — scopes the suppression anti-join so dismissals never leak across seats. */
  seatId?: UUID;
  /** Actor whose closeout is being evaluated. Falls back to seatId on current hook callers. */
  actorId?: UUID;
  /** Exact closeout session. When omitted, the latest receipt session for actorId/seatId is used. */
  sessionId?: UUID;
  /**
   * Fleet lane role the host process runs under (`SERAI_LANE_ROLE`). Any non-blank role marks a
   * fleet lane, so it defers orchestrator-owned cards even before a session-linked run is visible.
   */
  laneRole?: string;
  now?: string;
  skillHints?: ContextFrameV1["untrustedEvidence"];
  intentTokens?: string[];
  promptTokens?: readonly string[];
  domainUsage?: ReadonlyMap<HubToolDomain, number>;
  loadedSkillNames?: string[];
  /** Card set the generator matches against. Defaults to the shipped registry; inject fixtures for isolation. */
  capabilityCards?: readonly CapabilityCard[];
  options?: CoachGeneratorOptions;
}

const DEFAULTS: Required<CoachGeneratorOptions> = {
  enabled: true,
  minClusterConfidence: 0.7,
  minReceiptsForCheckpointNudge: 5,
  showThreshold: 15,
  maxSuggestions: 2,
  capabilityTeaching: true
};

// Interruption cost of surfacing a suggestion, in work-seconds-equivalent units.
// Kept conservative: a rejected nudge has a real cost (broken flow, eroded trust).
const INTERRUPTION_COST_SECONDS = 12;
// Seconds of future work a single forged-skill repeat is assumed to save.
const SECONDS_SAVED_PER_REPEAT = 20;
// Seconds of potential rework a checkpoint averts per destructive action.
const SECONDS_AVERTED_PER_DESTRUCTIVE = 30;
const CHECKPOINTS_CARD_SLUG = "checkpoints-versions";
const SKILLS_LOOP_CARD_SLUG = "skills-loop";
const DESTRUCTIVE_NO_CHECKPOINT_MOMENT: CapabilityMomentKind = "destructive-no-checkpoint";
const RETRY_LOOP_THRESHOLD = 3;
const UNLOGGED_SESSION_WRITE_THRESHOLD = 8;
const CONCURRENT_AGENT_ROW_THRESHOLD = 3;
const RETRO_QUESTION_THRESHOLD = 2;
// Repeated direct (ungoverned) calls roll up into the governed-routing card when the pattern
// spans this many DISTINCT tools in the window — distinct-count semantics, never raw event count.
const DIRECT_BYPASS_DISTINCT_TOOL_THRESHOLD = 3;
const DIRECT_BYPASS_MOMENT: CapabilityMomentKind = "direct-bypass-observed";
// The four ungoverned-call kinds the PostToolUse bypass classifier stamps onto hook events.
const BYPASS_KINDS = new Set(["egress-bash", "external-mcp", "destructive-bash", "credential-bash"]);
const TERMINAL_DELEGATION_STATUSES = new Set(["blocked", "cancelled", "succeeded", "failed"]);
const WAR_ROOM_READ_TOOL = "hub_war_room_snapshot";
const HANDOFF_RECEIPT_TOOLS = new Set(["hub_open_handoff", "hub_load_handoff"]);

/**
 * Is THIS session an assigned fleet lane? Keyed on a run linked to the session, never on the actor
 * alone: one actor token often drives both an orchestrator session and its lanes, so an unrelated
 * active lane must not silence the orchestrator's own session. Every lane role counts (executor,
 * reviewers, QA, ...) because serai-worklog reserves the campaign milestone for the orchestrator.
 */
function actorHasActiveAssignedFleetLane(input: {
  dataset: HubDataset;
  actorId?: UUID;
  sessionId?: UUID;
  workspaceId: UUID;
  projectId?: UUID;
}): boolean {
  if (!input.actorId || !input.sessionId) return false;
  const sessionRunIds = new Set(input.dataset.runs
    .filter((run) =>
      run.sessionId === input.sessionId &&
      inScope(run, input.workspaceId, input.projectId)
    )
    .map((run) => run.id));
  if (sessionRunIds.size === 0) return false;
  return input.dataset.workflowTasks.some((task) =>
    task.kind === "delegation" &&
    task.assignedActorId === input.actorId &&
    task.runId !== undefined &&
    sessionRunIds.has(task.runId) &&
    !TERMINAL_DELEGATION_STATUSES.has(task.status) &&
    inScope(task, input.workspaceId, input.projectId) &&
    Boolean(readFleetLaneMetadata(task.metadata))
  );
}

/** A non-blank host lane role marks a fleet lane — the same test `hub update` applies to lane env. */
function hostSignalsFleetLane(laneRole: string | undefined): boolean {
  return typeof laneRole === "string" && laneRole.trim().length > 0;
}

function inScope(resource: ScopedResource, workspaceId: UUID, projectId?: UUID): boolean {
  if (resource.workspaceId !== workspaceId) return false;
  if (resource.scope === "global") return true;
  return Boolean(projectId && resource.projectId === projectId);
}

function receiptInCoachScope(receipt: ToolCallReceipt, workspaceId: UUID, projectId?: UUID): boolean {
  if (receipt.workspaceId !== workspaceId) return false;
  // Receipts carry no scope discriminator; a project view includes global receipts.
  return !projectId || !receipt.projectId || receipt.projectId === projectId;
}

function hookEventInCoachScope(event: HookEventRecord, workspaceId: UUID, projectId?: UUID): boolean {
  if (event.workspaceId !== workspaceId) return false;
  // Mirror the receipt-scope lenience: a project view includes global hook events.
  return !projectId || !event.projectId || event.projectId === projectId;
}

/** Parse a PostToolUse bypass marker off a hook event's metadata, or undefined when absent/invalid. */
function hookEventBypass(event: HookEventRecord): { bypassKind: string; toolName?: string } | undefined {
  const raw = event.metadata?.bypass;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const kind = record.bypassKind;
  if (typeof kind !== "string" || !BYPASS_KINDS.has(kind)) return undefined;
  const toolName = typeof record.toolName === "string" && record.toolName.trim() ? record.toolName.trim() : undefined;
  return { bypassKind: kind, ...(toolName ? { toolName } : {}) };
}

function round(value: number): number {
  return Number(value.toFixed(2));
}

/** Stable identity for a suggestion, used to anti-join the suppression store. */
export function coachSuggestionKey(signalClass: CoachSignalClass, identity: string): string {
  return `coach:${signalClass}:${identity}`;
}

export function coachSignalClassFromSuggestionKey(suggestionKey: string): CoachSignalClass {
  const parsed = suggestionKey.split(":")[1];
  if (
    parsed === "checkpoint-unused" ||
    parsed === "skill-match" ||
    parsed === "skill-forge-cluster" ||
    parsed === "capability-unused" ||
    parsed === "capability-moment"
  ) return parsed;
  return "skill-forge-cluster";
}

function repeatedWorkflowScopePhrase(cluster: Pick<SkillForgeCluster, "sessionCount">): string {
  if (cluster.sessionCount > 0) return ` across ${cluster.sessionCount} session${cluster.sessionCount === 1 ? "" : "s"}`;
  return " in the receipt evidence";
}

function howToFromCard(card: CapabilityCard): CoachSuggestion["howTo"] {
  return {
    durablePath: card.agentDo.durablePath,
    ...(card.agentDo.cli ? { cli: card.agentDo.cli } : {}),
    tool: card.agentDo.tool,
    requiredFields: [...card.agentDo.requiredFields],
    note: card.agentDo.note
  };
}

function skillForgeFallbackTitle(crossActor: boolean): string {
  return crossActor ? "Forge a shared skill from a repeated workflow" : "Forge a skill from a repeated workflow";
}

function skillForgeFallbackReason(cluster: SkillForgeCluster, crossActor: boolean): string {
  return `This workflow repeated ${cluster.observationCount}x${repeatedWorkflowScopePhrase(cluster)}${
    crossActor ? ` and ${cluster.actorIds.length} agents` : ""
  } — Skill Forge already has the evidence to turn it into reusable procedural memory.`;
}

function skillForgeFallbackHowTo(): CoachSuggestion["howTo"] {
  return {
    durablePath: 'hub_load_tools("skills") → hub_run_skill_forge_aggregation → hub_propose_skill',
    cli: "hub skill-forge-aggregate, then hub add-skill --name <name> --description <description> --triggerReason <reason>",
    tool: "hub_propose_skill",
    requiredFields: ["name", "description", "triggerReason", "sourceReceiptIds", "draftContent"],
    note: "Author a skill from the cluster evidence; it stays staged unless bounded private-lane promotion evidence passes or a human/admin approves it."
  };
}

function checkpointFallbackReason(destructiveCount: number): string {
  return `${destructiveCount} destructive action${
    destructiveCount === 1 ? "" : "s"
  } ran in this scope with no safety checkpoint recorded — a checkpoint makes the next risky change reversible.`;
}

function checkpointFallbackHowTo(): CoachSuggestion["howTo"] {
  return {
    durablePath: 'hub_load_tools("versions") → hub_create_checkpoint',
    cli: "hub checkpoint --name <name>",
    tool: "hub_create_checkpoint",
    requiredFields: ["name"],
    note: "Snapshot scoped resource versions now; rollback later is approval-gated via hub_plan_checkpoint_rollback → hub_apply_checkpoint_rollback (never self-applied)."
  };
}

function capabilityCardContextTokens(input: Pick<BuildCoachSuggestionsInput, "intentTokens" | "promptTokens">): Set<string> {
  const tokens = new Set<string>();
  for (const value of [...(input.promptTokens ?? []), ...(input.intentTokens ?? [])]) {
    for (const token of normalizeSkillHintTokens(value)) tokens.add(token);
  }
  return tokens;
}

function capabilityCardRelevantTokenOverlap(card: CapabilityCard, contextTokens: ReadonlySet<string>): string[] {
  const cardTokens = new Set<string>();
  for (const token of card.whenRelevant.tokens) {
    for (const normalized of normalizeSkillHintTokens(token)) cardTokens.add(normalized);
  }
  return [...cardTokens].filter((token) => contextTokens.has(token)).sort((left, right) => left.localeCompare(right));
}

function capabilityConfidence(matchStrength: number): number {
  return round(Math.min(0.95, Math.max(0.7, matchStrength / 3)));
}

function capabilityExpectedValue(confidence: number, utilitySeconds: number): number {
  return round(confidence * utilitySeconds - INTERRUPTION_COST_SECONDS);
}

function cardHasScopedUsage(
  card: CapabilityCard,
  domainUsage: ReadonlyMap<HubToolDomain, number>,
  inScopeReceipts: readonly ToolCallReceipt[]
): boolean {
  if (card.domains.some((domain) => (domainUsage.get(domain) ?? 0) > 0)) return true;
  if (!card.tools?.length) return false;
  const tools = new Set(card.tools);
  return inScopeReceipts.some((receipt) => tools.has(receipt.toolName));
}

export function capabilityCardPrereqsPass(input: {
  card: CapabilityCard;
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  inScopeReceipts: readonly ToolCallReceipt[];
}): boolean {
  for (const prereq of input.card.prereqs ?? []) {
    if (prereq.kind === "min-receipts" && input.inScopeReceipts.length < prereq.count) return false;
    if (prereq.kind === "encryption-configured") {
      const configured = input.dataset.keyRecords.some(
        (record) => inScope(record, input.workspaceId, input.projectId) && (record.status === "active" || record.status === "rotating")
      );
      if (!configured) return false;
    }
    if (prereq.kind === "extension-bound") {
      const bound = input.dataset.projectToolBindings.some(
        (binding) =>
          inScope(binding, input.workspaceId, input.projectId) &&
          binding.status === "active" &&
          (binding.toolSlug.startsWith(prereq.toolNamePrefix) || binding.toolId.startsWith(prereq.toolNamePrefix))
      );
      if (!bound) return false;
    }
  }
  return true;
}


function forgeSkillSuggestion(
  cluster: SkillForgeCluster,
  options: Required<CoachGeneratorOptions>,
  cardBySlug: (slug: string) => CapabilityCard | undefined,
  workspaceId: UUID,
  projectId?: UUID
): CoachSuggestion | undefined {
  if (cluster.recommendedAction === "record-no-skill") return undefined;
  // FORGE-NOISE-0925 review F2: a new-skill card needs a name Skill Forge would propose. Persisted
  // clusters outside the aggregation window keep hook-summary names (`posttooluse-tool-bash`) or
  // none; an update/merge cluster targets a real skill and needs no proposal name.
  if (
    (cluster.recommendedAction === "create-umbrella-skill" || cluster.recommendedAction === "create-cross-actor-skill") &&
    !forgeClusterProposalName(cluster)
  ) return undefined;
  if (cluster.confidence < options.minClusterConfidence) return undefined;
  const confidence = cluster.confidence;
  const utility = cluster.observationCount * SECONDS_SAVED_PER_REPEAT;
  const expectedValue = round(confidence * utility - INTERRUPTION_COST_SECONDS);
  if (expectedValue < options.showThreshold) return undefined;
  const crossActor = cluster.recommendedAction === "create-cross-actor-skill";
  const card = cardBySlug(SKILLS_LOOP_CARD_SLUG);
  const fallbackReason = skillForgeFallbackReason(cluster, crossActor);
  // Cluster suggestions keep the v1 operational title/howTo (cross-actor labeling,
  // the exact hub_propose_skill contract); the card contributes only an appended pitch.
  return {
    verdict: null,
    suggestionKey: coachSuggestionKey("skill-forge-cluster", cluster.workflowFingerprint),
    signalClass: "skill-forge-cluster",
    tier: "cluster-backed",
    action: "forge-skill",
    title: skillForgeFallbackTitle(crossActor),
    reason: card ? `${fallbackReason} ${card.oneLiner}` : fallbackReason,
    confidence,
    expectedValue,
    evidence: {
      observationCount: cluster.observationCount,
      sessionCount: cluster.sessionCount,
      actorIds: cluster.actorIds,
      sourceReceiptIds: [],
      metrics: { clusterConfidence: cluster.confidence }
    },
    howTo: skillForgeFallbackHowTo(),
    workspaceId,
    projectId
  };
}

function checkpointSuggestion(
  destructiveReceipts: ToolCallReceipt[],
  options: Required<CoachGeneratorOptions>,
  cardBySlug: (slug: string) => CapabilityCard | undefined,
  workspaceId: UUID,
  projectId?: UUID
): CoachSuggestion | undefined {
  const destructiveCount = destructiveReceipts.length;
  if (destructiveCount < 1) return undefined;
  // Confidence rises with destructive activity, capped so it never over-asserts.
  const confidence = round(Math.min(0.85, 0.6 + destructiveCount * 0.1));
  const utility = destructiveCount * SECONDS_AVERTED_PER_DESTRUCTIVE;
  const expectedValue = round(confidence * utility - INTERRUPTION_COST_SECONDS);
  if (expectedValue < options.showThreshold) return undefined;
  const card = cardBySlug(CHECKPOINTS_CARD_SLUG);
  const fallbackReason = checkpointFallbackReason(destructiveCount);
  return {
    verdict: null,
    suggestionKey: coachSuggestionKey("checkpoint-unused", projectId ?? "global"),
    signalClass: "checkpoint-unused",
    tier: "live-signal",
    action: "create-checkpoint",
    title: card?.title ?? "Checkpoint before destructive work",
    reason: card ? `${fallbackReason} ${card.oneLiner}` : fallbackReason,
    confidence,
    expectedValue,
    evidence: {
      sourceReceiptIds: destructiveReceipts.slice(0, 10).map((receipt) => receipt.id),
      metrics: { destructiveReceipts: destructiveCount }
    },
    howTo: card ? howToFromCard(card) : checkpointFallbackHowTo(),
    workspaceId,
    projectId
  };
}

function capabilityUnusedSuggestion(
  card: CapabilityCard,
  matchedTokens: readonly string[],
  inScopeReceiptCount: number,
  options: Required<CoachGeneratorOptions>,
  workspaceId: UUID,
  projectId?: UUID
): CoachSuggestion | undefined {
  if (matchedTokens.length === 0) return undefined;
  const confidence = capabilityConfidence(matchedTokens.length);
  const expectedValue = capabilityExpectedValue(confidence, card.utilitySeconds);
  if (expectedValue < options.showThreshold) return undefined;
  return {
    verdict: null,
    suggestionKey: coachSuggestionKey("capability-unused", `${card.slug}:${projectId ?? "global"}`),
    signalClass: "capability-unused",
    tier: "live-signal",
    action: "adopt-capability",
    title: card.title,
    reason: `This scope has enough activity but no receipts for ${card.title}. ${card.oneLiner}`,
    confidence,
    expectedValue,
    evidence: {
      sourceReceiptIds: [],
      metrics: {
        inScopeReceipts: inScopeReceiptCount,
        matchedTokens: matchedTokens.length,
        utilitySeconds: card.utilitySeconds
      }
    },
    howTo: howToFromCard(card),
    workspaceId,
    projectId
  };
}

function capabilityMomentSuggestion(input: {
  momentKind: CapabilityMomentKind;
  card: CapabilityCard;
  matchStrength: number;
  sourceReceiptIds: readonly UUID[];
  options: Required<CoachGeneratorOptions>;
  workspaceId: UUID;
  projectId?: UUID;
  metrics?: Record<string, number>;
}): CoachSuggestion | undefined {
  const confidence = capabilityConfidence(input.matchStrength);
  const expectedValue = capabilityExpectedValue(confidence, input.card.utilitySeconds);
  if (expectedValue < input.options.showThreshold) return undefined;
  return {
    verdict: null,
    suggestionKey: coachSuggestionKey("capability-moment", `${input.card.slug}:${input.momentKind}`),
    signalClass: "capability-moment",
    tier: "live-signal",
    action: "adopt-capability",
    title: input.card.title,
    reason: input.card.oneLiner,
    confidence,
    expectedValue,
    evidence: {
      sourceReceiptIds: [...input.sourceReceiptIds].slice(0, 10),
      metrics: {
        ...(input.metrics ?? {}),
        utilitySeconds: input.card.utilitySeconds
      }
    },
    howTo: howToFromCard(input.card),
    workspaceId: input.workspaceId,
    projectId: input.projectId
  };
}

interface ReceiptPatternSessionSignals {
  sessionId: UUID;
  failureReceiptIdsByTool: Map<string, UUID[]>;
  writeRiskReceiptIds: UUID[];
  gitHistoryReceiptIds: UUID[];
  failureReported: boolean;
  warRoomRead: boolean;
  handoffPackaged: boolean;
}

function newReceiptPatternSessionSignals(sessionId: UUID): ReceiptPatternSessionSignals {
  return {
    sessionId,
    failureReceiptIdsByTool: new Map(),
    writeRiskReceiptIds: [],
    gitHistoryReceiptIds: [],
    failureReported: false,
    warRoomRead: false,
    handoffPackaged: false
  };
}

function receiptTimestamp(receipt: ToolCallReceipt): number {
  const parsed = Date.parse(receipt.completedAt ?? receipt.startedAt);
  return Number.isNaN(parsed) ? (receipt.sequence ?? 0) : parsed;
}

/**
 * The session an unscoped Coach call evaluates: the session holding the actor's newest
 * session-bearing receipt. Harness callers pass no sessionId, so the Tier-2 moments and the
 * fleet-lane check both resolve their session here and can never disagree about it.
 */
function latestActorReceiptSessionId(
  receipts: readonly ToolCallReceipt[],
  actorId: UUID | undefined
): UUID | undefined {
  if (!actorId) return undefined;
  const latestBySession = new Map<UUID, { at: number; id: UUID }>();
  for (const receipt of receipts) {
    if (receipt.actorId !== actorId || !receipt.sessionId) continue;
    const at = receiptTimestamp(receipt);
    const current = latestBySession.get(receipt.sessionId);
    if (!current || at > current.at || (at === current.at && receipt.id > current.id)) {
      latestBySession.set(receipt.sessionId, { at, id: receipt.id });
    }
  }
  return [...latestBySession.entries()]
    .sort(([, left], [, right]) => right.at - left.at || right.id.localeCompare(left.id))[0]?.[0];
}

function isGitHistoryInspectionReceipt(receipt: ToolCallReceipt): boolean {
  const normalizedTool = receipt.toolName.toLowerCase().replace(/[._-]+/g, "_");
  return (normalizedTool === "bash" || normalizedTool.endsWith("_bash")) && receipt.metadata?.inspectionGitHistory === true;
}

function receiptPatternMomentSuggestions(input: {
  dataset: HubDataset;
  inScopeReceipts: readonly ToolCallReceipt[];
  receiptCoverageComplete: boolean;
  /** This session is a fleet lane, so orchestrator-audience cards stay silent. */
  fleetLane: boolean;
  actorId?: UUID;
  /** The resolved session: the explicit one, else {@link latestActorReceiptSessionId}. */
  sessionId?: UUID;
  options: Required<CoachGeneratorOptions>;
  cardBySlug: (slug: string) => CapabilityCard | undefined;
  workspaceId: UUID;
  projectId?: UUID;
}): CoachSuggestion[] {
  if (!input.actorId) return [];

  const sessions = new Map<UUID, ReceiptPatternSessionSignals>();
  const foreignActorReceiptIds: UUID[] = [];

  // One receipt pass feeds every Tier-2 predicate. The seam already has this window hydrated.
  for (const receipt of input.inScopeReceipts) {
    if (receipt.actorId !== input.actorId) {
      foreignActorReceiptIds.push(receipt.id);
      continue;
    }
    if (!receipt.sessionId) continue;

    const signals = sessions.get(receipt.sessionId) ?? newReceiptPatternSessionSignals(receipt.sessionId);
    sessions.set(receipt.sessionId, signals);
    if (receipt.status === "failed" || receipt.status === "blocked") {
      const ids = signals.failureReceiptIdsByTool.get(receipt.toolName) ?? [];
      ids.push(receipt.id);
      signals.failureReceiptIdsByTool.set(receipt.toolName, ids);
    }
    if (receipt.riskLevel !== "read") signals.writeRiskReceiptIds.push(receipt.id);
    if (isGitHistoryInspectionReceipt(receipt)) signals.gitHistoryReceiptIds.push(receipt.id);
    if (receipt.toolName === SCRATCHPAD_WRITE_TOOL || receipt.toolName === TOOL_ISSUE_REPORT_TOOL) signals.failureReported = true;
    if (receipt.toolName === WAR_ROOM_READ_TOOL) signals.warRoomRead = true;
    if (HANDOFF_RECEIPT_TOOLS.has(receipt.toolName) || typeof receipt.metadata?.handoffId === "string") {
      signals.handoffPackaged = true;
    }
  }

  const suggestions: CoachSuggestion[] = [];

  const pushMoment = (
    momentKind: CapabilityMomentKind,
    matchStrength: number,
    sourceReceiptIds: readonly UUID[],
    metrics: Record<string, number>
  ): void => {
    const row = capabilityMomentForKind(momentKind);
    const card = row ? input.cardBySlug(row.cardSlug) : undefined;
    if (input.fleetLane && card?.audience === "orchestrator") return;
    const suggestion = card
      ? capabilityMomentSuggestion({
          momentKind,
          card,
          matchStrength,
          sourceReceiptIds,
          options: input.options,
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          metrics
        })
      : undefined;
    if (suggestion) suggestions.push(suggestion);
  };

  // Window-scoped moment — repeated governed-routing bypasses roll up into the governed-routing
  // card. The sibling per-call PostToolUse nudge teaches once per direct call on its own channel;
  // this scans the same `metadata.bypass.bypassKind` hook events and rolls the *pattern* into a
  // single closeout card. Distinct-count semantics: it fires on >= 3 DISTINCT bypassed tools in
  // the window (not raw event count), and pushes exactly one moment — so a session that already
  // saw per-call bypass lines still gets AT MOST one card. `metadata.bypassNudgeShown` (stamped by
  // the per-call lane) never suppresses the rollup; the pattern is the teachable signal.
  const bypassAnchorsByTool = new Map<string, UUID[]>();
  const bypassKinds = new Set<string>();
  let bypassEventCount = 0;
  for (const event of input.dataset.hookEvents) {
    if (event.eventName !== "PostToolUse") continue;
    if (event.actorId !== input.actorId) continue;
    if (!hookEventInCoachScope(event, input.workspaceId, input.projectId)) continue;
    const bypass = hookEventBypass(event);
    if (!bypass) continue;
    const toolIdentity = bypass.toolName ?? event.toolName ?? "unknown";
    const anchors = bypassAnchorsByTool.get(toolIdentity) ?? [];
    anchors.push(event.receiptId ?? event.id);
    bypassAnchorsByTool.set(toolIdentity, anchors);
    bypassKinds.add(bypass.bypassKind);
    bypassEventCount += 1;
  }
  if (bypassAnchorsByTool.size >= DIRECT_BYPASS_DISTINCT_TOOL_THRESHOLD) {
    const sourceAnchors = [...bypassAnchorsByTool.entries()]
      .sort(([leftTool], [rightTool]) => leftTool.localeCompare(rightTool))
      .flatMap(([, anchors]) => anchors);
    pushMoment(DIRECT_BYPASS_MOMENT, bypassAnchorsByTool.size, sourceAnchors, {
      distinctBypassTools: bypassAnchorsByTool.size,
      distinctBypassKinds: bypassKinds.size,
      bypassEvents: bypassEventCount
    });
  }
  // Hook-event bypass evidence above is independently hydrated. Every remaining moment makes
  // an absence/count claim over receipt history, so a retention-bounded ledger must stay silent.
  if (!input.receiptCoverageComplete) return suggestions;

  const sessionId = input.sessionId;
  if (!sessionId) return suggestions;
  const active = sessions.get(sessionId) ?? newReceiptPatternSessionSignals(sessionId);

  const retryLoop = [...active.failureReceiptIdsByTool.entries()]
    .filter(([, receiptIds]) => receiptIds.length >= RETRY_LOOP_THRESHOLD)
    .sort(([leftTool, leftIds], [rightTool, rightIds]) =>
      rightIds.length - leftIds.length || leftTool.localeCompare(rightTool)
    )[0];
  if (retryLoop && !active.failureReported) {
    pushMoment("retry-loop", retryLoop[1].length, retryLoop[1], { failedOrBlockedReceipts: retryLoop[1].length });
  }

  const hasSessionWorklog = input.dataset.worklogEntries.some((entry) =>
    inScope(entry, input.workspaceId, input.projectId) &&
    entry.actorId === input.actorId &&
    entry.sessionId === sessionId
  );
  if (active.writeRiskReceiptIds.length >= UNLOGGED_SESSION_WRITE_THRESHOLD && !hasSessionWorklog) {
    pushMoment("unlogged-session", active.writeRiskReceiptIds.length, active.writeRiskReceiptIds, {
      writeRiskReceipts: active.writeRiskReceiptIds.length
    });
  }

  if (foreignActorReceiptIds.length >= CONCURRENT_AGENT_ROW_THRESHOLD && !active.warRoomRead) {
    pushMoment("concurrent-agents", foreignActorReceiptIds.length, foreignActorReceiptIds, {
      foreignActorRows: foreignActorReceiptIds.length
    });
  }

  if (active.gitHistoryReceiptIds.length >= RETRO_QUESTION_THRESHOLD) {
    pushMoment("retro-question", active.gitHistoryReceiptIds.length, active.gitHistoryReceiptIds, {
      gitHistoryInspections: active.gitHistoryReceiptIds.length
    });
  }

  const unfinishedTasks = input.dataset.workflowTasks.filter((task) =>
    inScope(task, input.workspaceId, input.projectId) &&
    task.kind === "delegation" &&
    task.assignedActorId === input.actorId &&
    !TERMINAL_DELEGATION_STATUSES.has(task.status)
  );
  if (unfinishedTasks.length > 0 && !active.handoffPackaged) {
    pushMoment(
      "unfinished-handoff",
      unfinishedTasks.length,
      unfinishedTasks.flatMap((task) => task.sourceReceiptIds),
      { unfinishedDelegatedTasks: unfinishedTasks.length }
    );
  }

  return suggestions;
}

function skillMatchSuggestion(
  hint: ContextFrameV1["untrustedEvidence"][number],
  intentTokens: string[],
  options: Required<CoachGeneratorOptions>,
  workspaceId: UUID,
  projectId?: UUID
): CoachSuggestion | undefined {
  // SEC-05A: a passive match is untrusted discovery evidence, not authority to synthesize a
  // directive-bearing Coach card. Package-bound activation will own any future re-enable.
  void hint;
  void intentTokens;
  void options;
  void workspaceId;
  void projectId;
  return undefined;
}

/**
 * Build the ranked, suppression-filtered, EV-gated list of coach suggestions for
 * a workspace/project scope. Deterministic given a fixed `now`.
 */
export function buildCoachSuggestions(input: BuildCoachSuggestionsInput): CoachSuggestion[] {
  const options: Required<CoachGeneratorOptions> = { ...DEFAULTS, ...(input.options ?? {}) };
  if (!options.enabled) return [];
  const now = input.now ?? new Date().toISOString();
  const { dataset, workspaceId, projectId } = input;

  const suggestions: CoachSuggestion[] = [];
  const loadedSlugs = new Set((input.loadedSkillNames ?? []).map(slugifySkillName));
  const receiptSlice = retainedReceiptSlice(dataset, { workspaceId, projectId });
  const inScopeReceipts = receiptSlice.receipts;
  const capabilityCards = input.capabilityCards ?? CAPABILITY_CARDS;
  const coachActorId = input.actorId ?? input.seatId;
  // Harness callers pass no sessionId, so resolve it once from the actor's latest receipt. Both the
  // Tier-2 moments and the fleet-lane check below then read the same session.
  const coachSessionId = input.sessionId ?? latestActorReceiptSessionId(inScopeReceipts, coachActorId);
  // serai-worklog: the orchestrator writes the campaign milestone, so a fleet lane of any role
  // (host-signalled, or a session-linked assigned lane) never gets orchestrator-audience cards.
  const fleetLane = hostSignalsFleetLane(input.laneRole) || actorHasActiveAssignedFleetLane({
    dataset, actorId: coachActorId, sessionId: coachSessionId, workspaceId, projectId
  });
  const cardBySlug = (slug: string): CapabilityCard | undefined =>
    capabilityCards.find((candidate) => candidate.slug === slug);

  for (const hint of input.skillHints ?? []) {
    if (loadedSlugs.has(hint.slug) || loadedSlugs.has(slugifySkillName(hint.name))) continue;
    const suggestion = skillMatchSuggestion(hint, input.intentTokens ?? [], options, workspaceId, projectId);
    if (suggestion) suggestions.push(suggestion);
  }

  // Signal A — repeated workflows worth forging (Skill Forge clusters).
  for (const cluster of dataset.skillForgeClusters.filter((item) => inScope(item, workspaceId, projectId))) {
    const suggestion = forgeSkillSuggestion(cluster, options, cardBySlug, workspaceId, projectId);
    if (suggestion) suggestions.push(suggestion);
  }

  if (options.capabilityTeaching) {
    suggestions.push(...receiptPatternMomentSuggestions({
      dataset,
      inScopeReceipts,
      receiptCoverageComplete: receiptSlice.coverage.complete,
      fleetLane,
      actorId: coachActorId,
      sessionId: coachSessionId,
      options,
      cardBySlug,
      workspaceId,
      projectId
    }));
  }

  if (
    options.capabilityTeaching &&
    receiptSlice.coverage.complete &&
    input.domainUsage &&
    inScopeReceipts.length >= options.minReceiptsForCheckpointNudge
  ) {
    const contextTokens = capabilityCardContextTokens(input);
    if (contextTokens.size > 0) {
      for (const card of capabilityCards) {
        if (fleetLane && card.audience === "orchestrator") continue;
        if (cardHasScopedUsage(card, input.domainUsage, inScopeReceipts)) continue;
        if (!capabilityCardPrereqsPass({ card, dataset, workspaceId, projectId, inScopeReceipts })) continue;
        const matchedTokens = capabilityCardRelevantTokenOverlap(card, contextTokens);
        const suggestion = capabilityUnusedSuggestion(card, matchedTokens, inScopeReceipts.length, options, workspaceId, projectId);
        if (suggestion) suggestions.push(suggestion);
      }
    }
  }

  // Signal B — destructive work with no safety checkpoint in scope.
  const checkpointsInScope = dataset.checkpoints.filter((item) => inScope(item, workspaceId, projectId)).length;
  if (
    receiptSlice.coverage.complete &&
    checkpointsInScope === 0 &&
    inScopeReceipts.length >= options.minReceiptsForCheckpointNudge
  ) {
    const destructiveReceipts = inScopeReceipts.filter(
      (receipt) => receipt.riskLevel === "destructive" && receipt.status !== "blocked"
    );
    const suggestion = checkpointSuggestion(destructiveReceipts, options, cardBySlug, workspaceId, projectId);
    if (suggestion) suggestions.push(suggestion);

    const capabilityTeachingInputsPresent = input.promptTokens !== undefined || input.domainUsage !== undefined;
    if (options.capabilityTeaching && capabilityTeachingInputsPresent && destructiveReceipts.length > 0) {
      const row = capabilityMomentForKind(DESTRUCTIVE_NO_CHECKPOINT_MOMENT);
      const card = row ? cardBySlug(row.cardSlug) : undefined;
      const momentSuggestion = card
        ? capabilityMomentSuggestion({
            momentKind: DESTRUCTIVE_NO_CHECKPOINT_MOMENT,
            card,
            matchStrength: destructiveReceipts.length,
            sourceReceiptIds: destructiveReceipts.map((receipt) => receipt.id),
            options,
            workspaceId,
            projectId,
            metrics: { destructiveReceipts: destructiveReceipts.length }
          })
        : undefined;
      if (momentSuggestion) suggestions.push(momentSuggestion);
    }
  }

  // Anti-join the suppression store: never re-surface a dismissed suggestionKey.
  const suppressed = suppressedSuggestionKeys(dataset, { workspaceId, projectId, seatId: input.seatId, now });

  return suggestions
    .filter((suggestion) => !suppressed.has(suggestion.suggestionKey))
    .sort(
      (left, right) =>
        right.expectedValue - left.expectedValue || left.suggestionKey.localeCompare(right.suggestionKey)
    )
    .slice(0, options.maxSuggestions);
}

/** The single highest-value suggestion for a scope, or undefined. */
export function topCoachSuggestion(input: BuildCoachSuggestionsInput): CoachSuggestion | undefined {
  return buildCoachSuggestions({ ...input, options: { ...(input.options ?? {}), maxSuggestions: 1 } })[0];
}

/** A compact one-line nudge for the CLI Stop-hook closeout. Undefined when nothing surfaces. */
export function coachNudgeLine(input: BuildCoachSuggestionsInput): string | undefined {
  const suggestion = topCoachSuggestion(input);
  if (!suggestion) return undefined;
  return suggestion.howTo.cli
    ? `Coach: ${suggestion.title}. ${suggestion.reason} Run: ${suggestion.howTo.cli}`
    : undefined;
}

export const coachActionForSignal: Record<CoachSignalClass, CoachSuggestionAction> = {
  "skill-forge-cluster": "forge-skill",
  "checkpoint-unused": "create-checkpoint",
  "skill-match": "use-skill",
  "capability-unused": "adopt-capability",
  "capability-moment": "adopt-capability"
};
