import type { CapabilityCard } from "../types.js";

export const CHECKPOINTS_VERSIONS_CARD: CapabilityCard = {
  slug: "checkpoints-versions",
  title: "Checkpoint before destructive work",
  domains: ["versions"],
  oneLiner: "Before risky changes, I can create a hub checkpoint so rollback stays planned, scoped, and approval-gated.",
  whenRelevant: {
    tokens: ["destructive", "rollback", "undo", "checkpoint", "revert", "restore"],
    text: "Use hub checkpoints before destructive or hard-to-undo work so risky changes can be rolled back through the version ledger."
  },
  agentDo: {
    durablePath: 'hub_load_tools("versions") → hub_create_checkpoint',
    cli: "hub checkpoint",
    tool: "hub_create_checkpoint",
    requiredFields: ["name"],
    note: "Snapshot scoped resource versions now; rollback later is approval-gated via hub_plan_checkpoint_rollback → hub_apply_checkpoint_rollback (never self-applied)."
  },
  depth: {
    skillSlug: "serai-receipts-versioning"
  },
  utilitySeconds: 30
};
