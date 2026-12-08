import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { hasCriticalSwapPressure, type FleetSystemResources } from "@serai/core";
import { collectHostResourcePressure } from "./host-resource-pressure.js";

export function hostResourcePreflight(resources: FleetSystemResources, allowCriticalSwap = process.env.SERAI_HOST_PREFLIGHT_ALLOW_CRITICAL_SWAP === "1"): { blocked: boolean; summary: string } {
  const swap = resources.swapTotalBytes !== undefined && resources.swapUsedBytes !== undefined
    ? `${(resources.swapUsedBytes / 1024 ** 3).toFixed(2)}/${(resources.swapTotalBytes / 1024 ** 3).toFixed(2)} GiB`
    : "unavailable";
  const criticalSwap = hasCriticalSwapPressure(resources);
  const blocked = criticalSwap && !allowCriticalSwap;
  return {
    blocked,
    summary: `Host preflight: swap=${swap}, node=${resources.nodeProcessCount ?? "unavailable"}, named-mcp=${resources.mcpProcessCount ?? "unavailable"}, possible-mcp-hosts=${resources.possibleMcpHostProcessCount ?? "unavailable"}${blocked ? "; critical swap pressure blocks this gate (set SERAI_HOST_PREFLIGHT_ALLOW_CRITICAL_SWAP=1 to override)" : criticalSwap ? "; critical swap pressure overridden" : ""}`
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = hostResourcePreflight(collectHostResourcePressure());
  console.log(result.summary);
  if (result.blocked) process.exitCode = 1;
}
