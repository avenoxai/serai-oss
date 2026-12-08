import type { CapabilityCard } from "../types.js";

export const GOALS_CARD: CapabilityCard = {
  slug: "goals",
  title: "Goals",
  domains: ["goals"],
  tools: ["hub_create_goal", "hub_link_resource_to_goal"],
  oneLiner: "A session can bind work to a concrete goal so retrieval and follow-up stay pointed at the same outcome.",
  whenRelevant: {
    tokens: ["goal", "milestone", "target", "okr", "sprint", "outcome", "focus"],
    text: "Use goals when a task should be anchored to a durable target, milestone, sprint outcome, or OKR."
  },
  agentDo: {
    durablePath: 'hub_load_tools("goals") → hub_create_goal',
    cli: "hub goal",
    tool: "hub_create_goal",
    requiredFields: ["name"],
    note: "Create or update the active goal, then link relevant documents, memories, runs, or checkpoints to that outcome."
  },
  depth: {
    skillSlug: "serai-goals"
  },
  utilitySeconds: 60
};
