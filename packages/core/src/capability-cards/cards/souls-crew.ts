import type { CapabilityCard } from "../types.js";

export const SOULS_CREW_CARD: CapabilityCard = {
  slug: "souls-crew",
  title: "Souls and crew",
  domains: ["souls", "crew"],
  tools: ["hub_record_soul_event", "hub_resolve_crew_context", "hub_create_seat_profile"],
  oneLiner: "Persona and seat context can follow the work without overriding facts, policy, or approval gates.",
  whenRelevant: {
    tokens: ["persona", "soul", "crew", "seat", "tone", "behalf", "profile"],
    text: "Use souls and crew when the agent needs persona continuity, operating-on-behalf-of context, or seat-specific working style."
  },
  agentDo: {
    durablePath: 'hub_load_tools("souls") → hub_record_soul_event',
    cli: "hub soul-event",
    tool: "hub_record_soul_event",
    requiredFields: ["profileId", "event"],
    note: "Record persona evolution only when it is durable and safe; resolve crew context before acting on behalf of a seat."
  },
  depth: {
    skillSlug: "serai-souls-and-crew",
    webPath: "/app/soul"
  },
  utilitySeconds: 60
};
