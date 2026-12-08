import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PanelReceiptLedger } from "../components/panels/panel-receipt-ledger";
import type { ReceiptSummaryRow } from "../lib/dao/control-plane-overview";

type ReceiptStatus = ReceiptSummaryRow["status"];

function row(status: ReceiptStatus): ReceiptSummaryRow {
  return {
    id: `receipt_${status}`,
    hash: `hash_${status}`,
    actorId: "agent_codex",
    actorSurface: "codex",
    toolName: "hub.record_receipt",
    scope: "ws_demo/proj_serai",
    status,
    ageMinAgo: 1
  };
}

function statusPattern(label: string, classNames: string[]): RegExp {
  const classPattern = classNames.map((item) => item.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join('[^"]*');
  return new RegExp(`<span class="[^"]*${classPattern}[^"]*"[^>]*>[\\s\\S]*${label}[\\s\\S]*</span>`);
}

describe("PanelReceiptLedger", () => {
  it("does not overclaim verified integrity when there are zero receipts", () => {
    const html = renderToString(createElement(PanelReceiptLedger, { rows: [], total: 0 }));

    expect(html).toContain("Hash chain: no receipts to review");
    expect(html).not.toContain("Integrity: All receipts verified");
  });

  it("labels executed receipt rows as recorded audit records", () => {
    const html = renderToString(createElement(PanelReceiptLedger, {
      total: 1,
      rows: [{
        id: "receipt_demo",
        hash: "abc123",
        actorId: "agent_codex",
        actorSurface: "codex",
        toolName: "hub.record_memory",
        scope: "ws_demo/proj_serai",
        status: "executed",
        ageMinAgo: 1
      }]
    }));

    expect(html).toContain("Hash chain: review available");
    expect(html).toContain("Recorded");
    expect(html).not.toContain("Integrity: All receipts verified");
    expect(html).not.toContain("Committed");
  });

  it("does not flatten blocked or failed receipt rows into pending", () => {
    const html = renderToString(createElement(PanelReceiptLedger, {
      total: 2,
      rows: [
        {
          id: "receipt_blocked",
          hash: "abc123",
          actorId: "agent_codex",
          actorSurface: "codex",
          toolName: "github.push_branch",
          scope: "ws_demo/proj_serai",
          status: "blocked",
          ageMinAgo: 1
        },
        {
          id: "receipt_failed",
          hash: "def456",
          actorId: "agent_codex",
          actorSurface: "codex",
          toolName: "composio.execute",
          scope: "ws_demo/proj_serai",
          status: "failed",
          ageMinAgo: 2
        }
      ]
    }));

    expect(html).toContain("Blocked");
    expect(html).toContain("Failed");
    expect(html).not.toContain("Pending");
  });

  it.each([
    {
      status: "executed",
      label: "Recorded",
      classNames: ["text-emerald-700", "dark:text-emerald-300"]
    },
    {
      status: "planned",
      label: "Planned",
      classNames: ["text-amber-700", "dark:text-amber-300"]
    },
    {
      status: "blocked",
      label: "Blocked",
      classNames: ["text-rose-700", "dark:text-rose-300"]
    },
    {
      status: "failed",
      label: "Failed",
      classNames: ["text-rose-700", "dark:text-rose-300"]
    }
  ] satisfies Array<{ status: ReceiptStatus; label: string; classNames: string[] }>)(
    "renders $status receipts with the expected label and status class",
    ({ status, label, classNames }) => {
      const html = renderToString(createElement(PanelReceiptLedger, { rows: [row(status)], total: 1 }));

      expect(html).toMatch(statusPattern(label, classNames));
    }
  );
});
