import type { SupabaseClient } from "@supabase/supabase-js";
import { getRequestDbClient } from "../request-context";
import { resolveWebScope, type ScopeInput } from "../scope-resolver";
import { logServerError } from "../server-log";
import { ageMinutesFloor as ageMin, applyGlobalOrProjectScope, type DaoResult } from "./scope-kit";

export type Result<T> = DaoResult<T, { status?: number; errorOrigin?: "backend" | "intentional" }>;

export type MemoryDashboardConnection = {
  id: string;
  provider: string;
  status: string;
  agentDisplayName: string;
  agentCaller: string;
  keyPreview: string;
  credentialRef: string;
  claimCommand: string;
  bootstrapCommand: string;
  providerConnectionRef: string;
  updatedMinAgo: number;
} | null;

export type MemoryDashboardCandidate = {
  id: string;
  namespace: string;
  subject: string;
  content: string;
  status: string;
  confidence: number;
  originPath: string;
};

export type MemoryDashboardStat = {
  label: string;
  value: string;
  detail: string;
};

export type MemoryDashboard = {
  source: "demo" | "supabase";
  workspaceId: string;
  connection: MemoryDashboardConnection;
  candidates: MemoryDashboardCandidate[];
  stats: MemoryDashboardStat[];
  totalMemories: number;
  offloadPolicy: string[];
};

const OFFLOAD_POLICY = [
  "mem0 API keys are stored as encrypted hub workspace secrets (legacy connections read the key from the host environment); connection records keep only a vault:// reference and a redacted preview.",
  "Each offload candidate is receipt-backed before it can be promoted to mem0.",
  "Owners can claim the underlying mem0 account at any time without losing memories.",
  "Memory scope is workspace + project + actor; cross-scope reads require explicit grant."
];

// True on every path: with or without a connection, hub-custody or legacy host-env key. The
// connection row is constrained to a vault:// reference plus a redacted preview.
const CUSTODY_STAT = { label: "Custody", value: "By reference", detail: "Connection records never hold raw keys" };

function emptyDashboard(workspaceId: string, source: "demo" | "supabase"): MemoryDashboard {
  return {
    source,
    workspaceId,
    connection: null,
    candidates: [],
    stats: [
      { label: "Memories", value: "0", detail: "Workspace total" },
      { label: "Offloaded", value: "0", detail: "Promoted from candidates" },
      { label: "Candidates", value: "0", detail: "Awaiting promotion" },
      { ...CUSTODY_STAT }
    ],
    totalMemories: 0,
    offloadPolicy: OFFLOAD_POLICY
  };
}

type MemoryProviderConnectionRow = {
  id: string;
  provider: string;
  status: string;
  agent_caller: string;
  credential_ref?: string | null;
  key_preview?: string | null;
  last_synced_at?: string | null;
  claim_command: string;
  metadata?: Record<string, unknown> | null;
  agent_identities?:
    | { display_name?: string | null; surface?: string | null }
    | Array<{ display_name?: string | null; surface?: string | null }>;
};

type MemoryOffloadCandidateRow = {
  id: string;
  namespace: string;
  subject: string;
  content: string;
  status: string;
  confidence: number | string;
  origin_path?: string | null;
};

type QueryOutcome<T> = { data: T; error: null } | { data: null; error: { cause: unknown } };

// The dashboards/memory route echoes an unclassified DAO error message to the viewer unless it
// happens to contain SQL vocabulary (dashboardResultJson), so a raw PostgREST or network string
// must never become that message. The failed query is logged server-side through the redacting
// logger; the result carries one curated sentence and is classified as a backend fault, which the
// route answers as a 500 with its own fixed copy.
const MEMORY_DASHBOARD_LOAD_ERROR = "Could not load the memory dashboard.";

function queryFailure(error: unknown): QueryOutcome<never> {
  return { data: null, error: { cause: error } };
}

function memoryDashboardFailure(query: string, error: unknown): Result<MemoryDashboard> {
  logServerError(`[memory.dashboard] ${query} query failed`, error);
  return { kind: "error", message: MEMORY_DASHBOARD_LOAD_ERROR, status: 503, errorOrigin: "backend" };
}

function applyMemoryProjectScope<T extends { or(filter: string): T; eq(column: string, value: string): T }>(
  query: T,
  projectId?: string
): T {
  return applyGlobalOrProjectScope(query, projectId, { unscoped: "global-only" });
}

async function fetchConnection(
  client: SupabaseClient,
  workspaceId: string,
  projectId?: string
): Promise<QueryOutcome<MemoryDashboardConnection>> {
  const query = client
    .from("memory_provider_connections")
    .select(
      "id, provider, status, agent_caller, credential_ref, key_preview, last_synced_at, claim_command, metadata, agent_identities(display_name, surface)"
    )
    .eq("workspace_id", workspaceId);
  const result = await applyMemoryProjectScope(query, projectId)
    .order("updated_at", { ascending: false, nullsFirst: false })
    .limit(1)
    .maybeSingle();

  if (result.error) return queryFailure(result.error);
  if (!result.data) return { data: null, error: null };
  const row = result.data as MemoryProviderConnectionRow;
  const agent = Array.isArray(row.agent_identities) ? row.agent_identities[0] : row.agent_identities;
  const meta = row.metadata && typeof row.metadata === "object" ? row.metadata : {};
  return { data: {
    id: String(row.id),
    provider: String(row.provider),
    status: String(row.status),
    agentDisplayName: agent?.display_name ?? row.agent_caller,
    agentCaller: row.agent_caller,
    keyPreview: row.key_preview ?? "•••• stored in vault",
    credentialRef: row.credential_ref ?? "(no credential ref recorded)",
    claimCommand: row.claim_command,
    bootstrapCommand: typeof (meta as Record<string, string>).bootstrap_command === "string"
      ? String((meta as Record<string, string>).bootstrap_command)
      : `mem0 init --agent ${row.agent_caller}`,
    providerConnectionRef: typeof (meta as Record<string, string>).provider_ref === "string"
      ? String((meta as Record<string, string>).provider_ref)
      : `mem0://accounts/${row.id}`,
    updatedMinAgo: ageMin(row.last_synced_at ?? null)
  }, error: null };
}

async function fetchCandidates(
  client: SupabaseClient,
  workspaceId: string,
  projectId?: string
): Promise<QueryOutcome<MemoryDashboardCandidate[]>> {
  const query = client
    .from("memory_offload_candidates")
    .select("id, namespace, subject, content, status, confidence, origin_path")
    .eq("workspace_id", workspaceId);
  const result = await applyMemoryProjectScope(query, projectId)
    .order("created_at", { ascending: false, nullsFirst: false })
    .limit(8);
  if (result.error) return queryFailure(result.error);
  return { data: ((result.data ?? []) as MemoryOffloadCandidateRow[]).map((row) => ({
    id: String(row.id),
    namespace: String(row.namespace),
    subject: String(row.subject),
    content: String(row.content),
    status: String(row.status),
    confidence: Number(row.confidence ?? 0.8),
    originPath: row.origin_path ?? "(no origin recorded)"
  })), error: null };
}

async function fetchCounts(client: SupabaseClient, workspaceId: string, projectId?: string) {
  const memoryCountQuery = client.from("memories")
    .select("id", { count: "exact", head: true })
    .eq("workspace_id", workspaceId);
  const offloadedCountQuery = client
    .from("memory_offload_candidates")
    .select("id", { count: "exact", head: true })
    .eq("workspace_id", workspaceId)
    .eq("status", "promoted");
  const candidateCountQuery = client
    .from("memory_offload_candidates")
    .select("id", { count: "exact", head: true })
    .eq("workspace_id", workspaceId)
    .eq("status", "candidate");
  const [memTotal, offloaded, candidates] = await Promise.all([
    applyMemoryProjectScope(memoryCountQuery, projectId),
    applyMemoryProjectScope(offloadedCountQuery, projectId),
    applyMemoryProjectScope(candidateCountQuery, projectId)
  ]);
  const error = memTotal.error ?? offloaded.error ?? candidates.error;
  if (error) return queryFailure(error);
  return { data: {
    memories: memTotal.count ?? 0,
    offloaded: offloaded.count ?? 0,
    candidates: candidates.count ?? 0
  }, error: null };
}

export async function getMemoryDashboard(input: ScopeInput = {}): Promise<Result<MemoryDashboard>> {
  const db = await getRequestDbClient();
  if (db.kind === "demo") {
    return {
      kind: "demo",
      reason: db.reason,
      data: emptyDashboard(input.workspaceId ?? "ws_demo", "demo")
    };
  }
  const scope = await resolveWebScope(db, input);
  if ("error" in scope) {
    if (scope.error === "Authentication required.") {
      return { kind: "ok", data: emptyDashboard("", "supabase") };
    }
    return { kind: "error", message: scope.error };
  }

  const [connection, candidates, counts] = await Promise.all([
    fetchConnection(db.client, scope.workspaceId, scope.projectId),
    fetchCandidates(db.client, scope.workspaceId, scope.projectId),
    fetchCounts(db.client, scope.workspaceId, scope.projectId)
  ]);

  if (connection.error !== null) return memoryDashboardFailure("connection", connection.error.cause);
  if (candidates.error !== null) return memoryDashboardFailure("candidates", candidates.error.cause);
  if (counts.error !== null) return memoryDashboardFailure("counts", counts.error.cause);

  return {
    kind: "ok",
    data: {
      source: "supabase",
      workspaceId: scope.workspaceId,
      connection: connection.data,
      candidates: candidates.data,
      stats: [
        { label: "Memories", value: String(counts.data.memories), detail: "Workspace total" },
        { label: "Offloaded", value: String(counts.data.offloaded), detail: "Promoted from candidates" },
        { label: "Candidates", value: String(counts.data.candidates), detail: "Awaiting promotion" },
        { ...CUSTODY_STAT }
      ],
      totalMemories: counts.data.memories,
      offloadPolicy: OFFLOAD_POLICY
    }
  };
}
