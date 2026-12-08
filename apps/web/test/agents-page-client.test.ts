import { createElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AgentsPageClient } from "../app/app/agents/page-client";
import type { ControlPlaneOverview } from "../lib/dao/control-plane-overview";
import type { DelegationQuestionInbox, DelegationQuestionRow } from "../lib/dao/delegation-messages";
import { renderWithHubProviders, testHubScope } from "./helpers/render-with-hub-providers";

const { queryMock } = vi.hoisted(() => ({
  queryMock: vi.fn()
}));

vi.mock("next/link", () => ({
  default: ({ href, children, className }: { href: string; children: ReactNode; className?: string }) =>
    createElement("a", { href, className }, children)
}));

vi.mock("../lib/query/hooks", () => ({
  useDashboardQuery: (...args: unknown[]) => queryMock(...args)
}));

type AgentsDashboardPayload = {
  overview: ControlPlaneOverview;
  delegationInbox: DelegationQuestionInbox;
};

const overview: ControlPlaneOverview = {
  source: "supabase",
  workspaceId: testHubScope.workspaceId,
  workspaceName: "Ops Workspace",
  projectId: testHubScope.projectId ?? undefined,
  projectName: "Ops Project",
  agentSessions: {
    rows: [
      {
        id: "session_codex",
        agentId: "agent_codex",
        displayName: "Codex",
        surface: "codex",
        runtimeFamily: "coding-agent",
        connectionMode: "cli",
        activity: "shipping web lane",
        isLive: true,
        lastSeenMinAgo: 2
      }
    ],
    liveCount: 1,
    total: 1
  },
  contextBundle: {
    scope: "Global + Project",
    tiles: [{ id: "memory", label: "Memory", value: "3", updatedMinAgo: 4 }]
  },
  approvalQueue: {
    rows: [
      {
        id: "approval_ship",
        workspaceId: testHubScope.workspaceId,
        projectId: testHubScope.projectId ?? undefined,
        agentId: "agent_codex",
        agentSurface: "codex",
        toolName: "github.push_branch",
        riskLevel: "write",
        status: "pending",
        details: "Ship lane output.",
        requestedMinAgo: 5
      }
    ],
    pendingCount: 1
  },
  receiptLedger: {
    rows: [
      {
        id: "receipt_note",
        hash: "hash_agent_panel_123456",
        actorId: "agent_codex",
        actorSurface: "codex",
        toolName: "hub.task.note",
        scope: "project",
        status: "executed",
        ageMinAgo: 1
      }
    ],
    total: 1
  },
  skillForge: {
    candidate: null,
    stats: [{ label: "Review Mode", value: "Active" }]
  },
  versionControl: {
    stats: [{ label: "Tracked Kinds", value: "2", detail: "memories, docs" }],
    checkpoints: [],
    activity: [],
    latestHash: ""
  },
  integrationRouter: {
    rows: [],
    allHealthy: false,
    lastCheckedMinAgo: 0
  }
};

const delegationQuestion: DelegationQuestionRow = {
  id: "question_ship",
  workspaceId: testHubScope.workspaceId,
  projectId: testHubScope.projectId ?? undefined,
  taskId: "task_ship",
  runId: "run_ship",
  body: "Ship or pause?",
  options: ["ship", "pause"],
  proposedDefault: "ship",
  authorActorId: "agent_codex",
  authorSurface: "codex",
  askedMinAgo: 3
};

const payload: AgentsDashboardPayload = {
  overview,
  delegationInbox: {
    rows: [delegationQuestion],
    pendingCount: 1
  }
};

function renderPage(scope = testHubScope): string {
  return renderWithHubProviders(createElement(AgentsPageClient), {
    scope,
    workspaceIds: scope.workspaceId ? [scope.workspaceId] : []
  });
}

describe("AgentsPageClient", () => {
  beforeEach(() => {
    queryMock.mockReset();
    queryMock.mockReturnValue({ isPending: false, isError: false, data: { data: payload } });
  });

  it("renders the missing-workspace state instead of a permanent skeleton", () => {
    const html = renderPage({ workspaceId: "", projectId: null });

    expect(html).toContain("Workspace scope is required.");
    expect(html).not.toContain("data-serai-route-loading");
  });

  it("renders the route skeleton while the agents dashboard is pending", () => {
    queryMock.mockReturnValue({ isPending: true, isError: false });

    const html = renderPage();

    expect(queryMock).toHaveBeenCalledWith("agents", {
      workspaceId: testHubScope.workspaceId,
      projectId: testHubScope.projectId
    });
    expect(html).toContain("Agent Control Plane");
    expect(html).toContain('data-serai-route-loading="true"');
    expect(html).not.toContain("Live state unavailable");
  });

  it("renders the data-state panel when the agents dashboard errors", () => {
    queryMock.mockReturnValue({
      isPending: false,
      isError: true,
      error: new Error("PostgREST failed: relation agent_sessions is unavailable")
    });

    const html = renderPage();

    expect(html).toContain("Live state unavailable");
    expect(html).toContain("Live data unavailable.");
    expect(html).toContain("PostgREST failed: relation agent_sessions is unavailable");
  });

  it("renders the populated command panels from the agents dashboard payload", () => {
    const html = renderPage();

    expect(html).toContain("Live state");
    expect(html).toContain("Codex");
    expect(html).toContain("github.push_branch");
    expect(html).toContain("hub.task.note");
    expect(html).toContain("Ship or pause?");
    expect(html).toContain("Review Mode");
  });

  it("renders delegation inbox failure as an explicit unknown state, never zero pending", () => {
    queryMock.mockReturnValue({
      isPending: false,
      isError: false,
      data: {
        data: {
          ...payload,
          delegationInbox: { rows: [], pendingCount: 0, error: "runtime store unavailable" }
        }
      }
    });

    const html = renderPage().replaceAll("<!-- -->", "");

    expect(html).toContain("Delegate questions unavailable. Pending work may still exist.");
    expect(html).toContain("Pending count unavailable");
    expect(html).not.toContain("0 delegate questions waiting");
  });
});
