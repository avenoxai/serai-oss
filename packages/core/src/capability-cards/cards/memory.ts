import type { CapabilityCard } from "../types.js";

export const MEMORY_CARD: CapabilityCard = {
  slug: "memory",
  title: "Memory",
  domains: ["memory"],
  tools: ["hub_record_memory", "hub_search_external_memory", "hub_plan_memory_offload"],
  oneLiner: "Stable facts and preferences can be saved once, scoped correctly, and reused by future agents.",
  whenRelevant: {
    tokens: ["remember", "memory", "preference", "fact", "decision", "constraint", "always"],
    text: "Use memory when a stable fact, preference, decision, or project constraint should survive beyond the current session."
  },
  agentDo: {
    durablePath: 'hub_load_tools("memory") → hub_record_memory',
    cli: "hub memory record",
    tool: "hub_record_memory",
    requiredFields: ["namespace", "subject", "content"],
    note: "Record durable facts through the hub memory route; secrets stay out of memory and use vault references instead."
  },
  depth: {
    skillSlug: "serai-memory",
    webPath: "/app/memory"
  },
  utilitySeconds: 75
};
