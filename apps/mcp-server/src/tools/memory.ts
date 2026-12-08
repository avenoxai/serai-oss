import { requestMem0Json } from "../mem0-provider-adapter.js";
import { authenticateMcpRequest } from "../auth.js";
import { nativeMemoryListShape, nativeMemorySearchShape, readNativeMemories } from "../native-memory-read.js";
import { MEM0_WORKSPACE_SECRET_NAME, buildMem0V3EntityFilters, governedMem0SearchFilters, mem0ReadFailure, parseMem0SearchHits, Mem0ProviderError, buildMem0MemorySearchRequest, buildMem0WorkspaceSecretCredentialRef, createReceipt, extractMem0ApiKey, memoryModeUsesMem0, mergeMem0SearchHits, resolveMem0Connection, resolveMem0CredentialOnStore, resolveMemoryProviderContext, setWorkspaceSecretOnStore, sha256 } from "@serai/core";
import type { AgentSurface, HubDataset, Mem0SearchHit } from "@serai/core";
import { z } from "zod";
import {
  agentSurfaceSchema,
  authInputSchema,
  governedInvocationInputSchema,
  invokeGovernedMcpTool,
  jsonResponse,
  registerTool,
} from "../server-context.js";

/** memory domain tools — registerTool() calls extracted verbatim from the pre-split index.ts. */
export function registerMemoryTools(): void {

registerTool(
  "hub_search_memories",
  "Recall native hub records by exact phrase or keywords, optionally within a namespace. Returns live, audience-readable entries. Provider recall and context sources use separate tools.",
  {
    ...nativeMemorySearchShape,
    ...authInputSchema
  }, async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    return jsonResponse(readNativeMemories(handlerContext.store, auth, "search", input));
  }
);

registerTool(
  "hub_list_memories",
  "Enumerate native hub records newest first, optionally within a namespace. Returns live, audience-readable entries. Provider recall and context sources use separate tools.",
  {
    ...nativeMemoryListShape,
    ...authInputSchema
  }, async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    return jsonResponse(readNativeMemories(handlerContext.store, auth, "list", input));
  }
);

async function fetchMem0SearchHits(input: { url: string; body?: Record<string, unknown>; credential: string; timeoutMs?: number }): Promise<Mem0SearchHit[]> {
  return parseMem0SearchHits(await requestMem0Json(
    { method: "POST", url: input.url, body: input.body }, input.credential, input.timeoutMs ?? 1500
  ));
}

const memoryModeSchema = z.enum(["mem0", "wiki", "hybrid"]);
const memoryAudienceSchema = z.object({
  audience: z.enum(["seat-private", "seat-crew", "project-shared", "workspace-shared"]),
  seatOwnerId: z.string().optional(),
  crewId: z.string().optional(),
  maxAudience: z.enum(["seat-private", "seat-crew", "project-shared", "workspace-shared"]).optional()
}).strict();
const memoryCandidateSchema = z.object({
  namespace: z.string().min(1),
  subject: z.string().min(1),
  content: z.string().min(1),
  source: z.enum(["agent", "document", "human", "integration"]),
  confidence: z.number().min(0).max(1),
  aliases: z.array(z.string().min(1)).max(32).optional(),
  stableEntityRef: z.object({ kind: z.string().min(1), id: z.string().min(1) }).strict().optional(),
  validity: z.object({
    validAt: z.string().optional(),
    validUntil: z.string().optional()
  }).strict().optional(),
  audience: memoryAudienceSchema
}).strict();
const memoryPriorSchema = z.object({
  id: z.string().min(1),
  expectedRevision: z.number().int().positive(),
  relation: z.enum(["equivalent", "supersedes", "contradictory", "unrelated", "uncertain"])
}).strict();


registerTool(
  "hub_record_memory",
  "Record a scoped memory candidate and return the receipt shape.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    operation: z.enum(["ADD", "UPDATE", "DELETE", "NOOP"]),
    candidate: memoryCandidateSchema.optional(),
    priors: z.array(memoryPriorSchema).max(32),
    sourceReceiptIds: z.array(z.string().min(1)).min(1).max(32),
    rationale: z.string().min(1).max(2000),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    authenticateMcpRequest(input);
    if (!input.idempotencyKey) throw new Error("hub_record_memory requires idempotencyKey.");
    return invokeGovernedMcpTool(input, "hub.record_memory", {
      operation: input.operation,
      candidate: input.candidate,
      priors: input.priors,
      sourceReceiptIds: input.sourceReceiptIds,
      rationale: input.rationale
    });
  }
);


registerTool(
  "hub_get_memory_provider",
  "Return the active memory provider connection, mem0 agent bootstrap command, owner claim command, and initial offload plan.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    limit: z.number().int().positive().max(50).optional(),
    memoryMode: memoryModeSchema.optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    authenticateMcpRequest(input);
    const memoryProvider = resolveMemoryProviderContext(handlerContext.store.snapshot(), {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      surface: input.surface as AgentSurface,
      limit: input.limit,
      memoryMode: input.memoryMode
    });
    const receipt = handlerContext.store.appendReceipt(createReceipt({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId ?? "agent_unknown",
      toolName: "hub_get_memory_provider",
      riskLevel: "read",
      status: "executed",
      outputHash: sha256(memoryProvider),
      input
    }));

    return jsonResponse({ memoryProvider, receipt });
  }
);


registerTool(
  "hub_search_external_memory",
  // The mem0 plugin's own read tool is named `search_memories` / `mem0.search_memories`. Agents
  // reach for that name, find nothing in the hub catalog, and conclude governed memory search is
  // unavailable (night-0903). Naming the provider tools here makes `hub_find_tools` /
  // `hub_get_tool_schema` rank this verb for those queries without adding a catalog route.
  "Search the connected mem0 account live and return only hits that pass Serai's memory merge safety gate. "
  + "This is the governed replacement for the mem0 provider tools search_memories / mem0.search_memories / get_memories — "
  + "call it instead of the provider tool; do not route mem0 recall through hub_invoke_tool. "
  + 'Results are not persisted as hub memories. Optional filters only narrow the bound tenant; use {"metadata":{"type":"preference"}} for typed recall.',
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string(),
    query: z.string(),
    filters: z.record(z.unknown()).optional().describe('Additional user_id/agent_id/app_id, nested metadata and AND/OR predicates; never overrides bound scope. Example: {"metadata":{"type":"decision"}}.'),
    limit: z.number().int().positive().max(50).optional(),
    memoryMode: memoryModeSchema.optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const workspaceId = input.workspaceId ?? auth.workspaceId;
    const snapshot = handlerContext.store.snapshot();
    if (!memoryModeUsesMem0(input.memoryMode ?? "mem0")) {
      return jsonResponse({ memories: [], diagnostic: { enabled: true, status: "skipped", reason: "memory-mode-wiki" } });
    }
    const connection = resolveMem0Connection(snapshot, workspaceId, input.projectId, input.actorId);
    const credential = await resolveMem0CredentialOnStore(handlerContext.store, {
      workspaceId,
      projectId: input.projectId,
      credentialRef: connection?.credentialRef
    });
    // One opaque `missing-credential` used to cover three very different operator states, so an
    // agent could not tell "mem0 was never connected here" from "the key is not in the vault".
    // Keep `reason` stable for existing callers, add the discriminator plus the exact repair.
    if (!connection) {
      return jsonResponse({
        memories: [],
        diagnostic: {
          enabled: true,
          status: "skipped",
          reason: "missing-credential",
          detail: "no-mem0-connection",
          remediation: "No mem0 memory-provider connection is registered in this workspace/project scope. Run hub_bootstrap_mem0_agent to register one."
        }
      });
    }
    if (!connection.credentialRef) {
      return jsonResponse({
        memories: [],
        diagnostic: {
          enabled: true,
          status: "skipped",
          reason: "missing-credential",
          detail: "connection-has-no-credential-ref",
          remediation: "The mem0 connection carries no credential reference. Re-run hub_bootstrap_mem0_agent with the mem0 API key to store one."
        }
      });
    }
    if (!credential) {
      return jsonResponse({
        memories: [],
        diagnostic: {
          enabled: true,
          status: "skipped",
          reason: "missing-credential",
          detail: "credential-ref-unresolved",
          remediation: `The mem0 credential reference resolved to nothing: it is backed by neither the ${MEM0_WORKSPACE_SECRET_NAME} workspace secret nor a host environment key. Re-run hub_bootstrap_mem0_agent with the API key so the hub owns custody.`
        }
      });
    }
    try {
      const request = buildMem0MemorySearchRequest({
        connection,
        workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        query: input.query,
        limit: input.limit ?? 10,
        filters: governedMem0SearchFilters(buildMem0V3EntityFilters({ connection, workspaceId, actorId: input.actorId }), input.filters)
      });
      const hits = await fetchMem0SearchHits({
        url: request.url,
        body: request.body,
        credential,
        timeoutMs: 1500
      });
      const workingDataset = structuredClone(snapshot) as HubDataset;
      const memories = mergeMem0SearchHits(workingDataset, {
        workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        hits,
        now: new Date().toISOString()
      });
      return jsonResponse({
        memories,
        diagnostic: { enabled: true, status: "executed", requested: Number(request.body?.top_k ?? 0), received: hits.length, merged: memories.length }
      });
    } catch (error) {
      // A search dispatches no write, so its failures are always "not-sent" and the retry policy
      // comes from the error class itself — the same fields the executor stamps on an offload
      // receipt, so the two surfaces cannot disagree about the same classification.
      const failure = mem0ReadFailure(error);
      return jsonResponse({
        memories: [],
        diagnostic: {
          enabled: true,
          status: "degraded",
          reason: failure.reason,
          retryable: failure.retryable,
          doNotRetrySameRoute: failure.doNotRetrySameRoute,
          ...(error instanceof Mem0ProviderError ? { remediation: error.message } : {})
        }
      });
    }
  }
);


registerTool(
  "hub_bootstrap_mem0_agent",
  "Capture a mem0 agent account API key from mem0 init output and store only a hub credential reference. Raw keys must not be returned to agents.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    agentCaller: z.string().optional(),
    mem0Output: z.string().optional(),
    apiKey: z.string().optional(),
    ownerEmail: z.string().optional(),
    mem0UserId: z.string().optional(),
    mem0AgentId: z.string().optional(),
    mem0AppId: z.string().optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const workspaceId = input.workspaceId ?? auth.workspaceId;
    const actorId = input.actorId ?? auth.actorId;
    if (!actorId) throw new Error("actorId is required to bootstrap mem0.");
    const capturedApiKey = input.apiKey ?? (input.mem0Output ? extractMem0ApiKey(input.mem0Output) : undefined);
    const credentialRef = capturedApiKey ? buildMem0WorkspaceSecretCredentialRef() : undefined;
    if (capturedApiKey) {
      setWorkspaceSecretOnStore(handlerContext.store, {
        workspaceId,
        projectId: input.projectId,
        actorId,
        name: "SERAI_MEM0_API_KEY",
        value: capturedApiKey
      });
    }
    const result = handlerContext.store.bootstrapMem0Agent({
      dataset: handlerContext.store.snapshot(),
      workspaceId,
      projectId: input.projectId,
      actorId,
      surface: input.surface as AgentSurface,
      agentCaller: input.agentCaller,
      rawOutput: undefined,
      apiKey: capturedApiKey,
      credentialRef,
      ownerEmail: input.ownerEmail,
      mem0UserId: input.mem0UserId,
      mem0AgentId: input.mem0AgentId,
      mem0AppId: input.mem0AppId
    });

    return jsonResponse(result);
  }
);


registerTool(
  "hub_plan_memory_offload",
  "Tell the agent what current-system memories to gather and safely offload to mem0 before normal work starts.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    limit: z.number().int().positive().max(50).optional(),
    memoryMode: memoryModeSchema.optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    authenticateMcpRequest(input);
    const memoryProvider = resolveMemoryProviderContext(handlerContext.store.snapshot(), {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      surface: input.surface as AgentSurface,
      limit: input.limit,
      memoryMode: input.memoryMode
    });

    return jsonResponse({ offloadPlan: memoryProvider.offloadPlan, policy: memoryProvider.policy });
  }
);


registerTool(
  "hub_record_memory_offload_candidate",
  "Govern, write, await provider acknowledgement, and confirm a safe durable memory in mem0 without exposing its credential.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    namespace: z.string(),
    subject: z.string(),
    content: z.string(),
    confidence: z.number().min(0).max(1).optional(),
    originPath: z.string().optional(),
    sourceReceiptIds: z.array(z.string().min(1)).min(1),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const actorId = input.actorId ?? auth.actorId;
    if (!actorId) throw new Error("actorId is required to offload memory.");
    return invokeGovernedMcpTool({
      ...input,
      workspaceId: input.workspaceId ?? auth.workspaceId,
      actorId
    }, "hub.offload_memory_to_mem0", {
      namespace: input.namespace,
      subject: input.subject,
      content: input.content,
      confidence: input.confidence,
      originPath: input.originPath,
      sourceReceiptIds: input.sourceReceiptIds
    });
  }
);


registerTool(
  "hub_confirm_memory_offload",
  "Confirm provider acknowledgement and return a governed reconciliation proposal. Hub memory is accepted only through hub_record_memory.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    candidateId: z.string(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const actorId = input.actorId ?? auth.actorId;
    if (!actorId) throw new Error("actorId is required to confirm a memory offload candidate.");
    const result = handlerContext.store.confirmMemoryOffload({
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      candidateId: input.candidateId,
      actorId
    });

    return jsonResponse({
      idempotent: result.idempotent,
      memoryId: result.memory?.id,
      candidateStatus: result.candidate.status,
      receiptId: result.receipt?.id,
      reconciliationRequired: true,
      reconciliationProposal: result.reconciliationProposal
    });
  }
);

}
