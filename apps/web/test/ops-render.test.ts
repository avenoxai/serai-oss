import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { OpsStatusBoard } from "../components/board/ops-status-board";
import type { OpsStatusRow } from "../components/board/model";

vi.mock("next/link", () => ({
  default: ({ href, children, className }: { href: string; children: React.ReactNode; className?: string }) =>
    createElement("a", { href, className }, children)
}));

describe("six-row operations rendering", () => {
  it("preserves the unknown-vs-red distinction on the status spine", () => {
    const rows: OpsStatusRow[] = [
      {
        key: "serving",
        status: "red",
        lastGoodAt: null,
        signalAgeMs: 60_000,
        reason: "Serving failed.",
        drilldown: { label: "Health", href: "/api/health" }
      },
      {
        key: "sync",
        status: "unknown",
        lastGoodAt: null,
        signalAgeMs: null,
        reason: "No shared rollup.",
        drilldown: { label: "Sync", command: "hub sync-status --json" }
      }
    ];
    const html = renderToString(createElement(OpsStatusBoard, { rows }));

    expect(html).toMatch(/data-ops-key="serving" data-health-status="red"[^>]*border-rose/);
    expect(html).toMatch(/data-ops-key="sync" data-health-status="unknown"[^>]*border-dashed[^>]*bg-slate/);
    expect(html).toContain("never observed");
  });
});
