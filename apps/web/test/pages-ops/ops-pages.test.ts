import { createElement, type ReactElement } from "react";
import { renderToString } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { HubScopeProvider } from "../../components/app-shell/hub-scope-context";
import {
  invalidateApprovalDecisionDashboards,
  invalidateDelegationQuestionDashboards
} from "../../components/panels/dashboard-invalidations";
import { AgentsPageClient } from "../../app/app/agents/page-client";
import { ApprovalsPageClient } from "../../app/app/approvals/page-client";
import { CommandCenterPageClient } from "../../app/app/command-center/page-client";
import { ReceiptsPageClient } from "../../app/app/receipts/page-client";
import type { AgentsDashboard } from "../../lib/dao/agents";
import type { ControlPlaneOverview } from "../../lib/dao/control-plane-overview";
import type { ApprovalDashboard, ReceiptDashboard } from "../../lib/dao/dashboard";
import type { DashboardDomain, HubScopeKey } from "../../lib/query/keys";
import { hubKeys } from "../../lib/query/keys";

vi.mock("next/link", () => ({
  default: ({ href, children, className }: { href: string; children: React.ReactNode; className?: string }) =>
    createElement("a", { href, className }, children)
}));

const scope: HubScopeKey = { workspaceId: "ws_ops", projectId: "proj_ops" };

function envelope<T>(data: T) {
  return {
    data,
    meta: {
      generatedAt: "2026-06-12T12:00:00.000Z",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId
    }
  };
}

function queryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false }
    }
  });
}

function renderWithCache(element: ReactElement, seeds: Array<[DashboardDomain, unknown]>, testScope: HubScopeKey = scope) {
  const client = queryClient();
  for (const [domain, data] of seeds) {
    client.setQueryData(hubKeys.dashboard(testScope, domain), envelope(data));
  }
  return renderToString(
    createElement(
      QueryClientProvider,
      { client },
      createElement(
        HubScopeProvider,
        {
          defaultWorkspaceId: testScope.workspaceId,
          defaultProjectId: testScope.projectId ?? null,
          workspaceIds: testScope.workspaceId ? [testScope.workspaceId] : [],
          children: element
        }
      )
    )
  );
}

function renderWithoutWorkspace(element: ReactElement) {
  const client = queryClient();
  return renderToString(
    createElement(
      QueryClientProvider,
      { client },
      createElement(
        HubScopeProvider,
        {
          defaultWorkspaceId: null,
          defaultProjectId: null,
          workspaceIds: [],
          children: element
        }
      )
    )
  );
}

const overview: ControlPlaneOverview = {
  source: "supabase",
  workspaceId: scope.workspaceId,
  workspaceName: "Ops Workspace",
  projectId: scope.projectId ?? undefined,
  projectName: "Ops Project",
  agentSessions: {
    rows: [
      {
        id: "session_1",
        agentId: "agent_1",
        displayName: "Claude Code",
        surface: "claude-code",
        runtimeFamily: "claude",
        connectionMode: "mcp",
        activity: "reviewing",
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
        id: "approval_1",
        workspaceId: scope.workspaceId,
        projectId: scope.projectId ?? undefined,
        agentId: "agent_1",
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
        id: "receipt_1",
        hash: "hash_123456",
        actorId: "agent_1",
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

const approvalsDashboard: ApprovalDashboard = {
  source: "supabase",
  viewerCanDecide: true,
  approvals: [
    {
      id: "approval_1",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId ?? undefined,
      actorId: "agent_1",
      toolName: "github.push_branch",
      agentDisplayName: "Codex",
      riskLevel: "write",
      status: "pending",
      surface: "codex",
      sessionId: "session_approval_1",
      runId: "run_approval_1",
      reason: "Ship lane output.",
      requestHash: "request_hash_1234567890abcdef",
      inputHash: "input_hash_1234567890abcdef",
      policyReason: "Owner gate required before pushing the lane output.",
      requestReceiptId: "receipt_request_1",
      decisionReceiptId: "receipt_decision_1",
      consumedReceiptId: "receipt_consumed_1",
      inspectionSummary: { recommendedAction: "review", maxSeverity: "medium", resultCount: 1 },
      requestedAt: "2026-06-12T11:55:00.000Z",
      inspectionReasons: [
        {
          inspector: "policy",
          severity: "medium",
          signal: "write-risk",
          reason: "External write risk needs operator confirmation.",
          redactedEvidence: []
        }
      ],
      requestedMinAgo: 5
    }
  ]
};

const receiptsDashboard: ReceiptDashboard = {
  source: "supabase",
  receipts: [
    {
      id: "receipt_1",
      hash: "hash_123456",
      actorId: "agent_1",
      actorDisplayName: "Codex",
      actorSurface: "codex",
      toolName: "hub.task.note",
      scope: "project",
      status: "executed",
      ageMinAgo: 1
    }
  ],
  total: 1
};

const agentsDashboard: AgentsDashboard = {
  source: "supabase",
  workspaceId: scope.workspaceId,
  agents: []
};

describe("ops dashboard client pages", () => {
  it("renders the agents control plane from the dashboard cache", () => {
    const html = renderWithCache(createElement(AgentsPageClient), [
      [
        "agents",
        {
          overview,
          delegationInbox: {
            rows: [
              {
                id: "question_1",
                workspaceId: scope.workspaceId,
                projectId: scope.projectId ?? undefined,
                taskId: "task_1",
                runId: "run_1",
                body: "Ship or pause?",
                options: ["ship", "pause"],
                proposedDefault: "ship",
                askedMinAgo: 3
              }
            ],
            pendingCount: 1
          }
        }
      ]
    ]);

    expect(html).toContain("Agent Control Plane");
    expect(html).toContain("Claude Code");
    expect(html).toContain("github.push_branch");
    expect(html).toContain("Ship or pause?");
  });

  it("renders the command-center first-run branch from the command-center cache", () => {
    // E3: the setup-progress payload is folded into the command-center envelope. Demo setup bypasses
    // the wizard and the zero-agent live workspace still guides to connect.
    const html = renderWithCache(createElement(CommandCenterPageClient), [
      ["command-center", { agents: agentsDashboard, setup: { source: "demo", activationComplete: false } }]
    ]);

    expect(html).toContain("Connect your first agent");
    expect(html).toContain("receipt ledger");
    expect(html).not.toContain("Your workspace at a glance");
  });

  it("renders approvals and receipts from cached dashboard envelopes", () => {
    const approvalsHtml = renderWithCache(createElement(ApprovalsPageClient), [["approvals", approvalsDashboard]]);
    const receiptsHtml = renderWithCache(createElement(ReceiptsPageClient), [["receipts", receiptsDashboard]]);

    expect(approvalsHtml).toContain("Pending requests");
    expect(approvalsHtml).toContain("newest 200 approval records");
    expect(approvalsHtml).toContain("github.push_branch");
    expect(receiptsHtml).toContain("Latest 50 receipts");
    expect(receiptsHtml).toContain("hash_123456");
  });

  it.each([
    ["owner", true],
    ["admin", true],
    ["editor", false],
    ["operator", false],
    ["viewer", false]
  ] as const)("renders payload-derived decision controls for the %s role", (_role, viewerCanDecide) => {
    const roleDashboard = { ...approvalsDashboard, viewerCanDecide };
    const html = renderWithCache(createElement(ApprovalsPageClient), [["approvals", roleDashboard]]);

    expect(html).toContain("Pending");
    if (viewerCanDecide) {
      expect(html).toContain("Decision note (optional)");
      expect(html).toContain("Approve");
      expect(html).toContain("Deny");
    } else {
      expect(html).toContain("Only an owner or admin seat can decide approval requests.");
      expect(html).not.toContain("Decision note (optional)");
    }
  });

  it("exposes full approval values in the expandable inspection trace", () => {
    const html = renderWithCache(createElement(ApprovalsPageClient), [["approvals", approvalsDashboard]]);

    expect(html).toContain('title="github.push_branch"');
    expect(html).toContain('title="Ship lane output."');
    expect(html).toContain('title="agent_1"');
    expect(html).toContain("Inspect full trace");
    expect(html).toContain("input_hash_1234567890abcdef");
    expect(html).toContain("request_hash_1234567890abcdef");
    expect(html).toContain("session_approval_1");
    expect(html).toContain("run_approval_1");
    expect(html).toContain("Owner gate required before pushing the lane output.");
    expect(html).toContain("1 signal · review · medium");
    expect(html).toContain("policy");
    expect(html).toContain("External write risk needs operator confirmation.");
  });

  it("renders an empty row for an approval queue with no requests", () => {
    const html = renderWithCache(createElement(ApprovalsPageClient), [
      ["approvals", {
        source: "supabase",
        viewerCanDecide: true,
        approvals: []
      } satisfies ApprovalDashboard]
    ]).replaceAll("<!-- -->", "");

    expect(html).toContain("Pending requests");
    expect(html).toContain("No pending approval requests appear in the latest 200 records.");
    expect(html).toContain("colSpan=\"7\"");
    expect(html).toContain("0 shown");
  });

  it("defaults to pending-only while offering the bounded recent history", () => {
    const pending = approvalsDashboard.approvals[0]!;
    const html = renderWithCache(createElement(ApprovalsPageClient), [
      [
        "approvals",
        {
          ...approvalsDashboard,
          approvals: [pending, { ...pending, id: "approval_resolved", toolName: "github.merge_branch", status: "approved" }]
        }
      ]
    ]).replaceAll("<!-- -->", "");

    expect(html).toContain("github.push_branch");
    expect(html).not.toContain("github.merge_branch");
    // The status filter subsumed the old pending/history toggle: pending-only stays the
    // default selection and terminal history is reachable by widening the status filter.
    expect(html).toContain('aria-label="Filter approvals by status"');
    expect(html).toContain('<option value="pending" selected="">Pending</option>');
    expect(html).toContain("1 pending in latest 200");
  });

  it("renders explicit missing-workspace states instead of permanent skeletons", () => {
    for (const PageClient of [
      AgentsPageClient,
      CommandCenterPageClient,
      ApprovalsPageClient,
      ReceiptsPageClient
    ]) {
      const html = renderWithoutWorkspace(createElement(PageClient));

      expect(html).toContain("Workspace scope is required.");
      expect(html).not.toContain("data-serai-route-loading");
    }
  });
});

describe("ops dashboard mutation invalidation", () => {
  it("invalidates every dashboard affected by approval decisions", async () => {
    const invalidateQueries = vi.fn(async (_input?: { queryKey?: unknown }) => undefined);

    await invalidateApprovalDecisionDashboards({ invalidateQueries: invalidateQueries as QueryClient["invalidateQueries"] }, scope);

    expect(invalidateQueries).toHaveBeenCalledTimes(4);
    expect(invalidateQueries.mock.calls.map(([call]) => call?.queryKey)).toEqual([
      hubKeys.dashboard(scope, "approvals"),
      hubKeys.dashboard(scope, "agents"),
      hubKeys.dashboard(scope, "command-center"),
      hubKeys.dashboard(scope, "receipts")
    ]);
  });

  it("invalidates agents and command-center after delegate answers", async () => {
    const invalidateQueries = vi.fn(async (_input?: { queryKey?: unknown }) => undefined);

    await invalidateDelegationQuestionDashboards({ invalidateQueries: invalidateQueries as QueryClient["invalidateQueries"] }, scope);

    expect(invalidateQueries).toHaveBeenCalledTimes(2);
    expect(invalidateQueries.mock.calls.map(([call]) => call?.queryKey)).toEqual([
      hubKeys.dashboard(scope, "agents"),
      hubKeys.dashboard(scope, "command-center")
    ]);
  });
});
