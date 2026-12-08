import { describe, expect, it } from "vitest";
import { redactSecretsForEmbedding } from "../src/encryption.js";
import {
  buildRetrievalDocumentEmbeddingRequest,
  capRetrievalEmbeddingContent
} from "../src/retrieval/embedding-keys.js";
import { retrieveForContext } from "../src/retrieval/engine.js";
import { buildSearchableRecords, type SearchableRecord } from "../src/retrieval/records.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createReceipt } from "../src/receipt.js";
import { buildRetrievalEmbeddingCandidates } from "../src/supabase/retrieval-runtime.js";
import type { SupabaseStoreContext } from "../src/supabase/context.js";

const RECEIPT_ID = "00000000-0000-4000-8000-00000000cafe";
const QUERY = `orion cedar receipt cap verified ${RECEIPT_ID}`;
const retrievalInput = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const,
  task: QUERY,
  forceRefresh: true
};

const candidateContext = {
  retrievalEmbeddingProvider: {
    name: "deterministic-test",
    defaultModel: "deterministic-test-model"
  },
  resolveAlias: (value: string) => value,
  resolveScope: async (_workspaceId: string, projectId?: string) => ({
    workspaceId: "ws_demo",
    ...(projectId ? { projectId: "proj_serai" } : {}),
    ownerId: "owner_demo"
  })
} as unknown as SupabaseStoreContext;

async function receiptCandidate(metadataFields: number) {
  const dataset = createDemoDataset();
  const receipt = createReceipt({
    id: RECEIPT_ID,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    toolName: "hub.verify_embedding_content_cap",
    riskLevel: "read",
    status: "executed",
    input: { query: QUERY },
    safeSummary: { decision: QUERY },
    metadata: {}
  });
  receipt.metadata = Object.fromEntries(Array.from(
    { length: metadataFields },
    (_, index) => [`detail_${index}`, `metadata tail ${index} `.repeat(80)]
  ));
  dataset.receipts.push(receipt);
  const record = buildSearchableRecords(dataset, retrievalInput)
    .find((item) => item.sourceId === receipt.id) as SearchableRecord;
  const candidates = await buildRetrievalEmbeddingCandidates(candidateContext, [record], retrievalInput);
  const candidate = candidates.get("embedding_receipts")?.[0];
  if (!candidate) throw new Error("Expected an embedding_receipts candidate.");
  return { candidate, dataset, receipt, record };
}

describe("embedding receipt stored content cap", () => {
  it("stores over-cap content at the same cap used by the embedding request", async () => {
    const { candidate, record } = await receiptCandidate(80);
    const redacted = redactSecretsForEmbedding(record.content).text;
    const capped = capRetrievalEmbeddingContent(redacted, record.sourceKind);
    const request = buildRetrievalDocumentEmbeddingRequest(record);

    expect(redacted.length).toBeGreaterThan(capped.length);
    expect(candidate.rowBase.content).toHaveLength(capped.length);
    expect(candidate.rowBase.content).toBe(capped);
    expect(candidate.embeddingRequest).toEqual(request);
    expect(request.text).toBe([request.title, candidate.rowBase.content, record.scopePath, record.semanticPath].join("\n"));
  });

  it("stores under-cap content verbatim", async () => {
    const { candidate, record } = await receiptCandidate(1);
    const redacted = redactSecretsForEmbedding(record.content).text;

    expect(capRetrievalEmbeddingContent(redacted, record.sourceKind)).toBe(redacted);
    expect(candidate.rowBase.content).toBe(redacted);
  });

  it("retrieves a capped receipt by a summary retained in its stored prefix", async () => {
    const { candidate, dataset, receipt, record } = await receiptCandidate(80);
    const storedContent = String(candidate.rowBase.content);

    expect(storedContent.length).toBeLessThan(record.content.length);
    expect(storedContent).toContain(QUERY);
    receipt.metadata = { storedContent };
    const retrieval = retrieveForContext(dataset, retrievalInput);
    expect(retrieval.items.map((item) => item.sourceId)).toContain(receipt.id);
  });
});
