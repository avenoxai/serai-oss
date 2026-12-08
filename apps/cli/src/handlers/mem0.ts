import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import {
  assertMemoryMode,
  buildMem0MemorySearchRequest,
  buildMem0WorkspaceSecretCredentialRef,
  detectMem0Signals,
  extractMem0ApiKey,
  Mem0ProviderError,
  mem0ReadFailure,
  memoryModeUsesMem0,
  mergeMem0SearchHits,
  resolveMem0Connection,
  resolveMem0CredentialOnStore,
  resolveMemoryProviderContext,
  setWorkspaceSecretOnStore,
  type HubDataset,
  type HubStore,
  type Mem0ImportRecord,
  type Mem0SearchHit,
  type MemoryMode,
  type UUID
} from "@serai/core";
import { assertSurface, parseCsv } from "../cli-validators.js";
import { gatherMem0Probes } from "../mem0-detect.js";

export interface Mem0CommandInput {
  command: string;
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  memoryModeFromFlag?: (value: unknown) => MemoryMode;
  fetchMem0SearchHits?: (input: {
    url: string;
    body?: Record<string, unknown>;
    credential: string;
    timeoutMs?: number;
  }) => Promise<Mem0SearchHit[]>;
  invokeGovernedCliTool?: (toolName: string, toolInput: Record<string, unknown>) => Promise<unknown>;
}

function memoryModeFor(value: unknown): "mem0" | "wiki" | "hybrid" {
  return assertMemoryMode(value === undefined || value === null || value === "" ? process.env.SERAI_MEMORY_MODE ?? "mem0" : String(value));
}

type ExternalMemoryDiagnostic =
  | { enabled: false; status: "disabled" }
  | { enabled: true; status: "skipped"; reason: "non-boot-purpose" | "memory-mode-wiki" | "missing-actor" | "missing-connection" | "missing-credential" }
  | { enabled: true; status: "executed"; requested: number; received: number; merged: number }
  | { enabled: true; status: "degraded"; reason: string; retryable?: boolean; doNotRetrySameRoute?: boolean; remediation?: string };

const MEM0_SEARCH_PROVIDER_NOTE = "searches the mem0 provider; hub memories are searched by 'hub memory search'";

// Parse a mem0 dump (`mem0 list --json` / `mem0 export`) into import records. Accepts a raw
// array, or an envelope under results/memories/data (mem0 v3 list returns {results}). Keeps only
// objects carrying a string id; the planner validates/maps the rest.
function parseMem0ImportRecords(raw: string): Mem0ImportRecord[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("mem0-import: --recordsFile is not valid JSON.");
  }
  const container = parsed as { results?: unknown; memories?: unknown; data?: unknown };
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(container?.results)
      ? container.results
      : Array.isArray(container?.memories)
        ? container.memories
        : Array.isArray(container?.data)
          ? container.data
          : undefined;
  if (!list) {
    throw new Error("mem0-import: expected a JSON array of memories or an envelope with a results/memories/data array.");
  }
  return list.filter(
    (item): item is Mem0ImportRecord =>
      Boolean(item) && typeof item === "object" && typeof (item as { id?: unknown }).id === "string"
  );
}

export async function handleMem0Command(input: Mem0CommandInput): Promise<unknown> {
  const { command, flags, runtimeStore, workspaceId, projectId, actorId } = input;

  if (command === "mem0-status" || command === "mem0-offload-plan") {
    return {
      memoryProvider: resolveMemoryProviderContext(runtimeStore.snapshot(), {
        workspaceId,
        projectId,
        actorId,
        surface: assertSurface(String(flags.surface)),
        limit: flags.limit !== undefined ? Number(flags.limit) : undefined,
        memoryMode: memoryModeFor(flags.memoryMode)
      })
    };
  }

  if (command === "mem0-bootstrap") {
    const rawOutput = flags.mem0OutputPath
      ? readFileSync(String(flags.mem0OutputPath), "utf8")
      : flags.mem0Output
        ? String(flags.mem0Output)
        : undefined;
    const capturedApiKey = flags.apiKey ? String(flags.apiKey) : rawOutput ? extractMem0ApiKey(rawOutput) : undefined;
    const credentialRef = capturedApiKey ? buildMem0WorkspaceSecretCredentialRef() : undefined;
    if (capturedApiKey) {
      setWorkspaceSecretOnStore(runtimeStore, {
        workspaceId,
        projectId,
        actorId,
        name: "SERAI_MEM0_API_KEY",
        value: capturedApiKey
      });
    }
    return runtimeStore.bootstrapMem0Agent({
      dataset: runtimeStore.snapshot(),
      workspaceId,
      projectId,
      actorId,
      surface: assertSurface(String(flags.surface)),
      agentCaller: flags.agentCaller ? String(flags.agentCaller) : undefined,
      rawOutput: undefined,
      apiKey: capturedApiKey,
      credentialRef,
      ownerEmail: flags.ownerEmail ? String(flags.ownerEmail) : undefined,
      mem0UserId: flags.mem0UserId ? String(flags.mem0UserId) : undefined,
      mem0AgentId: flags.mem0AgentId ? String(flags.mem0AgentId) : undefined,
      mem0AppId: flags.mem0AppId ? String(flags.mem0AppId) : undefined
    });
  }

  if (command === "mem0-offload") {
    if (!input.invokeGovernedCliTool) throw new Error("mem0-offload requires the governed tool executor.");
    const sourceReceiptIds = parseCsv(flags.sourceReceipt);
    const confidence = flags.confidence === undefined ? undefined : Number(flags.confidence);
    return input.invokeGovernedCliTool("hub.offload_memory_to_mem0", {
      namespace: String(flags.namespace),
      subject: flags.subject ? String(flags.subject) : flags.name ? String(flags.name) : "agent offload candidate",
      content: flags.content ? String(flags.content) : "Memory candidate discovered during agent bootstrap scan.",
      ...(confidence !== undefined ? { confidence } : {}),
      ...(flags.originPath ? { originPath: String(flags.originPath) } : {}),
      ...(sourceReceiptIds?.length ? { sourceReceiptIds } : {})
    });
  }

  if (command === "mem0-search") {
    if (!flags.query && !flags.task) throw new Error("mem0-search requires --query or --task.");
    const actor = actorId || undefined;
    if (!actor) throw new Error("mem0-search requires an actor-bound session.");
    const memoryMode = input.memoryModeFromFlag ? input.memoryModeFromFlag(flags.memoryMode) : memoryModeFor(flags.memoryMode);
    if (!memoryModeUsesMem0(memoryMode)) {
      return { note: MEM0_SEARCH_PROVIDER_NOTE, memories: [], diagnostic: { enabled: true, status: "skipped", reason: "memory-mode-wiki" } satisfies ExternalMemoryDiagnostic };
    }
    const snapshot = runtimeStore.snapshot();
    const connection = resolveMem0Connection(snapshot, workspaceId, projectId, actor);
    const credential = await resolveMem0CredentialOnStore(runtimeStore, {
      workspaceId,
      projectId,
      credentialRef: connection?.credentialRef
    });
    if (!connection?.credentialRef || !credential) {
      return { note: MEM0_SEARCH_PROVIDER_NOTE, memories: [], diagnostic: { enabled: true, status: "skipped", reason: "missing-credential" } satisfies ExternalMemoryDiagnostic };
    }
    const query = flags.query ? String(flags.query) : String(flags.task);
    const request = buildMem0MemorySearchRequest({
      connection,
      workspaceId,
      actorId: actor,
      query,
      limit: flags.limit !== undefined ? Math.max(1, Math.min(50, Number(flags.limit))) : undefined
    });
    try {
      if (!input.fetchMem0SearchHits) throw new Error("mem0 search helper unavailable");
      const hits = await input.fetchMem0SearchHits({
        url: request.url,
        body: request.body,
        credential,
        timeoutMs: 1500
      });
      const workingDataset = structuredClone(snapshot) as HubDataset;
      const memories = mergeMem0SearchHits(workingDataset, {
        workspaceId,
        projectId,
        actorId: actor,
        hits,
        now: new Date().toISOString()
      });
      return {
        note: MEM0_SEARCH_PROVIDER_NOTE,
        memories,
        diagnostic: { enabled: true, status: "executed", requested: Number(request.body?.top_k ?? 0), received: hits.length, merged: memories.length } satisfies ExternalMemoryDiagnostic
      };
    } catch (error) {
      if (!input.fetchMem0SearchHits) {
        // A host wiring gap, not a provider outcome: keep it out of the provider classification.
        return {
          note: MEM0_SEARCH_PROVIDER_NOTE,
          memories: [],
          diagnostic: { enabled: true, status: "degraded", reason: "mem0 search helper unavailable" } satisfies ExternalMemoryDiagnostic
        };
      }
      // Same projection as MCP hub_search_external_memory: the typed reason plus the retry policy
      // the error class owns, never provider text. The host transport now throws Mem0ProviderError
      // whose text is a fixed local sentence written for writes, so reusing that text as the reason
      // would turn a plain "timeout" into "…storage is not confirmed" prose on a read.
      const failure = mem0ReadFailure(error);
      return {
        note: MEM0_SEARCH_PROVIDER_NOTE,
        memories: [],
        diagnostic: {
          enabled: true,
          status: "degraded",
          reason: failure.reason,
          retryable: failure.retryable,
          doNotRetrySameRoute: failure.doNotRetrySameRoute,
          ...(error instanceof Mem0ProviderError ? { remediation: error.message } : {})
        } satisfies ExternalMemoryDiagnostic
      };
    }
  }

  // Detect whether the user already has mem0 (env / config / MCP) without exposing any raw
  // key, and recommend the next step (connect existing account, or bootstrap a fresh one).
  // Read-only: gathers redacted probes locally and classifies them with the core detector.
  if (command === "mem0-detect") {
    const home = flags.homeDir ? String(flags.homeDir) : homedir();
    const probes = gatherMem0Probes({ env: process.env, homeDir: home });
    const alreadyConnected = Boolean(
      resolveMemoryProviderContext(runtimeStore.snapshot(), { workspaceId, projectId, actorId }).connection?.credentialRef
    );
    return { detection: detectMem0Signals(probes, { alreadyConnected }) };
  }

  // Stage an existing mem0 account's memories as acknowledged candidates and explicit governed
  // reconciliation proposals. Provider acknowledgement never bypasses hub-memory acceptance.
  // The agent/user dumps their mem0 memories with `mem0 list --json` / `mem0 export` and
  // passes the file here; the hub never touches the raw mem0 key. Dry-run (plan) by default;
  // pass --apply to stage. Idempotent: re-importing an already-staged mem0 id is skipped.
  if (command === "mem0-import") {
    if (!flags.recordsFile) {
      throw new Error("mem0-import requires --recordsFile <path to a `mem0 list --json` / `mem0 export` dump>.");
    }
    return runtimeStore.importMem0Records({
      workspaceId,
      projectId,
      actorId,
      records: parseMem0ImportRecords(readFileSync(String(flags.recordsFile), "utf8")),
      apply: flags.apply === true
    });
  }

  throw new Error(`Unsupported mem0 command: ${command}`);
}
