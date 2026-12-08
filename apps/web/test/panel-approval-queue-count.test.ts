import { createElement } from "react";
import { describe, expect, it } from "vitest";
import { PanelApprovalQueue, pendingApprovalCount } from "../components/panels/panel-approval-queue";
import type { ApprovalSummaryRow } from "../lib/dao/control-plane-overview";
import { renderWithHubProviders } from "./helpers/render-with-hub-providers";

// L22 regression: the footer used totalPending = Math.max(pendingCount, livePending). Because the
// server's pendingCount is always >= the number of visible pending rows, Math.max always returned
// pendingCount and the optimistic decrement on approve/reject was a no-op (the amber dot never
// cleared until a refetch). The fix subtracts the count of rows resolved this session, never below 0.

type Decision = "pending" | "approved" | "rejected" | "expired";

function row(overrides: Partial<ApprovalSummaryRow> = {}): ApprovalSummaryRow {
  return {
    id: "a",
    workspaceId: "ws-test",
    projectId: "proj-test",
    agentId: "agent_codex",
    agentSurface: "codex",
    toolName: "github.push_branch",
    riskLevel: "write",
    status: "pending",
    details: "",
    requestedMinAgo: 2,
    ...overrides
  };
}

describe("pendingApprovalCount", () => {
  it.each<[string, ApprovalSummaryRow[], Record<string, Decision>, number, number]>([
    ["no local decision -> server total unchanged", [row()], { a: "pending" }, 1, 1],
    ["one pending approved locally -> decrements (old Math.max kept it at 1)", [row()], { a: "approved" }, 1, 0],
    ["one pending rejected locally -> decrements", [row()], { a: "rejected" }, 1, 0],
    ["server total exceeds visible rows, one resolved -> total minus one", [row()], { a: "approved" }, 5, 4],
    [
      "two visible, one resolved -> minus one",
      [row({ id: "a" }), row({ id: "b" })],
      { a: "approved", b: "pending" },
      3,
      2
    ],
    [
      "both visible resolved -> minus two",
      [row({ id: "a" }), row({ id: "b" })],
      { a: "approved", b: "rejected" },
      4,
      2
    ],
    ["never goes negative", [row()], { a: "approved" }, 0, 0],
    [
      "a row that loaded already-resolved is not double-subtracted",
      [row({ status: "approved" })],
      { a: "approved" },
      4,
      4
    ],
    ["missing decision entry treated as pending", [row()], {}, 2, 2]
  ])("%s", (_label, rows, decisions, pendingCount, expected) => {
    expect(pendingApprovalCount(rows, decisions, pendingCount)).toBe(expected);
  });
});

// React SSR inserts `<!-- -->` markers between adjacent text/expression nodes
// (e.g. `1<!-- --> pending approvals`), so strip them before substring assertions.
function footerText(html: string): string {
  return html.replace(/<!--.*?-->/g, "");
}

describe("PanelApprovalQueue footer (SSR initial render under real providers)", () => {
  it("shows the amber dot and the pending count for an unresolved queue", () => {
    const html = renderWithHubProviders(createElement(PanelApprovalQueue, { rows: [row()], pendingCount: 1 }));
    expect(footerText(html)).toContain("1 pending approvals");
    expect(html).toContain("bg-amber-500");
    expect(html).not.toContain("bg-emerald-500");
  });

  it("shows the emerald dot and zero when there is nothing pending", () => {
    const html = renderWithHubProviders(
      createElement(PanelApprovalQueue, { rows: [row({ status: "approved" })], pendingCount: 0 })
    );
    expect(footerText(html)).toContain("0 pending approvals");
    expect(html).toContain("bg-emerald-500");
    expect(html).not.toContain("bg-amber-500");
  });
});
