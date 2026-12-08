import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The command-center route hydrated up to 200 agent rows (with the agent_identities join + metadata
// JSON) just to compute data.agents.length === 0. The surface reads only that emptiness + data.source,
// both preserved by a single-row read. Guard the lightweight default + the emptiness gate it relies on.
const route = readFileSync(
  fileURLToPath(new URL("../app/api/dashboards/command-center/route.ts", import.meta.url)),
  "utf8"
);
const client = readFileSync(
  fileURLToPath(new URL("../app/app/command-center/page-client.tsx", import.meta.url)),
  "utf8"
);
const healthCard = readFileSync(
  fileURLToPath(new URL("../app/app/command-center/health-card.tsx", import.meta.url)),
  "utf8"
);

function countDashboardQueries(source: string): number {
  return source.match(/useDashboardQuery</g)?.length ?? 0;
}

describe("command-center first-run read is lightweight", () => {
  it("defaults the agents read to a single row instead of 200", () => {
    expect(route).toContain("defaultValue: 1");
    expect(route).not.toContain("defaultValue: 200");
  });

  it("still gates first-run on emptiness — which a single-row read preserves (0 vs 1)", () => {
    expect(client).toContain("agentsData.agents.length === 0");
  });

  it("folds setup progress into the page-client's single command-center dashboard query", () => {
    // page-client owns exactly ONE query — the command-center envelope that now carries agents+setup.
    expect(countDashboardQueries(client)).toBe(1);
    expect(client).toContain("<CommandCenterHealthCard />");
    expect(route).toContain("getAgentsDashboard");
    expect(route).toContain("getWorkspaceSetupProgress");
    expect(route).toContain("Promise.all");
  });

  it("accounts for the health card's own separate query in the real fetch topology", () => {
    // The rendered <CommandCenterHealthCard /> issues a SECOND, legitimately-distinct dashboard
    // query for the "health" domain. The earlier guard only counted page-client and silently
    // claimed "one query" while two actually fire. Assert the true topology: the command-center
    // surface = page-client (command-center) + health-card (health) = exactly two queries, and the
    // health query targets its own domain (not a duplicate command-center fetch).
    expect(countDashboardQueries(healthCard)).toBe(1);
    expect(healthCard).toContain('useDashboardQuery<HealthDashboard>("health"');
    const surfaceQueryCount = countDashboardQueries(client) + countDashboardQueries(healthCard);
    expect(surfaceQueryCount).toBe(2);
  });
});
