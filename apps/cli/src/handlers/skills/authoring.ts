import { hostFlowlyPathOptions } from "../../skill-roots.js";
import { homedir } from "node:os";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  agentSkillProposalEmbeddingText,
  agentSkillClearsPreSimilarityGates,
  appendAddSkillRefusalReceipt,
  reservedAddSkillSlugRefusal,
  stripHubComputedSkillEvidence,
  type PreparedSkillForgeEmbeddings,
  advanceRecommendationRevisionCas,
  recommendationAdvanceNotice,
  computeCanonicalKey,
  exportSkill,
  parseSkillMarkdown,
  prepareSkillForgeEmbeddings,
  resolveSkillDescriptionChange,
  resolveActorAccess,
  saveSkillBody,
  sha256,
  slugifySkillName,
  validateSkillPackage,
  type SkillSaveResult
} from "@serai/core";
import {
  applyOnboardPlan,
  assertOnboardSurface,
  planSkillCopy,
  skillsRootForSurface,
  skillPackageInstallDir
} from "../../onboard.js";
import { stampInstalledSkill } from "../../skill-install-provenance.js";
import { AUTHORED_SKILL_CONTENT_OPTIONS, resolveCliContent } from "../../cli-content.js";
import { assertSurface, parseCsv, resolveNowFlag } from "../../cli-validators.js";
import {
  type SkillsCommandContext,
  strayPositionalAfterFlag,
  positionalAfterFlagRefusal,
  skillPositionals,
  skillsForForgeDedup,
  expectedRevisionFlag,
  revisionGate
} from "./context.js";

/**
 * Skills verbs that WRITE an authored skill: contribution records, proposals, body saves,
 * the pre-persist validator, merges, and the on-disk install. Each verb is the former
 * `handleSkillsCommand` case body, moved verbatim behind the {@link SkillsCommandContext} the
 * dispatcher (`../skills.ts`) builds once per call.
 */

/**
 * SKR-39(b): how much of the authored body `hub skill save --json` echoes back.
 *
 * `saveSkillBody` returns the raw `addAgentSkill` outcome, whose `resource` IS the stored candidate
 * — `draftContent` and all. So the CLI answered a save by printing the whole SKILL.md back into the
 * agent's context window, a body that is budgeted up to ~5,000 tokens and that the agent had just
 * typed. A prefix is enough to recognise the write; `evidence.contentSha` (composed by the hub over
 * the FULL body) is what actually proves what landed.
 */
const SKILL_SAVE_DRAFT_CONTENT_ECHO_LIMIT = 200;

/**
 * The CLI's view of a save result, with the echoed body capped. The CORE result is unchanged —
 * `saveSkillBody` still returns the full `draftContent`, and MCP/`hub_skill_save` still sees it.
 *
 * The clone is load-bearing: `selfService.resource` is the very object the store holds, so
 * truncating it in place would truncate the SAVED SKILL.
 */
function withCappedDraftContentEcho(result: SkillSaveResult): unknown {
  const resource = result.selfService?.resource;
  const body = resource?.draftContent;
  if (!result.selfService || !resource || typeof body !== "string" || body.length <= SKILL_SAVE_DRAFT_CONTENT_ECHO_LIMIT) {
    return result;
  }
  return {
    ...result,
    selfService: {
      ...result.selfService,
      resource: {
        ...resource,
        draftContent: body.slice(0, SKILL_SAVE_DRAFT_CONTENT_ECHO_LIMIT),
        draftContentTruncated: true,
        draftContentLength: body.length,
        draftContentEchoLimit: SKILL_SAVE_DRAFT_CONTENT_ECHO_LIMIT
      }
    }
  };
}

/**
 * The git toplevel that OWNS a directory — the nearest ancestor carrying a `.git` entry — or
 * undefined when there is none.
 *
 * `--projectTree` must write the repo the operator is standing in. Deriving the root from the
 * module path instead (`defaultRepoRoot()` = three levels above the CLI source) points at the
 * INSTALL tree for a bundled `hub`, so the worktree guard below would then inspect the wrong
 * `.git` and the write would land in the wrong checkout. Walking up from `cwd` is the same answer
 * `git rev-parse --show-toplevel` gives for an ordinary checkout or linked worktree, without
 * spawning git on the write path.
 */
function gitToplevelFor(startDir: string): string | undefined {
  let current = resolve(startDir);
  for (;;) {
    if (existsSync(join(current, ".git"))) return current;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/**
 * The `gitdir:` target when `root` is a LINKED git worktree, else undefined.
 *
 * A linked worktree carries `.git` as a FILE pointing into the primary checkout's
 * `.git/worktrees/<name>`, while the primary checkout has `.git` as a directory. Checked on the
 * filesystem rather than by spawning `git`, so the guard is deterministic and testable.
 */
function linkedWorktreeGitDir(root: string): string | undefined {
  const marker = resolve(root, ".git");
  let raw: string;
  try {
    if (!statSync(marker).isFile()) return undefined;
    raw = readFileSync(marker, "utf8");
  } catch {
    return undefined;
  }
  const target = /^gitdir:\s*(.+)$/m.exec(raw)?.[1]?.trim();
  return target && target.includes("/worktrees/") ? target : undefined;
}

export async function runRecordContribution(ctx: SkillsCommandContext): Promise<unknown> {
  const { flags, runtimeStore, workspaceId, projectId, actorId } = ctx;
  if (!flags.name || !flags.content) throw new Error("record-contribution requires --name and --content.");
  const recommendationId = flags.recommendationId ? String(flags.recommendationId) : flags.clusterId ? String(flags.clusterId) : undefined;
  const expectedRevision = expectedRevisionFlag(flags.expectedRevision);
  const revision = revisionGate(runtimeStore.snapshot(), {
    workspaceId,
    projectId,
    recommendationId,
    expectedRevision
  });
  if (revision.status === "stale_recommendation") return revision;
  const canonicalKey = computeCanonicalKey({
    name: String(flags.name),
    triggerReason: flags.triggerReason ? String(flags.triggerReason) : undefined,
    toolSequence: parseCsv(flags.tools),
    compatibility: parseCsv(flags.compat),
    supportFiles: parseCsv(flags.supportFiles)
  });
  // The store seam takes a content HASH, never the bytes (`RecordSkillContributionStoreInput`
  // has no body field), so this verb hashes `--content` for revision identity and drops it.
  // That is not obvious from the flag name, and an agent that believes the body was persisted
  // has lost it — so the payload says so and names the verb that does persist a body.
  const contributionContentHash = sha256(String(flags.content));
  const result = runtimeStore.recordSkillContribution({
    workspaceId,
    projectId,
    actorId,
    proposedResourceId: flags.resourceId ? String(flags.resourceId) : `skill_${sha256(String(flags.name)).slice(0, 16)}`,
    canonicalKey,
    contentHash: contributionContentHash,
    // Turns on the S4 budget at the seam; the previous description comes from the
    // stored row inside the orchestrator, never from this flag.
    description: flags.description ? String(flags.description) : undefined,
    parentVersionId: flags.parentVersion ? String(flags.parentVersion) : undefined,
    sourceReceiptIds: parseCsv(flags.sourceReceipt),
    clusterId: flags.clusterId ? String(flags.clusterId) : undefined,
    expectedRevision,
    recommendationId,
    candidateId: flags.candidateId ? String(flags.candidateId) : undefined,
    sessionId: flags.session ? String(flags.session) : undefined,
    enforceTargetReadEvidence: true
  });
  // The contribution is recorded and is not undone, so a recommendation that moved while it ran
  // is reported beside the answer (the shape `hub skill save` gives), never as a refusal.
  const recommendationAdvance = recommendationAdvanceNotice(await advanceRecommendationRevisionCas(runtimeStore, {
    workspaceId,
    projectId,
    actorId,
    recommendationId,
    expectedRevision,
    action: "hub_record_skill_contribution",
    targetId: result.resolution.targetResourceId
  }), "contribution");
  return {
    ...result,
    ...(recommendationAdvance ? { recommendationAdvance } : {}),
    bodyPersistence: {
      stored: false,
      contentHash: contributionContentHash,
      hint: "record-contribution hashes --content for revision identity and does not store the SKILL.md body. Use `hub skill save <slug> --contentFile -` to persist the body."
    }
  };
}

/** The store's canonical-key guard sentence (`appendSkillCandidate`, in-memory and Supabase alike). */
const SKILL_CANONICAL_KEY_COLLISION = /^Skill candidate canonical-key collision:/;

export async function runAddSkill(ctx: SkillsCommandContext): Promise<unknown> {
  const { flags, runtimeStore, workspaceId, projectId, actorId, cachePreparedSkillEmbeddings } = ctx;
  // No silent defaults. Defaulting these three is exactly how a mistyped read became a
  // durable candidate named `agent-generated-skill`; an EXPLICIT body-less proposal stays
  // legal, an accidental one does not. `--reason` remains the original spelling of
  // `--triggerReason`.
  const proposedName = flags.name ? String(flags.name).trim() : "";
  const proposedDescription = flags.description ? String(flags.description).trim() : "";
  const proposedTrigger = flags.triggerReason
    ? String(flags.triggerReason).trim()
    : flags.reason
      ? String(flags.reason).trim()
      : "";
  const missingProposalFields = [
    ...(proposedName ? [] : ["--name"]),
    ...(proposedDescription ? [] : ["--description"]),
    ...(proposedTrigger ? [] : ["--triggerReason"])
  ];
  if (missingProposalFields.length > 0) {
    throw new Error(
      `add-skill requires ${missingProposalFields.join(", ")}; it no longer defaults them. To save an authored body instead, run hub skill save <slug> --contentFile -.`
    );
  }
  const sourceReceiptIds = flags.sourceReceipt ? String(flags.sourceReceipt).split(",").map((item) => item.trim()).filter(Boolean) : [];
  // The caller-supplied part of the evidence goes through the one strip helper every other
  // skill-row door uses, so a key the hub computes or writes can never be forwarded from argv;
  // `generatedBy` is the CLI's own stamp, set after the strip.
  const evidence = {
    ...stripHubComputedSkillEvidence({ surface: String(flags.surface) }),
    generatedBy: "serai-cli"
  };
  const snapshot = runtimeStore.snapshot();
  const recommendationId = flags.recommendationId ? String(flags.recommendationId) : flags.clusterId ? String(flags.clusterId) : undefined;
  const expectedRevision = expectedRevisionFlag(flags.expectedRevision);
  const revision = revisionGate(snapshot, {
    workspaceId,
    projectId,
    recommendationId,
    expectedRevision
  });
  if (revision.status === "stale_recommendation") return revision;
  // The reserved-slug rung `saveSkillBody`, the `add_skill` graph mutation and the native executor
  // run: this verb reaches `addAgentSkill` directly, so it asks the same shared helper. A seat
  // without `write` is answered by `addAgentSkill` itself and is not told the rule. Refused before
  // any embedding is prepared; one blocked receipt, no row, and the returned `error` makes the CLI
  // exit 1.
  const reserved = resolveActorAccess(snapshot, workspaceId, actorId).permissions.includes("write")
    ? reservedAddSkillSlugRefusal(proposedName)
    : undefined;
  if (reserved) {
    return {
      decision: "block",
      reason: reserved.reason,
      error: {
        code: reserved.code,
        message: reserved.reason,
        hint: `Pick another name. An existing skill named "${reserved.slug}" is readable with \`hub skill get ${reserved.slug}\`.`
      },
      receipt: appendAddSkillRefusalReceipt(runtimeStore, { workspaceId, projectId, actorId }, { name: proposedName, ...reserved }),
      candidate: undefined,
      skill: undefined
    };
  }
  const skills = skillsForForgeDedup(snapshot, workspaceId, projectId, true);
  const sessionId = flags.session ? String(flags.session) : undefined;
  let prepared: PreparedSkillForgeEmbeddings | undefined;
  // The id strings ride along so the id-string rung `addAgentSkill` answers below is asked here
  // too: a request it will refuse never reaches the embedding provider.
  if (agentSkillClearsPreSimilarityGates({
    dataset: snapshot, workspaceId, actorId, name: proposedName,
    description: proposedDescription, triggerReason: proposedTrigger, evidence,
    sourceReceiptIds, sessionId
  })) {
    prepared = await prepareSkillForgeEmbeddings({
      queryText: agentSkillProposalEmbeddingText({
        name: proposedName,
        description: proposedDescription,
        triggerReason: proposedTrigger,
        evidence
      }),
      skills
    });
    cachePreparedSkillEmbeddings(skills, prepared);
  }
  let result: ReturnType<typeof runtimeStore.addAgentSkill>;
  try {
    result = runtimeStore.addAgentSkill({
      dataset: snapshot,
      workspaceId,
      projectId,
      actorId,
      name: proposedName,
      description: proposedDescription,
      triggerReason: proposedTrigger,
      surface: assertSurface(String(flags.surface)),
      sourceReceiptIds,
      sessionId,
      acknowledgedSimilarSkillIds: flags.acknowledgedSimilarSkill ? String(flags.acknowledgedSimilarSkill).split(",").map((item) => item.trim()).filter(Boolean) : undefined,
      dedupDecision: flags.dedupDecision ? String(flags.dedupDecision) as "create-new" | "update-existing" | "abandon" : undefined,
      recommendationId,
      expectedRevision,
      ...(prepared ? {
        preparedQueryEmbedding: prepared.queryEmbedding,
        preparedSkillEmbeddings: prepared.skillEmbeddings,
        preparedEmbeddingsLowConfidence: prepared.lowConfidence
      } : {}),
      evidence
    });
  } catch (error) {
    // rev-skill A-9: a proposal for a slug a live skill already holds reached the store's
    // canonical-key guard, which throws a sentence naming both candidate ids. Nothing was written
    // (the guard runs before the row and the receipt), so answer the typed `slug_taken` refusal
    // the graph door gives, without the ids, and record the one blocked receipt.
    if (!(error instanceof Error) || !SKILL_CANONICAL_KEY_COLLISION.test(error.message)) throw error;
    const slug = slugifySkillName(proposedName);
    const reason = `add-skill cannot add "${slug}": that slug is already taken in this scope. Revise the existing skill with \`hub skill save\`.`;
    return {
      decision: "block",
      reason,
      error: {
        code: "slug_taken",
        message: reason,
        hint: `Read it with \`hub skill get ${slug}\`, then save a revision with \`hub skill save ${slug} --contentFile -\`, or pick another name.`
      },
      receipt: appendAddSkillRefusalReceipt(
        runtimeStore,
        { workspaceId, projectId, actorId },
        { name: proposedName, slug, code: "slug_taken", kinds: ["slug-taken"] }
      ),
      candidate: undefined,
      skill: undefined
    };
  }
  // A rung `addAgentSkill` typed (today: the id-string rung over --sourceReceipt / --session) is a
  // refused write: it already recorded its one blocked receipt and wrote no row, so the answer
  // gains the same `error` envelope the reserved-slug and slug_taken refusals carry and the CLI
  // exits 1. The message names the field and the rule, never the value. A seat without `write`
  // carries no `refusal` and keeps its own answer.
  if (result.decision === "block" && result.refusal) {
    const flag = result.refusal.field === "sessionId"
      ? "--session"
      : result.refusal.field === "sourceReceiptIds" ? "--sourceReceipt" : undefined;
    return {
      ...result,
      error: {
        code: result.refusal.code,
        message: result.reason,
        ...(result.refusal.field ? { field: result.refusal.field } : {}),
        ...(flag ? {
          hint: result.refusal.code === "secret_detected"
            ? `Pass an id in ${flag}, never a credential; nothing was written.`
            : `Pass ${flag === "--sourceReceipt" ? "comma-separated receipt ids" : "one session id"} in ${flag}, or drop the flag; nothing was written.`
        } : {})
      },
      candidate: undefined,
      skill: undefined
    };
  }
  // The proposal row (or its abandon decision) is already written; a lost advance rides beside it.
  const recommendationAdvance = result.resource || result.status === "abandoned"
    ? recommendationAdvanceNotice(await advanceRecommendationRevisionCas(runtimeStore, {
        workspaceId,
        projectId,
        actorId,
        recommendationId,
        expectedRevision,
        action: result.resource ? "hub_propose_skill" : "hub_abandon_skill_proposal",
        targetId: result.resource?.id ?? result.similar?.[0]?.skillId,
        sessionId,
        reason: result.reason
      }), "proposal")
    : undefined;
  return {
    ...result,
    ...(recommendationAdvance ? { recommendationAdvance } : {}),
    candidate: result.resource,
    skill: result.resource ? exportSkill(result.resource) : undefined
  };
}

// D10: the first CLI verb that writes a skill BODY to the hub. Composition lives in core
// (`saveSkillBody`) so `hub_skill_save` on MCP runs the identical gate/write/stamp/ledger
// order; this case owns only the CLI's argv, stdin, and disk-root decisions.
export async function runSkillSave(ctx: SkillsCommandContext): Promise<unknown> {
  const { argv, flags, runtimeStore, workspaceId, projectId, actorId, flushRuntimeStore } = ctx;
  // SKR-34: before ANY read of stdin and any write, refuse an argument the grammar cannot
  // place. The old scan discarded it and fell through to the frontmatter/`--name` fallback,
  // so `hub skill save --content "# X" my-slug` saved the body under `x`.
  const strayToken = strayPositionalAfterFlag(argv, "skill:save");
  if (strayToken) {
    return {
      saved: false,
      decision: "refused",
      ...positionalAfterFlagRefusal("skill save", strayToken, "hub skill save <slug> --content <text>")
    };
  }
  const positionals = skillPositionals(argv, "skill:save");
  const requestedSlug = flags.slug
    ? String(flags.slug)
    : positionals[0] ?? (flags.name ? String(flags.name) : undefined);
  // PRLAND-0923-F9: the Skill Forge decision identity and revision gate `hub_skill_save` has
  // always taken. Checked before stdin is read or anything is written, exactly where the MCP
  // route checks it (`checkSkillRecommendation`): a stale revision returns
  // `stale_recommendation` and writes nothing, and an unknown id throws.
  const recommendationId = flags.recommendationId ? String(flags.recommendationId) : undefined;
  const expectedRevision = expectedRevisionFlag(flags.expectedRevision);
  if (expectedRevision !== undefined && (!Number.isInteger(expectedRevision) || expectedRevision < 0)) {
    throw new Error("skill save --expectedRevision must be a non-negative integer (the recommendation revision you read).");
  }
  if (expectedRevision !== undefined && !recommendationId) {
    throw new Error("skill save --expectedRevision needs --recommendationId: it guards that recommendation's revision and means nothing alone.");
  }
  const revision = revisionGate(runtimeStore.snapshot(), { workspaceId, projectId, recommendationId, expectedRevision });
  if (revision.status === "stale_recommendation") {
    // Review finding 6: refusal-shaped like every other `skill save` refusal, so the CLI's
    // returned-problem path exits 1 (a scripted `hub skill save ... && next` must not treat a
    // refused write as success), and without the whole cluster (embedding, observation ids).
    return {
      saved: false,
      decision: "refused",
      slug: requestedSlug ? slugifySkillName(requestedSlug) : undefined,
      status: "stale_recommendation",
      error: {
        code: "stale_recommendation",
        message:
          `skill save refuses: recommendation ${recommendationId} is at revision ${revision.actualRevision}, ` +
          `not the ${revision.expectedRevision} you read; nothing was written.`,
        hint: "Read the recommendation again and save with its current revision as --expectedRevision.",
        recommendationId,
        expectedRevision: revision.expectedRevision,
        actualRevision: revision.actualRevision
      }
    };
  }
  const canWrite = resolveActorAccess(runtimeStore.snapshot(), workspaceId, actorId).permissions.includes("write");
  // Denied actors reach core's canonical blocked receipt without reading
  // file/stdin bytes. Core repeats the gate before parsing or hashing.
  if (canWrite && flags.content === undefined && flags.contentFile === undefined) {
    throw new Error("skill save requires --content or --contentFile (the authored SKILL.md body; use --contentFile - for stdin).");
  }
  const body = canWrite
    ? await resolveCliContent(flags, "skill save", undefined, "body", AUTHORED_SKILL_CONTENT_OPTIONS)
    : "";
  const home = flags.homeDir ? String(flags.homeDir) : homedir();
  const projectTree = flags.projectTree === true;
  const explicitRepoRoot = flags.repoRoot ? resolve(String(flags.repoRoot)) : undefined;
  // An explicit --repoRoot is the operator's word; otherwise the root is the checkout the
  // caller is STANDING IN, never the one the CLI module happens to live in.
  const repoRoot = explicitRepoRoot ?? gitToplevelFor(process.cwd());
  let projectTreeSkillsRoot: string | undefined;
  if (projectTree) {
    if (!repoRoot) {
      return {
        error: {
          code: "project_tree_root_unresolved",
          message: `skill save --projectTree found no git checkout at or above ${process.cwd()}.`,
          hint: "Run it from inside the repository, or pass --repoRoot <path> explicitly."
        }
      };
    }
    // OD7/S1: the repo tree is one-way from the PRIMARY checkout. A lane on a stale base that
    // wrote here would publish an old body as the new head to every root and machine.
    const worktreeGitDir = linkedWorktreeGitDir(repoRoot);
    if (worktreeGitDir) {
      return {
        error: {
          code: "worktree_project_tree_refused",
          message: `skill save --projectTree is refused from a git worktree (${repoRoot} links to ${worktreeGitDir}). The repo .agents/skills tree is one-way from the primary checkout.`,
          repoRoot,
          hint: "Save to the canonical personal root (drop --projectTree), or rerun from the primary checkout."
        }
      };
    }
    projectTreeSkillsRoot = join(repoRoot, ".agents", "skills");
  }
  const now = resolveNowFlag(flags.now, "skill save");
  const result = await saveSkillBody({
    store: runtimeStore,
    workspaceId,
    projectId,
    actorId,
    surface: flags.surface ? assertSurface(String(flags.surface)) : undefined,
    slug: requestedSlug,
    body,
    name: flags.name ? String(flags.name) : undefined,
    description: flags.description ? String(flags.description) : undefined,
    triggerReason: flags.triggerReason ? String(flags.triggerReason) : flags.reason ? String(flags.reason) : undefined,
    sourceReceiptIds: parseCsv(flags.sourceReceipt),
    sessionId: flags.session ? String(flags.session) : undefined,
    recommendationId,
    expectedRevision,
    now,
    flush: flushRuntimeStore,
    install: ({ slug, body: authored, skillId }) => {
      // The canonical personal root is `~/.agents/skills` (DESIGN D1/OD7) — one tree, not one
      // per surface. `--projectTree` is the only other legal target.
      const installDir = projectTreeSkillsRoot
        ? join(projectTreeSkillsRoot, slug)
        : skillPackageInstallDir(home, "codex", slug);
      const root = projectTreeSkillsRoot ?? skillsRootForSurface(home, "codex");
      if (!installDir || !root) return undefined;
      const stamped = stampInstalledSkill(authored, { origin: "agent", status: "draft", skillId, now });
      const target = join(installDir, "SKILL.md");
      // Overwrite only what the hub owns: a file already carrying an `x-serai` stamp (or an
      // absent one). An unmanaged local file at that path keeps `planSkillCopy`'s refusal
      // unless --force is explicit.
      let managed = true;
      try {
        managed = Boolean(parseSkillMarkdown(readFileSync(target, "utf8")).provenance);
      } catch {
        managed = true;
      }
      const steps = planSkillCopy(
        installDir,
        [{ relPath: "SKILL.md", content: stamped }],
        flags.force === true || managed,
        undefined,
        root
      );
      const applied = applyOnboardPlan({ surface: "codex", homeDir: home, steps, snippets: [], nextSteps: [], bugWatch: [] });
      const step = steps.find((candidate) => candidate.path === target);
      const failure = applied.errors.find((error) => error.path === target);
      // `stamped` gates the ledger row, so it must report what is ON DISK, not what was
      // planned: a skipped write and a FAILED write both leave the file disagreeing with the
      // hub revision, and a `synced` row for either is the drift the reconciler would act on.
      // `skip-unchanged` is the one skip that is already correct bytes.
      const landed = applied.written.includes(target) || step?.action === "skip-unchanged";
      return {
        path: target,
        installDir,
        surface: "codex",
        stamped: landed,
        action: step?.action,
        reason: failure?.message ?? step?.reason
      };
    }
  });
  // PRLAND-0923-F9: a save that landed answers the recommendation, so its revision advances
  // with the action name the MCP route (`hub_skill_save` → the governed propose executor)
  // records. No recommendation, no write. Unlike MCP, `hub skill save` passes no
  // `dedupDecision`, so a CLI create can never come back "abandoned" (review finding 9): a
  // decline here is `must_read_similar` or a refusal, and neither answers the recommendation.
  if (result.saved && result.skillId) {
    const advanced = await advanceRecommendationRevisionCas(runtimeStore, {
      workspaceId,
      projectId,
      actorId,
      recommendationId,
      expectedRevision,
      action: "hub_propose_skill",
      targetId: result.skillId,
      sessionId: flags.session ? String(flags.session) : undefined,
      reason: result.reason
    });
    // The save above already landed (hub row, and the installed file when there is one), so a
    // recommendation that moved while it ran is reported beside the save, never as "not saved".
    const recommendationAdvance = recommendationAdvanceNotice(advanced);
    if (recommendationAdvance) return { ...(withCappedDraftContentEcho(result) as object), recommendationAdvance };
  }
  // SKR-39(b): the hub row keeps the whole body; the CLI's answer does not echo it back.
  return withCappedDraftContentEcho(result);
}

export async function runSkillValidate(ctx: SkillsCommandContext): Promise<unknown> {
  const { flags, runtimeStore, workspaceId, projectId } = ctx;
  // The documented pre-persist gate (skill-forge decision: "run validateSkillPackage()
  // before persisting") must not green-light a description the contribution seam would
  // refuse. Resolve the mutation context from the store: an existing skill with the
  // same normalized name is an update (previous description read from the row), any
  // other name is a new description and carries the full budget.
  if (flags.repoRoot !== undefined) {
    throw new Error("skill-validate does not accept --repoRoot; pass the skill body with --content.");
  }
  const nameFlag = flags.name ? String(flags.name) : undefined;
  const slugFlag = flags.slug ? String(flags.slug) : undefined;
  if (nameFlag && slugFlag && slugifySkillName(nameFlag) !== slugifySkillName(slugFlag)) {
    throw new Error("skill-validate received conflicting --name and --slug values; pass one identity.");
  }
  const validateName = nameFlag ?? slugFlag ?? "agent-generated-skill";
  const snapshot = runtimeStore.snapshot();
  const scopedSkills = snapshot.skills.filter(
    (skill) => skill.workspaceId === workspaceId && (skill.scope === "global" || skill.projectId === projectId)
  );
  const normalizedValidateName = slugifySkillName(validateName);
  const existingSkill = scopedSkills.find((skill) => slugifySkillName(skill.name) === normalizedValidateName);
  return validateSkillPackage({
    name: validateName,
    description: flags.description ? String(flags.description) : undefined,
    descriptionChange: resolveSkillDescriptionChange({
      storedSkills: scopedSkills,
      targetSkillId: existingSkill?.id
    }),
    content: flags.content ? String(flags.content) : undefined
  });
}

export async function runSkillMerge(ctx: SkillsCommandContext): Promise<unknown> {
  const { flags, runtimeStore, workspaceId, projectId, actorId } = ctx;
  const targetIds = parseCsv(flags.targets) ?? [];
  if (targetIds.length < 2) throw new Error("skill-merge requires --targets a,b with at least two skill ids.");
  if (!flags.name) throw new Error("skill-merge requires --name.");
  if (!flags.description) throw new Error("skill-merge requires --description.");
  const content = flags.contentFile
    ? readFileSync(String(flags.contentFile), "utf8")
    : flags.content
      ? String(flags.content)
      : undefined;
  if (!content) throw new Error("skill-merge requires --content or --contentFile.");
  const recommendationId = flags.recommendationId ? String(flags.recommendationId) : flags.clusterId ? String(flags.clusterId) : undefined;
  const expectedRevision = expectedRevisionFlag(flags.expectedRevision);
  const revision = revisionGate(runtimeStore.snapshot(), {
    workspaceId,
    projectId,
    recommendationId,
    expectedRevision
  });
  if (revision.status === "stale_recommendation") return revision;
  const result = runtimeStore.mergeSkills({
    workspaceId,
    projectId,
    actorId,
    targetIds,
    mergedName: String(flags.name),
    mergedDescription: String(flags.description),
    mergedBody: content,
    sourceReceiptIds: parseCsv(flags.sourceReceipt),
    recommendationId,
    expectedRevision,
    sessionId: flags.session ? String(flags.session) : undefined
  });
  // The merge landed (merged candidate, superseded sources) and is not undone.
  const recommendationAdvance = recommendationAdvanceNotice(await advanceRecommendationRevisionCas(runtimeStore, {
    workspaceId,
    projectId,
    actorId,
    recommendationId,
    expectedRevision,
    action: "hub_merge_skills",
    targetId: result.candidate.id
  }), "merge");
  return recommendationAdvance ? { ...result, recommendationAdvance } : result;
}

export async function runSkillInstall(ctx: SkillsCommandContext): Promise<unknown> {
  const { flags } = ctx;
  // P1.R1: write an agent-authored SKILL.md to the discovered skills root
  // (`.agents/skills/<slug>` for codex, etc.) so it auto-loads next session.
  // Plan by default; --apply performs the disk write via the same SHA-idempotent
  // primitives `hub onboard` uses. The agent authors the body; the hub never does.
  const surface = assertOnboardSurface(String(flags.surface ?? "codex"));
  const home = flags.homeDir ? String(flags.homeDir) : homedir();
  const rawName = flags.slug ?? flags.name;
  if (!rawName) {
    return { error: "skill-install requires --slug (or --name) to derive the skill directory." };
  }
  const slug = slugifySkillName(String(rawName));
  const content = flags.contentFile
    ? readFileSync(flags.contentFile === "-" ? 0 : String(flags.contentFile), "utf8")
    : flags.content
      ? String(flags.content)
      : undefined;
  if (!content) {
    return { error: "skill-install requires --content or --contentFile (the SKILL.md body the agent authored)." };
  }
  const root = skillsRootForSurface(home, surface, hostFlowlyPathOptions(flags.homeDir));
  if (!root) {
    return { error: `Surface "${surface}" has no on-disk skills root; skill-install supports codex, claude-code, hermes, and flowly.` };
  }
  const installDir = skillPackageInstallDir(home, surface, slug, undefined, hostFlowlyPathOptions(flags.homeDir))!;
  const stamped = stampInstalledSkill(content, { origin: "agent", status: "draft" });
  const steps = planSkillCopy(installDir, [{ relPath: "SKILL.md", content: stamped }], flags.force === true, undefined, root);
  if (flags.apply !== true) {
    // The authored body may contain operational or credential-shaped text. A plan is a
    // public diagnostic surface, so describe the write without echoing managed content.
    const publicSteps = steps.map(({ action, path, reason, content: stepContent }) => ({
      action,
      path,
      reason,
      contentSha256: sha256(stepContent),
      bytes: Buffer.byteLength(stepContent, "utf8")
    }));
    return { mode: "plan", surface, slug, installDir, steps: publicSteps };
  }
  const applied = applyOnboardPlan({ surface, homeDir: home, steps, snippets: [], nextSteps: [], bugWatch: [] });
  return { mode: "apply", surface, slug, installDir, applied };
}
