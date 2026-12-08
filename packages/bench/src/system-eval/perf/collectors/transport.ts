import { readFileSync } from "node:fs";
import { join } from "node:path";
import { countTokens } from "@serai/core";
import { provenanceFor, type PerfCollectorResult } from "./types.js";

function countMatches(source: string, pattern: RegExp): number {
  return source.match(pattern)?.length ?? 0;
}

export function collectTransportMetrics(root = process.cwd()): PerfCollectorResult {
  const commandCenterPath = "apps/web/app/app/command-center/page-client.tsx";
  const envelopePath = "apps/web/app/api/dashboards/_lib/envelope.ts";
  const commandCenter = readFileSync(join(root, commandCenterPath), "utf8");
  const envelope = readFileSync(join(root, envelopePath), "utf8");
  const queryCount = countMatches(commandCenter, /useDashboardQuery</g);
  const commandCenterBytes = Buffer.byteLength(commandCenter);
  const envelopeBytes = Buffer.byteLength(envelope);
  const recordsBudgets = /responseBudget|byteLength|parseMs|tokenCount|tokenEstimate/.test(envelope);

  // All source-derived: `useDashboardQuery<` occurrences and byte/token sizes of the
  // files themselves. No request is issued, so none of this is a runtime measurement.
  const metrics = {
    "web.command_center.dashboard_queries": queryCount,
    "transport.dashboard_response_budget_recorded": recordsBudgets ? 1 : 0,
    "transport.command_center_source_bytes": commandCenterBytes,
    "transport.command_center_source_tokens": countTokens(commandCenter, "mixed"),
    "transport.dashboard_envelope_source_bytes": envelopeBytes,
    "transport.dashboard_envelope_source_tokens": countTokens(envelope, "mixed")
  };

  return {
    collector: "transport",
    evidence: { enabled: true, status: "ok", provenance: "structural", reason: "source-text dashboard query counts and file sizes" },
    metrics,
    metricProvenance: provenanceFor(metrics, "structural"),
    artifactPaths: [commandCenterPath, envelopePath]
  };
}
