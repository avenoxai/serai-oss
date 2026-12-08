import { resolveActorAccess } from "./access.js";
import { isAgentSurface } from "./agent-enrollment.js";
import { createReceipt, sha256 } from "./receipt.js";
import { addAgentSkill, agentSkillClearsPreSimilarityGates, skillIdStringsRefusal } from "./self-service.js";
import { skillNameWithoutInvisibleCharacters, withoutMatchedSkillFindingText } from "./skill-forge/validation.js";
import { parseSkillMarkdown } from "./skill-markdown.js";
import { evaluateSkillBodyGate, evaluateSkillEvidenceGate, resolveSkillBodyGateRefusal } from "./skill-save-gate.js";
import { skillSyncLedgerId } from "./skill-sync.js";
import { loadSkillBodyVersions, recordSkillBodyWrite, type SkillBodyVersionStore } from "./skill-body-versions.js";
import { skillContentDigest } from "./skill-sync/content-digest.js";
import { recomputeReceiptHash } from "./store/internal.js";
import { type SkillTrustDecision } from "./skill-trust.js";
import { isSkillLoadableByActor, slugifySkillName } from "./skills.js";

// W3-E: the body half of the gate below, extracted verbatim so a non-`skill save` writer
// (the Hermes pending drain) runs THIS sequence instead of a weaker copy. One re-export line;
// the composition below is unchanged.
export * from "./skill-save-gate.js";
import type { SelfServiceResult, SimilarSkillRead } from "./self-service.js";
import type {
  AgentSurface,
  HubDataset,
  SkillCandidate,
  SkillPackageValidationResult,
  SkillSyncState,
  ToolCallReceipt,
  UUID
} from "./types.js";

/**
 * The sub-verb names `hub skill <sub>` / `hub_skill_<sub>` own (DESIGN §3.4, §10 A14).
 *
 * They are RESERVED: a skill whose slug equals one of them is reachable only through
 * `hub skill get <slug>`, never through the bare load form, and `hub skill save <slug>`
 * refuses to mint one — otherwise `hub skill find` would be ambiguous between "run the
 * find sub-verb" and "load the skill called find", and the ambiguity resolves toward the
 * durable write (the pre-W2 trap: `hub skill find deploy` created a candidate named
 * `agent-generated-skill`).
 *
 * Sorted so the list renders and compares deterministically.
 */
export const reservedSkillVerbNames = [
  "doctor",
  "find",
  "forge",
  "get",
  "list",
  "rate",
  "rollback",
  "save",
  "sync"
] as const;

export type ReservedSkillVerbName = (typeof reservedSkillVerbNames)[number];

export function isReservedSkillVerbName(value: string): value is ReservedSkillVerbName {
  return (reservedSkillVerbNames as readonly string[]).includes(value);
}

/**
 * The reserved sub-verb a requested slug or a name claims, or `undefined`: its own slug, or, when
 * it carries characters a renderer does not show (a zero-width space, a soft hyphen, a bidi mark),
 * the slug of what it displays as. `slugifySkillName` turns such a character into a separator, so
 * `sa<ZWSP>ve` slugs to `sa-ve` and would be stored reading as `save`. Refused, never rewritten:
 * the slug of a name stays `slugifySkillName` of the name as written. `skills-merge.ts`
 * (`reservedSkillVerbSlugOfName`) is the same rule for the doors that cannot link this module;
 * the `add_skill` rung (`reservedAddSkillSlugRefusal`, shared by the graph mutation, the native
 * executor and CLI `hub add-skill`) asks this function.
 */
export function reservedSkillVerbClaimedBy(text: string): ReservedSkillVerbName | undefined {
  if (!text.trim()) return undefined;
  const visible = skillNameWithoutInvisibleCharacters(text);
  const slugs = [slugifySkillName(text), ...(visible !== text && visible.trim() ? [slugifySkillName(visible)] : [])];
  return slugs.find(isReservedSkillVerbName);
}

export type SkillSaveRefusalCode =
  | "empty_body"
  | "reserved_slug"
  | "missing_slug"
  | "missing_metadata"
  | "secret_detected"
  | "validation_failed"
  | "trust_blocked"
  /**
   * The slug resolves to a row this actor cannot READ (seat-private to another seat, or another
   * owner's pre-publication draft).
   *
   * Be exact about what this code does and does not protect. It is the ONLY producer of an
   * "unavailable slug" answer in the tree (a readable row updates instead), so receiving it DOES
   * tell the caller that a non-archived row holds that slug: it is an existence oracle for the
   * NAME. That is accepted as bounded, not claimed away — the prober already holds a write seat in
   * this workspace, and a slug is low-sensitivity next to the authored body, which is the thing the
   * refusal withholds. What the code guarantees is non-disclosure of the body, the row's own
   * description/trigger, its id, and its owner, and zero writes. Inventing a second code for the
   * permission case would only move the same signal to a different label.
   */
  | "slug_taken";

export interface SkillSaveRefusal {
  code: SkillSaveRefusalCode;
  message: string;
  slug?: string;
  /** Validation errors, trust findings, or detected secret types — whatever produced the refusal. */
  findings?: string[];
  hint?: string;
}

/** What the disk installer reports back so the ledger row can describe a real file. */
export interface SkillSaveInstallOutcome {
  /** Absolute path of the written SKILL.md. */
  path: string;
  /** Absolute directory the package was installed into; becomes the ledger `rootPath`. */
  installDir: string;
  /** Surface whose skills root received the write; becomes the ledger `surface`. */
  surface: string;
  /** True when the body that reached disk carries an `x-serai` provenance stamp. */
  stamped: boolean;
  /** `planSkillCopy` action for SKILL.md (`write` | `skip-exists` | `skip-unchanged`). */
  action?: string;
  reason?: string;
}

export interface SkillSaveInstallRequest {
  slug: string;
  body: string;
  skillId: UUID;
  status: string;
  revision?: number;
}

/**
 * The store surface `saveSkillBody` needs. Structural on purpose: `HubStore`,
 * `InMemoryHubStore`, and the Supabase runtime store all satisfy it, and a test can
 * satisfy it with a real in-memory store rather than a mock.
 */
export interface SkillSaveStore {
  snapshot(): HubDataset;
  addAgentSkill(input: Parameters<typeof addAgentSkill>[0]): ReturnType<typeof addAgentSkill>;
  appendSkillCandidate(candidate: SkillCandidate): SkillCandidate;
  appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt;
  upsertSkillSyncState(state: SkillSyncState): SkillSyncState;
  /**
   * adr-skill-body-ledger-v0: every accepted body write is recorded in the version ledger
   * (`skill-body-versions.ts`), the same `resource_versions` history converge-hub writes.
   */
  appendResourceVersion: SkillBodyVersionStore["appendResourceVersion"];
  /** The skill's own lineage, read on demand so the refresh never has to carry it. */
  listResourceVersionHistory?: SkillBodyVersionStore["listResourceVersionHistory"];
}

/** The create branch delegates to `addAgentSkill`; these aliases keep the passthrough honest. */
type AddAgentSkillInput = Parameters<typeof addAgentSkill>[0];

export interface SkillSaveInput {
  store: SkillSaveStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface?: AgentSurface;
  /** Slug the body is saved under. Falls back to the body's own frontmatter name. */
  slug?: string;
  /** The authored SKILL.md body, verbatim. */
  body: string;
  name?: string;
  description?: string;
  triggerReason?: string;
  sourceReceiptIds?: UUID[];
  sessionId?: UUID;
  now?: string;
  /**
   * Caller-supplied provenance merged UNDER the composed keys, so a governed surface keeps its own
   * markers (`evidence.surface = "mcp"`). The seven hub-computed keys
   * (`ADD_SKILL_HUB_COMPUTED_EVIDENCE`: `draftContent`, `generatedBy`, `contentSha`, `contentHash`,
   * `bodyless`, `trust`, `latestAgentSave`) are REMOVED from this record before either branch composes a row:
   * callers cannot mislabel authored bytes as a bodyless proposal, park unscanned text in
   * `evidence.draftContent` beside the gated body, or forge a `latestAgentSave` on a new row.
   * Every other key is kept as sent.
   */
  evidence?: Record<string, unknown>;
  /**
   * Dedup handshake passthrough for the CREATE branch (the update branch never reaches
   * `addAgentSkill`). A governed caller answers `must_read_similar` by re-calling with the
   * acknowledgment and a decision; dropping these here would make that answer unanswerable and
   * loop the agent forever on the same near-duplicate. Prepared embeddings are threaded for the
   * same reason the executor computes them: so the similarity the gate saw is the similarity the
   * write sees.
   */
  acknowledgedSimilarSkillIds?: AddAgentSkillInput["acknowledgedSimilarSkillIds"];
  dedupDecision?: AddAgentSkillInput["dedupDecision"];
  recommendationId?: AddAgentSkillInput["recommendationId"];
  expectedRevision?: AddAgentSkillInput["expectedRevision"];
  preparedQueryEmbedding?: AddAgentSkillInput["preparedQueryEmbedding"];
  preparedSkillEmbeddings?: AddAgentSkillInput["preparedSkillEmbeddings"];
  preparedEmbeddingsLowConfidence?: AddAgentSkillInput["preparedEmbeddingsLowConfidence"];
  /**
   * Lazy embedding preparation for a caller whose embedding text carries the body (the governed
   * executor). Called at most once, on the create branch only (the one that reads embeddings), and
   * only after every refusal rung — authorization, slug, metadata, secret, trust, validation — has
   * passed, so a refused or unscanned body never reaches an embedding provider. When present, its
   * result replaces the eager `prepared*` fields above.
   */
  prepareEmbeddings?: () => Promise<Pick<SkillSaveInput, "preparedQueryEmbedding" | "preparedSkillEmbeddings" | "preparedEmbeddingsLowConfidence">>;
  /**
   * Writes the body into a skills root and returns where it landed. Optional: a surface with
   * no on-disk root (MCP) saves the hub revision only, and then NO ledger row is written —
   * the ledger describes an on-disk install, so inventing a row for a file that does not
   * exist is exactly the drift the reconciler would later act on.
   */
  install?: (request: SkillSaveInstallRequest) => Promise<SkillSaveInstallOutcome | undefined> | SkillSaveInstallOutcome | undefined;
  /**
   * Flushed between the hub write and the ledger row (A4): the ledger may only claim a
   * synced slug once the hub write has actually acked.
   */
  flush?: () => Promise<void>;
  /**
   * adr-skill-body-ledger-v0. The row as durably stored BEFORE this write, for a caller that
   * staged a modified copy of it in `store` — the web dashboard applies the requested
   * name/description/trigger to its transient store so the stored name validates. The version
   * ledger then records THIS as the prior state, instead of the staged copy whose description is
   * already the new one (a rollback would otherwise "restore" the edit it was meant to undo).
   * Ignored unless it is the row the save resolved (same id); it never authorizes anything.
   */
  versionBaseline?: SkillCandidate;
}

export interface SkillSaveResult {
  saved: boolean;
  /** `allow` on a save, else the blocking decision (`block`, `must_read_similar`, `refused`). */
  decision: "allow" | "block" | "must_read_similar" | "refused";
  mode?: "created" | "updated";
  slug: string;
  skillId?: UUID;
  name?: string;
  revision?: number;
  status?: string;
  path?: string;
  stamped?: boolean;
  install?: SkillSaveInstallOutcome;
  ledger?: SkillSyncState;
  receipt?: ToolCallReceipt;
  reason?: string;
  similar?: SimilarSkillRead[];
  trust?: Pick<SkillTrustDecision, "catalogVersion" | "sourceTier" | "mutationSite" | "scanVerdict" | "action">;
  validation?: Pick<SkillPackageValidationResult, "valid" | "errors" | "warnings">;
  error?: SkillSaveRefusal;
  /**
   * The raw `addAgentSkill` outcome of the CREATE branch — on success as well as on a decline
   * (`must_read_similar`, `redirect_update`, `abandon`). The flattened fields above are the
   * agent-facing summary and they are lossy in both directions: a decline needs the ceremony
   * fields (`status`, `choices`, `forgeActionEvent`) to be answerable, and a success needs the
   * lifecycle `reason` plus the recorded activation policy, which `SkillSaveResult.status` (the
   * SKILL's own status, `"candidate"`/`"active"`) does not carry.
   *
   * SKR-39(c): on THIS route the lifecycle `status` is always `"created"`, never `"activated"`,
   * whatever the workspace's activation policy says. `addAgentSkill` activates only when the
   * bounded promotion gate allows (`evaluateAutonomousSkillPromotion`), which needs helped
   * outcomes from two distinct sessions; a freshly minted candidate inherits that evidence only
   * when the caller passes `promotionSourceSkillIds`, and `saveSkillBody` deliberately does not
   * plumb it — no CLI or MCP save surface has promotion sources to supply, so the parameter would
   * ship with no caller rather than open a reachable branch. Read `selfService.reason` for which
   * bar declined; a body authored here starts as a `candidate` and is promoted by evidence later.
   *
   * Absent on the UPDATE branch, which never calls `addAgentSkill` (`mode === "updated"` is the
   * carrier there).
   */
  selfService?: SelfServiceResult<SkillCandidate>;
}

function refusal(slug: string, error: SkillSaveRefusal): SkillSaveResult {
  return { saved: false, decision: "refused", slug, error };
}

function hubRevisionOf(skill: SkillCandidate | undefined): number {
  const version = skill?.draftManifest?.version;
  if (typeof version === "number" && Number.isFinite(version)) return version;
  const parsed = typeof version === "string" ? Number.parseInt(version, 10) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * What a save may say about a near-duplicate it is NOT allowed to show. The dedup decline would
 * otherwise hand the caller `similar[0].body` — the neighbour's full rendered markdown — plus a
 * `reason` that names it and `choices` that instruct a read of it. Deliberately names nothing: no
 * slug, no name, no id, no count of rows in the scope.
 */
const WITHHELD_NEIGHBOUR_REASON =
  "skill save refuses this body: a similar skill already exists in this scope and your seat cannot read it, " +
  "so this save cannot be reconciled against it. Choose a clearly distinct skill, or ask the owner of the " +
  "existing one to share it with your seat.";

/**
 * Drop every neighbour the saving actor could not have READ, using the read path's own predicate.
 *
 * SKR-36 is an OVERWRITE gate; this is the same class on the adjacent path. The dedup gate inside
 * `addAgentSkill` now filters its authoring replies by actor visibility. This wrapper also
 * enforces the boundary when a store returns a neighbour the saving snapshot cannot read.
 * Before the shared guard, a near-duplicate of a seat-private body returned that body verbatim
 * to a foreign write seat; the overwrite gate never fired because the CREATE branch declined.
 *
 * Fail-closed on purpose: a neighbour id that is not resolvable in this snapshot cannot be PROVEN
 * readable, so it is withheld. On a diet that omits the `skills` facet that trades an answerable
 * decline for a non-disclosing one, which is the right direction for a body.
 */
function readableNeighbours(
  similar: SimilarSkillRead[] | undefined,
  context: { snapshot: HubDataset; workspaceId: UUID; projectId?: UUID; actorId: UUID }
): { readable: SimilarSkillRead[]; withheld: number } {
  if (!similar || similar.length === 0) return { readable: [], withheld: 0 };
  const readable = similar.filter((entry) => {
    const row = context.snapshot.skills.find((candidate) => candidate.id === entry.skillId);
    if (!row) return false;
    return isSkillLoadableByActor({
      dataset: context.snapshot,
      workspaceId: context.workspaceId,
      projectId: context.projectId,
      actorId: context.actorId,
      skill: row
    });
  });
  return { readable, withheld: similar.length - readable.length };
}

/**
 * Evidence keys the hub computes about a skill body. A caller's copy is never persisted. ONE list
 * for every door that writes a skill row from caller input: `saveSkillBody` (create and update),
 * the `add_skill` graph mutation and the native `hub.add_skill` / `hub.propose_skill` executor
 * (`graph-mutations/handlers-intake.ts` re-exports both names), so the doors cannot drift.
 */
export const ADD_SKILL_HUB_COMPUTED_EVIDENCE = [
  "draftContent",
  "generatedBy",
  "contentSha",
  // The other spelling of a body digest. The hub never writes it into a skill row's evidence, so
  // a caller's copy would be the only one there and would read as a digest the hub recorded.
  "contentHash",
  "bodyless",
  "trust",
  "latestAgentSave"
] as const;

/**
 * Evidence records only the hub writes, which code elsewhere trusts as hub-written: `sync` and
 * `sourcePath` aim the skill hint load path (`context/skill-hints.ts`), `origin` (with
 * `origin.raw`) is read as imported frontmatter, `bench` marks a bench fixture, and the reconciler
 * reads `latestAcceptedLocalContribution`. The hub's own writers (`hub sync-skills`, import, the
 * seeded catalog) call the store directly and never pass through the caller doors.
 */
export const SKILL_HUB_WRITTEN_EVIDENCE = ["sync", "sourcePath", "origin", "bench", "latestAcceptedLocalContribution"] as const;

/**
 * Lifecycle keys `addAgentSkill` stamps on a new row. A create overwrites a caller's copy anyway
 * (they are spread last there); an update never reaches `addAgentSkill`, so the caller's copy has
 * to be removed for the stored row's values to survive.
 */
export const SKILL_LIFECYCLE_EVIDENCE = [
  "addedByPermissionedAgent",
  "activationPolicy",
  "promotionSourceSkillIds",
  "dedup",
  "autonomousPromotionGate",
  "dedupDispositionProof"
] as const;

/**
 * Caller evidence with every hub-owned key removed: the seven the hub computes about the body
 * (`ADD_SKILL_HUB_COMPUTED_EVIDENCE`), the records only the hub writes
 * (`SKILL_HUB_WRITTEN_EVIDENCE`) and the lifecycle keys `addAgentSkill` stamps
 * (`SKILL_LIFECYCLE_EVIDENCE`). A non-record value yields `{}`.
 */
export function stripHubComputedSkillEvidence(rawEvidence: unknown): Record<string, unknown> {
  const evidence: Record<string, unknown> =
    rawEvidence && typeof rawEvidence === "object" && !Array.isArray(rawEvidence) ? { ...(rawEvidence as Record<string, unknown>) } : {};
  for (const key of ADD_SKILL_HUB_COMPUTED_EVIDENCE) delete evidence[key];
  for (const key of SKILL_HUB_WRITTEN_EVIDENCE) delete evidence[key];
  for (const key of SKILL_LIFECYCLE_EVIDENCE) delete evidence[key];
  return evidence;
}

/**
 * The caller's own `evidence.surface`, used only when the typed `surface` input is absent — and
 * only when it names a REAL surface, so a free-form evidence record cannot smuggle an unknown
 * surface string into a durable row.
 */
function evidenceSurface(evidence: Record<string, unknown> | undefined): AgentSurface | undefined {
  const value = evidence?.surface;
  return typeof value === "string" && isAgentSurface(value) ? value : undefined;
}

function inScope(skill: SkillCandidate, workspaceId: UUID, projectId?: UUID): boolean {
  if (skill.workspaceId !== workspaceId) return false;
  return skill.scope === "global" || skill.projectId === projectId;
}

/**
 * Ledger id for a body saved through `hub skill save` — literally the reconciler's own id
 * function, so a slug saved here and later reconciled by `hub sync-skills` converges on ONE
 * ledger row instead of two views of the same file. Re-deriving the formula would let the two
 * copies drift apart silently; this alias exists only to name the save-side intent.
 */
export const skillSaveLedgerId = skillSyncLedgerId;

/**
 * Compose the ONE body-write path: gate the bytes, write the hub revision, plant the
 * stamped file, then record the ledger row (DESIGN D9/D10, §10 A2/A4).
 *
 * Every primitive here already existed and every one of them was reachable only
 * separately: `addAgentSkill` persisted a row whose `draftContent` no CLI flag could
 * fill, `skill-install --apply` wrote a file no hub row knew about, and
 * `evaluateSkillTrust` had exactly one caller (the import normalizer). The composition
 * is the product: a saved skill is simultaneously a hub revision, a loadable file, and a
 * ledger row that says the two agree.
 *
 * Refusal is total: a blocking finding writes NOTHING — no row, no file, no ledger row.
 * That is the narrow reading of "never refuse" the design settled on (§10 A2): a body
 * that fails the gate is parked, not propagated.
 */
export async function saveSkillBody(input: SkillSaveInput): Promise<SkillSaveResult> {
  // Authorization precedes all parsing, validation, hashing, and provider work.
  // CLI callers use this seam before reading a file or waiting for stdin, so a
  // denied seat cannot turn an unread body into an information or availability oracle.
  const accessSnapshot = input.store.snapshot();
  const actorAccess = resolveActorAccess(accessSnapshot, input.workspaceId, input.actorId);
  // rev-skill A-7: `sourceReceiptIds` and `sessionId` are stored verbatim on rows, receipts and
  // events below, so the one validator every skill door shares judges them first. A seat without
  // `write` keeps its own answer; its blocked receipt simply does not carry a session id that
  // failed the check.
  const idStrings = skillIdStringsRefusal(input);
  if (!actorAccess.permissions.includes("write")) {
    const now = input.now ?? new Date().toISOString();
    const requestedSlug = input.slug?.trim() ? slugifySkillName(input.slug) : "";
    const blockedReceipt = input.store.appendReceipt(createReceipt({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      sessionId: idStrings ? undefined : input.sessionId,
      toolName: "hub_skill_save",
      riskLevel: "write",
      status: "blocked",
      completedAt: now,
      input: { slug: requestedSlug || undefined },
      metadata: { requiredPermission: "write", role: actorAccess.role }
    }));
    return {
      saved: false,
      decision: "block",
      slug: requestedSlug,
      reason: "Saving a skill body requires an editor-capable agent identity.",
      receipt: blockedReceipt
    };
  }
  const body = input.body ?? "";
  const parsed = parseSkillMarkdown(body);
  const requestedSlug = (input.slug ?? parsed.name ?? "").trim();
  const slug = requestedSlug ? slugifySkillName(requestedSlug) : "";

  if (!slug) {
    return refusal(slug, {
      code: "missing_slug",
      message: "skill save requires a slug: pass it as the positional argument or give the body a frontmatter name."
    });
  }
  if (!body.trim()) {
    return refusal(slug, {
      code: "empty_body",
      message: `skill save refuses an empty body for "${slug}"; pass --content or --contentFile with the authored SKILL.md.`
    });
  }
  // The requested slug as written (`sa<ZWSP>ve` slugs to `sa-ve`) is judged by what it displays
  // as, too. For an ordinary slug `reservedSlug` is `slug` itself and the words are unchanged.
  const reservedSlug = reservedSkillVerbClaimedBy(requestedSlug);
  if (reservedSlug) {
    return refusal(slug, {
      code: "reserved_slug",
      message: `"${reservedSlug}" is a reserved skill sub-verb (${reservedSkillVerbNames.join(", ")}); a skill cannot claim that slug.`,
      hint: `Pick another slug. An existing skill named "${reservedSlug}" is readable with \`hub skill get ${reservedSlug}\`.`
    });
  }
  // Total refusal, like every rung above: no row, no receipt, no ledger row, no embedding request.
  // The message names the field and the rule, never the value.
  if (idStrings) {
    return refusal(slug, {
      code: idStrings.code,
      message: idStrings.reason,
      findings: [...idStrings.kinds]
    });
  }

  const now = input.now ?? new Date().toISOString();
  // The caller's evidence, minus the seven keys the hub computes about the body. Stripped ONCE, here,
  // so the create branch, the update branch and the surface fallback all read the same copy and
  // no caller of this function has to remember to do it. `existing.evidence` (the update branch)
  // is the hub's own history and is not touched. An absent record stays absent.
  const callerEvidence = input.evidence === undefined ? undefined : stripHubComputedSkillEvidence(input.evidence);
  const snapshot = input.store.snapshot();
  const scopedSkills = snapshot.skills.filter((candidate) => inScope(candidate, input.workspaceId, input.projectId));
  // The slug IS the identity: an existing live row is UPDATED in place. Resolving it before the
  // metadata gate lets a body-only save inherit the row's description and trigger instead of
  // demanding the author retype them, while still never letting the hub invent either one.
  const existing = scopedSkills.find(
    (candidate) =>
      candidate.status !== "archived" &&
      candidate.status !== "deprecated" &&
      slugifySkillName(candidate.name) === slug
  );

  // SKR-36. Scope + slug resolved that row; they did not authorize it. The update branch below
  // re-applies `addAgentSkill`'s workspace-`write` gate, but a write seat is workspace-wide while a
  // skill's audience is per-row: without this check any editor could overwrite a seat-private body
  // belonging to another seat — the highest-privilege write in the system, since that body is
  // injected into every future session that loads the slug. The predicate is the one the READ path
  // already uses (`isSkillLoadableByActor` → audience marking + SEC-05A pre-publication rule), so
  // the rule is exactly: what you cannot READ you can no longer OVERWRITE.
  //
  // That is the whole scope of this gate, and the boundary is worth naming: it closes OVERWRITE, not
  // SHADOW. `inScope` above matches a project row only on an exact `projectId`, so a foreign seat
  // saving the same slug at GLOBAL scope never meets a project-scoped private row and simply creates
  // its own row under that slug. Two rows, one slug, no escalation (each seat's exact read still
  // resolves its own row) — a separate hygiene row, not this gate.
  //
  // The refusal is `slug_taken` and it names no owner, no id, and no body. It is NOT a
  // non-disclosure guarantee about the slug itself: this is the tree's only unavailable-slug answer,
  // so receiving it does reveal that SOME non-archived row holds the name (see the code's own doc —
  // the oracle is accepted as bounded, the body is what is protected). It is checked BEFORE the
  // metadata fallbacks below, so the private row's own description and trigger cannot leak into the
  // answer either.
  if (
    existing &&
    !isSkillLoadableByActor({
      dataset: snapshot,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      skill: existing
    })
  ) {
    return refusal(slug, {
      code: "slug_taken",
      message: `skill save cannot write "${slug}": that slug is already taken in this scope.`,
      hint: "Choose a different slug, or ask the skill's owner to share it with your seat."
    });
  }

  const name = (existing?.name ?? input.name ?? parsed.name ?? slug).trim() || slug;
  // The reserved rung above judged the REQUESTED slug. A create stores `name`, and the row's own
  // slug is derived from it, so `{ slug: "harmless-slug", name: "save" }` would otherwise mint a
  // row that answers to `save`. Same refusal, same words. (On an update `name` is the stored
  // row's, whose slug IS the requested one and was judged above.)
  // A NEW name is also judged by what it displays as: `sa<ZWSP>ve` slugs to `sa-ve` and would be
  // stored reading as `save`. A stored row's name is not re-judged here, so a row that already
  // exists stays revisable under the slug it has always had.
  const writtenNameSlug = slugifySkillName(name);
  const nameSlug = writtenNameSlug !== slug && isReservedSkillVerbName(writtenNameSlug)
    ? writtenNameSlug
    : existing ? undefined : reservedSkillVerbClaimedBy(name);
  if (nameSlug) {
    return refusal(slug, {
      code: "reserved_slug",
      message: `"${nameSlug}" is a reserved skill sub-verb (${reservedSkillVerbNames.join(", ")}); a skill cannot claim that slug.`,
      hint: `Pick another name. An existing skill named "${nameSlug}" is readable with \`hub skill get ${nameSlug}\`.`
    });
  }
  const description = (input.description ?? parsed.description ?? existing?.description ?? "").trim();
  const triggerReason = (input.triggerReason ?? parsed.triggerReason ?? existing?.triggerReason ?? "").trim();
  if (!description || !triggerReason) {
    const missing = [
      ...(description ? [] : ["--description (or a frontmatter description)"]),
      ...(triggerReason ? [] : ["--triggerReason (or a frontmatter trigger)"])
    ];
    return refusal(slug, {
      code: "missing_metadata",
      message: `skill save requires ${missing.join(" and ")} for "${slug}"; the hub never invents a skill's description or trigger.`,
      findings: missing
    });
  }

  // W3-E-F1. The three rungs that judge the BYTES — secret, trust, validation — are the shared
  // gate's, not this function's. `evaluateSkillBodyGate` is the same sequence the Hermes pending
  // drain runs, so a body this path accepts and a body that path accepts can no longer diverge; the
  // rungs above are `hub skill save`'s own identity concerns (slug, ownership, metadata) and stay
  // here. `requireAllowedTrust` is left off deliberately: on this route the body comes from an
  // enrolled first-party agent with workspace `write`, so a merely-RECORDED warning rides along on
  // the row and content authority stays with the agent (the drain, reviewing someone else's
  // proposal, sets it).
  //
  // Ordering note: the gate needs the resolved name/description and the scoped rows, so `secret`
  // now answers AFTER `slug_taken`/`missing_metadata` rather than before them. Every one of those
  // answers refuses totally — no row, no file, no ledger row — and the secret rung still precedes
  // trust and validation inside the gate, so no scanner ever reports a credential as a formatting
  // error.
  const gate = evaluateSkillBodyGate({
    name,
    description,
    triggerReason,
    body,
    sourceTier: "first-party",
    mutationSite: "agent-authored",
    // An update must be charged the UPDATE description budget, not the new-skill budget — the same
    // resolution `hub skill-validate` performs — or a save would refuse a description the stored
    // row was grandfathered with.
    storedSkills: scopedSkills,
    ...(existing ? { targetSkillId: existing.id } : {})
  });
  // The guard keys on `allowed` and NOTHING else. Conjoining a second field (`&& gate.refusal`)
  // makes the ladder depend on two fields agreeing: a rung that refuses without naming itself would
  // walk past this block into `gate.trust` / `gate.validation`, which are legitimately absent on an
  // early-refusing path, and mint the revision anyway. `SkillBodyGateResult` now makes that shape
  // unconstructible, and `resolveSkillBodyGateRefusal` answers for the JS/cast path.
  if (!gate.allowed) {
    const refused = resolveSkillBodyGateRefusal(gate);
    // The gate's own messages are surface-neutral; `skill save` keeps saying which slug it refused
    // and in its own words, so the findings are re-rendered here rather than passed through. Each
    // rung's separator is part of the contract a caller parses, so each is spelled out.
    if (refused.code === "secret_detected") {
      return refusal(slug, {
        code: "secret_detected",
        message: `skill save refuses "${slug}": the body contains secret-looking material (${gate.secretTypes.join(", ")}). Store a vault reference instead.`,
        findings: [...gate.secretTypes]
      });
    }
    if (refused.code === "trust_blocked") {
      // `findings` are `kind: detail` pairs. The `|| refused.message` arm is unreachable from this
      // route — `evaluateSkillTrust` only returns `action: "block"` for an untrusted IMPORT, so a
      // refusal here always carries at least one blocking finding — and exists so a future tier
      // change cannot produce an empty refusal message.
      // A finding names its kind and never the text it matched: the answer does not repeat a
      // fragment of the request (the same holds for the validation arm and both evidence refusals).
      const findings = refused.findings.map(withoutMatchedSkillFindingText);
      return refusal(slug, {
        code: "trust_blocked",
        message: `skill save refuses "${slug}": ${findings.join("; ") || refused.message}`,
        findings
      });
    }
    if (refused.code === "validation_failed") {
      const errors = (gate.validation?.errors ?? refused.findings).map(withoutMatchedSkillFindingText);
      // `|| refused.message` mirrors the trust arm. A real validation failure always carries at
      // least one error, so this preserves the message byte for byte; it exists so the synthesized
      // reasonless refusal (`resolveSkillBodyGateRefusal`, no findings) still says something rather
      // than refusing with a bare slug prefix.
      return refusal(slug, {
        code: "validation_failed",
        message: `skill save refuses "${slug}": ${errors.join(" ") || refused.message}`,
        findings: errors
      });
    }
    // `empty_body` is the only remaining gate code and this path already answered it above, before
    // the slug and store rungs. Anything else is a rung the gate grew without this caller: refuse
    // rather than fall through into a write.
    return refusal(slug, {
      code: refused.code,
      message: `skill save refuses "${slug}": ${refused.message}`,
      findings: refused.findings.map(withoutMatchedSkillFindingText)
    });
  }

  // No non-null assertion: past the guard the gate result is narrowed to its allowed branch, where
  // both summaries are required. The `!`s that used to sit here are what turned a gate bypass from
  // a crash into a silent write with `trust: undefined` on the receipt.
  const trustSummary = gate.trust;
  const validationSummary = gate.validation;
  const contentSha = skillContentDigest(body);

  // adr-skill-body-ledger-v0: the skill's recorded body history, read on demand for THIS skill
  // only (the hydrated version facet is heads-only, and a body write does not request it). Read
  // BEFORE the write so the baseline decision below sees the ledger as the write found it.
  const bodyHistory = existing
    ? await loadSkillBodyVersions(input.store, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        skillId: existing.id
      })
    : [];

  let skillId: UUID;
  let revision: number;
  let status: string;
  let savedName = name;
  let mode: "created" | "updated";
  let receipt: ToolCallReceipt | undefined;
  // The create branch's own outcome, kept for the SUCCESS return too: `status` on the result below
  // is the SKILL's status ("candidate"/"active"), so `selfService` is the only carrier left for the
  // lifecycle `reason` and the recorded activation policy. Not for a `"created"` versus
  // `"activated"` distinction — see `SkillSaveResult.selfService` (SKR-39(c)): `"activated"` is
  // unreachable on this route, because nothing here supplies `promotionSourceSkillIds` and a
  // freshly minted candidate therefore never clears the bounded-promotion evidence bar.
  let selfService: SelfServiceResult<SkillCandidate> | undefined;
  // The row this write produced, for the version-ledger record below.
  let written: SkillCandidate;

  if (existing) {
    // THE update branch does not pass through `addAgentSkill`, so it must apply that function's
    // own gate itself (`self-service.ts` → `resolveActorAccess(...).permissions.includes("write")`).
    // Without this, a viewer-seat identity could rewrite the body of an ACTIVE skill — the highest
    // privilege write in the system (prompt content injected into every future session on every
    // machine) — while the same actor creating a NEW slug was correctly refused. One predicate,
    // both branches; refused before any row, file, or ledger write.
    const actorAccess = resolveActorAccess(snapshot, input.workspaceId, input.actorId);
    if (!actorAccess.permissions.includes("write")) {
      const blockedReceipt = input.store.appendReceipt(createReceipt({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        sessionId: input.sessionId,
        toolName: "hub_skill_save",
        riskLevel: "write",
        status: "blocked",
        completedAt: now,
        input: { slug, skillId: existing.id, contentSha, mode: "updated" },
        metadata: { mode: "updated", requiredPermission: "write", role: actorAccess.role }
      }));
      return {
        saved: false,
        decision: "block",
        mode: "updated",
        slug,
        skillId: existing.id,
        name: existing.name,
        reason: "Updating a skill body requires an editor-capable agent identity.",
        receipt: blockedReceipt,
        trust: trustSummary,
        validation: validationSummary
      };
    }
    // W7-SSE-1. The create branch hands the caller's evidence to `addAgentSkill`, whose package
    // validation scans it (secret, injection); this branch never reaches that function, so it
    // asks the shared gate's evidence rung (`evaluateSkillEvidenceGate`, the same validator).
    // The body, name, description and trigger
    // already cleared the gate above under the UPDATE description budget, so with the same
    // arguments plus the evidence any error here is the evidence's. Refused like the create
    // branch refuses it: `decision: "block"`, the validator's own sentences (the secret
    // error never quotes the value; an injection or destructive-command finding names its kind
    // and not the fragment it matched, exactly as the create branch's answer does), one blocked
    // receipt, and nothing written to the row. `existing.evidence` is the hub's stored history
    // and is not re-judged. No caller evidence, no scan.
    if (callerEvidence && Object.keys(callerEvidence).length > 0) {
      const evidenceGate = evaluateSkillEvidenceGate({
        name,
        description,
        triggerReason,
        body,
        evidence: callerEvidence,
        storedSkills: scopedSkills,
        targetSkillId: existing.id
      });
      if (!evidenceGate.allowed) {
        const blockedReceipt = input.store.appendReceipt(createReceipt({
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          sessionId: input.sessionId,
          toolName: "hub_skill_save",
          riskLevel: "write",
          status: "blocked",
          completedAt: now,
          input: { slug, skillId: existing.id, contentSha, mode: "updated" },
          metadata: { mode: "updated", refusal: "validation_failed", kinds: evidenceGate.kinds }
        }));
        return {
          saved: false,
          decision: "block",
          mode: "updated",
          slug,
          skillId: existing.id,
          name: existing.name,
          reason: `Skill package validation failed: ${evidenceGate.errors.map(withoutMatchedSkillFindingText).join(" ")}`,
          receipt: blockedReceipt,
          trust: trustSummary,
          validation: validationSummary
        };
      }
    }
    // Same seam `sync-skills` uses to land an accepted local contribution: one appended
    // candidate carrying the next `draftManifest.version`. Never a second active-slug row —
    // `addAgentSkill` would (correctly) refuse that with `must_read_similar`.
    revision = hubRevisionOf(existing) + 1;
    const draftManifest =
      existing.draftManifest && typeof existing.draftManifest === "object" && !Array.isArray(existing.draftManifest)
        ? existing.draftManifest
        : {};
    const updated = input.store.appendSkillCandidate({
      ...existing,
      description,
      triggerReason,
      draftContent: body,
      draftManifest: { ...draftManifest, version: revision },
      evidence: {
        ...existing.evidence,
        ...(callerEvidence ?? {}),
        // SKR-39(a). The hub-computed keys win on BOTH branches. The create branch gets this for
        // free (its composed keys are spread last); the update branch has to say it, and it has to
        // say all three the input doc promises — not just `trust`. A caller-supplied
        // `evidence.contentSha` used to land on the row verbatim, so a later reader could not tell
        // the row's recorded digest from one the writer simply asserted, and `generatedBy` kept the
        // previous revision's producer while this revision came from `hub skill save`.
        generatedBy: "hub skill save",
        contentSha,
        bodyless: false,
        trust: trustSummary,
        latestAgentSave: {
          savedAt: now,
          actorId: input.actorId,
          sessionId: input.sessionId,
          contentSha,
          revision,
          trust: trustSummary
        }
      },
      updatedAt: now
    });
    written = updated;
    skillId = updated.id;
    status = updated.status;
    savedName = updated.name;
    mode = "updated";
    receipt = input.store.appendReceipt(
      createReceipt({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        sessionId: input.sessionId,
        toolName: "hub_skill_save",
        riskLevel: "write",
        status: "executed",
        completedAt: now,
        input: { slug, skillId, revision, contentSha, sourceReceiptIds: input.sourceReceiptIds },
        outputHash: sha256({ skillId, revision, contentSha }),
        metadata: { mode, trust: trustSummary }
      })
    );
  } else {
    // TIDY-0923-GPF-W1-C4: the body has cleared every refusal rung above, so only now may it reach
    // an embedding provider; the update branch never reads embeddings and never prepares them.
    const createEvidence = {
      ...(callerEvidence ?? {}),
      generatedBy: "hub skill save",
      surface: input.surface ?? evidenceSurface(callerEvidence),
      contentSha,
      bodyless: false,
      trust: trustSummary
    };
    // W7-SSE-2. The BODY cleared its gate above, but the caller's dedup query also carries the
    // caller's EVIDENCE, and `addAgentSkill` is what validates that. Its two pre-similarity
    // refusals (write seat, package validation of the evidence envelope) are therefore asked
    // before any embedding is prepared, the same way the bodyless executor branch asks them: a
    // request they refuse never reads embeddings, so none are made and `addAgentSkill` gives its
    // own answer below. A secret-shaped value would have been redacted from the query by
    // `embedOne`; the rest of a refused evidence record would not.
    const clearsPreSimilarity = !input.prepareEmbeddings || agentSkillClearsPreSimilarityGates({
      dataset: snapshot,
      workspaceId: input.workspaceId,
      actorId: input.actorId,
      name,
      description,
      triggerReason,
      evidence: createEvidence,
      draftContent: body
    });
    const prepared: Pick<SkillSaveInput, "preparedQueryEmbedding" | "preparedSkillEmbeddings" | "preparedEmbeddingsLowConfidence"> =
      input.prepareEmbeddings
        ? clearsPreSimilarity ? await input.prepareEmbeddings() : {}
        : input;
    const result = input.store.addAgentSkill({
      dataset: snapshot,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      name,
      description,
      triggerReason,
      surface: input.surface,
      sourceReceiptIds: input.sourceReceiptIds,
      sessionId: input.sessionId,
      now,
      draftContent: body,
      acknowledgedSimilarSkillIds: input.acknowledgedSimilarSkillIds,
      dedupDecision: input.dedupDecision,
      recommendationId: input.recommendationId,
      expectedRevision: input.expectedRevision,
      preparedQueryEmbedding: prepared.preparedQueryEmbedding,
      preparedSkillEmbeddings: prepared.preparedSkillEmbeddings,
      preparedEmbeddingsLowConfidence: prepared.preparedEmbeddingsLowConfidence,
      evidence: createEvidence
    });
    if (!result.resource) {
      // Every channel that can describe ANOTHER skill goes through the read predicate before it
      // leaves: `similar` (which carries the rendered body), the `reason` (the forced-read gate
      // spells out `"<name>" (<id>)`), and `choices` (which embed the id and instruct a read this
      // seat cannot perform). When something is withheld the decline stays a decline — the write
      // still did not happen — but it stops being answerable-by-disclosure, because a read this
      // actor cannot make is not an instruction the hub should issue.
      const neighbours = readableNeighbours(result.similar, {
        snapshot,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId
      });
      const disclosed = neighbours.withheld === 0;
      // `addAgentSkill`'s validation refusal joins the validator's sentences, and a content-trust
      // sentence quotes the fragment it matched. This door answers with the finding kind alone,
      // on the reason and on the nested copy; the stored receipt is the store's own and holds
      // hashes, not the sentence.
      const staticReason = withoutMatchedSkillFindingText(result.reason);
      const selfServiceView: SelfServiceResult<SkillCandidate> = disclosed
        ? staticReason === result.reason ? result : { ...result, reason: staticReason }
        : {
            decision: result.decision,
            status: result.status,
            reason: WITHHELD_NEIGHBOUR_REASON,
            requiredPermission: result.requiredPermission,
            actorAccess: result.actorAccess,
            ...(neighbours.readable.length > 0 ? { similar: neighbours.readable } : { similar: undefined }),
            // Rehash only the disclosed copy. The store's private receipt and later ledger
            // links retain the original audit hash; this projection is never appended.
            receipt: recomputeReceiptHash({
              ...result.receipt,
              outputHash: sha256({
                decision: result.decision,
                status: result.status,
                reason: WITHHELD_NEIGHBOUR_REASON,
                similar: neighbours.readable
              })
            })
          };
      return {
        saved: false,
        decision: result.decision === "must_read_similar" ? "must_read_similar" : "block",
        slug,
        name,
        reason: selfServiceView.reason,
        ...(neighbours.readable.length > 0 ? { similar: neighbours.readable } : {}),
        receipt: selfServiceView.receipt,
        trust: trustSummary,
        validation: validationSummary,
        selfService: selfServiceView
      };
    }
    written = result.resource;
    skillId = result.resource.id;
    revision = hubRevisionOf(result.resource);
    status = result.resource.status;
    savedName = result.resource.name;
    mode = "created";
    receipt = result.receipt;
    selfService = result;
  }

  // adr-skill-body-ledger-v0: the accepted write lands in the version ledger — a baseline row for
  // the prior state when the ledger does not already hold it (a skill minted or last written by a
  // path that did not version), then the written state — so a single-step rollback
  // (`skill-body-rollback.ts`) can restore body, description and trigger. Queued BEFORE the flush,
  // so it rides the same ack as the hub row it describes. Both rows cite this save's receipt.
  recordSkillBodyWrite(input.store, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    prior: existing && input.versionBaseline?.id === existing.id ? input.versionBaseline : existing,
    written,
    history: bodyHistory,
    writer: "save",
    changeSummary: `hub skill save: ${mode} "${savedName}" at revision ${revision}.`,
    sourceReceiptIds: receipt ? [receipt.id] : [],
    extras: {
      ...(input.recommendationId ? { sourceRecommendationId: input.recommendationId } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {})
    }
  });

  // A4: the hub write must ack BEFORE anything local claims to be in sync.
  await input.flush?.();

  const install = await input.install?.({ slug, body, skillId, status, revision });
  let ledger: SkillSyncState | undefined;
  // Only an install that actually landed the stamped bytes earns a ledger row. A skipped write
  // (an unmanaged file already at that path) must NOT be recorded as `synced` — that row is
  // precisely the false "local matches hub" the reconciler would later act on.
  if (install?.stamped) {
    ledger = input.store.upsertSkillSyncState({
      id: skillSaveLedgerId({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        surface: install.surface,
        rootPath: install.installDir,
        slug
      }),
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      scope: input.projectId ? "project" : "global",
      surface: install.surface,
      rootPath: install.installDir,
      slug,
      contentSha,
      hubSkillId: skillId,
      hubRevision: revision,
      lastSyncedAt: now,
      status: "synced",
      createdAt: now,
      updatedAt: now
    });
  }

  return {
    saved: true,
    decision: "allow",
    mode,
    slug,
    skillId,
    name: savedName,
    revision,
    status,
    path: install?.path,
    stamped: install?.stamped,
    install,
    ledger,
    receipt,
    reason: selfService?.reason,
    trust: trustSummary,
    validation: validationSummary,
    selfService
  };
}
