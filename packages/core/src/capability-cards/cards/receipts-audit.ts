import type { CapabilityCard } from "../types.js";

export const RECEIPTS_AUDIT_CARD: CapabilityCard = {
  slug: "receipts-audit",
  title: "Receipts and run audit",
  domains: ["runs"],
  tools: ["hub_get_run_timeline", "hub_get_policy_timeline", "hub_record_receipt"],
  oneLiner: "A run can be inspected by timeline and receipt instead of reconstructed from memory after the fact.",
  whenRelevant: {
    tokens: ["receipt", "audit", "timeline", "history", "run", "provenance", "what happened"],
    text: "Use receipts and run audit when someone needs to know exactly what happened, which tool ran, and why it was allowed."
  },
  agentDo: {
    durablePath: 'hub_load_tools("runs") → hub_get_run_timeline',
    cli: "hub run-timeline",
    tool: "hub_get_run_timeline",
    requiredFields: ["runId"],
    note: "Load the run timeline or policy timeline before summarizing an action history; record receipts for work outside invoke-tool."
  },
  depth: {
    skillSlug: "serai-receipts-versioning",
    webPath: "/app/receipts"
  },
  utilitySeconds: 60
};
