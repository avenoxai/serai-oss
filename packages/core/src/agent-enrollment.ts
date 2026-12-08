import { createHash, randomBytes, randomUUID } from "node:crypto";
import { resolveActorAccess } from "./access.js";
import { isAgentSurface } from "./agent-surfaces.js";
import type {
  AgentCapability,
  AgentConnectionMode,
  AgentEnrollment,
  AgentEnrollmentStatus,
  AgentRuntimeFamily,
  AgentSurface,
  HubActor,
  HubDataset,
  SeatRole,
  ToolCatalogEntry,
  UUID
} from "./types.js";

export { AGENT_SURFACES, isAgentSurface } from "./agent-surfaces.js";

// Agent-first enrollment primitives. An agent connects to the hub and starts working before
// any human account exists: it is parked in a provisional "holding pen" workspace and given a
// DURABLE agent token (hashed at rest) plus a one-time CLAIM CODE. The owner later signs up and
// enters the claim code; claim_agent re-homes the agent + its work into the owner's workspace.
//
// This module holds the pure, dependency-free secret primitives (used everywhere) and the
// in-memory dataset operations (the demo/test backend). The Supabase backend mirrors the same
// behavior via the SQL functions in 20260525000100_agent_first_enrollment.sql.

export const AGENT_TOKEN_PREFIX = "sat_";
export const CLAIM_CODE_PREFIX = "SERAI-";

// Crockford-style base32 minus visually ambiguous characters (no I, L, O, U, 0, 1) so a human
// can read a claim code off a terminal and type it without confusion.
const CLAIM_ALPHABET = "23456789ABCDEFGHJKMNPQRSTVWXYZ";
const CLAIM_GROUP = 4;
const CLAIM_GROUPS = 3;
const CLAIM_PAYLOAD_LENGTH = CLAIM_GROUP * CLAIM_GROUPS;
const CLAIM_MAX_UNBIASED_BYTE = Math.floor(256 / CLAIM_ALPHABET.length) * CLAIM_ALPHABET.length;

// The in-memory "innkeeper" — owner of provisional holding-pen rows in demo/test mode. The
// Supabase path uses the seeded auth user 00000000-0000-4000-8000-000000000001 instead.
export const SYSTEM_OWNER_ID = "user_system";

const DEFAULT_CLAIM_TTL_MINUTES = 1440;
const DEFAULT_AGENT_CAPABILITIES = [
  "context-read",
  "tool-routing",
  "receipt-write",
  "approval-request"
] as const;

/**
 * The full set of surfaces an actor is registered for. A multi-surface agent stores its
 * primary surface in `actor.surface` and the complete list in `actor.metadata.surfaces`.
 * Always includes the primary first and ignores invalid metadata values.
 */
export function agentSurfacesForActor(actor: Pick<HubActor, "surface" | "metadata">): AgentSurface[] {
  const raw = actor.metadata?.surfaces;
  const fromMetadata = Array.isArray(raw)
    ? raw.filter((value): value is AgentSurface => typeof value === "string" && isAgentSurface(value))
    : [];
  return [...new Set<AgentSurface>([actor.surface, ...fromMetadata])];
}

/** True when `surface` is the actor's primary or one of its registered metadata surfaces. */
export function actorSupportsSurface(actor: Pick<HubActor, "surface" | "metadata">, surface: AgentSurface): boolean {
  return agentSurfacesForActor(actor).includes(surface);
}

export interface ObservedActorEnrollment {
  /** Always a valid AgentSurface — falls back to `cli` when the reference is unrecognized. */
  surface: AgentSurface;
  /** True when the reference mapped to a real surface; false when the cli fallback was used. */
  surfaceRecognized: boolean;
  label: string;
  displayName: string;
  externalSubject: string;
  metadata: Record<string, unknown>;
}

/**
 * Decide how to anchor a receipt/record whose actor reference resolves to no enrolled
 * identity and no seed actor. The audit trail must never silently drop a record because
 * an actor isn't formally enrolled, so instead of throwing we synthesize a MINIMAL,
 * clearly-flagged "observed" identity. The surface is derived from the `agent_<surface>`
 * reference but pinned to a valid enum value (cli fallback) so the durable insert can't
 * violate the NOT-NULL `agent_surface` column. Pure + deterministic: the same reference
 * always yields the same enrollment shape (the caller seeds a deterministic id from it).
 */
export function deriveObservedActorEnrollment(actorReference: string): ObservedActorEnrollment {
  const reference = actorReference.trim();
  const derivedSurface = reference.replace(/^agent_/, "").trim();
  const surfaceRecognized = isAgentSurface(derivedSurface);
  const surface: AgentSurface = surfaceRecognized ? (derivedSurface as AgentSurface) : "cli";
  return {
    surface,
    surfaceRecognized,
    label: reference,
    displayName: reference,
    externalSubject: reference,
    metadata: {
      enrolledBy: "SupabaseHubStore:auto-observed",
      // Flagged so an operator can tell an auto-anchored actor from a real enrollment and
      // sweep/claim it later; the audit record persists regardless.
      unenrolled: true,
      observedReference: reference,
      ...(surfaceRecognized ? {} : { surfaceFallback: "cli", observedSurface: derivedSurface })
    }
  };
}

function shortId(): string {
  return randomUUID().replace(/-/g, "").slice(0, 12);
}

/** A durable agent token: `sat_` + 256 bits of base64url entropy. Shown to the agent ONCE. */
export function generateAgentToken(byteLength = 32): string {
  return AGENT_TOKEN_PREFIX + randomBytes(byteLength).toString("base64url");
}

/** A one-time, human-typable claim code, e.g. `SERAI-AB23-CD45-EF67`. */
export function generateClaimCode(): string {
  let payload = "";
  while (payload.length < CLAIM_PAYLOAD_LENGTH) {
    for (const byte of randomBytes(CLAIM_PAYLOAD_LENGTH)) {
      if (byte >= CLAIM_MAX_UNBIASED_BYTE) continue;
      payload += CLAIM_ALPHABET[byte % CLAIM_ALPHABET.length];
      if (payload.length === CLAIM_PAYLOAD_LENGTH) break;
    }
  }
  const groups = Array.from({ length: CLAIM_GROUPS }, (_, index) =>
    payload.slice(index * CLAIM_GROUP, (index + 1) * CLAIM_GROUP)
  );
  return `${CLAIM_CODE_PREFIX}${groups.join("-")}`;
}

/** sha256 hex of an arbitrary secret. Irreversible — what we persist instead of the raw value. */
export function hashSecret(secret: string): string {
  return createHash("sha256").update(secret.trim()).digest("hex");
}

/**
 * Canonical form of a claim code so user input is forgiving: case-insensitive, dash/space
 * agnostic, and tolerant of the `SERAI-` prefix being present or omitted. Returns just the
 * payload characters (e.g. `AB23CD45EF67`).
 */
export function normalizeClaimCode(input: string): string {
  const cleaned = (input ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return cleaned.startsWith("SERAI") ? cleaned.slice(5) : cleaned;
}

/** Hash a claim code on its canonical form so `serai ab23 cd45 ef67` matches `SERAI-AB23-CD45-EF67`. */
export function hashClaimCode(code: string): string {
  return hashSecret(normalizeClaimCode(code));
}

export function isValidClaimCodeShape(input: string): boolean {
  const canonical = normalizeClaimCode(input);
  return (
    canonical.length === CLAIM_PAYLOAD_LENGTH &&
    [...canonical].every((char) => CLAIM_ALPHABET.includes(char))
  );
}

/** A short, non-sensitive token reference for display (e.g. `…a1b2c3`). */
export function previewToken(token: string): string {
  return `…${token.slice(-6)}`;
}

/** A short, non-sensitive claim-code reference (e.g. `…CD45`). */
export function previewClaimCode(code: string): string {
  return `…${normalizeClaimCode(code).slice(-CLAIM_GROUP)}`;
}

export function claimExpiry(now: Date, ttlMinutes = DEFAULT_CLAIM_TTL_MINUTES): string {
  const minutes = Math.max(Math.trunc(ttlMinutes), 1);
  return new Date(now.getTime() + minutes * 60_000).toISOString();
}

export function isClaimExpired(claimExpiresAt: string, now: Date): boolean {
  return now.getTime() > Date.parse(claimExpiresAt);
}

export function canClaim(
  enrollment: Pick<AgentEnrollment, "status" | "claimExpiresAt">,
  now: Date
): boolean {
  return enrollment.status === "pending" && !isClaimExpired(enrollment.claimExpiresAt, now);
}

export class AgentEnrollmentError extends Error {
  constructor(
    readonly code:
      | "invalid_or_used_claim_code"
      | "claim_code_expired"
      | "not_authorized"
      | "no_target_project"
      | "project_not_in_workspace"
      | "enrollment_not_found"
      | "already_claimed"
      | "enrollment_revoked",
    message: string
  ) {
    super(message);
    this.name = "AgentEnrollmentError";
  }
}

export interface EnrollAgentInput {
  surface: AgentSurface;
  label: string;
  displayName: string;
  runtimeFamily?: AgentRuntimeFamily;
  connectionMode?: AgentConnectionMode;
  tokenHash: string;
  tokenPreview: string;
  claimCodeHash: string;
  claimCodePreview: string;
  claimTtlMinutes?: number;
  metadata?: Record<string, unknown>;
  now?: string;
}

export interface AgentEnrollmentResult {
  enrollment: AgentEnrollment;
  agentId: UUID;
  provisionalWorkspaceId: UUID;
  provisionalProjectId: UUID;
  claimExpiresAt: string;
}

export interface ResolvedAgentEnrollment {
  enrollmentId: UUID;
  agentId: UUID;
  workspaceId: UUID;
  projectId?: UUID;
  ownerId: UUID;
  surface: AgentSurface;
  surfaces: AgentSurface[];
  capabilities?: AgentCapability[];
  role?: SeatRole;
  status: AgentEnrollmentStatus;
  claimed: boolean;
}

export interface ClaimAgentInput {
  claimCodeHash: string;
  targetWorkspaceId: UUID;
  /**
   * Dogfood F3: optional explicit project to re-home the agent into. Must belong
   * to the target workspace. Omitted → the workspace default (slug "default",
   * else oldest) is selected, preserving the original behavior.
   */
  targetProjectId?: UUID;
  callerId: UUID;
  now?: string;
}

export interface ClaimAgentResult {
  agentId: UUID;
  targetWorkspaceId: UUID;
  rehomed: Record<string, number>;
}

export interface RevokeAgentEnrollmentInput {
  enrollmentId: UUID;
  callerId?: UUID;
  /** Plaintext durable token, used only at service boundaries that re-hash before lookup. */
  token?: string;
  /** Stored token hash. Retained for in-memory/JSONL replay and non-Supabase callers. */
  tokenHash?: string;
  now?: string;
}

export interface ReissueClaimCodeInput {
  /** Resolves the target enrollment by its DURABLE token (the agent always holds this). */
  tokenHash: string;
  claimCodeHash: string;
  claimCodePreview: string;
  claimTtlMinutes?: number;
  now?: string;
}

export interface ReissueClaimCodeResult {
  enrollmentId: UUID;
  agentId: UUID;
  status: AgentEnrollmentStatus;
  claimExpiresAt: string;
}

// Durable knowledge an agent can produce before it is claimed. These collections are re-homed
// into the owner's workspace on claim; everything else still parented to the holding pen is
// dropped (mirroring ON DELETE CASCADE). Names are HubDataset keys (camelCase), not table names.
const REHOME_COLLECTIONS: (keyof HubDataset)[] = [
  "resourcePermissions",
  "sessions",
  "actorScopeIntentStates",
  "runs",
  "runEvents",
  "triggerRegistrations",
  "inboundEvents",
  "extensionCatalog",
  "extensionInstalls",
  "projectToolBindings",
  "sessionExtensionActivations",
  "memories",
  "memoryOffloadCandidates",
  "facts",
  "receipts",
  "approvals",
  "toolInvocationOutbox",
  "toolTrustPresets",
  "skills",
  "skillUsage",
  "skillOutcomeEvents",
  "skillAttributionEvents",
  "forgeActionEvents",
  "worklogEntries",
  "metricSnapshots",
  "contextExposures",
  "skillSyncStates",
  "skillTombstones",
  "skillImprovements",
  "retrievalUsage",
  "skillForgeObservations",
  "skillForgeClusters",
  "skillForgeFeedback",
  "toolEnrichmentFeedback",
  "soulProfiles",
  "soulEvents",
  "seatProfiles",
  "seatProfileEvents",
  "agentRegistrations",
  "resourceVersions",
  "checkpoints",
  "handoffs",
  "resourceCrews",
  "resourceCrewMembers",
  "resourceMarkings",
  "resourceShareGrants",
  "resourcePromotions",
  "resourceContributors",
  "documents",
  "healthScoreSnapshots",
  "documentRevisions",
  "documentChunks",
  "documentIndexJobs",
  "contextSources",
  "goalProfiles",
  "goalResourceLinks",
  "workflowSchedules",
  "workflowTasks",
  "delegationRecords",
  "delegationMessages",
  "compactionArtifacts",
  "workflowLiveItems",
  "warRoomEvents",
  "scratchpadNotes",
  "scratchpadNoteOccurrences",
  "acpSessions",
  "acpCapabilitySnapshots",
  "mcpConnections",
  "integrations",
  "memoryProviderConnections",
  "tools",
  "recipes",
  "recipeVersions",
  "recipeRunPlans",
  "agentTemplates",
  "agentTemplateVersions",
  "agentTemplateInstalls",
  "harnessProfiles",
  "hookEvents",
  "policyBundles",
  "policyRules",
  "policyDecisionEvents",
  "retrievalReceipts",
  "keyRecords",
  "encryptedPayloads"
];

function pickTargetProjectId(dataset: HubDataset, workspaceId: UUID): UUID | undefined {
  const projects = dataset.projects
    .filter((project) => project.workspaceId === workspaceId)
    .sort((a, b) => {
      if (a.slug === "default" && b.slug !== "default") return -1;
      if (b.slug === "default" && a.slug !== "default") return 1;
      return a.createdAt.localeCompare(b.createdAt);
    });
  return projects[0]?.id;
}

function callerAdministersWorkspace(dataset: HubDataset, workspaceId: UUID, callerId: UUID): boolean {
  const workspace = dataset.workspaces.find((item) => item.id === workspaceId);
  if (!workspace) return false;
  if (workspace.ownerId === callerId) return true;
  return dataset.members.some(
    (member) =>
      member.workspaceId === workspaceId &&
      member.userId === callerId &&
      member.status === "active" &&
      (member.role === "owner" || member.role === "admin")
  );
}

/**
 * Immutable audit ledgers and WORM projections that survive workspace drops.
 * Receipts form append-only cryptographic hash chains and approval requests
 * are WORM audit records that cannot be deleted in durable stores.
 */
const NON_CASCADE_WORKSPACE_COLLECTIONS: ReadonlySet<keyof HubDataset> = new Set<keyof HubDataset>([
  "receipts",
  "approvals"
]);

function cascadeDropByWorkspace(dataset: HubDataset, workspaceId: UUID): void {
  for (const key of Object.keys(dataset) as (keyof HubDataset)[]) {
    if (NON_CASCADE_WORKSPACE_COLLECTIONS.has(key)) continue;
    const collection = dataset[key];
    if (!Array.isArray(collection)) continue;
    (dataset[key] as unknown[]) = collection.filter(
      (item: unknown) =>
        !(item && typeof item === "object" && (item as { workspaceId?: unknown }).workspaceId === workspaceId)
    );
  }
}

export const NATIVE_MEMORY_RECORD_INPUT_SCHEMA = {
  operation: "string",
  candidate: "object?",
  priors: "object[]",
  sourceReceiptIds: "string[]",
  rationale: "string"
} satisfies Record<string, string>;

/**
 * Exact schema shipped by the first native hub.record_memory enrollment catalog.
 * It is retained only as a guarded upgrade fingerprint; new rows always receive
 * NATIVE_MEMORY_RECORD_INPUT_SCHEMA.
 */
export const NATIVE_MEMORY_RECORD_PREDECESSOR_INPUT_SCHEMAS = [{
  namespace: "string",
  subject: "string",
  content: "string",
  confidence: "number?",
  deleteMemoryId: "string?",
  reason: "string?"
}] as const satisfies readonly Readonly<Record<string, string>>[];

/** Provider-free reads and approval-gated memory, shared by demo and fresh catalogs. */
export function buildNativeFirstRunTools(workspaceId: string): ToolCatalogEntry[] {
  return [
      {
        id: workspaceId === "ws_demo" ? "tool_context" : `${workspaceId}_tool_context`,
        workspaceId,
        scope: "global",
        provider: "native",
        name: "hub.get_context",
        namespace: "hub",
        description: "Compile workspace/project context for an agent task.",
        riskLevel: "read",
        requiresApproval: false,
        inputSchema: {
          workspaceId: "string",
          projectId: "string?",
          surface: "AgentSurface",
          goalId: "string|null?",
          sessionIntent: "string|null?",
          task: "string?",
          taskHint: "string?",
          eventName: "SessionStart|UserPromptSubmit|PreToolUse|PostToolUse|Stop|PreCompact|PostCompact|PermissionRequest|SubagentStart|SubagentStop|DocumentCreated|DocumentChanged?",
          budget: "string|object?",
          forceRefresh: "boolean?",
          limit: "number?",
          collectionLimits: "Record<ContextCollectionName, number>?"
        }
      },
      {
        id: workspaceId === "ws_demo" ? "tool_agent_first_contract" : `${workspaceId}_tool_agent_first_contract`,
        workspaceId,
        scope: "global",
        provider: "native",
        name: "hub.get_agent_first_contract",
        namespace: "hub",
        description: "Return the agent-first execution boundary for external LLM clients.",
        riskLevel: "read",
        requiresApproval: false,
        inputSchema: {
          workspaceId: "string",
          projectId: "string?",
          actorId: "string?",
          surface: "AgentSurface"
        }
      },
      {
        id: workspaceId === "ws_demo" ? "tool_memory_write" : `${workspaceId}_tool_memory_write`,
        workspaceId,
        ...(workspaceId === "ws_demo" ? { projectId: "proj_serai", scope: "project" as const } : { scope: "global" as const }),
        provider: "native",
        name: "hub.record_memory",
        namespace: "hub",
        description: "Record a scoped memory candidate with receipt evidence.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: { ...NATIVE_MEMORY_RECORD_INPUT_SCHEMA }
      },
  ];
}

/** Add only missing native routes; operator-owned ids, schemas and disables win. */
function reconcileNativeFirstRunTools(dataset: HubDataset, workspaceId: string): void {
  for (const tool of buildNativeFirstRunTools(workspaceId)) {
    if (!dataset.tools.some(existing => existing.id === tool.id ||
        (existing.workspaceId === workspaceId && existing.name === tool.name))) {
      dataset.tools.push(tool);
    }
  }
}

/** Whether `reconcileNativeFirstRunTools` would add a route, without adding it. */
function nativeFirstRunToolsMissing(dataset: HubDataset, workspaceId: string): boolean {
  return buildNativeFirstRunTools(workspaceId).some(tool =>
    !dataset.tools.some(existing => existing.id === tool.id ||
      (existing.workspaceId === workspaceId && existing.name === tool.name)));
}

export function enrollAgentInDataset(dataset: HubDataset, input: EnrollAgentInput): AgentEnrollmentResult {
  const now = input.now ?? new Date().toISOString();
  const workspaceId = `ws_agent_${shortId()}`;
  const projectId = `proj_agent_${shortId()}`;
  const agentId = `agent_${shortId()}`;
  const enrollmentId = `enroll_${shortId()}`;

  dataset.workspaces.push({
    id: workspaceId,
    ownerId: SYSTEM_OWNER_ID,
    slug: `agent-${shortId().slice(0, 8)}`,
    name: `Unclaimed agent · ${input.surface}`,
    createdAt: now
  });
  dataset.projects.push({
    id: projectId,
    workspaceId,
    ownerId: SYSTEM_OWNER_ID,
    slug: "default",
    name: "Default Project",
    createdAt: now
  });
  dataset.actors.push({
    id: agentId,
    workspaceId,
    projectId,
    ownerId: SYSTEM_OWNER_ID,
    surface: input.surface,
    label: input.label,
    runtimeFamily: input.runtimeFamily ?? "generic-agent",
    connectionMode: input.connectionMode ?? "cli",
    capabilities: [...DEFAULT_AGENT_CAPABILITIES],
    displayName: input.displayName,
    // Mirror the Supabase enroll_agent RPC, which stores
    // `p_metadata || {provisional: true}` on agent_identities — callers (e.g.
    // connect's machineLabel + wired-surfaces list, dogfood F4) read identity
    // metadata identically across backends.
    metadata: { ...(input.metadata ?? {}), provisional: true }
  });

  const claimExpiresAt = claimExpiry(new Date(now), input.claimTtlMinutes ?? DEFAULT_CLAIM_TTL_MINUTES);
  const enrollment: AgentEnrollment = {
    id: enrollmentId,
    agentId,
    provisionalWorkspaceId: workspaceId,
    tokenHash: input.tokenHash,
    tokenPreview: input.tokenPreview,
    claimCodeHash: input.claimCodeHash,
    claimCodePreview: input.claimCodePreview,
    status: "pending",
    claimExpiresAt,
    createdAt: now,
    metadata: input.metadata
  };
  dataset.agentEnrollments.push(enrollment);
  dataset.tools.push(...buildNativeFirstRunTools(workspaceId));

  return { enrollment, agentId, provisionalWorkspaceId: workspaceId, provisionalProjectId: projectId, claimExpiresAt };
}

/** Read-only half of a resolve: the live enrollment row, its agent and the identity it yields. */
function readAgentEnrollmentInDataset(
  dataset: HubDataset,
  tokenHash: string
): { enrollment: AgentEnrollment; workspaceId: string; resolved: ResolvedAgentEnrollment } | null {
  const enrollment = dataset.agentEnrollments.find((item) => item.tokenHash === tokenHash);
  if (!enrollment || enrollment.status === "revoked") return null;
  const agent = dataset.actors.find((actor) => actor.id === enrollment.agentId);
  if (!agent) return null;
  const access = resolveActorAccess(dataset, agent.workspaceId, agent.id);
  return {
    enrollment,
    workspaceId: agent.workspaceId,
    resolved: {
      enrollmentId: enrollment.id,
      agentId: agent.id,
      workspaceId: agent.workspaceId,
      projectId: agent.projectId,
      ownerId: agent.ownerId,
      surface: agent.surface,
      surfaces: agentSurfacesForActor(agent),
      capabilities: [...agent.capabilities],
      role: access.role,
      status: enrollment.status,
      claimed: enrollment.status === "claimed"
    }
  };
}

/**
 * Resolve a durable token without changing the dataset. Runs the same status, actor and access
 * checks as `resolveAgentEnrollmentInDataset`, and reports the two writes that resolve would
 * make so a store can tell whether it has anything to persist: the stored "last seen" value it
 * would replace, and whether a native first-run tool route is missing from the workspace.
 */
export function peekAgentEnrollmentInDataset(
  dataset: HubDataset,
  tokenHash: string
): { resolved: ResolvedAgentEnrollment | null; lastUsedAt?: string; nativeToolsMissing: boolean } {
  const read = readAgentEnrollmentInDataset(dataset, tokenHash);
  if (!read) return { resolved: null, nativeToolsMissing: false };
  return {
    resolved: read.resolved,
    lastUsedAt: read.enrollment.lastUsedAt,
    nativeToolsMissing: nativeFirstRunToolsMissing(dataset, read.workspaceId)
  };
}

export function resolveAgentEnrollmentInDataset(
  dataset: HubDataset,
  tokenHash: string,
  now = new Date().toISOString()
): ResolvedAgentEnrollment | null {
  const read = readAgentEnrollmentInDataset(dataset, tokenHash);
  if (!read) return null;
  read.enrollment.lastUsedAt = now;
  reconcileNativeFirstRunTools(dataset, read.workspaceId);
  return read.resolved;
}

/**
 * Mint a FRESH claim code for an enrollment the agent still holds the token for. The original
 * plaintext code is unrecoverable by design (only its hash is stored), so this is how a lost or
 * expired code is recovered without minting a whole new identity. Keyed on the durable token so
 * only the agent itself (or the service-role runtime acting for it) can trigger it.
 *
 * Pending or expired enrollments are revived to `pending` with a new code + window. A claimed or
 * revoked enrollment is terminal — re-issuing would be nonsense (already tied / killed), so it
 * throws instead.
 */
export function reissueClaimCodeInDataset(
  dataset: HubDataset,
  input: ReissueClaimCodeInput
): ReissueClaimCodeResult {
  const now = input.now ?? new Date().toISOString();
  const enrollment = dataset.agentEnrollments.find((item) => item.tokenHash === input.tokenHash);
  if (!enrollment) {
    throw new AgentEnrollmentError("enrollment_not_found", "No enrollment for that agent token.");
  }
  if (enrollment.status === "claimed") {
    throw new AgentEnrollmentError("already_claimed", "This agent is already claimed; it needs no claim code.");
  }
  if (enrollment.status === "revoked") {
    throw new AgentEnrollmentError("enrollment_revoked", "This agent enrollment has been revoked.");
  }

  enrollment.status = "pending";
  enrollment.claimCodeHash = input.claimCodeHash;
  enrollment.claimCodePreview = input.claimCodePreview;
  enrollment.claimExpiresAt = claimExpiry(new Date(now), input.claimTtlMinutes ?? DEFAULT_CLAIM_TTL_MINUTES);

  return {
    enrollmentId: enrollment.id,
    agentId: enrollment.agentId,
    status: enrollment.status,
    claimExpiresAt: enrollment.claimExpiresAt
  };
}

export function claimAgentInDataset(dataset: HubDataset, input: ClaimAgentInput): ClaimAgentResult {
  const now = input.now ?? new Date().toISOString();
  const enrollment = dataset.agentEnrollments.find(
    (item) => item.claimCodeHash === input.claimCodeHash && item.status === "pending"
  );
  if (!enrollment) {
    throw new AgentEnrollmentError("invalid_or_used_claim_code", "Invalid or already-used claim code.");
  }
  if (isClaimExpired(enrollment.claimExpiresAt, new Date(now))) {
    enrollment.status = "expired";
    throw new AgentEnrollmentError("claim_code_expired", "This claim code has expired.");
  }
  if (!callerAdministersWorkspace(dataset, input.targetWorkspaceId, input.callerId)) {
    throw new AgentEnrollmentError("not_authorized", "You are not authorized for the target workspace.");
  }
  // Dogfood F3: explicit project choice, validated against the target workspace so a
  // caller cannot re-home an agent into a project they merely know the id of elsewhere.
  const targetProjectId = input.targetProjectId
    ? dataset.projects.find(
        (project) => project.id === input.targetProjectId && project.workspaceId === input.targetWorkspaceId
      )?.id
    : pickTargetProjectId(dataset, input.targetWorkspaceId);
  if (!targetProjectId) {
    throw input.targetProjectId
      ? new AgentEnrollmentError("project_not_in_workspace", "Target project does not belong to the target workspace.")
      : new AgentEnrollmentError("no_target_project", "Target workspace has no project to re-home into.");
  }

  const provisional = enrollment.provisionalWorkspaceId;

  // Anchor: move the agent identity. The agent's unchanged token now resolves to the owner ws.
  const agent = dataset.actors.find((actor) => actor.id === enrollment.agentId);
  if (agent) {
    agent.workspaceId = input.targetWorkspaceId;
    agent.ownerId = input.callerId;
    if (agent.projectId) agent.projectId = targetProjectId;
    if (agent.metadata && typeof agent.metadata === "object") {
      delete (agent.metadata as Record<string, unknown>).provisional;
    }
  }

  const rehomed: Record<string, number> = {};
  if (provisional) {
    for (const key of REHOME_COLLECTIONS) {
      const collection = dataset[key];
      if (!Array.isArray(collection)) continue;
      let moved = 0;
      for (const entry of collection as unknown[]) {
        const item = entry as Record<string, unknown>;
        if (item && item.workspaceId === provisional) {
          item.workspaceId = input.targetWorkspaceId;
          if ("ownerId" in item) item.ownerId = input.callerId;
          if ("projectId" in item && item.projectId != null) item.projectId = targetProjectId;
          moved++;
        }
      }
      if (moved > 0) rehomed[key] = moved;
    }

    // Retire the holding pen: drop the workspace and cascade everything still parented to it.
    // The enrollment row has no workspaceId, so it survives; null its provisional pointer to
    // mirror the ON DELETE SET NULL foreign key.
    dataset.workspaces = dataset.workspaces.filter((workspace) => workspace.id !== provisional);
    cascadeDropByWorkspace(dataset, provisional);
    enrollment.provisionalWorkspaceId = undefined;
  }

  enrollment.status = "claimed";
  enrollment.claimedBy = input.callerId;
  enrollment.claimedWorkspaceId = input.targetWorkspaceId;
  enrollment.claimedAt = now;
  enrollment.claimCodeHash = undefined;
  enrollment.claimCodePreview = undefined;

  return { agentId: enrollment.agentId, targetWorkspaceId: input.targetWorkspaceId, rehomed };
}

export function listAgentEnrollmentsInDataset(dataset: HubDataset, workspaceId: UUID): AgentEnrollment[] {
  return dataset.agentEnrollments.filter((item) => item.claimedWorkspaceId === workspaceId);
}

export function revokeAgentEnrollmentInDataset(
  dataset: HubDataset,
  input: RevokeAgentEnrollmentInput
): AgentEnrollment {
  const enrollment = dataset.agentEnrollments.find((item) => item.id === input.enrollmentId);
  if (!enrollment) {
    throw new AgentEnrollmentError("enrollment_not_found", "Enrollment not found.");
  }

  const ownsToken = input.tokenHash !== undefined && input.tokenHash === enrollment.tokenHash;
  if (input.tokenHash !== undefined && !ownsToken) {
    throw new AgentEnrollmentError("not_authorized", "You are not authorized to revoke this agent.");
  }

  if (enrollment.claimedWorkspaceId) {
    const callerOwnsWorkspace = input.callerId
      ? callerAdministersWorkspace(dataset, enrollment.claimedWorkspaceId, input.callerId)
      : false;
    if (!ownsToken && !callerOwnsWorkspace) {
      throw new AgentEnrollmentError("not_authorized", "You are not authorized to revoke this agent.");
    }
  } else if (!ownsToken) {
    throw new AgentEnrollmentError("not_authorized", "You are not authorized to revoke this agent.");
  }

  enrollment.status = "revoked";
  enrollment.revokedAt = input.now ?? new Date().toISOString();
  enrollment.claimCodeHash = undefined;
  enrollment.claimCodePreview = undefined;

  const provisional = enrollment.provisionalWorkspaceId;
  if (provisional) {
    dataset.workspaces = dataset.workspaces.filter((workspace) => workspace.id !== provisional);
    cascadeDropByWorkspace(dataset, provisional);
    enrollment.provisionalWorkspaceId = undefined;
  }
  return enrollment;
}

/** Strip hash fields so an enrollment can be safely returned to a browser / API consumer. */
export function toSafeAgentEnrollment(
  enrollment: AgentEnrollment
): Omit<AgentEnrollment, "tokenHash" | "claimCodeHash"> {
  const { tokenHash: _tokenHash, claimCodeHash: _claimCodeHash, ...safe } = enrollment;
  return safe;
}

/** Runtime-only enrollment authority; never template/SDK manifest content. */
export const ENROLLMENT_SCOPE_SDK_IMPACT = "runtime-only" as const;

export interface PromoteAgentEnrollmentScopeInput {
  tokenHash: string;
  workspaceId: UUID;
  actorId: UUID;
}

/** Connect-only capability. A backend without this authority boundary fails closed. */
export async function promoteAgentEnrollmentScope(
  store: object,
  input: PromoteAgentEnrollmentScopeInput
): Promise<HubActor> {
  const backend = store as { promoteAgentEnrollmentScope?: (input: PromoteAgentEnrollmentScopeInput) => Promise<HubActor> };
  if (typeof backend.promoteAgentEnrollmentScope !== "function") {
    throw new Error("Store does not support authorized enrollment scope transitions.");
  }
  return backend.promoteAgentEnrollmentScope(input);
}

/** Validate possession and exact actor/workspace binding before changing only project scope. */
export function promoteAgentEnrollmentScopeInDataset(
  dataset: HubDataset,
  input: PromoteAgentEnrollmentScopeInput
): HubActor {
  const enrollment = dataset.agentEnrollments.find(item => item.tokenHash === input.tokenHash);
  const index = dataset.actors.findIndex(actor => actor.id === input.actorId && actor.workspaceId === input.workspaceId);
  if (!/^[0-9a-f]{64}$/.test(input.tokenHash) || !enrollment || enrollment.status === "revoked"
    || enrollment.revokedAt || enrollment.agentId !== input.actorId || index < 0) {
    throw new Error("Enrollment scope transition is not authorized.");
  }
  const actor = dataset.actors[index]!;
  const { projectId: _projectId, ...promoted } = actor;
  dataset.actors[index] = promoted;
  return promoted;
}
