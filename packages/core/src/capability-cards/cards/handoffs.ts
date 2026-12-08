import type { CapabilityCard } from "../types.js";

export const HANDOFFS_CARD: CapabilityCard = {
  slug: "handoffs",
  title: "Handoffs and sharing",
  domains: ["handoffs", "sharing"],
  tools: ["hub_open_handoff", "hub_grant_resource_share", "hub_promote_resource"],
  oneLiner: "Work can move to another seat or audience with the resources, receipts, and access window attached.",
  whenRelevant: {
    tokens: ["handoff", "share", "transfer", "promote", "audience", "grant", "seat"],
    text: "Use handoffs and sharing when work, context, or a resource needs to move cleanly to another person, crew, or audience."
  },
  agentDo: {
    durablePath: 'hub_load_tools("handoffs") → hub_open_handoff',
    cli: "hub handoff-open",
    tool: "hub_open_handoff",
    requiredFields: ["task", "summary"],
    note: "Open the handoff with the relevant context package; grant or promote resources only through the sharing route."
  },
  depth: {
    skillSlug: "serai-handoffs"
  },
  utilitySeconds: 75
};
