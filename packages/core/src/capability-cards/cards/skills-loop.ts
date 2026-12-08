import type { CapabilityCard } from "../types.js";

export const SKILLS_LOOP_CARD: CapabilityCard = {
  slug: "skills-loop",
  title: "Skills loop",
  domains: ["skills", "coach"],
  tools: ["hub_evaluate_skill_forge", "hub_propose_skill", "hub_coach_dismiss"],
  oneLiner: "Repeated useful workflows can become skills, while noisy suggestions can be dismissed for the seat.",
  whenRelevant: {
    tokens: ["skill", "repeat", "workflow", "pattern", "forge", "suggestion", "dismiss"],
    text: "Use the skills loop when a repeated procedure should become reusable agent guidance or a coach suggestion should be dismissed."
  },
  agentDo: {
    durablePath: 'hub_load_tools("skills") → hub_evaluate_skill_forge',
    cli: "hub skill-forge",
    tool: "hub_evaluate_skill_forge",
    requiredFields: ["task"],
    note: "Evaluate whether the session taught a reusable procedure; propose a skill or record a no-skill reason at closeout."
  },
  depth: {
    skillSlug: "serai-skill-forge",
    webPath: "/app/skills"
  },
  utilitySeconds: 90
};
