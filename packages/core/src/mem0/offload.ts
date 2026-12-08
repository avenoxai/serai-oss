import { randomUUID } from "node:crypto";
import { isResourceInScope } from "../context/scope.js";
import { assertSafeMemoryContent, createMemoryRecord } from "../memory.js";
import { matchesSecretPath } from "../path-guards.js";
import { createReceipt, sha256 } from "../receipt.js";
import { knobNumber } from "../tuning/index.js";
import type {
  AgentSurface,
  HubDataset,
  MemoryOffloadCandidate,
  MemoryOffloadSource,
  MemoryProviderContext,
  MemoryMode,
  MemoryRecord,
  MemoryWorldValidity,
  ReconcileMemoryProposal,
  ToolCallReceipt,
  UUID
} from "../types.js";
import {
  buildMem0AgentInitCommand,
  buildMem0OwnerClaimCommand,
  findActor,
  mem0TemporalMetadata,
  resolveMem0Connection,
  sanitizeMem0AgentCaller,
  scopeFields
} from "./credentials.js";
import { buildMem0AddCommand, buildMem0MemoryWriteRequest } from "./protocol.js";
import type { Mem0ProviderAcknowledgement, Mem0ProviderRequest } from "./protocol.js";

// class P (protocol invariant) — hub-tuning-v1.md
const defaultExcludeGlobs = [
  "**/.env*",
  "**/.mcp.json",
  "**/.git/**",
  "**/node_modules/**",
  "**/.next/**",
  "**/dist/**",
  "**/coverage/**",
  "**/*secret*",
  "**/*token*"
];

const mem0ExcludedOriginPathPatterns = [
  /(^|[/\\])\.git([/\\]|$)/i,
  /(^|[/\\])node_modules([/\\]|$)/i,
  /(^|[/\\])\.next([/\\]|$)/i,
  /(^|[/\\])dist([/\\]|$)/i,
  /(^|[/\\])coverage([/\\]|$)/i,
  /secret/i,
  /token/i
];

export const MEMORY_MODES: readonly MemoryMode[] = ["mem0", "wiki", "hybrid"];

export function assertMemoryMode(value: unknown): MemoryMode {
  if (typeof value === "string" && MEMORY_MODES.includes(value as MemoryMode)) return value as MemoryMode;
  throw new Error("Memory mode must be mem0, wiki, or hybrid.");
}

export function memoryModeUsesMem0(mode: MemoryMode): boolean {
  return mode !== "wiki";
}

export function memoryModeUsesWiki(mode: MemoryMode): boolean {
  return mode !== "mem0";
}

export interface Mem0OffloadResult {
  candidate: MemoryOffloadCandidate;
  nonRecallableUntilConfirmed: true;
  receipt: ToolCallReceipt;
  providerRequest: Mem0ProviderRequest;
  mem0CliCommand: string;
  policy: MemoryProviderContext["policy"];
}

export interface MemoryOffloadCandidateAging {
  count: number;
  oldestAgeMs: number | null;
}

export interface MemoryOffloadCandidateConversion {
  totalCount: number;
  confirmedCount: number;
  conversionRate: number;
}

function scopeCandidates(
  candidates: MemoryOffloadCandidate[],
  input: { workspaceId: UUID; projectId?: UUID; actorId?: UUID }
): MemoryOffloadCandidate[] {
  return candidates.filter((candidate) =>
    isResourceInScope(candidate, input.workspaceId, input.projectId) && (!input.actorId || candidate.actorId === input.actorId)
  );
}

/** Queryable pending-candidate aging diagnostic. Invalid timestamps still count honestly but do not
 * fabricate an age; future timestamps clamp to zero. */
export function measureMemoryOffloadCandidateAging(
  dataset: HubDataset,
  input: { workspaceId: UUID; projectId?: UUID; actorId?: UUID; now?: Date }
): MemoryOffloadCandidateAging {
  const candidates = scopeCandidates(dataset.memoryOffloadCandidates ?? [], input)
    .filter((candidate) => candidate.status === "candidate");
  const nowMs = (input.now ?? new Date()).getTime();
  const ages = candidates
    .map((candidate) => Date.parse(candidate.createdAt))
    .filter(Number.isFinite)
    .map((createdAtMs) => Math.max(0, nowMs - createdAtMs));
  return {
    count: candidates.length,
    oldestAgeMs: ages.length ? Math.max(...ages) : null
  };
}

/** Queryable candidate -> confirmed conversion measure. `offloaded` is the existing durable state
 * set only after confirmMemoryOffload creates a recallable MemoryRecord. */
export function measureMemoryOffloadCandidateConversion(
  dataset: HubDataset,
  input: { workspaceId: UUID; projectId?: UUID; actorId?: UUID }
): MemoryOffloadCandidateConversion {
  const candidates = scopeCandidates(dataset.memoryOffloadCandidates ?? [], input);
  const confirmedCount = candidates.filter((candidate) => candidate.status === "offloaded").length;
  return {
    totalCount: candidates.length,
    confirmedCount,
    conversionRate: candidates.length ? confirmedCount / candidates.length : 0
  };
}

export function isMem0ExcludedOriginPath(originPath: string): boolean {
  return matchesSecretPath(originPath) || mem0ExcludedOriginPathPatterns.some((pattern) => pattern.test(originPath));
}

function offloadCandidateLimit(limit: number | undefined): number {
  return limit !== undefined && Number.isFinite(limit)
    ? Math.max(0, Math.floor(limit))
    : knobNumber("mem0.offloadPlanMaxCandidates");
}

export function buildMem0OffloadPlan(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  surface?: AgentSurface;
  agentCaller?: string;
  maxCandidates?: number;
  memoryMode?: MemoryMode;
}): MemoryProviderContext["offloadPlan"] {
  const actor = findActor(input.dataset, input.workspaceId, input.actorId, input.surface);
  const agentCaller = sanitizeMem0AgentCaller(input.agentCaller ?? actor?.surface ?? actor?.label ?? "agent");
  const scanTargets = input.dataset.contextSources
    .filter((source) => source.enabled && isResourceInScope(source, input.workspaceId, input.projectId))
    .map((source) => source.rootUri);
  const mode = input.memoryMode ?? "mem0";
  const usesMem0 = memoryModeUsesMem0(mode);

  return {
    instruction: usesMem0
      ? "Before normal work, scan the current project/repo/vault/system prompt area for durable useful memories: stable user preferences, product decisions, project constraints, repo gotchas, active integrations, and workflow facts. Do not offload secrets, raw logs, transient todos, broad dumps, copied credential files, or unverified guesses."
      : "Wiki memory mode is active: use enabled document/vault context sources as the editable memory substrate. mem0 bootstrap and offload are not required in this mode.",
    scanTargets: scanTargets.length ? scanTargets : ["current working directory", "project docs", "agent instruction files"],
    excludeGlobs: defaultExcludeGlobs,
    maxCandidates: offloadCandidateLimit(input.maxCandidates),
    commands: {
      bootstrapAgent: buildMem0AgentInitCommand(agentCaller),
      status: `hub mem0-status --workspace ${input.workspaceId}${input.projectId ? ` --project ${input.projectId}` : " --global"} --actor ${actor?.id ?? input.actorId ?? "agent_unknown"} --json`,
      offloadPlan: `hub mem0-offload-plan --workspace ${input.workspaceId}${input.projectId ? ` --project ${input.projectId}` : " --global"} --actor ${actor?.id ?? input.actorId ?? "agent_unknown"} --json`,
      offloadCandidate:
        "hub mem0-offload --namespace project.fact --subject \"<subject>\" --content \"<durable fact>\" --confidence 0.9 --json",
      ownerClaim: buildMem0OwnerClaimCommand()
    }
  };
}

export function resolveMemoryProviderContext(
  dataset: HubDataset,
  input: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId?: UUID;
    surface?: AgentSurface;
    limit?: number;
    memoryMode?: MemoryMode;
    now?: Date;
  }
): MemoryProviderContext {
  const actor = findActor(dataset, input.workspaceId, input.actorId, input.surface);
  const requestedActorId = actor?.id ?? input.actorId;
  const connection = resolveMem0Connection(dataset, input.workspaceId, input.projectId, requestedActorId);
  const scopedCandidates = scopeCandidates(dataset.memoryOffloadCandidates, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: requestedActorId
  });
  const offloadedCount = scopedCandidates.filter((candidate) => candidate.status === "offloaded").length;
  const limit = offloadCandidateLimit(input.limit);
  const offloadCandidates = scopedCandidates.slice(0, limit);

  const mode = input.memoryMode ?? "mem0";
  const usesMem0 = memoryModeUsesMem0(mode);
  const usesWiki = memoryModeUsesWiki(mode);

  return {
    provider: "mem0",
    mode,
    capabilities: {
      mem0: usesMem0,
      wiki: usesWiki
    },
    connection,
    offloadRequired: usesMem0 && (!connection || offloadedCount === 0),
    offloadCandidates,
    agedCandidates: measureMemoryOffloadCandidateAging(dataset, {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: requestedActorId,
      now: input.now
    }),
    candidateConversion: measureMemoryOffloadCandidateConversion(dataset, {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: requestedActorId
    }),
    offloadPlan: buildMem0OffloadPlan({
      dataset,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: requestedActorId,
      surface: input.surface,
      maxCandidates: input.limit,
      memoryMode: mode
    }),
    policy: {
      agentCanBootstrap: usesMem0,
      keyStoredInHub: true,
      ownerCanClaimLater: usesMem0,
      providerOwnsQuality: usesMem0,
      secretsForbidden: true,
      receiptsRequired: true,
      rawKeyVisibleToAgent: false
    }
  };
}

export function createMem0OffloadCandidate(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  namespace: string;
  subject: string;
  content: string;
  confidence?: number;
  originPath?: string;
  sourceReceiptIds?: UUID[];
  // Provenance of the candidate. Defaults to "agent-scan" (the agent-offload lane); the
  // mem0->hub import lane passes "human-import" so the staging row records where it came from.
  source?: MemoryOffloadSource;
  // Extra lineage merged UNDER the fixed provider/security flags (which always win), e.g. the
  // external mem0 memory id, categories, and original timestamps for the import lane.
  extraMetadata?: Record<string, unknown>;
}): Mem0OffloadResult {
  if (input.originPath && isMem0ExcludedOriginPath(input.originPath)) {
    throw new Error(`Mem0 offload originPath ${input.originPath} is excluded as secret/build/generated material; store a vault reference instead.`);
  }
  assertSafeMemoryContent([input.namespace, input.subject, input.content].join("\n"), "Mem0 offload payload");
  const connection = resolveMem0Connection(input.dataset, input.workspaceId, input.projectId, input.actorId);
  const actor = findActor(input.dataset, input.workspaceId, input.actorId);
  const workspace = input.dataset.workspaces.find((item) => item.id === input.workspaceId);
  const confidence = input.confidence ?? 0.82;
  const candidate: MemoryOffloadCandidate = {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    ...scopeFields(input.projectId),
    ownerId: connection?.ownerId ?? actor?.ownerId ?? workspace?.ownerId ?? input.actorId,
    providerConnectionId: connection?.id,
    actorId: input.actorId,
    namespace: input.namespace,
    subject: input.subject,
    content: input.content,
    source: input.source ?? "agent-scan",
    confidence,
    status: "candidate",
    originPath: input.originPath,
    sourceReceiptIds: input.sourceReceiptIds ?? [],
    createdAt: new Date().toISOString(),
    metadata: {
      // Caller lineage first so the fixed provider/security flags below always override it
      // (extraMetadata can never flip rawSecretsAllowed or claim a credentialRef it lacks).
      ...(input.extraMetadata ?? {}),
      provider: "mem0",
      providerApiVersion: "v3",
      rawSecretsAllowed: false,
      providerAckRequired: true,
      providerAckStatusPath: "/v1/event/{event_id}/",
      credentialRefPresent: Boolean(connection?.credentialRef)
    }
  };
  const providerRequest = buildMem0MemoryWriteRequest({
    connection,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    namespace: input.namespace,
    subject: input.subject,
    content: input.content,
    confidence,
    originPath: input.originPath
  });
  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_offload_memory_to_mem0",
    riskLevel: "write",
    status: connection?.credentialRef ? "planned" : "blocked",
    outputHash: sha256({
      candidate,
      providerRequest: {
        ...providerRequest,
        credentialRef: providerRequest.credentialRef ? "redacted-vault-ref-present" : undefined
      }
    }),
    input: {
      namespace: input.namespace,
      subject: input.subject,
      contentHash: sha256(input.content),
      confidence
    }
  });

  return {
    candidate,
    nonRecallableUntilConfirmed: true,
    receipt,
    providerRequest,
    mem0CliCommand: buildMem0AddCommand(input.content),
    policy: resolveMemoryProviderContext(input.dataset, {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId
    }).policy
  };
}

export interface ConfirmMemoryOffloadResult {
  memory: MemoryRecord;
  candidate: MemoryOffloadCandidate;
}

export interface ConfirmMemoryOffloadInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  candidateId: UUID;
  providerAck?: Mem0ProviderAcknowledgement;
}

export function findMemoryOffloadCandidate(dataset: HubDataset, input: ConfirmMemoryOffloadInput): MemoryOffloadCandidate | undefined {
  return (dataset.memoryOffloadCandidates ?? []).find(
    (item) => item.id === input.candidateId && isResourceInScope(item, input.workspaceId, input.projectId) && (!input.actorId || item.actorId === input.actorId)
  );
}

function importedMemoryValidity(candidate: MemoryOffloadCandidate): MemoryWorldValidity | undefined {
  const metadata = candidate.metadata?.mem0Metadata;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return undefined;
  const temporal = mem0TemporalMetadata(metadata as Record<string, unknown>);
  const validAt = temporal.validAt;
  const validUntil = temporal.invalidAt && (!temporal.validUntil || Date.parse(temporal.invalidAt) < Date.parse(temporal.validUntil))
    ? temporal.invalidAt : temporal.validUntil;
  if (!validAt && !validUntil) return undefined;
  return { ...(validAt ? { validAt } : {}), ...(validUntil ? { validUntil } : {}) };
}

/**
 * Record a provider acknowledgement and validate the candidate content. This transition never
 * accepts hub memory; store wrappers expose a governed reconciliation proposal separately.
 */
export function confirmMemoryOffload(dataset: HubDataset, input: ConfirmMemoryOffloadInput): ConfirmMemoryOffloadResult {
  const candidate = findMemoryOffloadCandidate(dataset, input);
  if (!candidate) throw new Error(`Unknown memory offload candidate in scope: ${input.candidateId}`);
  assertSafeMemoryContent([candidate.namespace, candidate.subject, candidate.content].join("\n"), "Mem0 offload payload");
  const importedExternalMemoryId = candidate.source === "human-import" && typeof candidate.metadata?.externalMemoryId === "string"
    ? candidate.metadata.externalMemoryId
    : undefined;
  const priorAckIds = Array.isArray(candidate.metadata?.externalMemoryIds)
    ? candidate.metadata.externalMemoryIds.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
  const ack = input.providerAck;
  if (!importedExternalMemoryId && priorAckIds.length === 0) {
    if (!ack || ack.status !== "succeeded" || !ack.eventId.trim() || ack.externalMemoryIds.length === 0) {
      throw new Error("Mem0 provider acknowledgement with an external memory id is required before confirming this offload candidate.");
    }
    const externalMemoryIds = [...new Set(ack.externalMemoryIds.map((id) => id.trim()).filter(Boolean))];
    if (externalMemoryIds.length === 0) {
      throw new Error("Mem0 provider acknowledgement did not contain a usable external memory id.");
    }
    candidate.metadata = {
      ...(candidate.metadata ?? {}),
      providerAckStatus: "succeeded",
      providerEventId: ack.eventId,
      providerStatus: ack.providerStatus,
      providerAckAttempts: ack.attempts,
      externalMemoryId: externalMemoryIds[0],
      externalMemoryIds
    };
  }
  const memory = createMemoryRecord({
    workspaceId: candidate.workspaceId,
    projectId: candidate.projectId,
    namespace: candidate.namespace,
    subject: candidate.subject,
    content: candidate.content,
    source: "integration",
    confidence: candidate.confidence,
    ...importedMemoryValidity(candidate)
  });
  candidate.status = "offloaded";
  return { memory, candidate };
}

export function buildMemoryReconciliationProposalFromOffload(
  candidate: MemoryOffloadCandidate
): ReconcileMemoryProposal {
  const confirmationReceiptId = typeof candidate.metadata?.providerConfirmationReceiptId === "string"
    ? candidate.metadata.providerConfirmationReceiptId
    : undefined;
  const validity = importedMemoryValidity(candidate);
  return {
    operation: "ADD",
    candidate: {
      namespace: candidate.namespace,
      subject: candidate.subject,
      content: candidate.content,
      source: "integration",
      confidence: candidate.confidence,
      ...(validity ? { validity } : {}),
      audience: {
        audience: "seat-private",
        seatOwnerId: candidate.ownerId,
        maxAudience: "seat-private"
      }
    },
    priors: [],
    sourceReceiptIds: [...new Set([
      ...candidate.sourceReceiptIds,
      ...(confirmationReceiptId ? [confirmationReceiptId] : [])
    ])],
    rationale: "Accept a provider-acknowledged memory through governed reconciliation."
  };
}
