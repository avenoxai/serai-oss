/**
 * What to do next for each evidence refusal of a governed memory write on the MCP surface, keyed by
 * the stable rejection code. The CLI attaches the same four hints to the payload its verb prints
 * (apps/cli/src/handlers/memory.ts); an MCP client has no `hub receipts` verb, so the wording here
 * points at the `receipt` a governed MCP call returns instead. Each sentence restates the admission
 * rule in packages/core/src/memory.ts (the source-receipt checks) and nothing else: no receipt id,
 * no scope id, no path, and no advice to change scope or widen an audience.
 */
export const MCP_MEMORY_EVIDENCE_HINTS = {
  source_receipt_not_found:
    "The cited id is not a recorded receipt. Cite the 'receipt.id' a governed tool call returned in this workspace.",
  source_receipt_scope_mismatch:
    "A memory write may cite only receipts from its own workspace: a project-scoped write accepts that project's receipts and receipts with no 'projectId'; a workspace-scoped write accepts only receipts with no 'projectId'. Check the cited receipt's 'projectId' against the scope of this write.",
  source_receipt_not_eligible:
    "A receipt whose 'status' is 'blocked' or 'failed' is not evidence. Cite a receipt with another status.",
  source_receipt_not_readable:
    "This actor may not read the cited receipt, so it cannot be this write's evidence. Cite a receipt this actor is allowed to read."
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Add a `hint` to a governed invocation result the hub refused for its memory evidence.
 *
 * The refusal is a blocked invocation whose `output` is `{ status: "rejected", code, reason }`, not
 * a thrown error. Only that exact shape with one of the four evidence codes gains a hint; every
 * other result is returned as the same object, and a result that already carries a `hint` keeps
 * it. Nothing about the decision, the receipt or the output changes.
 */
export function withMcpMemoryEvidenceHint<T>(result: T): T {
  if (!isRecord(result) || result.decision !== "blocked" || "hint" in result) return result;
  const output = result.output;
  if (!isRecord(output) || output.status !== "rejected" || typeof output.code !== "string") return result;
  if (!Object.hasOwn(MCP_MEMORY_EVIDENCE_HINTS, output.code)) return result;
  return { ...result, hint: MCP_MEMORY_EVIDENCE_HINTS[output.code as keyof typeof MCP_MEMORY_EVIDENCE_HINTS] };
}
