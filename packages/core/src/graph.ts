import { canReadResource, findEffectiveResourceMarking, type ResourceViewer } from "./sharing.js";
import { isTrustedExecutionReceipt } from "./receipt.js";
import type { HubDataset, ShareableResourceKind, UUID } from "./types.js";

// ---------------------------------------------------------------------------
// Derived capability graph (Logic Graph PRD, Batch 9 — LG1 "derived-first").
//
// buildGraphProjection is a PURE projection of already-governed rows in a
// HubDataset snapshot into nodes + edges, scoped to one workspace/project. The
// hub's enforced state IS what the human sees — there is no authored layout and
// no execution here (LG2). The web DAO layers a redacted war-room snapshot on
// top for the live overlay; this module never carries raw input/output or
// encrypted-payload references, so a cross-seat viewer can never see raw data on
// the canvas.
//
// Scope intentionally favours readability over completeness (anti-goal: do not
// render every object/edge into a hairball). v0 derives the high-value, reliably
// derivable structure. Deferred to later batches / noted inline: policy-bundle
// nodes (rules live in Postgres, not in HubDataset), share/audience edges, and
// skill→tool edges (no direct skill→tool link exists in the data model yet).
// ---------------------------------------------------------------------------

export type GraphNodeKind =
  | "workspace"
  | "project"
  | "seat"
  | "agent"
  | "mcp_connection"
  | "connector"
  | "tool"
  | "gate"
  | "approval"
  | "context_source"
  | "goal"
  | "skill"
  | "handoff"
  | "version";

export type GraphNodeLane =
  | "identity"
  | "connectivity"
  | "tools"
  | "governance"
  | "context"
  | "skills"
  | "collaboration"
  | "audit";

export type GraphEdgeKind =
  | "contains"
  | "seat_agent"
  | "connector_tool"
  | "agent_tool"
  | "tool_gate"
  | "gate_approval"
  | "approval_requested"
  | "agent_handoff"
  | "handoff_target"
  | "skill_owner"
  | "goal_resource"
  | "version_lineage";

export interface GraphNode {
  // Namespaced unique id: `${kind}:${entityId}`. Stable so the live overlay and
  // (later) authored layout can address a node deterministically.
  id: string;
  kind: GraphNodeKind;
  entityId: UUID;
  label: string;
  lane: GraphNodeLane;
  status?: string;
  // Small, safe metadata only (risk, surface, scope, counts). NEVER raw payloads.
  meta?: Record<string, unknown>;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  kind: GraphEdgeKind;
  label?: string;
}

export interface GraphProjection {
  workspaceId: UUID;
  projectId: UUID;
  generatedAt: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface GraphProjectionScope {
  workspaceId: UUID;
  projectId: UUID;
}

export interface BuildGraphProjectionOptions {
  now?: Date;
  // Full resource viewer (owner, role, crews, workspace/project) so the projection can
  // apply per-viewer structural redaction of audience-restricted nodes. When omitted, no
  // redaction is applied — back-compat for callers (and pure structure tests) that do not
  // supply a viewer.
  viewer?: ResourceViewer;
}

function nodeId(kind: GraphNodeKind, entityId: string): string {
  return `${kind}:${entityId}`;
}

// A scoped resource belongs to the view when it is in the workspace AND either
// project-scoped to this project, global, or project-less.
function inScope(resource: { workspaceId: UUID; projectId?: UUID; scope?: string }, scope: GraphProjectionScope): boolean {
  if (resource.workspaceId !== scope.workspaceId) return false;
  if (resource.projectId && resource.projectId !== scope.projectId) return false;
  return true;
}

// Resolve a war-room/receipt tool name to a tool node id. Tools may be addressed
// by `name`, `namespace.name`, or providerToolSlug across surfaces.
function buildToolNameIndex(tools: { id: UUID; name: string; namespace: string; providerToolSlug?: string }[]): Map<string, UUID> {
  const index = new Map<string, UUID>();
  for (const tool of tools) {
    index.set(tool.name, tool.id);
    index.set(`${tool.namespace}.${tool.name}`, tool.id);
    if (tool.providerToolSlug) index.set(tool.providerToolSlug, tool.id);
  }
  return index;
}

export function buildGraphProjection(
  dataset: HubDataset,
  scope: GraphProjectionScope,
  options: BuildGraphProjectionOptions = {}
): GraphProjection {
  const now = options.now ?? new Date();
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const nodeIds = new Set<string>();

  const pushNode = (node: GraphNode) => {
    if (nodeIds.has(node.id)) return;
    nodeIds.add(node.id);
    nodes.push(node);
  };
  // Only emit an edge when BOTH endpoints exist — keeps the graph internally
  // consistent and prevents dangling references in the canvas.
  const pushEdge = (edge: GraphEdge) => {
    if (!nodeIds.has(edge.source) || !nodeIds.has(edge.target)) return;
    if (edges.some((existing) => existing.id === edge.id)) return;
    edges.push(edge);
  };

  // Per-viewer structural redaction (cross-seat safety): hide an audience-restricted
  // skill/context-source node from a viewer that cannot read it. We redact ONLY when an
  // explicit marking exists AND canReadResource denies it — unmarked resources keep their
  // legacy visibility, and the owning seat / owner+admin roles always pass — so the canvas
  // never drops a node the viewer is entitled to see. A skipped node also drops its edges
  // automatically (pushEdge requires both endpoints to exist).
  // "Unmarked" must be provable: when the snapshot's markings cannot rule out a missing one
  // (truncated or unavailable audience hydration), the owner-only UNKNOWN marking redacts instead.
  const viewer = options.viewer;
  const viewerCanSee = (resourceKind: ShareableResourceKind, resourceId: UUID, createdAt?: string): boolean => {
    if (!viewer) return true;
    const marking = findEffectiveResourceMarking(
      dataset,
      { workspaceId: scope.workspaceId, projectId: scope.projectId, createdAt },
      resourceKind,
      resourceId
    );
    if (!marking) return true;
    return canReadResource({ marking, viewer, grants: dataset.resourceShareGrants, requiredPermission: "read", now });
  };

  // --- identity lane: workspace + project anchors ---
  const workspace = dataset.workspaces.find((item) => item.id === scope.workspaceId);
  const project = dataset.projects.find((item) => item.id === scope.projectId && item.workspaceId === scope.workspaceId);
  const workspaceNodeId = nodeId("workspace", scope.workspaceId);
  const projectNodeId = nodeId("project", scope.projectId);
  pushNode({
    id: workspaceNodeId,
    kind: "workspace",
    entityId: scope.workspaceId,
    label: workspace?.name ?? "Workspace",
    lane: "identity"
  });
  pushNode({
    id: projectNodeId,
    kind: "project",
    entityId: scope.projectId,
    label: project?.name ?? "Project",
    lane: "identity",
    meta: { projectId: scope.projectId }
  });
  pushEdge({
    id: `e:contains:${workspaceNodeId}->${projectNodeId}`,
    source: workspaceNodeId,
    target: projectNodeId,
    kind: "contains"
  });

  // --- identity lane: seats ---
  for (const seat of dataset.seatProfiles.filter((item) => inScope(item, scope))) {
    pushNode({
      id: nodeId("seat", seat.id),
      kind: "seat",
      entityId: seat.id,
      label: seat.preferredName,
      lane: "identity",
      status: seat.status,
      meta: { visibility: seat.visibility, projectId: seat.projectId }
    });
  }

  // --- identity lane: agents (actors) ---
  const scopedActors = dataset.actors.filter(
    (actor) => actor.workspaceId === scope.workspaceId && (!actor.projectId || actor.projectId === scope.projectId)
  );
  for (const actor of scopedActors) {
    const id = nodeId("agent", actor.id);
    pushNode({
      id,
      kind: "agent",
      entityId: actor.id,
      label: actor.displayName || actor.label,
      lane: "identity",
      status: "idle",
      meta: { surface: actor.surface, runtimeFamily: actor.runtimeFamily, projectId: actor.projectId }
    });
    pushEdge({ id: `e:contains:${projectNodeId}->${id}`, source: projectNodeId, target: id, kind: "contains" });
  }

  // seat -> agent (from active-or-any registrations)
  for (const registration of dataset.agentRegistrations.filter((item) => inScope(item, scope))) {
    const seatNode = nodeId("seat", registration.seatProfileId);
    const agentNode = nodeId("agent", registration.actorId);
    pushEdge({
      id: `e:seat_agent:${registration.id}`,
      source: seatNode,
      target: agentNode,
      kind: "seat_agent",
      label: registration.status
    });
  }

  // --- connectivity lane: MCP connections + connectors ---
  for (const mcp of dataset.mcpConnections.filter((item) => inScope(item, scope))) {
    const id = nodeId("mcp_connection", mcp.id);
    pushNode({
      id,
      kind: "mcp_connection",
      entityId: mcp.id,
      label: mcp.name,
      lane: "connectivity",
      status: mcp.enabled ? "enabled" : "disabled",
      meta: { transport: mcp.transport }
    });
    pushEdge({ id: `e:contains:${projectNodeId}->${id}`, source: projectNodeId, target: id, kind: "contains" });
  }
  for (const connector of dataset.integrations.filter((item) => inScope(item, scope))) {
    const id = nodeId("connector", connector.id);
    pushNode({
      id,
      kind: "connector",
      entityId: connector.id,
      label: connector.displayName,
      lane: "connectivity",
      status: connector.status,
      meta: { provider: connector.provider, appSlug: connector.appSlug }
    });
    pushEdge({ id: `e:contains:${projectNodeId}->${id}`, source: projectNodeId, target: id, kind: "contains" });
  }

  // --- tools lane: tools + their approval gates ---
  const scopedTools = dataset.tools.filter((item) => inScope(item, scope));
  for (const tool of scopedTools) {
    const id = nodeId("tool", tool.id);
    pushNode({
      id,
      kind: "tool",
      entityId: tool.id,
      label: tool.name,
      lane: "tools",
      status: tool.requiresApproval ? "gated" : "open",
      meta: { risk: tool.riskLevel, namespace: tool.namespace, requiresApproval: tool.requiresApproval }
    });
    // connector -> tool
    if (tool.integrationConnectionId) {
      const connectorNode = nodeId("connector", tool.integrationConnectionId);
      pushEdge({
        id: `e:connector_tool:${tool.id}`,
        source: connectorNode,
        target: id,
        kind: "connector_tool"
      });
    }
    // tool -> gate (a tool that requires approval IS a gate in the derived graph;
    // policy-bundle rule nodes are deferred — rules live in Postgres, not HubDataset).
    if (tool.requiresApproval) {
      const gateNode = nodeId("gate", tool.id);
      pushNode({
        id: gateNode,
        kind: "gate",
        entityId: tool.id,
        label: `${tool.name} approval`,
        lane: "governance",
        status: "active",
        meta: { risk: tool.riskLevel }
      });
      pushEdge({ id: `e:tool_gate:${tool.id}`, source: id, target: gateNode, kind: "tool_gate" });
    }
  }

  const toolNameIndex = buildToolNameIndex(scopedTools);

  // agent -> tool, derived from real capability exercise: a receipt (the agent ran
  // the tool) OR an approval (the agent requested a gated tool). Only tools present in
  // the scoped catalog are linked; hub built-ins not in the catalog are skipped. The
  // live overlay (war-room tool_call_* events) lights these edges running/done.
  const seenAgentTool = new Set<string>();
  const linkAgentTool = (actorId: UUID, toolName: string) => {
    const toolEntityId = toolNameIndex.get(toolName);
    if (!toolEntityId) return;
    const key = `${actorId}->${toolEntityId}`;
    if (seenAgentTool.has(key)) return;
    seenAgentTool.add(key);
    pushEdge({
      id: `e:agent_tool:${key}`,
      source: nodeId("agent", actorId),
      target: nodeId("tool", toolEntityId),
      kind: "agent_tool",
      label: toolName
    });
  };
  for (const receipt of dataset.receipts) {
    if (receipt.workspaceId !== scope.workspaceId) continue;
    if (receipt.projectId && receipt.projectId !== scope.projectId) continue;
    // Only a successfully EXECUTED receipt evidences real capability. A `blocked` receipt
    // is a DENIED attempt (the gate refused the agent) and must not draw a capability edge
    // — that would over-state the agent's reach and mask the gate doing its job. `planned`
    // (not yet run) and `failed` (no clean exercise) are excluded for the same reason.
    if (!isTrustedExecutionReceipt(receipt)) continue;
    // Governed invocations go through the `hub_invoke_tool` meta-tool, which records
    // the real target on `metadata.targetToolName` (tool-router.ts). Resolve to that so
    // the derived edge addresses the actual catalog tool — and so the edge label matches
    // the war-room `safePayload.toolName` the live overlay keys on. Direct receipts
    // (and the demo) keep their own `toolName`.
    const targetToolName = receipt.metadata?.targetToolName;
    const effectiveToolName = typeof targetToolName === "string" && targetToolName.length > 0 ? targetToolName : receipt.toolName;
    linkAgentTool(receipt.actorId, effectiveToolName);
  }

  // --- governance lane: approvals ---
  for (const approval of dataset.approvals) {
    if (approval.workspaceId !== scope.workspaceId) continue;
    if (approval.projectId && approval.projectId !== scope.projectId) continue;
    const id = nodeId("approval", approval.id);
    pushNode({
      id,
      kind: "approval",
      entityId: approval.id,
      label: approval.toolName,
      lane: "governance",
      status: approval.status,
      meta: { risk: approval.riskLevel }
    });
    // agent -> tool capability edge ONLY when the approval was granted. A pending,
    // rejected, or expired approval evidences a request, not capability — the approval
    // node and the agent->approval requester edge below still render for every status.
    if (approval.status === "approved") {
      linkAgentTool(approval.actorId, approval.toolName);
    }
    // gate -> approval when the approval's tool is a gated tool
    const toolEntityId = toolNameIndex.get(approval.toolName);
    if (toolEntityId && nodeIds.has(nodeId("gate", toolEntityId))) {
      pushEdge({
        id: `e:gate_approval:${approval.id}`,
        source: nodeId("gate", toolEntityId),
        target: id,
        kind: "gate_approval"
      });
    }
    // agent -> approval (requester) so every approval is connected
    pushEdge({
      id: `e:approval_requested:${approval.id}`,
      source: nodeId("agent", approval.actorId),
      target: id,
      kind: "approval_requested"
    });
  }

  // --- context lane: context sources ---
  for (const source of dataset.contextSources.filter((item) => inScope(item, scope))) {
    if (!viewerCanSee("context-source", source.id)) continue;
    const id = nodeId("context_source", source.id);
    pushNode({
      id,
      kind: "context_source",
      entityId: source.id,
      label: source.name,
      lane: "context",
      status: source.enabled ? "enabled" : "disabled",
      meta: { type: source.type }
    });
    pushEdge({ id: `e:contains:${projectNodeId}->${id}`, source: projectNodeId, target: id, kind: "contains" });
  }

  // --- context lane: goals as soft lenses ---
  for (const goal of dataset.goalProfiles.filter((item) => inScope(item, scope) && item.status !== "archived")) {
    const id = nodeId("goal", goal.id);
    pushNode({
      id,
      kind: "goal",
      entityId: goal.id,
      label: goal.name,
      lane: "context",
      status: goal.status,
      meta: { anchors: goal.anchors.slice(0, 6), softLensOnly: true }
    });
    pushEdge({ id: `e:contains:${projectNodeId}->${id}`, source: projectNodeId, target: id, kind: "contains" });
  }

  // --- skills lane ---
  for (const skill of dataset.skills) {
    if (skill.workspaceId !== scope.workspaceId) continue;
    if (skill.projectId && skill.projectId !== scope.projectId) continue;
    if (!viewerCanSee("skill", skill.id, skill.createdAt)) continue;
    const id = nodeId("skill", skill.id);
    pushNode({
      id,
      kind: "skill",
      entityId: skill.id,
      label: skill.name,
      lane: "skills",
      status: skill.status,
      meta: { origin: skill.origin }
    });
    pushEdge({ id: `e:contains:${projectNodeId}->${id}`, source: projectNodeId, target: id, kind: "contains" });
    if (skill.actorId) {
      pushEdge({
        id: `e:skill_owner:${skill.id}`,
        source: id,
        target: nodeId("agent", skill.actorId),
        kind: "skill_owner"
      });
    }
  }

  for (const link of dataset.goalResourceLinks.filter((item) => inScope(item, scope) && item.status === "active")) {
    const goalNode = nodeId("goal", link.goalId);
    const targetCandidates = [
      link.resourceKind === "tool" ? nodeId("tool", link.resourceId) : undefined,
      link.resourceKind === "skill" ? nodeId("skill", link.resourceId) : undefined,
      link.resourceKind === "context-source" ? nodeId("context_source", link.resourceId) : undefined
    ].filter((item): item is string => Boolean(item));
    for (const target of targetCandidates) {
      pushEdge({
        id: `e:goal_resource:${link.id}:${target}`,
        source: goalNode,
        target,
        kind: "goal_resource",
        label: `boost ${link.boost}`
      });
    }
  }

  // --- collaboration lane: handoffs ---
  for (const handoff of dataset.handoffs.filter((item) => inScope(item, scope))) {
    const id = nodeId("handoff", handoff.id);
    pushNode({
      id,
      kind: "handoff",
      entityId: handoff.id,
      label: handoff.task.slice(0, 60),
      lane: "collaboration",
      status: handoff.status,
      meta: { sourceSurface: handoff.sourceSurface, targetSurface: handoff.targetSurface }
    });
    pushEdge({
      id: `e:agent_handoff:${handoff.id}`,
      source: nodeId("agent", handoff.sourceActorId),
      target: id,
      kind: "agent_handoff"
    });
    if (handoff.targetActorId) {
      pushEdge({
        id: `e:handoff_target:${handoff.id}`,
        source: id,
        target: nodeId("agent", handoff.targetActorId),
        kind: "handoff_target",
        label: handoff.targetSurface
      });
    }
  }

  // --- audit lane: version lineage DAG ---
  // T1-10: version nodes carry resourceName + lineage for the underlying resource, so they
  // must honor the same audience redaction as the resource node itself — otherwise a
  // restricted skill/context-source/document leaks its name and edit history through the
  // audit lane. Shareable kinds reuse viewerCanSee (marking-based, like the resource
  // nodes); non-shareable kinds have no audience model and keep same-scope visibility.
  const shareableVersionKinds = new Set<string>([
    "memory",
    "skill",
    "receipt",
    "tool",
    "context-source",
    "document",
    "fact",
    "integration",
    "mcp-connection"
  ]);
  const versionVisible = (version: { resourceKind: string; resourceId: UUID }): boolean =>
    !shareableVersionKinds.has(version.resourceKind) ||
    viewerCanSee(version.resourceKind as ShareableResourceKind, version.resourceId);
  for (const version of dataset.resourceVersions.filter((item) => inScope(item, scope))) {
    if (!versionVisible(version)) continue;
    pushNode({
      id: nodeId("version", version.id),
      kind: "version",
      entityId: version.id,
      label: `${version.resourceName} v${version.version}`,
      lane: "audit",
      status: version.status,
      meta: { resourceKind: version.resourceKind, operation: version.operation }
    });
  }
  // Lineage edges only materialize when BOTH endpoint nodes survived redaction
  // (pushEdge requires both endpoints to exist), so a hidden version drops its edges too.
  for (const version of dataset.resourceVersions.filter((item) => inScope(item, scope))) {
    if (!version.parentVersionId) continue;
    pushEdge({
      id: `e:version_lineage:${version.id}`,
      source: nodeId("version", version.parentVersionId),
      target: nodeId("version", version.id),
      kind: "version_lineage"
    });
  }

  return {
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    generatedAt: now.toISOString(),
    nodes,
    edges
  };
}

export { nodeId as graphNodeId };
