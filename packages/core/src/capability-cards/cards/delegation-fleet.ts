import type { CapabilityCard } from "../types.js";

export const DELEGATION_FLEET_CARD: CapabilityCard = {
  slug: "delegation-fleet",
  title: "Delegation and fleets",
  domains: ["workflows"],
  tools: ["hub_delegate_task", "hub_delegate_batch", "hub_join_fanout"],
  oneLiner: "Large work can split into claimed lanes, with each delegate checking in, asking questions, and closing out honestly.",
  whenRelevant: {
    tokens: ["delegate", "parallel", "fleet", "lane", "batch", "fanout", "subtask"],
    text: "Use delegation when one task should be split across scoped agent lanes with progress notes, questions, and completion status."
  },
  agentDo: {
    durablePath: 'hub_load_tools("workflows") → hub_delegate_task',
    cli: "hub delegate",
    tool: "hub_delegate_task",
    requiredFields: ["instructions", "assignedActorId", "assignedSurface", "laneClaims"],
    note: "Create a claimed workflow task for another agent; use batch fanout when several non-overlapping lanes should run together."
  },
  depth: {
    skillSlug: "serai-delegation",
    webPath: "/app/fleet"
  },
  utilitySeconds: 120
};
