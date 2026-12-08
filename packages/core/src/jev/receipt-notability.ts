import { isAdvisoryScorerReceipt } from "../receipt.js";
import type { ToolCallReceipt } from "../types.js";
import { JEV_CONSENT_TOOL } from "./consent.js";
import { canonicalTimestamp } from "./canonical.js";
import type { QuestionContributor } from "./privacy.js";
import { createJevArmRunner, type JevArmHost } from "./runner.js";
import type { JevScope } from "./records.js";

/** Code constant: promotion requires a separate measured change; never a request/env option. */
export const RECEIPT_NOTABILITY_MODE = "shadow" as const;
const DIGEST_LIMIT = 24;
const STATUSES = ["planned", "blocked", "executed", "failed"] as const;
const RISKS = ["read", "write", "external", "destructive"] as const;
export interface ReceiptDigestItem {
  readonly receiptId: string;
  readonly startedAt: string;
  readonly status: ToolCallReceipt["status"];
  readonly risk: ToolCallReceipt["riskLevel"];
}

/** New, deterministic read surface. No receipt is hidden because of a model score. */
export function buildReceiptNotabilityDigest(receipts: readonly ToolCallReceipt[], scope: JevScope): readonly ReceiptDigestItem[] {
  return receipts
    .filter((r) => r.workspaceId === scope.workspaceId && (r.projectId ?? null) === (scope.projectId ?? null) && r.actorId === scope.actorId)
    // Do not recursively score this subsystem's own audit bookkeeping.
    .filter((r) => !isAdvisoryScorerReceipt(r) && r.toolName !== JEV_CONSENT_TOOL)
    .map((r) => ({ receiptId: r.id, startedAt: canonicalTimestamp(r.startedAt), status: r.status, risk: r.riskLevel }))
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt) || (a.receiptId < b.receiptId ? -1 : a.receiptId === b.receiptId ? 0 : 1))
    .slice(0, DIGEST_LIMIT);
}

/** Only code-owned category labels and aggregate counts; no ids, dates, actors, text or tool names. */
export function receiptNotabilityContributors(digest: readonly ReceiptDigestItem[]): readonly QuestionContributor[] {
  const contributors: QuestionContributor[] = [];
  for (const status of STATUSES) for (const risk of RISKS) {
    const count = digest.filter((item) => item.status === status && item.risk === risk).length;
    if (!count) continue;
    contributors.push({
      id: `receipt.${status}.${risk}`,
      question: { type: "score", instructions: "Rate the attention warranted by this class of recorded events. This is review prioritisation only, never a safety or permission judgement.", criteria: ["Routine review", "Worth reviewing", "Prompt review may be useful"] },
      fields: [
        { kind: "public-excerpt", sensitivity: "public", value: `Event status category: ${status}. Tool risk category: ${risk}.` },
        { kind: "aggregate-count", sensitivity: "internal", value: count }
      ]
    });
  }
  return contributors;
}

/** Shadow proof reader. Its one caller is the CLI receipt listing, via recordReceiptListingShadow (jev/host.ts). */
export function createReceiptNotabilityReader(host: JevArmHost, options: Parameters<typeof createJevArmRunner>[1] = {}) {
  const run = createJevArmRunner(host, options);
  return (input: { receipts: readonly ToolCallReceipt[]; scope: JevScope; eventId: string; surface: "cli" | "mcp" | "web"; replayReceiptId?: string }) => {
    const incumbent = buildReceiptNotabilityDigest(input.receipts, input.scope);
    return run({ ...input, phase: "interactive", mode: RECEIPT_NOTABILITY_MODE, incumbentArm: "receipt-notability.recency.v1", incumbent, contributors: () => receiptNotabilityContributors(incumbent) });
  };
}
