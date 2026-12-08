import { resolveActorAccess } from "../access.js";
import { assertSafeMemoryContent } from "../memory.js";
import { isTemporallySearchable, LIVE_EXTERNAL_MEMORY_SOURCE_ID_PREFIX } from "../retrieval/records.js";
import { createResourceMarking, isAudienceReadable, resolveResourceViewer } from "../sharing.js";
import { knobNumber } from "../tuning/index.js";
import type { HubDataset, MemoryProviderConnection, MemoryRecord, UUID } from "../types.js";
import { mem0AppId, metadataString, mem0TemporalMetadata } from "./credentials.js";

// class P (protocol invariant) — hub-tuning-v1.md
const apiBaseUrl = "https://api.mem0.ai";

const defaultSearchLimit = knobNumber("mem0.defaultSearchLimit");
const defaultSearchThreshold = knobNumber("mem0.defaultSearchThreshold");
// class P (protocol invariant) — hub-tuning-v1.md
const defaultListPage = 1;
const defaultListPageSize = knobNumber("mem0.defaultListPageSize");

export interface Mem0ProviderRequest {
  method: "GET" | "POST";
  url: string;
  credentialRef?: string;
  body?: Record<string, unknown>;
}

export interface Mem0ProviderAcknowledgement {
  eventId: string;
  status: "succeeded";
  providerStatus: string;
  externalMemoryIds: string[];
  attempts: number;
}

/** Host-owned mem0 network boundary. Core governs the call but never performs provider IO. */
export interface Mem0ProviderAdapter {
  addAndAwaitAcknowledgement(input: {
    request: Mem0ProviderRequest;
    credential: string;
    timeoutMs?: number;
  }): Promise<Mem0ProviderAcknowledgement>;
}

/**
 * Provider-protocol orchestration over host-injected IO. The host still owns fetch, clocks, and
 * delay; this shared adapter only enforces the bounded add -> event acknowledgement contract.
 */
export function createMem0ProviderProtocolAdapter(host: {
  requestJson(request: Mem0ProviderRequest, credential: string, timeoutMs: number): Promise<unknown>;
  now?: () => number;
  delay?: (milliseconds: number) => Promise<void>;
}): Mem0ProviderAdapter {
  const now = host.now ?? Date.now;
  const delay = host.delay ?? ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  return {
    async addAndAwaitAcknowledgement(input) {
      const totalTimeoutMs = Math.max(500, input.timeoutMs ?? 5_000);
      const deadline = now() + totalTimeoutMs;
      const addPayload = await host.requestJson(input.request, input.credential, Math.min(5_000, totalTimeoutMs));
      const eventId = parseMem0AddEventId(addPayload);
      let attempts = 0;
      while (now() < deadline) {
        attempts += 1;
        const remaining = Math.max(1, deadline - now());
        const payload = await host.requestJson(
          buildMem0EventStatusRequest({ eventId }),
          input.credential,
          Math.min(1_500, remaining)
        );
        const event = parseMem0ProviderEvent(payload);
        if (event.state === "failed") {
          throw new Error(`mem0 provider event ${eventId} failed with status ${event.providerStatus}`);
        }
        if (event.state === "succeeded") {
          if (event.externalMemoryIds.length === 0) {
            throw new Error(`mem0 provider event ${eventId} succeeded without an external memory id`);
          }
          return {
            eventId,
            status: "succeeded",
            providerStatus: event.providerStatus,
            externalMemoryIds: event.externalMemoryIds,
            attempts
          };
        }
        const delayMs = Math.min(500, 100 * 2 ** Math.min(attempts - 1, 3), Math.max(0, deadline - now()));
        if (delayMs > 0) await delay(delayMs);
      }
      throw new Error(`mem0 provider acknowledgement timed out after ${attempts} attempts for event ${eventId}`);
    }
  };
}

export type Mem0ProviderEventState = "pending" | "succeeded" | "failed";

export interface ParsedMem0ProviderEvent {
  state: Mem0ProviderEventState;
  providerStatus: string;
  externalMemoryIds: string[];
}

export function parseMem0AddEventId(payload: unknown): string {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Mem0 add response was not an object.");
  }
  const eventId = (payload as Record<string, unknown>).event_id;
  if (typeof eventId !== "string" || !eventId.trim()) {
    throw new Error("Mem0 add response did not contain event_id.");
  }
  return eventId.trim();
}

function eventMemoryIds(payload: Record<string, unknown>): string[] {
  const ids = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value === "string" && value.trim()) ids.add(value.trim());
  };
  add(payload.memory_id);
  if (Array.isArray(payload.memory_ids)) payload.memory_ids.forEach(add);
  const containers = [payload.results, payload.result, payload.memories, payload.data];
  for (const container of containers) {
    const rows = Array.isArray(container) ? container : container && typeof container === "object" ? [container] : [];
    for (const row of rows) {
      if (!row || typeof row !== "object" || Array.isArray(row)) continue;
      const record = row as Record<string, unknown>;
      add(record.memory_id);
      add(record.id);
      if (Array.isArray(record.memory_ids)) record.memory_ids.forEach(add);
    }
  }
  return [...ids];
}

export function parseMem0ProviderEvent(payload: unknown): ParsedMem0ProviderEvent {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Mem0 event response was not an object.");
  }
  const record = payload as Record<string, unknown>;
  const nested = record.event && typeof record.event === "object" && !Array.isArray(record.event)
    ? record.event as Record<string, unknown>
    : undefined;
  const rawStatus = typeof record.status === "string"
    ? record.status
    : typeof nested?.status === "string"
      ? nested.status
      : "UNKNOWN";
  const providerStatus = rawStatus.trim().toUpperCase() || "UNKNOWN";
  const succeeded = new Set(["SUCCEEDED", "SUCCESS", "COMPLETED", "COMPLETE", "PROCESSED"]);
  const failed = new Set(["FAILED", "FAILURE", "ERROR", "CANCELLED", "CANCELED"]);
  const externalMemoryIds = eventMemoryIds(record);
  return {
    state: succeeded.has(providerStatus) ? "succeeded" : failed.has(providerStatus) ? "failed" : "pending",
    providerStatus,
    externalMemoryIds
  };
}

export interface Mem0EntityScope {
  userId: string;
  agentId: string;
  appId: string;
}

export type Mem0V3Filters = Record<string, unknown>;

export function buildMem0EntityScope(input: { connection?: MemoryProviderConnection; workspaceId: UUID; actorId: UUID }): Mem0EntityScope {
  return {
    userId: metadataString(input.connection?.metadata, "mem0UserId", "user_id") ?? input.connection?.ownerId ?? input.workspaceId,
    agentId: metadataString(input.connection?.metadata, "mem0AgentId", "agent_id") ?? input.actorId,
    appId: metadataString(input.connection?.metadata, "mem0AppId", "app_id") ?? mem0AppId
  };
}

// V3 search/list takes entity ids inside `filters`. Keep the provider fetch
// actor-scoped; Serai-specific workspace/project narrowing is enforced after
// fetch by hitMatchesRequestedScope.
// Diagnostics/import callers can still pass explicit filters for narrower probes.
export function buildMem0V3EntityFilters(input: { connection?: MemoryProviderConnection; workspaceId: UUID; projectId?: UUID; actorId: UUID }): Mem0V3Filters {
  const scope = buildMem0EntityScope(input);
  return { user_id: scope.userId, agent_id: scope.agentId, app_id: scope.appId };
}

export function buildMem0MemoryWriteRequest(input: {
  connection?: MemoryProviderConnection;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  namespace: string;
  subject: string;
  content: string;
  confidence: number;
  originPath?: string;
}): Mem0ProviderRequest {
  const scope = buildMem0EntityScope(input);
  return {
    method: "POST",
    url: `${apiBaseUrl}/v3/memories/add/`,
    credentialRef: input.connection?.credentialRef,
    body: {
      messages: [{ role: "user", content: input.content }],
      user_id: scope.userId,
      agent_id: scope.agentId,
      app_id: scope.appId,
      metadata: {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        namespace: input.namespace,
        subject: input.subject,
        confidence: input.confidence,
        originPath: input.originPath,
        source: "serai",
        providerApiVersion: "v3"
      }
    }
  };
}

/**
 * P5.R1 — the mem0 semantic-recall request builder (the blessed delegated-intelligence
 * exception). A PURE value producer mirroring {@link buildMem0MemoryWriteRequest}: it emits
 * the search request descriptor only. The host (mcp-server) executes the fetch with the
 * vault-resolved key and merges mem0's ranked hits with the local lexical pass — core never
 * calls the network and never runs an LLM itself.
 */
export function buildMem0MemorySearchRequest(input: {
  connection?: MemoryProviderConnection;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  query: string;
  limit?: number;
  filters?: Mem0V3Filters;
  threshold?: number;
  rerank?: boolean;
}): Mem0ProviderRequest {
  return {
    method: "POST",
    url: `${apiBaseUrl}/v3/memories/search/`,
    credentialRef: input.connection?.credentialRef,
    body: {
      query: input.query,
      filters: input.filters ?? buildMem0V3EntityFilters(input),
      top_k: input.limit !== undefined && Number.isFinite(input.limit) ? Math.max(1, Math.floor(input.limit)) : defaultSearchLimit,
      threshold: input.threshold ?? defaultSearchThreshold,
      rerank: input.rerank ?? false
    }
  };
}

export function buildMem0MemoryListRequest(input: {
  connection?: MemoryProviderConnection;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  page?: number;
  pageSize?: number;
  filters?: Mem0V3Filters;
}): Mem0ProviderRequest {
  const params = new URLSearchParams({
    page: String(input.page ?? defaultListPage),
    page_size: String(input.pageSize ?? defaultListPageSize)
  });
  return {
    method: "POST",
    url: `${apiBaseUrl}/v3/memories/?${params.toString()}`,
    credentialRef: input.connection?.credentialRef,
    body: {
      filters: input.filters ?? buildMem0V3EntityFilters(input)
    }
  };
}

export function buildMem0EventStatusRequest(input: { connection?: MemoryProviderConnection; eventId: string }): Mem0ProviderRequest {
  return {
    method: "GET",
    url: `${apiBaseUrl}/v1/event/${encodeURIComponent(input.eventId)}/`,
    credentialRef: input.connection?.credentialRef
  };
}

export interface Mem0SearchHit {
  id: string;
  memory?: string;
  text?: string;
  score?: number;
  metadata?: Record<string, unknown>;
}

function hitMatchesRequestedScope(hit: Mem0SearchHit, input: { workspaceId: UUID; projectId?: UUID; actorId: UUID }): boolean {
  const metadata = hit.metadata;
  const workspaceId = metadataString(metadata, "workspaceId", "workspace_id");
  if (!workspaceId || workspaceId !== input.workspaceId) return false;

  const projectId = metadataString(metadata, "projectId", "project_id");
  if (projectId && (!input.projectId || projectId !== input.projectId)) return false;

  const actorId = metadataString(metadata, "actorId", "actor_id");
  if (actorId !== input.actorId) return false;

  return true;
}

function clampConfidence(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

/**
 * P5.R1 — merge mem0's ranked semantic hits into the dataset so retrieval surfaces
 * conceptually-related memories a lexical match misses. PURE over the dataset (the host runs the
 * fetch and hands the hits in): each hit becomes a MemoryRecord id-prefixed `retr_mem0_<id>` for
 * natural dedup, deduped again by (namespace, subject, content) against visible local memories,
 * and skipped if its content fails the safe-content guard (no secret-shaped recall is injected).
 * Each merged record is bound seat-private to the recalling actor's owner so a one-actor recall
 * never widens into a workspace/project-shared memory the next agent in the workspace surfaces.
 * Returns the records it added. mem0 is the single blessed delegated-intelligence exception.
 */
export function mergeMem0SearchHits(
  dataset: HubDataset,
  input: { workspaceId: UUID; projectId?: UUID; actorId: UUID; hits: Mem0SearchHit[]; now: string }
): MemoryRecord[] {
  const added: MemoryRecord[] = [];
  // mem0 recall is fetched per recalling actor; scope each merged memory seat-private to that
  // actor's seat owner so it never leaks to other actors in the same workspace/project.
  const seatOwnerId = resolveActorAccess(dataset, input.workspaceId, input.actorId).userId;
  const viewer = resolveResourceViewer(dataset, input.workspaceId, input.actorId, { projectId: input.projectId });
  const now = new Date(input.now);
  const visibleLocalDuplicate = (memory: MemoryRecord): boolean =>
    memory.workspaceId === input.workspaceId &&
    (memory.scope === "global" || Boolean(input.projectId && memory.projectId === input.projectId)) &&
    isTemporallySearchable(memory, now) &&
    isAudienceReadable({ dataset, viewer, resource: memory, resourceKind: "memory", resourceId: memory.id, now });
  for (const hit of input.hits) {
    if (!hitMatchesRequestedScope(hit, input)) continue;
    const id = `${LIVE_EXTERNAL_MEMORY_SOURCE_ID_PREFIX}${hit.id}`;
    if ((dataset.memories ?? []).some((memory) => memory.id === id)) continue; // natural dedup by id
    const content = (hit.memory ?? hit.text ?? "").toString();
    if (!content.trim()) continue;
    const namespace = typeof hit.metadata?.namespace === "string" ? hit.metadata.namespace : "mem0.recall";
    const subject = typeof hit.metadata?.subject === "string" ? hit.metadata.subject : content.slice(0, 80);
    // An unreadable or stale local row cannot satisfy recall for this viewer, so it must not hide
    // an otherwise valid provider hit with the same (namespace, subject, content).
    if ((dataset.memories ?? []).some((memory) => visibleLocalDuplicate(memory) && memory.namespace === namespace && memory.subject === subject && memory.content === content)) continue;
    // Never inject secret-shaped recall into the agent-visible bundle.
    try {
      assertSafeMemoryContent([namespace, subject, content].join("\n"), "mem0 recall hit");
    } catch {
      continue;
    }
    const record: MemoryRecord = {
      id,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      scope: input.projectId ? "project" : "global",
      namespace,
      subject,
      content,
      source: "integration",
      confidence: typeof hit.score === "number" ? clampConfidence(hit.score, 0.5) : 0.5,
      ...mem0TemporalMetadata(hit.metadata),
      createdAt: input.now
    };
    if (!isTemporallySearchable(record, now)) continue;
    dataset.memories.push(record);
    // Bind the recalled memory seat-private to the recalling actor's owner. Without this the
    // synthetic marking (resolveResourceMarking) defaults to the scope-derived shared audience,
    // leaking one actor's recall to every actor in the workspace/project.
    dataset.resourceMarkings.push(
      createResourceMarking({
        workspaceId: input.workspaceId,
        resourceKind: "memory",
        resourceId: id,
        audience: "seat-private",
        seatOwnerId,
        projectId: input.projectId,
        createdBy: seatOwnerId,
        now: input.now
      })
    );
    added.push(record);
  }
  return added;
}

export function buildMem0AddCommand(content: string): string {
  return `mem0 add ${JSON.stringify(content)}`;
}
