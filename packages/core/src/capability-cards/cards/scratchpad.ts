import type { CapabilityCard } from "../types.js";

export const SCRATCHPAD_CARD: CapabilityCard = {
  slug: "scratchpad",
  title: "Scratchpad",
  domains: ["scratchpad"],
  tools: ["hub_scratchpad_write", "hub_report_tool_issue", "hub_scratchpad_list", "hub_scratchpad_get"],
  oneLiner: "Hub friction can be logged as internal dogfood signal without turning it into a memory or a user-facing doc.",
  whenRelevant: {
    tokens: ["friction", "bug", "improvement", "feedback", "dogfood", "scratchpad", "annoying"],
    text: "Use scratchpad when the hub itself slows work down, behaves oddly, or suggests an improvement worth tracking internally."
  },
  agentDo: {
    durablePath: 'hub_load_tools("scratchpad") → hub_scratchpad_write (or hub_report_tool_issue for tool failures)',
    cli: "hub scratchpad write (or hub report-tool-issue for tool failures)",
    tool: "hub_scratchpad_write",
    requiredFields: ["body", "kind", "area"],
    note: "Write broad hub feedback with scratchpad_write; use hub_report_tool_issue when a specific native or MCP tool fails."
  },
  depth: {
    webPath: "/app/scratchpad"
  },
  utilitySeconds: 45
};
