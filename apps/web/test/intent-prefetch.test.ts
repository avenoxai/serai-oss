import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

// Importing the hook module pulls in next/navigation at module load; stub it so the pure
// href→domain mapper can be exercised in the node env (the hooks themselves are never called here).
vi.mock("next/navigation", () => ({
  useRouter: () => ({ prefetch: () => {} })
}));

import { hrefToDashboardDomain } from "../components/app-shell/use-intent-prefetch";
import { DASHBOARD_DOMAINS } from "../lib/query/keys";

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
const hook = read("../components/app-shell/use-intent-prefetch.ts");
const sidebar = read("../components/app-shell/sidebar-nav.tsx");
const palette = read("../components/app-shell/command-palette-dialog.tsx");
const topbar = read("../components/app-shell/topbar-command-palette.tsx");

describe("hrefToDashboardDomain", () => {
  it.each(["documents", "memory", "command-center", "agents", "activity", "approvals"] as const)(
    "maps /%s to its dashboard domain",
    (domain) => {
      expect(hrefToDashboardDomain(`/${domain}`)).toBe(domain);
    }
  );

  it("keys only on the first segment — ignoring query strings and deep sub-paths", () => {
    expect(hrefToDashboardDomain("/documents?path=%2Fa%2Fb")).toBe("documents");
    expect(hrefToDashboardDomain("/documents/doc_42")).toBe("documents");
  });

  it("returns null for hrefs with no dashboard domain", () => {
    expect(hrefToDashboardDomain("/login")).toBeNull();
    expect(hrefToDashboardDomain("/totally-unknown")).toBeNull();
    expect(hrefToDashboardDomain("/")).toBeNull();
  });

  it("only ever returns a member of the canonical domain registry", () => {
    const registry = new Set<string>(DASHBOARD_DOMAINS);
    for (const href of ["/documents", "/agents", "/login", "/x?y=1", "/"]) {
      const domain = hrefToDashboardDomain(href);
      if (domain !== null) expect(registry.has(domain)).toBe(true);
    }
  });
});

describe("intent prefetch warms route + data", () => {
  it("warms both the route chunk and the destination dashboard query, deduped + scope-gated", () => {
    expect(hook).toContain("router.prefetch(href)");
    expect(hook).toContain("queryClient.prefetchQuery");
    expect(hook).toContain("HUB_QUERY_STALE_TIME_MS");
    // Hover can't spam the DB: each href is warmed once, and only when a workspace is in scope.
    expect(hook).toContain("prefetched.current.has(href)");
    expect(hook).toContain("workspaceId.length === 0");
  });

  it("sidebar hover warms the area landing plus a bounded set of its facets", () => {
    expect(sidebar).toContain("area.children.slice(0, 3)");
    expect(sidebar).toContain("onMouseEnter={warm}");
    expect(sidebar).toContain("onFocus={warm}");
  });

  it("command palette items prefetch on hover/focus, not only on select", () => {
    expect(palette).toContain("useIntentPrefetch");
    expect(palette).toContain("onMouseEnter={() => prefetch(area.href)}");
    expect(palette).toContain("onMouseEnter={() => prefetch(item.href)}");
  });

  it("warms the code-split palette chunk on intent signals without mounting before first open", () => {
    expect(topbar).toContain("serai:route-data-ready");
    expect(topbar).toContain("onPointerEnter={warmDialog}");
    expect(topbar).toContain("onFocus={warmDialog}");
    expect(topbar).toContain('import("./command-palette-dialog")');
    // The render stays gated on `activated`, so only the chunk is fetched ahead of time.
    expect(topbar).toContain("activated ?");
  });
});
