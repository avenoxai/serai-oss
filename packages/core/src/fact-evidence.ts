import { FactEvidenceError } from "./facts.js";
import { resolveResourceMarking } from "./sharing/audience.js";
import type { HubDataset, ResourceMarking, ToolCallReceipt, UUID } from "./types.js";

// SDK impact: FACT_EVIDENCE_SDK_IMPACT in sdk-evolution.ts (runtime-only, owner: memory).

// FactEvidenceError, the validAt guard and the conflict key live in facts.ts: facts.ts is on the
// slim hook's eager import graph (hook-import-graph.test.ts), and importing this module from it
// would add a hot-path module for helpers that are only needed on the governed write.
export { FactEvidenceError, type FactEvidenceErrorCode } from "./facts.js";

/** Do not silently turn an explicitly malformed evidence/date field into an omitted field. */
export function optionalFactStringField(
  input: Record<string, unknown>,
  key: "sourceReceiptId" | "validAt"
): string | undefined {
  const value = input[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new FactEvidenceError("invalid_fact_input", `Fact ${key} must be a non-empty string when provided.`);
  }
  return value;
}

export interface FactEvidenceBinding {
  workspaceId: UUID;
  projectId?: UUID;
  sourceReceiptId: UUID;
}

/**
 * Validate a supplied pointer before constructing/appending a scope-visible fact.
 * The host supplies the EXISTING audience-read decision, not a caller-supplied flag.
 * Read access alone never authorizes publishing private/crew evidence as org truth.
 *
 * Source audience: an explicit receipt marking (an operator audience change) wins. An UNMARKED
 * receipt — every receipt a normal flow writes, since appendReceipt never marks — takes the
 * audience of its own scope (project-shared for a project receipt, workspace-shared for a
 * workspace-global one), exactly as memory evidence does (`reconcileMemoryOnDataset`, and the
 * authoritative SQL reconciler's `coalesce(marking.audience, <receipt scope>)`). That is the
 * receipt's visibility ceiling, so it never widens anything: the scope check below already keeps
 * a project receipt from grounding a fact outside its project, and the actor read decision and
 * target-coverage checks still run against the derived marking. More than one marking, or one
 * that disagrees with the receipt's workspace/project, fails closed rather than falling back.
 *
 * These are snapshot preconditions, NOT a durable transaction or a semantic claim that a
 * receipt proves the fact's value. The Supabase backend pages every audience marking up to a
 * ceiling and records per-workspace completeness in `resourceMarkingHorizons` (PRLAND-0923-F10);
 * the governed caller (hub.record_fact) also point-reads the cited receipt's own audience rows
 * (`ensureResourceAudienceLoaded`) where the store offers that read, and then passes an empty
 * horizon list with a `complete-marking-set:` reason, because the point read settles this one
 * receipt. A store without the point read passes its snapshot horizons, so an absence the
 * snapshot cannot vouch for resolves to the owner-only UNKNOWN marking instead of the wider scope
 * audience. The evidence is required (PRLAND-0923-F10 round 2, F6): there is no bare-array form.
 */
export function assertFactSourceEvidence(
  dataset: Pick<HubDataset, "receipts" | "resourceMarkings" | "resourceMarkingHorizons">,
  binding: FactEvidenceBinding,
  isReadable: (receipt: ToolCallReceipt, marking: ResourceMarking) => boolean
): void {
  // Check order is part of the contract: a caller learns nothing it could not already see.
  //  - An absent id and an id that exists in ANOTHER workspace/project answer identically
  //    (`fact_source_unavailable`), so the check is not a cross-scope existence oracle.
  //  - The actor read decision runs before the status check, so an unreadable receipt does not
  //    disclose whether it was executed, planned, blocked or failed.
  const matches = dataset.receipts.filter((receipt) => receipt.id === binding.sourceReceiptId);
  const receipt = matches.length === 1 ? matches[0]! : undefined;
  if (!receipt || receipt.workspaceId !== binding.workspaceId ||
      (receipt.projectId !== undefined && receipt.projectId !== binding.projectId)) {
    throw new FactEvidenceError("fact_source_unavailable", "Fact evidence is unavailable in the fact's scope.");
  }

  const markings = dataset.resourceMarkings.filter((marking) =>
    marking.resourceKind === "receipt" && marking.resourceId === receipt.id
  );
  const explicit = markings[0];
  if (markings.length > 1 || (explicit && (explicit.workspaceId !== receipt.workspaceId ||
      (explicit.projectId !== undefined && explicit.projectId !== receipt.projectId)))) {
    throw new FactEvidenceError("fact_source_audience_unknown", "Fact evidence has an ambiguous or conflicting audience binding.");
  }
  // Validated above: zero markings, or exactly one consistent with the receipt. The shared
  // dual-read resolver returns that explicit marking, or synthesizes the scope audience.
  const marking = resolveResourceMarking({ resourceMarkings: markings, resourceMarkingHorizons: dataset.resourceMarkingHorizons }, {
    workspaceId: receipt.workspaceId,
    projectId: receipt.projectId,
    scope: receipt.projectId ? "project" : "global",
    createdAt: receipt.startedAt
  }, "receipt", receipt.id);
  if (!isReadable(receipt, marking)) {
    throw new FactEvidenceError("fact_source_not_readable", "Fact evidence is not readable by the current actor.");
  }
  if (receipt.status !== "executed") {
    throw new FactEvidenceError("fact_source_not_eligible", "Fact evidence must reference an executed receipt.");
  }

  // Facts currently have only project/global visibility, not a private target audience.
  // This intentionally refuses implicit promotion, even for a privileged reader.
  const projectTarget = binding.projectId !== undefined;
  const audienceCoversTarget = marking.audience === "workspace-shared" ||
    (projectTarget && marking.audience === "project-shared" && marking.projectId === binding.projectId);
  const ceilingCoversTarget = marking.maxAudience === undefined ||
    marking.maxAudience === "workspace-shared" ||
    (projectTarget && marking.maxAudience === "project-shared");
  if (!audienceCoversTarget || !ceilingCoversTarget) {
    throw new FactEvidenceError("fact_source_audience_expansion", "Fact visibility would exceed the source evidence audience or ceiling.");
  }
}
