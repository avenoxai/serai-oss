import { createElement } from "react";
import { describe, expect, it } from "vitest";
import { ReceiptsErrorState, ReceiptsPageClient } from "../../app/app/receipts/page-client";
import type { ReceiptDashboard } from "../../lib/dao/dashboard";
import { createTestQueryClient, renderWithHubProviders, seedDashboard } from "../helpers/render-with-hub-providers";

type ReceiptRow = ReceiptDashboard["receipts"][number];

function receipt(overrides: Partial<ReceiptRow> = {}): ReceiptRow {
  return {
    id: "receipt-status",
    hash: "hash_status",
    actorId: "agent_codex",
    actorDisplayName: "Codex",
    actorSurface: "codex",
    toolName: "hub.invoke_tool",
    scope: "project",
    status: "executed",
    ageMinAgo: 3,
    ...overrides
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function statusPillPattern(label: string, toneClasses: string[]): RegExp {
  const classPattern = toneClasses.map(escapeRegExp).join('[^"]*');
  return new RegExp(`<span class="[^"]*${classPattern}[^"]*"[^>]*>${escapeRegExp(label)}</span>`);
}

describe("ReceiptsPageClient", () => {
  it("describes current receipt guarantees without signed or rollback-any-write claims", () => {
    const client = createTestQueryClient();
    const dashboard: ReceiptDashboard = {
      source: "demo",
      total: 4,
      receipts: [
        {
          id: "receipt-recorded",
          hash: "hash_recorded",
          actorId: "agent_codex",
          actorDisplayName: "Codex",
          actorSurface: "codex",
          toolName: "hub.invoke_tool",
          scope: "project",
          status: "executed",
          ageMinAgo: 3
        },
        {
          id: "receipt-planned",
          hash: "hash_planned",
          actorId: "agent_codex",
          actorDisplayName: "Codex",
          actorSurface: "codex",
          toolName: "hub.record_receipt",
          scope: "project",
          status: "planned",
          ageMinAgo: 5
        },
        {
          id: "receipt-blocked",
          hash: "hash_blocked",
          actorId: "agent_codex",
          actorDisplayName: "Codex",
          actorSurface: "codex",
          toolName: "github.push_branch",
          scope: "project",
          status: "blocked",
          ageMinAgo: 8
        },
        {
          id: "receipt-failed",
          hash: "hash_failed",
          actorId: "agent_codex",
          actorDisplayName: "Codex",
          actorSurface: "codex",
          toolName: "composio.execute",
          scope: "project",
          status: "failed",
          ageMinAgo: 13
        }
      ]
    };
    seedDashboard(client, "receipts", dashboard);

    const html = renderWithHubProviders(createElement(ReceiptsPageClient), { client });

    expect(html).toContain("Hash-linked audit trail for hub-routed and observed tool calls.");
    expect(html).toContain("Hub-routed actions leave hashes");
    expect(html).toContain("planned and attempt receipt records before the executor");
    expect(html).toContain("version and checkpoint records");
    expect(html).toContain("resources that support restore");
    expect(html).toContain("Recorded");
    expect(html).toContain("Planned");
    expect(html).toContain("Blocked");
    expect(html).toContain("Failed");
    expect(html).not.toContain("Signed");
    expect(html).not.toContain("pending receipt before external execution");
    expect(html).not.toContain("committed");
    expect(html).not.toContain("roll back any write");
    expect(html).not.toContain("rollback plan from any committed receipt");
  });

  it.each([
    {
      status: "executed",
      label: "Recorded",
      toneClasses: ["border-emerald-200", "bg-emerald-50", "text-emerald-700"]
    },
    {
      status: "planned",
      label: "Planned",
      toneClasses: ["border-amber-200", "bg-amber-50", "text-amber-700"]
    },
    {
      status: "blocked",
      label: "Blocked",
      toneClasses: ["border-rose-300", "bg-rose-100", "text-rose-800"]
    },
    {
      status: "failed",
      label: "Failed",
      toneClasses: ["border-rose-300", "bg-rose-100", "text-rose-800"]
    }
  ] satisfies Array<{ status: ReceiptRow["status"]; label: string; toneClasses: string[] }>)(
    "renders $status receipts as $label with the expected status tone",
    ({ status, label, toneClasses }) => {
      const client = createTestQueryClient();
      const dashboard: ReceiptDashboard = {
        source: "demo",
        total: 1,
        receipts: [receipt({ id: `receipt-${status}`, hash: `hash_${status}`, status })]
      };
      seedDashboard(client, "receipts", dashboard);

      const html = renderWithHubProviders(createElement(ReceiptsPageClient), { client });

      expect(html).toMatch(statusPillPattern(label, toneClasses));
    }
  );

  it("renders a data-state panel when the receipts dashboard errors", () => {
    const html = renderWithHubProviders(
      createElement(ReceiptsErrorState, {
        error: new Error("permission denied for relation receipt_ledger")
      })
    );

    expect(html).toContain("Receipts unavailable");
    expect(html).toContain("Access denied.");
    expect(html).toContain("permission denied for relation receipt_ledger");
  });

  it("renders an empty table row when the workspace has no receipts", () => {
    const client = createTestQueryClient();
    const dashboard: ReceiptDashboard = {
      source: "demo",
      total: 0,
      receipts: []
    };
    seedDashboard(client, "receipts", dashboard);

    const html = renderWithHubProviders(createElement(ReceiptsPageClient), { client });
    expect(html).toContain("No receipts recorded in this workspace yet.");
    expect(html).toContain("colSpan=\"6\"");
    expect(html.replaceAll("<!-- -->", "")).toContain("0 shown");
  });

  it("always identifies the receipt list as a bounded newest-50 window", () => {
    const client = createTestQueryClient();
    const dashboard: ReceiptDashboard = {
      source: "demo",
      total: 8,
      receipts: [
        {
          id: "receipt-visible",
          hash: "hash_visible",
          actorId: "agent_codex",
          actorDisplayName: "Codex",
          actorSurface: "codex",
          toolName: "hub.invoke_tool",
          scope: "project",
          status: "executed",
          ageMinAgo: 2
        }
      ]
    };
    seedDashboard(client, "receipts", dashboard);

    const html = renderWithHubProviders(createElement(ReceiptsPageClient), { client }).replaceAll("<!-- -->", "");

    expect(html).toContain("Latest 50 receipts");
    expect(html).toContain("bounded window of up to 50 newest receipts");
    expect(html).toContain("1 shown");
    expect(html).not.toContain("8 total");
    expect(html).not.toContain("8 records tracked");
  });

  it("renders each receipt hash with a copy control and full-hash hover title", () => {
    const client = createTestQueryClient();
    const dashboard: ReceiptDashboard = {
      source: "demo",
      total: 1,
      receipts: [
        {
          id: "receipt-hash-copy",
          hash: "receipt_hash_0123456789abcdef",
          actorId: "agent_codex",
          actorDisplayName: "Codex",
          actorSurface: "codex",
          toolName: "hub.invoke_tool",
          scope: "project",
          status: "executed",
          ageMinAgo: 2
        }
      ]
    };
    seedDashboard(client, "receipts", dashboard);

    const html = renderWithHubProviders(createElement(ReceiptsPageClient), { client });

    expect(html).toContain('title="receipt_hash_0123456789abcdef"');
    expect(html).toContain('data-receipt-hash="receipt_hash_0123456789abcdef"');
    expect(html).toContain('aria-label="Copy receipt hash receipt_hash_0123456789abcdef"');
  });
});
