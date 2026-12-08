import { randomUUID } from "node:crypto";
import { resolveActorAccess } from "../../access.js";
import {
  appendAddSkillRefusalReceipt,
  heldAddSkillSlugRefusal,
  reservedAddSkillSlugRefusal,
  stripHubComputedSkillEvidence
} from "../../graph-mutations/handlers-intake.js";
import { persistSkillForgeEvaluationOnHostStore } from "../../host-integration.js";
import { createReceipt, sha256 } from "../../receipt.js";
import { computeCanonicalKey } from "../../sharing/contribution.js";
import { agentSkillClearsPreSimilarityGates, agentSkillProposalEmbeddingText } from "../../self-service.js";
import {
  aggregateSkillForgeObservations,
  emitCrossActorClusterRecommendationsOnStore
} from "../../skill-forge-aggregation.js";
import {
  advanceRecommendationRevisionCas,
  recommendationAdvanceNotice,
  type RecommendationAdvanceNotice,
  applySkillForgeFeedback,
  evaluateSkillForge,
  prepareSkillForgeEmbeddings,
  resolveSkillForgeTuning,
  skillForgeDecisionQueryText,
  skillForgeFeedbackVerdictForDismissalReason
} from "../../skill-forge.js";
import {
  projectSkillEvidenceReportForViewer,
  projectSkillImprovementsForViewer,
  resolveSkillEvidenceViewer
} from "../../skill-evidence-projection.js";
import { resolveSkillImprovementOnStore, type ResolveSkillImprovementInput } from "../../skill-gardener.js";
import { saveSkillBody } from "../../skill-save.js";
import { applySkillSyncPlan, planSkillSync } from "../../skill-sync.js";
import { approveSkillCandidate, exportSkill } from "../../skills.js";
import type { AgentSurface } from "../../types.js";
import type { ToolExecutionInput } from "../../tool-executors.js";
import {
  agentSurfaceField,
  booleanField,
  numberField,
  optionalRecordField,
  recordArrayField,
  requireStringField,
  requiredEnumField,
  stringArrayField,
  stringField
} from "../field-parsers.js";
import {
  cachePreparedSkillEmbeddings,
  checkSkillRecommendation,
  dedupDecisionField,
  getNativeStore,
  skillForgeFeedbackVerdictField,
  skillSignalKindField,
  skillsForForgeDedup
} from "../native-context.js";

async function executeAddSkillMutation(
  input: ToolExecutionInput,
  toolInput: Record<string, unknown>,
  options: { proposal: boolean }
): Promise<unknown> {
  const store = getNativeStore(input);
  const snapshot = store.snapshot();
  const revision = options.proposal ? checkSkillRecommendation({ ...input, dataset: snapshot }, toolInput) : { status: "ok" as const };
  if (revision.status === "stale_recommendation") return revision;
  const rawEvidence = optionalRecordField(toolInput, "evidence");
  // Resolve the same legacy body carrier `addAgentSkill` stores BEFORE choosing the
  // insert/save path, for BOTH executor names. An explicit empty draft wins over the
  // evidence fallback. `hub.add_skill` used to skip this: `addAgentSkill` then adopted
  // `evidence.draftContent` (or the top-level draft) as the body behind package validation
  // only — no trust gate, no reserved-slug or slug-identity gate, no hub-computed evidence.
  const carriedDraft = typeof toolInput.draftContent === "string"
    ? toolInput.draftContent
    : typeof toolInput.body === "string"
      ? toolInput.body
      : typeof rawEvidence?.draftContent === "string" ? rawEvidence.draftContent : undefined;
  // W6-NAS-1. A blank or whitespace-only draft is NO draft, exactly as the `add_skill` graph
  // mutation reads it (`handleAddSkill`): the row is stored without a draft instead of keeping
  // the whitespace, and the dedup query is the one a call with no draft sends. The carrier
  // precedence above is unchanged, so an explicit blank still overrides the evidence copy.
  const draftContent = carriedDraft?.trim() ? carriedDraft : undefined;
  const bodyless = draftContent === undefined;
  // Every hub-computed evidence key (`draftContent`, `generatedBy`, `contentSha`, `bodyless`,
  // `trust`, `latestAgentSave`) is dropped from the caller's copy, body or no body, through the one
  // helper the `add_skill` graph mutation and `saveSkillBody` use. A bodyless call reaches the
  // plain `addAgentSkill` insert, so this is its only strip; it also discards the legacy
  // `evidence.draftContent` text an explicit blank draft overrode, which used to stay on the row
  // unscanned. A body-carrying call is stripped again inside `saveSkillBody` (the rule lives
  // there for every caller); doing it here as well keeps the dropped text out of the dedup query
  // below, which is built before the save runs. The BODY was already resolved from the raw record
  // above, so the legacy `evidence.draftContent` carrier still works.
  const callerEvidence = stripHubComputedSkillEvidence(rawEvidence);
  // `bodyless` is hub-computed on both paths; `hub.add_skill` keeps its `surface` default.
  const evidence = options.proposal
    ? { ...callerEvidence, bodyless }
    : { surface: "mcp", ...callerEvidence, bodyless };
  const name = requireStringField(toolInput, "name", input.tool.name);
  const description = requireStringField(toolInput, "description", input.tool.name);
  const triggerReason = requireStringField(toolInput, "triggerReason", input.tool.name);
  const surface = stringField(toolInput, "surface") as AgentSurface | undefined;
  // D5: thread the session so a same-session hub_get_skill read always satisfies the forced-read gate.
  const sessionId = stringField(toolInput, "sessionId") ?? input.sessionId;
  const recommendationId = stringField(toolInput, "recommendationId");
  const expectedRevision = numberField(toolInput, "expectedRevision");
  const skills = skillsForForgeDedup(snapshot, input.workspaceId, input.projectId, true);
  const queryText = agentSkillProposalEmbeddingText({
    name,
    description,
    triggerReason,
    draftContent,
    surface,
    // The computed bodyless marker is audit state, not new semantic query content.
    // Preserve the pre-existing query evidence so stamping it cannot move dedup thresholds.
    // The query uses the stripped copy too, on both paths: the dropped keys (above all an
    // `evidence.draftContent` text beside the body, which no gate has scanned) must not reach the
    // embedding provider either. A caller that sent none of them gets the identical query.
    evidence: options.proposal ? callerEvidence : { surface: "mcp", ...callerEvidence }
  });
  // TIDY-0923-GPF-W1-C4: the embedding text carries the draft body, so embeddings are prepared
  // lazily and only for a request that has cleared the gate deciding whether the body may be
  // written. A refused or unscanned body must never reach the embedding provider.
  const prepareEmbeddings = async () => {
    const prepared = await prepareSkillForgeEmbeddings({ queryText, skills });
    cachePreparedSkillEmbeddings(store, skills, prepared);
    return {
      preparedQueryEmbedding: prepared.queryEmbedding,
      preparedSkillEmbeddings: prepared.skillEmbeddings,
      preparedEmbeddingsLowConfidence: prepared.lowConfidence
    };
  };

  // autoskill-0912 W2-INT: ONE body-write path. `hub.skill_save` resolves to this executor
  // (SKILL_NATIVE_EXECUTOR_ALIASES keeps the live `hub.propose_skill` catalog row, so the
  // executor name cannot distinguish the two), which leaves the BODY as the honest
  // discriminator the design already names: a save carries authored bytes, a proposal does
  // not. A body-carrying call therefore runs the same composition `hub skill save` runs —
  // secret scan, trust gate, package validation, actor-access gate on update, stamped
  // revision — instead of the body-blind `addAgentSkill` insert. A body-LESS call keeps
  // the candidate proposal path. `hub.add_skill` (proposal: false) takes the SAME branch for
  // a body in any carrier: the executor name never decides whether authored bytes are gated.
  // Only the recommendation ceremony below stays proposal-only, as it always was.
  const body = draftContent;
  if (body !== undefined && body.trim().length > 0) {
    const saved = await saveSkillBody({
      store,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      surface,
      // The governed catalog row carries `name`, not `slug` (a `slug` key is dropped by
      // normalizeGovernedMcpToolInput), so the name IS the slug carrier on this route.
      slug: stringField(toolInput, "slug") ?? name,
      body,
      name,
      description,
      triggerReason,
      sourceReceiptIds: stringArrayField(toolInput, "sourceReceiptIds"),
      sessionId,
      // NO install callback: an MCP client has no filesystem root here, and a ledger row for a
      // file that was never written is exactly the drift the reconciler would later act on.
      evidence,
      acknowledgedSimilarSkillIds: stringArrayField(toolInput, "acknowledgedSimilarSkillIds"),
      dedupDecision: dedupDecisionField(toolInput),
      recommendationId,
      expectedRevision,
      prepareEmbeddings
    });
    // Only a save that actually landed names a candidate. A refusal or a blocked update
    // resolves a skillId it did NOT write, and reporting that row as `candidate` would read
    // as a successful write.
    const stored = saved.saved && saved.skillId
      ? store.snapshot().skills.filter((skill) => skill.id === saved.skillId).at(-1)
      : undefined;
    const declined = saved.saved ? undefined : saved.selfService;
    // The body write above is not undone when the recommendation moved underneath it, so a lost
    // compare-and-set is reported BESIDE the save's own answer, never instead of it.
    let recommendationAdvance: RecommendationAdvanceNotice | undefined;
    if (options.proposal && (stored || declined?.status === "abandoned")) {
      const advanced = await advanceRecommendationRevisionCas(store, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        recommendationId,
        expectedRevision,
        action: stored ? "hub_propose_skill" : "hub_abandon_skill_proposal",
        targetId: stored?.id ?? declined?.similar?.[0]?.skillId,
        sessionId,
        reason: saved.reason ?? declined?.reason
      });
      recommendationAdvance = recommendationAdvanceNotice(advanced);
    }
    // A DECLINED create is UNWRAPPED: the dedup ceremony fields (`status`, `choices`,
    // `forgeActionEvent`) go back to the exact top-level position the pre-rewire caller read them
    // from, and the nested copy is dropped so `similar[].body` does not travel twice.
    // A SUCCESSFUL create keeps the NESTED copy instead: unwrapping it would overwrite the save's
    // own `decision`/`status`/`receipt`. A newly authored candidate has no promotion-source
    // evidence here and does not auto-activate; the nested result retains its lifecycle reason.
    const { selfService, ...summary } = saved;
    return {
      ...summary,
      ...(declined ?? {}),
      ...(declined || !selfService ? {} : { selfService }),
      // `hub.add_skill` answered a refused body with `decision: "block"` plus a `reason`; it
      // still does. The typed `error` (code, findings) rides along as the new detail.
      ...(!options.proposal && saved.decision === "refused"
        ? { decision: "block", reason: saved.error?.message }
        : {}),
      candidate: stored,
      skill: stored ? exportSkill(stored) : undefined,
      ...(recommendationAdvance ? { recommendationAdvance } : {})
    };
  }

  // The reserved-slug rung `saveSkillBody` and the graph mutation run: a bodyless row must not
  // claim a `hub skill` sub-verb's slug either. Same condition as the graph path — a seat without
  // `write` is answered by `addAgentSkill` itself — and the same single blocked receipt. Nothing
  // is embedded and the recommendation ceremony does not advance for a refusal.
  const reserved = resolveActorAccess(snapshot, input.workspaceId, input.actorId).permissions.includes("write")
    // The shared rung also refuses a name that only DISPLAYS as a reserved sub-verb
    // (`sa<ZWSP>ve`, which slugs to `sa-ve`): the rule `saveSkillBody`, `mergeSkills` and skill
    // sync apply.
    ? reservedAddSkillSlugRefusal(name)
    : undefined;
  if (reserved) {
    return {
      decision: "block",
      reason: reserved.reason,
      receipt: appendAddSkillRefusalReceipt(store, input, { name, ...reserved }),
      candidate: undefined,
      skill: undefined
    };
  }

  // `addAgentSkill` is synchronous, so its two pre-similarity refusals (write seat, package
  // validation) are asked first: a request they refuse never reads embeddings, so none are made.
  // An explicit blank draft was normalised to no draft above, and the evidence copy it overrode
  // is already gone from `evidence`, so `addAgentSkill` finds no draft in either place.
  const sourceReceiptIds = stringArrayField(toolInput, "sourceReceiptIds");
  // The id strings are part of the pre-similarity question (rev-skill A-7): a request
  // `addAgentSkill` will refuse for a secret-shaped or malformed `sourceReceiptIds` / `sessionId`
  // never reads embeddings, so none are made.
  const prepared = agentSkillClearsPreSimilarityGates({
    dataset: snapshot,
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    name,
    description,
    triggerReason,
    evidence,
    draftContent,
    sourceReceiptIds,
    sessionId
  })
    ? await prepareEmbeddings()
    : {};
  let result: ReturnType<typeof store.addAgentSkill>;
  try {
    result = store.addAgentSkill({
      dataset: snapshot,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      surface,
      name,
      description,
      triggerReason,
      sourceReceiptIds,
      draftContent,
      sessionId,
      acknowledgedSimilarSkillIds: stringArrayField(toolInput, "acknowledgedSimilarSkillIds"),
      dedupDecision: dedupDecisionField(toolInput),
      recommendationId,
      expectedRevision,
      ...prepared,
      evidence
    });
  } catch (error) {
    // rev-skill A-9: a slug a live candidate already holds, with text the dedup handshake does not
    // catch, reaches the store's canonical-key guard, whose sentence names both candidate ids.
    // Nothing was written (the guard precedes the row and the receipt). Answer the typed
    // `slug_taken` refusal the graph and CLI doors give, with the one blocked receipt; any other
    // error propagates, and the recommendation ceremony does not advance.
    const held = heldAddSkillSlugRefusal(error, name);
    if (!held) throw error;
    return {
      decision: "block",
      reason: held.reason,
      error: { code: held.code, message: held.reason },
      receipt: appendAddSkillRefusalReceipt(store, input, { name, ...held }),
      candidate: undefined,
      skill: undefined
    };
  }
  const candidate = result.resource;
  // The proposal row (or its abandon decision) is already written and is not undone, so a
  // recommendation that moved meanwhile is reported BESIDE that answer, as the save path does.
  let recommendationAdvance: RecommendationAdvanceNotice | undefined;
  if (options.proposal && (candidate || result.status === "abandoned")) {
    recommendationAdvance = recommendationAdvanceNotice(await advanceRecommendationRevisionCas(store, {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      recommendationId,
      expectedRevision,
      action: candidate ? "hub_propose_skill" : "hub_abandon_skill_proposal",
      targetId: candidate?.id ?? result.similar?.[0]?.skillId,
      sessionId,
      reason: result.reason
    }), "proposal");
  }
  return {
    ...result,
    ...(recommendationAdvance ? { recommendationAdvance } : {}),
    // A typed refusal `addAgentSkill` named (the id-string rung) rides along as `error`, the shape
    // a refused save and the held-slug answer above carry.
    ...(result.refusal ? { error: { code: result.refusal.code, message: result.reason } } : {}),
    candidate,
    skill: candidate ? exportSkill(candidate) : undefined
  };
}

async function executeSkillForgeEvaluation(input: ToolExecutionInput, toolInput: Record<string, unknown>): Promise<unknown> {
  const store = getNativeStore(input);
  const snapshot = store.snapshot();
  const realSessionId = stringField(toolInput, "sessionId") ?? input.sessionId;
  const evaluationInput = {
    dataset: snapshot,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: agentSurfaceField(toolInput, "surface", input.surface),
    sessionId: realSessionId ?? "session_skeleton",
    // CD-32: the skeleton fallback is one constant shared by every sessionless caller, so it must
    // never scope the declared-verdict receipt key — unrelated calls would dedupe onto one stale
    // receipt. Without a real session this call is its own closeout.
    ...(realSessionId ? {} : { closeoutEventId: `skill-forge-call:${randomUUID()}` }),
    task: stringField(toolInput, "task"),
    loadedSkillNames: stringArrayField(toolInput, "loadedSkillNames"),
    toolCallCount: numberField(toolInput, "toolCallCount"),
    sourceReceiptIds: stringArrayField(toolInput, "sourceReceiptIds"),
    observations: stringArrayField(toolInput, "observations"),
    workflowSummary: stringField(toolInput, "workflowSummary"),
    correction: stringField(toolInput, "correction"),
    errorRecovery: stringField(toolInput, "errorRecovery"),
    integrationPattern: stringField(toolInput, "integrationPattern"),
    repoConvention: stringField(toolInput, "repoConvention"),
    explicitHumanRequest: booleanField(toolInput, "explicitHumanRequest"),
    // SKR-30 (autoskill-0912 W2): the forge verb can now carry the CALLER's own
    // closeout, not only the evaluator's derived sentence. Both carriers are
    // already validated at the surface (CLI hook-stop / MCP hub_skill_forge run
    // the same two core asserts), and evaluateSkillForge gives the unavailable
    // code precedence over the declared reason.
    declaredNoSkillReason: stringField(toolInput, "noSkillReason"),
    declaredCloseoutUnavailable: stringField(toolInput, "skillCloseoutUnavailable")
  };
  const skills = skillsForForgeDedup(snapshot, input.workspaceId, input.projectId, false);
  const prepared = await prepareSkillForgeEmbeddings({
    queryText: skillForgeDecisionQueryText(evaluationInput),
    skills
  });
  cachePreparedSkillEmbeddings(store, skills, prepared);
  return persistSkillForgeEvaluationOnHostStore(store, evaluateSkillForge({
    ...evaluationInput,
    preparedQueryEmbedding: prepared.queryEmbedding,
    preparedSkillEmbeddings: prepared.skillEmbeddings,
    preparedEmbeddingsLowConfidence: prepared.lowConfidence
  }));
}

function doctorFindingsField(toolInput: Record<string, unknown>): ResolveSkillImprovementInput["doctorFindings"] {
  const records = recordArrayField(toolInput, "doctorFindings");
  if (!records) return undefined;
  return records.map((record, index) => ({
    skillId: requireStringField(record, "skillId", `doctorFindings[${index}]`),
    kind: requiredEnumField(record, "kind", `doctorFindings[${index}]`, ["missing-path", "missing-tool", "dead-command"] as const),
    detail: requireStringField(record, "detail", `doctorFindings[${index}]`),
    evidence: requireStringField(record, "evidence", `doctorFindings[${index}]`)
  }));
}

/**
 * Native executor names for the skills domain.
 *
 * autoskill-0912 W2 renamed the public MCP verbs (`hub_propose_skill` ->
 * `hub_skill_save`, the plan/apply sync pair -> `hub_skill_sync`,
 * `hub_evaluate_skill_forge` -> `hub_skill_forge`). The executor strings follow,
 * but ADDITIVELY: the governed catalog row a live workspace holds still carries
 * the old name (`tools.name = "hub.propose_skill"`), so the surface keeps routing
 * through the existing row and this switch accepts BOTH spellings for one
 * release. Renaming catalog rows is a data migration, not a code change.
 */
export const SKILL_NATIVE_EXECUTOR_ALIASES: Readonly<Record<string, string>> = {
  "hub.skill_save": "hub.propose_skill",
  "hub.skill_sync": "hub.apply_skill_sync",
  "hub.skill_forge": "hub.evaluate_skill_forge"
};

export async function handleSkills(input: ToolExecutionInput, toolInput: Record<string, unknown>): Promise<unknown | undefined> {
  switch (SKILL_NATIVE_EXECUTOR_ALIASES[input.tool.name] ?? input.tool.name) {
    case "hub.propose_skill":
      return executeAddSkillMutation(input, toolInput, { proposal: true });
    case "hub.add_skill":
      return executeAddSkillMutation(input, toolInput, { proposal: false });
    case "hub.apply_skill_sync": {
      // Note: planSkillSync and applySkillSyncPlan are legacy planners maintained for backward
      // compatibility with existing MCP JSON contracts and test suites. New callers or governed
      // reconciler passes should use `planReconcile` / `applyReconcile` from `skill-sync/reconcile.ts`.
      const store = getNativeStore(input);
      const now = new Date().toISOString();
      const scannedSkills = recordArrayField(toolInput, "scannedSkills") as unknown as Parameters<typeof planSkillSync>[0]["scanned"];
      const plan = planSkillSync({
        scanned: scannedSkills,
        dataset: store.snapshot(),
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        now
      });
      const applied = applySkillSyncPlan(store, plan, {
        actorId: input.actorId,
        now
      });
      return { plan, applied };
    }
    case "hub.evaluate_skill_forge":
      return executeSkillForgeEvaluation(input, toolInput);
    case "hub.run_skill_forge_aggregation": {
      const store = getNativeStore(input);
      const clusters = aggregateSkillForgeObservations({
        dataset: store.snapshot(),
        workspaceId: input.workspaceId,
        projectId: input.projectId
      });
      for (const cluster of clusters) store.appendSkillForgeCluster(cluster);
      // D5: emit durable, idempotent cross-actor shared-skill recommendation receipts (verdict:null,
      // no body minted) so multi-actor convergence is auditable, not just an ephemeral frame nudge.
      const crossActorRecommendations = emitCrossActorClusterRecommendationsOnStore(store, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId
      });
      const crossActorArtifacts = crossActorRecommendations.map((recommendation) => recommendation.artifact);
      // ISO-2b: what persists is the raw cluster; what the acting seat reads is its SEC-05A view.
      const snapshot = store.snapshot();
      return projectSkillEvidenceReportForViewer(snapshot, {
        clusters,
        persisted: clusters.length,
        crossActorArtifacts,
        crossActorRecommendations,
        policy: {
          cadence: "nightly",
          noGenerativeModel: true
        }
      }, resolveSkillEvidenceViewer(snapshot, input), { workspaceId: input.workspaceId, projectId: input.projectId });
    }
    case "hub.dismiss_forge_recommendation": {
      const store = getNativeStore(input);
      const revision = checkSkillRecommendation(input, toolInput);
      if (revision.status === "stale_recommendation") return revision;
      const tuning = resolveSkillForgeTuning(store.snapshot(), input.workspaceId, input.projectId);
      const feedback = applySkillForgeFeedback({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        clusterId: requireStringField(toolInput, "recommendationId", input.tool.name),
        signalKind: skillSignalKindField(toolInput),
        verdict: skillForgeFeedbackVerdictForDismissalReason(requireStringField(toolInput, "reason", input.tool.name)),
        reasonCode: requireStringField(toolInput, "reason", input.tool.name),
        weights: tuning.weights,
        mergeThreshold: tuning.mergeThreshold
      });
      // The dismissal IS the advance, so the store decides it first: a dismissal that lost the
      // compare-and-set gets the same refusal as a stale revision read up front, and writes
      // neither its feedback row nor its abandon event.
      const advanced = await advanceRecommendationRevisionCas(store, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        recommendationId: requireStringField(toolInput, "recommendationId", input.tool.name),
        sessionId: input.sessionId,
        reason: requireStringField(toolInput, "reason", input.tool.name),
        expectedRevision: numberField(toolInput, "expectedRevision"),
        action: "hub_dismiss_forge_recommendation"
      });
      if (advanced.status === "stale_recommendation") return advanced;
      feedback.feedback = store.appendSkillForgeFeedback(feedback.feedback);
      return {
        dismissed: true,
        recommendationId: requireStringField(toolInput, "recommendationId", input.tool.name),
        ...feedback
      };
    }
    case "hub.record_skill_forge_feedback": {
      const store = getNativeStore(input);
      const tuning = resolveSkillForgeTuning(store.snapshot(), input.workspaceId, input.projectId);
      const feedback = applySkillForgeFeedback({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        clusterId: stringField(toolInput, "clusterId"),
        candidateId: stringField(toolInput, "candidateId"),
        signalKind: skillSignalKindField(toolInput),
        verdict: skillForgeFeedbackVerdictField(toolInput),
        reasonCode: stringField(toolInput, "reasonCode"),
        weights: tuning.weights,
        mergeThreshold: numberField(toolInput, "mergeThreshold") ?? tuning.mergeThreshold,
        observedLift: numberField(toolInput, "observedLift")
      });
      feedback.feedback = store.appendSkillForgeFeedback(feedback.feedback);
      return feedback;
    }
    case "hub.install_skill": {
      const store = getNativeStore(input);
      const actorAccess = resolveActorAccess(store.snapshot(), input.workspaceId, input.actorId);
      if (!actorAccess.permissions.includes("admin")) {
        const receipt = store.appendReceipt(createReceipt({
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          toolName: "hub_install_skill",
          riskLevel: "write",
          status: "blocked",
          input: { workspaceId: input.workspaceId, projectId: input.projectId, actorId: input.actorId, ...toolInput }
        }));
        return { installed: false, reason: "Installing (activating) a skill requires admin access.", actorAccess, receipt };
      }
      const skillId = requireStringField(toolInput, "skillId", input.tool.name);
      const candidate = store
        .snapshot()
        .skills.find((skill) => skill.id === skillId && skill.workspaceId === input.workspaceId);
      if (!candidate) {
        const receipt = store.appendReceipt(createReceipt({
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          toolName: "hub_install_skill",
          riskLevel: "write",
          status: "blocked",
          input: { workspaceId: input.workspaceId, projectId: input.projectId, actorId: input.actorId, ...toolInput }
        }));
        return { installed: false, reason: "Skill candidate was not found in this workspace.", receipt };
      }
      const plan = approveSkillCandidate(candidate);
      if (candidate.status === "active") {
        return {
          installed: false,
          reason: "Skill is already active.",
          skill: candidate,
          manifest: plan.manifest,
          markdown: plan.markdown,
          installRelPath: plan.installRelPath
        };
      }
      const skill = store.appendSkillCandidate(plan.updated);
      const receipt = store.appendReceipt(createReceipt({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        toolName: "hub_install_skill",
        riskLevel: "write",
        status: "executed",
        outputHash: sha256(plan.manifest),
        input: { workspaceId: input.workspaceId, projectId: input.projectId, actorId: input.actorId, ...toolInput }
      }));
      return {
        installed: true,
        skill,
        manifest: plan.manifest,
        markdown: plan.markdown,
        installRelPath: plan.installRelPath,
        receipt
      };
    }
    case "hub.resolve_skill_improvement": {
      const store = getNativeStore(input);
      const improvement = resolveSkillImprovementOnStore(store, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        id: requireStringField(toolInput, "id", input.tool.name),
        resolution: requiredEnumField(toolInput, "resolution", input.tool.name, ["resolved", "dismissed"] as const),
        actorId: input.actorId,
        reason: stringField(toolInput, "reason"),
        doctorFindings: doctorFindingsField(toolInput)
      });
      // ISO-2b: the decision answers with the row exactly as a later list read shows this seat.
      const snapshot = store.snapshot();
      const [projected] = projectSkillImprovementsForViewer(snapshot, [improvement], resolveSkillEvidenceViewer(snapshot, input));
      return { improvement: projected };
    }
    case "hub.record_skill_contribution": {
      const store = getNativeStore(input);
      const revision = checkSkillRecommendation(input, toolInput);
      if (revision.status === "stale_recommendation") return revision;
      const canonicalKey = computeCanonicalKey({
        name: requireStringField(toolInput, "name", input.tool.name),
        triggerReason: stringField(toolInput, "triggerReason"),
        toolSequence: stringArrayField(toolInput, "toolSequence"),
        compatibility: stringArrayField(toolInput, "compatibility"),
        supportFiles: stringArrayField(toolInput, "supportFiles")
      });
      const result = store.recordSkillContribution({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        proposedResourceId: stringField(toolInput, "proposedResourceId") ?? randomUUID(),
        canonicalKey,
        contentHash: sha256(requireStringField(toolInput, "content", input.tool.name)),
        // Turns on the S4 description budget for the governed MCP/native route. Only the NEW
        // description travels here; the previous one is read from the stored row inside
        // recordSkillContributionOnStore, so a tool input cannot fabricate a grandfather.
        description: stringField(toolInput, "description"),
        parentVersionId: stringField(toolInput, "parentVersionId"),
        sourceReceiptIds: stringArrayField(toolInput, "sourceReceiptIds"),
        recommendationId: stringField(toolInput, "recommendationId"),
        expectedRevision: numberField(toolInput, "expectedRevision"),
        sessionId: stringField(toolInput, "sessionId") ?? input.sessionId,
        enforceTargetReadEvidence: true
      });
      // The contribution is recorded and is not undone; a lost advance rides beside it.
      const recommendationAdvance = recommendationAdvanceNotice(await advanceRecommendationRevisionCas(store, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        recommendationId: stringField(toolInput, "recommendationId"),
        expectedRevision: numberField(toolInput, "expectedRevision"),
        action: "hub_record_skill_contribution",
        targetId: result.resolution.targetResourceId
      }), "contribution");
      return { canonicalKey, ...result, ...(recommendationAdvance ? { recommendationAdvance } : {}) };
    }
    case "hub.merge_skills": {
      const store = getNativeStore(input);
      const revision = checkSkillRecommendation(input, toolInput);
      if (revision.status === "stale_recommendation") return revision;
      const result = store.mergeSkills({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        targetIds: stringArrayField(toolInput, "targetIds") ?? [],
        mergedName: requireStringField(toolInput, "name", input.tool.name),
        mergedDescription: requireStringField(toolInput, "description", input.tool.name),
        mergedBody: requireStringField(toolInput, "content", input.tool.name),
        sourceReceiptIds: stringArrayField(toolInput, "sourceReceiptIds"),
        recommendationId: stringField(toolInput, "recommendationId"),
        expectedRevision: numberField(toolInput, "expectedRevision"),
        sessionId: stringField(toolInput, "sessionId") ?? input.sessionId,
      });
      // The merge landed (merged candidate, superseded sources) and is not undone.
      const recommendationAdvance = recommendationAdvanceNotice(await advanceRecommendationRevisionCas(store, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        recommendationId: stringField(toolInput, "recommendationId"),
        expectedRevision: numberField(toolInput, "expectedRevision"),
        action: "hub_merge_skills",
        targetId: result.candidate.id
      }), "merge");
      return recommendationAdvance ? { ...result, recommendationAdvance } : result;
    }
    default:
      return undefined;
  }
}
