import { describe, expect, it } from "vitest";
import {
  APP_BASE,
  HUB_HOME_PATH,
  NAV_AREA_IDS,
  navAreas,
  navItems,
  resolveActiveNav
} from "../lib/nav";

describe("apps/web nav", () => {
  it("declares exactly the six canonical job-areas in order", () => {
    expect(navAreas.map((a) => a.id)).toEqual([
      "command-center",
      "knowledge",
      "capabilities",
      "automations",
      "governance",
      "workspace"
    ]);
    expect(navAreas.map((a) => a.id)).toEqual(NAV_AREA_IDS);
  });

  it("collapses the sidebar to six primary destinations", () => {
    // The whole point of the consolidation: 21 flat items → 6 jobs.
    expect(navAreas).toHaveLength(6);
  });

  it("gives every area a label, tagline, and at least one facet", () => {
    for (const area of navAreas) {
      expect(area.label.length, `area ${area.id} label`).toBeGreaterThan(0);
      expect(area.tagline.length, `area ${area.id} tagline`).toBeGreaterThan(0);
      expect(area.children.length, `area ${area.id} has no facets`).toBeGreaterThan(0);
    }
  });

  it("links each area to a canonical job landing route", () => {
    expect(navAreas.map((area) => [area.id, area.href])).toEqual([
      ["command-center", HUB_HOME_PATH],
      ["knowledge", `${APP_BASE}/knowledge`],
      // Connectors remains the Capabilities landing while Operations is exposed
      // as its second facet in the section strip.
      ["capabilities", `${APP_BASE}/tools`],
      ["automations", `${APP_BASE}/automations`],
      ["governance", `${APP_BASE}/governance`],
      ["workspace", `${APP_BASE}/workspace`]
    ]);
  });

  it("resolves each canonical area route as an area landing", () => {
    for (const area of navAreas) {
      const resolved = resolveActiveNav(area.href);
      expect(resolved?.area.id, `area ${area.id} landing`).toBe(area.id);
      expect(resolved?.isAreaLanding, `area ${area.id} landing`).toBe(true);
      expect(resolved?.leaf, `area ${area.id} landing should not alias a facet`).toBeUndefined();
    }
  });

  it("mounts every area and facet href under the app base path", () => {
    for (const area of navAreas) {
      expect(area.href.startsWith(`${APP_BASE}/`), area.href).toBe(true);
    }
    for (const item of navItems) {
      expect(item.href.startsWith(`${APP_BASE}/`), item.href).toBe(true);
    }
  });

  it("every area and facet href starts with /", () => {
    for (const area of navAreas) {
      expect(area.href.startsWith("/")).toBe(true);
    }
    for (const item of navItems) {
      expect(item.href.startsWith("/")).toBe(true);
    }
  });

  it("has no duplicate facet hrefs across the whole nav", () => {
    const hrefs = navItems.map((item) => item.href);
    expect(new Set(hrefs).size).toBe(hrefs.length);
  });

  it("derives navItems as the flattened facet list", () => {
    expect(navItems).toEqual(navAreas.flatMap((a) => a.children));
  });

  describe("area membership", () => {
    const cases: Array<[string, string]> = [
      ["Agents", "command-center"],
      ["Activity", "command-center"],
      ["Worklog", "command-center"],
      ["Scratchpad", "command-center"],
      ["Documents", "knowledge"],
      ["Memory", "knowledge"],
      ["Skills", "knowledge"],
      ["Soul", "knowledge"],
      ["Crew", "knowledge"],
      ["Connectors", "capabilities"],
      ["Templates", "capabilities"],
      ["Operations", "capabilities"],
      ["Recipes", "automations"],
      ["Adoption", "governance"],
      ["Approvals", "governance"],
      ["Receipts", "governance"],
      ["Lifecycle", "governance"],
      ["Graph", "governance"],
      ["Overview", "workspace"],
      ["Projects", "workspace"],
      ["Members", "workspace"],
      ["Positions", "workspace"],
      ["Settings", "workspace"]
    ];

    it.each(cases)("places %s in the %s area", (label, areaId) => {
      const area = navAreas.find((a) => a.children.some((c) => c.label === label));
      expect(area?.id, `facet "${label}" missing or misfiled`).toBe(areaId);
    });
  });

  describe("legacy-route coverage", () => {
    // Every route that was a first-class sidebar item before the consolidation
    // must still resolve to an area — nothing may be orphaned by the IA change.
    const legacyRoutes = [
      "/agents",
      "/documents",
      "/memory",
      "/soul",
      "/crew",
      "/skills",
      "/recipes",
      "/automations",
      "/activity",
      "/worklog",
      "/graph",
      "/adoption",
      "/receipts",
      "/approvals",
      "/tools",
      "/templates",
      "/operations",
      "/workspace",
      "/workspace/members",
      "/workspace/positions",
      "/projects",
      "/settings"
    ];

    it.each(legacyRoutes)("keeps %s reachable through an area", (route) => {
      const resolved = resolveActiveNav(`${APP_BASE}${route}`);
      expect(resolved, `route ${route} is orphaned`).toBeDefined();
      expect(resolved?.area).toBeDefined();
      if (resolved?.isAreaLanding) {
        expect(resolved.area.href).toBe(`${APP_BASE}${route}`);
      } else {
        expect(resolved?.leaf?.href).toBe(`${APP_BASE}${route}`);
      }
    });
  });

  describe("resolveActiveNav", () => {
    it.each([
      [`${APP_BASE}/command-center`, "command-center"],
      [`${APP_BASE}/knowledge`, "knowledge"],
      [`${APP_BASE}/tools`, "capabilities"],
      [`${APP_BASE}/automations`, "automations"],
      [`${APP_BASE}/governance`, "governance"],
      [`${APP_BASE}/workspace`, "workspace"]
    ])("resolves canonical area route %s to %s landing", (route, areaId) => {
      const resolved = resolveActiveNav(route);
      expect(resolved?.area.id).toBe(areaId);
      expect(resolved?.isAreaLanding).toBe(true);
      expect(resolved?.leaf).toBeUndefined();
    });

    it("matches the most specific facet for nested workspace routes", () => {
      const members = resolveActiveNav(`${APP_BASE}/workspace/members`);
      expect(members?.area.id).toBe("workspace");
      expect(members?.isAreaLanding).toBe(false);
      expect(members?.leaf?.label).toBe("Members");
    });

    it("does not let the Workspace landing swallow its sibling routes", () => {
      const overview = resolveActiveNav(`${APP_BASE}/workspace`);
      expect(overview?.isAreaLanding).toBe(true);
      expect(overview?.leaf).toBeUndefined();
      const positions = resolveActiveNav(`${APP_BASE}/workspace/positions`);
      expect(positions?.isAreaLanding).toBe(false);
      expect(positions?.leaf?.label).toBe("Positions");
    });

    it("resolves deep sub-paths to their owning facet", () => {
      const doc = resolveActiveNav(`${APP_BASE}/documents/doc_123`);
      expect(doc?.area.id).toBe("knowledge");
      expect(doc?.isAreaLanding).toBe(false);
      expect(doc?.leaf?.label).toBe("Documents");
    });

    it("normalizes the bare hub root to the Command Center landing", () => {
      // The visible "/" is the default authenticated landing (rewritten to
      // /app/command-center). usePathname() reports "/", so it must resolve to the
      // first area, not fall through to undefined.
      for (const root of ["/", ""]) {
        const resolved = resolveActiveNav(root);
        expect(resolved?.area.id, `root "${root}"`).toBe("command-center");
        expect(resolved?.isAreaLanding, `root "${root}"`).toBe(true);
      }
    });

    it("normalizes internal middleware rewrite paths before matching nav state", () => {
      const agents = resolveActiveNav("/app/agents");
      expect(agents?.area.id).toBe("command-center");
      expect(agents?.leaf?.label).toBe("Agents");

      const members = resolveActiveNav("/app/workspace/members");
      expect(members?.area.id).toBe("workspace");
      expect(members?.leaf?.label).toBe("Members");
    });

    it("returns undefined for paths outside the hub nav", () => {
      expect(resolveActiveNav("/login")).toBeUndefined();
      expect(resolveActiveNav("/totally-unknown")).toBeUndefined();
    });
  });
});
