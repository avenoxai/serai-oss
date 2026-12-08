import type { CapabilityCard } from "../types.js";

export const WAR_ROOM_CARD: CapabilityCard = {
  slug: "war-room",
  title: "War room",
  domains: ["war-room"],
  tools: ["hub_emit_war_room_event", "hub_war_room_snapshot"],
  oneLiner: "Live project activity can be emitted to the war room so operators see progress without polling every run.",
  whenRelevant: {
    tokens: ["war", "room", "activity", "status", "operator", "progress", "snapshot"],
    text: "Use the war room when operators need live project activity, progress events, or a snapshot across active work."
  },
  agentDo: {
    durablePath: 'hub_load_tools("war-room") → hub_emit_war_room_event',
    cli: "hub war-room-emit",
    tool: "hub_emit_war_room_event",
    requiredFields: ["eventType", "title"],
    note: "Emit concise project activity when it helps operators coordinate; read a snapshot before summarizing live status."
  },
  depth: {
    skillSlug: "serai-handoffs",
    webPath: "/app/war-room"
  },
  utilitySeconds: 45
};
