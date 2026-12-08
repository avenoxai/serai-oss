import { hostFlowlyPathOptions } from "../../skill-roots.js";
import { homedir } from "node:os";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  analyzeSkillDescriptionBudget,
  analyzeSkillStaleness,
  isSkillLoadableByActor,
  buildSkillDoctorFindings,
  assessSkillRatingDroughtWithStoreCounts,
  skillRatingDroughtDigest,
  hasSupabaseRuntimeEnv,
  schemaV2WritesEnabled,
  applyPreparedSkillForgeEmbeddings,
  applySkillBodyRollbackOnStore,
  createReceipt,
  createSkillForgeEmbeddingProvider,
  isTransientInfrastructureError,
  listSkillImprovements,
  prepareSkillForgeEmbeddings,
  planSkillBodyRollback,
  projectSkillEvidenceReportForViewer,
  projectSkillImprovementsForViewer,
  resolveSkillEvidenceViewer,
  resolveSkillImprovementOnStore,
  renderSkillCloseoutFactsReport,
  resolveSessionCloseoutEligibility,
  runGardenerPassOnStore,
  sha256,
  skillForgeEmbeddingMetadataForProvider,
  skillForgeEmbeddingMetadataMatches,
  skillForgeRemoteEmbeddingProviderName,
  slugifySkillName,
  type HubDataset,
  type PreparedSkillForgeEmbeddings,
  type SessionSkillCloseoutFact,
  type SkillCandidate,
  type SkillEmbeddingMetadata
} from "@serai/core";
import { defaultRepoRoot } from "../../onboard.js";
import {
  formatSyncSkillsResult,
  probeSkillSyncDrift,
  renderSkillSyncDriftNudge,
  runSyncSkillsCommand
} from "../../sync-skills.js";
import { commands } from "../../cli-help.js";
import { assertSkillImprovementStatus, assertSurface } from "../../cli-validators.js";
import { markThrownStoreFlushFinalized } from "../scratchpad.js";
import { type SkillsCommandContext, lastHarnessSession, lastHarnessSessionForProject, skillsForForgeDedup } from "./context.js";

/**
 * Skills maintenance verbs: the staleness doctor, the gardener pass and the improvement queue
 * it materializes (list/resolve), disk<->hub skill sync, and the embedding backfill. Each verb is
 * the former `handleSkillsCommand` case body, moved verbatim behind the
 * {@link SkillsCommandContext} the dispatcher (`../skills.ts`) builds once per call.
 */

/**
 * The skills-domain MCP tool names `skill-doctor` treats as live, so a skill body that names one is
 * not reported stale. Hand-maintained and previously DRIFTED: it omitted `hub_evaluate_skill_forge`,
 * `hub_plan_skill_sync`, and `hub_apply_skill_sync`, all registered in
 * `apps/mcp-server/src/tool-domains.ts` — so every doctrine skill that cited them read as stale.
 * `skills-tool-parity.test.ts` now parses that file and pins this list as a superset of the skills
 * domain, which is what makes the omission impossible to reintroduce silently.
 */
export const publicHubMcpToolNames = [
  "hub_propose_skill",
  "hub_add_skill",
  "hub_get_skill",
  "hub_find_skill",
  "hub_use_skill",
  "hub_record_skill_application",
  "hub_list_skills",
  "hub_evaluate_skill_forge",
  "hub_run_skill_forge_aggregation",
  "hub_dismiss_forge_recommendation",
  "hub_record_skill_forge_feedback",
  "hub_validate_skill_package",
  "hub_install_skill",
  "hub_plan_skill_sync",
  "hub_apply_skill_sync",
  "hub_plan_skill_curation",
  "hub_record_skill_contribution",
  "hub_merge_skills",
  "hub_list_skill_improvements",
  "hub_resolve_skill_improvement",
  // D9/A14: the eight-verb agent surface. Registered on the MCP side by the W2-B lane; named here
  // so a skill body that cites the new contract is never flagged stale for citing it.
  "hub_skill",
  "hub_skill_get",
  "hub_skill_save",
  "hub_skill_rate",
  "hub_skill_find",
  "hub_skill_sync",
  "hub_skill_forge",
  "hub_skill_list",
  "hub_skill_doctor"
];

/**
 * What `hub skill doctor` prints when it has no session to report on. Named here rather than
 * inlined so the doctor states the remedy in ONE place: the read is not broken, it simply has no
 * session, and `--session <id>` is the whole fix.
 */
const SKILL_DOCTOR_NO_SESSION_LINE = "skills: no session resolved — pass --session <id>";

export interface SkillDoctorCloseoutSection {
  sessionId: string | null;
  facts: SessionSkillCloseoutFact[];
  lines: string[];
}

/**
 * Renderer B of the read-time closeout join (autoskill-0912 W2-C contract item 1): the same
 * per-slug facts the Stop line renders, in `hub skill doctor`'s audit shape.
 *
 * It writes NOTHING — `resolveSessionCloseoutEligibility` is a pure scan, and this verb's only
 * durable trace stays its one `hub_skill_doctor` read receipt. Explicit `--session` wins. Without
 * it a project-bound doctor takes the newest session that is this project's or global-only
 * ({@link lastHarnessSessionForProject}); an unbound doctor keeps the newest hook event the
 * harness recorded for this actor/surface. `skill rate` resolves its default through the same
 * helper, so the two verbs name the same session.
 */
function sessionCloseoutSectionForDoctor(input: {
  snapshot: HubDataset;
  flags: Record<string, unknown>;
  workspaceId: string;
  projectId?: string;
  actorId: string;
}): SkillDoctorCloseoutSection {
  const surfaceFlag = input.flags.surface ? assertSurface(String(input.flags.surface)) : undefined;
  const requestedSession = input.flags.session ? String(input.flags.session) : undefined;
  const harnessSession = !requestedSession && input.projectId
    ? lastHarnessSessionForProject(input.snapshot, {
        workspaceId: input.workspaceId,
        actorId: input.actorId,
        surface: surfaceFlag,
        projectId: input.projectId
      })
    : lastHarnessSession(input.snapshot, {
        workspaceId: input.workspaceId,
        actorId: input.actorId,
        surface: surfaceFlag,
        ...(requestedSession ? { sessionId: requestedSession } : {})
      });
  const sessionId = requestedSession ?? harnessSession?.sessionId;
  if (!sessionId) return { sessionId: null, facts: [], lines: [SKILL_DOCTOR_NO_SESSION_LINE] };
  const projectId = input.projectId ?? harnessSession?.projectId;
  // Only the session's GLOBAL rows (and rows already in the visible project) are folded. A row the
  // same session recorded under a DIFFERENT project keeps its own projectId, so the exact-scope join
  // below still excludes it: a session that wandered through two projects must not have the other
  // project's loads or work counted, or its skill names rendered, under this one.
  const belongsToSession = (row: { workspaceId: string; projectId?: string | null; sessionId?: string; actorId?: string }) =>
    row.workspaceId === input.workspaceId && row.sessionId === sessionId && row.actorId === input.actorId &&
    (!row.projectId || row.projectId === projectId);
  // A harness session may legitimately alternate between global and project-scoped hook calls. The
  // core closeout join is deliberately exact-scope for enforcement callers, so give this read-only
  // audit a session projection in which those rows share the doctor's visible project scope (the
  // project the CLI is bound to, else the one the ledger recorded for the newest event). This
  // preserves the common resolver/renderer while preventing the newest event's scope from hiding
  // loads or work recorded by the other half of the same session.
  const dataset = {
    ...input.snapshot,
    hookEvents: input.snapshot.hookEvents.map((event) =>
      belongsToSession(event) && event.surface === (harnessSession?.surface ?? surfaceFlag ?? "cli")
        ? { ...event, projectId }
        : event
    ),
    skillForgeObservations: input.snapshot.skillForgeObservations.map((observation) =>
      belongsToSession(observation) && observation.surface === (harnessSession?.surface ?? surfaceFlag ?? "cli")
        ? { ...observation, projectId }
        : observation
    ),
    receipts: input.snapshot.receipts
      .filter((receipt) => receipt.toolName !== "hub_skill_doctor")
      .map((receipt) => belongsToSession(receipt) ? { ...receipt, projectId } : receipt)
  };
  const { facts } = resolveSessionCloseoutEligibility({
    // This verb's OWN read receipts are not governed work. Without the filter above, a second doctor
    // run in the same session counts its first run as the work that followed the load.
    dataset,
    scope: {
      workspaceId: input.workspaceId,
      projectId,
      sessionId,
      actorId: input.actorId,
      // The surface the ledger recorded for this session, else the one the caller named. When
      // neither exists the session has no hook event at all, so the join returns no loaded skills
      // whatever surface it is asked about — the placeholder cannot make the answer wrong.
      surface: harnessSession?.surface ?? surfaceFlag ?? "cli"
    },
    genuineSessionEnd: false
  });
  return { sessionId, facts, lines: renderSkillCloseoutFactsReport(facts) };
}

function skillEmbeddingSpacePlanRow(skill: SkillCandidate, toSpace: SkillEmbeddingMetadata) {
  return {
    id: skill.id,
    slug: slugifySkillName(skill.name),
    status: skill.status,
    scope: skill.scope,
    projectId: skill.projectId ?? null,
    fromSpace: skill.embeddingMetadata ?? null,
    toSpace
  };
}

export async function runSkillDoctor(ctx: SkillsCommandContext): Promise<unknown> {
  const { flags, runtimeStore, workspaceId, projectId, actorId, requireActorForCommand } = ctx;
  const repoRoot = resolve(flags.repoRoot ? String(flags.repoRoot) : defaultRepoRoot());
  const snapshot = runtimeStore.snapshot();
  const cliVerbs = commands.filter((item) => !item.includes(":"));
  const toolNames = new Set([
    ...publicHubMcpToolNames,
    ...snapshot.tools.map((tool) => tool.name),
    ...snapshot.tools.map((tool) => tool.providerToolSlug).filter((name): name is string => Boolean(name))
  ]);
  const doctorActorId = requireActorForCommand(actorId, "skill-doctor");
  // Same readership as `skill-list` and the MCP `hub_skill_doctor`: a skill the actor cannot load
  // contributes neither findings nor advisories (its name, id and body-derived paths).
  const activeSkills = snapshot.skills
    .filter((skill) => skill.status === "active" && skill.workspaceId === workspaceId && (skill.scope === "global" || skill.projectId === projectId))
    .filter((skill) => isSkillLoadableByActor({ dataset: snapshot, workspaceId, projectId, actorId: doctorActorId, skill }));
  const findings = activeSkills
    .flatMap((skill) => analyzeSkillStaleness({
      skill,
      fsProbe: (path) => existsSync(resolve(repoRoot, path)),
      cliVerbs,
      toolNames
    }));
  // Catalog-level advisory: zero or one aggregated row, never per-skill repair rows —
  // it is deliberately not a SkillStalenessFinding so the gardener cannot materialize
  // one improvement per grandfathered legacy description.
  const advisories = analyzeSkillDescriptionBudget(activeSkills);
  const closeout = sessionCloseoutSectionForDoctor({
    snapshot,
    flags,
    workspaceId,
    projectId,
    actorId: doctorActorId
  });
  // The starved-repair alarm: workspace-level, independent of the session the closeout
  // section reads. A Supabase runtime hydrates outcome events only under
  // SERAI_SCHEMA_V2_WRITES; without them the alarm answers `unknown`, never a false silence.
  const ratingDrought = await assessSkillRatingDroughtWithStoreCounts({
    store: runtimeStore,
    dataset: snapshot,
    scope: { workspaceId, ...(projectId ? { projectId } : {}) },
    now: new Date().toISOString(),
    outcomeEventsHydrated: !hasSupabaseRuntimeEnv() || schemaV2WritesEnabled(),
    // A repair on a skill the actor cannot load is neither counted nor named in the alarm.
    isSkillReadable: (skillId) => {
      const skill = snapshot.skills.find((candidate) => candidate.id === skillId);
      return skill !== undefined && isSkillLoadableByActor({ dataset: snapshot, workspaceId, projectId, actorId: doctorActorId, skill });
    }
  });
  const receipt = runtimeStore.appendReceipt(createReceipt({
    workspaceId,
    projectId,
    actorId: doctorActorId,
    toolName: "hub_skill_doctor",
    riskLevel: "read",
    status: "executed",
    input: { repoRoot, activeSkillCount: activeSkills.length },
    // The closeout section is part of what this read ANSWERED, so it is part of what the
    // receipt attests to: a doctor run whose facts changed must not hash the same as one
    // whose facts did not.
    // The alarm's verdict, not its clock: `since` moves with every run, so hashing it would
    // make two runs over identical state attest to different outputs (review D7).
    outputHash: sha256({
      findings,
      advisories,
      closeout,
      ratingDrought: skillRatingDroughtDigest(ratingDrought)
    })
  }));
  return { findings, advisories, closeout, ratingDrought, receipt };
}

export async function runSkillImprovementsList(ctx: SkillsCommandContext): Promise<unknown> {
  const { argv, flags, runtimeStore, workspaceId, projectId, actorId } = ctx;
  const limitProvided = argv.some((arg) => arg === "--limit" || arg.startsWith("--limit="));
  const status = flags.status && String(flags.status) !== "executed"
    ? assertSkillImprovementStatus(String(flags.status))
    : undefined;
  const snapshot = runtimeStore.snapshot();
  const improvements = listSkillImprovements(snapshot, {
    workspaceId,
    projectId,
    status,
    limit: limitProvided ? Number(flags.limit) : undefined
  });
  // ISO-2: project cross-seat evidence through the SEC-05A seat audience model, as frames do.
  const viewer = resolveSkillEvidenceViewer(snapshot, { workspaceId, projectId, actorId });
  return { improvements: projectSkillImprovementsForViewer(snapshot, improvements, viewer) };
}

/** Plan by default; applying reuses core's exact plan-hash, approval, and one-shot checks. */
export async function runSkillRollback(ctx: SkillsCommandContext): Promise<unknown> {
  const { flags, runtimeStore, workspaceId, projectId, actorId, flushRuntimeStore } = ctx;
  const skillId = flags.skillId ? String(flags.skillId) : "";
  if (!skillId) throw new Error("skill rollback requires --skillId.");
  // The approval's lifetime is judged against the authoritative current time. Forwarding the shared
  // --now override would get an expired approval past the validator (leaving only the store's
  // consume-time check, after an attempt receipt was already minted) and would stamp the approval
  // consumption, the restored revision and the executed receipt with a time the caller chose.
  if (flags.now !== undefined) {
    throw new Error("skill rollback does not accept --now; approval expiry uses the authoritative current time.");
  }
  if (flags.requestApproval === true && flags.apply === true) {
    throw new Error("skill rollback does not accept --requestApproval with --apply.");
  }
  let approvalTtlMinutes: number | undefined;
  if (flags.requestApproval === true && flags.ttlMinutes !== undefined) {
    approvalTtlMinutes = Number(flags.ttlMinutes);
    if (!Number.isFinite(approvalTtlMinutes) || approvalTtlMinutes <= 0) {
      throw new Error("skill rollback --ttlMinutes must be a positive finite number.");
    }
  }
  const planned = await planSkillBodyRollback(runtimeStore, {
    workspaceId,
    projectId,
    actorId,
    skillId,
    ...(flags.versionId ? { versionId: String(flags.versionId) } : {}),
    ...(flags.contributionReceiptId ? { contributionReceiptId: String(flags.contributionReceiptId) } : {})
  });
  if (!planned.planned) return planned;
  if (flags.requestApproval === true) {
    const requested = runtimeStore.requestApproval({
      workspaceId,
      projectId,
      actorId,
      ...(flags.surface ? { surface: assertSurface(String(flags.surface)) } : {}),
      ...(flags.session ? { sessionId: String(flags.session) } : {}),
      ...(flags.runId ? { runId: String(flags.runId) } : {}),
      toolName: planned.plan.toolName,
      reason: flags.reason ? String(flags.reason) : "Approve the planned skill body rollback.",
      riskLevel: "write",
      input: planned.plan,
      ...(approvalTtlMinutes === undefined ? {} : { ttlMinutes: approvalTtlMinutes })
    });
    await flushRuntimeStore();
    return { ...planned, approval: requested.approval, approvalReceipt: requested.receipt };
  }
  if (flags.apply !== true) return planned;
  const approvalId = flags.approvalId ? String(flags.approvalId) : "";
  if (!approvalId) {
    return {
      rolledBack: false,
      skillId,
      error: {
        code: "approval_invalid",
        message: "skill rollback --apply requires --approvalId bound to the returned planHash."
      }
    };
  }
  const result = await applySkillBodyRollbackOnStore(runtimeStore, {
    workspaceId,
    projectId,
    actorId,
    plan: planned.plan,
    approvedApprovalId: approvalId,
    ...(flags.surface ? { surface: assertSurface(String(flags.surface)) } : {}),
    ...(flags.session ? { sessionId: String(flags.session) } : {}),
    ...(flags.runId ? { runId: String(flags.runId) } : {}),
    ...(flags.reason ? { reason: String(flags.reason) } : {})
  });
  if (result.rolledBack) await flushRuntimeStore();
  return result;
}

// Same receipt the web inbox appends for a dismissal (apps/web/lib/dao/skills.ts), so the CLI path
// is auditable too. The core dismissal branch writes the row and the Forge ledger event only.
function appendDismissSkillImprovementReceipt(
  runtimeStore: SkillsCommandContext["runtimeStore"],
  workspaceId: string,
  projectId: string | undefined,
  actorId: string,
  improvement: ReturnType<typeof resolveSkillImprovementOnStore>,
  reason: string
): void {
  runtimeStore.appendReceipt(createReceipt({
    workspaceId,
    projectId,
    actorId,
    toolName: "hub_dismiss_skill_improvement",
    riskLevel: "write",
    status: "executed",
    input: {
      improvementId: improvement.id,
      skillId: improvement.skillId,
      clusterId: improvement.clusterId,
      sourceKinds: improvement.sources.map((source) => source.kind),
      reason
    },
    outputHash: sha256({ improvementId: improvement.id, status: improvement.status, dismissReason: improvement.dismissReason }),
    metadata: {
      improvementId: improvement.id,
      skillId: improvement.skillId,
      clusterId: improvement.clusterId,
      resolution: "dismissed",
      hubGeneratesSkillBody: false,
      verdict: null
    }
  }));
}

export async function runSkillImprovementsResolve(ctx: SkillsCommandContext): Promise<unknown> {
  const { flags, runtimeStore, workspaceId, projectId, actorId, requireActorForCommand } = ctx;
  const id = flags.resourceId ? String(flags.resourceId) : "";
  if (!id) throw new Error("skill-improvements resolve requires --resourceId.");
  const resolution = flags.resolution ? String(flags.resolution) : "";
  if (resolution !== "resolved" && resolution !== "dismissed") {
    throw new Error('skill-improvements resolve requires --resolution "resolved" or "dismissed".');
  }
  const doctorFindings = resolution === "resolved"
    ? (() => {
        const repoRoot = resolve(flags.repoRoot ? String(flags.repoRoot) : defaultRepoRoot());
        const snapshot = runtimeStore.snapshot();
        const cliVerbs = commands.filter((item) => !item.includes(":"));
        const toolNames = new Set([
          ...publicHubMcpToolNames,
          ...snapshot.tools.map((tool) => tool.name),
          ...snapshot.tools.map((tool) => tool.providerToolSlug).filter((name): name is string => Boolean(name))
        ]);
        return snapshot.skills
          .filter((skill) => skill.status === "active" && skill.workspaceId === workspaceId && (skill.scope === "global" || skill.projectId === projectId))
          .flatMap((skill) => analyzeSkillStaleness({
            skill,
            fsProbe: (path) => existsSync(resolve(repoRoot, path)),
            cliVerbs,
            toolNames
          }));
      })()
    : undefined;
  const resolvingActorId = requireActorForCommand(actorId, "skill-improvements resolve");
  const improvement = resolveSkillImprovementOnStore(runtimeStore, {
    workspaceId,
    projectId,
    id,
    resolution,
    actorId: resolvingActorId,
    reason: flags.reason ? String(flags.reason) : undefined,
    doctorFindings
  });
  if (resolution === "dismissed") appendDismissSkillImprovementReceipt(runtimeStore, workspaceId, projectId, resolvingActorId, improvement, flags.reason ? String(flags.reason) : "");
  // ISO-2b: the decision answers with the row exactly as a later list read shows this seat.
  const decided = runtimeStore.snapshot();
  const [projected] = projectSkillImprovementsForViewer(
    decided,
    [improvement],
    resolveSkillEvidenceViewer(decided, { workspaceId, projectId, actorId: resolvingActorId })
  );
  return { improvement: projected };
}

export async function runGardenerRun(ctx: SkillsCommandContext): Promise<unknown> {
  const { flags, runtimeStore, workspaceId, projectId, actorId, requireActorForCommand } = ctx;
  const repoRoot = resolve(flags.repoRoot ? String(flags.repoRoot) : defaultRepoRoot());
  const snapshot = runtimeStore.snapshot();
  const cliVerbs = commands.filter((item) => !item.includes(":"));
  const toolNames = new Set([
    ...publicHubMcpToolNames,
    ...snapshot.tools.map((tool) => tool.name),
    ...snapshot.tools.map((tool) => tool.providerToolSlug).filter((name): name is string => Boolean(name))
  ]);
  const doctorFindings = buildSkillDoctorFindings(snapshot, {
    workspaceId,
    projectId,
    fsProbe: (path) => existsSync(resolve(repoRoot, path)),
    cliVerbs,
    toolNames
  });
  const gardenerActorId = requireActorForCommand(actorId, "gardener-run");
  const pass = runGardenerPassOnStore(runtimeStore, {
    workspaceId,
    projectId,
    actorId: gardenerActorId,
    surface: assertSurface(String(flags.surface)),
    apply: flags.apply === true,
    doctorFindings,
    probedStalenessKinds: new Set(["missing-tool", "missing-path", "dead-command"]),
    idempotencyKey: flags.idempotencyKey ? String(flags.idempotencyKey) : undefined
  });
  // ISO-2b: the pass report (a dry run included) is read through the acting seat's SEC-05A
  // view, with unsaved clusters supplied separately so dry-run actors stay aligned.
  const after = runtimeStore.snapshot();
  // Keep the frozen CLI JSON shape; pruning totals remain in the gardener receipt metadata
  // and in-process dry-run report rather than adding CLI fields.
  const { clearedRecommendationIds: _cleared, prunedSourceCount: _pruned, ...cliPass } = pass;
  return projectSkillEvidenceReportForViewer(
    after,
    cliPass,
    resolveSkillEvidenceViewer(after, { workspaceId, projectId, actorId: gardenerActorId }),
    { workspaceId, projectId },
    pass.projectionClusters
  );
}

export async function runSyncSkills(ctx: SkillsCommandContext): Promise<unknown> {
  const { argv, input, flags, workspaceId, projectId, actorId, assertImportSurface } = ctx;
  const home = flags.homeDir ? String(flags.homeDir) : homedir();
  const surfaceProvided = argv.some((arg) => arg === "--surface" || arg.startsWith("--surface="));
  const syncDedupDecision = flags.dedupDecision ? String(flags.dedupDecision) : undefined;
  if (syncDedupDecision !== undefined && syncDedupDecision !== "create-new") {
    throw new Error("sync-skills only supports --dedupDecision create-new (bulk fork); update-existing/abandon stay per-skill via hub skill.");
  }
  const surface = surfaceProvided ? assertImportSurface(String(flags.surface)) : undefined;
  try {
    const result = await (input.syncSkillsRunner ?? runSyncSkillsCommand)({
      workspaceId,
      projectId,
      actorId,
      homeDir: home,
      ...hostFlowlyPathOptions(flags.homeDir),
      surface,
      pull: flags.pull === true,
      apply: flags.apply === true,
      dedupDecision: syncDedupDecision,
      acceptLocalContributions: flags.acceptLocal === true,
      extractSecrets: flags.extractSecrets === true,
      rewriteLocal: flags.rewriteLocal === true,
      adoptUnmanaged: flags.adoptUnmanaged === true
    });
    return formatSyncSkillsResult(result, flags.verbose === true);
  } catch (error) {
    if (!isTransientInfrastructureError(error)) throw error;
    const localDrift = probeSkillSyncDrift({ homeDir: home, surface, ...hostFlowlyPathOptions(flags.homeDir) });
    return {
      degraded: true,
      hubSideReconciliation: "deferred",
      requested: { pull: flags.pull === true, apply: flags.apply === true },
      localDrift: {
        ...localDrift,
        nudge: localDrift.drifted ? renderSkillSyncDriftNudge(localDrift.changes) : undefined
      },
      note:
        "The hub backend is temporarily unavailable; local skill drift was inspected, but hub-side reconciliation deferred. No hub-side apply was claimed."
    };
  }
}

export async function runSkillEmbedBackfill(ctx: SkillsCommandContext): Promise<unknown> {
  const { argv, input, flags, runtimeStore, workspaceId, projectId, flushRuntimeStore } = ctx;
  const snapshot = runtimeStore.snapshot();
  const allSkills = skillsForForgeDedup(snapshot, workspaceId, projectId, true);
  const spaceUnify = flags.spaceUnify === true;
  if (!spaceUnify && flags.apply !== true) {
    throw new Error(
      "skill-embed-backfill refuses to rewrite embeddings without --apply; review the configured provider, then rerun with --apply."
    );
  }
  // --limit bounds how many candidates a single pass re-embeds (explicit-only: default = all).
  const limitProvided = argv.some((arg) => arg === "--limit" || arg.startsWith("--limit="));
  const limit = limitProvided ? Math.max(0, Math.trunc(Number(flags.limit) || 0)) : undefined;

  // Resolve the provider (injected override, else env selection — respects test/demo →
  // deterministic). When the remote provider is active, a batch that stays low-confidence
  // after bounded retry is SKIPPED — never stamped with lexical vectors — leaving those
  // records eligible for the next backfill (D1 posture). Non-remote runs keep the original
  // single-pass behavior; a failed env selection falls through to prepare's own posture.
  let embedProvider = input.embeddingProvider;
  if (!embedProvider) {
    try {
      embedProvider = createSkillForgeEmbeddingProvider(process.env);
    } catch {
      embedProvider = undefined;
    }
  }
  const provider = embedProvider?.name ?? "unavailable";
  const remote = provider === skillForgeRemoteEmbeddingProviderName;
  const batchSize = 100;
  if (spaceUnify && !embedProvider) {
    throw new Error("skill-embed-backfill --space-unify requires a configured embedding provider so the target space is explicit.");
  }
  if (spaceUnify && provider !== skillForgeRemoteEmbeddingProviderName) {
    throw new Error("skill-embed-backfill --space-unify only supports the configured remote/OpenAI-compatible provider.");
  }
  const targetSpace = embedProvider ? skillForgeEmbeddingMetadataForProvider(embedProvider) : undefined;
  const eligibleSkills = spaceUnify
    ? allSkills.filter((skill) => !skillForgeEmbeddingMetadataMatches(skill.embeddingMetadata, targetSpace))
    : allSkills;
  const skills = limit !== undefined ? eligibleSkills.slice(0, limit) : eligibleSkills;
  const plan = spaceUnify && targetSpace
    ? skills.map((skill) => skillEmbeddingSpacePlanRow(skill, targetSpace))
    : undefined;
  const approvedPlanned = spaceUnify ? skills.filter((skill) => skill.status === "approved").length : 0;

  if (spaceUnify && flags.apply === true && flags.yes !== true) {
    throw new Error(
      `skill-embed-backfill --space-unify --apply overwrites ${skills.length} vector(s), including ${approvedPlanned} approved row(s); rerun with --yes after exporting and reviewing the plan.`
    );
  }

  if (spaceUnify && flags.apply !== true) {
    return {
      mode: "plan",
      spaceUnify: true,
      workspaceId,
      projectId: projectId ?? null,
      scanned: allSkills.length,
      planned: skills.length,
      approvedPlanned,
      eligible: eligibleSkills.length,
      batchSize,
      limit: limit ?? null,
      provider,
      remote,
      targetSpace,
      plan
    };
  }

  const maxRetries = remote ? Math.max(0, Math.trunc(Number(process.env.SERAI_EMBEDDINGS_BACKFILL_RETRIES ?? 2))) : 0;
  const baseBackoffMs = Math.max(0, Math.trunc(Number(process.env.SERAI_EMBEDDINGS_BACKFILL_BACKOFF_MS ?? 500)));
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  let scanned = 0;
  let updated = 0;
  let failedBatches = 0;
  let lastError: string | undefined;
  const progress: Array<{ batch: number; scanned: number; updated: number; skipped: number; attempts: number; ok: boolean }> = [];

  for (let index = 0, batchNumber = 1; index < skills.length; index += batchSize, batchNumber += 1) {
    const batch = skills.slice(index, index + batchSize);
    scanned += batch.length;

    let prepared: PreparedSkillForgeEmbeddings | undefined;
    let attempts = 0;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      attempts = attempt + 1;
      prepared = await prepareSkillForgeEmbeddings({ skills: batch, provider: embedProvider, disableDeterministicFallback: remote });
      // Remote: retry only while the whole batch stayed low-confidence (transient upstream).
      if (!remote || !prepared.lowConfidence) break;
      if (attempt < maxRetries) await sleep(baseBackoffMs * 2 ** attempt);
    }

    if (remote && prepared?.lowConfidence) {
      failedBatches += 1;
      lastError = prepared.error ?? lastError;
      progress.push({ batch: batchNumber, scanned: batch.length, updated: 0, skipped: batch.length, attempts, ok: false });
      continue;
    }

    const changed = prepared ? applyPreparedSkillForgeEmbeddings({ skills: batch, prepared }) : [];
    if (
      spaceUnify &&
      targetSpace &&
      changed.some((skill) => !skillForgeEmbeddingMetadataMatches(skill.embeddingMetadata, targetSpace))
    ) {
      throw markThrownStoreFlushFinalized(
        new Error("skill-embed-backfill --space-unify provider results did not converge on the planned target space; no rows were flushed.")
      );
    }
    for (const skill of changed) runtimeStore.appendSkillCandidate(skill);
    updated += changed.length;
    progress.push({ batch: batchNumber, scanned: batch.length, updated: changed.length, skipped: batch.length - changed.length, attempts, ok: true });
  }

  await flushRuntimeStore();
  const remainingOutsideTargetSpace = spaceUnify && targetSpace
    ? skillsForForgeDedup(runtimeStore.snapshot(), workspaceId, projectId, true)
        .filter((skill) => !skillForgeEmbeddingMetadataMatches(skill.embeddingMetadata, targetSpace))
        .length
    : undefined;
  return {
    ...(spaceUnify ? {
      mode: "apply",
      spaceUnify: true,
      workspaceId,
      projectId: projectId ?? null,
      targetSpace,
      plan,
      approvedPlanned,
      remainingOutsideTargetSpace,
      converged: remainingOutsideTargetSpace === 0
    } : {}),
    scanned,
    updated,
    skipped: scanned - updated,
    failedBatches,
    batchSize,
    batches: progress.length,
    limit: limit ?? null,
    provider,
    remote,
    ...(lastError ? { error: lastError } : {}),
    progress
  };
}
