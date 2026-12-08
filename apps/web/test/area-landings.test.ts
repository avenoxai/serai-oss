import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { navAreas, type NavAreaId } from "../lib/nav";

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: unknown }) =>
    createElement("a", { href, ...(rest as Record<string, unknown>) }, children as never)
}));

import { AreaLandingPage } from "../components/app-shell/area-landing";

function pageSource(route: string): string {
  return readFileSync(new URL(`../app/app/${route}/page.tsx`, import.meta.url), "utf8");
}

function pageClientSource(route: string): string {
  return readFileSync(new URL(`../app/app/${route}/page-client.tsx`, import.meta.url), "utf8");
}

describe("AreaLandingPage", () => {
  // Only the areas that still use a card-grid landing. Capabilities links
  // straight to /tools (single destination) and Automations IS the merged
  // initiator surface — both are pinned below with their new shapes.
  it.each([["command-center"], ["knowledge"], ["governance"]] as const)(
    "renders %s as a real area shell",
    (areaId) => {
      const area = navAreas.find((candidate) => candidate.id === areaId);
      expect(area).toBeDefined();
      const html = renderToString(createElement(AreaLandingPage, { areaId }));
      expect(html).toContain(area?.label);
      expect(html).toContain(area?.tagline);
      for (const href of area?.children.map((child) => child.href) ?? []) {
        expect(html).toContain(`href="${href}"`);
      }
    }
  );

  ([
    ["command-center", "AgentsPage"],
    ["knowledge", "ContextPage"],
    ["governance", "ApprovalsPage"]
  ] as const satisfies ReadonlyArray<[NavAreaId, string]>).forEach(([route, leafPageName]) => {
    it(`does not alias ${route} to a leaf page`, () => {
      const source = route === "governance" ? pageSource(route) : pageClientSource(route);
      expect(source).toContain("AreaLandingPage");
      expect(source).not.toContain(leafPageName);
    });
  });

  it("capabilities is a direct destination: the route redirects to /tools, no landing", () => {
    const source = pageSource("capabilities");
    expect(source).toContain('redirect("/tools")');
    expect(source).not.toContain("AreaLandingPage");
  });

  it("automations is the merged initiator surface, not a landing or a leaf alias", () => {
    const page = pageSource("automations");
    const client = pageClientSource("automations");
    expect(page).toContain("AutomationsPageClient");
    expect(client).not.toContain("AreaLandingPage");
    expect(client).not.toContain("RecipesPage");
    // The real surface composes both initiator tables through one dashboard envelope.
    expect(client).toContain("type AutomationsDashboard");
    expect(client).toContain("triggers: TriggerDashboard");
    expect(client).toContain("workflows: WorkflowsDashboard");
  });
});
