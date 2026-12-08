import { hasGovernancePrivilege, resolveActorAccess, type ActorAccessSummary } from "../access.js";
import { assertNoRawSecrets } from "../mcp-config.js";
import { riskRank } from "../policy.js";
import { createReceipt, sha256 } from "../receipt.js";
import type { HubStore } from "../store.js";
import type { HubDataset, RiskLevel, ToolCallReceipt, ToolCatalogEntry, UUID } from "../types.js";
import {
  higherRisk,
  isRiskLevel,
  MCP_RISK_PIN_REASON_MAX_LENGTH,
  MCP_RISK_PIN_REASON_MIN_LENGTH,
  readMcpToolRiskPin,
  RISK_LEVELS,
  storedMcpAnnotationRiskFloor,
  withMcpRiskPin,
  type McpToolRiskPin
} from "./mcp-tool-sync.js";

// Operator MCP tool risk pins (set / clear) and their receipts, split out of extensions.ts
// (A-EXT-MCP-SPLIT). The read side (readMcpToolRiskPin) lives with tool sync, which honors pins.

export interface McpToolRiskPinResult {
  action: "set" | "cleared";
  /** Operator-facing outcome sentence, mirroring `McpToolSyncResult.reason`. */
  reason: string;
  tool: ToolCatalogEntry;
  /** Risk the row carried immediately BEFORE this call. */
  previousRiskLevel: RiskLevel;
  /** Risk the row carries after this call. */
  riskLevel: RiskLevel;
  /** Floor the server's last-synced annotations impose, or undefined when it claimed none. */
  serverFloor?: RiskLevel;
  belowServerFloor: boolean;
  /** The pin now in force. Present for `set`. */
  pin?: McpToolRiskPin;
  /** The pin this call removed. Present for `cleared`. */
  clearedPin?: McpToolRiskPin;
  receipt: ToolCallReceipt;
}

/**
 * Risk pins are a privileged operator control, gated by the SAME mechanism as every other
 * governance edit in this repo (`hasGovernancePrivilege` — owner or admin only; see
 * `modes.ts:assertModeMutationAuthority` and `store/contract.ts:resolveApprovalDecisionPrincipal`).
 *
 * It throws rather than returning a blocked result on purpose: a refused pin must leave NO trace —
 * no receipt, no catalog write — and it is checked before any validation or mutation, so an
 * unauthorized caller also learns nothing about which tools exist. An actor with no active
 * workspace role resolves to `role: undefined`, which fails the gate: omission does not skip it.
 */
function assertMcpRiskPinAuthority(
  dataset: HubDataset,
  input: { workspaceId: UUID; actorId: UUID }
): ActorAccessSummary {
  const access = resolveActorAccess(dataset, input.workspaceId, input.actorId);
  if (!hasGovernancePrivilege(access.role)) {
    throw new Error(
      `Pinning an MCP tool's risk requires an owner or admin actor; got ${access.role ?? "no active role"}.`
    );
  }
  if (!access.userId) {
    throw new Error("Pinning an MCP tool's risk requires an enrolled actor with an owning user.");
  }
  return access;
}

/**
 * Characters a pin reason may never carry. The reason is free text an operator types, and it is
 * then rendered where an AGENT reads it — `hub tools` output, the catalog row's metadata, and the
 * receipt's `input` and `metadata`. C0/C1 controls (`\p{Cc}`) are the LINE-forging and
 * ANSI-escape vector; format characters (`\p{Cf}`) are the VISUAL-spoofing vector (bidi overrides
 * and isolates, zero-width characters, the BOM, the soft hyphen and the tag-character block); and
 * U+2028/U+2029 are neither category but forge lines just as well, so they are listed explicitly.
 *
 * This is the same bar the repo already applies to text crossing into an agent's context — see
 * `SKILL_ADVERTISEMENT_FORBIDDEN_CHARACTERS` (`context/skill-hints.ts`) and `INVISIBLE_UNICODE_RE`
 * (`skill-forge/validation.ts`). Neither is exported, and both enumerate code points rather than
 * using the Unicode categories, so this one is stated locally and slightly WIDER: it also catches
 * the soft hyphen, U+061C, U+180E and the tag characters that a hand-written range misses.
 *
 * A reason is REFUSED, never scrubbed: silently rewriting an attributable human decision would
 * make the audit record a paraphrase. Ordinary non-ASCII prose (Turkish, CJK, accents, and emoji
 * that do not need a joiner) is unaffected — variation selectors are `Mn`, not `Cf`.
 */
const MCP_RISK_PIN_REASON_FORBIDDEN_CHARACTERS = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

function normalizeMcpRiskPinReason(reason: unknown): string {
  const trimmed = typeof reason === "string" ? reason.trim() : "";
  if (trimmed.length < MCP_RISK_PIN_REASON_MIN_LENGTH || trimmed.length > MCP_RISK_PIN_REASON_MAX_LENGTH) {
    throw new Error(
      `An MCP tool risk pin requires a reason of ${MCP_RISK_PIN_REASON_MIN_LENGTH} to ` +
      `${MCP_RISK_PIN_REASON_MAX_LENGTH} characters; got ${trimmed.length}.`
    );
  }
  const forbidden = MCP_RISK_PIN_REASON_FORBIDDEN_CHARACTERS.exec(trimmed);
  if (forbidden) {
    const codePoint = forbidden[0].codePointAt(0) ?? 0;
    throw new Error(
      `An MCP tool risk pin reason may not contain control or formatting characters; found ` +
      `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")} at index ${forbidden.index}. ` +
      "Use one line of plain text: no line breaks, tabs, ANSI escapes, bidi marks or zero-width " +
      "characters (an emoji that needs a zero-width joiner is refused for the same reason)."
    );
  }
  assertNoRawSecrets({ reason: trimmed }, "MCP tool risk pin reason");
  return trimmed;
}

/**
 * Resolve one IMPORTED MCP catalog row by tool id or catalog name, inside the caller's scope. Id
 * wins over name so a name collision can always be broken; an ambiguous name is refused rather
 * than silently resolved to the first match, because the wrong row would get the operator's pin.
 */
function findMcpCatalogToolForPin(dataset: HubDataset, input: {
  workspaceId: UUID;
  projectId?: UUID;
  toolRef: string;
}): ToolCatalogEntry {
  const toolRef = input.toolRef.trim();
  if (!toolRef) throw new Error("An MCP tool risk pin requires a tool id or catalog name.");
  const scoped = dataset.tools.filter((tool) =>
    tool.workspaceId === input.workspaceId &&
    (tool.scope === "global" || !tool.projectId || tool.projectId === input.projectId)
  );
  const matches = scoped.filter((tool) => tool.id === toolRef || tool.name === toolRef);
  if (matches.length === 0) {
    throw new Error(
      `MCP catalog tool "${toolRef}" was not found in this scope. Import the connection's tools first, ` +
      "then pin by catalog name or tool id."
    );
  }
  const importedMatches = matches.filter((tool) =>
    tool.provider === "mcp" && tool.metadata?.importedVia === "hub_mcp_tools"
  );
  if (importedMatches.length === 0) {
    throw new Error(
      `Tool "${toolRef}" is not an imported MCP catalog tool. Risk pins apply only to tools imported ` +
      "from a registered MCP connection."
    );
  }
  const byId = importedMatches.find((tool) => tool.id === toolRef);
  if (byId) return byId;
  if (importedMatches.length > 1) {
    throw new Error(`MCP catalog tool name "${toolRef}" is ambiguous in this scope; use its tool id.`);
  }
  return importedMatches[0] as ToolCatalogEntry;
}

function mcpRiskPinReceipt(input: {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  tool: ToolCatalogEntry;
  action: "set" | "cleared";
  previousRiskLevel: RiskLevel;
  riskLevel: RiskLevel;
  serverFloor?: RiskLevel;
  belowServerFloor: boolean;
  pinReason: string;
  reason: string;
}): ToolCallReceipt {
  return createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_mcp_tool_risk_pin",
    riskLevel: "write",
    status: "executed",
    input: {
      toolId: input.tool.id,
      action: input.action,
      riskLevel: input.riskLevel,
      reason: input.pinReason
    },
    outputHash: sha256({
      reason: input.reason,
      toolId: input.tool.id,
      previousRiskLevel: input.previousRiskLevel,
      riskLevel: input.riskLevel,
      serverFloor: input.serverFloor ?? null
    }),
    metadata: {
      stage: "mcp-tool-risk-pin",
      action: input.action,
      toolId: input.tool.id,
      toolName: input.tool.name,
      connectionId: input.tool.connectionId,
      previousRiskLevel: input.previousRiskLevel,
      riskLevel: input.riskLevel,
      // Explicit null, not an omitted key: "the server claimed no floor" and "nobody looked" are
      // different facts, and an audit record has to be able to tell them apart.
      serverFloor: input.serverFloor ?? null,
      belowServerFloor: input.belowServerFloor,
      pinReason: input.pinReason
    }
  });
}

/**
 * Pin the risk of ONE imported MCP catalog tool. Owner/admin only. The pin outranks the server's
 * annotations in both directions and survives every re-sync; lowering it BELOW the server's floor
 * is allowed — that is the control's whole purpose — and is recorded on the receipt.
 *
 * INVARIANT — this is deliberately NOT an MCP tool, and it is not a web mutation either. The seat
 * check below is the ONLY thing standing between a caller and a tool's risk band, which is the
 * house standard for a CLI-only governance verb (`hub policy-rule-upsert` edits and activates the
 * Cedar bundle under exactly this gate, `apps/cli/src/handlers/governance.ts`). It is sound only
 * because no agent-reachable route exists.
 *
 * **If a later change exposes pinning as a `hub_*` MCP tool or a web mutation, that tool MUST be
 * added to `GOVERNANCE_MUTATING_HUB_TOOLS` (`registry/control-verbs.ts`) and carry
 * `requiresApproval`.** Otherwise an agent running under a wildcard `always_allow` trust preset
 * could pin a `destructive` tool down to `read` — which also sets `requiresApproval: false` — and
 * then invoke it, with no human in the loop. Unlike an operating mode, a pin is **not
 * TTL-bounded**: it holds until an owner or admin explicitly clears it.
 */
export function pinMcpToolRiskOnStore(store: HubStore, input: {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  toolRef: string;
  riskLevel: RiskLevel;
  reason: string;
  now?: string;
}): McpToolRiskPinResult {
  const dataset = store.snapshot();
  assertMcpRiskPinAuthority(dataset, input);
  if (!isRiskLevel(input.riskLevel)) {
    throw new Error(
      `Unknown risk level "${String(input.riskLevel)}". Expected one of ${RISK_LEVELS.join(", ")}.`
    );
  }
  const pinReason = normalizeMcpRiskPinReason(input.reason);
  const tool = findMcpCatalogToolForPin(dataset, input);
  // A disabled row is one discovery dropped: pinning it would rewrite `riskLevel` and
  // `requiresApproval` on a tool that is not routable, and the pin would then spring to life on the
  // sync that re-adds it — a decision made about a tool nobody could inspect. Clearing stays
  // allowed on any status (see `clearMcpToolRiskPinOnStore`): an operator must always be able to
  // withdraw a pin, and a pin set while the tool WAS active still survives a disable/re-enable
  // cycle untouched.
  if (tool.status !== "active") {
    throw new Error(
      `MCP catalog tool ${tool.name} is ${tool.status}, so its risk cannot be pinned. ` +
      "Re-sync the connection to restore the tool first, or clear its existing pin instead."
    );
  }
  const existingPin = readMcpToolRiskPin(tool);
  const previousRiskLevel = tool.riskLevel;
  const serverFloor = storedMcpAnnotationRiskFloor(tool);
  const pin: McpToolRiskPin = {
    riskLevel: input.riskLevel,
    // Re-pointing a pin must NOT overwrite the pre-pin risk with the previous pin's value, or
    // clearing the second pin would restore the first pin instead of the server's own state.
    previousRiskLevel: existingPin?.previousRiskLevel ?? previousRiskLevel,
    setBy: input.actorId,
    setAt: input.now ?? new Date().toISOString(),
    reason: pinReason
  };
  const belowServerFloor = Boolean(serverFloor && riskRank(serverFloor) > riskRank(pin.riskLevel));
  const stored = store.appendTool({
    ...tool,
    riskLevel: pin.riskLevel,
    requiresApproval: pin.riskLevel !== "read",
    metadata: withMcpRiskPin(tool.metadata, pin)
  });
  const reason =
    `Pinned ${tool.name} at ${pin.riskLevel} risk (was ${previousRiskLevel}).` +
    (belowServerFloor ? ` This is below the server's ${serverFloor} annotation floor.` : "");
  const receipt = store.appendReceipt(mcpRiskPinReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    tool: stored,
    action: "set",
    previousRiskLevel,
    riskLevel: pin.riskLevel,
    serverFloor,
    belowServerFloor,
    pinReason,
    reason
  }));
  return {
    action: "set",
    reason,
    tool: stored,
    previousRiskLevel,
    riskLevel: pin.riskLevel,
    ...(serverFloor ? { serverFloor } : {}),
    belowServerFloor,
    pin,
    receipt
  };
}

/**
 * Clear an operator risk pin, restoring raise-only behaviour on the spot: the row returns to the
 * HIGHER of the risk it carried before the pin and the server's current annotation floor. It can
 * never land below that floor — clearing a pin gives the server its say back, it does not grant an
 * amnesty for what the server claims today.
 *
 * Unlike setting a pin this does NOT require an active row. Withdrawing a decision must always be
 * possible, including on a tool discovery has since dropped — otherwise a pin on a disabled row
 * would be stuck until the server chose to re-advertise the tool.
 */
export function clearMcpToolRiskPinOnStore(store: HubStore, input: {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  toolRef: string;
  reason: string;
}): McpToolRiskPinResult {
  const dataset = store.snapshot();
  assertMcpRiskPinAuthority(dataset, input);
  const pinReason = normalizeMcpRiskPinReason(input.reason);
  const tool = findMcpCatalogToolForPin(dataset, input);
  const clearedPin = readMcpToolRiskPin(tool);
  if (!clearedPin) {
    throw new Error(`MCP catalog tool ${tool.name} carries no operator risk pin to clear.`);
  }
  const previousRiskLevel = tool.riskLevel;
  const serverFloor = storedMcpAnnotationRiskFloor(tool);
  const riskLevel = higherRisk(clearedPin.previousRiskLevel, serverFloor);
  const stored = store.appendTool({
    ...tool,
    riskLevel,
    requiresApproval: riskLevel !== "read",
    metadata: withMcpRiskPin(tool.metadata, undefined)
  });
  const reason =
    `Cleared the risk pin on ${tool.name}; risk is now ${riskLevel} (was ${previousRiskLevel}).` +
    (serverFloor ? ` The server's annotation floor is ${serverFloor}.` : "");
  const receipt = store.appendReceipt(mcpRiskPinReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    tool: stored,
    action: "cleared",
    previousRiskLevel,
    riskLevel,
    serverFloor,
    // A cleared pin can never sit below the floor, so this is always false; it is emitted anyway so
    // the key means the same thing on every pin receipt.
    belowServerFloor: false,
    pinReason,
    reason
  }));
  return {
    action: "cleared",
    reason,
    tool: stored,
    previousRiskLevel,
    riskLevel,
    ...(serverFloor ? { serverFloor } : {}),
    belowServerFloor: false,
    clearedPin,
    receipt
  };
}
