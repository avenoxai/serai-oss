import type { RiskLevel, ToolCatalogEntry, UUID } from "../types.js";

/**
 * Leaf helpers shared by the extension catalog (extensions.ts) and the MCP-connection modules
 * (extensions/mcp-*.ts). extensions.ts is on the slim hook's eager import graph through the store
 * adapters, so this module must stay a leaf: type-only imports, no runtime edge.
 */
export function slugify(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/(^-|-$)/g, "").slice(0, 96);
}

export function scoped(projectId?: UUID): { scope: "global" | "project"; projectId?: UUID } {
  return projectId ? { scope: "project", projectId } : { scope: "global" };
}

// Pin parsing and normalization are pure catalog projections shared by MCP sync and stores.
// Keep them here so store boundaries do not pull MCP discovery onto the slim hook graph.
export const RISK_LEVELS = ["read", "write", "external", "destructive"] as const satisfies readonly RiskLevel[];

export function isRiskLevel(value: unknown): value is RiskLevel {
  return typeof value === "string" && (RISK_LEVELS as readonly string[]).includes(value);
}

/**
 * A workspace owner's or admin's recorded decision about ONE imported MCP tool's risk.
 *
 * An MCP server's `annotations` are a CLAIM (see `McpToolAnnotations`); a pin is an attributable
 * human judgement, and it outranks the claim in BOTH directions — the raise-only floor is not
 * applied while a pin is in force. That is the whole point: a server that declares
 * `destructiveHint: true` (rightly, sloppily, or maliciously) otherwise makes the tool
 * `destructive` for good, which `never_allow`s it for every editor and operator seat with no way
 * back. `previousRiskLevel` is the risk the row carried before the FIRST pin was set, so clearing
 * the pin can restore it instead of guessing.
 */
export interface McpToolRiskPin {
  riskLevel: RiskLevel;
  /** Risk immediately before the first pin; preserved verbatim when a pin is re-pointed. */
  previousRiskLevel: RiskLevel;
  /** The acting actor id, matching how other MCP governance edits attribute their decisions. */
  setBy: UUID;
  setAt: string;
  reason: string;
}

export function mcpMetadataRecord(metadata: Record<string, unknown> | undefined): Record<string, unknown> {
  const mcp = metadata?.mcp;
  return mcp && typeof mcp === "object" && !Array.isArray(mcp) ? mcp as Record<string, unknown> : {};
}

/**
 * Strictly parse `metadata.mcp.riskPin`. A malformed pin is IGNORED rather than trusted, which
 * falls the tool back to the raise-only server floor — the safe direction, since a pin is the only
 * thing that can lower risk below what a server claimed.
 */
export function readMcpToolRiskPin(tool: Pick<ToolCatalogEntry, "metadata"> | undefined): McpToolRiskPin | undefined {
  const value = mcpMetadataRecord(tool?.metadata).riskPin;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (!isRiskLevel(record.riskLevel) || !isRiskLevel(record.previousRiskLevel)) return undefined;
  if (typeof record.setBy !== "string" || !record.setBy.trim()) return undefined;
  if (typeof record.setAt !== "string" || !record.setAt.trim()) return undefined;
  if (typeof record.reason !== "string" || !record.reason.trim()) return undefined;
  return {
    riskLevel: record.riskLevel,
    previousRiskLevel: record.previousRiskLevel,
    setBy: record.setBy,
    setAt: record.setAt,
    reason: record.reason
  };
}

/** Keep the effective catalog projection aligned with a valid operator pin at every store boundary. */
export function normalizeMcpToolRiskPin(tool: ToolCatalogEntry): ToolCatalogEntry {
  const pinnable = tool.provider === "mcp" && tool.metadata?.importedVia === "hub_mcp_tools";
  const pin = pinnable ? readMcpToolRiskPin(tool) : undefined;
  if (!pin) return tool;
  const requiresApproval = pin.riskLevel !== "read";
  if (tool.riskLevel === pin.riskLevel && tool.requiresApproval === requiresApproval) return tool;
  return { ...tool, riskLevel: pin.riskLevel, requiresApproval };
}
