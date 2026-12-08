import type { CapabilityCard } from "../types.js";

export const APPROVALS_CARD: CapabilityCard = {
  slug: "approvals",
  title: "Approval gates",
  domains: ["approvals"],
  tools: ["hub_request_approval", "hub_list_pending_approvals"],
  oneLiner: "Risky calls can require your sign-off first; the agent asks once, then the decision lands in the audit trail.",
  whenRelevant: {
    tokens: ["approve", "approval", "signoff", "permission", "confirm", "risk", "destructive"],
    text: "Use approval gates when a task needs explicit human sign-off before risky, external, or destructive work continues."
  },
  agentDo: {
    durablePath: 'hub_load_tools("approvals") → hub_request_approval',
    cli: "hub approval",
    tool: "hub_request_approval",
    requiredFields: ["toolName", "reason", "riskLevel"],
    note: "Open a scoped approval request before the risky call; the approved follow-up is receipted against the same decision."
  },
  depth: {
    skillSlug: "serai-approvals",
    webPath: "/app/approvals"
  },
  utilitySeconds: 60
};
