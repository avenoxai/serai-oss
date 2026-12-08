import { expectedPublicFailure } from "../helpers/public-failure";
import type { NextRequest } from "next/server";
import { createDemoDataset } from "@serai/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { WebAuthError } from "../../lib/actor-auth";
import { CLOSED_BETA_DENIAL } from "../../lib/access-control";

const mocks = vi.hoisted(() => ({
  controlPlaneOverview: vi.fn(),
  contextDashboard: vi.fn(),
  delegationInbox: vi.fn(),
  agentsDashboard: vi.fn(),
  approvalsDashboard: vi.fn(),
  receiptsDashboard: vi.fn(),
  healthDashboard: vi.fn(),
  lifecycleDashboard: vi.fn(),
  crewDashboard: vi.fn(),
  soulDashboard: vi.fn(),
  skillDashboard: vi.fn(),
  memoryDashboard: vi.fn(),
  extensionsDashboard: vi.fn(),
  trustPresets: vi.fn(),
  operatingMode: vi.fn(),
  recipesDashboard: vi.fn(),
  scratchpadDashboard: vi.fn(),
  fleetDashboard: vi.fn(),
  runTimeline: vi.fn(),
  triggerDashboard: vi.fn(),
  workflowsDashboard: vi.fn(),
  graphSnapshot: vi.fn(),
  documentsDashboard: vi.fn(),
  documentGraph: vi.fn(),
  documentTags: vi.fn(),
  workspaceDashboard: vi.fn(),
  membersDashboard: vi.fn(),
  positionsDashboard: vi.fn(),
  elevationDashboard: vi.fn(),
  projects: vi.fn(),
  workspaceSetupProgress: vi.fn(),
  operationsDashboard: vi.fn(),
  getRequestDbClient: vi.fn(),
  requireWebScope: vi.fn(),
  loadRuntimeStoreSnapshot: vi.fn(),
  authorizeWebViewer: vi.fn()
}));

vi.mock("../../lib/actor-auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/actor-auth")>();
  return { ...actual, authorizeWebViewer: mocks.authorizeWebViewer };
});
vi.mock("../../lib/dao/control-plane-overview", () => ({
  getControlPlaneOverview: mocks.controlPlaneOverview,
  getContextDashboard: mocks.contextDashboard
}));
vi.mock("../../lib/dao/delegation-messages", () => ({ getDelegationQuestionInbox: mocks.delegationInbox }));
vi.mock("../../lib/dao/agents", () => ({ getAgentsDashboard: mocks.agentsDashboard }));
vi.mock("../../lib/dao/dashboard", () => ({
  getApprovalsDashboard: mocks.approvalsDashboard,
  getReceiptsDashboard: mocks.receiptsDashboard,
  getHealthDashboard: mocks.healthDashboard,
  getLifecycleDashboard: mocks.lifecycleDashboard,
  getCrewDashboard: mocks.crewDashboard,
  getWorkspaceDashboard: mocks.workspaceDashboard,
  getMembersDashboard: mocks.membersDashboard,
  getPositionsDashboard: mocks.positionsDashboard
}));
vi.mock("../../lib/dao/soul-page", () => ({ getSoulDashboard: mocks.soulDashboard }));
vi.mock("../../lib/dao/skills", () => ({ listSkillDashboard: mocks.skillDashboard }));
vi.mock("../../lib/dao/memory-page", () => ({ getMemoryDashboard: mocks.memoryDashboard }));
vi.mock("../../lib/dao/extensions", () => ({ getExtensionsDashboard: mocks.extensionsDashboard }));
vi.mock("../../lib/dao/trust-presets", () => ({ listTrustPresets: mocks.trustPresets }));
vi.mock("../../lib/dao/operating-mode", () => ({ getOperatingMode: mocks.operatingMode }));
vi.mock("../../lib/dao/recipes", () => ({ getRecipesDashboard: mocks.recipesDashboard }));
// The status selector is the real core predicate, not a stub: hardcoding it here
// would let a narrowed selector ship with this route test still green.
vi.mock("../../lib/dao/scratchpad", async () => {
  const core = await vi.importActual<typeof import("@serai/core")>("@serai/core");
  return {
    getScratchpadDashboard: mocks.scratchpadDashboard,
    isDashboardSurface: (value: unknown) => value === "codex" || value === "web" || value === "hermes",
    isScratchpadKind: (value: unknown) => value === "friction" || value === "improvement",
    isScratchpadListStatus: core.isScratchpadListStatus
  };
});
vi.mock("../../lib/dao/fleet", () => ({ getFleetDashboard: mocks.fleetDashboard }));
vi.mock("../../lib/dao/run-events", () => ({ runTimelineRecord: mocks.runTimeline }));
vi.mock("../../lib/dao/triggers", () => ({
  triggerDashboardRecord: mocks.triggerDashboard,
  isAgentEventSurface: (value: unknown) => value === "web" || value === "hermes" || value === "openclaw",
  isDashboardSurface: (value: unknown) => value === "web" || value === "hermes" || value === "openclaw" || value === "codex",
  isInboundEventStatus: (value: unknown) => value === "queued" || value === "received",
  isTriggerKind: (value: unknown) => value === "manual" || value === "webhook",
  isTriggerManagedBy: (value: unknown) => value === "code" || value === "ui",
  isTriggerStatus: (value: unknown) => value === "active" || value === "paused"
}));
vi.mock("../../lib/dao/workflows", () => ({ getWorkflowsDashboard: mocks.workflowsDashboard }));
vi.mock("../../lib/dao/graph", () => ({ graphSnapshotRecord: mocks.graphSnapshot }));
vi.mock("../../lib/dao/documents", () => ({
  getDocumentsDashboard: mocks.documentsDashboard,
  getDocumentGraph: mocks.documentGraph,
  getDocumentTags: mocks.documentTags
}));
vi.mock("../../lib/dao/owner-elevation", () => ({ getOwnerElevationDashboard: mocks.elevationDashboard }));
vi.mock("../../lib/dao/projects", () => ({ listProjects: mocks.projects }));
vi.mock("../../lib/dao/workspace-setup-progress", () => ({ getWorkspaceSetupProgress: mocks.workspaceSetupProgress }));
vi.mock("../../lib/dao/operations", () => ({ getOperationsDashboard: mocks.operationsDashboard }));
vi.mock("../../lib/request-context", () => ({ getRequestDbClient: mocks.getRequestDbClient }));
vi.mock("../../lib/runtime-store", () => ({ loadRuntimeStoreSnapshot: mocks.loadRuntimeStoreSnapshot }));
vi.mock("../../lib/scope-resolver", () => ({ requireWebScope: mocks.requireWebScope }));

import { GET as agents } from "../../app/api/dashboards/agents/route";
import { GET as commandCenter } from "../../app/api/dashboards/command-center/route";
import { GET as approvals } from "../../app/api/dashboards/approvals/route";
import { GET as receipts } from "../../app/api/dashboards/receipts/route";
import { GET as health } from "../../app/api/dashboards/health/route";
import { GET as lifecycle } from "../../app/api/dashboards/lifecycle/route";
import { GET as crew } from "../../app/api/dashboards/crew/route";
import { GET as soul } from "../../app/api/dashboards/soul/route";
import { GET as skills } from "../../app/api/dashboards/skills/route";
import { GET as memory } from "../../app/api/dashboards/memory/route";
import { GET as knowledge } from "../../app/api/dashboards/knowledge/route";
import { GET as tools } from "../../app/api/dashboards/tools/route";
import { GET as recipes } from "../../app/api/dashboards/recipes/route";
import { GET as scratchpad } from "../../app/api/dashboards/scratchpad/route";
import { GET as fleet } from "../../app/api/dashboards/fleet/route";
import { GET as activity } from "../../app/api/dashboards/activity/route";
import { GET as automations } from "../../app/api/dashboards/automations/route";
import { GET as graph } from "../../app/api/dashboards/graph/route";
import { GET as documents } from "../../app/api/dashboards/documents/route";
import { GET as documentsGraph } from "../../app/api/dashboards/documents-graph/route";
import { GET as documentsTags } from "../../app/api/dashboards/documents-tags/route";
import { GET as workspace } from "../../app/api/dashboards/workspace/route";
import { GET as members } from "../../app/api/dashboards/members/route";
import { GET as positions } from "../../app/api/dashboards/positions/route";
import { GET as elevation } from "../../app/api/dashboards/elevation/route";
import { GET as projects } from "../../app/api/dashboards/projects/route";
import { GET as workspaceSetupProgress } from "../../app/api/dashboards/workspace-setup-progress/route";
import { GET as operations } from "../../app/api/dashboards/operations/route";

type RouteGet = (request: Request) => Promise<Response>;

function request(path: string, cookie?: string): NextRequest {
  return new Request(`http://localhost${path}`, { headers: cookie ? { cookie } : undefined }) as NextRequest;
}

function ok(data: unknown) {
  return { kind: "ok", data };
}

function resetMocks() {
  vi.clearAllMocks();
  mocks.controlPlaneOverview.mockResolvedValue(ok({ workspaceId: "ws_query", projectId: "proj_query", cards: [] }));
  mocks.contextDashboard.mockResolvedValue(ok({ source: "demo", items: [] }));
  mocks.delegationInbox.mockResolvedValue({ rows: [], pendingCount: 0 });
  mocks.agentsDashboard.mockResolvedValue(ok({ workspaceId: "ws_query", agents: [] }));
  mocks.approvalsDashboard.mockResolvedValue(ok({ approvals: [] }));
  mocks.receiptsDashboard.mockResolvedValue(ok({ receipts: [] }));
  mocks.healthDashboard.mockResolvedValue(ok({ axes: {}, missingSignals: [] }));
  mocks.lifecycleDashboard.mockResolvedValue(ok({ status: "healthy", alerts: [] }));
  mocks.crewDashboard.mockResolvedValue(ok({ profiles: [] }));
  mocks.soulDashboard.mockResolvedValue(ok({ entries: [] }));
  mocks.skillDashboard.mockResolvedValue(ok({ candidates: [] }));
  mocks.memoryDashboard.mockResolvedValue(ok({ memories: [] }));
  mocks.extensionsDashboard.mockResolvedValue({ rows: [] });
  mocks.trustPresets.mockResolvedValue(ok([{ id: "preset_1" }]));
  mocks.operatingMode.mockResolvedValue(ok({ workspace: { scope: "workspace", mode: "standard", implicit: true }, project: null }));
  mocks.recipesDashboard.mockResolvedValue({ rows: [] });
  mocks.scratchpadDashboard.mockResolvedValue({ source: "demo", stats: { total: 0, open: 0, friction: 0, improvements: 0 }, notes: [] });
  mocks.operationsDashboard.mockResolvedValue({ source: "demo", operations: [] });
  mocks.fleetDashboard.mockResolvedValue({ source: "demo", staleHours: 24, overview: { active: [], settled: [] }, hygiene: {}, reapPreview: { scanned: 0, reapable: 0, ids: [] } });
  mocks.runTimeline.mockResolvedValue({ source: "demo", timeline: { events: [] } });
  mocks.triggerDashboard.mockResolvedValue({ source: "demo", triggers: [], inboundEvents: [] });
  mocks.workflowsDashboard.mockResolvedValue({ source: "demo", tasks: [] });
  mocks.graphSnapshot.mockResolvedValue({ actorId: "agent_codex", snapshot: { workspaceId: "ws_query", projectId: "proj_query", nodes: [] } });
  mocks.documentsDashboard.mockResolvedValue({ workspaceId: "ws_query", projectId: "proj_query", documents: [] });
  mocks.documentGraph.mockResolvedValue({ source: "demo", nodes: [], edges: [], truncated: false });
  mocks.documentTags.mockResolvedValue({ source: "demo", tags: [] });
  mocks.workspaceDashboard.mockResolvedValue(ok({ workspaceId: "ws_query", workspace: { id: "ws_query" } }));
  mocks.membersDashboard.mockResolvedValue(ok({ workspaceId: "ws_query", members: [] }));
  mocks.positionsDashboard.mockResolvedValue(ok({ workspaceId: "ws_query", positions: [] }));
  mocks.elevationDashboard.mockResolvedValue({ source: "demo", candidates: [] });
  mocks.projects.mockResolvedValue(ok([{ id: "proj_query" }]));
  mocks.workspaceSetupProgress.mockResolvedValue({ source: "demo", workspaceId: "ws_query", projectId: "proj_query", steps: [] });
  mocks.getRequestDbClient.mockResolvedValue({ kind: "supabase", client: {} });
  // Echo the scope the envelope asks to resolve (defaulting like the resolver does when a reference
  // is absent). A constant here would make every cookie-fallback assertion a tautology once the
  // loaders read the resolved scope: it would pass for any request, cookie or not.
  mocks.requireWebScope.mockImplementation(async (_db: unknown, scope: { workspaceId?: string; projectId?: string } = {}) => ({
    source: "supabase",
    workspaceId: scope.workspaceId || "ws_query",
    projectId: scope.projectId || "proj_query"
  }));
  const dataset = createDemoDataset();
  mocks.loadRuntimeStoreSnapshot.mockResolvedValue({ snapshot: () => dataset });
  mocks.authorizeWebViewer.mockResolvedValue({
    viewer: dataset.members[0],
    actorId: dataset.actors[0]!.id,
    source: "supabase"
  });
}

describe("/api/dashboards routes", () => {
  beforeEach(() => resetMocks());

  const routes: Array<[string, RouteGet, () => ReturnType<typeof vi.fn>]> = [
    ["agents", agents, () => mocks.controlPlaneOverview],
    ["command-center", commandCenter, () => mocks.agentsDashboard],
    ["approvals", approvals, () => mocks.approvalsDashboard],
    ["receipts", receipts, () => mocks.receiptsDashboard],
    ["health", health, () => mocks.healthDashboard],
    ["lifecycle", lifecycle, () => mocks.lifecycleDashboard],
    ["crew", crew, () => mocks.crewDashboard],
    ["soul", soul, () => mocks.soulDashboard],
    ["skills", skills, () => mocks.skillDashboard],
    ["memory", memory, () => mocks.memoryDashboard],
    ["knowledge", knowledge, () => mocks.contextDashboard],
    ["tools", tools, () => mocks.extensionsDashboard],
    ["recipes", recipes, () => mocks.recipesDashboard],
    ["scratchpad", scratchpad, () => mocks.scratchpadDashboard],
    ["fleet", fleet, () => mocks.fleetDashboard],
    ["activity", activity, () => mocks.runTimeline],
    ["automations", automations, () => mocks.triggerDashboard],
    ["graph", graph, () => mocks.graphSnapshot],
    ["documents", documents, () => mocks.documentsDashboard],
    ["documents-graph", documentsGraph, () => mocks.documentGraph],
    ["documents-tags", documentsTags, () => mocks.documentTags],
    ["workspace", workspace, () => mocks.workspaceDashboard],
    ["members", members, () => mocks.membersDashboard],
    ["positions", positions, () => mocks.positionsDashboard],
    ["elevation", elevation, () => mocks.elevationDashboard],
    ["projects", projects, () => mocks.projects],
    ["workspace-setup-progress", workspaceSetupProgress, () => mocks.workspaceSetupProgress],
    ["operations", operations, () => mocks.operationsDashboard]
  ];

  it.each(routes)("wraps %s data in the dashboard envelope", async (domain, route) => {
    const response = await route(request(`/api/dashboards/${domain}?workspaceId=ws_query&projectId=proj_query`));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: unknown; meta: { generatedAt: string; workspaceId: string; projectId: string | null } };
    expect(body.data).toBeDefined();
    expect(body.meta.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(body.meta.workspaceId).toBe("ws_query");
    expect(body.meta.projectId).toBe("proj_query");
  });

  it.each(routes)("maps %s WebAuthError failures onto their HTTP status", async (domain, route, primaryMock) => {
    primaryMock().mockRejectedValueOnce(new WebAuthError(403, `denied ${domain}`));
    const response = await route(request(`/api/dashboards/${domain}?workspaceId=ws_query&projectId=proj_query`));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: `denied ${domain}`, failure: expectedPublicFailure("POLICY_BLOCKED", `denied ${domain}`, "This account is not authorized for this route; ask the operator to review access.") });
  });

  it("falls back to cookie scope when query params are absent", async () => {
    const response = await approvals(request("/api/dashboards/approvals", "serai_workspace_id=ws_cookie; serai_project_id=proj_cookie"));
    expect(response.status).toBe(200);
    expect(mocks.approvalsDashboard).toHaveBeenCalledWith({ workspaceId: "ws_cookie", projectId: "proj_cookie", includeHistory: true });
    expect((await response.json()).meta).toMatchObject({ workspaceId: "ws_cookie", projectId: "proj_cookie" });
  });

  // TIDY-0923-GPF-W1-C9. dashboardRoute authorized the RESOLVED scope (requireWebScope's return)
  // and then handed every loader the RAW request scope. A loader must read exactly the scope that
  // was authorized: a raw reference the resolver mapped somewhere else must never reach a DAO.
  const WORKSPACE_LEVEL_LOADERS = new Set(["projects", "command-center"]);
  it.each(routes)("loads %s with the authorized scope, never the requested one", async (domain, route, primaryMock) => {
    mocks.requireWebScope.mockResolvedValueOnce({ source: "supabase", workspaceId: "ws_authorized", projectId: "proj_authorized" });
    const response = await route(request(`/api/dashboards/${domain}?workspaceId=ws_requested&projectId=proj_requested`));
    expect(response.status).toBe(200);
    expect(mocks.requireWebScope).toHaveBeenCalledWith(expect.anything(), { workspaceId: "ws_requested", projectId: "proj_requested" });
    expect(mocks.authorizeWebViewer).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { workspaceId: "ws_authorized", projectId: "proj_authorized" }
    );
    const loaderCalls = JSON.stringify(primaryMock().mock.calls);
    expect(loaderCalls).toContain("ws_authorized");
    // `projects` and command-center's agents loader are workspace-level by design and pass only
    // workspaceId; every other primary loader must receive the authorized project, not silently
    // widen to workspace scope.
    if (!WORKSPACE_LEVEL_LOADERS.has(domain)) expect(loaderCalls).toContain("proj_authorized");
    expect(loaderCalls).not.toContain("ws_requested");
    expect(loaderCalls).not.toContain("proj_requested");
  });

  it("reports the authorized scope in the envelope meta when the loaded data names none", async () => {
    mocks.requireWebScope.mockResolvedValueOnce({ source: "supabase", workspaceId: "ws_authorized", projectId: "proj_authorized" });
    const response = await approvals(request("/api/dashboards/approvals?workspaceId=ws_requested&projectId=proj_requested"));
    expect(response.status).toBe(200);
    expect(mocks.approvalsDashboard).toHaveBeenCalledWith({ workspaceId: "ws_authorized", projectId: "proj_authorized", includeHistory: true });
    expect((await response.json()).meta).toMatchObject({ workspaceId: "ws_authorized", projectId: "proj_authorized" });
  });

  it("passes the approvals decision capability through unchanged", async () => {
    const dashboard = {
      source: "supabase",
      viewerCanDecide: false,
      approvals: []
    };
    mocks.approvalsDashboard.mockResolvedValueOnce(ok(dashboard));

    const response = await approvals(
      request("/api/dashboards/approvals?workspaceId=ws_query&projectId=proj_query")
    );

    expect(response.status).toBe(200);
    expect((await response.json()).data).toEqual(dashboard);
  });

  it("forwards selected scope and bounded filters to the fleet dashboard", async () => {
    await fleet(request("/api/dashboards/fleet?workspaceId=ws_query&projectId=proj_query&actorId=agent_1&staleHours=999"));
    expect(mocks.fleetDashboard).toHaveBeenCalledWith({
      workspaceId: "ws_query",
      projectId: "proj_query",
      actorId: "agent_1",
      staleHours: 720
    });

    await fleet(request("/api/dashboards/fleet", "serai_workspace_id=ws_cookie; serai_project_id=proj_cookie"));
    expect(mocks.fleetDashboard).toHaveBeenLastCalledWith({
      workspaceId: "ws_cookie",
      projectId: "proj_cookie",
      actorId: undefined,
      staleHours: 24
    });
  });

  it("maps Result error kinds to the existing error body", async () => {
    mocks.memoryDashboard.mockResolvedValueOnce({ kind: "error", message: "Authentication required." });
    const response = await memory(request("/api/dashboards/memory?workspaceId=ws_query"));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Authentication required.", failure: expectedPublicFailure("ACTOR_REQUIRED", "Authentication required.", "Sign in to the hub, then repeat the request.") });
  });

  it.each([
    ["a classified backend read failure", { errorOrigin: "backend" }],
    ["a classified backend failure with a 4xx status", { errorOrigin: "backend", status: 400 }],
    ["an unclassified 503", { status: 503 }],
    ["a 503 with a conflicting intentional marker", { errorOrigin: "intentional", status: 503 }]
  ])("redacts %s from the skills dashboard without relying on SQL vocabulary", async (_label, classification) => {
    const message = "Authentication handshake to internal-service.example.invalid failed.";
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      mocks.skillDashboard.mockResolvedValueOnce({ kind: "error", message, ...classification });

      const response = await skills(request("/api/dashboards/skills?workspaceId=ws_query"));

      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toEqual({ error: "Failed to load dashboard.", failure: expectedPublicFailure("STORE_HYDRATION_FAILED", "Failed to load dashboard.") });
      expect(consoleError).toHaveBeenCalledWith("[dashboardResultJson] unsafe backend error", { name: "string", message });
    } finally {
      consoleError.mockRestore();
    }
  });

  it.each(routes)("does not serve %s data when web scope auth rejects first", async (domain, route, primaryMock) => {
    mocks.requireWebScope.mockRejectedValueOnce(new WebAuthError(401, "Authentication required."));
    const response = await route(request(`/api/dashboards/${domain}?workspaceId=ws_query&projectId=proj_query`));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Authentication required.", failure: expectedPublicFailure("ACTOR_REQUIRED", "Authentication required.", "Sign in to the hub, then repeat the request.") });
    expect(primaryMock()).not.toHaveBeenCalled();
  });

  it.each(routes)("returns 401 before loading the %s DAO for an unauthenticated viewer", async (domain, route, primaryMock) => {
    mocks.authorizeWebViewer.mockRejectedValueOnce(new WebAuthError(401, "Authentication required."));

    const response = await route(request(`/api/dashboards/${domain}?workspaceId=ws_query&projectId=proj_query`));

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "Authentication required.", failure: expectedPublicFailure("ACTOR_REQUIRED", "Authentication required.", "Sign in to the hub, then repeat the request.") });
    expect(primaryMock()).not.toHaveBeenCalled();
  });

  it.each(routes)("returns 403 before loading the %s DAO for a non-member", async (domain, route, primaryMock) => {
    mocks.authorizeWebViewer.mockRejectedValueOnce(new WebAuthError(403, "Workspace membership is required."));

    const response = await route(request(`/api/dashboards/${domain}?workspaceId=ws_query&projectId=proj_query`));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: "Workspace membership is required.", failure: expectedPublicFailure("ACTOR_ROLE_INACTIVE", "Workspace membership is required.", "Ask a workspace owner to grant or restore your access to this workspace.") });
    expect(primaryMock()).not.toHaveBeenCalled();
  });

  it.each(routes)("authorizes a member before loading the %s DAO", async (domain, route, primaryMock) => {
    const response = await route(request(`/api/dashboards/${domain}?workspaceId=ws_query&projectId=proj_query`));

    expect(response.status).toBe(200);
    expect(mocks.loadRuntimeStoreSnapshot).toHaveBeenCalledWith(
      { workspaceId: "ws_query", projectId: "proj_query" },
      { sections: ["kernel"] }
    );
    expect(mocks.authorizeWebViewer).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "supabase" }),
      expect.objectContaining({ workspaces: expect.any(Array) }),
      { workspaceId: "ws_query", projectId: "proj_query" }
    );
    expect(primaryMock()).toHaveBeenCalledOnce();
    expect(mocks.authorizeWebViewer.mock.invocationCallOrder[0]).toBeLessThan(primaryMock().mock.invocationCallOrder[0]!);
  });

  it("does not invoke a direct-RLS dashboard loader when the private-beta wall rejects scope", async () => {
    mocks.requireWebScope.mockRejectedValueOnce(new WebAuthError(403, CLOSED_BETA_DENIAL));

    const response = await memory(
      request("/api/dashboards/memory?workspaceId=ws_query&projectId=proj_query")
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: CLOSED_BETA_DENIAL, failure: expectedPublicFailure("POLICY_BLOCKED", CLOSED_BETA_DENIAL, "This account is not authorized for this route; ask the operator to review access.") });
    expect(mocks.memoryDashboard).not.toHaveBeenCalled();
  });

  it("keeps demo dashboard requests available when the web scope resolver accepts demo scope", async () => {
    mocks.getRequestDbClient.mockResolvedValueOnce({ kind: "demo" });
    mocks.requireWebScope.mockResolvedValueOnce({ source: "demo", workspaceId: "ws_demo", projectId: "proj_serai" });
    const response = await memory(request("/api/dashboards/memory?workspaceId=ws_demo&projectId=proj_serai"));
    expect(response.status).toBe(200);
    expect(mocks.memoryDashboard).toHaveBeenCalledWith({ workspaceId: "ws_demo", projectId: "proj_serai" });
  });

  it("forwards activity filters to the run timeline DAO", async () => {
    await activity(
      request(
        "/api/dashboards/activity?workspaceId=ws_query&projectId=proj_query&actorId=agent_1&runId=run_1&sessionId=sess_1&surface=web&sinceSequence=7&limit=999"
      )
    );
    expect(mocks.runTimeline).toHaveBeenCalledWith({
      workspaceId: "ws_query",
      projectId: "proj_query",
      actorId: "agent_1",
      runId: "run_1",
      sessionId: "sess_1",
      surface: "web",
      sinceSequence: 7,
      limit: 500
    });
  });

  // The activity cursor follows the war room snapshot rule: a nonnegative integer or absent. It
  // used to go through Number(), so a malformed value read as "no cursor" and returned everything.
  describe("activity sinceSequence", () => {
    const activityUrl = (query: string) => `/api/dashboards/activity?workspaceId=ws_query&projectId=proj_query${query}`;

    it.each([
      ["abc"],
      ["-1"],
      ["1.5"],
      ["1e3"],
      ["0x10"],
      [""],
      ["   "],
      ["9007199254740993"],
      ["-0"],
      ["+1"],
      [" 42"],
      ["NaN"],
      ["Infinity"]
    ])("answers a malformed sinceSequence (case %#) with a fixed 400 before auth and the DAO", async (raw) => {
      const response = await activity(request(activityUrl(`&sinceSequence=${encodeURIComponent(raw)}`)));

      expect(response.status).toBe(400);
      expect(await response.text()).toBe('{"error":"sinceSequence must be a nonnegative integer."}');
      expect(mocks.runTimeline).not.toHaveBeenCalled();
      expect(mocks.getRequestDbClient).not.toHaveBeenCalled();
      expect(mocks.requireWebScope).not.toHaveBeenCalled();
      expect(mocks.authorizeWebViewer).not.toHaveBeenCalled();
    });

    it.each([
      ["0", 0],
      ["42", 42],
      ["9007199254740991", Number.MAX_SAFE_INTEGER]
    ])("passes sinceSequence=%j to the DAO as the number %d", async (raw, expected) => {
      const response = await activity(request(activityUrl(`&sinceSequence=${raw}`)));

      expect(response.status).toBe(200);
      expect(mocks.runTimeline).toHaveBeenCalledTimes(1);
      expect(mocks.runTimeline.mock.calls[0]![0].sinceSequence).toBe(expected);
    });

    it("passes an absent sinceSequence to the DAO as undefined and still authorizes", async () => {
      const response = await activity(request(activityUrl("")));

      expect(response.status).toBe(200);
      expect(mocks.authorizeWebViewer).toHaveBeenCalledTimes(1);
      expect(mocks.runTimeline.mock.calls[0]![0]).toHaveProperty("sinceSequence", undefined);
    });
  });

  it("composes the agents, tools, and automations dashboards", async () => {
    await agents(request("/api/dashboards/agents?workspaceId=ws_query&projectId=proj_query&actorId=agent_1"));
    expect(mocks.controlPlaneOverview).toHaveBeenCalledWith({ workspaceId: "ws_query", projectId: "proj_query" });
    expect(mocks.delegationInbox).toHaveBeenCalledWith({ workspaceId: "ws_query", projectId: "proj_query", actorId: "agent_1" });

    const toolsResponse = await tools(request("/api/dashboards/tools?workspaceId=ws_query&projectId=proj_query&actorId=agent_1"));
    expect(mocks.extensionsDashboard).toHaveBeenCalledWith({ workspaceId: "ws_query", projectId: "proj_query", actorId: "agent_1" });
    // trustPresets + operatingMode read the scope only (no actorId); extensions gets the actorId.
    expect(mocks.operatingMode).toHaveBeenCalledWith({ workspaceId: "ws_query", projectId: "proj_query" });
    expect((await toolsResponse.json()).data).toEqual({
      extensions: { rows: [] },
      trustPresets: [{ id: "preset_1" }],
      operatingMode: { workspace: { scope: "workspace", mode: "standard", implicit: true }, project: null }
    });

    await automations(
      request(
        "/api/dashboards/automations?workspaceId=ws_query&projectId=proj_query&actorId=agent_1&sourceProvider=github&sourceEvent=push&status=active&managedBy=code&kind=webhook&surface=codex&inboundStatus=queued&orphaned=true"
      )
    );
    expect(mocks.triggerDashboard).toHaveBeenCalledWith({
      workspaceId: "ws_query",
      projectId: "proj_query",
      actorId: "agent_1",
      sourceProvider: "github",
      sourceEvent: "push",
      status: "active",
      managedBy: "code",
      kind: "webhook",
      surface: "codex",
      inboundStatus: "queued",
      orphaned: true,
      limit: undefined
    });
    expect(mocks.workflowsDashboard).toHaveBeenCalledWith({ workspaceId: "ws_query", projectId: "proj_query", actorId: "agent_1", surface: "codex" });
  });

  it("surfaces an operating-mode Result error from the tools route", async () => {
    mocks.operatingMode.mockResolvedValueOnce({ kind: "error", message: "Could not resolve workspace scope." });
    const response = await tools(request("/api/dashboards/tools?workspaceId=ws_query&projectId=proj_query"));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Could not resolve workspace scope.", failure: expectedPublicFailure("STORE_HYDRATION_FAILED", "Could not resolve workspace scope.") });
  });

  it("normalizes document, graph, and project query params", async () => {
    await documents(request("/api/dashboards/documents?workspaceId=ws_query&projectId=proj_query&status=archived"));
    expect(mocks.documentsDashboard).toHaveBeenCalledWith({ workspaceId: "ws_query", projectId: "proj_query", status: "archived" });

    await documentsGraph(request("/api/dashboards/documents-graph?workspaceId=ws_query&projectId=proj_query&focusDocumentId=doc_1"));
    expect(mocks.documentGraph).toHaveBeenCalledWith({ workspaceId: "ws_query", projectId: "proj_query", focusDocumentId: "doc_1" });

    await graph(request("/api/dashboards/graph?workspaceId=ws_query&projectId=proj_query&includeLive=0&actorId=agent_1"));
    expect(mocks.graphSnapshot).toHaveBeenCalledWith({ workspaceId: "ws_query", projectId: "proj_query", includeLive: false, actorId: "agent_1" });

    await projects(request("/api/dashboards/projects?workspaceId=ws_query&limit=5000"));
    expect(mocks.projects).toHaveBeenCalledWith({ workspaceId: "ws_query", limit: 1000 });
  });
});


describe("scratchpad dashboard history selector", () => {
  it.each(["all", "active", "resolved", "wontfix", "triaged", "open"])("passes the %s selector through the legacy dashboard endpoint", async (status) => {
    await scratchpad(new Request(`http://localhost/api/dashboards/scratchpad?workspaceId=ws_demo&projectId=proj_serai&status=${status}`));
    expect(mocks.scratchpadDashboard).toHaveBeenCalledWith(expect.objectContaining({ status }));
  });

  it.each(["executed", "bogus", ""])("drops the non-selector %s and falls back to the active default", async (status) => {
    await scratchpad(new Request(`http://localhost/api/dashboards/scratchpad?workspaceId=ws_demo&projectId=proj_serai&status=${status}`));
    expect(mocks.scratchpadDashboard).toHaveBeenCalledWith(expect.objectContaining({ status: undefined }));
  });
});
