import type { ResourceViewer } from "../sharing.js";
import type { SharePermission, UUID } from "../types.js";

export interface HybridRetrievalSqlRow {
  id: UUID;
  source_id?: UUID;
  source_kind?: string;
  title?: string;
  content?: string;
  scope_path?: string;
  semantic_path?: string;
  source_metadata?: Record<string, unknown>;
  exact_score?: number | string;
  lexical_rrf?: number | string;
  semantic_rrf?: number | string;
  lexical_score?: number | string;
  semantic_score?: number | string;
  source_weight?: number | string;
  has_exact_anchor?: boolean;
  fused_relevance?: number | string;
  pure_semantic_escape?: boolean;
}

// Viewer parameters passed to hybrid_retrieve_embeddings so the RPC — which runs over the
// service-role (BYPASSRLS) connection with no auth.uid() — can enforce the per-viewer ACL
// itself as a backstop (see can_read_resource_as_viewer in
// 20260531000400_hybrid_retrieval_viewer_acl.sql). The TypeScript post-filter
// (retrieveForContextFromSqlRows / searchDocumentsFromSemanticHits) stays the PRIMARY gate;
// these args are defense-in-depth, never the only enforcement.
export interface HybridRetrievalViewerArgs {
  arg_viewer_owner_id: UUID | null;
  arg_viewer_project_id: UUID | null;
  arg_viewer_privileged: boolean;
  arg_viewer_crew_ids: UUID[];
  arg_viewer_required_permission: SharePermission;
}

// Map a resolved viewer to the RPC's viewer args. `privileged` replicates
// visibility.ts `viewerIsPrivileged` exactly; retrieval always reads at `read` permission.
export function buildHybridRetrievalViewerArgs(viewer: ResourceViewer): HybridRetrievalViewerArgs {
  return {
    arg_viewer_owner_id: viewer.ownerId ?? null,
    arg_viewer_project_id: viewer.projectId ?? null,
    arg_viewer_privileged: viewer.role === "owner" || viewer.role === "admin" || viewer.adminOptIn === true,
    arg_viewer_crew_ids: viewer.crewIds ?? [],
    arg_viewer_required_permission: "read"
  };
}
