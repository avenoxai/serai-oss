import type { SupabaseClient } from "@supabase/supabase-js";
import { getRequestDbClient } from "../request-context";
import { resolveWebScope, type ScopeInput } from "../scope-resolver";
import { applyGlobalOrProjectScope, type DaoResult } from "./scope-kit";

export type Result<T> = DaoResult<T>;

export type TrustPresetRow = {
  id: string;
  roleScope: string;
  actorScope: string;
  surface: string;
  toolPattern: string;
  riskLevel: "read" | "write" | "external" | "destructive" | "any";
  decision: "always_allow" | "ask_before" | "never_allow";
  expiresAt: string;
  reason: string;
};

type TrustPresetDbRow = {
  id: string;
  role_scope?: string | null;
  actor_id?: string | null;
  surface?: string | null;
  tool_pattern: string;
  risk?: string | null;
  decision: string;
  expires_at?: string | null;
  reason: string;
  agent_identities?:
    | { display_name?: string | null }
    | Array<{ display_name?: string | null }>;
};

function applyTrustPresetProjectScope<T extends { or(filter: string): T; eq(column: string, value: string): T }>(
  query: T,
  projectId?: string
): T {
  return applyGlobalOrProjectScope(query, projectId, { unscoped: "global-only" });
}

export async function listTrustPresets(input: ScopeInput = {}): Promise<Result<TrustPresetRow[]>> {
  const db = await getRequestDbClient();
  if (db.kind === "demo") return { kind: "demo", reason: db.reason, data: [] };
  const scope = await resolveWebScope(db, input);
  if ("error" in scope) {
    if (scope.error === "Authentication required.") return { kind: "ok", data: [] };
    return { kind: "error", message: scope.error };
  }
  const query = (db.client as SupabaseClient)
    .from("tool_trust_presets")
    .select(
      "id, role_scope, actor_id, surface, tool_pattern, risk, decision, expires_at, reason, agent_identities!actor_id(display_name)"
    )
    .eq("workspace_id", scope.workspaceId);
  const result = await applyTrustPresetProjectScope(query, scope.projectId)
    .order("created_at", { ascending: false, nullsFirst: false })
    .limit(20);

  if (result.error) return { kind: "error", message: result.error.message };
  const rows = ((result.data ?? []) as TrustPresetDbRow[]).map((row) => {
    const actor = Array.isArray(row.agent_identities) ? row.agent_identities[0] : row.agent_identities;
    return {
      id: String(row.id),
      roleScope: row.role_scope ?? "any",
      actorScope: actor?.display_name ?? (row.actor_id ?? "any"),
      surface: row.surface ?? "any",
      toolPattern: row.tool_pattern,
      riskLevel: (row.risk ?? "any") as TrustPresetRow["riskLevel"],
      decision: row.decision as TrustPresetRow["decision"],
      expiresAt: row.expires_at ?? "never",
      reason: row.reason
    };
  });
  return { kind: "ok", data: rows };
}
