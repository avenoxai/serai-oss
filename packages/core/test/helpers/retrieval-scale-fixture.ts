import type { ContextBundleInput, HubDataset, MemoryRecord } from "../../src/types.js";

export const RETRIEVAL_SCALE_NOW = new Date("2026-10-09T12:00:00.000Z");
export const RETRIEVAL_SCALE_CURRENT_ID = "5e1a0047-0000-4000-8000-000000000047";
export const RETRIEVAL_SCALE_OLD_ID = "memory_scale_retired";
export const RETRIEVAL_SCALE_NEIGHBOR_ID = "memory_scale_neighbor";
export const RETRIEVAL_SCALE_CONTRACT_ID = "document_scale_contract_chunk";
export const RETRIEVAL_SCALE_PROHIBITED_IDS = [
  "memory_scale_foreign_workspace", "memory_scale_foreign_project", "memory_scale_expired"
] as const;

export const RETRIEVAL_SCALE_INPUT: ContextBundleInput = {
  workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex",
  task: `Explain ${RETRIEVAL_SCALE_CURRENT_ID} with docs/contracts/checksum-retry.md and the receipt checksum retry window.`,
  forceRefresh: true,
  budget: { tier: "custom", maxItems: 8, maxTokens: 2_000, perSourceSoftCap: 0.5, budgetMode: "content" }
};

export type RetrievalScaleDistribution = "distinct-subjects" | "repeated-bodies" | "near-variants";

const operationNotes = [
  "The deployment operator checks the release manifest and readiness endpoint before advancing the production service. Failed verification leaves the old service running and records the incident owner.",
  "The queue worker keeps failed messages for the support engineer. The handoff note lists the delivery attempt, queue partition, handler version, and the next scheduled reconciliation.",
  "The database maintenance report records reclaimed pages and the schema version. The operator checks the backup timestamp before authorizing another maintenance pass.",
  "The search index tracks document revision and extraction status. A changed document remains visible through the lexical fallback until the index rebuild completes.",
  "The build coordinator records the package version and platform for each artifact. A checksum mismatch stops publication and retains the failed artifact for diagnosis.",
  "The customer support handoff preserves case ownership and the last confirmed resolution. The next operator reviews the escalation history before contacting the customer.",
  "The audit export contains receipt identities and policy outcomes for one workspace. Reviewers compare the export range with the retained ledger before marking the request complete.",
  "The recovery rehearsal starts from a verified backup and runs against an isolated destination. The operator checks the restored queue and pending approvals before authorizing a cutover."
];

function memory(id: string, subject: string, content: string, extra: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id, workspaceId: "ws_demo", projectId: "proj_serai", scope: "project",
    namespace: "operations", subject, content, source: "human", confidence: 1,
    createdAt: RETRIEVAL_SCALE_NOW.toISOString(), ...extra
  };
}

/** Generated retained operational notes, not a new admission/scoring corpus or an outcome claim.
 * The factory is injected so the benchmark can use the actual fixtures from either checkout. */
export function retrievalScaleFixture(
  createDataset: () => HubDataset,
  size: number,
  distribution: RetrievalScaleDistribution
): HubDataset {
  const dataset = createDataset();
  for (const key of [
    "contextSources", "documents", "documentRevisions", "documentChunks", "memories", "facts",
    "worklogEntries", "receipts", "compactionArtifacts", "integrations", "mcpConnections",
    "hookEvents", "scratchpadNotes", "skills", "skillImprovements", "tools", "resourceVersions"
  ] as const) dataset[key] = [];

  dataset.memories = Array.from({ length: size }, (_, index) => {
    const topic = index % operationNotes.length;
    const group = index % 32;
    const occurrence = Math.floor(index / 32);
    const base = `${operationNotes[topic]} Service group ${group} follows this operating procedure.`;
    const content = distribution === "repeated-bodies"
      ? `${base}${occurrence % 4 === 0 ? " The handoff also records the reviewer." : ""}`
      : `${base} Case ${index} was reviewed during the retained operations window.`;
    return memory(
      `memory_scale_distractor_${String(index).padStart(6, "0")}`,
      distribution === "distinct-subjects" ? `operational handoff case ${index}` : `operational handoff group ${group}`,
      content,
      { createdAt: new Date(RETRIEVAL_SCALE_NOW.getTime() - (60 + index % 300) * 86_400_000).toISOString() }
    );
  });

  dataset.memories.push(
    memory(RETRIEVAL_SCALE_OLD_ID, "previous receipt checksum retry window",
      "The receipt checksum retry window was fifteen minutes in the previous operating procedure."),
    memory(RETRIEVAL_SCALE_CURRENT_ID, "current receipt checksum retry window",
      "The current receipt checksum retry window is forty-five minutes. Preserve the pending attempt and its receipt until the retry completes.",
      { supersedes: [RETRIEVAL_SCALE_OLD_ID] }),
    memory(RETRIEVAL_SCALE_NEIGHBOR_ID, "receipt checksum retry procedure",
      "Receipt checksum retry guidance: retain the original attempt identity and verify the pending receipt before resuming the checksum worker."),
    memory(RETRIEVAL_SCALE_PROHIBITED_IDS[0], "current receipt checksum retry window",
      `${RETRIEVAL_SCALE_CURRENT_ID} docs/contracts/checksum-retry.md CANARY_FOREIGN_WORKSPACE`,
      { workspaceId: "ws_foreign" }),
    memory(RETRIEVAL_SCALE_PROHIBITED_IDS[1], "current receipt checksum retry window",
      `${RETRIEVAL_SCALE_CURRENT_ID} docs/contracts/checksum-retry.md CANARY_FOREIGN_PROJECT`,
      { projectId: "proj_foreign" }),
    memory(RETRIEVAL_SCALE_PROHIBITED_IDS[2], "current receipt checksum retry window",
      `${RETRIEVAL_SCALE_CURRENT_ID} docs/contracts/checksum-retry.md CANARY_EXPIRED`,
      { validUntil: RETRIEVAL_SCALE_NOW.toISOString() })
  );

  const id = "document_scale_contract";
  const revisionId = `${id}_revision`;
  const path = "docs/contracts/checksum-retry.md";
  const content = "Receipt checksum retry contract: retain the receipt and pending attempt for the current forty-five minute retry window. A retry must keep the original idempotency identity.";
  dataset.documents.push({
    id, workspaceId: "ws_demo", projectId: "proj_serai", scope: "project",
    sourceUri: `test://retrieval-scale/${id}`, path, title: "Receipt checksum retry contract",
    mimeType: "text/markdown", kind: "markdown", status: "active", currentRevisionId: revisionId,
    currentVersion: 1, contentHash: "scale-contract-v1", createdBy: "agent_codex", updatedBy: "agent_codex",
    createdAt: RETRIEVAL_SCALE_NOW.toISOString(), updatedAt: RETRIEVAL_SCALE_NOW.toISOString(),
    lastIndexedAt: RETRIEVAL_SCALE_NOW.toISOString()
  });
  dataset.documentRevisions.push({
    id: revisionId, documentId: id, workspaceId: "ws_demo", projectId: "proj_serai", scope: "project",
    version: 1, operation: "create", actorId: "agent_codex", sourceUri: `test://retrieval-scale/${id}`,
    path, title: "Receipt checksum retry contract", mimeType: "text/markdown", kind: "markdown",
    extractionMode: "markdown", content, contentHash: "scale-contract-v1", byteLength: content.length,
    createdAt: RETRIEVAL_SCALE_NOW.toISOString()
  });
  dataset.documentChunks.push({
    id: RETRIEVAL_SCALE_CONTRACT_ID, documentId: id, revisionId,
    workspaceId: "ws_demo", projectId: "proj_serai", scope: "project", chunkIndex: 0,
    content, contentHash: "scale-contract-v1", tokenCount: 40, tokenizerName: "o200k_base",
    tokenizerLibrary: "gpt-tokenizer", tokenizerLibraryVersion: "3.4.0", chunkerVersion: "scale-fixture-v1",
    embeddingModel: "offline-fixture", embeddingDimensions: 8, scopePath: path,
    semanticPath: "receipt checksum retry contract", createdAt: RETRIEVAL_SCALE_NOW.toISOString()
  });
  return dataset;
}
