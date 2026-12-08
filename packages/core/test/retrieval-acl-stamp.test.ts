import { describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import {
  buildSearchableRecords,
  retrievalRecordAclStamp,
  type SearchableRecord
} from "../src/retrieval/records.js";
import { shareableResourceKinds } from "../src/sharing/audience.js";
import type { ContextBundleInput, ShareableResourceKind, UUID } from "../src/types.js";

// WS-B Phase-0 / Correction #8: the "no silent unstamp" embedding-ACL contract.
//
// The retrieval/embedding write path (supabase-store.ts buildRetrievalEmbeddingCandidates)
// stamps `aclResourceKind` / `aclResourceId` into each row's source_metadata via the single
// helper `retrievalRecordAclStamp`. The hybrid_retrieve_embeddings RPC re-resolves audience
// live from that stamp (can_read_resource_as_viewer), so a ceiling / audience change on the
// SOURCE governs its embeddings for free — but ONLY if the stamp is actually written.
//
// The failure this guard exists to catch: a future kind added to ShareableResourceKind whose
// retrieval record never carries `resourceKind`, so its embeddings ship UN-stamped, the RPC
// passes them through un-gated, and the ceiling/audience silently fails to reach embeddings.
// These checks run with NO live DB.

// Every shareable kind whose backing table SELECTs through can_read_resource /
// can_read_resource_as_viewer carries a binding and MUST be stamped. The whole
// ShareableResourceKind union is the contract surface; the stamp helper must handle each.
const EXPECTED_SHAREABLE_KINDS: readonly ShareableResourceKind[] = [
  "memory",
  "skill",
  "receipt",
  "tool",
  "context-source",
  "document",
  "fact",
  "integration",
  "mcp-connection"
];

function bundleInput(overrides: Partial<ContextBundleInput> = {}): ContextBundleInput {
  return { workspaceId: "ws_demo", surface: "codex", projectId: "proj_serai", ...overrides };
}

describe("retrievalRecordAclStamp — per-kind stamp (no silent unstamp)", () => {
  // If a new value is added to ShareableResourceKind, `shareableResourceKinds` must list it
  // (pinned elsewhere) and this loop forces the stamp helper to keep producing a stamp for it.
  it("the runtime kind list equals the canonical ShareableResourceKind set", () => {
    expect([...shareableResourceKinds].sort()).toEqual([...EXPECTED_SHAREABLE_KINDS].sort());
  });

  it.each(shareableResourceKinds)("stamps a record of kind %s with that kind + its resourceId", (kind) => {
    const record = {
      resourceKind: kind,
      resourceId: `res_${kind}` as UUID,
      sourceId: `src_${kind}` as UUID
    };
    const stamp = retrievalRecordAclStamp(record);
    expect(stamp).toBeDefined();
    expect(stamp).toEqual({ aclResourceKind: kind, aclResourceId: `res_${kind}` });
  });

  it("falls back to sourceId for the ACL id when a record has no resourceId (mirrors records.ts key)", () => {
    const stamp = retrievalRecordAclStamp({
      resourceKind: "memory",
      resourceId: undefined,
      sourceId: "src_only" as UUID
    });
    expect(stamp).toEqual({ aclResourceKind: "memory", aclResourceId: "src_only" });
  });

  it("returns undefined (and does NOT crash) for an un-kinded record", () => {
    // Compaction artifacts / chat-hook events / non-shareable resource-versions carry no
    // resourceKind by construction. The stamp is omitted and the TS post-filter re-gates them.
    expect(retrievalRecordAclStamp({ sourceId: "src_chat" as UUID })).toBeUndefined();
    expect(
      retrievalRecordAclStamp({ resourceKind: undefined, resourceId: "x" as UUID, sourceId: "y" as UUID })
    ).toBeUndefined();
  });
});

describe("retrievalRecordAclStamp — propagation through buildSearchableRecords (real dataset)", () => {
  // The record BUILDER is where a new kind silently fails to propagate `resourceKind`. Drive
  // it from a fresh createDemoDataset() (never the shared singleton) and assert every shareable
  // kind that has source rows yields a stamped retrieval record.
  function buildKindIndex(): { stampedKinds: Set<string>; markedMemoryStamp: ReturnType<typeof retrievalRecordAclStamp> } {
    const dataset = createDemoDataset();
    const records = buildSearchableRecords(dataset, bundleInput({ actorId: "agent_codex" }));
    const stampedKinds = new Set<string>();
    for (const record of records) {
      const stamp = retrievalRecordAclStamp(record);
      if (stamp) stampedKinds.add(stamp.aclResourceKind);
    }
    const markedMemory = records.find(
      (record): record is SearchableRecord =>
        record.resourceKind === "memory" && record.resourceId === "memory_surfaces"
    );
    expect(markedMemory, "the demo dataset's marked memory must produce a retrieval record").toBeDefined();
    return { stampedKinds, markedMemoryStamp: retrievalRecordAclStamp(markedMemory!) };
  }

  // The demo dataset seeds searchable rows for every shareable kind below. `document` has
  // no demo documents, and `context-source` demo rows are registration metadata only; those
  // are intentionally not retrieval evidence unless indexed document chunks exist (pinned in
  // retrieval.test.ts).
  // Any kind with searchable rows that is NOT stamped is a silent-unstamp regression.
  const kindsWithDemoRows: readonly ShareableResourceKind[] = [
    "memory",
    "skill",
    "receipt",
    "tool",
    "fact",
    "integration",
    "mcp-connection"
  ];

  // Each source builder in buildSearchableRecords emits records under a distinct id prefix.
  // Pinning per-builder (not just per-kind across ALL builders) makes the guard bite when a
  // SINGLE source builder forgets to propagate `resourceKind` — otherwise a shared kind that
  // is also covered by the resource-version builder (retr_repo_*) would mask the drop.
  // context-source (retr_docs_) is omitted here: its builder requires active documents with
  // chunked evidence, which the demo dataset does not seed, so there are no retr_docs_ rows to
  // exercise. context-source stays covered by the pure per-kind loop and by retrieval.test.ts
  // cases that add indexed context-source evidence explicitly.
  const sourcePrefixToKind: ReadonlyArray<readonly [string, ShareableResourceKind]> = [
    ["retr_memory_", "memory"],
    ["retr_fact_", "fact"],
    ["retr_receipt_", "receipt"],
    ["retr_integration_", "integration"],
    ["retr_mcp_", "mcp-connection"],
    ["retr_skill_", "skill"],
    ["retr_tool_", "tool"]
  ];

  it("stamps a retrieval record for every shareable kind that has source rows in the demo dataset", () => {
    const { stampedKinds } = buildKindIndex();
    const missing = kindsWithDemoRows.filter((kind) => !stampedKinds.has(kind));
    expect(missing, `kinds with demo source rows but no stamped retrieval record: ${missing.join(", ")}`).toEqual([]);
  });

  it.each(sourcePrefixToKind)(
    "the %s source builder propagates resourceKind so its rows stamp as %s",
    (prefix, kind) => {
      const dataset = createDemoDataset();
      const records = buildSearchableRecords(dataset, bundleInput({ actorId: "agent_codex" }));
      const fromBuilder = records.filter((record) => record.id.startsWith(prefix));
      expect(fromBuilder.length, `demo dataset must seed at least one ${prefix} record`).toBeGreaterThan(0);
      for (const record of fromBuilder) {
        const stamp = retrievalRecordAclStamp(record);
        expect(stamp, `${record.id} must carry an ACL stamp`).toBeDefined();
        expect(stamp!.aclResourceKind).toBe(kind);
      }
    }
  );

  it("never stamps a kind outside the ShareableResourceKind union", () => {
    const { stampedKinds } = buildKindIndex();
    const stray = [...stampedKinds].filter((kind) => !shareableResourceKinds.includes(kind as ShareableResourceKind));
    expect(stray, `stamped kinds not in ShareableResourceKind: ${stray.join(", ")}`).toEqual([]);
  });

  it("stamps the marked memory with the binding's own resource identity (ceiling/audience propagation key)", () => {
    const { markedMemoryStamp } = buildKindIndex();
    // aclResourceId is the join key the RPC uses to re-resolve the live audience/ceiling for
    // this row's embeddings. It MUST be the resource id, not the chunk/source id.
    expect(markedMemoryStamp).toEqual({ aclResourceKind: "memory", aclResourceId: "memory_surfaces" });
  });

  it("does not throw building records that mix kinded and un-kinded sources (compaction/chat survive)", () => {
    const dataset = createDemoDataset();
    expect(() => buildSearchableRecords(dataset, bundleInput({ actorId: "agent_codex" }))).not.toThrow();
  });
});
