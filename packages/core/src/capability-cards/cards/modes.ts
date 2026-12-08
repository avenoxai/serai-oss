import type { CapabilityCard } from "../types.js";

export const MODES_CARD: CapabilityCard = {
  slug: "modes",
  title: "Operating modes",
  domains: ["tools"],
  tools: ["hub_get_active_mode", "hub_set_mode", "hub_clear_mode"],
  oneLiner: "The hub mode can tighten or relax tool gates for this work, then expire back to the default posture.",
  whenRelevant: {
    tokens: ["mode", "readonly", "read-only", "safe", "yolo", "approval", "posture"],
    text: "Use operating modes when a session needs stricter read-only safety, extra approvals, or a temporary low-friction posture."
  },
  agentDo: {
    durablePath: 'hub_load_tools("tools") → hub_set_mode',
    cli: "hub mode set",
    tool: "hub_set_mode",
    requiredFields: ["mode"],
    note: "Set a scoped operating mode with an expiry when the session needs a different approval posture."
  },
  depth: {
    skillSlug: "serai-tools-and-policy",
    webPath: "/app/settings"
  },
  utilitySeconds: 45
};
