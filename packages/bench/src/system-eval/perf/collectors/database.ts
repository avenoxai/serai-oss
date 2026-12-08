import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { provenanceFor, type PerfCollectorResult } from "./types.js";

function sourceSlice(source: string, startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, Math.max(start, 0));
  if (start === -1 || end === -1 || end <= start) return source;
  return source.slice(start, end);
}

function countMatches(source: string, pattern: RegExp): number {
  return source.match(pattern)?.length ?? 0;
}

export function collectDatabaseMetrics(root = process.cwd()): PerfCollectorResult {
  const relativePath = "apps/web/lib/dao/control-plane-overview.ts";
  const source = readFileSync(join(root, relativePath), "utf8");
  const readsPath = "apps/web/lib/dao/control-plane-overview-reads.ts";
  const sharedReads = existsSync(join(root, readsPath)) ? readFileSync(join(root, readsPath), "utf8") : "";
  const overviewDao = sourceSlice(source, "async function fetchAgentSessions", "export async function getContextDashboard") + sharedReads;
  const queryCount = countMatches(overviewDao, /\.from\(/g) + countMatches(overviewDao, /\.rpc\(/g);
  const serialAwaitCount = countMatches(overviewDao, /const [a-zA-Z0-9_]+ = await /g);
  const integrationFanout = /map\(async \(row\)[\s\S]*?tool_catalog_entries/.test(overviewDao) ? 6 : 1;

  // Every value here is a regex count over DAO source text: a refactor that moves a
  // `.from(` behind a helper changes the number without changing a single query. They
  // are declared `structural` so the comparator never mistakes them for a measurement.
  const metrics = {
    "web.agents_overview.query_count": queryCount + Math.max(0, integrationFanout - 1),
    "web.agents_overview.serial_awaits": serialAwaitCount,
    "web.agents_overview.integration_fanout": integrationFanout
  };

  return {
    collector: "database",
    evidence: { enabled: true, status: "ok", provenance: "structural", reason: "source-text query counts, not executed queries" },
    metrics,
    metricProvenance: provenanceFor(metrics, "structural"),
    artifactPaths: [relativePath, ...(sharedReads ? [readsPath] : [])]
  };
}
