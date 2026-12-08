import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync, type Dirent } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import {
  createReceipt,
  createSkillUsageRecord,
  evaluateSkillBodyGate,
  InMemoryHubStore,
  parseSkillMarkdown,
  renderSkillMarkdown,
  skillTrustSourceTierForImportSurface,
  slugifySkillName,
  type HubStore,
  type SkillBodyGateResult,
  type SkillCandidate,
  type SkillOrigin,
  type SkillTrustMutationSite
} from "@serai/core";
import type { HermesHostCapabilityReport } from "./hermes-host-capabilities.js";
import { hermesHomeDir, type HermesPathOptions } from "./skill-roots.js";
import {
  executeHermesSkillHostTransition,
  hermesSkillPendingFingerprint,
  type HermesSkillHostTransition,
  type HermesSkillHostTransitionResult
} from "./hermes-skill-host.js";
import {
  assertHermesHubMaterializationPath,
  hermesHubSkillDir,
  hermesHubSkillFile,
  hermesHubSkillsRoot
} from "./hermes-skill-paths.js";

const PENDING_ID = /^[0-9a-f]{8}$/;
const MAX_PENDING_BYTES = 512 * 1024;
/**
 * Directory-scan ceiling for the pending outbox. Exported so every reader of this directory —
 * the drainer and the SessionStart depth probe — shares ONE bound; a probe that walks further
 * than the drainer would report on files the drainer will never reach.
 */
export const MAX_PENDING_DIRECTORY_SCAN = 100;
const PENDING_QUARANTINE_DIR = ".serai-quarantine";

/** Whether a directory entry is a drainable pending record, by the drainer's own naming rule. */
export function isHermesSkillPendingFileName(name: string): boolean {
  return name.endsWith(".json") && PENDING_ID.test(name.slice(0, -5));
}

export const hermesSkillPendingActions = [
  "create",
  "edit",
  "patch",
  "delete",
  "write_file",
  "remove_file"
] as const;

export type HermesSkillPendingAction = typeof hermesSkillPendingActions[number];
export type HermesSkillPendingClass = "create" | "update" | "lifecycle" | "support-file-deferred";

export interface HermesSkillPendingRecord {
  id: string;
  subsystem: "skills";
  action: HermesSkillPendingAction;
  origin: string;
  createdAt?: string;
  payload: Record<string, unknown> & { action: HermesSkillPendingAction };
}

export interface LoadedHermesSkillPending {
  record: HermesSkillPendingRecord;
  path: string;
  root: string;
  fingerprint: string;
}

export interface IngestHermesSkillPendingInput {
  homeDir: string;
  /** Host `HERMES_HOME` selection (see `hermesHomeDir`); absent means `<homeDir>/.hermes`. */
  hermesHome?: string;
  pendingId: string;
  expectedPendingFingerprint?: string;
  workspaceId: string;
  projectId?: string;
  actorId: string;
  sessionId?: string;
  sourceReceiptId?: string;
  modelName?: string;
  modelProvider?: string;
  now?: string;
}

export type HermesSkillPendingIngestOutcome =
  | { kind: "candidate"; pendingFingerprint: string; skillId: string; decision?: string; reason?: string }
  | { kind: "contribution"; pendingFingerprint: string; skillId: string; contributionId?: string }
  | { kind: "lifecycle"; pendingFingerprint: string; skillId: string; action: "delete" }
  | { kind: "deferred"; pendingFingerprint: string; reason: string }
  | { kind: "conflict"; pendingFingerprint: string; reason: string }
  /**
   * The body failed the shared skill-save gate (secret / trust / validation). Distinct from
   * `conflict` on purpose: a conflict is a state disagreement that a later hub state can resolve,
   * a refusal is a verdict on the BYTES that will not change until the record itself changes.
   * `findingKinds` names WHAT was found and never reproduces it.
   */
  | { kind: "refused"; pendingFingerprint: string; reason: string; findingKinds: string[] };

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const source = value as Record<string, unknown>;
    return `{${Object.keys(source)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(source[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha256(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function textHash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function isWithin(child: string, parent: string): boolean {
  const path = relative(parent, child);
  return path === "" || (!path.startsWith("..") && !isAbsolute(path));
}

function asAction(value: unknown): HermesSkillPendingAction | undefined {
  return typeof value === "string" && hermesSkillPendingActions.includes(value as HermesSkillPendingAction)
    ? value as HermesSkillPendingAction
    : undefined;
}

export function hermesSkillPendingRoot(homeDir: string, options: HermesPathOptions = {}): string {
  return join(hermesHomeDir(homeDir, options), "pending", "skills");
}

export function classifyHermesSkillPending(action: HermesSkillPendingAction): HermesSkillPendingClass {
  if (action === "create") return "create";
  if (action === "edit" || action === "patch") return "update";
  if (action === "delete") return "lifecycle";
  return "support-file-deferred";
}

export function readHermesSkillPending(input: { homeDir: string; pendingId: string } & HermesPathOptions): LoadedHermesSkillPending {
  if (!PENDING_ID.test(input.pendingId)) {
    throw new Error("Invalid Hermes skill pending id");
  }
  const root = hermesSkillPendingRoot(input.homeDir, input);
  const path = join(root, `${input.pendingId}.json`);
  let rootRealpath: string;
  let fileRealpath: string;
  try {
    rootRealpath = realpathSync(root);
    fileRealpath = realpathSync(path);
  } catch {
    throw new Error(`Hermes skill pending record ${input.pendingId} does not exist`);
  }
  if (!isWithin(fileRealpath, rootRealpath)) {
    throw new Error("Hermes skill pending record resolves outside canonical root");
  }
  const stats = statSync(fileRealpath);
  if (!stats.isFile()) throw new Error("Hermes skill pending record is not a regular file");
  if (stats.size > MAX_PENDING_BYTES) throw new Error("Hermes skill pending record exceeds size limit");

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(fileRealpath, "utf8")) as unknown;
  } catch {
    throw new Error("Hermes skill pending record is malformed JSON");
  }
  const envelope = record(raw);
  if (!envelope) throw new Error("Hermes skill pending record must be an object");
  if (envelope.id !== input.pendingId) throw new Error("Hermes skill pending record id mismatch");
  if (envelope.subsystem !== "skills") throw new Error("Hermes skill pending record subsystem mismatch");
  const action = asAction(envelope.action);
  if (!action) throw new Error("Hermes skill pending record action is unsupported");
  if (typeof envelope.origin !== "string" || !envelope.origin.trim()) {
    throw new Error("Hermes skill pending record origin is required");
  }
  const payload = record(envelope.payload);
  if (!payload) throw new Error("Hermes skill pending record payload is required");
  const payloadAction = asAction(payload.action);
  if (!payloadAction || payloadAction !== action) {
    throw new Error("Hermes skill pending record action mismatch");
  }

  const recordValue: HermesSkillPendingRecord = {
    id: input.pendingId,
    subsystem: "skills",
    action,
    origin: envelope.origin,
    createdAt: typeof envelope.created_at === "string" ? envelope.created_at : undefined,
    payload: { ...payload, action }
  };
  return {
    record: recordValue,
    path,
    root,
    fingerprint: hermesSkillPendingFingerprint({
      id: recordValue.id,
      subsystem: recordValue.subsystem,
      action: recordValue.action,
      origin: recordValue.origin,
      payload: recordValue.payload
    })
  };
}

function skillInScope(skill: SkillCandidate, workspaceId: string, projectId?: string): boolean {
  if (skill.workspaceId !== workspaceId) return false;
  return skill.scope === "global" || Boolean(projectId && skill.projectId === projectId);
}

function originForPending(origin: string): SkillOrigin {
  if (origin === "background_review") return "background-review";
  if (origin === "curator") return "gardener";
  return "agent";
}

function existingIngestOutcome(
  store: HubStore,
  pendingFingerprint: string,
  scope: { workspaceId: string; projectId?: string }
): HermesSkillPendingIngestOutcome | undefined {
  const receipt = store.snapshot().receipts.find((candidate) =>
    candidate.workspaceId === scope.workspaceId &&
    candidate.projectId === scope.projectId &&
    candidate.toolName === "hub_hermes_skill_pending_ingest" &&
    candidate.metadata?.pendingFingerprint === pendingFingerprint
  );
  const metadata = receipt?.metadata;
  if (!metadata) return undefined;
  const kind = metadata?.outcomeKind;
  if (kind === "candidate" && typeof metadata.skillId === "string") {
    return {
      kind,
      pendingFingerprint,
      skillId: metadata.skillId,
      decision: typeof metadata.decision === "string" ? metadata.decision : undefined,
      reason: typeof metadata.reason === "string" ? metadata.reason : undefined
    };
  }
  if (kind === "contribution" && typeof metadata.skillId === "string") {
    return {
      kind,
      pendingFingerprint,
      skillId: metadata.skillId,
      contributionId: typeof metadata.contributionId === "string" ? metadata.contributionId : undefined
    };
  }
  if (kind === "lifecycle" && typeof metadata.skillId === "string" && metadata.action === "delete") {
    return { kind, pendingFingerprint, skillId: metadata.skillId, action: "delete" };
  }
  if ((kind === "deferred" || kind === "conflict") && typeof metadata.reason === "string") {
    return { kind, pendingFingerprint, reason: metadata.reason };
  }
  if (kind === "refused" && typeof metadata.reason === "string") {
    const findingKinds = Array.isArray(metadata.findingKinds)
      ? metadata.findingKinds.filter((value): value is string => typeof value === "string")
      : [];
    return { kind, pendingFingerprint, reason: metadata.reason, findingKinds };
  }
  return undefined;
}

function ingestExistsOutsideScope(
  store: HubStore,
  pendingFingerprint: string,
  scope: { workspaceId: string; projectId?: string }
): boolean {
  return store.snapshot().receipts.some((receipt) =>
    receipt.toolName === "hub_hermes_skill_pending_ingest" &&
    receipt.metadata?.pendingFingerprint === pendingFingerprint &&
    (receipt.workspaceId !== scope.workspaceId || receipt.projectId !== scope.projectId)
  );
}

function appendIngestReceipt(
  store: HubStore,
  input: IngestHermesSkillPendingInput,
  loaded: LoadedHermesSkillPending,
  outcome: HermesSkillPendingIngestOutcome,
  metadata: Record<string, unknown> = {}
): void {
  const now = input.now ?? new Date().toISOString();
  const executed = outcome.kind === "candidate" || outcome.kind === "contribution" || outcome.kind === "lifecycle";
  store.appendReceipt(createReceipt({
    id: randomUUID(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    sessionId: input.sessionId,
    toolName: "hub_hermes_skill_pending_ingest",
    riskLevel: "write",
    // A refusal is a decided verdict, not work still queued: recording it as `planned` would leave
    // the audit trail claiming the hub still intends to ingest a body it will never accept.
    status: executed ? "executed" : outcome.kind === "refused" ? "blocked" : "planned",
    completedAt: executed ? now : undefined,
    input: {
      pendingId: loaded.record.id,
      pendingFingerprint: loaded.fingerprint,
      operation: loaded.record.action,
      writeOrigin: loaded.record.origin,
      sourceReceiptId: input.sourceReceiptId
    },
    outputHash: sha256({ outcome, metadata }),
    metadata: {
      pendingId: loaded.record.id,
      pendingFingerprint: loaded.fingerprint,
      operation: loaded.record.action,
      writeOrigin: loaded.record.origin,
      sourceReceiptId: input.sourceReceiptId,
      outcomeKind: outcome.kind,
      deferred: outcome.kind === "deferred",
      ...("skillId" in outcome ? { skillId: outcome.skillId } : {}),
      ...("contributionId" in outcome ? { contributionId: outcome.contributionId } : {}),
      ...("decision" in outcome ? { decision: outcome.decision } : {}),
      ...("reason" in outcome ? { reason: outcome.reason } : {}),
      ...metadata
    }
  }));
}

function pendingProvenance(input: IngestHermesSkillPendingInput, loaded: LoadedHermesSkillPending, contentHash: string) {
  return {
    pendingId: loaded.record.id,
    pendingFingerprint: loaded.fingerprint,
    writeOrigin: loaded.record.origin,
    sourceReceiptId: input.sourceReceiptId,
    sessionId: input.sessionId,
    operation: loaded.record.action,
    contentHash,
    ...(input.modelName ? { modelName: input.modelName } : {}),
    ...(input.modelProvider ? { modelProvider: input.modelProvider } : {})
  };
}

/**
 * The tier the Hermes surface already carries everywhere else in the tree
 * (`skillTrustSourceTierForImportSurface("hermes") === "allowlisted"`), re-derived rather than
 * re-typed so a change to that classification reaches this gate too.
 */
const hermesPendingSourceTier = skillTrustSourceTierForImportSurface("hermes");

function hermesPendingMutationSite(action: HermesSkillPendingAction): SkillTrustMutationSite {
  return action === "patch" ? "patch" : "agent-authored";
}

/**
 * Run the SAME secret → trust → validation sequence `saveSkillBody` runs, before any Hermes-authored
 * body becomes durable hub state (DESIGN §13 N21, §10 A2).
 *
 * Before this, the ingest path appended a candidate directly: `addAgentSkill` validated the package
 * but nothing scanned for credentials or ran the trust catalog, and the UPDATE path
 * (`updatePendingCandidate`) recorded a contribution with NO gate at all. A background review on the
 * host could therefore put a body into the hub that `hub skill save` would have refused outright.
 *
 * `requireAllowedTrust` is ON here and off in `hub skill save`: an allowlisted surface never
 * produces `action: "block"` (`skill-trust.ts:77-82` blocks only an untrusted IMPORT), so accepting
 * `record` would make the trust rung decorative on exactly this path. A flagged record is parked as
 * `refused` — it stays on disk, nothing is deleted, and a human can still act on it.
 *
 * Returns the refusal outcome (already receipted) or `undefined` when the body may proceed.
 */
function refuseGatedHermesPendingBody(
  store: HubStore,
  input: IngestHermesSkillPendingInput,
  loaded: LoadedHermesSkillPending,
  body: {
    name: string;
    description: string;
    triggerReason?: string;
    content: string;
    targetSkillId?: string;
  }
): HermesSkillPendingIngestOutcome | undefined {
  const gate: SkillBodyGateResult = evaluateSkillBodyGate({
    name: body.name,
    description: body.description,
    triggerReason: body.triggerReason,
    body: body.content,
    sourceTier: hermesPendingSourceTier,
    mutationSite: hermesPendingMutationSite(loaded.record.action),
    storedSkills: store.snapshot().skills.filter((skill) => skillInScope(skill, input.workspaceId, input.projectId)),
    targetSkillId: body.targetSkillId,
    requireAllowedTrust: true
  });
  if (gate.allowed || !gate.refusal) return undefined;
  const outcome: HermesSkillPendingIngestOutcome = {
    kind: "refused",
    pendingFingerprint: loaded.fingerprint,
    // The gate's message names secret FAMILIES and finding KINDS only; it never quotes the body.
    reason: `${gate.refusal.code}: ${gate.refusal.message}`,
    findingKinds: [...gate.refusal.kinds]
  };
  appendIngestReceipt(store, input, loaded, outcome, {
    gateCode: gate.refusal.code,
    findingKinds: [...gate.refusal.kinds],
    ...(gate.trust ? { trust: gate.trust } : {}),
    ...(gate.validation ? { validationErrorCount: gate.validation.errors.length } : {})
  });
  return outcome;
}

function createPendingCandidate(
  store: HubStore,
  input: IngestHermesSkillPendingInput,
  loaded: LoadedHermesSkillPending
): HermesSkillPendingIngestOutcome {
  const payload = loaded.record.payload;
  const name = typeof payload.name === "string" ? payload.name.trim() : "";
  const content = typeof payload.content === "string" ? payload.content : "";
  if (!name || !content) {
    const outcome = { kind: "conflict", pendingFingerprint: loaded.fingerprint, reason: "create requires name and content" } as const;
    appendIngestReceipt(store, input, loaded, outcome);
    return outcome;
  }
  const parsed = parseSkillMarkdown(content);
  if (parsed.name && slugifySkillName(parsed.name) !== slugifySkillName(name)) {
    const outcome = { kind: "conflict", pendingFingerprint: loaded.fingerprint, reason: "pending name and authored frontmatter name differ" } as const;
    appendIngestReceipt(store, input, loaded, outcome);
    return outcome;
  }
  const description = parsed.description
    ?? (typeof payload.description === "string" ? payload.description : `Hermes-authored skill ${name}`);
  const triggerReason = parsed.triggerReason
    ?? (typeof payload.triggerReason === "string" ? payload.triggerReason : "Hermes native skill review");
  const refused = refuseGatedHermesPendingBody(store, input, loaded, { name, description, triggerReason, content });
  if (refused) return refused;
  const contentHash = textHash(content);
  const result = store.addAgentSkill({
    dataset: store.snapshot(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: "hermes",
    sessionId: input.sessionId,
    name,
    description,
    triggerReason,
    draftContent: content,
    origin: originForPending(loaded.record.origin),
    sourceReceiptIds: input.sourceReceiptId ? [input.sourceReceiptId] : undefined,
    evidence: {
      lifecycleAuthority: "hermes-native",
      hermesNative: pendingProvenance(input, loaded, contentHash)
    }
  });
  if (!result.resource) {
    const outcome = {
      kind: "conflict",
      pendingFingerprint: loaded.fingerprint,
      reason: result.reason || `Skill Forge decision ${result.decision} did not create a candidate`
    } as const;
    appendIngestReceipt(store, input, loaded, outcome, { decision: result.decision });
    return outcome;
  }
  if (!store.snapshot().skillUsage.some((usage) => usage.skillId === result.resource!.id)) {
    store.appendSkillUsage(createSkillUsageRecord(result.resource, input.now ?? new Date().toISOString()));
  }
  const outcome = {
    kind: "candidate",
    pendingFingerprint: loaded.fingerprint,
    skillId: result.resource.id,
    decision: result.decision,
    reason: result.reason
  } as const;
  appendIngestReceipt(store, input, loaded, outcome, { contentHash });
  return outcome;
}

function candidateRevision(skill: SkillCandidate): number {
  const manifest = record(skill.draftManifest);
  const revision = Number(manifest?.version);
  return Number.isFinite(revision) && revision >= 0 ? revision : 1;
}

function intendedUpdateBody(
  candidate: SkillCandidate,
  loaded: LoadedHermesSkillPending
): { body?: string; deferred?: string; conflict?: string } {
  const payload = loaded.record.payload;
  const current = candidate.draftContent ?? renderSkillMarkdown(candidate);
  if (loaded.record.action === "edit") {
    return typeof payload.content === "string" && payload.content
      ? { body: payload.content }
      : { conflict: "edit requires complete content" };
  }
  const filePath = typeof payload.file_path === "string" ? payload.file_path : undefined;
  if (filePath && filePath !== "SKILL.md") {
    return { deferred: "support-file patch is deferred until the package contract round-trips support files" };
  }
  const oldString = typeof payload.old_string === "string" ? payload.old_string : "";
  const newString = typeof payload.new_string === "string" ? payload.new_string : "";
  if (!oldString) return { conflict: "patch requires a non-empty old_string" };
  const count = current.split(oldString).length - 1;
  if (payload.replace_all === true) {
    return count > 0 ? { body: current.split(oldString).join(newString) } : { conflict: "patch old_string was not found" };
  }
  return count === 1
    ? { body: current.replace(oldString, newString) }
    : { conflict: "patch old_string must occur exactly once" };
}

function updatePendingCandidate(
  store: HubStore,
  input: IngestHermesSkillPendingInput,
  loaded: LoadedHermesSkillPending
): HermesSkillPendingIngestOutcome {
  const name = typeof loaded.record.payload.name === "string" ? loaded.record.payload.name.trim() : "";
  const slug = slugifySkillName(name);
  const candidates = store.snapshot().skills.filter((skill) =>
    skillInScope(skill, input.workspaceId, input.projectId) &&
    slugifySkillName(skill.name) === slug &&
    skill.status !== "archived" &&
    skill.status !== "deprecated"
  );
  if (!name || candidates.length !== 1) {
    const outcome = {
      kind: "conflict",
      pendingFingerprint: loaded.fingerprint,
      reason: candidates.length > 1 ? "multiple scoped canonical skills match the pending slug" : "no exact scoped canonical skill matches the pending slug"
    } as const;
    appendIngestReceipt(store, input, loaded, outcome);
    return outcome;
  }
  const candidate = candidates[0]!;
  const intended = intendedUpdateBody(candidate, loaded);
  if (intended.deferred) {
    const outcome = { kind: "deferred", pendingFingerprint: loaded.fingerprint, reason: intended.deferred } as const;
    appendIngestReceipt(store, input, loaded, outcome);
    return outcome;
  }
  if (!intended.body) {
    const outcome = { kind: "conflict", pendingFingerprint: loaded.fingerprint, reason: intended.conflict ?? "update could not be normalized" } as const;
    appendIngestReceipt(store, input, loaded, outcome);
    return outcome;
  }
  const refused = refuseGatedHermesPendingBody(store, input, loaded, {
    name: candidate.name,
    description: candidate.description,
    triggerReason: candidate.triggerReason,
    content: intended.body,
    // The UPDATE budget, not the new-skill budget: the stored row's own description is the
    // baseline, exactly as `saveSkillBody` resolves it for an in-place revision.
    targetSkillId: candidate.id
  });
  if (refused) return refused;
  const currentBody = candidate.draftContent ?? renderSkillMarkdown(candidate);
  const expectedContentHash = textHash(currentBody);
  const intendedContentHash = textHash(intended.body);
  const snapshot = store.snapshot();
  const latestVersion = snapshot.resourceVersions
    .filter((version) => version.resourceKind === "skill" && version.resourceId === candidate.id)
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
  const contribution = store.recordSkillContribution({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    proposedResourceId: candidate.id,
    canonicalKey: candidate.canonicalKey ?? `${candidate.workspaceId}:${candidate.projectId ?? "global"}:${slug}`,
    contentHash: intendedContentHash,
    parentVersionId: latestVersion?.id,
    sourceReceiptIds: input.sourceReceiptId ? [input.sourceReceiptId] : undefined
  });
  const now = input.now ?? new Date().toISOString();
  const existingState = snapshot.skillSyncStates.find((state) =>
    state.workspaceId === input.workspaceId &&
    state.projectId === input.projectId &&
    state.surface === "hermes" &&
    state.rootPath === loaded.root &&
    state.slug === slug
  );
  store.upsertSkillSyncState({
    id: existingState?.id ?? randomUUID(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope: input.projectId ? "project" : "global",
    surface: "hermes",
    rootPath: loaded.root,
    slug,
    contentSha: expectedContentHash,
    hubSkillId: candidate.id,
    hubRevision: candidateRevision(candidate),
    lastSyncedAt: existingState?.lastSyncedAt ?? now,
    status: "local-changed",
    createdAt: existingState?.createdAt ?? now,
    updatedAt: now
  });
  const outcome = {
    kind: "contribution",
    pendingFingerprint: loaded.fingerprint,
    skillId: candidate.id,
    contributionId: contribution.resolution.contributor.id
  } as const;
  appendIngestReceipt(store, input, loaded, outcome, {
    expectedContentHash,
    intendedContentHash,
    expectedHubRevision: candidateRevision(candidate),
    contributionReceiptId: contribution.receipt.id
  });
  return outcome;
}

function lifecyclePendingCandidate(
  store: HubStore,
  input: IngestHermesSkillPendingInput,
  loaded: LoadedHermesSkillPending
): HermesSkillPendingIngestOutcome {
  const name = typeof loaded.record.payload.name === "string" ? loaded.record.payload.name.trim() : "";
  const slug = slugifySkillName(name);
  const candidates = store.snapshot().skills.filter((skill) =>
    skillInScope(skill, input.workspaceId, input.projectId) && slugifySkillName(skill.name) === slug
  );
  if (!name || candidates.length !== 1) {
    const outcome = {
      kind: "conflict",
      pendingFingerprint: loaded.fingerprint,
      reason: candidates.length > 1
        ? "multiple scoped canonical skills match the lifecycle proposal"
        : "no exact scoped canonical skill matches the lifecycle proposal"
    } as const;
    appendIngestReceipt(store, input, loaded, outcome);
    return outcome;
  }
  const candidate = candidates[0]!;
  const outcome = {
    kind: "lifecycle",
    pendingFingerprint: loaded.fingerprint,
    skillId: candidate.id,
    action: "delete"
  } as const;
  appendIngestReceipt(store, input, loaded, outcome, {
    action: "delete",
    expectedHubRevision: candidateRevision(candidate),
    lifecycleAuthority: "hermes-native"
  });
  return outcome;
}

export function ingestHermesSkillPendingOnStore(
  store: HubStore,
  input: IngestHermesSkillPendingInput
): HermesSkillPendingIngestOutcome {
  const loaded = readHermesSkillPending(input);
  if (input.expectedPendingFingerprint && loaded.fingerprint !== input.expectedPendingFingerprint) {
    throw new Error("Hermes skill pending record changed since the recovery plan");
  }
  const existing = existingIngestOutcome(store, loaded.fingerprint, input);
  if (existing) return existing;
  if (ingestExistsOutsideScope(store, loaded.fingerprint, input)) {
    const outcome: HermesSkillPendingIngestOutcome = {
      kind: "conflict",
      pendingFingerprint: loaded.fingerprint,
      reason: "This Hermes pending operation is already governed by another workspace/project scope."
    };
    appendIngestReceipt(store, input, loaded, outcome, { crossScopeCustodyConflict: true });
    return outcome;
  }
  const classification = classifyHermesSkillPending(loaded.record.action);
  if (classification === "create") return createPendingCandidate(store, input, loaded);
  if (classification === "update") return updatePendingCandidate(store, input, loaded);
  if (classification === "lifecycle") return lifecyclePendingCandidate(store, input, loaded);
  const reason = "support-file operation is deferred until the package contract round-trips support files";
  const outcome = { kind: "deferred", pendingFingerprint: loaded.fingerprint, reason } as const;
  appendIngestReceipt(store, input, loaded, outcome);
  return outcome;
}

export interface HermesSkillPendingRecoveryPlanEntry {
  pendingId: string;
  pendingFingerprint: string;
}

export interface RecoverHermesSkillPendingOutboxInput extends Omit<IngestHermesSkillPendingInput, "pendingId" | "expectedPendingFingerprint"> {
  limit?: number;
  plannedEntries?: readonly HermesSkillPendingRecoveryPlanEntry[];
  quarantineMalformed?: boolean;
  recoverySource?: "session-start" | "operator-command";
}

export interface RecoverHermesSkillPendingOutboxResult {
  scanned: number;
  recovered: number;
  deferred: number;
  conflicts: number;
  /** Bodies the shared skill-save gate refused. Counted apart from `conflicts`: no later hub state resolves them. */
  refused: number;
  failed: number;
  quarantined: number;
  retainedForRetry: number;
}

export type HermesSkillPendingPlanVerdict =
  | "ready"
  | "deferred"
  | "conflict"
  | "refused"
  | "malformed"
  | "already-governed"
  | "cross-scope";

export interface HermesSkillPendingPlanItem {
  pendingId: string;
  pendingFingerprint?: string;
  action?: HermesSkillPendingAction;
  origin?: string;
  classification?: HermesSkillPendingClass;
  verdict: HermesSkillPendingPlanVerdict;
  outcomeKind?: HermesSkillPendingIngestOutcome["kind"];
  reason?: string;
  timestamp?: string;
  timestampSource?: "created_at" | "mtime";
  bytes?: number;
}

export interface PlanHermesSkillPendingOutboxResult {
  readOnly: true;
  root: string;
  scanLimit: number;
  drainable: number;
  nondrainable: number;
  scanned: number;
  remaining: number;
  truncated: boolean;
  valid: number;
  malformed: number;
  missingCreatedAt: number;
  bytesScanned: number;
  oldest?: { timestamp: string; ageDays: number; source: "created_at" | "mtime" };
  actions: Record<HermesSkillPendingAction, number>;
  origins: Record<string, number>;
  classifications: Record<HermesSkillPendingClass, number>;
  verdicts: Record<HermesSkillPendingPlanVerdict, number>;
  governedOutcomes: Partial<Record<HermesSkillPendingIngestOutcome["kind"], number>>;
  items: HermesSkillPendingPlanItem[];
}

function emptyActionCounts(): Record<HermesSkillPendingAction, number> {
  return Object.fromEntries(hermesSkillPendingActions.map((action) => [action, 0])) as Record<HermesSkillPendingAction, number>;
}

function emptyClassCounts(): Record<HermesSkillPendingClass, number> {
  return { create: 0, update: 0, lifecycle: 0, "support-file-deferred": 0 };
}

function emptyVerdictCounts(): Record<HermesSkillPendingPlanVerdict, number> {
  return {
    ready: 0,
    deferred: 0,
    conflict: 0,
    refused: 0,
    malformed: 0,
    "already-governed": 0,
    "cross-scope": 0
  };
}

function incrementCount(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

function planVerdictForOutcome(outcome: HermesSkillPendingIngestOutcome): HermesSkillPendingPlanVerdict {
  if (outcome.kind === "candidate" || outcome.kind === "contribution" || outcome.kind === "lifecycle") return "ready";
  if (outcome.kind === "deferred") return "deferred";
  return outcome.kind === "refused" ? "refused" : "conflict";
}

function planClassification(loaded: LoadedHermesSkillPending): HermesSkillPendingClass {
  if (loaded.record.action === "patch") {
    const filePath = loaded.record.payload.file_path;
    if (typeof filePath === "string" && filePath !== "SKILL.md") return "support-file-deferred";
  }
  return classifyHermesSkillPending(loaded.record.action);
}

/**
 * Inspect the bounded Hermes outbox without mutating the Hub store or filesystem. Candidate and
 * update probes run against isolated snapshots so the plan exercises the same guards as recovery
 * without minting receipts or lifecycle state.
 */
export function planHermesSkillPendingOutboxOnStore(
  store: HubStore,
  input: Omit<RecoverHermesSkillPendingOutboxInput, "plannedEntries" | "quarantineMalformed" | "recoverySource">
): PlanHermesSkillPendingOutboxResult {
  const root = hermesSkillPendingRoot(input.homeDir, input);
  const result: PlanHermesSkillPendingOutboxResult = {
    readOnly: true,
    root,
    scanLimit: MAX_PENDING_DIRECTORY_SCAN,
    drainable: 0,
    nondrainable: 0,
    scanned: 0,
    remaining: 0,
    truncated: false,
    valid: 0,
    malformed: 0,
    missingCreatedAt: 0,
    bytesScanned: 0,
    actions: emptyActionCounts(),
    origins: {},
    classifications: emptyClassCounts(),
    verdicts: emptyVerdictCounts(),
    governedOutcomes: {},
    items: []
  };
  let entries: Dirent[];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return result;
    throw error;
  }
  const pendingIds = entries
    .filter((entry) => entry.isFile() && isHermesSkillPendingFileName(entry.name))
    .map((entry) => entry.name.slice(0, -5))
    .sort();
  result.drainable = pendingIds.length;
  result.nondrainable = entries.length - pendingIds.length;
  const boundedIds = pendingIds.slice(0, MAX_PENDING_DIRECTORY_SCAN);
  result.scanned = boundedIds.length;
  result.remaining = Math.max(0, pendingIds.length - boundedIds.length);
  result.truncated = result.remaining > 0;

  const requestedNowMs = Date.parse(input.now ?? new Date().toISOString());
  const nowMs = Number.isFinite(requestedNowMs) ? requestedNowMs : Date.now();
  let oldestMs: number | undefined;
  let oldestSource: "created_at" | "mtime" | undefined;
  for (const pendingId of boundedIds) {
    let loaded: LoadedHermesSkillPending;
    try {
      loaded = readHermesSkillPending({ homeDir: input.homeDir, hermesHome: input.hermesHome, pendingId });
    } catch (error) {
      result.malformed += 1;
      result.verdicts.malformed += 1;
      result.items.push({
        pendingId,
        verdict: "malformed",
        reason: error instanceof Error ? error.message.slice(0, 500) : "pending record is invalid"
      });
      continue;
    }
    result.valid += 1;
    result.actions[loaded.record.action] += 1;
    incrementCount(result.origins, loaded.record.origin);
    const classification = planClassification(loaded);
    result.classifications[classification] += 1;
    const stats = statSync(loaded.path);
    result.bytesScanned += stats.size;
    const authoredMs = loaded.record.createdAt ? Date.parse(loaded.record.createdAt) : Number.NaN;
    const timestampSource = Number.isFinite(authoredMs) ? "created_at" : "mtime";
    if (timestampSource === "mtime") result.missingCreatedAt += 1;
    const timestampMs = timestampSource === "created_at" ? authoredMs : stats.mtimeMs;
    const timestamp = new Date(timestampMs).toISOString();
    if (oldestMs === undefined || timestampMs < oldestMs) {
      oldestMs = timestampMs;
      oldestSource = timestampSource;
    }

    const existing = existingIngestOutcome(store, loaded.fingerprint, input);
    if (existing) {
      result.verdicts["already-governed"] += 1;
      incrementCount(result.governedOutcomes as Record<string, number>, existing.kind);
      result.items.push({
        pendingId,
        pendingFingerprint: loaded.fingerprint,
        action: loaded.record.action,
        origin: loaded.record.origin,
        classification,
        verdict: "already-governed",
        outcomeKind: existing.kind,
        timestamp,
        timestampSource,
        bytes: stats.size
      });
      continue;
    }
    if (ingestExistsOutsideScope(store, loaded.fingerprint, input)) {
      result.verdicts["cross-scope"] += 1;
      result.items.push({
        pendingId,
        pendingFingerprint: loaded.fingerprint,
        action: loaded.record.action,
        origin: loaded.record.origin,
        classification,
        verdict: "cross-scope",
        reason: "pending operation is already governed by another workspace/project scope",
        timestamp,
        timestampSource,
        bytes: stats.size
      });
      continue;
    }

    if (classification === "support-file-deferred") {
      result.verdicts.deferred += 1;
      result.items.push({
        pendingId,
        pendingFingerprint: loaded.fingerprint,
        action: loaded.record.action,
        origin: loaded.record.origin,
        classification,
        verdict: "deferred",
        outcomeKind: "deferred",
        reason: "support-file operation is deferred until the package contract round-trips support files",
        timestamp,
        timestampSource,
        bytes: stats.size
      });
      continue;
    }

    const isolated = new InMemoryHubStore(structuredClone(store.snapshot()), { clone: false });
    const outcome = ingestHermesSkillPendingOnStore(isolated, {
      ...input,
      pendingId,
      expectedPendingFingerprint: loaded.fingerprint
    });
    const verdict = planVerdictForOutcome(outcome);
    result.verdicts[verdict] += 1;
    result.items.push({
      pendingId,
      pendingFingerprint: loaded.fingerprint,
      action: loaded.record.action,
      origin: loaded.record.origin,
      classification,
      verdict,
      outcomeKind: outcome.kind,
      ...(outcome.kind === "deferred" || outcome.kind === "conflict" || outcome.kind === "refused"
        ? { reason: outcome.reason }
        : {}),
      timestamp,
      timestampSource,
      bytes: stats.size
    });
  }
  if (oldestMs !== undefined && oldestSource) {
    result.oldest = {
      timestamp: new Date(oldestMs).toISOString(),
      ageDays: Math.max(0, Math.floor((nowMs - oldestMs) / 86_400_000)),
      source: oldestSource
    };
  }
  return result;
}

function quarantineMalformedHermesPending(root: string, pendingId: string): void {
  const quarantine = join(root, PENDING_QUARANTINE_DIR);
  if (existsSync(quarantine)) {
    const stat = lstatSync(quarantine);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error("Hermes pending quarantine path is not a trusted directory");
    }
  } else {
    mkdirSync(quarantine, { mode: 0o700 });
  }
  const source = join(root, `${pendingId}.json`);
  const destination = join(quarantine, `${pendingId}.${randomUUID()}.json`);
  renameSync(source, destination);
}

export function recoverHermesSkillPendingOutboxOnStore(
  store: HubStore,
  input: RecoverHermesSkillPendingOutboxInput
): RecoverHermesSkillPendingOutboxResult {
  const result: RecoverHermesSkillPendingOutboxResult = {
    scanned: 0,
    recovered: 0,
    deferred: 0,
    conflicts: 0,
    refused: 0,
    failed: 0,
    quarantined: 0,
    retainedForRetry: 0
  };
  const root = hermesSkillPendingRoot(input.homeDir, input);
  let plannedById: Map<string, string> | undefined;
  let pendingIds: string[];
  if (input.plannedEntries) {
    plannedById = new Map(input.plannedEntries.map((entry) => [entry.pendingId, entry.pendingFingerprint]));
    pendingIds = [...plannedById.keys()].filter((pendingId) => PENDING_ID.test(pendingId));
  } else {
    try {
      pendingIds = readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isFile() && isHermesSkillPendingFileName(entry.name))
        .map((entry) => entry.name.slice(0, -5))
        .sort()
        .slice(0, MAX_PENDING_DIRECTORY_SCAN);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return result;
      throw error;
    }
  }
  const limit = Math.max(1, Math.min(input.limit ?? 20, 100));
  const selectedIds = plannedById ? pendingIds.slice(0, limit) : pendingIds;
  for (const pendingId of selectedIds) {
    try {
      const pending = readHermesSkillPending({ homeDir: input.homeDir, hermesHome: input.hermesHome, pendingId });
      if (existingIngestOutcome(store, pending.fingerprint, input)) continue;
    } catch (error) {
      store.appendReceipt(createReceipt({
        id: randomUUID(),
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        sessionId: input.sessionId,
        toolName: "hub_hermes_skill_pending_ingest",
        riskLevel: "write",
        status: "failed",
        input: { pendingId, sourceReceiptId: input.sourceReceiptId, recovery: input.recoverySource ?? "session-start" },
        metadata: {
          pendingId,
          sourceReceiptId: input.sourceReceiptId,
          recovery: input.recoverySource ?? "session-start",
          ingestError: error instanceof Error ? error.message.slice(0, 500) : "pending ingestion failed"
        }
      }));
      result.failed += 1;
      if (input.quarantineMalformed !== false) {
        try {
          quarantineMalformedHermesPending(root, pendingId);
          result.quarantined += 1;
        } catch {
          // Quarantine failure remains visible through the failed receipt, but a
          // malformed record still does not consume the valid-work quota.
        }
      } else {
        result.retainedForRetry += 1;
      }
      continue;
    }
    result.scanned += 1;
    try {
      const outcome = ingestHermesSkillPendingOnStore(store, {
        ...input,
        pendingId,
        expectedPendingFingerprint: plannedById?.get(pendingId)
      });
      if (outcome.kind === "candidate" || outcome.kind === "contribution" || outcome.kind === "lifecycle") result.recovered += 1;
      else if (outcome.kind === "deferred") result.deferred += 1;
      else if (outcome.kind === "refused") result.refused += 1;
      else result.conflicts += 1;
    } catch (error) {
      store.appendReceipt(createReceipt({
        id: randomUUID(),
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        sessionId: input.sessionId,
        toolName: "hub_hermes_skill_pending_ingest",
        riskLevel: "write",
        status: "failed",
        input: { pendingId, sourceReceiptId: input.sourceReceiptId, recovery: input.recoverySource ?? "session-start" },
        metadata: {
          pendingId,
          sourceReceiptId: input.sourceReceiptId,
          recovery: input.recoverySource ?? "session-start",
          ingestError: error instanceof Error ? error.message.slice(0, 500) : "pending ingestion failed"
        }
      }));
      result.failed += 1;
      result.retainedForRetry += 1;
    }
    if (!plannedById && result.scanned >= limit) break;
  }
  return result;
}

export interface ReconcileHermesSkillPendingInput {
  homeDir: string;
  /** Host `HERMES_HOME` selection (see `hermesHomeDir`); absent means `<homeDir>/.hermes`. */
  hermesHome?: string;
  workspaceId: string;
  projectId?: string;
  actorId: string;
  sessionId?: string;
  limit?: number;
  /** Maximum unresolved ingest rows inspected while looking for actionable transitions. */
  scanLimit?: number;
  /** Optional operator-reviewed transition allowlist. Lifecycle callers omit it. */
  allowedPendingFingerprints?: readonly string[];
  now?: string;
  flushBeforeExecute?: () => Promise<void>;
  executeTransition?: (transition: HermesSkillHostTransition) => Promise<HermesSkillHostTransitionResult>;
}

export interface ReconcileHermesSkillPendingResult {
  scanned: number;
  waiting: number;
  applied: number;
  rejected: number;
  failed: number;
}

export type HermesSkillPendingTransitionVerdict = "waiting" | "apply" | "reject" | "invalid";

export interface HermesSkillPendingTransitionPlanItem {
  sourceIngestReceiptId: string;
  pendingId?: string;
  pendingFingerprint?: string;
  skillId?: string;
  outcomeKind?: string;
  expectedContentHash?: string;
  verdict: HermesSkillPendingTransitionVerdict;
}

export interface PlanHermesSkillPendingTransitionsResult {
  readOnly: true;
  scanLimit: number;
  scanned: number;
  remaining: number;
  verdicts: Record<HermesSkillPendingTransitionVerdict, number>;
  items: HermesSkillPendingTransitionPlanItem[];
}

function stringMetadata(metadata: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" && value ? value : undefined;
}

function rejectionFeedbackExists(store: HubStore, skillId: string, since: string): boolean {
  return store.snapshot().skillForgeFeedback.some((feedback) =>
    feedback.candidateId === skillId &&
    feedback.createdAt >= since &&
    (feedback.verdict === "rejected" || feedback.verdict === "rejected_duplicate" || feedback.verdict === "ignored")
  );
}

function resolvePendingDecision(
  store: HubStore,
  receipt: ReturnType<HubStore["appendReceipt"]>,
  skill: SkillCandidate,
  outcomeKind: string,
  expectedContentHash?: string
): "apply" | "reject" | undefined {
  if (rejectionFeedbackExists(store, skill.id, receipt.startedAt)) return "reject";
  if (outcomeKind === "candidate") {
    if (!expectedContentHash || skill.status !== "active") return undefined;
    return textHash(skill.draftContent ?? renderSkillMarkdown(skill)) === expectedContentHash
      ? "apply"
      : undefined;
  }
  if (outcomeKind === "lifecycle") {
    return skill.status === "archived" || skill.status === "deprecated" ? "apply" : undefined;
  }
  if (outcomeKind !== "contribution" || !expectedContentHash) return undefined;
  const expectedRevision = Number(receipt.metadata?.expectedHubRevision);
  return textHash(skill.draftContent ?? renderSkillMarkdown(skill)) === expectedContentHash &&
    candidateRevision(skill) > (Number.isFinite(expectedRevision) ? expectedRevision : 0)
    ? "apply"
    : undefined;
}

function terminalTransitionExists(
  store: HubStore,
  input: Pick<ReconcileHermesSkillPendingInput, "workspaceId" | "projectId">,
  identity: {
    pendingFingerprint: string;
    pendingId: string;
    skillId: string;
    sourceIngestReceiptId: string;
    decision?: "apply" | "reject";
  }
): boolean {
  return store.snapshot().receipts.some((receipt) =>
    receipt.workspaceId === input.workspaceId &&
    receipt.projectId === input.projectId &&
    receipt.toolName === "hub_hermes_skill_pending_transition_final" &&
    receipt.status === "executed" &&
    stringMetadata(receipt.metadata, "pendingFingerprint") === identity.pendingFingerprint &&
    stringMetadata(receipt.metadata, "pendingId") === identity.pendingId &&
    stringMetadata(receipt.metadata, "skillId") === identity.skillId &&
    stringMetadata(receipt.metadata, "sourceIngestReceiptId") === identity.sourceIngestReceiptId &&
    (stringMetadata(receipt.metadata, "decision") === "apply" ||
      stringMetadata(receipt.metadata, "decision") === "reject") &&
    (!identity.decision || stringMetadata(receipt.metadata, "decision") === identity.decision)
  );
}

function unresolvedHermesTransitionIngests(
  store: HubStore,
  input: Pick<ReconcileHermesSkillPendingInput, "workspaceId" | "projectId">
) {
  const snapshot = store.snapshot();
  return snapshot.receipts
    .filter((receipt) =>
      receipt.workspaceId === input.workspaceId &&
      receipt.projectId === input.projectId &&
      receipt.toolName === "hub_hermes_skill_pending_ingest" &&
      (receipt.metadata?.outcomeKind === "candidate" ||
        receipt.metadata?.outcomeKind === "contribution" ||
        receipt.metadata?.outcomeKind === "lifecycle") &&
      (() => {
        const pendingFingerprint = stringMetadata(receipt.metadata, "pendingFingerprint");
        const pendingId = stringMetadata(receipt.metadata, "pendingId");
        const skillId = stringMetadata(receipt.metadata, "skillId");
        if (!pendingFingerprint || !pendingId || !skillId) return true;
        return !terminalTransitionExists(store, input, {
          pendingFingerprint,
          pendingId,
          skillId,
          sourceIngestReceiptId: receipt.id
        });
      })()
    )
    .sort((left, right) => left.startedAt.localeCompare(right.startedAt) || left.id.localeCompare(right.id));
}

function hermesTransitionScanLimit(value: number | undefined, available: number): number {
  // Normal lifecycle reconciliation classifies the full already-hydrated receipt set. A fixed
  // prefix recreates the starvation bug whenever enough waiting rows accumulate ahead of ready
  // work. Callers may still opt into a smaller diagnostic bound explicitly.
  if (value === undefined || typeof value !== "number" || !Number.isFinite(value)) return available;
  return Math.max(0, Math.min(Math.floor(value), available));
}

/** Body-free, mutation-free review of every unresolved transition inside the bounded scan. */
export function planHermesSkillPendingTransitionsOnStore(
  store: HubStore,
  input: Pick<ReconcileHermesSkillPendingInput, "workspaceId" | "projectId" | "scanLimit">
): PlanHermesSkillPendingTransitionsResult {
  const ingests = unresolvedHermesTransitionIngests(store, input);
  const scanLimit = hermesTransitionScanLimit(input.scanLimit, ingests.length);
  const selected = ingests.slice(0, scanLimit);
  const verdicts: Record<HermesSkillPendingTransitionVerdict, number> = {
    waiting: 0,
    apply: 0,
    reject: 0,
    invalid: 0
  };
  const items = selected.map((ingest): HermesSkillPendingTransitionPlanItem => {
    const pendingId = stringMetadata(ingest.metadata, "pendingId");
    const pendingFingerprint = stringMetadata(ingest.metadata, "pendingFingerprint");
    const skillId = stringMetadata(ingest.metadata, "skillId");
    const outcomeKind = stringMetadata(ingest.metadata, "outcomeKind");
    const expectedContentHash = outcomeKind === "candidate"
      ? stringMetadata(ingest.metadata, "contentHash")
      : stringMetadata(ingest.metadata, "intendedContentHash");
    const skill = skillId
      ? store.snapshot().skills.find((candidate) =>
          candidate.id === skillId && skillInScope(candidate, input.workspaceId, input.projectId))
      : undefined;
    const decision = pendingId && pendingFingerprint && skillId && outcomeKind && skill
      ? resolvePendingDecision(store, ingest, skill, outcomeKind, expectedContentHash)
      : undefined;
    const verdict: HermesSkillPendingTransitionVerdict =
      !pendingId || !pendingFingerprint || !skillId || !outcomeKind || !skill
        ? "invalid"
        : decision ?? "waiting";
    verdicts[verdict] += 1;
    return {
      sourceIngestReceiptId: ingest.id,
      pendingId,
      pendingFingerprint,
      skillId,
      outcomeKind,
      expectedContentHash,
      verdict
    };
  });
  return {
    readOnly: true,
    scanLimit,
    scanned: selected.length,
    remaining: Math.max(0, ingests.length - selected.length),
    verdicts,
    items
  };
}

function transitionIntentReceipt(
  store: HubStore,
  input: Pick<ReconcileHermesSkillPendingInput, "workspaceId" | "projectId">,
  identity: {
    pendingFingerprint: string;
    pendingId: string;
    skillId: string;
    decision: "apply" | "reject";
    expectedContentHash?: string;
    sourceIngestReceiptId: string;
  }
) {
  return store.snapshot().receipts.find((receipt) =>
    receipt.workspaceId === input.workspaceId &&
    receipt.projectId === input.projectId &&
    receipt.toolName === "hub_hermes_skill_pending_transition" &&
    receipt.status === "planned" &&
    stringMetadata(receipt.metadata, "pendingFingerprint") === identity.pendingFingerprint &&
    stringMetadata(receipt.metadata, "pendingId") === identity.pendingId &&
    stringMetadata(receipt.metadata, "skillId") === identity.skillId &&
    stringMetadata(receipt.metadata, "decision") === identity.decision &&
    stringMetadata(receipt.metadata, "expectedContentHash") === identity.expectedContentHash &&
    stringMetadata(receipt.metadata, "sourceIngestReceiptId") === identity.sourceIngestReceiptId
  );
}

async function flushHermesReceiptsBeforeHostEffect(
  store: HubStore,
  explicitFlush?: () => Promise<void>
): Promise<void> {
  if (explicitFlush) {
    await explicitFlush();
    return;
  }
  const storeFlush = (store as HubStore & { flush?: () => Promise<unknown> }).flush;
  if (typeof storeFlush === "function") await storeFlush.call(store);
}

function updateReconciledSyncState(
  store: HubStore,
  input: ReconcileHermesSkillPendingInput,
  skillId: string,
  contentHash: string,
  now: string
): void {
  const state = store.snapshot().skillSyncStates.find((candidate) =>
    candidate.workspaceId === input.workspaceId &&
    candidate.projectId === input.projectId &&
    candidate.surface === "hermes" &&
    candidate.hubSkillId === skillId
  );
  if (!state) return;
  store.upsertSkillSyncState({
    ...state,
    contentSha: contentHash,
    status: "synced",
    lastSyncedAt: now,
    updatedAt: now
  });
}

export async function reconcileHermesSkillPendingDecisionsOnStore(
  store: HubStore,
  input: ReconcileHermesSkillPendingInput
): Promise<ReconcileHermesSkillPendingResult> {
  const result: ReconcileHermesSkillPendingResult = { scanned: 0, waiting: 0, applied: 0, rejected: 0, failed: 0 };
  const executeTransition = input.executeTransition ?? executeHermesSkillHostTransition;
  const transitionLimit = Math.max(1, Math.min(input.limit ?? 20, 100));
  const allowed = input.allowedPendingFingerprints
    ? new Set(input.allowedPendingFingerprints)
    : undefined;
  const ingests = unresolvedHermesTransitionIngests(store, input)
    .filter((receipt) => !allowed || allowed.has(stringMetadata(receipt.metadata, "pendingFingerprint") ?? ""));
  const scanLimit = hermesTransitionScanLimit(input.scanLimit, ingests.length);
  let transitionAttempts = 0;

  for (const ingest of ingests) {
    if (result.scanned >= scanLimit || transitionAttempts >= transitionLimit) break;
    result.scanned += 1;
    const pendingId = stringMetadata(ingest.metadata, "pendingId");
    const pendingFingerprint = stringMetadata(ingest.metadata, "pendingFingerprint");
    const skillId = stringMetadata(ingest.metadata, "skillId");
    const outcomeKind = stringMetadata(ingest.metadata, "outcomeKind");
    if (!pendingId || !pendingFingerprint || !skillId || !outcomeKind) {
      result.failed += 1;
      continue;
    }
    const skill = store.snapshot().skills.find((candidate) =>
      candidate.id === skillId && skillInScope(candidate, input.workspaceId, input.projectId)
    );
    if (!skill) {
      result.failed += 1;
      continue;
    }
    const expectedContentHash = outcomeKind === "candidate"
      ? stringMetadata(ingest.metadata, "contentHash")
      : stringMetadata(ingest.metadata, "intendedContentHash");
    const decision = resolvePendingDecision(store, ingest, skill, outcomeKind, expectedContentHash);
    if (!decision) {
      result.waiting += 1;
      continue;
    }
    if (terminalTransitionExists(store, input, {
      pendingFingerprint,
      pendingId,
      skillId,
      sourceIngestReceiptId: ingest.id,
      decision
    })) continue;
    // `limit` bounds native transition attempts, not unresolved rows inspected. Waiting rows are
    // intentionally skipped without consuming the effect quota, so an old waiting prefix cannot
    // starve later approved/rejected work forever; scanLimit independently caps read work.
    transitionAttempts += 1;

    const now = input.now ?? new Date().toISOString();
    let intent = transitionIntentReceipt(store, input, {
      pendingFingerprint,
      pendingId,
      skillId,
      decision,
      expectedContentHash,
      sourceIngestReceiptId: ingest.id
    });
    if (!intent) {
      intent = store.appendReceipt(createReceipt({
        id: randomUUID(),
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        sessionId: input.sessionId ?? ingest.sessionId,
        toolName: "hub_hermes_skill_pending_transition",
        riskLevel: decision === "apply" ? "write" : "destructive",
        status: "planned",
        input: {
          pendingId,
          pendingFingerprint,
          skillId,
          decision,
          expectedContentHash,
          sourceIngestReceiptId: ingest.id
        },
        metadata: {
          pendingId,
          pendingFingerprint,
          skillId,
          decision,
          expectedContentHash,
          sourceIngestReceiptId: ingest.id
        }
      }));
    }
    // Retry must re-establish durability even when the planned row is already in this process's
    // snapshot after a prior flush failure. Supabase exposes flush directly; callers may override
    // it to flush a surrounding runtime store.
    await flushHermesReceiptsBeforeHostEffect(store, input.flushBeforeExecute);

    try {
      const hostResult = await executeTransition({
        decision,
        homeDir: input.homeDir,
        hermesHome: input.hermesHome,
        pendingId,
        pendingFingerprint,
        skillName: skill.name,
        expectedContentHash
      });
      const hashMatches = decision === "reject" || !expectedContentHash || hostResult.observedContentHash === expectedContentHash;
      const succeeded = hostResult.success && hostResult.pendingRemoved && hashMatches;
      store.appendReceipt(createReceipt({
        id: randomUUID(),
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        sessionId: input.sessionId ?? ingest.sessionId,
        toolName: "hub_hermes_skill_pending_transition_final",
        riskLevel: decision === "apply" ? "write" : "destructive",
        status: succeeded ? "executed" : "failed",
        completedAt: now,
        input: {
          transitionReceiptId: intent.id,
          pendingFingerprint,
          decision
        },
        outputHash: sha256({
          success: succeeded,
          pendingFound: hostResult.pendingFound,
          pendingRemoved: hostResult.pendingRemoved,
          alreadyApplied: hostResult.alreadyApplied,
          alreadyRejected: hostResult.alreadyRejected,
          observedContentHash: hostResult.observedContentHash
        }),
        metadata: {
          transitionReceiptId: intent.id,
          sourceIngestReceiptId: ingest.id,
          pendingId,
          pendingFingerprint,
          skillId,
          decision,
          expectedContentHash,
          observedContentHash: hostResult.observedContentHash,
          pendingFound: hostResult.pendingFound,
          pendingRemoved: hostResult.pendingRemoved,
          alreadyApplied: hostResult.alreadyApplied,
          alreadyRejected: hostResult.alreadyRejected,
          transitionError: succeeded ? undefined : hostResult.error ?? "Hermes host transition did not satisfy postconditions"
        }
      }));
      if (!succeeded) {
        result.failed += 1;
        continue;
      }
      if (decision === "apply") {
        result.applied += 1;
        const contentHash = expectedContentHash ?? hostResult.observedContentHash;
        if (contentHash) updateReconciledSyncState(store, input, skillId, contentHash, now);
      } else {
        result.rejected += 1;
      }
    } catch (error) {
      store.appendReceipt(createReceipt({
        id: randomUUID(),
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        sessionId: input.sessionId ?? ingest.sessionId,
        toolName: "hub_hermes_skill_pending_transition_final",
        riskLevel: decision === "apply" ? "write" : "destructive",
        status: "failed",
        completedAt: now,
        input: { transitionReceiptId: intent.id, pendingFingerprint, decision },
        metadata: {
          transitionReceiptId: intent.id,
          sourceIngestReceiptId: ingest.id,
          pendingId,
          pendingFingerprint,
          skillId,
          decision,
          transitionError: error instanceof Error ? error.message.slice(0, 500) : "Hermes host transition failed"
        }
      }));
      result.failed += 1;
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// The drain (DESIGN §3 W3.3, §12 N12, §13 N21)
//
// 79 governed records sat in `~/.hermes/pending/skills` because nothing ever walked the outbox
// after ingestion: `resolvePendingDecision` only ever says "apply" once a human has activated the
// hub skill, and no command asked it. The drain is that command — a CONSUMER of the queue, never a
// bypass. It activates nothing, flips no gate, and edits no Hermes configuration.
//
// The materialize-then-terminalize ORDER is load-bearing. `hermes-skill-host.ts`'s host transition
// hashes whatever `_find_skill(name)` resolves BEFORE applying (`PYTHON_TRANSITION`, "before_hash")
// and, when that already equals the approved hash, removes the pending record and reports
// `alreadyApplied` WITHOUT calling `apply_skill_pending`. Writing the approved bytes under the
// Hub-owned `external_dirs` root first therefore terminalizes the record through Hermes's own
// supported path while leaving `~/.hermes/skills/<slug>` untouched — which is exactly what W1-0's
// N11 requires, since a real directory PLUS an external entry for one slug makes Hermes report
// "Ambiguous skill name" and refuse to load either. Planting the projection/symlink side is W1-D's.
//
// The bytes are written VERBATIM, unstamped. `stampSurfaceSkillBody` (sync-skills.ts) would change
// the file's raw sha256, and the host compares raw bytes — a stamped copy would never match the
// approved hash and every record would fall back to the applying branch this design avoids.
// ---------------------------------------------------------------------------

/** Pending classes the support-file carve-out defers; counted, never retried in a loop (GAP 10). */
const HERMES_DRAIN_DEFERRED_ACTIONS = ["write_file", "remove_file"] as const;
const HERMES_DRAIN_DEFERRED_REASON =
  "support-file operation is deferred until the package contract round-trips support files";
/** Blocker rows are a diagnostic, not a ledger: bound the list so one drain receipt stays small. */
const HERMES_DRAIN_MAX_BLOCKERS = 50;

export type HermesSkillPendingDrainBlockedReason = "host-capability";

export interface HermesSkillPendingDrainBlocker {
  stage: "outbox" | "transition";
  pendingId?: string;
  pendingFingerprint?: string;
  skillId?: string;
  verdict: string;
  reason: string;
}

export interface HermesSkillPendingDrainRecord {
  pendingId: string;
  pendingFingerprint: string;
  skillId: string;
  slug: string;
  contentHash: string;
  path: string;
  materialized: "written" | "unchanged";
  applied: boolean;
  receiptId: string;
  error?: string;
}

export interface HermesSkillPendingDrainDeferred {
  count: number;
  actions: Record<string, number>;
  reason: string;
}

export interface DrainHermesSkillPendingInput {
  homeDir: string;
  /** Host `HERMES_HOME` selection (see `hermesHomeDir`); absent means `<homeDir>/.hermes`. */
  hermesHome?: string;
  workspaceId: string;
  projectId?: string;
  actorId: string;
  sessionId?: string;
  limit?: number;
  now?: string;
  /**
   * The capability probe's verdict, READ not recomputed (A7 keeps `hermes-host-capabilities.ts`
   * and its consumer untouched). Absent or incompatible ⇒ the drain refuses.
   */
  hostCapabilities?: HermesHostCapabilityReport;
  flushBeforeExecute?: () => Promise<void>;
  executeTransition?: (transition: HermesSkillHostTransition) => Promise<HermesSkillHostTransitionResult>;
}

export interface DrainHermesSkillPendingResult {
  root: string;
  attested: boolean;
  blocked?: HermesSkillPendingDrainBlockedReason;
  hostCapability: {
    installed: boolean;
    compatible: boolean;
    state: string;
    missing: string[];
  };
  scanned: number;
  applied: number;
  materialized: number;
  /** Active project-scoped candidates intentionally kept fetch-only. */
  notMaterialized: number;
  failed: number;
  waiting: number;
  deferred: HermesSkillPendingDrainDeferred;
  blockers: HermesSkillPendingDrainBlocker[];
  blockerCount: number;
  records: HermesSkillPendingDrainRecord[];
  passReceiptId: string;
}

/**
 * Write the approved body into the Hub-owned Hermes materialization root, creating
 * `~/.serai/materialized/hermes/skills` and the per-slug directory on demand (N12: the root did not
 * exist on this machine, so the external channel was inert).
 */
function materializeHermesSkillBody(
  homeDir: string,
  slug: string,
  body: string
): { path: string; action: "written" | "unchanged" } {
  const file = hermesHubSkillFile(homeDir, slug);
  assertHermesHubMaterializationPath(homeDir, file);
  if (existsSync(file) && readFileSync(file, "utf8") === body) return { path: file, action: "unchanged" };
  mkdirSync(hermesHubSkillDir(homeDir, slug), { recursive: true, mode: 0o700 });
  writeFileSync(file, body, { encoding: "utf8", mode: 0o600 });
  return { path: file, action: "written" };
}

function hermesDrainDeferredCounts(plan: PlanHermesSkillPendingOutboxResult): HermesSkillPendingDrainDeferred {
  const actions: Record<string, number> = {};
  let count = 0;
  for (const action of HERMES_DRAIN_DEFERRED_ACTIONS) {
    const value = plan.actions[action] ?? 0;
    if (value > 0) actions[action] = value;
    count += value;
  }
  return { count, actions, reason: HERMES_DRAIN_DEFERRED_REASON };
}

function hermesDrainBlockers(
  outbox: PlanHermesSkillPendingOutboxResult,
  transitions: PlanHermesSkillPendingTransitionsResult
): HermesSkillPendingDrainBlocker[] {
  const blockers: HermesSkillPendingDrainBlocker[] = [];
  for (const item of outbox.items) {
    if (item.verdict === "ready" || item.verdict === "already-governed") continue;
    blockers.push({
      stage: "outbox",
      pendingId: item.pendingId,
      pendingFingerprint: item.pendingFingerprint,
      verdict: item.verdict,
      reason: item.reason ?? item.verdict
    });
  }
  for (const item of transitions.items) {
    if (item.verdict === "apply") continue;
    blockers.push({
      stage: "transition",
      pendingId: item.pendingId,
      pendingFingerprint: item.pendingFingerprint,
      skillId: item.skillId,
      verdict: item.verdict,
      reason: item.verdict === "waiting"
        ? "hub skill is not active for this body yet; approve the candidate first"
        : item.verdict === "reject"
          ? "candidate-linked rejection feedback exists; the record is rejected, not drained"
          : "ingest receipt is missing the pending/skill identity required to transition"
    });
  }
  return blockers;
}

function hermesDrainIntentReceipt(
  store: HubStore,
  input: Pick<DrainHermesSkillPendingInput, "workspaceId" | "projectId">,
  identity: {
    pendingFingerprint: string;
    pendingId: string;
    skillId: string;
    slug: string;
    expectedContentHash: string;
  }
) {
  return store.snapshot().receipts.find((receipt) =>
    receipt.workspaceId === input.workspaceId &&
    receipt.projectId === input.projectId &&
    receipt.toolName === "hub_hermes_skill_pending_drain_intent" &&
    receipt.status === "planned" &&
    stringMetadata(receipt.metadata, "pendingFingerprint") === identity.pendingFingerprint &&
    stringMetadata(receipt.metadata, "pendingId") === identity.pendingId &&
    stringMetadata(receipt.metadata, "skillId") === identity.skillId &&
    stringMetadata(receipt.metadata, "slug") === identity.slug &&
    stringMetadata(receipt.metadata, "expectedContentHash") === identity.expectedContentHash
  );
}

/**
 * Walk the outbox ONCE and drain every record whose hub skill a human already activated.
 *
 * Nothing here activates a skill: agent/background-review candidates use web /skills Approve
 * or the admin hub_install_skill MCP tool; Hermes curator (gardener-origin) candidates require
 * admin activation through that MCP tool. Nothing retries the deferred support-file class,
 * and nothing touches `~/.hermes/config.yaml` — the
 * write-approval queue this drains is the reason `write_approval: true` can stay on (OD2).
 */
export async function drainHermesSkillPendingOutboxOnStore(
  store: HubStore,
  input: DrainHermesSkillPendingInput
): Promise<DrainHermesSkillPendingResult> {
  const root = hermesHubSkillsRoot(input.homeDir);
  const now = input.now ?? new Date().toISOString();
  const limit = Math.max(1, Math.min(input.limit ?? 20, 100));
  const outbox = planHermesSkillPendingOutboxOnStore(store, {
    homeDir: input.homeDir,
    hermesHome: input.hermesHome,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    sessionId: input.sessionId,
    now: input.now
  });
  const transitions = planHermesSkillPendingTransitionsOnStore(store, {
    workspaceId: input.workspaceId,
    projectId: input.projectId
  });
  const deferred = hermesDrainDeferredCounts(outbox);
  const blockers = hermesDrainBlockers(outbox, transitions);
  const capability = input.hostCapabilities;
  const hostCapability = {
    installed: capability?.installed === true,
    compatible: capability?.compatible === true,
    state: capability?.state ?? "install-absent",
    missing: capability ? [...capability.missing] : []
  };
  const attested = hostCapability.installed && hostCapability.compatible;

  const records: HermesSkillPendingDrainRecord[] = [];
  let applied = 0;
  let materialized = 0;
  let notMaterialized = 0;
  let failed = 0;
  let scanned = 0;

  if (attested) {
    const drainable = transitions.items.filter((item) => item.verdict === "apply").slice(0, limit);
    for (const item of drainable) {
      const { pendingId, pendingFingerprint, skillId, expectedContentHash } = item;
      if (!pendingId || !pendingFingerprint || !skillId || !expectedContentHash) continue;
      const skill = store.snapshot().skills.find((candidate) =>
        candidate.id === skillId && skillInScope(candidate, input.workspaceId, input.projectId)
      );
      if (!skill) continue;
      scanned += 1;
      const slug = slugifySkillName(skill.name);
      // The configured external_dirs root is machine-global. Until Hermes supports a session or
      // project-qualified external root, only workspace-global Hub skills may be planted there.
      // Project candidates remain Hub-fetchable and their pending record stays in place.
      if (skill.scope !== "global" || skill.projectId !== undefined) {
        notMaterialized += 1;
        blockers.push({
          stage: "transition",
          pendingId,
          pendingFingerprint,
          skillId,
          verdict: "not-materialized",
          reason: "project-scoped Hub skills are fetch-only and cannot be written to the machine-global Hermes materialization root"
        });
        continue;
      }
      const body = skill.draftContent ?? renderSkillMarkdown(skill);
      let drainIntent = hermesDrainIntentReceipt(store, input, {
        pendingFingerprint,
        pendingId,
        skillId,
        slug,
        expectedContentHash
      });
      if (!drainIntent) {
        drainIntent = store.appendReceipt(createReceipt({
          id: randomUUID(),
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          sessionId: input.sessionId,
          toolName: "hub_hermes_skill_pending_drain_intent",
          riskLevel: "write",
          status: "planned",
          input: { pendingId, pendingFingerprint, skillId, slug, expectedContentHash },
          metadata: { pendingId, pendingFingerprint, skillId, slug, expectedContentHash }
        }));
      }
      // Always flush, including a same-store retry that already sees the planned receipt. Seeing a
      // row in memory is not proof the previous failed flush admitted it durably.
      await flushHermesReceiptsBeforeHostEffect(store, input.flushBeforeExecute);
      let path: string;
      let action: "written" | "unchanged";
      let materializeError: string | undefined;
      try {
        ({ path, action } = materializeHermesSkillBody(input.homeDir, slug, body));
        if (action === "written") materialized += 1;
      } catch (error) {
        path = hermesHubSkillFile(input.homeDir, slug);
        action = "unchanged";
        materializeError = error instanceof Error ? error.message.slice(0, 500) : "materialization failed";
      }
      const reconciliation = materializeError
        ? { scanned: 0, waiting: 0, applied: 0, rejected: 0, failed: 1 }
        : await reconcileHermesSkillPendingDecisionsOnStore(store, {
            homeDir: input.homeDir,
            hermesHome: input.hermesHome,
            workspaceId: input.workspaceId,
            projectId: input.projectId,
            actorId: input.actorId,
            sessionId: input.sessionId,
            limit: 1,
            allowedPendingFingerprints: [pendingFingerprint],
            now: input.now,
            flushBeforeExecute: input.flushBeforeExecute,
            executeTransition: input.executeTransition
          });
      const drained = reconciliation.applied === 1;
      if (drained) applied += 1;
      else failed += 1;
      const error = materializeError
        ?? (drained ? undefined : "Hermes host transition did not terminalize the pending record");
      const receipt = store.appendReceipt(createReceipt({
        id: randomUUID(),
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        sessionId: input.sessionId,
        toolName: "hub_hermes_skill_pending_drain",
        riskLevel: "write",
        status: drained ? "executed" : "failed",
        completedAt: now,
        input: { drainIntentReceiptId: drainIntent.id, pendingId, pendingFingerprint, skillId, slug, expectedContentHash },
        outputHash: sha256({ slug, contentHash: expectedContentHash, materialized: action, applied: drained }),
        metadata: {
          pendingId,
          drainIntentReceiptId: drainIntent.id,
          pendingFingerprint,
          skillId,
          slug,
          contentHash: expectedContentHash,
          materializedPath: path,
          materialized: action,
          applied: drained,
          ...(error ? { drainError: error } : {})
        }
      }));
      records.push({
        pendingId,
        pendingFingerprint,
        skillId,
        slug,
        contentHash: expectedContentHash,
        path,
        materialized: action,
        applied: drained,
        receiptId: receipt.id,
        ...(error ? { error } : {})
      });
    }
  }

  const boundedBlockers = blockers.slice(0, HERMES_DRAIN_MAX_BLOCKERS);
  const passReceipt = store.appendReceipt(createReceipt({
    id: randomUUID(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    sessionId: input.sessionId,
    toolName: "hub_hermes_skill_pending_drain_pass",
    riskLevel: "write",
    status: attested ? "executed" : "blocked",
    completedAt: now,
    input: { root, limit },
    outputHash: sha256({ applied, materialized, notMaterialized, failed, deferred, blockerCount: blockers.length }),
    metadata: {
      root,
      attested,
      ...(attested ? {} : { blocked: "host-capability" satisfies HermesSkillPendingDrainBlockedReason }),
      hostCapability,
      applied,
      materialized,
      notMaterialized,
      failed,
      waiting: transitions.verdicts.waiting,
      deferred,
      blockerCount: blockers.length,
      blockers: boundedBlockers
    }
  }));

  return {
    root,
    attested,
    ...(attested ? {} : { blocked: "host-capability" as const }),
    hostCapability,
    scanned,
    applied,
    materialized,
    notMaterialized,
    failed,
    waiting: transitions.verdicts.waiting,
    deferred,
    blockers: boundedBlockers,
    blockerCount: blockers.length,
    records,
    passReceiptId: passReceipt.id
  };
}
