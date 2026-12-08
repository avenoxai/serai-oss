import type { SupabaseClient } from "@supabase/supabase-js";
import {
  applySkillLifecycleActionOnStore,
  applySkillForgeFeedback,
  approveSkillCandidate,
  createReceipt,
  createResourceVersion,
  evaluateSkillForge,
  hasGovernancePrivilege,
  isAudienceReadable,
  planSkillCuration,
  projectSkillImprovementForViewer,
  recordSkillLifecycleReuseOnStore,
  resolveSkillEvidenceViewer,
  resolveSkillImprovementOnStore,
  resolveSkillForgeTuning,
  saveSkillBody,
  sha256,
  slugifySkillName,
  skillForgeFeedbackVerdictForDismissalReason,
  SkillApprovalRefusalError,
  SkillImprovementRefusalError,
  validateSkillCandidatePackage,
  type AgentSurface,
  type HubDataset,
  type SkillCandidate,
  type SkillCurationPlan,
  type SkillForgeEvaluation,
  type SkillForgeFeedback,
  type SkillImprovementRecommendation,
  type SkillSaveResult,
  type ToolCallReceipt
} from "@serai/core";
import { authorizeWebViewer, WebAuthError, type AuthorizedWebActor } from "../actor-auth";
import type { DbClient } from "../db";
import { getRequestDbClient, getVerifiedUserId } from "../request-context";
import { flushRuntimeStore, loadRuntimeStore } from "../runtime-store";
import { resolveWebScope } from "../scope-resolver";
import { isDashboardCuratableOrigin } from "../skill-curation-origin";
import {
  buildDemoCandidateActionMutation,
  buildDemoCurationMutation,
  buildDemoForgeReviewMutation,
  buildDemoRecommendationDismissal,
  buildDemoSkillDashboard,
  buildSkillDashboardFromRecords,
  buildTransientDataset,
  demoReasonForSkillScopeError,
  dominantClusterSignalKind,
  inScope,
  isSkillSignalKind,
  isUuid,
  mapCandidateRow,
  resolveSkillsView,
  skillForgeRules,
  skillRecommendationNotFound,
  uuidArray,
  type ResolvedScope,
  type ScopeInput,
  type SkillCandidateActionInput,
  type SkillCandidateDbRow,
  type SkillCurationInput,
  type SkillDashboardResult,
  type SkillForgeReviewInput,
  type SkillImprovementDecisionInput,
  type SkillMutationResult,
  type SkillRecommendationDismissInput
} from "./skills-projection";
import {
  buildSkillLifecycleStore,
  insertForgeReceipt,
  insertForgeReview,
  insertResourceVersion,
  insertSkillForgeFeedback,
  persistSkillLifecycleSnapshot,
  updateSkillCandidate,
  upsertSkillUsageRecord
} from "./skills-persistence";
import { SKILL_CANDIDATE_CONFLICT_MESSAGE } from "./skill-candidate-revision";
import {
  readScopedLiveSkillNames,
  readSkillRecords,
  SKILL_DASHBOARD_ROW_LIMIT,
  type SkillRecordSet
} from "./skills-read";
import { logServerError } from "../server-log";

// The web skills DAO is split along read / persist / mutate. This module is the mutate half and
// the only public face: scope and actor resolution, the audience gate, every runtime-store
// hydration, and the exported actions with their auth walls. `./skills-read` and
// `./skills-persistence` hold the tenant-table reads and writes those actions issue once the wall
// has cleared; neither can reach a request client or a scope on its own.

export {
  buildDemoSkillDashboard,
  buildSkillDashboardFromRecords,
  demoReasonForSkillScopeError,
  isSkillSignalKind,
  resolveSkillsView,
  SKILL_DASHBOARD_ROW_LIMIT,
  skillForgeRules
};

export type {
  DataReason,
  JsonRecord,
  ResolvedScope,
  ScopeInput,
  SkillCandidateActionInput,
  SkillCandidateInput,
  SkillCurationDashboardAction,
  SkillCurationInput,
  SkillDashboardData,
  SkillDashboardResult,
  SkillDashboardRow,
  SkillForgeClusterDashboardRow,
  SkillForgeReviewInput,
  SkillImprovementDecisionInput,
  SkillImprovementDashboardRow,
  SkillLifecycleStep,
  SkillMutationResult,
  SkillRecommendationDismissInput,
  SkillStat,
  SkillsView
} from "./skills-projection";

async function resolveScope(
  db: DbClient,
  input: ScopeInput = {}
): Promise<ResolvedScope | { error: string; status?: 401 | 403 }> {
  let scope: Awaited<ReturnType<typeof resolveWebScope>>;
  try {
    scope = await resolveWebScope(db, input);
  } catch (error) {
    if (error instanceof WebAuthError) {
      return { error: error.message, status: error.status };
    }
    throw error;
  }
  if ("error" in scope) return scope;
  const viewerOwnerId = db.kind === "supabase" ? await getVerifiedUserId(db.client) : undefined;
  return {
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    ownerId: scope.ownerId ?? scope.workspaceId,
    viewerOwnerId: viewerOwnerId ?? undefined,
    workspaceName: scope.workspaceName ?? "Workspace",
    projectName: scope.projectName
  };
}

async function resolveActorId(client: SupabaseClient, scope: ResolvedScope, actorId: string | undefined, surface: AgentSurface): Promise<string | undefined> {
  const ownerId = await getVerifiedUserId(client);
  if (!ownerId) return undefined;

  // A UUID supplied by the browser is only a lookup hint, never authority. Resolve it through
  // the verified session owner + active workspace/project before using it in receipts or version
  // rows; otherwise any write-capable member can impersonate another agent in the audit spine.
  const lookupOwnedActor = async (input: { requestedId?: string; requestedSurface?: AgentSurface; projectId?: string }) => {
    let query = client
      .from("agent_identities")
      .select("id")
      .eq("workspace_id", scope.workspaceId)
      .eq("owner_id", ownerId);
    if (input.requestedId) query = query.eq("id", input.requestedId);
    if (input.requestedSurface) query = query.eq("surface", input.requestedSurface);
    query = input.projectId ? query.eq("project_id", input.projectId) : query.is("project_id", null);
    const result = await query.order("created_at", { ascending: true }).limit(1).maybeSingle();
    if (result.error) return undefined;
    return (result.data as { id?: string } | null)?.id;
  };

  const candidateProjects = scope.projectId ? [scope.projectId, undefined] : [undefined];
  if (isUuid(actorId)) {
    for (const projectId of candidateProjects) {
      const owned = await lookupOwnedActor({ requestedId: actorId, projectId });
      if (owned) return owned;
    }
  }
  for (const projectId of candidateProjects) {
    const owned = await lookupOwnedActor({ requestedSurface: surface, projectId });
    if (owned) return owned;
  }
  return undefined;
}

// The write wall resolves a seat of the verified session owner from the kernel snapshot. With no
// project in scope it accepts any of that owner's seats in the workspace, including one bound to
// a project, while `resolveActorId` only ever answers with a seat inside the action's scope. Only
// a wall seat that is workspace-wide or bound to the scoped project attributes a lifecycle action;
// anything else falls through to `resolveActorId`.
function wallSeatInScope(dataset: HubDataset, scope: ResolvedScope, seatId: string | undefined): string | undefined {
  if (!isUuid(seatId)) return undefined;
  const seat = dataset.actors.find((actor) => actor.id === seatId && actor.workspaceId === scope.workspaceId);
  if (!seat || (seat.projectId && seat.projectId !== scope.projectId)) return undefined;
  return seat.id;
}

async function loadSkillImprovementStore(scope: { workspaceId?: string; projectId?: string | null }) {
  return loadRuntimeStore(
    { workspaceId: scope.workspaceId, projectId: scope.projectId ?? undefined },
    { sections: ["kernel", "skills", "skillUsage", "resourceAudience", "receipts"] }
  );
}

type SkillAudienceResource = Parameters<typeof isAudienceReadable>[0]["resource"];
type SkillAudienceReadable = (resource: SkillAudienceResource) => boolean;

async function resolveSkillMutationAudience(
  db: DbClient,
  scope: ResolvedScope,
  requestedActorId: string | undefined,
  options: { requireWrite?: boolean } = { requireWrite: true }
): Promise<{
  store: Awaited<ReturnType<typeof loadRuntimeStore>>;
  authorized: AuthorizedWebActor;
  readable: SkillAudienceReadable;
} | { error: string; status: 401 | 403 }> {
  const store = await loadRuntimeStore(
    { workspaceId: scope.workspaceId, projectId: scope.projectId },
    { sections: ["kernel", "resourceAudience"] }
  );
  const dataset = store.snapshot();
  try {
    const authorized = await authorizeWebViewer(db, dataset, {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      requestedActorId,
      requireWrite: options.requireWrite ?? true
    });
    return {
      store,
      authorized,
      readable: (resource) => isAudienceReadable({ dataset, viewer: authorized.viewer, resource, resourceKind: "skill" })
    };
  } catch (error) {
    if (error instanceof WebAuthError) return { error: error.message, status: error.status };
    throw error;
  }
}

/**
 * RDM1001-15: the audience gate for every skill row this DAO hands to a browser.
 *
 * The reads in this file run with whatever client the request holds and filter by workspace and
 * project only, so a seat-private or crew-only skill used to reach every member in scope; the
 * marking was read, but only to label the row. The gate is core's own `isAudienceReadable` over the
 * runtime snapshot's markings, share grants and marking horizons, evaluated for the viewer the web
 * wall resolved from the verified session. Nothing about the rule is restated here, so a marking
 * the snapshot cannot vouch for fails closed exactly as it does on the CLI and MCP read paths.
 *
 * `resourceAudience` must be in the section diet: a kernel-only snapshot records its markings as
 * unavailable, which core answers with the owner-only stand-in for every skill.
 */
async function resolveSkillAudience(
  db: DbClient,
  scope: ResolvedScope
): Promise<{ readable: SkillAudienceReadable } | { error: string; status: 401 | 403 }> {
  const store = await loadRuntimeStore(
    { workspaceId: scope.workspaceId, projectId: scope.projectId },
    { sections: ["kernel", "resourceAudience"] }
  );
  const dataset = store.snapshot();
  try {
    const { viewer } = await authorizeWebViewer(db, dataset, {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId
    });
    return {
      readable: (resource) => isAudienceReadable({ dataset, viewer, resource, resourceKind: "skill" })
    };
  } catch (error) {
    if (error instanceof WebAuthError) return { error: error.message, status: error.status };
    throw error;
  }
}

/**
 * Drop every record that names a skill outside the viewer's audience BEFORE the projection sees
 * it, so the catalog rows, the stat tiles, the curation plan and the adoption readout are all
 * computed from the same visible set.
 *
 * A record is judged by the skill it points at. When that candidate is loaded its own verdict is
 * used. When it is not (the candidate fell outside the row window) the marking is still looked up
 * by skill id, with the scope the record itself carries and no creation instant, so a truncated
 * marking horizon can never be argued past on a borrowed timestamp.
 */
function restrictSkillRecordsToAudience(
  records: SkillRecordSet,
  scope: ResolvedScope,
  readable: SkillAudienceReadable
): SkillRecordSet {
  type ScopeCarrier = { workspaceId: string; scope: "global" | "project"; projectId?: string };
  const verdicts = new Map<string, boolean>();
  for (const candidate of records.candidates) verdicts.set(candidate.id, readable(candidate));
  const requestScope: ScopeCarrier = {
    workspaceId: scope.workspaceId,
    scope: scope.projectId ? "project" : "global",
    projectId: scope.projectId
  };
  const skillReadable = (skillId: string | null | undefined, carrier: ScopeCarrier = requestScope): boolean => {
    if (!skillId) return true;
    const known = verdicts.get(skillId);
    if (known !== undefined) return known;
    const verdict = readable({
      id: skillId,
      workspaceId: carrier.workspaceId,
      scope: carrier.scope,
      projectId: carrier.projectId
    });
    verdicts.set(skillId, verdict);
    return verdict;
  };
  return {
    ...records,
    candidates: records.candidates.filter((candidate) => skillReadable(candidate.id)),
    usage: records.usage.filter((record) => skillReadable(record.skillId, record)),
    reviews: records.reviews.filter((review) => skillReadable(review.candidate_id) && skillReadable(review.target_skill_id)),
    clusters: records.clusters.filter((cluster) => skillReadable(cluster.recommendedSkillId, cluster)),
    feedback: records.feedback.filter((item) => skillReadable(item.candidateId, item)),
    skillImprovements: records.skillImprovements.filter((item) => skillReadable(item.skillId, item)),
    supportFiles: records.supportFiles.filter((file) => skillReadable(file.candidate_id)),
    resourceMarkings: records.resourceMarkings.filter((marking) => skillReadable(marking.resourceId ?? marking.resource_id)),
    skillAttributionEvents: records.skillAttributionEvents.filter((event) => skillReadable(event.skillId, event)),
    outcomeEvents: records.outcomeEvents.filter((event) => skillReadable(event.skillId, event)),
    skillResourceVersions: records.skillResourceVersions.filter((version) => skillReadable(version.resourceId, version))
  };
}

export async function listSkillDashboard(
  input: ScopeInput = {},
  options: { windowDays?: number; topN?: number } = {}
): Promise<SkillDashboardResult> {
  const db = await getRequestDbClient();
  if (db.kind === "demo") {
    return { kind: "demo", reason: db.reason, data: buildDemoSkillDashboard(db.reason) };
  }

  const scope = await resolveScope(db, input);
  if ("error" in scope) {
    const fallbackReason = demoReasonForSkillScopeError(input, scope.error);
    if (fallbackReason) {
      return { kind: "demo", reason: fallbackReason, data: buildDemoSkillDashboard(fallbackReason) };
    }
    return { kind: "error", message: scope.error, status: scope.status };
  }
  const audience = await resolveSkillAudience(db, scope);
  if ("error" in audience) return { kind: "error", message: audience.error, status: audience.status };
  const records = await readSkillRecords(db.client, scope);
  if ("error" in records) {
    return {
      kind: "error",
      message: records.error ?? "Failed to read skill records.",
      errorOrigin: "backend"
    };
  }

  return {
    kind: "ok",
    data: buildSkillDashboardFromRecords({
      source: "supabase",
      scope,
      ...restrictSkillRecordsToAudience(records, scope, audience.readable),
      adoptionOptions: options
    })
  };
}

const SKILL_NOT_FOUND = {
  error: "Skill was not found in this scope.",
  status: 404,
  errorOrigin: "intentional",
  code: "skill_not_found"
} as const;

async function readSkillCandidateForAction(
  client: SupabaseClient,
  scope: ResolvedScope,
  skillId: string,
  readable: SkillAudienceReadable
): Promise<{ candidate: SkillCandidate; revision: number } | { error: string; status: number; errorOrigin?: "backend" | "intentional"; code?: string }> {
  // skill_candidates.id is a uuid column: a non-uuid id cannot name a row, and the lookup would fail
  // with a type error (22P02) that is reported as a 503 backend failure. Answer it like a missing one.
  if (!isUuid(skillId)) return { ...SKILL_NOT_FOUND };
  const result = await client
    .from("skill_candidates")
    .select(
      "id, workspace_id, project_id, scope, session_id, actor_id, name, description, trigger_reason, status, origin, source_receipt_ids, evidence, metadata, draft_manifest, draft_content, embedding, duplicate_of, model_provider, model_name, draft_prompt_hash, validation_result, created_at, updated_at, revision"
    )
    .eq("workspace_id", scope.workspaceId)
    .eq("id", skillId)
    .maybeSingle();
  if (result.error) return { error: result.error.message, status: 503, errorOrigin: "backend" };
  // `skillId` is caller-supplied (the POST body of /api/skills/actions), so it is never reflected
  // into the answer. A row that exists outside this scope answers exactly like a missing one: a
  // second wording would confirm the id is real.
  if (!result.data) return { ...SKILL_NOT_FOUND };
  const candidate = mapCandidateRow(result.data as SkillCandidateDbRow);
  if (!inScope(candidate, scope.workspaceId, scope.projectId)) return { ...SKILL_NOT_FOUND };
  // RDM1001-15: a skill outside the viewer's audience answers like a missing one too, and BEFORE
  // the origin check below: a 403 naming the origin would confirm the id and leak a field of it.
  if (!readable(candidate)) return { ...SKILL_NOT_FOUND };
  if (!isDashboardCuratableOrigin(candidate.origin)) {
    return { error: "Dashboard curation actions only apply to agent-created skills.", status: 403 };
  }
  const revision: unknown = result.data.revision;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) {
    return { error: "Skill candidate row revision is unavailable.", status: 503, errorOrigin: "backend" };
  }
  return { candidate, revision };
}

type SkillCandidateActionResult = SkillMutationResult<{
  action: SkillCandidateActionInput["action"];
  skillId: string;
  candidate?: SkillCandidate;
}>;

/**
 * A scanner finding is serialized by core as `` `${kind}: ${detail}` `` and the DETAIL quotes the
 * matched body text verbatim (`skill-forge/validation.ts` → `matched "<bytes>"`). Finding kinds are
 * a closed lowercase-kebab set (`prompt-injection`, `destructive-command`, `base64-blob`,
 * `invisible-unicode`, `secret`, `path-escape`, `size-limit`, …) while every hub-authored sentence
 * starts with a capital letter, so the prefix is an unambiguous discriminator: reduce a finding to
 * its kind, pass a hub sentence through untouched.
 */
const SKILL_REFUSAL_FINDING_KIND_RE = /^([a-z][a-z0-9-]*): /;

function skillRefusalFindingSummary(findings: readonly string[] | undefined): string[] {
  return Array.from(
    new Set(
      (findings ?? []).map((finding) => SKILL_REFUSAL_FINDING_KIND_RE.exec(finding)?.[1] ?? finding)
    )
  );
}

/**
 * The operator-facing sentence for a refused body save.
 *
 * NOTHING body-derived crosses this boundary (review MAJOR-2). Echoing the scanner's matched bytes
 * causes two problems: it reflects caller-controlled content back out of the API, and the route's
 * sanitizer (`sanitizeSkillErrorMessage`, `lib/skill-dashboard-bounds.ts`) classifies any message
 * containing a bare "table"/"column"/"relation"/"function"/"schema" as a leaked backend error and
 * rewrites it to "The skill service is temporarily unavailable. Please try again." — turning a
 * PERMANENT refusal into an infinite retry. The first cut special-cased `trust_blocked` only, but
 * the package validator rescans at the stricter default tier where prompt-injection and
 * base64-blob also BLOCK, and it joins `${kind}: ${detail}` into `validation_failed`'s findings —
 * so a body reading "…and drop the table." was still rendered as a transient outage.
 *
 * Each code therefore gets a hub-authored sentence plus finding KINDS only. `secret_detected`'s
 * findings are credential-family names (`openai-key`), not body bytes, so naming them is safe and
 * is the actionable part.
 */
function skillBodyRefusalMessage(save: SkillSaveResult): string {
  const refusal = save.error;
  if (!refusal) return save.reason ?? "Skill body save was refused.";
  const summary = skillRefusalFindingSummary(refusal.findings);
  const named = summary.length > 0 ? ` (${summary.join(", ")})` : "";
  switch (refusal.code) {
    case "empty_body":
      return "Skill body cannot be empty.";
    case "missing_slug":
      return "A skill name is required.";
    case "reserved_slug":
      return "That name is a reserved skill sub-verb and cannot be used as a skill name.";
    case "missing_metadata":
      return `Skill body refused: a description and a trigger reason are required${named}.`;
    case "secret_detected":
      return `Skill body refused: it contains secret-looking material${named}. Store a vault reference instead.`;
    case "trust_blocked":
      return `Skill body refused by the content trust scan${named}. Remove the flagged content and save again.`;
    case "validation_failed":
      return `Skill body refused by the package validator${named}.`;
    default:
      return "Skill body save was refused.";
  }
}

/**
 * SKR-15: the web dashboard's body rewrite, routed through the ONE authored-body write path
 * (`saveSkillBody`) that the CLI (`hub skill save`) and MCP (`hub_skill_save`) already share.
 *
 * What the web path inherits by going through it: the secret scan, the trust scan, the package
 * validator charged at the UPDATE description budget, one `hub_skill_save` receipt, and the
 * `draftManifest.version` revision bump. What it deliberately does NOT inherit: the disk install
 * and its sync-ledger row — there is no surface skills root on the server, and `saveSkillBody`
 * only writes a ledger row for an install that actually stamped bytes.
 */
async function recordGovernedSkillBodyEdit(request: {
  db: { client: SupabaseClient };
  scope: ResolvedScope;
  authStore: { snapshot(): HubDataset };
  authorized: AuthorizedWebActor;
  action: SkillCandidateActionInput;
  current: SkillCandidate;
  expectedRevision: number;
  name: string;
  description: string;
  triggerReason: string;
  body: string;
  now: string;
}): Promise<SkillCandidateActionResult> {
  const { db, scope, authorized, action, current, name, description, triggerReason, body, now } = request;

  // `saveSkillBody` resolves the row it updates by (scope, slug) and skips archived/deprecated
  // rows — on one of those it would take the CREATE branch and mint a SECOND candidate for the
  // same slug. Refuse instead: restore is the reversible, audited way back.
  if (current.status === "archived" || current.status === "deprecated") {
    return {
      kind: "error",
      message: `This skill is ${current.status}; restore it before editing its body.`,
      status: 409
    };
  }

  // MAJOR-1 (S6 review). `saveSkillBody` resolves "the row this slug identifies" from the dataset it
  // is handed, and the transient lifecycle store below carries exactly ONE skill — so a rename onto
  // a slug another live skill already owns would update THIS row under that name and leave two live
  // candidates sharing one slug, after which `hub skill get <slug>` resolves to whichever row comes
  // first. The CLI cannot produce that: its snapshot holds every skill in scope, so the same bytes
  // resolve to the OTHER row and update it. Refuse rather than guess — the request named a specific
  // `skillId`, so silently overwriting a different skill is never the intent. Checked BEFORE any
  // identity resolution or store write, so a collision costs one narrow read and writes nothing.
  //
  // S6-F1(a) — the residual, stated correctly. A sibling created between this read and the save is
  // still a TOCTOU window, and NOTHING downstream closes it: the S6 report claimed the
  // `skill_candidates(workspace_id, lower(canonical_key))` unique index backstops it, and that
  // claim is false on two counts. The column is never rewritten on a rename (this path and the
  // metadata path both write `name` only, and there is no trigger or generated expression), so the
  // index never sees the new name; and its key is per-`(workspace, project-or-zero)` while core's
  // `inScope` admits global rows into a project read, so it would not cover this overlap even if
  // the column were maintained. Maintaining `canonical_key` here is deliberately NOT done as part
  // of the fix: it is a durable-column write shared with the metadata rename path and with core's
  // canonical-key adoption, and it belongs with a migration-backed pass, not with this guard.
  //
  // S6-F1(c): no `if (!slug)` guard below — `slugifySkillName` ends in `return slug || "agent-skill"`
  // (`packages/core/src/skills.ts`), so it is total and the branch was unreachable. A
  // punctuation-only rename normalizes to `agent-skill` instead of 400-ing; the suite pins that.
  const slug = slugifySkillName(name);
  const scoped = await readScopedLiveSkillNames(db.client, scope);
  if ("error" in scoped) return skillBackendFailure(String(scoped.error));
  if (scoped.rows.some((row) => row.id !== current.id && slugifySkillName(row.name) === slug)) {
    // No echo of the requested name: it is caller-supplied, and `sanitizeSkillErrorMessage` would
    // rewrite a message containing "table"/"column"/"relation" into a transient "try again".
    return {
      kind: "error",
      message: "Another live skill in this scope already uses that name. Pick a different name.",
      status: 409
    };
  }

  // Attribute the write to a seat the VERIFIED session owner actually holds. The wall already
  // resolved one from the same kernel snapshot the core gate will re-check against, so preferring
  // it keeps identity and authorization on one source; `resolveActorId` stays as the fallback for
  // an owner whose seat is outside the snapshot's row window.
  const actorId = isUuid(authorized.ownedSeatId)
    ? authorized.ownedSeatId
    : await resolveActorId(db.client, scope, action.actorId, "codex");
  if (!isUuid(actorId)) {
    return { kind: "error", message: "Editing a skill body requires a persisted agent identity.", status: 403 };
  }

  // The rename (if any) is applied to the row the save resolves against, so `saveSkillBody` —
  // which treats the STORED name as authoritative for an update — validates and stamps the new
  // name instead of silently keeping the old one.
  const lifecycle = await buildSkillLifecycleStore(
    db.client,
    scope,
    { ...current, name, description, triggerReason },
    { access: request.authStore.snapshot() }
  );
  if ("error" in lifecycle) return skillBackendFailure(String(lifecycle.error));

  const save = await saveSkillBody({
    store: lifecycle.store,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    actorId,
    slug,
    body,
    description,
    triggerReason,
    now,
    evidence: { source: "web-skill-dashboard" },
    // adr-skill-body-ledger-v0: the transient row above already carries the requested
    // name/description/trigger; the version ledger must record the row as it was STORED, or a
    // rollback of this edit would restore the new description it was meant to undo.
    versionBaseline: current
  });
  if (!save.saved) {
    // A refusal PERSISTS nothing. Core's gates run before the skill row is touched, but a gate
    // block or an evidence-validation refusal does append one `blocked` receipt to the store it
    // was handed. That store is the transient lifecycle store built above; nothing is written
    // out of it on this path, so no row and no receipt reach the database whatever the refusal.
    return {
      kind: "error",
      message: skillBodyRefusalMessage(save),
      status: save.decision === "block" ? 403 : 400,
      // The formatter emits hub-authored text and finding kinds, never matched body bytes.
      errorOrigin: "intentional"
    };
  }
  if (save.mode !== "updated" || save.skillId !== current.id) {
    return {
      kind: "error",
      message: "Skill body save did not resolve to the requested skill; no change was persisted.",
      status: 409
    };
  }

  const revised = lifecycle.store.snapshot().skills.find((skill) => skill.id === current.id);
  if (!revised) {
    return skillBackendFailure("Skill body save produced no candidate revision.");
  }
  const saved = await updateSkillCandidate(db.client, scope, revised, { persistEvidence: true, expectedRevision: request.expectedRevision });
  if ("error" in saved) return skillCandidateWriteFailure(saved);
  const persisted = await persistSkillLifecycleSnapshot(db.client, scope, lifecycle.baseline, lifecycle.store);
  if ("error" in persisted) return skillBackendFailure(String(persisted.error));

  const dashboard = await listSkillDashboard(action);
  if (dashboard.kind === "error") return skillBackendFailure(dashboard.message);
  return {
    kind: "ok",
    result: { action: "edit", skillId: saved.candidate.id, candidate: saved.candidate },
    dashboard: dashboard.data
  };
}

/**
 * A store/backend failure. The origin is stated, so the route clamp redacts the message because of
 * where it came from, not because its status happens to be 503. `message` is the raw detail: the
 * clamp logs it server-side and answers with the fixed public copy.
 */
function skillBackendFailure(message: string): { kind: "error"; message: string; status: number; errorOrigin: "backend" } {
  return { kind: "error", message, status: 503, errorOrigin: "backend" };
}

function skillCandidateWriteFailure(saved: { error?: string; status?: number }) {
  if (saved.status === 409) {
    return { kind: "error" as const, message: SKILL_CANDIDATE_CONFLICT_MESSAGE, status: 409, errorOrigin: "intentional" as const };
  }
  return skillBackendFailure(saved.error ?? "Failed to update skill candidate.");
}

type SkillThrownErrorResult = {
  kind: "error";
  message: string;
  status: number;
  errorOrigin: "backend" | "intentional";
  code?: string;
};

/**
 * Turn an exception caught around a core skill call into the bounded result a route may answer with.
 *
 * Classification is by TYPE, never by the exception's wording (PR #213). A typed core refusal is a
 * deliberate, hub-authored decision: it answers with its `publicMessage` (no id, no stored source
 * detail), its stable `code`, and `errorOrigin: "intentional"` so the route clamp keeps the sentence
 * even when it mentions a "table" or a "schema". Everything else fails closed: the raw text is
 * logged here and never returned, the message is a fixed hub-authored fallback, and
 * `errorOrigin: "backend"` + 503 make the clamp redact it regardless of what the text contained.
 * An unknown exception used to ride out at 400/409 unless a keyword happened to match.
 */
function skillThrownErrorResult(
  error: unknown,
  options: { context: string; refusalStatus: number; fallbackMessage: string }
): SkillThrownErrorResult {
  if (error instanceof SkillApprovalRefusalError || error instanceof SkillImprovementRefusalError) {
    return {
      kind: "error",
      message: error.publicMessage,
      status: options.refusalStatus,
      errorOrigin: "intentional",
      code: error.code
    };
  }
  logServerError(`[skills.${options.context}] unclassified failure`, error);
  return { kind: "error", message: options.fallbackMessage, status: 503, errorOrigin: "backend" };
}

export async function recordSkillCandidateAction(
  input: SkillCandidateActionInput
): Promise<SkillCandidateActionResult> {
  if (!input.skillId) return { kind: "error", message: "skillId is required.", status: 400 };

  const db = await getRequestDbClient();
  if (db.kind === "demo") return buildDemoCandidateActionMutation(input, db.reason);

  const scope = await resolveScope(db, input);
  if ("error" in scope) {
    const fallbackReason = demoReasonForSkillScopeError(input, scope.error);
    if (fallbackReason) return buildDemoCandidateActionMutation(input, fallbackReason);
    return { kind: "error", message: scope.error, status: scope.status ?? 404 };
  }
  // App-layer write wall (F-WEB-SKILL-MUTATION-AUTH-WALL-001): the runtime store runs with the
  // RLS-bypassing service-role key, so membership + a write-capable seat must be verified here
  // before any tenant mutation — never rely on RLS alone. Mirrors the triggers/graph write DAOs.
  // `resourceAudience` rides along so the same snapshot can answer the audience question for the
  // one skill this action names (RDM1001-15); a kernel-only snapshot cannot vouch for a marking.
  const authStore = await loadRuntimeStore(
    { workspaceId: scope.workspaceId, projectId: scope.projectId },
    { sections: ["kernel", "resourceAudience"] }
  );
  const authDataset = authStore.snapshot();
  let authorized: AuthorizedWebActor;
  try {
    authorized = await authorizeWebViewer(db, authDataset, {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      requestedActorId: input.actorId,
      requireWrite: true
    });
  } catch (error) {
    if (error instanceof WebAuthError) return { kind: "error", message: error.message, status: error.status };
    throw error;
  }

  const actionViewer = authorized.viewer;
  const current = await readSkillCandidateForAction(db.client, scope, input.skillId, (resource) =>
    isAudienceReadable({ dataset: authDataset, viewer: actionViewer, resource, resourceKind: "skill" })
  );
  if ("error" in current) {
    return {
      kind: "error",
      message: current.error ?? "Failed to read skill candidate.",
      status: typeof current.status === "number" ? current.status : 503,
      errorOrigin: current.errorOrigin,
      ...(current.code ? { code: current.code } : {})
    };
  }

  if (input.action === "archive" || input.action === "restore") {
    const actorId = wallSeatInScope(authDataset, scope, authorized.ownedSeatId)
      ?? await resolveActorId(db.client, scope, input.actorId, "codex");
    if (!isUuid(actorId)) return { kind: "error", message: "Skill lifecycle actions require a persisted agent identity.", status: 403 };
    const lifecycle = await buildSkillLifecycleStore(db.client, scope, current.candidate);
    if ("error" in lifecycle) return skillBackendFailure(String(lifecycle.error));
    const result = input.action === "archive"
      ? applySkillLifecycleActionOnStore(lifecycle.store, {
          workspaceId: scope.workspaceId,
          projectId: scope.projectId,
          actorId,
          apply: true,
          action: {
            type: "archive",
            skillId: current.candidate.id,
            skillName: current.candidate.name,
            reason: "Archived from the Skill Forge web dashboard; reversible via restore.",
            requiresApproval: false
          }
        })
      : recordSkillLifecycleReuseOnStore(lifecycle.store, {
          workspaceId: scope.workspaceId,
          projectId: scope.projectId,
          actorId,
          skillId: current.candidate.id
        });
    if (result.decision !== "applied" || !result.skill || !result.usage) {
      return { kind: "error", message: result.reason, status: result.decision === "stage" ? 409 : 400 };
    }
    const saved = await updateSkillCandidate(db.client, scope, result.skill, { expectedRevision: current.revision });
    if ("error" in saved) return skillCandidateWriteFailure(saved);
    const usage = await upsertSkillUsageRecord(db.client, scope, result.usage);
    if ("error" in usage) return skillBackendFailure(String(usage.error));
    const persisted = await persistSkillLifecycleSnapshot(db.client, scope, lifecycle.baseline, lifecycle.store);
    if ("error" in persisted) return skillBackendFailure(String(persisted.error));
    const dashboard = await listSkillDashboard(input);
    if (dashboard.kind === "error") return skillBackendFailure(dashboard.message);
    return {
      kind: "ok",
      result: { action: input.action, skillId: saved.candidate.id, candidate: saved.candidate },
      dashboard: dashboard.data
    };
  }

  const now = new Date().toISOString();
  let updated: SkillCandidate;
  if (input.action === "approve") {
    try {
      updated = approveSkillCandidate(current.candidate, { now }).updated;
    } catch (error) {
      return skillThrownErrorResult(error, {
        context: "approve",
        refusalStatus: 400,
        fallbackMessage: "Skill approval failed."
      });
    }
  } else {
    const name = input.name ?? current.candidate.name;
    const description = input.description ?? current.candidate.description;
    const triggerReason = input.triggerReason ?? current.candidate.triggerReason;
    // SKR-15: a BODY rewrite is the highest-privilege write in the system — those bytes are
    // injected into every future session on every machine — and until now the web dashboard was
    // the one surface that performed it with no trust scan, no receipt, and no revision bump,
    // while `hub skill save` and `hub_skill_save` both route through `saveSkillBody`. Send the web
    // path down the same function so all three surfaces share ONE gate and one audit trail.
    //
    // The gate is not run twice: `saveSkillBody` validates name/description/trigger/body itself
    // (and charges the description the UPDATE budget, which the check below cannot). Keeping the
    // local pre-validation on this path would gate the body at the stricter `unknown` trust tier
    // the CLI and MCP never apply, and would report the refusal in the validator's voice instead
    // of the save's — including echoing the matched body bytes. `normalizedName` is just
    // `slugifySkillName`, so the rename still lands normalized.
    //
    // Metadata-only edits keep the plain update below. NOT because they escape a body check —
    // review MINOR-5 corrected that: the path below still calls `validateSkillCandidatePackage`
    // with the STORED `draftContent` and no `trustLevel`, so a stored body that trips
    // prompt-injection/base64 blocks a rename there too. The split is about WHICH gate owns the
    // bytes: only a rewrite hands new bytes to the hub, so only a rewrite owes a trust scan, a
    // receipt and a revision.
    if (typeof input.draftContent === "string" && input.draftContent !== (current.candidate.draftContent ?? "")) {
      return await recordGovernedSkillBodyEdit({
        db,
        scope,
        authStore,
        authorized,
        action: input,
        current: current.candidate,
        expectedRevision: current.revision,
        name: slugifySkillName(name),
        description,
        triggerReason,
        body: input.draftContent,
        now
      });
    }
    const validation = validateSkillCandidatePackage({
      name,
      description,
      triggerReason,
      draftContent: input.draftContent ?? current.candidate.draftContent
    });
    if (!validation.valid) {
      return {
        kind: "error",
        // As with body saves, strip scanner matches before trusting an intentional message.
        message: skillRefusalFindingSummary(validation.errors).join(" "),
        status: 400,
        errorOrigin: "intentional"
      };
    }
    updated = {
      ...current.candidate,
      name: validation.normalizedName,
      description,
      triggerReason,
      draftContent: input.draftContent ?? current.candidate.draftContent,
      updatedAt: now
    };
  }

  // An approval is attributed before the candidate is written: one that cannot name a persisted
  // seat is refused with the candidate untouched, never approved first and left without a receipt.
  const approveActorId = input.action === "approve"
    ? wallSeatInScope(authDataset, scope, authorized.ownedSeatId)
      ?? await resolveActorId(db.client, scope, input.actorId, "codex")
    : undefined;
  if (input.action === "approve" && !isUuid(approveActorId)) {
    return { kind: "error", message: "Skill lifecycle actions require a persisted agent identity.", status: 403 };
  }
  const saved = await updateSkillCandidate(db.client, scope, updated, { expectedRevision: current.revision });
  if ("error" in saved) return skillCandidateWriteFailure(saved);
  if (input.action === "approve") {
    const actorId = approveActorId;
    if (!isUuid(actorId)) return { kind: "error", message: "Skill lifecycle actions require a persisted agent identity.", status: 403 };
    const lifecycle = await buildSkillLifecycleStore(db.client, scope, saved.candidate);
    if ("error" in lifecycle) return skillBackendFailure(String(lifecycle.error));
    const receipt = createReceipt({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId,
      toolName: "hub_install_skill",
      riskLevel: "write",
      status: "executed",
      outputHash: sha256({ skillId: saved.candidate.id, status: saved.candidate.status }),
      input: {
        skillId: saved.candidate.id,
        skillName: saved.candidate.name,
        previousStatus: current.candidate.status,
        nextStatus: saved.candidate.status,
        source: "web-skill-dashboard"
      },
      metadata: {
        modelAuthority: "hub-records-state-only",
        hubGeneratesSkillBody: false
      }
    });
    const insertedReceipt = await insertForgeReceipt(db.client, scope, receipt);
    if ("error" in insertedReceipt) return skillBackendFailure(String(insertedReceipt.error));
    const { version } = createResourceVersion({
      dataset: lifecycle.baseline,
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId,
      resourceKind: "skill",
      resourceId: saved.candidate.id,
      resourceName: saved.candidate.name,
      operation: "update",
      snapshot: {
        skillId: saved.candidate.id,
        previousStatus: current.candidate.status,
        status: saved.candidate.status,
        metadata: saved.candidate.metadata,
        draftManifest: saved.candidate.draftManifest
      },
      changeSummary: `Approved skill candidate "${saved.candidate.name}" from the web dashboard.`,
      sourceReceiptIds: [insertedReceipt.receipt.id]
    });
    const insertedVersion = await insertResourceVersion(db.client, scope, version);
    if ("error" in insertedVersion) return skillBackendFailure(String(insertedVersion.error));
  }
  const dashboard = await listSkillDashboard(input);
  if (dashboard.kind === "error") return skillBackendFailure(dashboard.message);
  return {
    kind: "ok",
    result: { action: input.action, skillId: saved.candidate.id, candidate: saved.candidate },
    dashboard: dashboard.data
  };
}

export async function recordSkillForgeReview(input: SkillForgeReviewInput = {}): Promise<
  SkillMutationResult<{
    evaluation: SkillForgeEvaluation;
    reviewId?: string;
    candidate?: SkillCandidate;
  }>
> {
  const db = await getRequestDbClient();
  if (db.kind === "demo") {
    return buildDemoForgeReviewMutation(input, db.reason);
  }

  const scope = await resolveScope(db, input);
  if ("error" in scope) {
    const fallbackReason = demoReasonForSkillScopeError(input, scope.error);
    if (fallbackReason) return buildDemoForgeReviewMutation(input, fallbackReason);
    return { kind: "error", message: scope.error, status: scope.status ?? 404 };
  }
  // App-layer write wall (F-WEB-SKILL-MUTATION-AUTH-WALL-001): the runtime store runs with the
  // RLS-bypassing service-role key, so membership + a write-capable seat must be verified here
  // before any tenant mutation — never rely on RLS alone. Mirrors the triggers/graph write DAOs.
  // resolveSkillMutationAudience calls authorizeWebViewer with requireWrite: true before this DAO's first tenant read.
  const audience = await resolveSkillMutationAudience(db, scope, input.actorId);
  if ("error" in audience) return { kind: "error", message: audience.error, status: audience.status };
  const recordsResult = await readSkillRecords(db.client, scope);
  const records = "error" in recordsResult
    ? recordsResult
    : restrictSkillRecordsToAudience(recordsResult, scope, audience.readable);
  if ("error" in records) return skillBackendFailure(records.error ?? "Failed to read skill records.");
  const actorId = (await resolveActorId(db.client, scope, input.actorId, input.surface ?? "codex")) ?? scope.ownerId;
  const dataset = buildTransientDataset({
    scope,
    candidates: records.candidates,
    usage: records.usage,
    feedback: records.feedback
  });
  const evaluation = evaluateSkillForge({
    dataset,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    actorId,
    surface: input.surface ?? "codex",
    sessionId: input.sessionId,
    task: input.task ?? "Dashboard skill candidate review",
    loadedSkillNames: input.loadedSkillNames ?? ["serai-agent-bootstrap", "serai-skill-forge"],
    toolCallCount: input.toolCallCount,
    sourceReceiptIds: uuidArray(input.sourceReceiptIds),
    observations: input.observations,
    workflowSummary: input.workflowSummary ?? "Dashboard operator requested a Skill Forge review.",
    correction: input.correction,
    errorRecovery: input.errorRecovery,
    integrationPattern: input.integrationPattern,
    repoConvention: input.repoConvention,
    explicitHumanRequest: input.explicitHumanRequest ?? true
  });
  const inserted = await insertForgeReview(db.client, scope, evaluation);
  if ("error" in inserted) return skillBackendFailure(inserted.error ?? "Failed to persist Skill Forge review.");
  const dashboard = await listSkillDashboard(input);
  if (dashboard.kind === "error") return skillBackendFailure(dashboard.message);
  return {
    kind: "ok",
    result: { evaluation, reviewId: inserted.reviewId },
    dashboard: dashboard.data
  };
}

export async function recordSkillRecommendationDismissal(
  input: SkillRecommendationDismissInput
): Promise<SkillMutationResult<{ dismissed: true; recommendationId: string; feedback: SkillForgeFeedback }>> {
  if (!input.recommendationId) return { kind: "error", message: "recommendationId is required.", status: 400 };
  if (!input.reason.trim()) return { kind: "error", message: "reason is required.", status: 400 };

  const db = await getRequestDbClient();
  if (db.kind === "demo") return buildDemoRecommendationDismissal(input, db.reason);

  const scope = await resolveScope(db, input);
  if ("error" in scope) {
    const fallbackReason = demoReasonForSkillScopeError(input, scope.error);
    if (fallbackReason) return buildDemoRecommendationDismissal(input, fallbackReason);
    return { kind: "error", message: scope.error, status: scope.status ?? 404 };
  }

  // App-layer write wall (F-WEB-SKILL-MUTATION-AUTH-WALL-001): the runtime store runs with the
  // RLS-bypassing service-role key, so membership + a write-capable seat must be verified here
  // before any tenant mutation — never rely on RLS alone. Mirrors the triggers/graph write DAOs.
  // resolveSkillMutationAudience calls authorizeWebViewer with requireWrite: true before this DAO's first tenant read.
  const audience = await resolveSkillMutationAudience(db, scope, input.actorId);
  if ("error" in audience) return { kind: "error", message: audience.error, status: audience.status };
  const recordsResult = await readSkillRecords(db.client, scope);
  const records = "error" in recordsResult
    ? recordsResult
    : restrictSkillRecordsToAudience(recordsResult, scope, audience.readable);
  if ("error" in records) return skillBackendFailure(records.error ?? "Failed to read skill records.");
  const cluster = records.clusters.find((item) => item.id === input.recommendationId);
  if (!cluster) {
    // The id is caller-supplied: it is never reflected into the answer (PR #213 closeout).
    return skillRecommendationNotFound();
  }

  const dataset = buildTransientDataset({
    scope,
    candidates: records.candidates,
    usage: records.usage,
    feedback: records.feedback
  });
  const tuning = resolveSkillForgeTuning(dataset, scope.workspaceId, scope.projectId);
  const feedback = applySkillForgeFeedback({
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    clusterId: input.recommendationId,
    signalKind: input.signalKind ?? dominantClusterSignalKind(cluster),
    verdict: skillForgeFeedbackVerdictForDismissalReason(input.reason),
    reasonCode: input.reason,
    weights: tuning.weights,
    mergeThreshold: tuning.mergeThreshold
  });
  const inserted = await insertSkillForgeFeedback(db.client, scope, feedback.feedback);
  if ("error" in inserted) return skillBackendFailure(inserted.error ?? "Failed to record Skill Forge feedback.");
  const dashboard = await listSkillDashboard(input);
  if (dashboard.kind === "error") return skillBackendFailure(dashboard.message);
  return {
    kind: "ok",
    result: { dismissed: true, recommendationId: input.recommendationId, feedback: inserted.feedback },
    dashboard: dashboard.data
  };
}

export async function recordSkillCurationRun(input: SkillCurationInput = {}): Promise<SkillMutationResult<{ plan: SkillCurationPlan; runId?: string }>> {
  const db = await getRequestDbClient();
  if (db.kind === "demo") {
    return buildDemoCurationMutation(input, db.reason);
  }

  const scope = await resolveScope(db, input);
  if ("error" in scope) {
    const fallbackReason = demoReasonForSkillScopeError(input, scope.error);
    if (fallbackReason) return buildDemoCurationMutation(input, fallbackReason);
    return { kind: "error", message: scope.error, status: scope.status ?? 404 };
  }
  // App-layer write wall (F-WEB-SKILL-MUTATION-AUTH-WALL-001): the runtime store runs with the
  // RLS-bypassing service-role key, so membership + a write-capable seat must be verified here
  // before any tenant mutation — never rely on RLS alone. Mirrors the triggers/graph write DAOs.
  // resolveSkillMutationAudience calls authorizeWebViewer with requireWrite: true before this DAO's first tenant read.
  const audience = await resolveSkillMutationAudience(db, scope, input.actorId);
  if ("error" in audience) return { kind: "error", message: audience.error, status: audience.status };
  const recordsResult = await readSkillRecords(db.client, scope);
  const records = "error" in recordsResult
    ? recordsResult
    : restrictSkillRecordsToAudience(recordsResult, scope, audience.readable);
  if ("error" in records) return skillBackendFailure(records.error ?? "Failed to read skill records.");
  const plan = planSkillCuration({
    dataset: buildTransientDataset({ scope, candidates: records.candidates, usage: records.usage, feedback: records.feedback }),
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    staleAfterDays: input.staleAfterDays,
    archiveAfterDays: input.archiveAfterDays
  });
  const actorId = await resolveActorId(db.client, scope, input.actorId, "codex");
  const insert = await db.client
    .from("skill_curation_runs")
    .insert({
      workspace_id: scope.workspaceId,
      project_id: scope.projectId ?? null,
      owner_id: scope.ownerId,
      scope: scope.projectId ? "project" : "global",
      actor_id: actorId ?? null,
      actions: plan.actions,
      summary: plan.summary,
      policy: plan.policy,
      dry_run: true
    })
    .select("id")
    .single();
  if (insert.error) return skillBackendFailure(insert.error.message);
  const dashboard = await listSkillDashboard(input);
  if (dashboard.kind === "error") return skillBackendFailure(dashboard.message);
  return {
    kind: "ok",
    result: { plan, runId: String((insert.data as { id: string }).id) },
    dashboard: dashboard.data
  };
}

function latestSkillImprovementReceipt(
  receipts: ToolCallReceipt[],
  priorReceiptIds: Set<string>,
  improvementId: string
): ToolCallReceipt | undefined {
  return receipts
    .filter((receipt) => !priorReceiptIds.has(receipt.id))
    .filter((receipt) => (receipt.metadata ?? {}).improvementId === improvementId)
    .sort((left, right) => Date.parse(right.startedAt) - Date.parse(left.startedAt))
    .at(0);
}

function appendDismissSkillImprovementReceipt(
  store: { appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt },
  input: {
    workspaceId: string;
    projectId?: string;
    actorId: string;
    improvement: SkillImprovementRecommendation;
    reason: string;
  }
): ToolCallReceipt {
  return store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_dismiss_skill_improvement",
    riskLevel: "write",
    status: "executed",
    input: {
      improvementId: input.improvement.id,
      skillId: input.improvement.skillId,
      clusterId: input.improvement.clusterId,
      sourceKinds: input.improvement.sources.map((source: SkillImprovementRecommendation["sources"][number]) => source.kind),
      reason: input.reason
    },
    outputHash: sha256({
      improvementId: input.improvement.id,
      status: input.improvement.status,
      dismissReason: input.improvement.dismissReason
    }),
    metadata: {
      improvementId: input.improvement.id,
      skillId: input.improvement.skillId,
      clusterId: input.improvement.clusterId,
      resolution: "dismissed",
      hubGeneratesSkillBody: false,
      verdict: null
    }
  }));
}

export async function decideSkillImprovement(
  input: SkillImprovementDecisionInput
): Promise<SkillMutationResult<{ improvement: SkillImprovementRecommendation; receipt?: ToolCallReceipt }>> {
  if (!input.improvementId) return { kind: "error", message: "improvementId is required.", status: 400 };
  if (input.resolution !== "resolved" && input.resolution !== "dismissed") {
    return { kind: "error", message: "resolution must be resolved or dismissed.", status: 400 };
  }
  const reason = input.reason?.trim();
  if (input.resolution === "dismissed" && !reason) {
    return { kind: "error", message: "Dismissal requires a reason.", status: 400 };
  }

  const db = await getRequestDbClient();
  let scope: ResolvedScope;
  if (db.kind === "demo") {
    scope = {
      workspaceId: input.workspaceId ?? "ws_demo",
      projectId: input.projectId ?? "proj_serai",
      ownerId: "user_avenox",
      workspaceName: "Northwind",
      projectName: "Serai Agent Hub"
    };
  } else {
    const resolvedScope = await resolveScope(db, input);
    if ("error" in resolvedScope) {
      return { kind: "error", message: resolvedScope.error, status: resolvedScope.status ?? 404 };
    }
    scope = resolvedScope;
  }

  const store = await loadSkillImprovementStore(scope);
  let actorId = input.actorId ?? "agent_codex";
  if (db.kind === "supabase") {
    const { viewer, actorId: authorizedActorId, ownerId } = await authorizeWebViewer(db, store.snapshot(), {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      requestedActorId: input.actorId
    });
    if (!hasGovernancePrivilege(viewer.role)) {
      throw new WebAuthError(403, "You need an owner or admin seat to decide skill improvements.");
    }
    if (!ownerId) throw new WebAuthError(403, "Skill improvement decisions require an enrolled actor owner.");
    actorId = authorizedActorId;

    const snapshot = store.snapshot();
    const improvement = snapshot.skillImprovements.find((item) => item.id === input.improvementId);
    const cluster = improvement?.clusterId
      ? snapshot.skillForgeClusters.find((item) => item.id === improvement.clusterId)
      : undefined;
    const targetSkillId = improvement?.skillId ?? cluster?.recommendedSkillId;
    if (targetSkillId && !isAudienceReadable({
      dataset: snapshot,
      viewer,
      resource: {
        id: targetSkillId,
        workspaceId: scope.workspaceId,
        scope: scope.projectId ? "project" : "global",
        projectId: scope.projectId
      },
      resourceKind: "skill"
    })) {
      return {
        kind: "error",
        message: "Skill improvement was not found in this scope.",
        status: 404,
        errorOrigin: "intentional",
        code: "improvement_not_found"
      };
    }
  }

  const priorReceiptIds = new Set(store.snapshot().receipts.map((receipt) => receipt.id));
  let improvement: SkillImprovementRecommendation;
  let receipt: ToolCallReceipt | undefined;
  try {
    improvement = resolveSkillImprovementOnStore(store, {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      id: input.improvementId,
      resolution: input.resolution,
      actorId,
      reason
    });
    if (input.resolution === "dismissed") {
      receipt = appendDismissSkillImprovementReceipt(store, {
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId,
        improvement,
        reason: reason ?? ""
      });
    } else {
      receipt = latestSkillImprovementReceipt(store.snapshot().receipts, priorReceiptIds, input.improvementId);
    }
  } catch (error) {
    await flushRuntimeStore(store);
    return skillThrownErrorResult(error, {
      context: "improvement-decision",
      refusalStatus: 409,
      fallbackMessage: "Skill improvement decision failed."
    });
  }

  await flushRuntimeStore(store);
  // ISO-2b: answer with the decided row exactly as this seat's later reads show it. Deciding a row
  // never grants its evidence; SEC-05A decides that from the seat, the cluster and the row.
  const decided = store.snapshot();
  const projectedImprovement = projectSkillImprovementForViewer(
    improvement,
    resolveSkillEvidenceViewer(decided, { workspaceId: scope.workspaceId, projectId: scope.projectId, actorId }),
    improvement.clusterId ? decided.skillForgeClusters.find((cluster) => cluster.id === improvement.clusterId) : undefined
  );
  const dashboard = await listSkillDashboard(input);
  if (dashboard.kind === "error") return skillBackendFailure(dashboard.message);
  if (db.kind === "demo") {
    return { kind: "demo", reason: db.reason, result: { improvement: projectedImprovement, receipt }, dashboard: dashboard.data };
  }
  return { kind: "ok", result: { improvement: projectedImprovement, receipt }, dashboard: dashboard.data };
}
