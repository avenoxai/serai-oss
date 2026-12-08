import type { CapabilityCard } from "../types.js";

export const TRIGGERS_CARD: CapabilityCard = {
  slug: "triggers",
  title: "Triggers and events",
  domains: ["triggers"],
  tools: ["hub_register_trigger", "hub_list_inbound_events"],
  oneLiner: "Recurring or inbound work can start from a registered trigger instead of relying on someone to remember.",
  whenRelevant: {
    tokens: ["trigger", "webhook", "schedule", "event", "cron", "inbound", "automation"],
    text: "Use triggers when a webhook, schedule, code event, or inbound signal should start hub-managed work."
  },
  agentDo: {
    durablePath: 'hub_load_tools("triggers") → hub_register_trigger',
    cli: "hub trigger-register",
    tool: "hub_register_trigger",
    requiredFields: ["name", "sourceProvider", "sourceEvent"],
    note: "Register the trigger through the hub so inbound events, dispatch, and orphan checks stay auditable."
  },
  depth: {
    skillSlug: "serai-triggers-events",
    webPath: "/app/triggers"
  },
  utilitySeconds: 90
};
