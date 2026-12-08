import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DataStatePanel } from "../components/ui-bits/data-state-panel";

const state = { kind: "error", message: "Live data unavailable.", details: "request timed out" } as const;

describe("DataStatePanel recovery", () => {
  it("renders a retry action by default", () => {
    const html = renderToStaticMarkup(createElement(DataStatePanel, { state }));
    expect(html).toContain("Try again");
    expect(html).toContain("request timed out");
  });

  it("supports a route-specific recovery link", () => {
    const html = renderToStaticMarkup(createElement(DataStatePanel, {
      state,
      actionLabel: "Open diagnostics",
      actionHref: "/diagnostics"
    }));
    expect(html).toContain('href="/diagnostics"');
    expect(html).toContain("Open diagnostics");
  });
});
