import { CliInputError } from "../../cli-problem.js";
import { hostFlowlyPathOptions, type FlowlyPathOptions } from "../../skill-roots.js";
import { homedir } from "node:os";
import {
  applySkillOutcomesToDataset,
  collectSessionLoadedSkillSlugs,
  createReceiptLinkedSkillApplicationCheckpoint,
  createSkillServeBoundaryCheckpoint,
  createReceipt,
  createSkillCandidate,
  findSkills,
  getSkill,
  incrementRetrievalUsage,
  isReservedSkillVerbName,
  isSkillLoadableByActor,
  listSkills,
  normalizeImportedSkill,
  planSkillUsageIncrement,
  prepareSkillResolutionSnapshot,
  recordToolEnrichmentFeedback,
  resolveSkillForUse,
  resolveSkillSearchAnnPlan,
  sha256,
  skillOutcomeValues,
  skillStatusReadRank,
  slugifySkillName,
  summarizeSkillReadRecord,
  summarizeSkillSearchAnnPlan,
  toolEnrichmentFacets,
  type HubDataset,
  type HubStore,
  type ImportSurface,
  type RetrievalUsageRecord,
  type SkillAttributionEvent,
  type SkillCandidate,
  type SkillListSummary,
  type SkillReadRecord,
  type ToolEnrichmentFacet,
  type ToolEnrichmentFeedbackVerdict,
  type UUID
} from "@serai/core";
import { scanImportableSkills } from "../../import-scan.js";
import { parseUsedRetrievalItems, resolveNowFlag } from "../../cli-validators.js";
import {
  type SkillsCommandContext,
  type HydrationDegradeReadableStore,
  type TargetedSkillReadStore,
  strayPositionalAfterFlag,
  positionalAfterFlagRefusal,
  skillPositionals,
  positionalSkillValue,
  skillFlagArgv,
  lastHarnessSession,
  lastHarnessSessionForProject
} from "./context.js";

/**
 * Skills verbs that READ or USE a skill: the `hub skill` read router, get/use/apply/list/find,
 * the `skill rate` correction verb, and the enrichment-feedback loop. Each verb is the former
 * `handleSkillsCommand` case body, moved verbatim behind the {@link SkillsCommandContext} the
 * dispatcher (`../skills.ts`) builds once per call.
 */

interface SkillsDegradedMarker {
  facets: string[];
  reason: string;
  retryHint: string;
}

const SKILL_NOT_FOUND_HINT = "hub skill-find --query \"<your task>\" to search by intent; hub skill-list --json to enumerate; local file may exist at .agents/skills/<slug>/SKILL.md";

function skillsDegradedMarker(runtimeStore: HubStore): SkillsDegradedMarker | undefined {
  const degraded = (runtimeStore as HydrationDegradeReadableStore).lastHydrationDegrade;
  return degraded?.facets?.includes("skills")
    ? {
        facets: ["skills"],
        reason: degraded.reason ?? "refresh_degraded",
        retryHint: "Retry after hub hydration recovers, or use a narrower skill-get when possible."
      }
    : undefined;
}

function localSkillReadRecords(input: {
  homeDir: string;
  workspaceId: UUID;
  projectId?: UUID;
  surface?: ImportSurface;
  now?: string;
} & FlowlyPathOptions): SkillReadRecord[] {
  return scanImportableSkills(input.homeDir, input.surface, input)
    .map((scanned) => normalizeImportedSkill({
      scanned,
      workspaceId: input.workspaceId,
      now: input.now
    }))
    .filter((result): result is Extract<typeof result, { ok: true }> => result.ok)
    .map((result): SkillReadRecord => {
      const skill = result.candidate;
      return {
        id: `local_${sha256(`${skill.sourcePath}:${skill.contentSha}`).slice(0, 24)}`,
        name: skill.name,
        slug: skill.slug,
        description: skill.description,
        triggerReason: skill.triggerReason,
        scope: input.projectId ? "project" : "global",
        status: "active",
        body: skill.rawBody,
        bodySize: Buffer.byteLength(skill.rawBody, "utf8"),
        version: skill.version === undefined ? "0.1.0" : String(skill.version),
        provenance: "imported:local-file",
        contentHash: skill.contentSha,
        sourceOfTruth: "local-file",
        sourcePath: skill.sourcePath,
        useCount: 0
      };
    });
}

function skillReadSlug(skill: Pick<SkillReadRecord, "name">): string {
  return slugifySkillName(skill.name);
}

function mergeHubAndLocalSkill(hub: SkillReadRecord | undefined, local: SkillReadRecord | undefined): SkillReadRecord | undefined {
  if (!hub) return local;
  if (!local) return hub;
  return {
    ...local,
    id: hub.id,
    scope: hub.scope,
    status: hub.status,
    useCount: hub.useCount,
    lastUsedAt: hub.lastUsedAt,
    lineage: hub.lineage,
    drift: hub.contentHash !== local.contentHash
  };
}

function skillMatchesRequest(skill: SkillReadRecord, requested: string): boolean {
  const needle = requested.trim();
  if (!needle) return false;
  return skill.id === needle || skill.name === needle || skillReadSlug(skill) === slugifySkillName(needle);
}

function unionSkillList(hubSkills: SkillReadRecord[], localSkills: SkillReadRecord[]): SkillReadRecord[] {
  const bySlug = new Map<string, { hub?: SkillReadRecord; local?: SkillReadRecord }>();
  for (const hub of hubSkills) {
    const slug = skillReadSlug(hub);
    const current = bySlug.get(slug);
    const preferredHub = !current?.hub || skillStatusReadRank(hub.status) < skillStatusReadRank(current.hub.status)
      ? hub
      : current.hub;
    bySlug.set(slug, { ...current, hub: preferredHub });
  }
  for (const local of localSkills) bySlug.set(skillReadSlug(local), { ...(bySlug.get(skillReadSlug(local)) ?? {}), local });
  return [...bySlug.values()]
    .map(({ hub, local }) => mergeHubAndLocalSkill(hub, local))
    .filter((skill): skill is SkillReadRecord => Boolean(skill))
    .sort((left, right) => {
      const lifecycleRank = skillStatusReadRank(left.status) - skillStatusReadRank(right.status);
      if (lifecycleRank !== 0) return lifecycleRank;
      if (right.useCount !== left.useCount) return right.useCount - left.useCount;
      return left.name.localeCompare(right.name);
    });
}

function unionSkillSummaries(hubSkills: SkillListSummary[], localSkills: SkillListSummary[]): SkillListSummary[] {
  const bySlug = new Map<string, { hub?: SkillListSummary; local?: SkillListSummary }>();
  for (const hub of hubSkills) {
    const current = bySlug.get(hub.slug);
    const preferredHub = !current?.hub || skillStatusReadRank(hub.status) < skillStatusReadRank(current.hub.status)
      ? hub
      : current.hub;
    bySlug.set(hub.slug, { ...current, hub: preferredHub });
  }
  for (const local of localSkills) bySlug.set(local.slug, { ...(bySlug.get(local.slug) ?? {}), local });
  return [...bySlug.values()]
    .map(({ hub, local }) => {
      if (!hub) return local;
      if (!local) return hub;
      const merged: SkillListSummary = {
        ...hub,
        ...local,
        id: hub.id,
        scope: hub.scope,
        status: hub.status,
        useCount: hub.useCount,
        lastUsedAt: hub.lastUsedAt
      };
      delete merged.drift;
      if (hub.bodySize !== null && local.bodySize !== null && hub.bodySize !== local.bodySize) {
        merged.drift = true;
      }
      return merged;
    })
    .filter((skill): skill is SkillListSummary => Boolean(skill))
    .sort((left, right) => {
      const lifecycleRank = skillStatusReadRank(left.status) - skillStatusReadRank(right.status);
      if (lifecycleRank !== 0) return lifecycleRank;
      if (right.useCount !== left.useCount) return right.useCount - left.useCount;
      return left.name.localeCompare(right.name) || left.id.localeCompare(right.id);
    });
}

function flagProvided(argv: readonly string[], name: string): boolean {
  return argv.some((arg) => arg === `--${name}` || arg.startsWith(`--${name}=`));
}

function boundedSkillLimit(command: "skill-list" | "skill-find", flags: Record<string, unknown>, argv: readonly string[]): number {
  const maximum = command === "skill-list" ? 200 : 20;
  const fallback = command === "skill-list" ? 50 : 10;
  const value = flagProvided(argv, "limit") ? Number(flags.limit) : fallback;
  if (!Number.isInteger(value) || value < 1 || value > maximum) {
    throw new Error(`${command} --limit must be an integer between 1 and ${maximum}.`);
  }
  return value;
}

/**
 * The sub-verb index `hub skill` prints when it has nothing to resolve. A read with no argument
 * must never fall through to a write, and it must not cost the agent a second round-trip to
 * discover the eight names either.
 */
function skillVerbIndexPayload(note?: string): Record<string, unknown> {
  return {
    verb: "skill",
    subcommands: [
      { name: "get", usage: "hub skill get <slug>", description: "Read one skill by slug." },
      { name: "save", usage: "hub skill save <slug> --contentFile -", description: "Save an authored SKILL.md body." },
      { name: "rate", usage: "hub skill rate <slug> misled|stale --why \"<text>\"", description: "Correct an inferred verdict." },
      { name: "find", usage: "hub skill find <query>", description: "Ranked search." },
      { name: "sync", usage: "hub skill sync [--pull] [--apply]", description: "Reconcile on-disk skills with the hub." },
      { name: "forge", usage: "hub skill forge --session <id>", description: "Session closeout verdict." },
      { name: "list", usage: "hub skill list", description: "Enumerate skills in scope." },
      { name: "doctor", usage: "hub skill doctor", description: "Per-skill staleness." }
    ],
    hint: "hub skill <slug> loads one skill; hub skill \"<task>\" searches. Reserved sub-verb names are reachable as skills only through hub skill get <slug>.",
    ...(note ? { note } : {})
  };
}

/**
 * The session `skill rate` writes against when `--session` is absent (SKR-42-FU3).
 *
 * Bound to a project it is the doctor's default ({@link lastHarnessSessionForProject}): the newest
 * session that is this project's or global-only, never one whose project rows belong to another
 * project. Unbound, it stays the newest hook event the harness recorded for this actor/surface.
 */
function defaultRateSessionId(
  snapshot: Pick<HubDataset, "hookEvents">,
  scope: { workspaceId: string; projectId?: string; actorId: string; surface?: string }
): string | undefined {
  const { projectId, ...unscoped } = scope;
  return (projectId
    ? lastHarnessSessionForProject(snapshot, { ...unscoped, projectId })
    : lastHarnessSession(snapshot, unscoped))?.sessionId;
}

function editDistance(left: string, right: string): number {
  const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
    const current = [leftIndex];
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
      current[rightIndex] = Math.min(
        current[rightIndex - 1]! + 1,
        previous[rightIndex]! + 1,
        previous[rightIndex - 1]! + (left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1)
      );
    }
    previous.splice(0, previous.length, ...current);
  }
  return previous[right.length]!;
}

function nearestSkillSlugs(requested: string, slugs: readonly string[]): string[] {
  const needle = slugifySkillName(requested);
  return [...new Set(slugs)]
    .sort((left, right) => editDistance(needle, left) - editDistance(needle, right) || left.localeCompare(right))
    .slice(0, 3);
}

// P2.A5: CLI twin of hub_record_enrichment_feedback — closes the usage-feedback loop
// for filesystem surfaces. A `useful` verdict carrying --usedItems (sourceKind+sourceId
// pairs from the frame's retrieval.items) increments the workspace usage aggregates
// that feed the bounded retrieval ranking boost.
export async function runEnrichmentFeedback(ctx: SkillsCommandContext): Promise<unknown> {
  const { flags, runtimeStore, workspaceId, projectId, actorId } = ctx;
  if (!flags.trace) throw new Error("enrichment-feedback requires --trace <traceId>.");
  if (!flags.verdict) throw new Error("enrichment-feedback requires --verdict <useful|missing|stale|wrong|too_slow>.");
  const verdicts: ToolEnrichmentFeedbackVerdict[] = ["useful", "missing", "stale", "wrong", "too_slow"];
  const verdict = String(flags.verdict) as ToolEnrichmentFeedbackVerdict;
  if (!verdicts.includes(verdict)) {
    throw new CliInputError(`Unknown enrichment-feedback verdict "${String(flags.verdict)}". Expected one of: ${verdicts.join(", ")}`);
  }
  const component = flags.component ? String(flags.component) as ToolEnrichmentFacet : undefined;
  if (component && !toolEnrichmentFacets.includes(component)) {
    throw new CliInputError(`Unknown enrichment-feedback component "${String(flags.component)}". Expected one of: ${toolEnrichmentFacets.join(", ")}`);
  }
  const usedItems = flags.usedItems ? parseUsedRetrievalItems(String(flags.usedItems)) : undefined;
  const result = recordToolEnrichmentFeedback({
    workspaceId,
    projectId,
    actorId,
    sessionId: flags.session ? String(flags.session) : undefined,
    traceId: String(flags.trace),
    component,
    verdict,
    comment: flags.comment ? String(flags.comment) : undefined,
    goalId: flags.goal ? String(flags.goal) : undefined,
    retrievalReceiptId: flags.retrievalReceipt ? String(flags.retrievalReceipt) : undefined,
    contextSnapshotId: flags.contextSnapshotId ? String(flags.contextSnapshotId) : undefined,
    sourceReceiptId: flags.sourceReceipt ? String(flags.sourceReceipt) : undefined,
    usedItems
  });
  // Only `useful` increments — negative verdicts must never push a source up.
  let retrievalUsage: RetrievalUsageRecord[] | undefined;
  if (verdict === "useful" && result.feedback.usedItems?.length) {
    retrievalUsage = incrementRetrievalUsage({
      existing: runtimeStore.snapshot().retrievalUsage,
      workspaceId,
      items: result.feedback.usedItems,
      usedAt: result.feedback.createdAt
    });
  }
  result.feedback = runtimeStore.appendToolEnrichmentFeedback(result.feedback);
  result.receipt = runtimeStore.appendReceipt(result.receipt);
  retrievalUsage = retrievalUsage?.map((record) => runtimeStore.appendRetrievalUsage(record));

  return retrievalUsage ? { ...result, retrievalUsage } : result;
}

// A14/D9: `hub skill` is a READ. A positional that resolves to an exact slug loads the body
// and mints the load row; anything else is a query; nothing at all prints the sub-verb index.
// It NEVER proposes a candidate — that is the trap this verb used to be
// (`hub skill find deploy` minted `agent-generated-skill`; W2 seam map §1).
export async function runSkill(ctx: SkillsCommandContext): Promise<unknown> {
  const { argv, input, flags, runtimeStore, workspaceId, projectId, actorId, dispatch } = ctx;
  // SKR-47, same guard `skill:save`/`skill:rate` already carry (SKR-34) — `"skill"` was
  // already in SKILL_LEADING_POSITIONAL_COMMANDS and simply had no caller here. Read-only, so
  // the harm is a silently WRONG answer rather than a wrong write: `hub skill --json <slug>`
  // dropped the slug in flag land, leaving neither a request nor a query, and the verb
  // answered the sub-verb index as if nothing had been typed.
  const strayToken = strayPositionalAfterFlag(argv, "skill");
  if (strayToken) {
    return {
      verb: "skill",
      found: false,
      ...positionalAfterFlagRefusal("skill", strayToken, "hub skill <slug-or-query> [--json]")
    };
  }
  const positional = positionalSkillValue(argv, "skill");
  if (positional && isReservedSkillVerbName(positional)) {
    return skillVerbIndexPayload(
      `"${positional}" is a reserved sub-verb. To read a SKILL whose slug is "${positional}", run \`hub skill get ${positional}\`.`
    );
  }
  const requested = flags.skillId
    ? String(flags.skillId)
    : flags.name
      ? String(flags.name)
      : positional;
  const query = flags.query ? String(flags.query).trim() : undefined;
  if (!requested && !query) return skillVerbIndexPayload();
  const flagArgv = skillFlagArgv(argv, "skill");
  if (requested) {
    // EXACT or nothing. A hub row is served through `skill-use`, which is the verb that mints
    // the `hub_use_skill` load row; a local-file-only skill is served through `skill-get`'s
    // hub+disk merge. Never a fuzzy best-match load: `resolveSkillForUse(query)` would fall
    // back to the top search hit, and silently loading the wrong body is worse than a list.
    const resolutionSnapshot = await prepareSkillResolutionSnapshot({
      store: runtimeStore as HubStore & TargetedSkillReadStore,
      workspaceId,
      projectId,
      actorId,
      skillId: requested
    });
    const exactHubSkill = resolutionSnapshot.skills.find((candidate) =>
      candidate.workspaceId === workspaceId &&
      (candidate.scope === "global" || candidate.projectId === projectId) &&
      (candidate.id === requested || slugifySkillName(candidate.name) === slugifySkillName(requested))
    );
    if (exactHubSkill) {
      // `skill-use` re-resolves through `resolveSkillForUse`, so its audience check — not this
      // lookup — remains the authority on whether the body may be served.
      const used = await dispatch({
        ...input,
        command: "skill-use",
        flags: { ...flags, skillId: exactHubSkill.id, query: undefined },
        argv: ["skill-use", ...flagArgv]
      }) as Record<string, unknown> & { found?: boolean };
      if (used.found === true) return { verb: "skill", mode: "load", ...used };
    }
    const loaded = await dispatch({
      ...input,
      command: "skill-get",
      argv: ["skill-get", requested, ...flagArgv]
    }) as { skill?: SkillReadRecord; attributionEvents?: SkillAttributionEvent[]; degraded?: SkillsDegradedMarker };
    if (loaded.skill) {
      return {
        verb: "skill",
        mode: "load",
        found: true,
        skill: loaded.skill,
        attributionEvents: loaded.attributionEvents ?? [],
        ...(loaded.degraded ? { degraded: loaded.degraded } : {})
      };
    }
  }
  const searchText = query ?? requested!;
  const searched = await dispatch({
    ...input,
    command: "skill-find",
    flags: { ...flags, query: searchText },
    argv: ["skill-find", searchText, ...flagArgv]
  }) as Record<string, unknown>;
  return { verb: "skill", mode: "search", ...searched };
}

/**
 * Skill reads and `skill rate` accept every agent surface, not only import/sync surfaces. The
 * CLI validates the agent surface before dispatch; disk discovery narrows to an import surface
 * when one exists and otherwise covers every root. A Cursor or generic CLI caller can therefore
 * read scoped hub skills and local packages without being required to support skill sync.
 */
function localReadImportSurface(surface: unknown, assertImportSurface: (value: string) => ImportSurface): ImportSurface | undefined {
  if (!surface) return undefined;
  try {
    return assertImportSurface(String(surface));
  } catch {
    return undefined;
  }
}

// A14/S4: the ONE contradiction verb. Inferred verdicts are computed at read time and never
// persisted (§11 S4); this is how an agent overrides one, and it writes exactly one outcome.
export async function runSkillRate(ctx: SkillsCommandContext): Promise<unknown> {
  const { argv, flags, runtimeStore, workspaceId, projectId, actorId, requireActorForCommand, assertImportSurface } = ctx;
  // SKR-34, same class as `skill:save`: `hub skill rate --why "t" my-slug misled` used to
  // drop BOTH trailing tokens and then fail on a missing slug, or worse, rate whatever
  // `--slug` happened to carry. Name the token instead.
  const strayToken = strayPositionalAfterFlag(argv, "skill:rate");
  if (strayToken) {
    return {
      recorded: false,
      ...positionalAfterFlagRefusal("skill rate", strayToken, 'hub skill rate <slug> misled|stale --why "<text>"')
    };
  }
  const positionals = skillPositionals(argv, "skill:rate");
  const requestedSlug = flags.slug ? String(flags.slug) : positionals[0];
  const outcome = positionals[1];
  if (!requestedSlug) {
    throw new Error('skill rate requires a slug: hub skill rate <slug> misled|stale --why "<text>".');
  }
  if (!outcome) {
    throw new Error(`skill rate requires an outcome: ${skillOutcomeValues.join(" | ")}.`);
  }
  if (!(skillOutcomeValues as readonly string[]).includes(outcome)) {
    throw new CliInputError(`Unknown skill outcome "${outcome}". Expected one of: ${skillOutcomeValues.join(", ")}.`);
  }
  const why = flags.why
    ? String(flags.why)
    : flags.note
      ? String(flags.note)
      : positionals[2];
  const snapshot = runtimeStore.snapshot();
  const slug = slugifySkillName(requestedSlug);
  const scopedSkills = snapshot.skills.filter(
    (skill) =>
      skill.workspaceId === workspaceId &&
      (skill.scope === "global" || skill.projectId === projectId) &&
      skill.status !== "archived"
  );
  if (!scopedSkills.some((skill) => slugifySkillName(skill.name) === slug)) {
    // A rating is stored against a hub skill row. `skill-list` also shows skills that exist only on
    // disk (the closeout reminder names those too), so say that instead of "no such skill".
    const installedLocally = localSkillReadRecords({
      homeDir: flags.homeDir ? String(flags.homeDir) : homedir(),
      ...hostFlowlyPathOptions(flags.homeDir),
      workspaceId,
      projectId,
      surface: localReadImportSurface(flags.surface, assertImportSurface)
    }).some((skill) => skillReadSlug(skill) === slug);
    const suggestions = nearestSkillSlugs(requestedSlug, scopedSkills.map((skill) => slugifySkillName(skill.name)));
    if (installedLocally) {
      return {
        error: {
          code: "skill_not_found",
          skill: requestedSlug,
          message: `Skill "${requestedSlug}" is installed locally but not registered with the hub, so it cannot be rated yet.`,
          suggestions,
          hint: "hub skill sync --apply --surface <surface> registers skills from allowlisted roots (claude-code, hermes); other surfaces only queue an import proposal for approval. Re-run hub skill rate once it is registered."
        }
      };
    }
    return {
      error: {
        code: "skill_not_found",
        skill: requestedSlug,
        message: `No skill matched "${requestedSlug}".${suggestions.length > 0 ? ` Nearest slugs: ${suggestions.join(", ")}.` : ""}`,
        suggestions,
        hint: SKILL_NOT_FOUND_HINT
      }
    };
  }
  const surface = flags.surface ? String(flags.surface) : undefined;
  const sessionId = flags.session
    ? String(flags.session)
    : defaultRateSessionId(snapshot, { workspaceId, projectId, actorId, surface });
  if (!sessionId) {
    throw new Error(
      "skill rate could not resolve a session for this actor/surface from the hook-event ledger; pass --session <session-id>."
    );
  }
  const now = resolveNowFlag(flags.now, "skill rate");
  const loaded = collectSessionLoadedSkillSlugs({
    hookEvents: snapshot.hookEvents,
    workspaceId,
    projectId,
    sessionId,
    actorId,
    surface
  });
  // The receipt is minted BEFORE the outcome so the row can name it, the same order the
  // closeout path uses (`applyCloseoutSkillOutcomes` receives its receipt). An outcome that
  // cannot point at its own receipt is weaker evidence than one that can.
  const rateReceipt = createReceipt({
    workspaceId,
    projectId,
    actorId: requireActorForCommand(actorId, "skill rate"),
    sessionId,
    toolName: "hub_skill_rate",
    riskLevel: "write",
    status: "executed",
    completedAt: now,
    input: { slug, outcome, why, sessionId },
    outputHash: sha256({ slug, outcome, sessionId })
  });
  const summary = applySkillOutcomesToDataset({
    dataset: snapshot,
    workspaceId,
    projectId,
    actorId,
    skillOutcomes: [{ slug, outcome, ...(why ? { note: why } : {}) }],
    sessionId,
    runId: flags.runId ? String(flags.runId) : undefined,
    sourceReceiptId: rateReceipt.id,
    loadedSkillSlugs: loaded.slugs,
    // DEC0924-C-NEW-2: the rate verb is the explicit channel; its rows say so, and it wins over
    // the observed closeout row for this session and skill.
    evidenceKind: "explicit_rating",
    now
  });
  if (!summary) throw new Error(`skill rate could not record the "${outcome}" outcome for "${slug}".`);
  for (const record of summary.records) runtimeStore.appendSkillUsage(record, { forcePersist: true });
  for (const event of summary.events) runtimeStore.appendSkillOutcomeEvent(event);
  for (const event of summary.attributionEvents) runtimeStore.appendSkillAttributionEvent(event);
  rateReceipt.metadata = {
    ...(rateReceipt.metadata ?? {}),
    skillOutcomesApplied: summary.applied.length,
    skillOutcomesIgnored: summary.ignored.length
  };
  const receipt = runtimeStore.appendReceipt(rateReceipt);
  for (const observation of summary.observations) {
    runtimeStore.appendSkillForgeObservation(observation);
  }
  return {
    recorded: summary.applied.length > 0,
    slug,
    outcome,
    sessionId,
    why,
    applied: summary.applied,
    ignored: summary.ignored,
    receipt
  };
}

export async function runSkillGet(ctx: SkillsCommandContext): Promise<unknown> {
  const { command, argv, flags, runtimeStore, workspaceId, projectId, actorId, assertImportSurface } = ctx;
  if (flags.now !== undefined) {
    throw new Error(`${command} does not accept --now; skill load evidence uses the authoritative current time.`);
  }
  const snapshot = runtimeStore.snapshot();
  const positional = positionalSkillValue(argv, "skill-get");
  const requested = flags.skillId ? String(flags.skillId) : flags.name ? String(flags.name) : positional ?? "";
  const degraded = skillsDegradedMarker(runtimeStore);
  const targetedStore = runtimeStore as HubStore & TargetedSkillReadStore;
  const targeted = targetedStore.getSkillTargeted
    ? await targetedStore.getSkillTargeted({ workspaceId, projectId, actorId, requested })
    : undefined;
  const hubSkillById = targeted?.skill ?? getSkill({
    dataset: snapshot,
    workspaceId,
    projectId,
    actorId,
    skillId: requested
  });
  const hubSkill = hubSkillById ?? listSkills({
    dataset: snapshot,
    workspaceId,
    projectId,
    actorId
  }).find((item) => skillMatchesRequest(item, requested));
  if (targeted?.candidate && !snapshot.skills.some((candidate) => candidate.id === targeted.candidate!.id)) {
    // Read-through cache only: do not call appendSkillCandidate (which would enqueue a write).
    snapshot.skills.push(targeted.candidate);
  }
  const localSkills = localSkillReadRecords({
    homeDir: flags.homeDir ? String(flags.homeDir) : homedir(),
    ...hostFlowlyPathOptions(flags.homeDir),
    workspaceId,
    projectId,
    surface: localReadImportSurface(flags.surface, assertImportSurface)
  });
  const localSkill = localSkills.find((item) => skillMatchesRequest(item, requested));
  const skill = mergeHubAndLocalSkill(hubSkill, localSkill);
  if (!skill) {
    if (positional) {
      const suggestions = nearestSkillSlugs(requested, [
        ...(targeted?.summaries.map((summary) => summary.slug) ?? []),
        ...listSkills({ dataset: snapshot, workspaceId, projectId, actorId }).map((candidate) => candidate.slug),
        ...localSkills.map((candidate) => candidate.slug)
      ]);
      return {
        error: {
          code: "skill_not_found",
          skill: requested,
          message: `No skill matched "${requested}".${suggestions.length > 0 ? ` Nearest slugs: ${suggestions.join(", ")}.` : ""}`,
          suggestions,
          hint: SKILL_NOT_FOUND_HINT
        },
        ...(degraded ? { degraded } : {})
      };
    }
    return {
      error: {
        code: "skill_not_found",
        skill: requested,
        hint: SKILL_NOT_FOUND_HINT
      },
      ...(degraded ? { degraded } : {})
    };
  }
  const now = new Date().toISOString();
  const sessionId = flags.session ? String(flags.session) : undefined;
  const attributionEvents: SkillAttributionEvent[] = [];
  const servedHubSkill = skill.sourceOfTruth === "hub-store" ? hubSkill : undefined;
  // D5: record a lightweight read marker (view counter + per-actor/session view evidence)
  // so a later create-new-despite-match can prove this actor actually read the skill.
  if (servedHubSkill) {
    for (const record of planSkillUsageIncrement({
      dataset: snapshot,
      workspaceId,
      projectId,
      skillIds: [servedHubSkill.id],
      counter: "view",
      now,
      viewEvidence: { actorId, sessionId }
    })) {
      runtimeStore.appendSkillUsage(record);
    }
    const candidate = snapshot.skills.find((item) => item.id === servedHubSkill.id);
    if (candidate) {
      const checkpoint = createSkillServeBoundaryCheckpoint({
        dataset: runtimeStore.snapshot(),
        skill: candidate,
        actorId,
        servingProjectId: projectId,
        sourceKind: "skill_read",
        servePath: "skill-get",
        sessionId,
        occurredAt: now
      });
      if (checkpoint) attributionEvents.push(runtimeStore.appendSkillAttributionEvent(checkpoint));
    }
  }
  return { skill, attributionEvents, ...(degraded ? { degraded } : {}) };
}

export async function runSkillUse(ctx: SkillsCommandContext): Promise<unknown> {
  const { command, flags, runtimeStore, workspaceId, projectId, actorId } = ctx;
  if (flags.now !== undefined) {
    throw new Error(`${command} does not accept --now; skill load evidence uses the authoritative current time.`);
  }
  const query = flags.query ? String(flags.query) : undefined;
  const skillId = flags.skillId ? String(flags.skillId) : undefined;
  if (!skillId && !query?.trim()) throw new Error("skill-use requires --skillId or --query.");
  const degraded = skillsDegradedMarker(runtimeStore);
  const semantic = query
    ? await resolveSkillSearchAnnPlan({
      store: runtimeStore,
      workspaceId,
      projectId,
      actorId,
      query,
      limit: 1
    })
    : undefined;
  const snapshot = await prepareSkillResolutionSnapshot({
    store: runtimeStore as HubStore & TargetedSkillReadStore,
    workspaceId,
    projectId,
    actorId,
    skillId,
    query,
    annCandidates: semantic?.annCandidates
  });
  const skill = resolveSkillForUse({
    dataset: snapshot,
    workspaceId,
    projectId,
    actorId,
    skillId,
    query,
    annCandidates: semantic?.annCandidates
  });
  if (!skill) {
    return {
      found: false,
      skill: undefined,
      attributionEvents: [],
      ...(degraded ? { degraded } : {})
    };
  }
  const now = new Date().toISOString();
  const sessionId = flags.session ? String(flags.session) : undefined;
  const runId = flags.runId ? String(flags.runId) : undefined;
  const intent = flags.intent ? String(flags.intent) : undefined;
  for (const record of planSkillUsageIncrement({
    dataset: snapshot,
    workspaceId,
    projectId,
    skillIds: [skill.id],
    counter: "view",
    now,
    viewEvidence: { actorId, sessionId }
  })) {
    runtimeStore.appendSkillUsage(record);
  }
  for (const record of planSkillUsageIncrement({
    dataset: runtimeStore.snapshot(),
    workspaceId,
    projectId,
    skillIds: [skill.id],
    counter: "use",
    now
  })) {
    runtimeStore.appendSkillUsage(record);
  }
  // Body delivery is observable; applying it is not. The serve checkpoint is a load row
  // whose explicit applied=false state leaves skill-apply as the only applied writer.
  const checkpoint = createSkillServeBoundaryCheckpoint({
    dataset: runtimeStore.snapshot(),
    skill,
    actorId,
    servingProjectId: projectId,
    sourceKind: "hub_use_skill",
    servePath: "skill-use",
    sessionId,
    runId,
    occurredAt: now,
    metadata: { intent, query }
  });
  const attributionEvents = checkpoint
    ? [runtimeStore.appendSkillAttributionEvent(checkpoint)]
    : [];
  const readRecord = getSkill({
    dataset: runtimeStore.snapshot(),
    workspaceId,
    projectId,
    actorId,
    skillId: skill.id
  });
  return {
    found: true,
    skill: readRecord,
    attributionEvents,
    ...(semantic ? { semantic: summarizeSkillSearchAnnPlan(semantic) } : {}),
    ...(degraded ? { degraded } : {})
  };
}

export async function runSkillApply(ctx: SkillsCommandContext): Promise<unknown> {
  const { flags, runtimeStore, workspaceId, projectId, actorId } = ctx;
  const skillId = flags.skillId ? String(flags.skillId) : "";
  const sessionId = flags.session ? String(flags.session) : "";
  const receiptId = flags.receiptId ? String(flags.receiptId) : "";
  if (!skillId) throw new Error("skill-apply requires --skillId.");
  if (!sessionId) throw new Error("skill-apply requires --session.");
  if (!receiptId) throw new Error("skill-apply requires --receiptId.");
  const snapshot = await prepareSkillResolutionSnapshot({
    store: runtimeStore as HubStore & TargetedSkillReadStore,
    workspaceId,
    projectId,
    actorId,
    skillId
  });
  const skill = resolveSkillForUse({
    dataset: snapshot,
    workspaceId,
    projectId,
    actorId,
    skillId
  });
  if (!skill) {
    // The message is fixed text: the failure envelope runs it through the transient classifier, so
    // a repeated id such as `fix-timeout-handling` would turn this miss into a retryable outage.
    // The id travels in `skill`, which the classifier does not read. An unknown id and a skill the
    // actor cannot load get the same answer.
    throw Object.assign(new Error("Skill not found in scope."), {
      code: "skill_not_found",
      skill: skillId,
      hint: SKILL_NOT_FOUND_HINT
    });
  }
  const checkpoint = createReceiptLinkedSkillApplicationCheckpoint({
    dataset: snapshot,
    skill,
    actorId,
    sessionId,
    receiptId,
    runId: flags.runId ? String(flags.runId) : undefined,
    intent: flags.intent ? String(flags.intent) : undefined
  });
  const applicationEvent = runtimeStore.appendSkillAttributionEvent(checkpoint.applicationEvent);
  const receipt = runtimeStore.appendReceipt(createReceipt({
    workspaceId,
    projectId,
    actorId,
    sessionId,
    toolName: "hub_record_skill_application",
    riskLevel: "write",
    status: "executed",
    input: {
      skillId: skill.id,
      workReceiptId: checkpoint.workReceipt.id,
      loadEventId: checkpoint.loadEvent.id,
      runId: flags.runId ? String(flags.runId) : undefined,
      intent: flags.intent ? String(flags.intent) : undefined
    },
    outputHash: sha256(applicationEvent),
    metadata: {
      applicationEventId: applicationEvent.id,
      workReceiptId: checkpoint.workReceipt.id,
      loadEventId: checkpoint.loadEvent.id
    }
  }));
  return {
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
  };
}

export async function runSkillList(ctx: SkillsCommandContext): Promise<unknown> {
  const { argv, flags, runtimeStore, workspaceId, projectId, actorId, assertImportSurface } = ctx;
  const degraded = skillsDegradedMarker(runtimeStore);
  const limit = boundedSkillLimit("skill-list", flags, argv);
  const query = flags.query ? String(flags.query) : flags.name ? String(flags.name) : undefined;
  const localSkills = localSkillReadRecords({
    homeDir: flags.homeDir ? String(flags.homeDir) : homedir(),
    ...hostFlowlyPathOptions(flags.homeDir),
    workspaceId,
    projectId,
    surface: localReadImportSurface(flags.surface, assertImportSurface)
  }).filter((skill) => {
    if (flags.global && skill.scope !== "global") return false;
    if (!query?.trim()) return true;
    return [skill.name, skill.description, skill.triggerReason, skill.body]
      .join(" ")
      .toLowerCase()
      .includes(query.trim().toLowerCase());
  });
  const targetedStore = runtimeStore as HubStore & TargetedSkillReadStore;
  if (targetedStore.listSkillSummariesTargeted) {
    const hubSummaries = await targetedStore.listSkillSummariesTargeted({
      workspaceId,
      projectId,
      actorId,
      scope: flags.global ? "global" : undefined,
      query,
      limit: 200
    });
    return {
      skills: unionSkillSummaries(hubSummaries, localSkills.map(summarizeSkillReadRecord)).slice(0, limit),
      ...(degraded ? { degraded } : {})
    };
  }
  const hubSkills = listSkills({
    dataset: runtimeStore.snapshot(),
    workspaceId,
    projectId,
    actorId,
    scope: flags.global ? "global" : undefined,
    query
  });
  const merged = unionSkillList(hubSkills, localSkills).slice(0, limit);
  return {
    skills: merged.map(summarizeSkillReadRecord),
    ...(degraded ? { degraded } : {})
  };
}

export async function runSkillFind(ctx: SkillsCommandContext): Promise<unknown> {
  const { argv, flags, runtimeStore, workspaceId, projectId, actorId, assertImportSurface } = ctx;
  const positional = positionalSkillValue(argv, "skill-find");
  const query = flags.query ? String(flags.query).trim() : positional?.trim() ?? "";
  if (!query) throw new Error("skill-find requires --query <text> or a positional query.");
  const limit = boundedSkillLimit("skill-find", flags, argv);
  const targetedStore = runtimeStore as HubStore & TargetedSkillReadStore;
  const targeted = targetedStore.listSkillBodiesTargeted
    ? await targetedStore.listSkillBodiesTargeted({ workspaceId, projectId, actorId, limit: 200 })
    : undefined;
  const localSkills = localSkillReadRecords({
    homeDir: flags.homeDir ? String(flags.homeDir) : homedir(),
    ...hostFlowlyPathOptions(flags.homeDir),
    workspaceId,
    projectId,
    surface: localReadImportSurface(flags.surface, assertImportSurface)
  });
  const snapshot = runtimeStore.snapshot();
  const bySlug = new Map<string, SkillCandidate>();
  for (const candidate of targeted?.candidates ?? snapshot.skills) {
    // Apply the search's existing scope/audience/quarantine gates BEFORE namesakes collapse:
    // a retired or unreadable later row must not erase a live readable candidate. Keep the
    // final findSkills gate, eligible-row precedence, and local-file override below unchanged.
    const inScope = candidate.workspaceId === workspaceId &&
      (candidate.scope === "global" || Boolean(projectId && candidate.projectId === projectId));
    if (!inScope || !isSkillLoadableByActor({ dataset: snapshot, workspaceId, projectId, actorId, skill: candidate })) continue;
    bySlug.set(slugifySkillName(candidate.name), candidate);
  }
  for (const local of localSkills) {
    const candidate = createSkillCandidate({
      id: local.id,
      workspaceId,
      projectId,
      name: local.name,
      description: local.description,
      triggerReason: local.triggerReason,
      draftContent: local.body,
      draftManifest: { version: local.version },
      status: local.status,
      origin: "imported"
    });
    bySlug.set(local.slug, candidate);
  }
  const dataset = {
    ...snapshot,
    skills: [...bySlug.values()]
  };
  // Semantic ANN arm rides on top of the lean lexical union: candidates only
  // bias ranking; discovery output stays summary-shaped (bodies load via skill-use).
  const semantic = await resolveSkillSearchAnnPlan({
    store: runtimeStore,
    workspaceId,
    projectId,
    actorId,
    query,
    limit
  });
  const results = findSkills({ dataset, workspaceId, projectId, actorId, query, annCandidates: semantic.annCandidates, limit });
  return {
    // Search is discovery, including when a shared global --full flag is present. Bodies
    // load only through skill-get/skill-use, where each delivery receives a serve checkpoint.
    skills: results.map((result) => ({
      ...summarizeSkillReadRecord(result),
      score: result.score,
      basis: result.basis
    })),
    semantic: summarizeSkillSearchAnnPlan(semantic),
    query,
    ...(skillsDegradedMarker(runtimeStore) ? { degraded: skillsDegradedMarker(runtimeStore) } : {})
  };
}
