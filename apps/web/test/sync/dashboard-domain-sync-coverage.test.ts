import { describe, expect, it } from "vitest";

import { DASHBOARD_DOMAINS, type DashboardDomain } from "../../lib/query/keys";
import { SYNC_INVALIDATION_MAP } from "../../lib/sync/sync-map";

// Contract guard for the whole sync-staleness class of bug (F-WEB-*-SYNC-STALENESS-*):
// a dashboard domain that no SYNC_INVALIDATION_MAP entry ever targets can only go stale — no
// table change will ever invalidate its cache through the hub sync bus. Every declared domain
// must therefore be reachable from at least one map entry, OR be on the explicit exempt list
// below with a written reason. When a new domain is added without a sync route (as "health" and
// "positions" once were), this test fails and names it.

// Domains that legitimately have no direct sync route. Keep this list SMALL and justified — an
// entry here is a promise that staleness is handled some other way, not a place to silence the test.
const SYNC_EXEMPT_DOMAINS: ReadonlySet<DashboardDomain> = new Set<DashboardDomain>([
  // Scratchpad notes are session-ephemeral working memory, deliberately kept off the durable hub
  // sync bus (like bench traces / hook events) to keep realtime.messages volume sane.
  "scratchpad",
  // Setup progress is folded into the command-center dashboard query; the FE never issues a
  // standalone useDashboardQuery("workspace-setup-progress"), so workspace_setup_progress ->
  // ["command-center"] covers its staleness. No page reads this domain directly.
  "workspace-setup-progress"
]);

function reachableDomains(): Set<DashboardDomain> {
  const reachable = new Set<DashboardDomain>();
  for (const domains of Object.values(SYNC_INVALIDATION_MAP)) {
    for (const domain of domains) reachable.add(domain);
  }
  return reachable;
}

describe("dashboard domain sync coverage", () => {
  it("routes every declared dashboard domain through the sync map or the exempt list", () => {
    const reachable = reachableDomains();
    const orphaned = DASHBOARD_DOMAINS.filter(
      (domain) => !reachable.has(domain) && !SYNC_EXEMPT_DOMAINS.has(domain)
    );
    expect(orphaned, `dashboard domains with no sync route: ${orphaned.join(", ")}`).toEqual([]);
  });

  it("keeps the previously-orphaned health + positions domains reachable", () => {
    const reachable = reachableDomains();
    // These were the tell: declared domains with NO sync route before the sync-map cluster fix.
    expect(reachable.has("health")).toBe(true);
    expect(reachable.has("positions")).toBe(true);
  });

  it("does not exempt a domain that actually has a sync route (exempt list stays honest)", () => {
    const reachable = reachableDomains();
    const overExempt = [...SYNC_EXEMPT_DOMAINS].filter((domain) => reachable.has(domain));
    expect(overExempt, `exempt domains that already have a sync route: ${overExempt.join(", ")}`).toEqual([]);
  });

  it("only exempts genuinely-declared domains", () => {
    const declared = new Set<DashboardDomain>(DASHBOARD_DOMAINS);
    for (const domain of SYNC_EXEMPT_DOMAINS) {
      expect(declared.has(domain), `exempt domain ${domain} is not a declared DASHBOARD_DOMAIN`).toBe(true);
    }
  });

  it("targets only declared domains from the sync map (no typo'd invalidation targets)", () => {
    const declared = new Set<DashboardDomain>(DASHBOARD_DOMAINS);
    for (const [table, domains] of Object.entries(SYNC_INVALIDATION_MAP)) {
      for (const domain of domains) {
        expect(declared.has(domain), `${table} -> ${domain} is not a declared DASHBOARD_DOMAIN`).toBe(true);
      }
    }
  });
});
