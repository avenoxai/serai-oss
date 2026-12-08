import { actorSupportsSurface } from "../agent-enrollment.js";
import { isRetiredActor } from "../actors.js";
import type { AgentSurface, HubDataset, IntegrationConnection, McpConnection, ResourceScope, ScopedResource, ToolCatalogEntry } from "../types.js";

/**
 * Thrown when a scope resolves to a workspace that is not present in the active
 * dataset (e.g. the fail-closed empty runtime store, dogfood-recon R3). Carries
 * the available workspace ids so the CLI/MCP boundary can degrade into a
 * structured `unknown_workspace` response instead of leaking a raw stack trace
 * (P0.R2). The message is preserved verbatim so existing `/Unknown workspace/`
 * assertions keep matching.
 */
export class UnknownWorkspaceError extends Error {
  readonly workspaceId: string;
  readonly availableWorkspaces: string[];
  constructor(workspaceId: string, availableWorkspaces: string[]) {
    super(`Unknown workspace: ${workspaceId}`);
    this.name = "UnknownWorkspaceError";
    this.workspaceId = workspaceId;
    this.availableWorkspaces = availableWorkspaces;
  }
}

/**
 * Resolve the single actor bound to a surface within a scope. Mirrors the
 * single-match fallback inside {@link buildContextBundle}: exactly one actor for
 * the surface → bind it; zero or many → a structured `unbound` result the caller
 * surfaces instead of mis-attributing the session (P0.R1). Pure read — the hub
 * never invents or *chooses* an identity beyond a deterministic 1:1 surface match.
 */
export type ActorSurfaceResolution =
  | { actorId: string }
  | { unbound: true; reason: "no-actor" | "ambiguous"; surface: AgentSurface; candidates: string[] };

export function resolveActorForSurface(
  dataset: HubDataset,
  input: { workspaceId: string; projectId?: string; surface: AgentSurface }
): ActorSurfaceResolution {
  const surfaceActors = dataset.actors.filter(
    (item) =>
      item.workspaceId === input.workspaceId &&
      // Match the actor's FULL registered surface set, not just the scalar primary, so a
      // multi-surface agent (codex-primary, also wired for claude-code/hermes) resolves under
      // any of its surfaces instead of looking like "no actor" (dogfood F1a).
      actorSupportsSurface(item, input.surface) &&
      // Retired identities stay addressable by explicit id (audit hydration), but
      // must not join implicit surface selection — a junk retired cli identity
      // would otherwise make the surface ambiguous and resolve NO actor.
      !isRetiredActor(item) &&
      (input.projectId ? !item.projectId || item.projectId === input.projectId : !item.projectId)
  );
  if (surfaceActors.length === 1) {
    return { actorId: surfaceActors[0]!.id };
  }
  return {
    unbound: true,
    reason: surfaceActors.length === 0 ? "no-actor" : "ambiguous",
    surface: input.surface,
    candidates: surfaceActors.map((item) => item.id)
  };
}

export function isResourceInScope(resource: ScopedResource, workspaceId: string, projectId?: string): boolean {
  if (resource.workspaceId !== workspaceId) return false;
  if (resource.scope === "global") return true;
  return Boolean(projectId && resource.projectId === projectId);
}

/**
 * The project a tool row belongs to, read the way `isResourceInScope` reads any scoped row: the
 * `scope` field decides, and a global row has no project. The database refuses a global row that
 * carries a project id; a JSONL or in-memory snapshot can still hold one, and its stray id must
 * not let a tool every project can see resolve one project's connection.
 */
function toolRowProjectId(tool: Pick<ToolCatalogEntry, "scope" | "projectId">): string | undefined {
  return tool.scope === "global" ? undefined : tool.projectId;
}

/**
 * The one resolver for "which integration connection does this tool run through". Readiness
 * (`resolveToolBindingReadiness`) and the Composio executor both call it, so a tool can never
 * execute through a connection that readiness reports as "not registered".
 *
 * The integration must match the tool's `integrationConnectionId` AND be in scope for the tool
 * row itself: same workspace, and either global or scoped to the tool's own project. A global
 * tool therefore never resolves a project-scoped connection, and a project tool never resolves
 * another project's connection.
 *
 * When `invocation` is given (the executor), the integration must ALSO be in scope for the
 * invocation — the stricter reading when the tool row's project and the calling project differ.
 * A caller in project P cannot reach a connection scoped to project Q through any tool row, and a
 * workspace-level caller (no project) reaches only global connections.
 *
 * An unbound tool resolves nothing: the id comparison is never allowed to match on two missing ids.
 */
export function resolveToolIntegrationConnection(
  dataset: Pick<HubDataset, "integrations">,
  tool: Pick<ToolCatalogEntry, "integrationConnectionId" | "workspaceId" | "scope" | "projectId">,
  invocation?: { workspaceId: string; projectId?: string }
): IntegrationConnection | undefined {
  const integrationConnectionId = tool.integrationConnectionId;
  if (!integrationConnectionId) return undefined;
  const toolProjectId = toolRowProjectId(tool);
  return dataset.integrations.find(
    (item) =>
      item.id === integrationConnectionId &&
      isResourceInScope(item, tool.workspaceId, toolProjectId) &&
      (!invocation || isResourceInScope(item, invocation.workspaceId, invocation.projectId))
  );
}

/**
 * The MCP twin of {@link resolveToolIntegrationConnection}: the one resolver for "which MCP
 * connection does this tool run through". Readiness (`resolveToolBindingReadiness`) and the local
 * MCP executor both call it, so a tool can never execute through a connection that readiness
 * reports as "not registered".
 *
 * Same rule: the connection must match the tool's `connectionId` AND be in scope for the tool row
 * itself (same workspace, and global or scoped to the tool's own project). With `invocation` (the
 * executor) it must ALSO be in scope for the invocation, so a caller in project P cannot reach a
 * connection scoped to project Q through any tool row, and a workspace-level caller (no project)
 * reaches only global connections. The id comparison never matches on two missing ids.
 */
export function resolveToolMcpConnection(
  dataset: Pick<HubDataset, "mcpConnections">,
  tool: Pick<ToolCatalogEntry, "connectionId" | "workspaceId" | "scope" | "projectId">,
  invocation?: { workspaceId: string; projectId?: string }
): McpConnection | undefined {
  const connectionId = tool.connectionId;
  if (!connectionId) return undefined;
  const toolProjectId = toolRowProjectId(tool);
  return dataset.mcpConnections.find(
    (item) =>
      item.id === connectionId &&
      isResourceInScope(item, tool.workspaceId, toolProjectId) &&
      (!invocation || isResourceInScope(item, invocation.workspaceId, invocation.projectId))
  );
}

/**
 * T3-12: read-vs-write scope semantics, named so call sites say which one they mean.
 *
 * A recurring bug class used the read predicate ("a global resource is visible from any
 * project") to authorize writes, letting a project-scoped caller mutate workspace-global
 * state. These helpers split the two intents:
 *
 * - {@link resourceVisibleInScope} — READ: global resources are visible from any project
 *   in the workspace; project resources only from their own project. Identical to
 *   {@link isResourceInScope}, exported under the intent-revealing name.
 * - {@link resourceMutableInExactScope} — WRITE: the mutation scope must match the
 *   resource scope exactly. A global resource is mutable only by a workspace-scoped
 *   (no-project) caller; a project resource only by a caller in that same project.
 * - {@link resourceExecutableInExactScope} — EXECUTE/CONSUME (approvals, decrypts,
 *   schedule fires): same exactness as mutation. Kept as a distinct export so execute
 *   semantics can diverge from mutation later without another call-site sweep.
 */
export function resourceVisibleInScope(resource: ScopedResource, workspaceId: string, projectId?: string): boolean {
  return isResourceInScope(resource, workspaceId, projectId);
}

export function resourceMutableInExactScope(resource: ScopedResource, workspaceId: string, projectId?: string): boolean {
  if (resource.workspaceId !== workspaceId) return false;
  if (resource.scope === "global") return !projectId;
  return Boolean(projectId && resource.projectId === projectId);
}

export function resourceExecutableInExactScope(resource: ScopedResource, workspaceId: string, projectId?: string): boolean {
  return resourceMutableInExactScope(resource, workspaceId, projectId);
}

/**
 * Project a workspace-wide dataset down to a single project's view for durable
 * local mirroring: keep every workspace-global row plus every row scoped to
 * `projectId`, and drop foreign-project rows so Project B's project-scoped state
 * never lands on Project A's disk (local-first hook sync ADR §6.2 — the disk
 * isolation requirement).
 *
 * This is a DISK-HYGIENE projection, not a bundle-correctness one:
 * {@link buildContextBundle} already scope-filters every facet it reads, so a
 * bundle built over the projected dataset is identical by construction to one
 * built over the full workspace dataset. The projection exists only so the
 * persisted snapshot carries no foreign-project content.
 *
 * The filter is generic over the dataset's collections and reuses the canonical
 * scope semantics, so it cannot drift as facets are added — every
 * {@link ScopedResource} row is covered automatically. A row is kept when it has
 * no workspace dimension (workspace-agnostic infra), is workspace-global
 * (`scope === "global"` or carries no `projectId`), or is bound to `projectId`.
 * Workspace tuning overrides are workspace-wide even when their proposal records a
 * projectId. Anything bound to a different workspace or a different project is dropped.
 */
export function projectScopedDatasetView(dataset: HubDataset, workspaceId: string, projectId?: string): HubDataset {
  const projected: Record<string, unknown> = {};
  for (const [collection, rows] of Object.entries(dataset)) {
    projected[collection] = Array.isArray(rows)
      ? rows.filter((row) => rowVisibleInProjectScope(row, workspaceId, projectId, collection))
      : rows;
  }
  return projected as unknown as HubDataset;
}

// Audience ACL rows are keyed by resource, not by where the resource lives: a GLOBAL resource
// promoted to project-shared for P1 carries a marking with projectId = P1. Filtering these rows by
// project dropped that marking from P2's projection while the global resource stayed, and the
// resource then resolved to its wider legacy audience in P2 (PRLAND-0923-F10 round 2, F5). They
// are small and carry no content, so the projection keeps every one of the workspace's rows.
const WORKSPACE_WIDE_ACL_COLLECTIONS = new Set([
  "resourceMarkings",
  "resourceShareGrants",
  "resourceCrews",
  "resourceCrewMembers"
]);

function rowVisibleInProjectScope(row: unknown, workspaceId: string, projectId: string | undefined, collection: string): boolean {
  if (!row || typeof row !== "object") return true;
  const scoped = row as { workspaceId?: string; scope?: ResourceScope; projectId?: string };
  // Rows with no workspace dimension are workspace-agnostic infra (catalog rows
  // keyed by id, etc.); keep them untouched.
  if (scoped.workspaceId !== undefined && scoped.workspaceId !== workspaceId) return false;
  if (WORKSPACE_WIDE_ACL_COLLECTIONS.has(collection)) return true;
  // Overrides apply workspace-wide; projectId records proposal provenance, not scope.
  if (collection === "workspaceTuningOverrides") return true;
  if (collection === "projects" && projectId) {
    const project = row as { id?: string };
    return project.id === projectId;
  }
  // Canonical ScopedResource rows: defer to the read predicate.
  if (typeof scoped.scope === "string") return isResourceInScope(scoped as ScopedResource, workspaceId, projectId);
  // Looser rows carrying a projectId without a `scope` discriminator
  // (receipts/approvals): a workspace-global row (no projectId) is visible from
  // any project; a project-scoped row only from its own project.
  if (scoped.projectId !== undefined) return scoped.projectId === projectId;
  return true;
}
