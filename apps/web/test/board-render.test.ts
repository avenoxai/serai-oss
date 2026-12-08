import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { HealthZone, SituationBoard } from "../components/board/situation-board";
import type { BoardSnapshot } from "../components/board/model";

vi.mock("next/link", () => ({
  default: ({ href, children, className }: { href: string; children: React.ReactNode; className?: string }) =>
    createElement("a", { href, className }, children)
}));

const emptySnapshot: BoardSnapshot = {
  source: "demo",
  scope: { workspaceId: "ws_empty", projectId: "proj_empty" },
  generatedAt: "2026-07-16T12:00:00.000Z",
  attention: [],
  running: [],
  stuck: [],
  changes: [],
  health: [],
  costAndOutput: {
    status: "not-yet-measured",
    reason: "Provider cost and accepted-output attribution are not yet measured on this surface."
  }
};

describe("operator situation board rendering", () => {
  it("renders a named empty state in every spatial zone", () => {
    const html = renderToString(createElement(SituationBoard, { snapshot: emptySnapshot, actorId: "actor_empty" }));

    expect(html).toContain("No operator actions");
    expect(html).toContain("Nothing running");
    expect(html).toContain("Nothing stuck");
    expect(html).toContain("No changes in this window");
    expect(html).toContain("No health signals");
    expect(html).toContain("Not yet measured");
  });

  it("renders unknown health as dashed gray and red health as solid rose", () => {
    const html = renderToString(createElement(HealthZone, {
      health: [
        { key: "retrieval", label: "Retrieval", status: "unknown", score: null, reason: "No signal." },
        { key: "reliability", label: "Reliability", status: "red", score: 0.2, reason: "Failures observed." }
      ]
    }));

    expect(html).toMatch(/data-health-status="unknown"[^>]*border-dashed[^>]*bg-slate/);
    expect(html).toMatch(/data-health-status="red"[^>]*border-rose[^>]*bg-rose/);
    expect(html).toContain("UNKNOWN");
    expect(html).toContain("20% · red");
  });
});
