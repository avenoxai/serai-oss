import { resolveActorAccess } from "./access.js";
import {
  createForgeActionEvent,
  forgeRecommendationRevisionSnapshot
} from "./skill-forge/action-ledger.js";
import { createReceipt, sha256 } from "./receipt.js";
import { resolveSkillActivationPolicy, type SkillActivationMode } from "./skill-activation-policy.js";
import { evaluateAutonomousSkillPromotion } from "./skill-promotion-policy.js";
import { mergeSkillUsageRecordsForCandidate } from "./skill-forge/usage.js";
import {
  evaluateSkillBodyBudget,
  evaluateSkillDescriptionBudget,
  resolveSkillDescriptionChange,
  SkillDescriptionBudgetError,
  skillNameWithoutInvisibleCharacters,
  validateSkillCandidatePackage,
  type SkillBodyBudgetEvaluation,
  type SkillDescriptionBudgetEvaluation
} from "./skill-forge/validation.js";
import type { ReservedSkillVerbName } from "./skill-save.js";
import { approveSkillCandidate, createSkillCandidate, renderSkillMarkdown, slugifySkillName } from "./skills.js";
import { createResourceVersion } from "./versioning.js";
import type {
  ForgeActionEvent,
  HubDataset,
  ResourceVersionRecord,
  SkillCandidate,
  SkillSyncState,
  SkillPackageValidationFinding,
  SkillUsageRecord,
  ToolCallReceipt,
  UUID
} from "./types.js";

/**
 * The reserved `hub skill` sub-verb names, for the skill-row doors that sit on the slim hook
 * import graph (`mergeSkills` here, skill sync plan/apply in `skill-sync.ts`) and so cannot link
 * `skill-save.ts` at runtime: that edge adds thirteen core modules to every hook process, and a
 * module of its own would add one. It lives in this file, which is already on that graph.
 *
 * `skill-save.ts` owns the list (`reservedSkillVerbNames`). This is its compile-time mirror: the
 * `satisfies` clause fails the typecheck when a name is added to or removed from that list, and
 * `skill-reserved-slug-doors.test.ts` pins the two lists and the three refusal sentences as equal.
 * Keys are sorted, like the list they mirror.
 */
const RESERVED_SKILL_VERB_SLUGS = {
  doctor: true,
  find: true,
  forge: true,
  get: true,
  list: true,
  rate: true,
  rollback: true,
  save: true,
  sync: true
} as const satisfies Record<ReservedSkillVerbName, true>;

/** The mirrored list, in the order `reservedSkillVerbNames` renders. */
export const reservedSkillSlugMirror: readonly ReservedSkillVerbName[] =
  Object.keys(RESERVED_SKILL_VERB_SLUGS) as ReservedSkillVerbName[];

/**
 * The reserved sub-verb a name claims, or `undefined`: the slug the name resolves to, or, for a
 * name carrying characters a renderer does not show (a zero-width space, a soft hyphen, a bidi
 * mark), the slug of the name as it displays. `slugifySkillName` turns such a character into a
 * separator, so `sa<ZWSP>ve` slugs to `sa-ve` and would otherwise be stored reading as `save`.
 * The name is refused, never rewritten: no stored name gets a different slug from this.
 */
export function reservedSkillVerbSlugOfName(name: string): ReservedSkillVerbName | undefined {
  if (!name.trim()) return undefined;
  const visible = skillNameWithoutInvisibleCharacters(name);
  const slugs = [slugifySkillName(name), ...(visible !== name && visible.trim() ? [slugifySkillName(visible)] : [])];
  return slugs.find((slug): slug is ReservedSkillVerbName => Object.hasOwn(RESERVED_SKILL_VERB_SLUGS, slug));
}

/**
 * The reserved-slug rung for `mergeSkills` and skill sync: the reserved slug a name claims
 * ({@link reservedSkillVerbSlugOfName}) and the refusal sentence, or `undefined`. Same sentence as
 * `saveSkillBody` and `reservedAddSkillSlugRefusal` (`graph-mutations/handlers-intake.ts`).
 */
export function reservedSkillSlugRefusal(name: string): { slug: string; code: "reserved_slug"; reason: string; kinds: string[] } | undefined {
  const slug = reservedSkillVerbSlugOfName(name);
  if (!slug) return undefined;
  return {
    slug,
    code: "reserved_slug",
    reason: `"${slug}" is a reserved skill sub-verb (${reservedSkillSlugMirror.join(", ")}); a skill cannot claim that slug.`,
    kinds: ["reserved-slug"]
  };
}

export interface MergeSkillsInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  targetIds: UUID[];
  mergedName: string;
  mergedDescription: string;
  mergedBody: string;
  sourceReceiptIds?: UUID[];
  recommendationId?: UUID;
  expectedRevision?: number;
  sessionId?: UUID;
  now?: string;
}

export interface MergeSkillsResult {
  candidate: SkillCandidate;
  deprecatedSources: SkillCandidate[];
  repointedDuplicates: SkillCandidate[];
  usage: SkillUsageRecord;
  syncStates: SkillSyncState[];
  receipt: ToolCallReceipt;
  forgeActionEvent: ForgeActionEvent;
  versions: ResourceVersionRecord[];
  /**
   * S4 budget verdict for `mergedDescription`. Always present — a merge always writes a
   * description — and never `reject`, because a rejected merge throws instead of returning.
   * `warn` means the merge landed with an over-soft-budget description worth trimming.
   */
  descriptionBudget: SkillDescriptionBudgetEvaluation;
  /**
   * Body budget verdict for `mergedBody`. Advisory only — a merge NEVER refuses on size.
   *
   * A merged body is derived from skills the hub already accepted, and merging is precisely the
   * operation that produces long bodies: twelve shipped `serai-*` skills sit at 2,000-2,800 tokens,
   * so merging almost any two of them clears the 5,000-token reject budget. Refusing here turned
   * `hub skill-merge` into a verb that throws on its most ordinary input. The size is reported so
   * the operator can trim it; it is not a reason to lose the merge.
   */
  bodyBudget: SkillBodyBudgetEvaluation;
  /** Advisory findings for the merged result, e.g. a `size-limit` warn. Never blocking. */
  findings: SkillPackageValidationFinding[];
  policy: {
    activation: SkillActivationMode;
    mergedSkillStatus: SkillCandidate["status"];
    sourceStatus: "deprecated";
  };
}

export interface MergeSkillsStore {
  snapshot(): HubDataset;
  appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt;
  appendForgeActionEvent(event: ForgeActionEvent): ForgeActionEvent;
  appendResourceVersion(version: ResourceVersionRecord): ResourceVersionRecord;
  appendSkillCandidate(skill: SkillCandidate): SkillCandidate;
  appendSkillUsage(record: SkillUsageRecord): SkillUsageRecord;
  upsertSkillSyncState(state: SkillSyncState): SkillSyncState;
}

function inSkillScope(skill: SkillCandidate, workspaceId: UUID, projectId?: UUID): boolean {
  if (skill.workspaceId !== workspaceId) return false;
  if (skill.scope === "global") return true;
  return Boolean(projectId && skill.projectId === projectId);
}

function assertUniqueTargets(targetIds: UUID[]): UUID[] {
  const ids = targetIds.map((id) => id.trim()).filter(Boolean);
  const unique = Array.from(new Set(ids));
  if (unique.length < 2) throw new Error("mergeSkills requires at least two unique targetIds.");
  if (unique.length !== ids.length) throw new Error("mergeSkills targetIds must be unique.");
  return unique;
}

export function assertMergedSkillAuthoredBody(input: { mergedBody: string; sourceBodies: string[] }): void {
  const body = input.mergedBody.trim();
  if (!body) {
    throw new Error("mergeSkills requires agent-authored mergedBody; refusing to create an empty merged skill.");
  }
  for (const sourceBody of input.sourceBodies) {
    if (body === sourceBody.trim()) {
      throw new Error("mergeSkills mergedBody must not equal any source skill body verbatim.");
    }
  }
}

function unionReceiptIds(sources: SkillCandidate[], extra: UUID[] | undefined): UUID[] {
  const ids: UUID[] = [];
  const add = (id: unknown) => {
    if (typeof id === "string" && id.trim() && !ids.includes(id)) ids.push(id);
  };
  for (const source of sources) {
    for (const id of source.sourceReceiptIds) add(id);
    const evidenceIds = source.evidence?.sourceReceiptIds;
    if (Array.isArray(evidenceIds)) for (const id of evidenceIds) add(id);
  }
  for (const id of extra ?? []) add(id);
  return ids.slice(0, 10);
}

function sourceUsage(dataset: HubDataset, sourceIds: Set<UUID>): SkillUsageRecord[] {
  return dataset.skillUsage.filter((record) => sourceIds.has(record.skillId));
}

function mergedUsageRecord(candidate: SkillCandidate, records: SkillUsageRecord[], now: string): SkillUsageRecord {
  return mergeSkillUsageRecordsForCandidate(candidate, records, now, {
    mergedFrom: records.map((record) => record.skillId),
    sourceUsageRecordIds: records.map((record) => record.id),
    provenance: "mergeSkills"
  });
}

function versionBeforeMutation(
  store: MergeSkillsStore,
  input: MergeSkillsInput,
  skill: SkillCandidate,
  receiptId: UUID,
  changeSummary: string
): ResourceVersionRecord {
  const built = createResourceVersion({
    dataset: store.snapshot(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    resourceKind: "skill",
    resourceId: skill.id,
    resourceName: skill.name,
    operation: "update",
    snapshot: skill as unknown as Record<string, unknown>,
    changeSummary,
    sourceReceiptIds: [receiptId, ...(input.sourceReceiptIds ?? [])]
  });
  return store.appendResourceVersion(built.version);
}

export function mergeSkills(store: MergeSkillsStore, input: MergeSkillsInput): MergeSkillsResult {
  const now = input.now ?? new Date().toISOString();
  const targetIds = assertUniqueTargets(input.targetIds);
  const dataset = store.snapshot();
  forgeRecommendationRevisionSnapshot(dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    recommendationId: input.recommendationId,
    expectedRecommendationRevision: input.expectedRevision
  });
  const access = resolveActorAccess(dataset, input.workspaceId, input.actorId);
  if (!access.permissions.includes("admin")) {
    throw new Error("Merging skills requires an admin-capable agent identity.");
  }
  // A merged row must not claim a slug a `hub skill` sub-verb owns (`saveSkillBody`, the
  // `add_skill` graph mutation and the native executor refuse it too, with this sentence). After
  // the admin check, so a seat that may not merge learns nothing from the name, and before the
  // receipt, versions and candidate rows below, so a refused merge leaves no partial write.
  const reserved = reservedSkillSlugRefusal(input.mergedName);
  if (reserved) throw new Error(reserved.reason);

  const sources = targetIds.map((id) => {
    const skill = dataset.skills.find((item) => item.id === id && inSkillScope(item, input.workspaceId, input.projectId));
    if (!skill) throw new Error("A merge target was not found in this scope.");
    if (skill.status === "archived") throw new Error("An archived skill cannot be merged.");
    return skill;
  });
  assertMergedSkillAuthoredBody({ mergedBody: input.mergedBody, sourceBodies: sources.map(renderSkillMarkdown) });

  // S4 description budget. A merge mints a BRAND-NEW umbrella row (`createSkillCandidate` below
  // allocates a fresh id), so no stored row can supply a "previous" description and the change
  // context resolves to `new` — the full budget applies. Resolving it through the store seam
  // anyway is deliberate: it keeps the one supported constructor for an `update` change on the
  // read-before-write path, so a caller can never hand this seam a fabricated previous length,
  // and it stays correct if merge ever grows a merge-into-existing-skill mode.
  //
  // Consequence, and the point of enforcing here: a merged description is model-authored right
  // now, so over-cap source descriptions do NOT grandfather it. Without this, merge would be a
  // laundering path for exactly the write `recordSkillContribution` refuses.
  const descriptionBudget = evaluateSkillDescriptionBudget({
    description: input.mergedDescription,
    change: resolveSkillDescriptionChange({
      storedSkills: dataset.skills.filter((skill) => inSkillScope(skill, input.workspaceId, input.projectId)),
      targetSkillId: undefined
    })
  });
  // Evaluated before the receipt, versions, and candidate rows below, so a refused merge leaves
  // no partial write behind.
  if (descriptionBudget.status === "reject") throw new SkillDescriptionBudgetError(descriptionBudget);

  const validation = validateSkillCandidatePackage({
    name: input.mergedName,
    description: input.mergedDescription,
    // Same change context, so the package validator cannot disagree with the verdict above.
    descriptionChange: resolveSkillDescriptionChange({
      storedSkills: dataset.skills.filter((skill) => inSkillScope(skill, input.workspaceId, input.projectId)),
      targetSkillId: undefined
    }),
    triggerReason: `Merged from ${sources.map((skill) => skill.name).join(", ")}.`,
    draftContent: input.mergedBody,
    // The content contract is an AUTHORING opinion; a merged body is derived from already-accepted
    // skills, so size must not be able to refuse the merge. Safety still applies: secrets,
    // destructive commands and prompt injection are outside this guard and still throw below.
    contentContract: false
  });
  if (!validation.valid) {
    throw new Error(`mergeSkills mergedBody failed validation: ${validation.errors.join("; ")}`);
  }

  // Measured separately and reported, never thrown.
  const bodyBudget = evaluateSkillBodyBudget({ body: input.mergedBody });
  const findings: SkillPackageValidationFinding[] = bodyBudget.status === "ok"
    ? []
    : [{
        kind: "size-limit",
        severity: "warn",
        detail: `merged body is ~${bodyBudget.tokens} tokens (warn ${bodyBudget.warnTokens}, reject ${bodyBudget.rejectTokens})`
      }];

  const sourceIdSet = new Set(targetIds);
  const receipt = store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_merge_skills",
    riskLevel: "write",
    status: "executed",
    outputHash: sha256({
      targetIds,
      mergedName: input.mergedName,
      mergedDescription: input.mergedDescription,
      mergedBodyHash: sha256(input.mergedBody)
    }),
    input: {
      targetIds,
      mergedName: input.mergedName,
      mergedDescription: input.mergedDescription,
      sourceReceiptIds: input.sourceReceiptIds,
      now
    },
    // Same audit shape the contribution seam stamps: a soft-budget overrun is recorded on the
    // receipt so an over-budget merge is auditable after the fact, not just in the return value.
    ...(descriptionBudget.status === "ok"
      ? {}
      : {
          metadata: {
            descriptionBudget: {
              status: descriptionBudget.status,
              characters: descriptionBudget.characters,
              softBudgetCharacters: descriptionBudget.softBudgetCharacters,
              hardCapCharacters: descriptionBudget.hardCapCharacters,
              grandfathered: descriptionBudget.grandfathered
            }
          }
        })
  }));

  const duplicatesToRepoint = dataset.skills.filter((skill) =>
    !sourceIdSet.has(skill.id) &&
    skill.duplicateOf &&
    sourceIdSet.has(skill.duplicateOf) &&
    inSkillScope(skill, input.workspaceId, input.projectId)
  );
  const versions: ResourceVersionRecord[] = [];
  for (const source of sources) {
    versions.push(versionBeforeMutation(store, input, source, receipt.id, `Before merging skill "${source.name}" into "${input.mergedName}".`));
  }
  for (const duplicate of duplicatesToRepoint) {
    versions.push(versionBeforeMutation(store, input, duplicate, receipt.id, `Before repointing duplicate skill "${duplicate.name}" to merged skill "${input.mergedName}".`));
  }

  const sourceReceiptIds = unionReceiptIds(sources, input.sourceReceiptIds);
  const activationPolicy = resolveSkillActivationPolicy(dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId
  });
  const draftCandidate = createSkillCandidate({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    name: input.mergedName,
    description: input.mergedDescription,
    triggerReason: `Merged from ${sources.map((skill) => skill.name).join(", ")}.`,
    origin: "agent",
    status: "candidate",
    sourceReceiptIds,
    draftContent: input.mergedBody,
    evidence: {
      mergedFrom: targetIds,
      sourceReceiptIds,
      mergeReceiptId: receipt.id,
      // No `contentSha` here: the canonical skill digest (`skillContentDigest`) removes an
      // `x-serai:` provenance stamp before hashing, and that helper is not on this module's
      // import path (see the version row below). The next `skill save` stamps the digest.
      generatedBy: "hub merge skills"
    },
    draftManifest: {
      action: "merged",
      sourceSkillIds: targetIds,
      connectedAgentAuthoredBody: true,
      activationPolicy,
      lineage: {
        action: "merged",
        sourceSkillIds: targetIds,
        mergedAt: now,
        mergeReceiptId: receipt.id
      }
    }
  });
  const sourceUsageRecords = sourceUsage(dataset, sourceIdSet);
  const draftUsage = mergedUsageRecord(draftCandidate, sourceUsageRecords, now);
  const promotionGate = evaluateAutonomousSkillPromotion({ dataset, candidate: draftCandidate, usage: draftUsage });
  const gatedDraftCandidate = {
    ...draftCandidate,
    evidence: {
      ...(draftCandidate.evidence ?? {}),
      autonomousPromotionGate: promotionGate
    }
  };
  const candidate = activationPolicy.mode === "autonomous" && promotionGate.allowed
    ? approveSkillCandidate(gatedDraftCandidate, { now }).updated
    : gatedDraftCandidate;
  const forgeActionEvent = createForgeActionEvent({
    dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actionKind: "merge",
    decisionIdentity: input.recommendationId
      ? { recommendationId: input.recommendationId }
      : {
          actorId: input.actorId,
          sessionId: input.sessionId,
          targetIds: [...targetIds].sort(),
          mergedName: input.mergedName,
          mergedBodyHash: sha256(input.mergedBody)
        },
    recommendationId: input.recommendationId,
    expectedRecommendationRevision: input.expectedRevision,
    candidateId: candidate.id,
    candidateRevision: 0,
    sourceSkillIds: targetIds,
    actorId: input.actorId,
    sessionId: input.sessionId,
    receiptId: receipt.id,
    reason: `Merged ${sources.map((skill) => skill.name).join(", ")} into ${input.mergedName}.`,
    now
  });
  // adr-skill-body-ledger-v0: the merged skill's first body is recorded in the version ledger,
  // citing the merge receipt. This mirrors `skillBodyVersionSnapshot` (skill-body-versions.ts)
  // without importing it, because that module pulls the provenance-stamp parser onto the hook
  // process's eager import graph. The one field left out is `contentSha`: a row that records no
  // digest is judged by its bytes alone (skill-body-rollback.ts versionIntegrityIntact), while a
  // digest computed here without removing a provenance stamp would mark a stamped body corrupt.
  const candidateBody = candidate.draftContent ?? "";
  const rawRevision = candidate.draftManifest?.version;
  const parsedRevision = typeof rawRevision === "string" ? Number.parseInt(rawRevision, 10) : Number.NaN;
  const hubRevision = typeof rawRevision === "number" && Number.isFinite(rawRevision)
    ? rawRevision
    : Number.isFinite(parsedRevision) ? parsedRevision : 0;
  const candidateVersion = createResourceVersion({
    dataset: store.snapshot(),
    workspaceId: input.workspaceId,
    projectId: candidate.scope === "project" ? candidate.projectId : undefined,
    actorId: input.actorId,
    resourceKind: "skill",
    resourceId: candidate.id,
    resourceName: candidate.name,
    operation: "create",
    snapshot: {
      ...(input.recommendationId ? { sourceRecommendationId: input.recommendationId } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      skillId: candidate.id,
      name: candidate.name,
      status: candidate.status,
      origin: candidate.origin,
      draftContent: candidateBody,
      description: candidate.description,
      triggerReason: candidate.triggerReason,
      hubRevision,
      writer: "merge"
    },
    changeSummary: `hub merge skills: "${input.mergedName}"`,
    sourceReceiptIds: [receipt.id]
  });
  store.appendResourceVersion(candidateVersion.version);
  store.appendSkillCandidate(candidate);

  const deprecatedSources = sources.map((source) => ({
    ...source,
    status: "deprecated" as const,
    draftManifest: {
      ...(source.draftManifest ?? {}),
      lineage: {
        ...((source.draftManifest?.lineage && typeof source.draftManifest.lineage === "object") ? source.draftManifest.lineage as Record<string, unknown> : {}),
        action: "merged",
        targetSkillId: candidate.id,
        sourceSkillIds: targetIds,
        mergedAt: now,
        mergeReceiptId: receipt.id
      }
    },
    evidence: {
      ...(source.evidence ?? {}),
      mergedInto: candidate.id,
      mergeReceiptId: receipt.id
    },
    updatedAt: now
  }));
  for (const source of deprecatedSources) store.appendSkillCandidate(source);

  const repointedDuplicates = duplicatesToRepoint.map((skill) => ({
    ...skill,
    duplicateOf: candidate.id,
    updatedAt: now,
    evidence: {
      ...(skill.evidence ?? {}),
      duplicateOfRepointedFrom: skill.duplicateOf,
      mergeReceiptId: receipt.id
    }
  }));
  for (const duplicate of repointedDuplicates) store.appendSkillCandidate(duplicate);

  const usage = store.appendSkillUsage(mergedUsageRecord(candidate, sourceUsageRecords, now));

  const syncStates = dataset.skillSyncStates
    .filter((state) => state.workspaceId === input.workspaceId && state.hubSkillId && sourceIdSet.has(state.hubSkillId))
    .map((state) => ({
      ...state,
      hubSkillId: candidate.id,
      hubRevision: undefined,
      status: "hub-changed" as const,
      updatedAt: now
    }));
  for (const state of syncStates) store.upsertSkillSyncState(state);
  store.appendForgeActionEvent(forgeActionEvent);

  return {
    candidate,
    deprecatedSources,
    repointedDuplicates,
    usage,
    syncStates,
    receipt,
    forgeActionEvent,
    versions,
    descriptionBudget,
    bodyBudget,
    findings,
    policy: {
      activation: activationPolicy.mode,
      mergedSkillStatus: candidate.status,
      sourceStatus: "deprecated"
    }
  };
}
