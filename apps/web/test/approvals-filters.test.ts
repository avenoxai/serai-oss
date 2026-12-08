import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  ApprovalsFilters,
  DEFAULT_APPROVAL_FILTERS,
  approvalFiltersAreDefault,
  deriveApprovalAgentOptions,
  filterApprovalRows,
  type ApprovalFilterRow,
  type ApprovalFilters
} from "../app/app/approvals/approvals-filters";

// The filters narrow the already-fetched dashboard rows client-side (DAO/query untouched).
// These pin: (1) the pure filter over each dimension, (2) the order-preserving pending-first
// default, (3) the derived agent option list, and (4) the controlled component's render.

function row(overrides: Partial<ApprovalFilterRow> = {}): ApprovalFilterRow {
  return {
    status: "pending",
    riskLevel: "write",
    actorId: "agent_codex",
    agentDisplayName: "Codex",
    ...overrides
  };
}

const sample: ApprovalFilterRow[] = [
  row({ status: "pending", riskLevel: "write", actorId: "agent_codex", agentDisplayName: "Codex" }),
  row({ status: "pending", riskLevel: "destructive", actorId: "agent_opus", agentDisplayName: "Opus" }),
  row({ status: "approved", riskLevel: "external", actorId: "agent_codex", agentDisplayName: "Codex" }),
  row({ status: "rejected", riskLevel: "read", actorId: "agent_opus", agentDisplayName: "Opus" }),
  row({ status: "expired", riskLevel: "write", actorId: "agent_cli", agentDisplayName: "CLI" })
];

describe("DEFAULT_APPROVAL_FILTERS", () => {
  it("defaults to a pending-first, unfiltered-risk, all-agents view", () => {
    expect(DEFAULT_APPROVAL_FILTERS).toEqual({ status: "pending", risk: "all", agent: "all" });
  });

  it("returns only the pending rows under the default, preserving input order", () => {
    const out = filterApprovalRows(sample, DEFAULT_APPROVAL_FILTERS);
    expect(out.map((r) => r.status)).toEqual(["pending", "pending"]);
    // order preserved: codex pending before opus pending
    expect(out.map((r) => r.actorId)).toEqual(["agent_codex", "agent_opus"]);
  });
});

describe("filterApprovalRows — status dimension", () => {
  it.each<[ApprovalFilters["status"], number]>([
    ["all", 5],
    ["pending", 2],
    ["approved", 1],
    ["rejected", 1],
    ["expired", 1]
  ])("status=%s keeps %d rows", (status, expected) => {
    expect(filterApprovalRows(sample, { status, risk: "all", agent: "all" })).toHaveLength(expected);
  });
});

describe("filterApprovalRows — risk dimension", () => {
  it.each<[ApprovalFilters["risk"], number]>([
    ["all", 5],
    ["read", 1],
    ["write", 2],
    ["external", 1],
    ["destructive", 1]
  ])("risk=%s keeps %d rows", (risk, expected) => {
    expect(filterApprovalRows(sample, { status: "all", risk, agent: "all" })).toHaveLength(expected);
  });
});

describe("filterApprovalRows — agent dimension", () => {
  it("filters to a single actorId", () => {
    const out = filterApprovalRows(sample, { status: "all", risk: "all", agent: "agent_codex" });
    expect(out).toHaveLength(2);
    expect(out.every((r) => r.actorId === "agent_codex")).toBe(true);
  });

  it("falls back to agentId when actorId is absent (ApprovalSummaryRow shape)", () => {
    const rows: ApprovalFilterRow[] = [
      { status: "pending", riskLevel: "write", agentId: "agent_summary" },
      { status: "pending", riskLevel: "write", agentId: "agent_other" }
    ];
    expect(filterApprovalRows(rows, { status: "all", risk: "all", agent: "agent_summary" })).toHaveLength(1);
  });
});

describe("filterApprovalRows — combined dimensions", () => {
  it("intersects status + risk + agent (AND semantics)", () => {
    const out = filterApprovalRows(sample, { status: "pending", risk: "destructive", agent: "agent_opus" });
    expect(out).toHaveLength(1);
    expect(out[0]?.status).toBe("pending");
    expect(out[0]?.riskLevel).toBe("destructive");
  });

  it("returns an empty array when nothing matches (never throws)", () => {
    expect(filterApprovalRows(sample, { status: "approved", risk: "destructive", agent: "all" })).toEqual([]);
    expect(filterApprovalRows([], DEFAULT_APPROVAL_FILTERS)).toEqual([]);
  });
});

describe("deriveApprovalAgentOptions", () => {
  it("dedupes by agent key and sorts by label", () => {
    expect(deriveApprovalAgentOptions(sample)).toEqual([
      { value: "agent_cli", label: "CLI" },
      { value: "agent_codex", label: "Codex" },
      { value: "agent_opus", label: "Opus" }
    ]);
  });

  it("uses the agent key as the label when no display name is present", () => {
    const rows: ApprovalFilterRow[] = [{ status: "pending", riskLevel: "read", actorId: "agent_bare" }];
    expect(deriveApprovalAgentOptions(rows)).toEqual([{ value: "agent_bare", label: "agent_bare" }]);
  });

  it("returns an empty list for no rows", () => {
    expect(deriveApprovalAgentOptions([])).toEqual([]);
  });
});

describe("approvalFiltersAreDefault", () => {
  it("is true only for the exact default triple", () => {
    expect(approvalFiltersAreDefault(DEFAULT_APPROVAL_FILTERS)).toBe(true);
    expect(approvalFiltersAreDefault({ status: "all", risk: "all", agent: "all" })).toBe(false);
    expect(approvalFiltersAreDefault({ status: "pending", risk: "write", agent: "all" })).toBe(false);
  });
});

describe("ApprovalsFilters (controlled render)", () => {
  it("renders every status + risk option and the derived agent options with the current selection", () => {
    const html = renderToString(
      createElement(ApprovalsFilters, {
        rows: sample,
        value: { status: "pending", risk: "write", agent: "agent_codex" },
        onChange: () => undefined,
        resultCount: 2
      })
    );
    // status options
    for (const label of ["All statuses", "Pending", "Approved", "Rejected", "Expired"]) {
      expect(html).toContain(label);
    }
    // risk options
    for (const label of ["All risk", "Read", "Write", "External", "Destructive"]) {
      expect(html).toContain(label);
    }
    // agent options derived from rows
    expect(html).toContain("All agents");
    expect(html).toContain("Codex");
    expect(html).toContain("Opus");
    expect(html).toContain("CLI");
    // result-count hint (SSR inserts `<!-- -->` between the count expression and " shown")
    expect(html.replace(/<!--.*?-->/g, "")).toContain("2 shown");
    // aria labels for each control
    expect(html).toContain("Filter approvals by status");
    expect(html).toContain("Filter approvals by risk level");
    expect(html).toContain("Filter approvals by agent");
  });

  it("disables Reset when the filters are already at the default", () => {
    const html = renderToString(
      createElement(ApprovalsFilters, {
        rows: sample,
        value: DEFAULT_APPROVAL_FILTERS,
        onChange: () => undefined
      })
    );
    expect(html).toContain("disabled");
  });
});
