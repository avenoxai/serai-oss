import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The topbar CommandPaletteDialog is a cmdk + fetch + hook component (no behavioral mount in the
// node env), so its document-search wiring is pinned via source assertions — the established pattern
// for this app's un-mountable shells. These guard the #26 fix from regressing.
const dialogSource = () =>
  readFileSync(new URL("../components/app-shell/command-palette-dialog.tsx", import.meta.url), "utf8");
const topbarSource = () =>
  readFileSync(new URL("../components/app-shell/topbar-command-palette.tsx", import.meta.url), "utf8");

describe("global command palette document search", () => {
  it("debounce-searches /api/documents/search and jumps to a specific document", () => {
    const text = dialogSource();
    expect(text).toContain("/api/documents/search?q=");
    expect(text).toContain('heading="Documents"');
    // Selecting a hit navigates to the resolved-by-path documents route.
    expect(text).toContain("/documents?path=${encodeURIComponent(hit.path)}");
    // The input is controlled so the search query is observable.
    expect(text).toContain("onValueChange={setQuery}");
  });

  it("advertises document search accurately in both the input and the topbar button", () => {
    expect(dialogSource()).toContain("Search commands, agents, documents...");
    // The closed-button affordance no longer overpromises 'connectors' it cannot search.
    expect(topbarSource()).toContain("Search commands, agents, documents...");
    expect(topbarSource()).not.toContain("connectors...");
  });

  it("defers noncritical agent loading after palette open and caches it while mounted", () => {
    const text = dialogSource();
    expect(text).toContain("AGENT_LOAD_IDLE_DELAY_MS");
    expect(text).toContain("if (!open || agentsLoaded) return;");
    expect(text).toContain("window.setTimeout");
    expect(text).toContain("setAgentsLoaded(true)");
  });

  it("warms the palette on intent, not during idle cold load", () => {
    const text = topbarSource();
    expect(text).toContain("serai:route-data-ready");
    expect(text).toContain("onPointerEnter={warmDialog}");
    expect(text).toContain("onFocus={warmDialog}");
    expect(text).toContain("warmDialog();");
    expect(text).not.toContain("requestIdleCallback");
    expect(text).not.toContain("setTimeout(warm");
  });

  it("exposes area landing routes before facet commands", () => {
    const text = dialogSource();
    expect(text).toContain("router.push(area.href)");
    expect(text).toContain('value={`${area.label} overview ${area.tagline}`}');
    expect(text).toContain("router.push(item.href)");
  });
});
