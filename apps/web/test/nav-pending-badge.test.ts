import { createElement } from "react";
import { describe, expect, it } from "vitest";
import { NavPendingBadge, pendingApprovalNavCount } from "../components/app-shell/nav-pending-badge";
import type { ApprovalDashboard, ApprovalDashboardRow } from "../lib/dao/dashboard";
import { navAreas, navItems } from "../lib/nav";
import { createTestQueryClient, renderWithHubProviders, seedDashboard } from "./helpers/render-with-hub-providers";

function approvalRow(overrides: Partial<ApprovalDashboardRow> = {}): ApprovalDashboardRow {
  return {
    id: "a",
    workspaceId: "ws-test",
    actorId: "agent_codex",
    toolName: "github.push_branch",
    agentDisplayName: "Codex",
    riskLevel: "write",
    status: "pending",
    reason: "ship skeleton",
    requestedAt: "2026-06-12T08:00:00.000Z",
    inspectionReasons: [],
    requestedMinAgo: 2,
    ...overrides
  };
}

describe("pendingApprovalNavCount", () => {
  it("prefers the DAO's paged pendingApprovals length", () => {
    const dashboard: ApprovalDashboard = {
      source: "demo",
      viewerCanDecide: true,
      approvals: [],
      pendingApprovals: [approvalRow({ id: "p1" }), approvalRow({ id: "p2" }), approvalRow({ id: "p3" })]
    };
    expect(pendingApprovalNavCount(dashboard)).toBe(3);
  });

  it("falls back to filtering the union when pendingApprovals is absent (older payload)", () => {
    const dashboard: ApprovalDashboard = {
      source: "demo",
      viewerCanDecide: true,
      approvals: [
        approvalRow({ id: "p1", status: "pending" }),
        approvalRow({ id: "h1", status: "approved" }),
        approvalRow({ id: "p2", status: "pending" })
      ]
    };
    expect(pendingApprovalNavCount(dashboard)).toBe(2);
  });

  it("returns 0 for an undefined dashboard and an empty queue", () => {
    expect(pendingApprovalNavCount(undefined)).toBe(0);
    expect(pendingApprovalNavCount({
      source: "demo",
      viewerCanDecide: true,
      approvals: [],
      pendingApprovals: []
    })).toBe(0);
  });
});

describe("NavPendingBadge (approvals-pending, seeded cache)", () => {
  it("renders the pending count from the shared approvals dashboard query", () => {
    const client = createTestQueryClient();
    seedDashboard(client, "approvals", {
      source: "demo",
      viewerCanDecide: true,
      approvals: [],
      pendingApprovals: [approvalRow({ id: "p1" }), approvalRow({ id: "p2" })]
    } satisfies ApprovalDashboard);

    const html = renderWithHubProviders(createElement(NavPendingBadge, { kind: "approvals-pending" }), { client });
    expect(html).toContain("2 pending approvals");
    expect(html).toContain("bg-amber-500");
    expect(html).toContain(">2<");
  });

  it("caps the displayed count at 99+", () => {
    const client = createTestQueryClient();
    seedDashboard(client, "approvals", {
      source: "demo",
      viewerCanDecide: true,
      approvals: [],
      pendingApprovals: Array.from({ length: 130 }, (_, i) => approvalRow({ id: `p${i}` }))
    } satisfies ApprovalDashboard);

    const html = renderWithHubProviders(createElement(NavPendingBadge, { kind: "approvals-pending" }), { client });
    expect(html).toContain("99+");
  });

  it("renders nothing when there is nothing pending", () => {
    const client = createTestQueryClient();
    seedDashboard(client, "approvals", {
      source: "demo",
      viewerCanDecide: true,
      approvals: [approvalRow({ id: "h1", status: "approved" })],
      pendingApprovals: []
    } satisfies ApprovalDashboard);

    const html = renderWithHubProviders(createElement(NavPendingBadge, { kind: "approvals-pending" }), { client });
    expect(html).not.toContain("pending approvals");
    expect(html).not.toContain("bg-amber-500");
  });
});

describe("nav Approvals facet badge marker", () => {
  it("marks the Approvals facet so the renderer hydrates the pending count", () => {
    const approvals = navItems.find((item) => item.href.endsWith("/approvals"));
    expect(approvals?.badge).toBe("approvals-pending");
  });

  it("is the only facet carrying the pending-approvals badge", () => {
    const withBadge = navAreas
      .flatMap((area) => area.children)
      .filter((leaf) => leaf.badge === "approvals-pending")
      .map((leaf) => leaf.label);
    expect(withBadge).toEqual(["Approvals"]);
  });
});
