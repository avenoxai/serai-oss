import type { CapabilityCard } from "../types.js";

export const GOVERNED_ROUTING_CARD: CapabilityCard = {
  slug: "governed-routing",
  title: "Governed tool routing",
  domains: ["tools", "invocations", "connectors"],
  tools: ["hub_load_tools", "hub_invoke_tool", "hub_enable_connector", "hub_register_mcp_connection"],
  oneLiner: "External tools can route through the hub so policy, approvals, receipts, and connector state stay in one place.",
  whenRelevant: {
    tokens: ["tool", "connector", "mcp", "github", "slack", "external", "invoke", "mode"],
    text: "Use governed routing when an agent needs an external tool, connector, MCP server, ACP call, or hub mode change."
  },
  agentDo: {
    durablePath: 'hub_load_tools("tools") → hub_invoke_tool',
    cli: "hub invoke-tool",
    tool: "hub_invoke_tool",
    requiredFields: ["toolName"],
    note: "Load the needed domain and invoke external or governed work through the hub so policy checks and receipts wrap the call."
  },
  depth: {
    skillSlug: "serai-tools-and-policy",
    webPath: "/app/tools"
  },
  utilitySeconds: 90
};
