import { authenticateMcpRequest } from "../auth.js";
import {
  analyzeSkillDescriptionBudget,
  assessSkillRatingDroughtWithStoreCounts,
  skillRatingDroughtDigest,
  hasSupabaseRuntimeEnv,
  isSkillLoadableByActor,
  schemaV2WritesEnabled,
  analyzeSkillStaleness,
  applySkillOutcomesToDataset,
  collectSessionLoadedSkillSlugs,
  createReceipt,
  createReceiptLinkedSkillApplicationCheckpoint,
  createSkillServeBoundaryCheckpoint,
  findSkills,
  getSkill,
  listSkillImprovements,
  listSkills,
  listSkillSummaries,
  planSkillCuration,
  planSkillSync,
  planSkillUsageIncrement,
  prepareSkillResolutionSnapshot,
  projectSkillImprovementsForViewer,
  renderSkillCloseoutFactsReport,
  resolveSessionCloseoutEligibility,
  resolveSkillEvidenceViewer,
  resolveSkillForUse,
  resolveSkillSearchAnnPlan,
  resolveToolForScope,
  sha256,
  slugifySkillName,
  summarizeSkillReadRecord,
  summarizeSkillSearchAnnPlan,
  validateSkillPackage,
  type AgentSurface,
  type HubDataset,
  type SessionSkillCloseoutFact,
  type SkillCandidate
} from "@serai/core";
import { z } from "zod";
import { HUB_TOOL_DOMAIN_MAP } from "../tool-domains.js";
import {
  agentSurfaceSchema,
  authInputSchema,
  deprecatedToolAliasNames,
  governedInvocationInputSchema,
  invokeGovernedMcpTool,
  jsonResponse,
  registerTool,
  registerToolAlias,
  skillForgeFeedbackVerdictSchema,
  skillSignalKindSchema
} from "../server-context.js";
import { resolveMcpSkillCloseoutDeclaration } from "./context.js";

function governedSkillIdentity(input: {
  workspaceId?: string;
  actorId?: string;
  hubToken?: string;
}): { workspaceId: string; actorId: string } {
  const auth = authenticateMcpRequest(input);
  const actorId = auth.actorId;
  if (!actorId) throw new Error("actorId is required for governed skill operations.");
  return { workspaceId: auth.workspaceId, actorId };
}

type SkillResolutionStore = Parameters<typeof prepareSkillResolutionSnapshot>[0]["store"];

/** The session-scoped closeout section `hub_skill_doctor` returns when a sessionId is requested. */
export interface McpSkillDoctorCloseout {
  sessionId: string;
  facts: SessionSkillCloseoutFact[];
  lines: string[];
  /**
   * Whether the facts cover the whole session. `complete: false` means the store answered from a
   * bounded snapshot: a load or work row missing here is UNKNOWN, never proof of absence.
   */
  coverage: { complete: boolean; basis: "full-snapshot" | "bounded-snapshot"; note?: string };
  /** Loaded skills the caller may not read; reported as a count, never by name. */
  withheld: number;
}

const SKILL_DOCTOR_SESSION_REFUSAL =
  "hub_skill_doctor sessionId must name a session of the authenticated actor in this workspace/project scope.";
const SKILL_DOCTOR_BOUNDED_NOTE =
  "This store answers from a bounded snapshot: loads or governed work not listed here are unknown, not absent.";

/**
 * SKR-41 / B-C3-MCP-DOCTOR-CLOSEOUT: the same read-time closeout join `hub skill doctor` renders,
 * for ONE session the caller proves is its own. It writes nothing and infers no rating.
 *
 * Ownership is proven, not assumed: the session must have a durable row bound to this actor, or
 * at least one hook event this actor recorded, and nothing may contradict it (a row or an event
 * owned by another actor, another workspace, or another project). A session the snapshot does not
 * show at all is refused with the same message as a foreign one, so the tool is not an existence
 * oracle and a bounded hydrate is never read as permission.
 */
function skillDoctorSessionCloseout(input: {
  snapshot: HubDataset;
  store: unknown;
  workspaceId: string;
  projectId?: string;
  actorId: string;
  sessionId: string;
  readableSlugs: ReadonlySet<string>;
}): McpSkillDoctorCloseout {
  const { snapshot, workspaceId, projectId, actorId, sessionId } = input;
  const row = snapshot.sessions.find((session) => session.id === sessionId);
  const events = snapshot.hookEvents.filter((event) => event.sessionId === sessionId);
  const own = events.filter((event) => event.workspaceId === workspaceId && event.actorId === actorId);
  const rowIsOwn = Boolean(
    row && row.workspaceId === workspaceId && row.actorId === actorId &&
    (row.projectId === undefined || row.projectId === projectId)
  );
  const latest = own.reduce<(typeof own)[number] | undefined>(
    (best, event) => (!best || event.createdAt > best.createdAt ? event : best),
    undefined
  );
  const foreign = events.length !== own.length || own.some((event) => event.projectId !== undefined && event.projectId !== projectId);
  if ((row && !rowIsOwn) || foreign || (!rowIsOwn && !latest)) throw new Error(SKILL_DOCTOR_SESSION_REFUSAL);

  const complete = typeof (input.store as { readSessionCloseoutSignals?: unknown }).readSessionCloseoutSignals !== "function";
  const resolved = resolveSessionCloseoutEligibility({
    dataset: {
      ...snapshot,
      // This tool's own read receipts are not governed work (same exclusion as the CLI doctor).
      receipts: snapshot.receipts.filter((receipt) => receipt.toolName !== "hub_skill_doctor")
    },
    scope: {
      workspaceId,
      // The scope the ledger recorded the session under; a global session stays global.
      projectId: latest ? latest.projectId : row?.projectId,
      sessionId,
      actorId,
      surface: (latest?.surface ?? "mcp") as AgentSurface
    },
    genuineSessionEnd: false
  });
  // Audience projection: a loaded slug that names a workspace skill this caller cannot read is
  // withheld. A slug the hub holds no skill for (a host-local skill) is the caller's own report.
  const hubSlugs = new Set(
    snapshot.skills.filter((skill) => skill.workspaceId === workspaceId).map((skill) => slugifySkillName(skill.name))
  );
  const visible = resolved.facts.filter((fact) => !hubSlugs.has(fact.slug) || input.readableSlugs.has(fact.slug));
  const facts = complete
    ? visible
    // "No work found" in a bounded slice is not a fact about the session: drop the zero so it
    // renders as unknown. Positive evidence found in the slice stays.
    : visible.map((fact) => {
        if (fact.workAfterLoadCount !== 0) return fact;
        const { workAfterLoadCount: _unknown, ...rest } = fact;
        return rest;
      });
  const lines = facts.length === 0 && !complete
    ? ["skills: loads unknown for this session (bounded snapshot)"]
    : renderSkillCloseoutFactsReport(facts);
  return {
    sessionId,
    facts,
    lines,
    coverage: complete
      ? { complete: true, basis: "full-snapshot" }
      : { complete: false, basis: "bounded-snapshot", note: SKILL_DOCTOR_BOUNDED_NOTE },
    withheld: resolved.facts.length - visible.length
  };
}

type SkillScope = { workspaceId: string; projectId?: string; actorId: string };

/**
 * Slug is the agent-facing identity of a skill (`hub skill <slug>`), the hub's own
 * identity is the name. slugifySkillName is the single transform between them, so
 * `name -> slug -> name` round-trips for every slug the hub itself minted.
 */
function skillNameFromSlug(slug: string): string {
  return slug.trim().replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
}

/** The readable candidate whose slug equals `slug`, audience filtering applied. */
function readableSkillBySlug(dataset: HubDataset, scope: SkillScope, slug: string): SkillCandidate | undefined {
  const wanted = slugifySkillName(slug);
  const record = listSkills({
    dataset,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    actorId: scope.actorId
  }).find((skill) => skill.slug === wanted);
  return record ? dataset.skills.find((candidate) => candidate.id === record.id) : undefined;
}

/**
 * Resolve `{ slug | skillId }` to one skill id against a hydration-prepared snapshot.
 * Both identities are exact: a slug that matches nothing is NOT silently downgraded to
 * a search (the caller's ranked-list branch decides that), because a load verb that
 * quietly serves a different skill than the one named is worse than no body at all.
 */
async function resolveSkillTarget(
  store: SkillResolutionStore,
  scope: SkillScope,
  input: { slug?: string; skillId?: string; query?: string; annCandidates?: readonly SkillCandidate[] }
): Promise<{ snapshot: HubDataset; skillId?: string }> {
  // An empty string is NOT a query: prepareSkillResolutionSnapshot only read-throughs
  // to targeted bodies when it receives a non-blank one, so passing "" would silently
  // skip the read-through and resolve against the cold hydrated window instead.
  const readThroughQuery = input.slug?.trim() || input.query?.trim() || undefined;
  const snapshot = await prepareSkillResolutionSnapshot({
    store,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    actorId: scope.actorId,
    skillId: input.skillId,
    query: readThroughQuery,
    annCandidates: input.annCandidates
  });
  if (input.skillId) return { snapshot, skillId: input.skillId };
  if (input.slug?.trim()) {
    const match = readableSkillBySlug(snapshot, scope, input.slug);
    return { snapshot, ...(match ? { skillId: match.id } : {}) };
  }
  return { snapshot };
}

/**
 * Does the governed catalog row for `toolName` advertise `field`?
 *
 * A native catalog row carries a CLOSED compact input schema: `validateCatalogToolInput`
 * fails any field the row does not advertise, so a surface that widens its own Zod shape
 * ahead of the catalog gets `decision: "failed"` with a router-internal message. The live
 * rows are widened by a migration this lane authors but never applies
 * (supabase/migrations/20260912010000_skill_forge_closeout_input_fields.sql), so the
 * feature is detected per call instead of assumed.
 */
function catalogAdvertisesField(
  dataset: HubDataset,
  scope: { workspaceId: string; projectId?: string },
  toolName: string,
  field: string
): boolean {
  const tool = resolveToolForScope(dataset, scope.workspaceId, scope.projectId, toolName);
  const schema = tool?.inputSchema;
  return Boolean(schema && typeof schema === "object" && !Array.isArray(schema) && Object.hasOwn(schema, field));
}

/** What `hub_skill_save` answers when no authored body arrived. Static: no input is echoed. */
export const HUB_SKILL_SAVE_EMPTY_BODY_ERROR =
  "hub_skill_save requires a non-empty body in content (empty_body); a body-less proposal goes through hub_invoke_tool with hub.propose_skill.";

/** skills domain tools — registerTool() calls extracted verbatim from the pre-split index.ts. */
export function registerSkillsTools(): void {


registerTool(
  "hub_skill_save",
  "Save a non-empty authored skill body by slug or name (CLI: `hub skill save`). New slug stages a candidate; a body-less proposal goes through `hub_invoke_tool` with `hub.propose_skill`.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.optional(),
    // Agent-facing identity is the slug; `name` stays accepted because the two
    // tools this verb replaces required it (one-release alias compatibility).
    slug: z.string().optional(),
    name: z.string().optional(),
    description: z.string().optional(),
    triggerReason: z.string().optional(),
    // `content` is the new body field; `draftContent` is the old one.
    content: z.string().optional(),
    draftContent: z.string().optional(),
    sourceReceiptIds: z.array(z.string()).optional(),
    evidence: z.record(z.unknown()).optional(),
    acknowledgedSimilarSkillIds: z.array(z.string()).optional(),
    dedupDecision: z.enum(["create-new", "update-existing", "abandon"]).optional(),
    recommendationId: z.string().optional(),
    expectedRevision: z.number().int().nonnegative().optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    // Identity first, as on every other skills verb: an unauthenticated caller learns nothing
    // about the input it sent.
    const auth = governedSkillIdentity(input);
    const scope = { workspaceId: auth.workspaceId, projectId: input.projectId, actorId: auth.actorId };
    const slug = typeof input.slug === "string" ? input.slug.trim() : "";
    const name = (typeof input.name === "string" ? input.name.trim() : "") || (slug ? skillNameFromSlug(slug) : "");
    if (!name) throw new Error("hub_skill_save requires slug or name.");
    // The one-release body-optional window (DESIGN §10 A9) is closed: a save without authored bytes
    // is refused here, in core's own order (missing_slug, then empty_body), before any store read
    // or governed invocation. The first defined carrier wins, so an explicit blank `content` is
    // not rescued by a legacy `evidence.draftContent`. Static text, phrased so the MCP error
    // sanitizer passes it to the agent instead of the generic "check server logs" line.
    const body = input.content ?? input.draftContent ??
      (typeof input.evidence?.draftContent === "string" ? input.evidence.draftContent : undefined);
    if (typeof body !== "string" || body.trim().length === 0) throw new Error(HUB_SKILL_SAVE_EMPTY_BODY_ERROR);
    const identity = slugifySkillName(slug || name);
    // An update inherits the stored description/trigger rather than demanding the
    // agent restate them; a FIRST save of an unknown slug must declare both. The
    // previous tools defaulted them silently, which is how junk candidates named
    // "agent-generated-skill" got into the catalog.
    const existing = readableSkillBySlug(handlerContext.store.snapshot(), scope, identity);
    const description = (typeof input.description === "string" ? input.description.trim() : "") || existing?.description;
    if (!description) {
      throw new Error(`hub_skill_save requires description: no readable skill "${identity}" exists to inherit it from.`);
    }
    const triggerReason = (typeof input.triggerReason === "string" ? input.triggerReason.trim() : "") || existing?.triggerReason;
    if (!triggerReason) {
      throw new Error(`hub_skill_save requires triggerReason: no readable skill "${identity}" exists to inherit it from.`);
    }
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.propose_skill", {
      projectId: input.projectId,
      sessionId: input.sessionId,
      surface: input.surface,
      name,
      description,
      triggerReason,
      sourceReceiptIds: input.sourceReceiptIds,
      // Statically nameable keys only: the governed-payload guard
      // (test/governed-input.test.ts) refuses a spread it cannot attribute to a
      // catalog field, and normalizeGovernedMcpToolInput drops an undefined value.
      draftContent: body,
      acknowledgedSimilarSkillIds: input.acknowledgedSimilarSkillIds,
      dedupDecision: input.dedupDecision,
      recommendationId: input.recommendationId,
      expectedRevision: input.expectedRevision,
      evidence: {
        surface: "mcp",
        ...(input.evidence ?? {})
      }
    });
  }
);


registerTool(
  "hub_skill_get",
  "Read one skill body by slug or skillId. Records forced-read evidence and one load checkpoint; reading never claims application.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    slug: z.string().optional(),
    skillId: z.string().optional(),
    sessionId: z.string().optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedSkillIdentity(input);
    const scope = { workspaceId: auth.workspaceId, projectId: input.projectId, actorId: auth.actorId };
    if (!input.skillId && !input.slug?.trim()) throw new Error("hub_skill_get requires slug or skillId.");
    const target = await resolveSkillTarget(handlerContext.store, scope, { slug: input.slug, skillId: input.skillId });
    const snapshot = target.snapshot;
    const skill = target.skillId
      ? getSkill({
        dataset: snapshot,
        workspaceId: auth.workspaceId,
        projectId: input.projectId,
        actorId: auth.actorId,
        skillId: target.skillId
      })
      : undefined;
    const now = new Date().toISOString();
    const attributionEvents = [];
    // D5: stamp a lightweight read marker (view counter + per-actor/session view evidence) so a
    // later create-new-despite-match can prove this actor read the skill via a governed read.
    if (skill) {
      for (const record of planSkillUsageIncrement({
        dataset: snapshot,
        workspaceId: auth.workspaceId,
        projectId: input.projectId,
        skillIds: [skill.id],
        counter: "view",
        now,
        viewEvidence: { actorId: auth.actorId, sessionId: input.sessionId }
      })) {
        handlerContext.store.appendSkillUsage(record);
      }
      const candidate = snapshot.skills.find((item) => item.id === skill.id);
      if (candidate) {
        const checkpoint = createSkillServeBoundaryCheckpoint({
          dataset: handlerContext.store.snapshot(),
          skill: candidate,
          actorId: auth.actorId,
          servingProjectId: input.projectId,
          sourceKind: "skill_read",
          servePath: "hub_get_skill",
          sessionId: input.sessionId,
          occurredAt: now
        });
        if (checkpoint) attributionEvents.push(handlerContext.store.appendSkillAttributionEvent(checkpoint));
      }
    }
    return jsonResponse({ found: Boolean(skill), skill, attributionEvents });
  },
  // Keep the twin's audited facet diet (kernel/skills/skillUsage/resourceAudience):
  // private-skill audience filtering reads resourceAudience, which the broader
  // per-domain fallback does not select.
  { hydrationTwin: "hub_get_skill" }
);

registerTool(
  "hub_skill_find",
  "Search readable skills (id/name/lexical/semantic). Read-only body-free summaries with match basis; load a body with hub_skill.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    query: z.string().optional(),
    limit: z.number().int().positive().max(20).optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedSkillIdentity(input);
    const semantic = await resolveSkillSearchAnnPlan({
      store: handlerContext.store,
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      query: input.query ?? "",
      limit: input.limit
    });
    const matches = findSkills({
      dataset: handlerContext.store.snapshot(),
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      query: input.query ?? "",
      annCandidates: semantic.annCandidates,
      limit: input.limit
    });
    const skills = matches.map((match) => ({
      ...summarizeSkillReadRecord(match),
      // Drift marker beside bodySize: the hash of the body hub_skill_get serves for this skill.
      contentHash: match.contentHash,
      score: match.score,
      basis: match.basis
    }));
    return jsonResponse({ skills, semantic: summarizeSkillSearchAnnPlan(semantic) });
  },
  { hydrationTwin: "hub_find_skill" }
);

registerTool(
  "hub_skill",
  "Load a skill and mint its load checkpoint (CLI twin: `hub skill`). Slug or skillId returns the body; query returns a ranked list.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    slug: z.string().optional(),
    skillId: z.string().optional(),
    query: z.string().optional(),
    limit: z.number().int().positive().max(20).optional(),
    sessionId: z.string().optional(),
    runId: z.string().optional(),
    intent: z.string().optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedSkillIdentity(input);
    const scope = { workspaceId: auth.workspaceId, projectId: input.projectId, actorId: auth.actorId };
    const slug = typeof input.slug === "string" ? input.slug.trim() : "";
    const query = typeof input.query === "string" ? input.query.trim() : "";
    if (!input.skillId && !slug && !query) throw new Error("hub_skill requires slug, skillId or query.");
    // A query (not a slug) is the only input that may be resolved semantically.
    const semantic = query
      ? await resolveSkillSearchAnnPlan({
        store: handlerContext.store,
        workspaceId: auth.workspaceId,
        projectId: input.projectId,
        actorId: auth.actorId,
        query,
        limit: input.limit ?? 1
      })
      : undefined;
    const target = await resolveSkillTarget(handlerContext.store, scope, {
      slug: slug || undefined,
      skillId: input.skillId,
      query: query || undefined,
      annCandidates: semantic?.annCandidates
    });
    const snapshot = target.snapshot;
    const skill = target.skillId || query
      ? resolveSkillForUse({
        dataset: snapshot,
        workspaceId: auth.workspaceId,
        projectId: input.projectId,
        actorId: auth.actorId,
        skillId: target.skillId,
        // An exact slug must never fall through to a query match: if the slug did
        // not resolve above, the ranked list below is the honest answer.
        query: target.skillId ? undefined : (slug ? undefined : query),
        annCandidates: semantic?.annCandidates
      })
      : undefined;
    if (!skill) {
      // No exact target: return the ranked, body-free list and name the next call.
      const matches = (slug || query)
        ? findSkills({
          dataset: snapshot,
          workspaceId: auth.workspaceId,
          projectId: input.projectId,
          actorId: auth.actorId,
          query: query || slug,
          annCandidates: semantic?.annCandidates,
          limit: input.limit
        }).map((match) => ({
          ...summarizeSkillReadRecord(match),
          score: match.score,
          basis: match.basis
        }))
        : [];
      return jsonResponse({
        found: false,
        skill: undefined,
        attributionEvents: [],
        matches,
        ...(matches.length
          ? { next: { tool: "hub_skill", arguments: { slug: matches[0]!.slug } } }
          : {}),
        ...(semantic ? { semantic: summarizeSkillSearchAnnPlan(semantic) } : {})
      });
    }
    const now = new Date().toISOString();
    for (const record of planSkillUsageIncrement({
      dataset: snapshot,
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      skillIds: [skill.id],
      counter: "view",
      now,
      viewEvidence: { actorId: auth.actorId, sessionId: input.sessionId }
    })) {
      handlerContext.store.appendSkillUsage(record);
    }
    for (const record of planSkillUsageIncrement({
      dataset: handlerContext.store.snapshot(),
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      skillIds: [skill.id],
      counter: "use",
      now
    })) {
      handlerContext.store.appendSkillUsage(record);
    }
    // sourceKind/servePath stay on the durable "hub_use_skill" values: sourceKind is a
    // persisted enum (20260708000100_skill_attribution_events.sql) and servePath is a
    // closed core union. The checkpoint identity never included either, so the rename
    // neither double-mints nor needs a migration.
    const checkpoint = createSkillServeBoundaryCheckpoint({
      dataset: handlerContext.store.snapshot(),
      skill,
      actorId: auth.actorId,
      servingProjectId: input.projectId,
      sourceKind: "hub_use_skill",
      servePath: "hub_use_skill",
      sessionId: input.sessionId,
      runId: input.runId,
      occurredAt: now,
      metadata: { intent: input.intent, query: query || undefined, slug: slug || undefined, servedBy: "hub_skill" }
    });
    const attributionEvents = checkpoint
      ? [handlerContext.store.appendSkillAttributionEvent(checkpoint)]
      : [];
    const readRecord = getSkill({
      dataset: handlerContext.store.snapshot(),
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      skillId: skill.id
    });
    return jsonResponse({
      found: true,
      skill: readRecord,
      attributionEvents,
      ...(semantic ? { semantic: summarizeSkillSearchAnnPlan(semantic) } : {})
    });
  },
  { hydrationTwin: "hub_use_skill" }
);

registerTool(
  "hub_record_skill_application",
  "Record that a loaded skill was applied to real governed work. Requires an executed work receipt from the same actor, project, and session after the load; the receipt proves work while the causal skill claim remains actor-attested.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    skillId: z.string(),
    sessionId: z.string(),
    receiptId: z.string(),
    runId: z.string().optional(),
    intent: z.string().optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedSkillIdentity(input);
    const snapshot = await prepareSkillResolutionSnapshot({
      store: handlerContext.store,
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      skillId: input.skillId
    });
    const skill = resolveSkillForUse({
      dataset: snapshot,
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      skillId: input.skillId
    });
    if (!skill) throw new Error("Skill not found in scope.");
    const checkpoint = createReceiptLinkedSkillApplicationCheckpoint({
      dataset: snapshot,
      skill,
      actorId: auth.actorId,
      sessionId: input.sessionId,
      receiptId: input.receiptId,
      runId: input.runId,
      intent: input.intent
    });
    const applicationEvent = handlerContext.store.appendSkillAttributionEvent(checkpoint.applicationEvent);
    const receipt = handlerContext.store.appendReceipt(createReceipt({
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      sessionId: input.sessionId,
      toolName: "hub_record_skill_application",
      riskLevel: "write",
      status: "executed",
      input: {
        skillId: skill.id,
        workReceiptId: checkpoint.workReceipt.id,
        loadEventId: checkpoint.loadEvent.id,
        runId: input.runId,
        intent: input.intent
      },
      outputHash: sha256(applicationEvent),
      metadata: {
        applicationEventId: applicationEvent.id,
        workReceiptId: checkpoint.workReceipt.id,
        loadEventId: checkpoint.loadEvent.id
      }
    }));
    return jsonResponse({
      recorded: true,
      skill: { id: skill.id, name: skill.name, slug: slugifySkillName(skill.name) },
      applicationEvent,
      evidence: {
        loadEventId: checkpoint.loadEvent.id,
        workReceiptId: checkpoint.workReceipt.id,
        workToolName: checkpoint.workReceipt.toolName,
        workReceiptStatus: checkpoint.workReceipt.status
      },
      receipt
    });
  }
);


registerTool(
  "hub_skill_list",
  "List readable skill summaries by scope/query. limit 1..200, default 50; total counts readable matches.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    scope: z.enum(["global", "project"]).optional(),
    query: z.string().optional(),
    limit: z.number().int().min(1).max(200).optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedSkillIdentity(input);
    const skills = listSkillSummaries({
      dataset: handlerContext.store.snapshot(),
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      scope: input.scope,
      query: input.query
    });
    // Same page size as `hub skill-list` (default 50, maximum 200).
    const limit = Math.min(200, Math.max(1, Math.floor(input.limit ?? 50)));
    return jsonResponse({ skills: skills.slice(0, limit), total: skills.length });
  },
  { hydrationTwin: "hub_list_skills" }
);

const normalizedSkillSchema = z.object({
  surface: z.enum(["claude-code", "codex", "hermes", "flowly", "openclaw"]),
  name: z.string(),
  slug: z.string(),
  description: z.string(),
  triggerReason: z.string(),
  rawBody: z.string(),
  realpath: z.string(),
  sourcePath: z.string(),
  bodySha: z.string(),
  contentSha: z.string(),
  dedupeKey: z.string(),
  metadata: z.record(z.unknown()).default({}),
  findings: z.array(z.object({
    kind: z.enum(["prompt-injection", "destructive-command", "base64-blob", "symlink-escape", "invisible-unicode"]),
    severity: z.enum(["block", "warn"]),
    detail: z.string()
  })).default([]),
  triggers: z.array(z.string()).optional(),
  tags: z.array(z.string()).optional(),
  relatedSkills: z.array(z.string()).optional(),
  version: z.union([z.string(), z.number()]).optional(),
  category: z.string().optional()
});

registerTool(
  "hub_skill_sync",
  "Reconcile caller-scanned skills against the hub ledger. dryRun returns the plan only; otherwise it applies, governed.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    scannedSkills: z.array(normalizedSkillSchema),
    // The plan/apply pair collapsed into one verb: the old plan tool is this verb
    // with dryRun, and its alias imposes dryRun:true so a plan can never apply.
    dryRun: z.boolean().optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    if (input.dryRun === true) {
      const auth = authenticateMcpRequest(input);
      const plan = planSkillSync({
        scanned: input.scannedSkills,
        dataset: handlerContext.store.snapshot(),
        workspaceId: auth.workspaceId,
        projectId: input.projectId,
        actorId: auth.actorId,
        now: new Date().toISOString()
      });
      return jsonResponse({ dryRun: true, plan });
    }
    const auth = governedSkillIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.apply_skill_sync", {
      projectId: input.projectId,
      scannedSkills: input.scannedSkills
    });
  }
);


registerTool(
  "hub_skill_forge",
  // SKR-30: the old tool took no reason input, so the no_skill_reason it recorded was
  // always the EVALUATOR's derived sentence and an agent that had decided "nothing here
  // is reusable" had no way to say so on this verb. It now carries the caller's own
  // closeout through the same two honest shapes hub_hook_event uses at Stop, validated
  // by the same core asserts (reason floor first, then the unavailable claim).
  "Closeout: evaluate whether this session earned a skill, or declare your own noSkillReason / skillCloseoutUnavailable.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    task: z.string().optional(),
    loadedSkillNames: z.array(z.string()).optional(),
    toolCallCount: z.number().int().nonnegative().optional(),
    sourceReceiptIds: z.array(z.string()).optional(),
    observations: z.array(z.string()).optional(),
    workflowSummary: z.string().optional(),
    correction: z.string().optional(),
    errorRecovery: z.string().optional(),
    integrationPattern: z.string().optional(),
    repoConvention: z.string().optional(),
    explicitHumanRequest: z.boolean().optional(),
    // A real verdict: one sentence naming what was done and why it is not reusable.
    noSkillReason: z.string().optional(),
    // A plumbing condition: this lane could not rate skills at all.
    skillCloseoutUnavailable: z.enum(["no_session_scope", "no_skills_loaded", "harness_unsupported"]).optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedSkillIdentity(input);
    const declaredCloseout = resolveMcpSkillCloseoutDeclaration({
      toolName: "hub_skill_forge",
      noSkillReason: input.noSkillReason,
      skillCloseoutUnavailable: input.skillCloseoutUnavailable,
      sessionId: input.sessionId
    });
    // Probe the field the caller actually declared, not just one of the pair: a
    // hand-edited row can advertise one without the other, and the authored migration is
    // not the only way a live row gets there.
    const declaredField = declaredCloseout.noSkillReason
      ? "noSkillReason"
      : declaredCloseout.skillCloseoutUnavailable
        ? "skillCloseoutUnavailable"
        : undefined;
    if (declaredField && !catalogAdvertisesField(
      handlerContext.store.snapshot(),
      { workspaceId: auth.workspaceId, projectId: input.projectId },
      "hub.evaluate_skill_forge",
      declaredField
    )) {
      // Refuse loudly rather than drop the declaration and record the evaluator's own
      // sentence under the caller's name — that swallow is exactly SKR-19.
      throw new Error(
        `hub_skill_forge requires a governed catalog row that advertises ${declaredField}; `
        + "until migration 20260912010000 is applied, declare the closeout with hub_hook_event at Stop."
      );
    }
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.evaluate_skill_forge", {
      projectId: input.projectId,
      surface: input.surface,
      sessionId: input.sessionId,
      task: input.task,
      loadedSkillNames: input.loadedSkillNames,
      toolCallCount: input.toolCallCount,
      sourceReceiptIds: input.sourceReceiptIds,
      observations: input.observations,
      workflowSummary: input.workflowSummary,
      correction: input.correction,
      errorRecovery: input.errorRecovery,
      integrationPattern: input.integrationPattern,
      repoConvention: input.repoConvention,
      explicitHumanRequest: input.explicitHumanRequest,
      // Both carriers come from the validated declaration, never from raw input. An
      // undeclared closeout is `undefined`, which normalizeGovernedMcpToolInput drops
      // before the router sees it — so a narrow catalog row is never handed a key.
      noSkillReason: declaredCloseout.noSkillReason,
      skillCloseoutUnavailable: declaredCloseout.skillCloseoutUnavailable
    });
  },
  { hydrationTwin: "hub_evaluate_skill_forge" }
);


registerTool(
  "hub_run_skill_forge_aggregation",
  "Run the no-LLM Skill Forge nightly aggregation loop for a workspace/project and persist emitted clusters.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedSkillIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.run_skill_forge_aggregation", {
      projectId: input.projectId
    });
  }
);


registerTool(
  "hub_dismiss_forge_recommendation",
  "Dismiss a pending Skill Forge recommendation with an audited reason; routes through feedback tuning.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    recommendationId: z.string(),
    expectedRevision: z.number().int().nonnegative().optional(),
    reason: z.string(),
    signalKind: skillSignalKindSchema.default("tool-sequence"),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedSkillIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.dismiss_forge_recommendation", {
      projectId: input.projectId,
      recommendationId: input.recommendationId,
      expectedRevision: input.expectedRevision,
      reason: input.reason,
      signalKind: input.signalKind,
    });
  }
);


registerTool(
  "hub_record_skill_forge_feedback",
  "Persist human feedback for a Skill Forge cluster/candidate and return the updated signal weights and merge threshold.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    clusterId: z.string().optional(),
    candidateId: z.string().optional(),
    signalKind: skillSignalKindSchema.default("tool-sequence"),
    verdict: skillForgeFeedbackVerdictSchema.default("approved"),
    reasonCode: z.string().optional(),
    mergeThreshold: z.number().min(0).max(1).optional(),
    observedLift: z.number().min(0).max(1).optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedSkillIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.record_skill_forge_feedback", {
      projectId: input.projectId,
      clusterId: input.clusterId,
      candidateId: input.candidateId,
      signalKind: input.signalKind,
      verdict: input.verdict,
      reasonCode: input.reasonCode,
      mergeThreshold: input.mergeThreshold,
      observedLift: input.observedLift
    });
  }
);


registerTool(
  "hub_validate_skill_package",
  "Validate a generated skill package before persisting it. Checks name, size, support-file paths, and secret-looking content.",
  {
    workspaceId: z.string().optional(),
    actorId: z.string().optional(),
    name: z.string(),
    description: z.string().optional(),
    content: z.string().optional(),
    trustLevel: z.enum(["allowlisted", "marketplace", "unknown"]).optional(),
    supportFiles: z
      .array(
        z.object({
          path: z.string(),
          kind: z.enum(["reference", "template", "script", "asset"]),
          purpose: z.string(),
          content: z.string().optional(),
          sourceReceiptIds: z.array(z.string()).optional()
        })
      )
      .optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    authenticateMcpRequest(input);
    return jsonResponse(validateSkillPackage({
      name: input.name,
      description: input.description,
      content: input.content,
      trustLevel: input.trustLevel,
      supportFiles: input.supportFiles
    }));
  }
);


registerTool(
  "hub_install_skill",
  "Promote a staged skill candidate to active and surface its discovered-path location (.agents/skills/<slug>/SKILL.md) + verbatim authored body for the agent to write. Requires admin.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    skillId: z.string(),
    reason: z.string().optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedSkillIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.install_skill", {
      projectId: input.projectId,
      skillId: input.skillId,
      reason: input.reason
    });
  }
);


registerTool(
  "hub_plan_skill_curation",
  "Plan Hermes-style lifecycle cleanup for agent-created skills. Human-authored and pinned skills are untouched; archive is reversible.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    staleAfterDays: z.number().int().positive().optional(),
    archiveAfterDays: z.number().int().positive().optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const actorId = auth.actorId;
    if (!actorId) throw new Error("hub_plan_skill_curation requires an actor (pass actorId or a hub token bound to an actor).");
    const snapshot = handlerContext.store.snapshot();
    // Same readership as hub_skill_list: a skill (or its usage row) the caller cannot load is not
    // named in the plan.
    const readable = new Set(
      snapshot.skills
        .filter((skill) => isSkillLoadableByActor({ dataset: snapshot, workspaceId: auth.workspaceId, projectId: input.projectId, actorId, skill }))
        .map((skill) => skill.id)
    );
    const result = planSkillCuration({
      dataset: {
        ...snapshot,
        skills: snapshot.skills.filter((skill) => readable.has(skill.id)),
        skillUsage: snapshot.skillUsage.filter((usage) => readable.has(usage.skillId))
      },
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      staleAfterDays: input.staleAfterDays,
      archiveAfterDays: input.archiveAfterDays
    });

    return jsonResponse(result);
  }
);

registerTool(
  "hub_list_skill_improvements",
  "List actionable skill improvement recommendations by default. Pass status to audit resolved or dismissed rows. Verdict is always null; the agent decides what to do.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    status: z.enum(["open", "in-progress", "resolved", "dismissed"]).optional(),
    limit: z.number().int().positive().optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const dataset = handlerContext.store.snapshot();
    const improvements = listSkillImprovements(dataset, {
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      status: input.status,
      limit: input.limit
    });
    // ISO-2: project cross-seat evidence through the SEC-05A seat audience model, as frames do.
    const viewer = resolveSkillEvidenceViewer(dataset, {
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId
    });
    return jsonResponse({ improvements: projectSkillImprovementsForViewer(dataset, improvements, viewer) });
  }
);

registerTool(
  "hub_resolve_skill_improvement",
  "Mark a skill improvement resolved or dismissed. Resolved requires a recorded skill contribution; dismissed requires a reason.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    id: z.string(),
    resolution: z.enum(["resolved", "dismissed"]),
    reason: z.string().optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedSkillIdentity(input);
    if (input.resolution === "dismissed" && !input.reason?.trim()) {
      throw new Error("Dismissal requires a reason.");
    }
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.resolve_skill_improvement", {
      projectId: input.projectId,
      id: input.id,
      resolution: input.resolution,
      reason: input.reason
    });
  }
);


registerTool(
  "hub_record_skill_contribution",
  "Record an evidence-first skill contribution. Attaches a co-author for exact duplicates, a variant for same canonical key, or a new umbrella. No silent overwrite.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    name: z.string(),
    content: z.string(),
    description: z.string().optional()
      .describe("Skill description this contribution writes. Subject to the authoring description budget; the previous description is read from the stored row, never from this field."),
    triggerReason: z.string().optional(),
    toolSequence: z.array(z.string()).optional(),
    compatibility: z.array(z.string()).optional(),
    supportFiles: z.array(z.string()).optional(),
    proposedResourceId: z.string().optional(),
    parentVersionId: z.string().optional(),
    sourceReceiptIds: z.array(z.string()).optional(),
    recommendationId: z.string().optional(),
    expectedRevision: z.number().int().nonnegative().optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedSkillIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.record_skill_contribution", {
      projectId: input.projectId,
      name: input.name,
      content: input.content,
      description: input.description,
      triggerReason: input.triggerReason,
      toolSequence: input.toolSequence,
      compatibility: input.compatibility,
      supportFiles: input.supportFiles,
      proposedResourceId: input.proposedResourceId,
      parentVersionId: input.parentVersionId,
      sourceReceiptIds: input.sourceReceiptIds,
      recommendationId: input.recommendationId,
      expectedRevision: input.expectedRevision
    });
  }
);

registerTool(
  "hub_merge_skills",
  "Merge duplicate skills into a new agent-authored staged skill. Sources become deprecated; activation waits for bounded private-lane promotion evidence or owner/admin approval.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    targetIds: z.array(z.string()).min(2),
    name: z.string(),
    description: z.string(),
    content: z.string(),
    sourceReceiptIds: z.array(z.string()).optional(),
    recommendationId: z.string().optional(),
    expectedRevision: z.number().int().nonnegative().optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedSkillIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.merge_skills", {
      projectId: input.projectId,
      targetIds: input.targetIds,
      name: input.name,
      description: input.description,
      content: input.content,
      sourceReceiptIds: input.sourceReceiptIds,
      recommendationId: input.recommendationId,
      expectedRevision: input.expectedRevision
    });
  }
);


registerTool(
  "hub_skill_rate",
  "Rate one skill for this session: helped|neutral|misled|stale plus an optional why. Use it to contradict a recorded verdict.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    slug: z.string(),
    outcome: z.enum(["helped", "neutral", "misled", "stale"]),
    why: z.string().optional(),
    // This transport tracks no session of its own, so the session is the caller's
    // to name: without it the hub cannot tell WHICH session the verdict corrects,
    // and the load->work join that reads it would silently score nothing.
    sessionId: z.string().optional(),
    runId: z.string().optional(),
    receiptIds: z.array(z.string()).optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedSkillIdentity(input);
    const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
    if (!sessionId) {
      throw new Error("hub_skill_rate requires sessionId: this transport tracks no session of its own.");
    }
    const snapshot = handlerContext.store.snapshot();
    const slug = slugifySkillName(input.slug);
    // Cumulative session loads, exactly as the closeout path computes them: a
    // helped/misled verdict only mints the causal pair when the skill really was
    // loaded in this session (applySkillOutcomesToDataset fails closed otherwise).
    const loaded = collectSessionLoadedSkillSlugs({
      hookEvents: snapshot.hookEvents,
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      sessionId,
      actorId: auth.actorId,
      surface: "mcp"
    });
    const receipt = createReceipt({
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      sessionId,
      toolName: "hub_skill_rate",
      riskLevel: "write",
      status: "executed",
      input: { slug, outcome: input.outcome, runId: input.runId },
      metadata: { slug, outcome: input.outcome }
    });
    const summary = applySkillOutcomesToDataset({
      dataset: snapshot,
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      skillOutcomes: [{
        slug,
        outcome: input.outcome,
        ...(input.why ? { note: input.why } : {}),
        ...(input.receiptIds?.length ? { receiptIds: input.receiptIds } : {})
      }],
      sessionId,
      runId: input.runId,
      sourceReceiptId: receipt.id,
      loadedSkillSlugs: loaded.slugs,
      // DEC0924-C-NEW-2: the explicit rating channel, labeled so it wins over an observed closeout row.
      evidenceKind: "explicit_rating"
    });
    if (!summary || summary.applied.length === 0) {
      return jsonResponse({
        recorded: false,
        slug,
        reason: `No readable skill "${slug}" in this scope.`,
        ignored: summary?.ignored ?? []
      });
    }
    // Same persistence unit the closeout path writes (host-integration.ts): usage
    // record, outcome event, then the causal attribution events.
    const storedReceipt = handlerContext.store.appendReceipt(receipt);
    for (const record of summary.records) handlerContext.store.appendSkillUsage(record, { forcePersist: true });
    for (const event of summary.events) handlerContext.store.appendSkillOutcomeEvent(event);
    const attributionEvents = summary.attributionEvents
      .map((event) => handlerContext.store.appendSkillAttributionEvent(event));
    const observations = summary.observations
      .map((observation) => handlerContext.store.appendSkillForgeObservation(observation));
    return jsonResponse({
      recorded: true,
      slug,
      outcome: input.outcome,
      applied: summary.applied,
      ignored: summary.ignored,
      outcomeEvents: summary.events,
      attributionEvents,
      observations,
      receipt: storedReceipt
    });
  },
  // Writes a hash-chained receipt on top of the read diet, so it reuses the
  // audited application-checkpoint diet (adds receipts to skills/skillUsage).
  { hydrationTwin: "hub_record_skill_application" }
);


registerTool(
  "hub_skill_doctor",
  "Per-skill usage, outcome and staleness for active skills; hub-tool references only (no repo paths from this transport). sessionId adds your session's closeout facts.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    slug: z.string().optional(),
    sessionId: z.string().optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedSkillIdentity(input);
    const snapshot = handlerContext.store.snapshot();
    const wanted = input.slug ? slugifySkillName(input.slug) : undefined;
    const readableAll = listSkills({
      dataset: snapshot,
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId
    });
    const readableIds = new Set(readableAll.map((skill) => skill.id));
    // Validated before any session evidence is read and before the receipt is appended: a
    // refused session costs nothing and records nothing.
    const sessionId = typeof input.sessionId === "string" && input.sessionId.trim() ? input.sessionId.trim() : undefined;
    const closeout = sessionId
      ? skillDoctorSessionCloseout({
          snapshot,
          store: handlerContext.store,
          workspaceId: auth.workspaceId,
          projectId: input.projectId,
          actorId: auth.actorId,
          sessionId,
          readableSlugs: new Set(readableAll.map((skill) => skill.slug))
        })
      : undefined;
    const readable = readableAll.filter((skill) => (wanted ? skill.slug === wanted : skill.status === "active"));
    const candidates = readable
      .map((record) => snapshot.skills.find((candidate) => candidate.id === record.id))
      .filter((candidate): candidate is SkillCandidate => Boolean(candidate));
    // Every name this surface can actually dispatch, INCLUDING one-release aliases:
    // a doctrine skill that still says hub_get_skill is not stale, it is one release
    // behind, and flagging it would manufacture a repair item for working text.
    const toolNames = new Set<string>([
      ...Object.keys(HUB_TOOL_DOMAIN_MAP),
      ...deprecatedToolAliasNames(),
      ...snapshot.tools.map((tool) => tool.name),
      ...snapshot.tools
        .map((tool) => tool.providerToolSlug)
        .filter((name): name is string => Boolean(name))
    ]);
    const findings = candidates.flatMap((skill) => analyzeSkillStaleness({ skill, toolNames }));
    const advisories = analyzeSkillDescriptionBudget(candidates);
    const skills = readable.map((record) => {
      const usage = snapshot.skillUsage.find((row) => row.skillId === record.id);
      return {
        slug: record.slug,
        skillId: record.id,
        status: record.status,
        scope: record.scope,
        bodySize: record.bodySize,
        viewCount: usage?.viewCount ?? 0,
        useCount: usage?.useCount ?? record.useCount,
        outcomes: usage?.outcomes ?? { helped: 0, neutral: 0, misled: 0, stale: 0 },
        ...(usage?.lastUsedAt ? { lastUsedAt: usage.lastUsedAt } : {}),
        ...(usage?.lastOutcomeAt ? { lastOutcomeAt: usage.lastOutcomeAt } : {}),
        findings: findings.filter((finding) => finding.skillId === record.id).length
      };
    });
    const ratingDrought = await assessSkillRatingDroughtWithStoreCounts({
      store: handlerContext.store,
      dataset: snapshot,
      scope: { workspaceId: auth.workspaceId, projectId: input.projectId },
      now: new Date().toISOString(),
      outcomeEventsHydrated: !hasSupabaseRuntimeEnv() || schemaV2WritesEnabled(),
      // A repair on a skill the caller cannot load is neither counted nor named in the alarm.
      isSkillReadable: (skillId) => readableIds.has(skillId)
    });
    const receipt = handlerContext.store.appendReceipt(createReceipt({
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      toolName: "hub_skill_doctor",
      riskLevel: "read",
      status: "executed",
      input: { slug: wanted, skillCount: skills.length, ...(closeout ? { sessionId: closeout.sessionId } : {}) },
      // The closeout section joins the attested output only when it was asked for, so a
      // no-session call hashes exactly what it hashed before.
      outputHash: sha256({
        findings,
        advisories,
        ratingDrought: skillRatingDroughtDigest(ratingDrought),
        ...(closeout ? { closeout } : {})
      })
    }));
    return jsonResponse({
      skills,
      findings,
      advisories,
      ...(closeout ? { closeout } : {}),
      ratingDrought,
      // Which probes actually ran: this transport has no repo checkout and no CLI
      // verb registry, so a missing-path/dead-command finding cannot be honest here.
      probes: { hubTools: true, repoPaths: false, cliVerbs: false },
      receipt
    });
  },
  { hydrationTwin: "hub_record_skill_application" }
);


// One-release aliases for the nine renamed public names (DESIGN §10 A9). Each is
// dispatch-only: absent from tools/list and the published schema, resolved to its
// canonical before any domain/hydration lookup, and every response it returns
// carries `_deprecated: { alias, use, removeAfter }`.
registerToolAlias("hub_get_skill", "hub_skill_get");
registerToolAlias("hub_find_skill", "hub_skill_find");
registerToolAlias("hub_use_skill", "hub_skill");
registerToolAlias("hub_list_skills", "hub_skill_list");
registerToolAlias("hub_propose_skill", "hub_skill_save");
registerToolAlias("hub_add_skill", "hub_skill_save");
registerToolAlias("hub_evaluate_skill_forge", "hub_skill_forge");
// The plan twin IMPOSES dryRun: a plan verb must never be able to apply.
registerToolAlias("hub_plan_skill_sync", "hub_skill_sync", { inputOverride: { dryRun: true } });
registerToolAlias("hub_apply_skill_sync", "hub_skill_sync", { inputOverride: { dryRun: false } });

}
