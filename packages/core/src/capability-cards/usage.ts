import { HUB_TOOL_DOMAIN_MAP } from "../registry/control-verbs.js";
import type { ToolCallReceipt } from "../types.js";
import type { HubToolDomain } from "./types.js";

export function computeDomainUsage(receipts: readonly ToolCallReceipt[]): ReadonlyMap<HubToolDomain, number> {
  const usage = new Map<HubToolDomain, number>();

  for (const receipt of receipts) {
    const domain = Object.prototype.hasOwnProperty.call(HUB_TOOL_DOMAIN_MAP, receipt.toolName) ? HUB_TOOL_DOMAIN_MAP[receipt.toolName] : undefined;
    if (!domain) continue;
    usage.set(domain, (usage.get(domain) ?? 0) + 1);
  }

  return usage;
}
