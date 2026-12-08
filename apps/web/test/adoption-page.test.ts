import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { HubAdoptionDashboard } from "../lib/dao/adoption";
import { AdoptionDashboardView } from "../app/app/adoption/dashboard-view";

const dashboard: HubAdoptionDashboard = {
  source: "supabase",
  version: "hub-adoption-v1",
  funnelVersion: "honest-funnel-v1",
  scope: { workspaceId: "ws-test", projectId: "proj-test" },
  computedAt: "2026-07-16T12:00:00.000Z",
  windowDays: 14,
  windowStart: "2026-07-02T12:00:00.000Z",
  coverage: {
    rows: 21,
    window: { start: "2026-07-02T12:00:00.000Z", end: "2026-07-16T12:00:00.000Z", days: 14 },
    observedSpan: { oldest: "2026-07-03T09:00:00.000Z", newest: "2026-07-16T11:00:00.000Z" },
    complete: true
  },
  total: {
    actorId: "total",
    surface: "all",
    classifiedToolCalls: 12,
    observedToolCalls: 9,
    hubRoutedCalls: 3,
    bypassEvents: 9,
    bypassByKind: { "egress-bash": 4, "external-mcp": 3, "destructive-bash": 1, "credential-bash": 1 },
    routedRate: 0.5,
    declinedRate: 0.5,
    bypassRate: 0.75,
    topBypassCommands: [],
    topBypassTools: [],
    funnel: {
      observedDirect: 9,
      nudgeOffered: null,
      bypassNudgesShown: 0,
      routeAttempted: 5,
      policyAllowed: 4,
      dispatched: 4,
      succeeded: 3
    },
    missBuckets: { inexpressible: 2, declined: 3, unknown: 4 },
    classCounts: { routed: 3, declined: 3, inexpressible: 2, local: 0, "destructive-local": 0, unknown: 4, "failed-attempt": 0 },
    observation: { directPostToolUse: true, preToolUseCategory: false, beforeExecution: true, terminalReceipt: true }
  },
  byActorSurface: [],
  truncatedRows: 0,
  windowCoverage: {
    source: "store-snapshot",
    truncated: false,
    hookEvents: { available: 10, eligible: 10, ignored: 0, considered: 10, cap: 2000, truncated: false, hydratedWindow: 10, authoritativeWindow: 10, effectiveWindowStart: "2026-07-02T12:00:00.000Z", effectiveWindowDays: 14, effectiveWindowKnown: true },
    receipts: { available: 5, eligible: 5, ignored: 0, considered: 5, cap: 2000, truncated: false, hydratedWindow: 5, authoritativeWindow: 5, effectiveWindowStart: "2026-07-02T12:00:00.000Z", effectiveWindowDays: 14, effectiveWindowKnown: true },
    effectiveWindowStart: "2026-07-02T12:00:00.000Z",
    effectiveWindowDays: 14
  },
  capabilityGaps: {
    eventCount: 0,
    byKind: { route_absent: 0, route_disabled: 0 },
    byGate: {
      "workspace.allowHostExecution": 0,
      "host-command.runtime": 0,
      "host-command.secure-config": 0,
      "host-command.profile.enabled": 0,
      "host-command.profile.absent": 0,
      "host-command.profile.allowRawIndexDefinitions": 0,
      "host-command.profile.scope": 0
    },
    byScopeReason: {
      "ambiguous-profiles": 0,
      "credential-slot-unresolvable": 0,
      "request-oversize": 0,
      "profile-grammar": 0
    }
  },
  measurementGaps: ["nudgeOffered: PreToolUse category metadata is absent, so offers are underivable"],
  missingSignals: [{
    section: "nudgeOffered",
    signal: "hook_events.PreToolUse",
    reason: "no offer events were captured inside the window"
  }],
  // The readout now always carries its interpretation; the numbers restate the counts above.
  interpretation: {
    version: "hub-adoption-interpretation-v1",
    claim: "observed-routing-share",
    population: "retained-recorded-calls",
    classifierVersion: "hub-adoption-classifier-v1",
    catalogIdentity: "0".repeat(64),
    cohortIdentity: "1".repeat(64),
    observationIdentity: "2".repeat(64),
    ratio: {
      status: "complete-recorded-window",
      numerator: 3,
      denominator: 6,
      contract: "routed / (routed + declined)",
      excluded: { routed: 0, declined: 0, inexpressible: 2, local: 0, "destructive-local": 0, unknown: 4, "failed-attempt": 0 },
      potentiallyRelevantCalls: 12,
      classificationCoverage: 0.6667,
      denominatorCoverage: 0.5,
      unknownShare: 0.3333,
      retainedUnknownSensitivity: { lower: 0.3, upper: 0.5 }
    },
    observation: {
      actorSurfaceCohorts: 0,
      cohortsWithDirectHooks: 0,
      routedCohortsWithoutDirectHooks: 0,
      hookInstallationCoverage: "UNKNOWN",
      uncapturedActivity: "UNKNOWN"
    },
    governanceBenefit: "UNKNOWN",
    limitations: []
  },
  trend: null
};

describe("Hub adoption page", () => {
  it("renders all six stages and distinguishes missing evidence from zero", () => {
    const html = renderToStaticMarkup(createElement(AdoptionDashboardView, { dashboard }));

    for (const label of ["Observed direct", "Nudge offered", "Route attempted", "Policy allowed", "Dispatched", "Succeeded"]) {
      expect(html).toContain(label);
    }
    expect(html).toContain("No signal");
    expect(html).toContain("Evidence not captured in this window.");
    expect(html).toContain("Bounded to 50 actor/surface rows");
    expect(html).toContain("10/10 hook events");
    expect(html).toContain("hook_events.PreToolUse");
    expect(html).toContain("Observed direct calls");
    expect(html).toContain("Tagged-bypass proxy");
    expect(html).toContain("routed / (routed + declined)");
    expect(html).toContain("complete-recorded-window");
  });

  it("shows why the classified ratio is unavailable", () => {
    const unavailable = structuredClone(dashboard);
    unavailable.total.routedRate = null;
    unavailable.interpretation.ratio.status = "unavailable";
    unavailable.measurementGaps = ["direct hook evidence is absent"];

    const html = renderToStaticMarkup(createElement(AdoptionDashboardView, { dashboard: unavailable }));
    expect(html).toContain("Unavailable: direct hook evidence is absent");
  });

  it("keeps the runtime-store projection behind viewer authorization", () => {
    const source = readFileSync(new URL("../lib/dao/adoption.ts", import.meta.url), "utf8");
    expect(source).toContain("await authorizeWebViewer(db, dataset");
    expect(source.indexOf("await authorizeWebViewer")).toBeLessThan(source.indexOf("computeHubAdoption(dataset"));
    expect(source).toContain('{ sections: ["kernel", "host", "receipts"] }');
  });
});
