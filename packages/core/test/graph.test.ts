import { describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { createReceipt } from "../src/receipt.js";
import { createResourceMarking } from "../src/sharing.js";
import { buildGraphProjection, graphNodeId } from "../src/graph.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";

function project() {
  return buildGraphProjection(createDemoDataset(), { workspaceId: WS, projectId: PROJECT });
}

describe("buildGraphProjection — structure", () => {
  it("anchors the identity lane with the scoped workspace and project", () => {
    const graph = project();
    expect(graph.nodes.some((n) => n.id === graphNodeId("workspace", WS))).toBe(true);
    expect(graph.nodes.some((n) => n.id === graphNodeId("project", PROJECT))).toBe(true);
    expect(
      graph.edges.some((e) => e.kind === "contains" && e.source === graphNodeId("workspace", WS) && e.target === graphNodeId("project", PROJECT))
    ).toBe(true);
  });

  it("derives at least one agent node and one tool node from governed rows", () => {
    const graph = project();
    expect(graph.nodes.filter((n) => n.kind === "agent").length).toBeGreaterThan(0);
    expect(graph.nodes.filter((n) => n.kind === "tool").length).toBeGreaterThan(0);
  });

  it("derives an agent→tool edge from a real executed receipt", () => {
    // #5: a capability edge requires a real, successful exercise. The demo's catalog-tool
    // references are PENDING approvals (no capability yet), so seed an executed receipt for
    // an in-scope catalog tool and assert the edge appears.
    const dataset = createDemoDataset();
    const tool = dataset.tools.find((t) => t.workspaceId === WS && (!t.projectId || t.projectId === PROJECT));
    expect(tool, "demo exposes a catalog tool in scope").toBeDefined();
    dataset.receipts.push(
      createReceipt({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: "agent_codex",
        toolName: tool!.name,
        riskLevel: "write",
        status: "executed",
        input: {}
      })
    );
    const graph = buildGraphProjection(dataset, { workspaceId: WS, projectId: PROJECT });
    const agentToolEdges = graph.edges.filter((e) => e.kind === "agent_tool");
    expect(agentToolEdges.length).toBeGreaterThan(0);
    // every agent_tool edge points from an agent node to a tool node
    for (const edge of agentToolEdges) {
      expect(graph.nodes.find((n) => n.id === edge.source)?.kind).toBe("agent");
      expect(graph.nodes.find((n) => n.id === edge.target)?.kind).toBe("tool");
    }
  });

  it("does NOT derive a capability edge from a blocked (denied) receipt (#5)", () => {
    const dataset = createDemoDataset();
    const tool = dataset.tools.find((t) => t.workspaceId === WS && (!t.projectId || t.projectId === PROJECT))!;
    dataset.receipts.push(
      createReceipt({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: "agent_codex",
        toolName: tool.name,
        riskLevel: "write",
        status: "blocked",
        input: {}
      })
    );
    const graph = buildGraphProjection(dataset, { workspaceId: WS, projectId: PROJECT });
    const toolNode = graphNodeId("tool", tool.id);
    const agentNode = graphNodeId("agent", "agent_codex");
    expect(
      graph.edges.some((e) => e.kind === "agent_tool" && e.source === agentNode && e.target === toolNode)
    ).toBe(false);
  });

  it("does NOT derive a capability edge from a manual executed receipt", () => {
    const dataset = createDemoDataset();
    const tool = dataset.tools.find((t) => t.workspaceId === WS && (!t.projectId || t.projectId === PROJECT))!;
    dataset.receipts.push(
      createReceipt({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: "agent_codex",
        toolName: tool.name,
        riskLevel: "write",
        status: "executed",
        metadata: { origin: "manual", producer: "mcp.hub_record_receipt", trustedExecution: false },
        input: {}
      })
    );
    const graph = buildGraphProjection(dataset, { workspaceId: WS, projectId: PROJECT });
    const toolNode = graphNodeId("tool", tool.id);
    const agentNode = graphNodeId("agent", "agent_codex");
    expect(
      graph.edges.some((e) => e.kind === "agent_tool" && e.source === agentNode && e.target === toolNode)
    ).toBe(false);
  });

  it("draws the requester edge but NOT a capability edge for a pending approval (#5)", () => {
    // The demo seeds a PENDING approval for the gated github.push_branch tool: it must show
    // the agent→approval requester edge but NOT an agent→tool capability edge.
    const graph = project();
    const pushTool = createDemoDataset().tools.find((t) => t.name === "github.push_branch");
    expect(pushTool, "demo exposes github.push_branch").toBeDefined();
    const toolNode = graphNodeId("tool", pushTool!.id);
    expect(graph.edges.some((e) => e.kind === "agent_tool" && e.target === toolNode)).toBe(false);
    expect(graph.edges.some((e) => e.kind === "approval_requested")).toBe(true);
  });

  it("links connectors to the tools they expose", () => {
    const graph = project();
    const connectorToolEdges = graph.edges.filter((e) => e.kind === "connector_tool");
    expect(connectorToolEdges.length).toBeGreaterThan(0);
    for (const edge of connectorToolEdges) {
      expect(graph.nodes.find((n) => n.id === edge.source)?.kind).toBe("connector");
      expect(graph.nodes.find((n) => n.id === edge.target)?.kind).toBe("tool");
    }
  });

  it("represents an approval-requiring tool as a gate", () => {
    const graph = project();
    const gates = graph.nodes.filter((n) => n.kind === "gate");
    // demo has github.push_branch (requiresApproval) → a gate
    expect(gates.length).toBeGreaterThan(0);
    for (const gate of gates) {
      expect(graph.edges.some((e) => e.kind === "tool_gate" && e.target === gate.id)).toBe(true);
    }
  });

  it("represents goals as soft context lenses and links only to visible target nodes", () => {
    const dataset = createDemoDataset();
    dataset.goalProfiles.push({
      id: "goal_graph_marketing",
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      ownerId: "user_avenox",
      name: "Marketing focus",
      description: "Center campaign work.",
      anchors: ["campaign"],
      sourceWeightOverrides: { docs: 1.4 },
      toolBoosts: {},
      skillBoosts: {},
      status: "active",
      sourceReceiptIds: [],
      createdAt: "2026-05-22T10:00:00.000Z",
      updatedAt: "2026-05-22T10:00:00.000Z"
    });
    dataset.goalResourceLinks.push({
      id: "goal_graph_tool_link",
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      goalId: "goal_graph_marketing",
      resourceKind: "tool",
      resourceId: "tool_smartlead_campaign",
      boost: 2,
      status: "active",
      source: "human",
      createdBy: "agent_codex",
      sourceReceiptIds: [],
      createdAt: "2026-05-22T10:00:00.000Z",
      updatedAt: "2026-05-22T10:00:00.000Z"
    });

    const graph = buildGraphProjection(dataset, { workspaceId: WS, projectId: PROJECT });
    const goalNode = graphNodeId("goal", "goal_graph_marketing");
    expect(graph.nodes.find((node) => node.id === goalNode)).toMatchObject({
      kind: "goal",
      lane: "context",
      meta: expect.objectContaining({ softLensOnly: true })
    });
    expect(graph.edges.some((edge) =>
      edge.kind === "goal_resource" &&
      edge.source === goalNode &&
      edge.target === graphNodeId("tool", "tool_smartlead_campaign")
    )).toBe(true);
  });
});

describe("buildGraphProjection — agent→tool derivation from hub_invoke_tool", () => {
  // A governed invocation through invokeToolThroughHub writes a receipt whose toolName is
  // the `hub_invoke_tool` meta-tool; the real target lives on metadata.targetToolName. The
  // war-room tool_call_* events carry the REAL tool name in safePayload.toolName, and the
  // web overlay keys the live edge highlight on that name. So the derived edge must address
  // the real catalog tool and be LABELLED with the real tool name — otherwise the static
  // edge and the live overlay can never join (PRD Batch 9 acceptance #2).
  const TARGET_TOOL = "smartlead.create_campaign"; // a real catalog tool in the demo
  const ACTOR = "agent_codex";

  function projectWithMetaInvoke() {
    const dataset = createDemoDataset();
    const tool = dataset.tools.find((t) => t.name === TARGET_TOOL && t.workspaceId === WS);
    expect(tool, "demo must expose the target catalog tool").toBeDefined();
    dataset.receipts.push(
      createReceipt({
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR,
        toolName: "hub_invoke_tool",
        riskLevel: "write",
        status: "executed",
        metadata: { targetToolName: TARGET_TOOL },
        input: { targetToolName: TARGET_TOOL, surface: "codex" }
      })
    );
    return { graph: buildGraphProjection(dataset, { workspaceId: WS, projectId: PROJECT }), toolId: tool!.id };
  }

  it("derives the edge to the real target tool, labelled with the real tool name", () => {
    const { graph, toolId } = projectWithMetaInvoke();
    const agentNode = graphNodeId("agent", ACTOR);
    const toolNode = graphNodeId("tool", toolId);
    const edge = graph.edges.find(
      (e) => e.kind === "agent_tool" && e.source === agentNode && e.target === toolNode
    );
    expect(edge, "a hub_invoke_tool receipt must yield an agent→tool edge to the real tool").toBeDefined();
    // The label is what the live overlay joins on (toolCallKey(actorId, edge.label)); it must
    // be the real tool name, never the `hub_invoke_tool` meta-tool.
    expect(edge?.label).toBe(TARGET_TOOL);
  });

  it("never surfaces the hub_invoke_tool meta-tool as a phantom edge or node", () => {
    const { graph } = projectWithMetaInvoke();
    expect(graph.edges.some((e) => e.label === "hub_invoke_tool")).toBe(false);
    expect(graph.nodes.some((n) => n.kind === "tool" && n.label === "hub_invoke_tool")).toBe(false);
  });
});

describe("buildGraphProjection — invariants", () => {
  it("never emits an edge with a dangling endpoint", () => {
    const graph = project();
    const ids = new Set(graph.nodes.map((n) => n.id));
    for (const edge of graph.edges) {
      expect(ids.has(edge.source)).toBe(true);
      expect(ids.has(edge.target)).toBe(true);
    }
  });

  it("emits unique node ids and unique edge ids", () => {
    const graph = project();
    expect(new Set(graph.nodes.map((n) => n.id)).size).toBe(graph.nodes.length);
    expect(new Set(graph.edges.map((e) => e.id)).size).toBe(graph.edges.length);
  });

  it("scopes strictly to the requested project (no cross-project leakage)", () => {
    const graph = project();
    for (const node of graph.nodes) {
      const projectId = node.meta?.projectId;
      if (typeof projectId === "string") {
        expect(projectId).toBe(PROJECT);
      }
    }
  });

  it("carries no raw payload references on the canvas (cross-seat safe by construction)", () => {
    const viewerGraph = buildGraphProjection(createDemoDataset(), { workspaceId: WS, projectId: PROJECT }, {
      viewer: { workspaceId: WS, ownerId: "user_reader", role: "viewer" }
    });
    const serialized = JSON.stringify(viewerGraph);
    expect(serialized).not.toContain("payloadRef");
    expect(serialized).not.toContain("payload_ref");
  });

  it("is deterministic for a fixed dataset and clock", () => {
    const now = new Date("2026-05-21T12:00:00.000Z");
    const a = buildGraphProjection(createDemoDataset(), { workspaceId: WS, projectId: PROJECT }, { now });
    const b = buildGraphProjection(createDemoDataset(), { workspaceId: WS, projectId: PROJECT }, { now });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});

describe("buildGraphProjection — per-viewer structural redaction (#9)", () => {
  function datasetWithPrivateSkill() {
    const dataset = createDemoDataset();
    const skill = dataset.skills.find((s) => s.workspaceId === WS && (!s.projectId || s.projectId === PROJECT));
    expect(skill, "demo has a skill in scope").toBeDefined();
    dataset.resourceMarkings.push(
      createResourceMarking({
        workspaceId: WS,
        resourceKind: "skill",
        resourceId: skill!.id,
        audience: "seat-private",
        seatOwnerId: "user_owner_private",
        createdBy: "user_owner_private"
      })
    );
    return { dataset, skillId: skill!.id };
  }

  it("hides a seat-private skill from a non-owner, non-privileged viewer", () => {
    const { dataset, skillId } = datasetWithPrivateSkill();
    const graph = buildGraphProjection(dataset, { workspaceId: WS, projectId: PROJECT }, {
      viewer: { workspaceId: WS, ownerId: "user_other", role: "operator" }
    });
    expect(graph.nodes.some((n) => n.id === graphNodeId("skill", skillId))).toBe(false);
    // and no dangling edges to the hidden node
    const hidden = graphNodeId("skill", skillId);
    expect(graph.edges.some((e) => e.source === hidden || e.target === hidden)).toBe(false);
  });

  it("shows the seat-private skill to its owning seat", () => {
    const { dataset, skillId } = datasetWithPrivateSkill();
    const graph = buildGraphProjection(dataset, { workspaceId: WS, projectId: PROJECT }, {
      viewer: { workspaceId: WS, ownerId: "user_owner_private", role: "operator" }
    });
    expect(graph.nodes.some((n) => n.id === graphNodeId("skill", skillId))).toBe(true);
  });

  it("shows the seat-private skill to a privileged (admin) viewer", () => {
    const { dataset, skillId } = datasetWithPrivateSkill();
    const graph = buildGraphProjection(dataset, { workspaceId: WS, projectId: PROJECT }, {
      viewer: { workspaceId: WS, ownerId: "user_admin", role: "admin" }
    });
    expect(graph.nodes.some((n) => n.id === graphNodeId("skill", skillId))).toBe(true);
  });

  it("does not over-redact: an UNMARKED skill stays visible to any viewer", () => {
    const dataset = createDemoDataset();
    const skill = dataset.skills.find((s) => s.workspaceId === WS && (!s.projectId || s.projectId === PROJECT))!;
    const graph = buildGraphProjection(dataset, { workspaceId: WS, projectId: PROJECT }, {
      viewer: { workspaceId: WS, ownerId: "user_other", role: "viewer" }
    });
    expect(graph.nodes.some((n) => n.id === graphNodeId("skill", skill.id))).toBe(true);
  });

  it("applies no redaction when no viewer is supplied (back-compat)", () => {
    const { dataset, skillId } = datasetWithPrivateSkill();
    const graph = buildGraphProjection(dataset, { workspaceId: WS, projectId: PROJECT });
    expect(graph.nodes.some((n) => n.id === graphNodeId("skill", skillId))).toBe(true);
  });

  describe("version nodes honor the underlying resource audience (T1-10)", () => {
    function withSkillVersions() {
      const { dataset, skillId } = datasetWithPrivateSkill();
      const base = {
        workspaceId: WS,
        projectId: PROJECT,
        scope: "project" as const,
        resourceKind: "skill" as const,
        resourceId: skillId,
        resourceName: "Private Skill Name",
        operation: "update" as const,
        status: "active" as const,
        sourceReceiptIds: [],
        snapshot: {},
        changeSummary: "edit",
        createdAt: "2026-06-10T00:00:00.000Z"
      };
      dataset.resourceVersions.push(
        { ...base, id: "ver_private_1", version: 1, contentHash: "hash-1" },
        { ...base, id: "ver_private_2", version: 2, contentHash: "hash-2", previousContentHash: "hash-1", parentVersionId: "ver_private_1" }
      );
      return { dataset, skillId };
    }

    it("hides a restricted resource's version nodes AND lineage from a non-owner viewer", () => {
      const { dataset } = withSkillVersions();
      const graph = buildGraphProjection(dataset, { workspaceId: WS, projectId: PROJECT }, {
        viewer: { workspaceId: WS, ownerId: "user_other", role: "operator" }
      });
      expect(graph.nodes.some((n) => n.id === graphNodeId("version", "ver_private_1"))).toBe(false);
      expect(graph.nodes.some((n) => n.id === graphNodeId("version", "ver_private_2"))).toBe(false);
      // The leak was the label: the restricted resourceName must not appear anywhere.
      expect(graph.nodes.some((n) => n.label.includes("Private Skill Name"))).toBe(false);
      expect(graph.edges.some((e) => e.id === "e:version_lineage:ver_private_2")).toBe(false);
    });

    it("keeps version nodes and lineage for the owning seat", () => {
      const { dataset } = withSkillVersions();
      const graph = buildGraphProjection(dataset, { workspaceId: WS, projectId: PROJECT }, {
        viewer: { workspaceId: WS, ownerId: "user_owner_private", role: "operator" }
      });
      expect(graph.nodes.some((n) => n.id === graphNodeId("version", "ver_private_1"))).toBe(true);
      expect(graph.nodes.some((n) => n.id === graphNodeId("version", "ver_private_2"))).toBe(true);
      expect(graph.edges.some((e) => e.id === "e:version_lineage:ver_private_2")).toBe(true);
    });

    it("does not over-redact: versions of UNMARKED resources stay visible to any viewer", () => {
      const dataset = createDemoDataset();
      const skill = dataset.skills.find((s) => s.workspaceId === WS && (!s.projectId || s.projectId === PROJECT))!;
      dataset.resourceVersions.push({
        workspaceId: WS,
        projectId: PROJECT,
        scope: "project",
        resourceKind: "skill",
        resourceId: skill.id,
        resourceName: skill.name,
        operation: "update",
        status: "active",
        sourceReceiptIds: [],
        snapshot: {},
        changeSummary: "edit",
        createdAt: "2026-06-10T00:00:00.000Z",
        id: "ver_public_1",
        version: 1,
        contentHash: "hash-pub-1"
      });
      const graph = buildGraphProjection(dataset, { workspaceId: WS, projectId: PROJECT }, {
        viewer: { workspaceId: WS, ownerId: "user_other", role: "viewer" }
      });
      expect(graph.nodes.some((n) => n.id === graphNodeId("version", "ver_public_1"))).toBe(true);
    });
  });
});
