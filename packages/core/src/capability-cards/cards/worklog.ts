import type { CapabilityCard } from "../types.js";

export const WORKLOG_CARD: CapabilityCard = {
  slug: "worklog",
  title: "Worklog",
  audience: "orchestrator",
  domains: ["worklog"],
  tools: ["hub_append_worklog", "hub_get_worklog"],
  oneLiner: "Capture decisions, milestones, and direction changes so the next agent starts from the current truth.",
  whenRelevant: {
    tokens: ["decision", "milestone", "direction", "handoff", "status", "worklog"],
    text: "Use worklog when a durable decision, milestone, or direction change should be easy for the next agent to recover."
  },
  agentDo: {
    durablePath: 'hub_load_tools("worklog") -> hub_append_worklog',
    cli: "hub log --kind decision --title <title> --summary <summary>",
    tool: "hub_append_worklog",
    requiredFields: ["kind", "title", "summary"],
    note: "Append concise project or workspace-global worklog entries instead of burying key decisions in chat."
  },
  depth: {
    skillSlug: "serai-worklog"
  },
  utilitySeconds: 90
};
