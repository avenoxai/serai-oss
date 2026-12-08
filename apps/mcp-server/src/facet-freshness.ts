import {
  ALWAYS_FRESH_REFRESH_SECTIONS,
  snapshotProcessFacetFreshnessTelemetry,
  type FreshnessDecision,
  type HubFreshnessPolicy,
  type SupabaseRefreshSectionName
} from "@serai/core";

export const DEFAULT_MCP_FACET_TTL_MS = 15_000;

export const ALWAYS_FRESH_MCP_FACETS = new Set<SupabaseRefreshSectionName>(
  ALWAYS_FRESH_REFRESH_SECTIONS
);

export function mcpFacetTtlMs(value = process.env.SERAI_MCP_FACET_TTL_MS): number {
  if (value === undefined || value.trim() === "") return DEFAULT_MCP_FACET_TTL_MS;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_MCP_FACET_TTL_MS;
}

function debugEnabled(env: NodeJS.ProcessEnv): boolean {
  return ["1", "true", "yes", "on"].includes((env.SERAI_MCP_FACET_DEBUG ?? "").toLowerCase());
}

export function observeMcpFreshnessDecision(
  decision: FreshnessDecision,
  env: NodeJS.ProcessEnv = process.env
): void {
  if (!debugEnabled(env)) return;
  console.debug("[serai:mcp-facet-freshness]", {
    ttlMs: mcpFacetTtlMs(env.SERAI_MCP_FACET_TTL_MS),
    skipped: decision.skippedFresh.length,
    refreshed: decision.hydrated.length
  });
}

export function mcpFreshnessPolicyFromEnv(
  env: NodeJS.ProcessEnv = process.env
): HubFreshnessPolicy | undefined {
  const ttlMs = mcpFacetTtlMs(env.SERAI_MCP_FACET_TTL_MS);
  if (ttlMs === 0) return undefined;
  return {
    ttlMs,
    alwaysFresh: ALWAYS_FRESH_REFRESH_SECTIONS,
    onDecision: (decision) => observeMcpFreshnessDecision(decision, env)
  };
}

export function snapshotMcpFreshnessTelemetry() {
  return snapshotProcessFacetFreshnessTelemetry();
}

export {
  ALWAYS_FRESH_REFRESH_SECTIONS,
  type FreshnessDecision,
  type HubFreshnessPolicy
} from "@serai/core";
