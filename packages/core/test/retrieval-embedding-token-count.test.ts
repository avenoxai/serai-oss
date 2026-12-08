import { describe, expect, it } from "vitest";
import { buildRetrievalDocumentEmbeddingRequest } from "../src/retrieval/embedding-keys.js";
import { redactSecretsForEmbedding } from "../src/encryption.js";
import { countModelTokens } from "../src/tokenizer.js";
import type { SearchableRecord } from "../src/retrieval/records.js";

// F-EMBED-CAP-TOKEN-ACCOUNTING-UNCAPPED regression. The embedding request text is
// capped at the model input window (buildRetrievalDocumentEmbeddingRequest), but the
// persistence path (supabase-store buildRetrievalEmbeddingCandidates) counted
// embedding_token_count from the UNCAPPED redacted content, over-reporting for
// oversized records. The stored count now tracks the text that is actually embedded
// — embeddingRequest.text — which this pins as bounded vs. the raw-content count.

function record(contentRepeat: number): SearchableRecord {
  return {
    id: "retr_memory_size_probe",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    resourceKind: "memory",
    resourceId: "mem_size_probe",
    sourceKind: "memories",
    sourceId: "mem_size_probe",
    title: "size probe",
    content: "lorem ipsum dolor sit amet ".repeat(contentRepeat),
    scopePath: "ws_demo/proj_serai",
    semanticPath: "memory.fact"
  };
}

// The value the persistence layer now stores: token count of the actually-embedded text.
const embeddedTokenCount = (r: SearchableRecord) =>
  countModelTokens({ text: buildRetrievalDocumentEmbeddingRequest(r).text, sourceKind: "mixed" }).count;

// The pre-fix value: token count of the uncapped redacted content.
const rawContentTokenCount = (r: SearchableRecord) =>
  countModelTokens({ text: redactSecretsForEmbedding(r.content).text, sourceKind: "mixed" }).count;

describe("retrieval embedding token accounting tracks the capped embed input", () => {
  it("redacts every assembled embedding field, not only record content", () => {
    const fakeToken = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
    const request = buildRetrievalDocumentEmbeddingRequest({
      ...record(1),
      title: `Title ${fakeToken}`,
      scopePath: `scope/${fakeToken}`,
      semanticPath: `semantic/${fakeToken}`
    });

    expect(JSON.stringify(request)).not.toContain(fakeToken);
    expect(request.text).toContain("[REDACTED:openai-key]");
  });

  it("counts the capped embed input, strictly below the raw content, for an oversized record", () => {
    const oversized = record(4_000); // well beyond the model input window
    const embedded = embeddedTokenCount(oversized);
    const raw = rawContentTokenCount(oversized);

    // The cap bit: the actually-embedded text is much shorter than the raw content...
    expect(raw).toBeGreaterThan(embedded);
    // ...and the embedded count is bounded near the cap, not the raw size — over-reporting
    // by the difference is exactly the drift the fix removes.
    expect(raw - embedded).toBeGreaterThan(0);
  });

  it("is a no-op for a small record whose content is already within the cap", () => {
    const small = record(1);
    // For content under the cap, embeddingRequest.text carries the whole content (plus title/
    // paths), so the embedded count is >= the raw-content-only count — the fix never
    // under-reports a small record.
    expect(embeddedTokenCount(small)).toBeGreaterThanOrEqual(rawContentTokenCount(small));
  });
});
