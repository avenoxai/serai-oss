import { createHash, randomUUID } from "node:crypto";
import { redactSecretsForEmbedding } from "../encryption.js";
import { createReceipt, sha256, stableJson } from "../receipt.js";
import { resolveSkillActivationPolicy } from "../skill-activation-policy.js";
import {
  assertSkillCloseoutUnavailableCode,
  classifyLegacyCloseoutUnavailable,
  isSkillCloseoutUnavailableCode,
  SKILL_CLOSEOUT_LEGACY_DEPRECATION_NOTE,
  SKILL_CLOSEOUT_UNAVAILABLE_ACTION,
  SKILL_CLOSEOUT_UNAVAILABLE_EXPLANATIONS,
  type SkillCloseoutUnavailableCode
} from "../skill-closeout-enforcement.js";
import { resolveSkillAutonomyMode } from "../skill-promotion-policy.js";
import { defaultSkillForgeEmbeddingProvider, type SkillForgeEmbeddingProvider } from "./embeddings.js";
import { buildSkillForgeDecision, type SkillForgeInput } from "./decision.js";
import { incrementSkillUsage } from "./usage.js";
import { validateSkillCandidatePackage } from "./validation.js";
import { assertNoSkillForgeSecrets, normalizeText } from "./internal.js";
import {
  assertSkillForgeObservationAdmission,
  assertSkillForgeObservationProducerInput
} from "./observation-admission.js";
import type {
  AgentSurface,
  SkillForgeCluster,
  SkillForgeAction,
  SkillForgeDecision,
  SkillForgeEvaluation,
  SkillForgeObservation,
  SkillForgeObservationEventName,
  SkillForgeRecommendation,
  SkillForgeRecommendedAction,
  SkillForgeSignal,
  UUID
} from "../types.js";

function deterministicUuid(seed: string): UUID {
  const hash = sha256(seed);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-${((parseInt(hash[16] ?? "0", 16) & 0x3) | 0x8).toString(16)}${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

function deferredProposedAction(decision: SkillForgeDecision): SkillForgeAction | undefined {
  // A DECLARED no-skill closeout is the caller's verdict on the whole session, so the
  // recommendation must not keep advertising the deferred candidate they just suppressed. Without
  // this the standalone verb and the hook would report `suggestedAction: "create-umbrella-skill"`
  // next to `action: "record-no-skill"`.
  if (decision.evidence.explicitNoSkillCloseout === true) return undefined;
  if (skillCloseoutUnavailableOf(decision)) return undefined;
  const deferred = decision.evidence.deferredNewSkillCandidate;
  if (!deferred || typeof deferred !== "object" || Array.isArray(deferred)) return undefined;
  const proposedAction = (deferred as { proposedAction?: unknown }).proposedAction;
  return typeof proposedAction === "string" ? proposedAction as SkillForgeAction : undefined;
}

function buildSkillForgeRecommendation(input: SkillForgeInput, decision: SkillForgeDecision): SkillForgeRecommendation {
  // The recommendation answers "what should the agent do next", and the answer for an unratable
  // closeout is the same as for a no-skill one: nothing. Reporting `closeout-unavailable` here
  // instead would read as an actionable proposal to every consumer that treats
  // `suggestedAction !== "record-no-skill"` as "the hub wants a skill" (harness Stop/PreCompact,
  // the reflection lane, the below-bar memory salvage). The DECISION carries why.
  const suggestedAction = deferredProposedAction(decision)
    ?? (skillCloseoutUnavailableOf(decision) ? "record-no-skill" : decision.action);
  const topSignals = decision.signals
    .slice()
    .sort((left, right) => {
      const rw = Number.isFinite(right.weight) ? right.weight : 0;
      const lw = Number.isFinite(left.weight) ? left.weight : 0;
      if (rw < lw) return -1;
      if (rw > lw) return 1;
      return left.kind < right.kind ? -1 : left.kind > right.kind ? 1 : 0;
    })
    .slice(0, 5)
    .map((item) => ({ kind: item.kind, weight: item.weight, description: item.description }));
  const sourceReceiptIds = decision.sourceReceiptIds.slice(0, 10);

  return {
    verdict: null,
    revision: 0,
    tier: input.allowNewSkillCandidate === false ? "live-observation" : "cluster-backed",
    suggestedAction,
    confidence: decision.confidence,
    candidateName: decision.candidateName,
    description: decision.description,
    triggerReason: decision.triggerReason,
    evidence: {
      observationCount: Math.max(input.observations?.length ?? 0, decision.signals.length ? 1 : 0),
      sessionCount: input.sessionId ? 1 : 0,
      actorIds: [input.actorId],
      signals: topSignals,
      sourceReceiptIds
    },
    dedup: decision.dedup
      ? {
          ...decision.dedup,
          embeddingProvider: decision.dedup.embeddingProvider ?? "skill-forge-lexical",
          embeddingInputVersion: decision.dedup.embeddingInputVersion ?? "skill-forge-lexical-token-v1"
        }
      : undefined,
    // autoskill-0912 W3-A (DESIGN §13 N22) — this literal is COPIED into every cluster's
    // `metadata.howTo` and forwarded to reflection lanes, so a stale verb here propagates into
    // durable rows. It advertised `hub_propose_skill` / `hub_record_skill_contribution` /
    // `hub_get_skill(...)`: MCP-era spellings that no longer describe the shortest real path.
    // The shipped path is the W2-A save verb, which updates an existing slug in place as the next
    // revision and takes the body on stdin. Cluster rows re-materialize on the next aggregation
    // pass, so no backfill is needed.
    howTo: {
      ifSimilar: "hub skill save <slug> --contentFile -  (existing slug updates in place as the next revision)",
      ifNew: "hub skill save <new-slug> --contentFile -  (frontmatter supplies name/description/trigger)",
      readFirst: "hub skill get <slug>",
      tool: "hub_skill_save",
      noSkill: "hub skill forge --noSkillReason \"<why>\"",
      requiredFields: ["name", "description", "triggerReason", "sourceReceiptIds", "draftContent"],
      validationRules: "kebab-case name <=64; body <=100000; support files under references|templates|scripts|assets; no path traversal; <=1MiB/file; secret scan",
      slug: ".agents/skills/<slug>",
      scope: "omit projectId for global, include it for project-scoped"
    },
    noSkillReason: decision.noSkillReason
  };
}

function recommendationActionForContext(action: SkillForgeAction): SkillForgeRecommendedAction {
  switch (action) {
    case "update-loaded-skill":
    case "update-existing-skill":
    case "add-support-file":
      return "update-existing-skill";
    case "create-umbrella-skill":
      return "create-umbrella-skill";
    case "record-no-skill":
    case "closeout-unavailable":
      return "record-no-skill";
  }
}

export function materializeSkillForgeRecommendationCluster(evaluation: SkillForgeEvaluation): SkillForgeCluster | undefined {
  const recommendation = evaluation.recommendation;
  if (!recommendation) return undefined;
  const workflowFingerprint = sha256({
    kind: "skill-forge-recommendation",
    workspaceId: evaluation.workspaceId,
    projectId: evaluation.projectId,
    actorId: evaluation.actorId,
    surface: evaluation.surface,
    task: evaluation.task,
    suggestedAction: recommendation.suggestedAction,
    candidateName: recommendation.candidateName,
    sourceReceiptIds: recommendation.evidence.sourceReceiptIds,
    dedupSkillId: recommendation.dedup?.skillId
  });
  return {
    id: deterministicUuid(`skill-forge-recommendation:${evaluation.workspaceId}:${evaluation.projectId ?? "global"}:${workflowFingerprint}`),
    revision: recommendation.revision ?? 0,
    workspaceId: evaluation.workspaceId,
    projectId: evaluation.projectId,
    scope: evaluation.projectId ? "project" : "global",
    workflowFingerprint,
    observationIds: [],
    observationCount: recommendation.evidence.observationCount,
    sessionCount: recommendation.evidence.sessionCount,
    actorIds: recommendation.evidence.actorIds,
    signalKinds: recommendation.evidence.signals.map((signal) => signal.kind),
    recommendedAction: recommendationActionForContext(recommendation.suggestedAction),
    recommendedSkillId: recommendation.dedup?.skillId,
    confidence: recommendation.confidence,
    createdAt: evaluation.generatedAt,
    updatedAt: evaluation.generatedAt,
    metadata: {
      kind: "skill-forge-recommendation",
      verdict: recommendation.verdict,
      revision: recommendation.revision ?? 0,
      tier: recommendation.tier,
      suggestedAction: recommendation.suggestedAction,
      candidateName: recommendation.candidateName,
      description: recommendation.description,
      triggerReason: recommendation.triggerReason,
      sourceReceiptIds: recommendation.evidence.sourceReceiptIds,
      signals: recommendation.evidence.signals,
      dedup: recommendation.dedup,
      howTo: recommendation.howTo,
      noSkillReason: recommendation.noSkillReason
    }
  };
}

function skillForgeCloseoutReceiptMetadata(input: SkillForgeInput, decision: SkillForgeDecision, recommendation: SkillForgeRecommendation) {
  const closeoutUnavailable = skillCloseoutUnavailableOf(decision);
  return {
    skillForgeCloseout: {
      action: decision.action,
      ...(closeoutUnavailable ? { closeoutUnavailable } : {}),
      shouldCreateCandidate: decision.shouldCreateCandidate,
      targetSkillId: decision.targetSkillId,
      targetSkillName: decision.targetSkillName,
      candidateName: decision.candidateName,
      noSkillReason: decision.noSkillReason,
      recommendation: {
        tier: recommendation.tier,
        suggestedAction: recommendation.suggestedAction,
        confidence: recommendation.confidence,
        candidateName: recommendation.candidateName,
        noSkillReason: recommendation.noSkillReason
      }
    },
    // Top-level mirror of a DECLARED closeout so a receipt reader does not have to reach into the
    // closeout envelope to see that the reason was the caller's, not the evaluator's. An UNRATABLE
    // closeout mirrors its code instead and never a `noSkillReason` — every adoption/ledger reader
    // that counts explicit no-skill verdicts keys on that field, and this closeout is not one.
    ...(closeoutUnavailable
      ? { explicitNoSkillCloseout: true, closeoutUnavailable }
      : decision.evidence.explicitNoSkillCloseout === true
        ? { noSkillReason: decision.noSkillReason, explicitNoSkillCloseout: true }
        : {}),
    ...(input.usedCitationIds?.length ? { usedCitationIds: input.usedCitationIds } : {})
  };
}

/**
 * A closeout that could not be RATED, as recorded on the decision. skr-p0-0905 SKR-2.
 *
 * `legacy` marks the bridge path: the caller sent the deprecated `--noSkillReason` boilerplate and
 * the hub reclassified it, so the envelope carries a one-line deprecation note.
 */
export interface SkillCloseoutUnavailableRecord {
  reasonCode: SkillCloseoutUnavailableCode;
  explanation: string;
  legacy?: true;
  legacyNoSkillReason?: string;
  deprecationNote?: string;
}

/**
 * Resolve the unavailable closeout, if any. An explicit code always outranks a declared reason;
 * otherwise the legacy sessionless sentence is reclassified so in-flight fleets (which still carry
 * the old brief) stop writing no-skill verdicts from the day this lands.
 */
export function resolveSkillCloseoutUnavailable(
  input: Pick<SkillForgeInput, "declaredCloseoutUnavailable" | "declaredNoSkillReason">
): SkillCloseoutUnavailableRecord | undefined {
  const declaredCode = input.declaredCloseoutUnavailable?.trim();
  if (declaredCode) {
    const reasonCode = assertSkillCloseoutUnavailableCode(declaredCode);
    return { reasonCode, explanation: SKILL_CLOSEOUT_UNAVAILABLE_EXPLANATIONS[reasonCode] };
  }
  const declaredReason = declaredNoSkillReasonOf(input);
  const reasonCode = classifyLegacyCloseoutUnavailable(declaredReason);
  if (!reasonCode || !declaredReason) return undefined;
  return {
    reasonCode,
    explanation: SKILL_CLOSEOUT_UNAVAILABLE_EXPLANATIONS[reasonCode],
    legacy: true,
    legacyNoSkillReason: declaredReason,
    deprecationNote: SKILL_CLOSEOUT_LEGACY_DEPRECATION_NOTE
  };
}

/** Read a recorded unavailable closeout back off a decision's evidence. */
export function skillCloseoutUnavailableOf(
  decision: Pick<SkillForgeDecision, "evidence">
): SkillCloseoutUnavailableRecord | undefined {
  const raw = decision.evidence?.closeoutUnavailable;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (!isSkillCloseoutUnavailableCode(record.reasonCode)) return undefined;
  return {
    reasonCode: record.reasonCode,
    explanation: typeof record.explanation === "string"
      ? record.explanation
      : SKILL_CLOSEOUT_UNAVAILABLE_EXPLANATIONS[record.reasonCode],
    ...(record.legacy === true ? { legacy: true as const } : {}),
    ...(typeof record.legacyNoSkillReason === "string" ? { legacyNoSkillReason: record.legacyNoSkillReason } : {}),
    ...(typeof record.deprecationNote === "string" ? { deprecationNote: record.deprecationNote } : {})
  };
}

/**
 * Record a closeout the lane could not rate.
 *
 * Shaped like {@link applyDeclaredNoSkillCloseout} with one deliberate difference: `action` becomes
 * `closeout-unavailable` and `noSkillReason` stays UNDEFINED. Those two facts are load-bearing —
 * `createSkillForgeEvaluationActionEvent` only writes a `forge_action_events` row for
 * `record-no-skill`, and every adoption/receipt reader that counts explicit no-skill verdicts keys
 * on a non-empty `noSkillReason`. What the evaluator WOULD have decided is preserved under
 * `closeoutUnavailable.originalAction` so the audit trail can still answer "what would the hub have
 * done?".
 */
function applyCloseoutUnavailable(
  decision: SkillForgeDecision,
  unavailable: SkillCloseoutUnavailableRecord
): SkillForgeDecision {
  return {
    ...decision,
    shouldCreateCandidate: false,
    action: SKILL_CLOSEOUT_UNAVAILABLE_ACTION,
    targetSkillId: undefined,
    targetSkillName: undefined,
    candidateName: undefined,
    description: undefined,
    triggerReason: undefined,
    rationale: `Skill closeout unavailable (${unavailable.reasonCode}): ${unavailable.explanation}`,
    supportFiles: [],
    draftScaffold: undefined,
    noSkillReason: undefined,
    evidence: {
      ...decision.evidence,
      // An explicit closeout boundary either way: the caller closed the session, so opportunistic
      // global aggregation and recommendation clusters stay suppressed exactly as they are for a
      // declared no-skill closeout (persistHookEvaluationOnHostStore reads this flag).
      explicitNoSkillCloseout: true,
      closeoutUnavailable: {
        ...unavailable,
        originalAction: decision.action,
        candidateName: decision.candidateName
      }
    }
  };
}

/** The caller's own words, or nothing — whitespace is not a declaration. */
export function declaredNoSkillReasonOf(input: Pick<SkillForgeInput, "declaredNoSkillReason">): string | undefined {
  const declared = input.declaredNoSkillReason?.trim();
  return declared?.length ? declared : undefined;
}

/**
 * Record the caller's DECLARED no-skill closeout verbatim.
 *
 * hub-tool-issue 47584369 (live, 2026-08-15): a fleet lane closed out with
 * `hub hook-stop --noSkillReason "<reason>"`, and the recorded closeout carried the evaluator's
 * generic "No repeatable workflow … was detected." instead — the lane's reason was swallowed on the
 * way in. The agent owns this judgement; the hub records it. Everything else about the decision
 * (signals, dedup, source receipts, evidence) is preserved so the audit trail stays intact.
 */
function applyDeclaredNoSkillCloseout(decision: SkillForgeDecision, reason: string): SkillForgeDecision {
  return {
    ...decision,
    shouldCreateCandidate: false,
    action: "record-no-skill",
    targetSkillId: undefined,
    targetSkillName: undefined,
    candidateName: undefined,
    description: undefined,
    triggerReason: undefined,
    rationale: `Explicit no-skill closeout: ${reason}`,
    supportFiles: [],
    draftScaffold: undefined,
    noSkillReason: reason,
    evidence: {
      ...decision.evidence,
      noSkillReason: reason,
      explicitNoSkillCloseout: true,
      // What the declaration SUPPRESSED, mirroring skillForgeValidationBlock.originalAction three
      // blocks below: without it a caller who declares "no skill" on a session that genuinely
      // earned a candidate leaves the signals in evidence but not the verdict they overrode, and
      // the audit trail can no longer answer "what would the hub have done?".
      declaredNoSkillCloseout: {
        originalAction: decision.action,
        candidateName: decision.candidateName
      }
    }
  };
}

/**
 * CD-32: the receipt idempotency key of a replayable closeout. It names the closeout, so a replay
 * is one Forge receipt while no other closeout collapses onto it:
 * - a hook closeout (Stop/PreCompact) keys on its closeout event id: another turn, another
 *   session or another sessionless lane is another event, and so another receipt;
 * - a direct forge call with no closeout event keys on its real session;
 * - with neither, nothing identifies a retry, so the key takes a per-call component rather than
 *   letting every sessionless caller share one key and dedupe onto a stale receipt.
 * - an evaluator-derived hook closeout is keyed only when the host supplied a stable event id
 *   (`closeoutEventHostStable`); an id minted per evaluation and direct evaluator calls stay unkeyed.
 *
 * The receipt id is derived from the key too. A retry of one closeout therefore re-derives the id
 * of the receipt its first attempt stored, so every row the retry re-derives cites the same
 * receipt, and a retry can recognise its own stored receipt by id — even where the store cannot
 * see the first attempt's other rows, nothing it writes cites a receipt that never persists.
 */
function closeoutReceiptIdempotency(input: SkillForgeInput): { idempotencyKey?: string; id?: UUID } {
  const declared = Boolean(input.declaredNoSkillReason || input.declaredCloseoutUnavailable);
  // A host-stable event identifies an evaluator-derived closeout just as strongly as a declared
  // verdict. This matters when a non-atomic host dies after appending audit rows but before its
  // hook-event completion marker: the retry must find and finish that same closeout, not mint a
  // second receipt and a second set of rows. An id the evaluator minted for this one call names
  // no earlier attempt, so those closeouts and direct evaluator calls remain unkeyed.
  if (!declared && !(input.closeoutEventId && input.closeoutEventHostStable)) return {};
  const closeoutIdentity = input.closeoutEventId
    ? { closeoutEventId: input.closeoutEventId }
    : input.sessionId
      ? {}
      : { perCall: randomUUID() };
  const keyKind = declared ? "skill-forge-verdict" : "skill-forge-closeout";
  const idempotencyKey = `${keyKind}:${sha256({
    workspaceId: input.workspaceId,
    projectId: input.projectId ?? null,
    actorId: input.actorId,
    sessionId: input.sessionId ?? null,
    ...closeoutIdentity,
    reason: input.declaredNoSkillReason ?? null,
    unavailable: input.declaredCloseoutUnavailable ?? null
  })}`;
  const receiptSeed = declared ? "skill-forge-verdict-receipt" : "skill-forge-closeout-receipt";
  return { idempotencyKey, id: deterministicUuid(`${receiptSeed}:${idempotencyKey}`) };
}

/**
 * CD-32: the id `evaluateSkillForge` gives the receipt of this declared closeout verdict when a
 * retry can name it — the closeout is identified by its event or its real session. Undefined for an
 * evaluator-derived closeout (unkeyed) and for a per-call key, which no retry can reproduce. Pure:
 * a host reads it BEFORE evaluating, to find the receipt an earlier attempt of the same closeout
 * already stored.
 */
export function replayableDeclaredVerdictReceiptId(
  input: Pick<
    SkillForgeInput,
    "workspaceId" | "projectId" | "actorId" | "sessionId" | "closeoutEventId" | "declaredNoSkillReason" | "declaredCloseoutUnavailable"
  >
): UUID | undefined {
  if (!input.closeoutEventId && !input.sessionId) return undefined;
  if (!input.declaredNoSkillReason && !input.declaredCloseoutUnavailable) return undefined;
  return closeoutReceiptIdempotency(input as SkillForgeInput).id;
}

/** Receipt identity for any hook closeout whose event id is stable across retries. */
export function replayableCloseoutReceiptId(
  input: Pick<
    SkillForgeInput,
    "workspaceId" | "projectId" | "actorId" | "sessionId" | "closeoutEventId" | "declaredNoSkillReason" | "declaredCloseoutUnavailable"
  >
): UUID | undefined {
  if (!input.closeoutEventId) return undefined;
  return closeoutReceiptIdempotency({ ...input, closeoutEventHostStable: true } as SkillForgeInput).id;
}

export function evaluateSkillForge(input: SkillForgeInput): SkillForgeEvaluation {
  const decision = buildSkillForgeDecision(input);
  if (input.loadedSkillNames?.length) {
    incrementSkillUsage({
      dataset: input.dataset,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      skillNames: input.loadedSkillNames,
      counter: "use"
    });
  }
  const validation = decision.candidateName
    ? validateSkillCandidatePackage({
        name: decision.candidateName,
        description: decision.description,
        triggerReason: decision.triggerReason,
        evidence: decision.evidence,
        draftContent: stableJson({
          evidence: decision.evidence,
          signals: decision.signals,
          supportFiles: decision.supportFiles
        }),
        supportFiles: decision.supportFiles
      })
    : undefined;
  const validationBlocked = decision.shouldCreateCandidate && validation?.valid === false;
  const validationErrors = validation?.errors ?? [];
  const evaluatedDecision: SkillForgeDecision = validationBlocked
    ? {
        ...decision,
        shouldCreateCandidate: false,
        action: "record-no-skill",
        rationale: "Skill recommendation validation failed; Serai blocked unsafe recommendation content before it reached a write path.",
        noSkillReason: `Skill recommendation validation failed: ${validationErrors.join("; ")}`,
        evidence: {
          ...decision.evidence,
          skillForgeValidationBlock: {
            originalAction: decision.action,
            validation
          }
        }
      }
    : decision;
  // A declared reason is applied LAST so it also wins over the validation-block reason, while that
  // block's evidence (and the blocked receipt status below) is preserved underneath it.
  // "Could not rate" outranks "no skill": a sessionless lane never formed a verdict to record.
  const closeoutUnavailable = resolveSkillCloseoutUnavailable(input);
  const declaredNoSkillReason = closeoutUnavailable ? undefined : declaredNoSkillReasonOf(input);
  const effectiveDecision: SkillForgeDecision = closeoutUnavailable
    ? applyCloseoutUnavailable(evaluatedDecision, closeoutUnavailable)
    : declaredNoSkillReason
      ? applyDeclaredNoSkillCloseout(evaluatedDecision, declaredNoSkillReason)
      : evaluatedDecision;
  if (
    effectiveDecision.targetSkillId &&
    (effectiveDecision.action === "update-loaded-skill" || effectiveDecision.action === "update-existing-skill" || effectiveDecision.action === "add-support-file")
  ) {
    incrementSkillUsage({
      dataset: input.dataset,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      skillIds: [effectiveDecision.targetSkillId],
      counter: "patch"
    });
  }
  const recommendation = buildSkillForgeRecommendation(input, effectiveDecision);
  const closeoutMetadata = skillForgeCloseoutReceiptMetadata(input, effectiveDecision, recommendation);
  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    sessionId: input.sessionId,
    toolName: "hub_evaluate_skill_forge",
    ...closeoutReceiptIdempotency(input),
    riskLevel: "read",
    status: validationBlocked ? "blocked" : "executed",
    outputHash: sha256({ decision: effectiveDecision, recommendation }),
    metadata: validationBlocked
      ? {
          ...closeoutMetadata,
          validationBlocked: true,
          originalAction: decision.action,
          validationErrors
        }
      : closeoutMetadata,
    input: {
      surface: input.surface,
      task: input.task,
      sessionId: input.sessionId,
      sourceReceiptIds: input.sourceReceiptIds,
      loadedSkillNames: input.loadedSkillNames,
      usedCitationIds: input.usedCitationIds
    }
  });
  const activationPolicy = resolveSkillActivationPolicy(input.dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface
  });
  const autonomyMode = resolveSkillAutonomyMode(input.dataset, input.workspaceId);

  return {
    generatedAt: new Date().toISOString(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    task: input.task,
    policy: {
      preferLoadedSkillUpdate: true,
      preferUmbrellaSkill: true,
      activationMode: activationPolicy.mode,
      agentAutonomousActivation: autonomyMode === "auto_bounded",
      humanApprovalRequired: autonomyMode !== "auto_bounded",
      hubGeneratesSkillBody: false,
      connectedAgentDraftRequired: true,
      embeddingOnlyDedup: true,
      secretsAllowed: false,
      receiptsRequired: true,
      noSkillReasonRequired: true
    },
    decision: effectiveDecision,
    recommendation,
    receipt
  };
}

export function createSkillForgeObservation(input: {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  sessionId?: UUID;
  surface: AgentSurface;
  eventName: SkillForgeObservationEventName;
  task?: string;
  toolName?: string;
  summary?: string;
  signalKinds?: SkillForgeSignal["kind"][];
  sourceReceiptIds?: UUID[];
  correction?: string;
  embeddingProvider?: SkillForgeEmbeddingProvider;
  metadata?: Record<string, unknown>;
}): SkillForgeObservation {
  const summary = input.summary ?? [input.eventName, input.toolName, input.task].filter(Boolean).join(" · ");
  assertSkillForgeObservationProducerInput({
    sessionId: input.sessionId,
    summary,
    metadata: input.metadata,
    sourceReceiptIds: input.sourceReceiptIds,
    signalKinds: input.signalKinds
  });
  assertNoSkillForgeSecrets("observation", [
    input.task,
    input.toolName,
    summary,
    input.correction,
    input.metadata ? stableJson(input.metadata) : undefined
  ].filter(Boolean).join("\n"));
  const workflowFingerprint = sha256({
    surface: input.surface,
    task: normalizeText(input.task ?? ""),
    toolName: input.toolName ? normalizeText(input.toolName) : undefined,
    summary: normalizeText(summary)
  });
  const correctionHash = input.correction ? sha256(normalizeText(input.correction)) : undefined;
  const provider = input.embeddingProvider ?? defaultSkillForgeEmbeddingProvider;
  const mintInput = redactSecretsForEmbedding(
    [input.task, input.toolName, summary, input.correction].filter(Boolean).join(" ")
  ).text;
  const embedding = provider.embedText(mintInput);
  const id = randomUUID();
  const observation: SkillForgeObservation = {
    id,
    sourceObservationId: id,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope: input.projectId ? "project" : "global",
    actorId: input.actorId,
    sessionId: input.sessionId,
    surface: input.surface,
    eventName: input.eventName,
    workflowFingerprint,
    correctionHash,
    summary,
    signalKinds: input.signalKinds ?? [],
    sourceReceiptIds: input.sourceReceiptIds ?? [],
    embedding,
    embeddingProvenance: {
      provider: provider.name ?? "unknown",
      model: provider.model ?? "unknown",
      inputVersion: provider.inputVersion ?? "unknown",
      // The returned vector is the durable truth even if a provider's declaration is stale.
      dims: embedding.length
    },
    mintInputHash: createHash("sha256").update(mintInput).digest("hex"),
    createdAt: new Date().toISOString(),
    metadata: input.metadata
  };
  assertSkillForgeObservationAdmission(observation);
  return observation;
}
