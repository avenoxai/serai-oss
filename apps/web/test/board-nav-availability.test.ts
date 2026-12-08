import { createElement, type ReactElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// FE-Q10: the Board facet is quarantined until viewer-filtered projections land — middleware,
// the page and the API all 404 it — but the sidebar registered it unconditionally, so the entry
// was a permanently dead link. The nav must honour the same predicate the API uses.
//
// Router-coupled render stubs follow the established sidebar-nav.test.ts pattern.
vi.mock("next/navigation", () => ({
  usePathname: () => "/command-center",
  useRouter: () => ({ prefetch: vi.fn() })
}));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: unknown }) =>
    createElement("a", { href, ...(rest as Record<string, unknown>) }, children as never)
}));

import { SectionTabs } from "../components/app-shell/section-tabs";
import { navAreas, APP_BASE, type NavLeaf } from "../lib/nav";
import { isBoardEnabled } from "../app/api/board/availability";
import { HubQueryProvider } from "../components/providers/hub-query-provider";
import { HubScopeProvider } from "../components/app-shell/hub-scope-context";

function withShell(node: ReactElement) {
  return createElement(HubQueryProvider, {
    children: createElement(HubScopeProvider, {
      defaultWorkspaceId: "ws_test",
      defaultProjectId: null,
      workspaceIds: ["ws_test"],
      children: node
    })
  });
}

const BOARD_HREF = `${APP_BASE}/board`;

function allLeaves(): NavLeaf[] {
  return navAreas.flatMap((area) => area.children);
}

describe("Board nav visibility tracks the Board availability predicate", () => {
  it("registers the Board facet exactly when the Board capability is enabled", () => {
    // Invariant, not a literal: whoever flips VIEWER_FILTERED_PROJECTIONS_READY gets the nav
    // entry back automatically, and cannot re-introduce a permanently dead link.
    const registered = allLeaves().some((leaf) => leaf.href === BOARD_HREF);
    expect(registered).toBe(isBoardEnabled());
  });

  it("never links an area landing at the quarantined Board route", () => {
    expect(navAreas.map((area) => area.href)).not.toContain(BOARD_HREF);
  });

  // The sidebar renders areas only; the facet strip beneath the topbar is where a child leaf
  // actually becomes a clickable link, so that is the surface the dead entry was visible on.
  it("omits Board from the rendered Command Center facet strip while the capability is disabled", () => {
    if (isBoardEnabled()) return; // Covered by the invariant above once the capability ships.
    const html = renderToString(withShell(createElement(SectionTabs)));

    expect(html).toContain(`href="${APP_BASE}/activity"`);
    expect(html).not.toContain(`href="${BOARD_HREF}"`);
    expect(html).not.toContain(">Board<");
  });

  it("keeps the rest of the Command Center facets intact", () => {
    const commandCenter = navAreas.find((area) => area.id === "command-center");
    expect(commandCenter).toBeDefined();
    const hrefs = commandCenter!.children.map((leaf) => leaf.href);
    for (const expected of ["/agents", "/activity", "/worklog", "/fleet", "/scratchpad", "/ops"]) {
      expect(hrefs).toContain(`${APP_BASE}${expected}`);
    }
  });
});
