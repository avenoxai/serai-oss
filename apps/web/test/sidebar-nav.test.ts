import { createElement, type ReactElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// Render the router-coupled sidebar nav in the node env by stubbing next/navigation +
// next/link (the established pattern from section-tabs.test.ts). LazyTooltip returns its
// bare children on the server, so collapsed links render the anchor directly.
vi.mock("next/navigation", () => ({
  usePathname: () => "/command-center",
  useRouter: () => ({ prefetch: vi.fn() })
}));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: unknown }) =>
    createElement("a", { href, ...(rest as Record<string, unknown>) }, children as never)
}));

import { SidebarNav } from "../components/app-shell/sidebar-nav";
import { navAreas } from "../lib/nav";
import { HubQueryProvider } from "../components/providers/hub-query-provider";
import { HubScopeProvider } from "../components/app-shell/hub-scope-context";

// The sidebar now warms dashboard queries on hover, so it reads the QueryClient + hub scope
// contexts. Wrap renders in both — transparent providers (no DOM of their own), so the markup
// assertions below are unchanged.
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

describe("SidebarNav accessible names", () => {
  it("gives every nav link a stable aria-label when expanded", () => {
    const html = renderToString(withShell(createElement(SidebarNav, { collapsed: false })));
    for (const area of navAreas) {
      expect(html, `missing aria-label for ${area.label}`).toContain(`aria-label="${area.label}"`);
    }
  });

  it("keeps the accessible name when collapsed — the visible label text is dropped", () => {
    const html = renderToString(withShell(createElement(SidebarNav, { collapsed: true })));
    for (const area of navAreas) {
      expect(html, `collapsed link lost its name for ${area.label}`).toContain(
        `aria-label="${area.label}"`
      );
    }
  });
});
