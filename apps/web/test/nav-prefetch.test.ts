import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("hub route prefetch policy", () => {
  it("prefetches hub nav routes only after pointer or keyboard intent", async () => {
    const sidebarNav = await readFile(resolve(appRoot, "components/app-shell/sidebar-nav.tsx"), "utf8");
    const sectionTabs = await readFile(resolve(appRoot, "components/app-shell/section-tabs.tsx"), "utf8");
    const intentPrefetch = await readFile(resolve(appRoot, "components/app-shell/use-intent-prefetch.ts"), "utf8");
    // Sidebar hover/focus warms the area landing PLUS a bounded set of its facets via `warm`.
    expect(sidebarNav).toContain("onMouseEnter={warm}");
    expect(sidebarNav).toContain("onFocus={warm}");
    expect(sidebarNav).toContain("prefetch(area.href)");
    expect(sidebarNav).toContain("area.children.slice(0, 3)");
    expect(sectionTabs).toContain("onMouseEnter={() => prefetch(child.href)}");
    expect(sectionTabs).toContain("onFocus={() => prefetch(child.href)}");
    expect(intentPrefetch).toContain("router.prefetch(href)");
    expect(sidebarNav).not.toContain("prefetch={true}");
    expect(sectionTabs).not.toContain("prefetch={true}");
  });

  it("keeps a route-level loading boundary available for dynamic hub transitions", async () => {
    const loading = await readFile(resolve(appRoot, "app/app/loading.tsx"), "utf8");
    expect(loading).toContain("SurfacePageSkeleton");
    expect(loading).toContain("CardGridSkeleton");
  });

  it.each([
    "app/app/documents/graph/loading.tsx",
    "app/app/documents/tags/loading.tsx",
    "app/app/fleet/[key]/loading.tsx",
    "app/app/workspace/members/loading.tsx",
    "app/app/workspace/positions/loading.tsx",
    "app/app/workspace/elevation/loading.tsx"
  ])("keeps a streaming loading boundary for %s", async (path) => {
    const loading = await readFile(resolve(appRoot, path), "utf8");
    expect(loading).toContain("SurfacePageSkeleton");
    expect(loading).toMatch(/export default function \w+Loading/);
  });

  it("keeps a nonzero client-router staleTime so revisited hub pages serve from cache", async () => {
    // Next 15 defaults staleTimes.dynamic to 0: without this, every menu revisit re-fetches
    // the full dynamic RSC payload and hover prefetches expire instantly — both directly
    // observable as laggy back-and-forth navigation between hub pages.
    const nextConfig = await readFile(resolve(appRoot, "next.config.mjs"), "utf8");
    expect(nextConfig).toContain("staleTimes");
    expect(nextConfig).toMatch(/dynamic:\s*30/);
    expect(nextConfig).toMatch(/static:\s*300/);
  });
});
