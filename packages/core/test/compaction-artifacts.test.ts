import { describe, expect, it } from "vitest";
import { COMPACTION_CONTINUATION_MAX_BYTES, createCompactionArtifactOnStore } from "../src/compaction-artifacts.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createReceipt, hashReceipt, sha256 } from "../src/receipt.js";
import { InMemoryHubStore } from "../src/store.js";
import { contextReadRequirementsForCliCommand, resolveSourceLoadReadRequirements, ContextReadRequirementError } from "../src/context/read-requirements.js";
import { enforceContextReadRequirements } from "../src/store/hydration.js";

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};

function storeWithSourceReceipt() {
  const store = new InMemoryHubStore(createDemoDataset());
  const sourceReceipt = store.appendReceipt(createReceipt({
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    actorId: scope.actorId,
    toolName: "hub_test_source",
    riskLevel: "read",
    status: "executed",
    input: { source: "compaction-test" },
    outputHash: "hash_source"
  }));
  return { store, sourceReceipt };
}

describe("createCompactionArtifactOnStore", () => {
  it("stamps project scope and links the artifact, creation receipt, source receipts, and run event", () => {
    const { store, sourceReceipt } = storeWithSourceReceipt();
    const run = store.startRun({
      ...scope,
      title: "Compaction source run"
    });

    const { artifact, receipt } = createCompactionArtifactOnStore(store, {
      ...scope,
      kind: "run-summary",
      title: "Release handoff",
      summary: "Release task summary for later context.",
      runId: run.run.id,
      sourceRunId: run.run.id,
      sourceReceiptIds: [sourceReceipt.id],
      content: { safeNote: "ship branch" },
      idempotencyKey: "release-handoff",
      now: "2026-06-19T09:00:00.000Z"
    });

    expect(artifact).toMatchObject({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      scope: "project",
      kind: "run-summary",
      title: "Release handoff",
      summary: "Release task summary for later context.",
      actorId: scope.actorId,
      surface: scope.surface,
      runId: run.run.id,
      sourceRunId: run.run.id,
      sourceEventIds: [run.event.id],
      sourceReceiptIds: [sourceReceipt.id],
      receiptId: receipt.id,
      createdAt: "2026-06-19T09:00:00.000Z",
      metadata: { idempotencyKey: "release-handoff" }
    });
    expect(artifact.safeContent).toMatchObject({
      summary: "Release task summary for later context.",
      details: { safeNote: "ship branch" },
      sourceEvents: [
        expect.objectContaining({
          id: run.event.id,
          eventType: run.event.eventType,
          status: run.event.status,
          title: run.event.title
        })
      ],
      sourceReceipts: [
        expect.objectContaining({
          id: sourceReceipt.id,
          toolName: "hub_test_source",
          status: "executed",
          riskLevel: "read",
          receiptHash: sourceReceipt.receiptHash
        })
      ]
    });
    expect(receipt).toMatchObject({
      id: artifact.receiptId,
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      toolName: "hub_create_compaction_artifact",
      riskLevel: "write",
      outputHash: artifact.contentHash,
      status: "executed",
      metadata: {
        kind: "run-summary",
        sourceRunId: run.run.id,
        sourceReceiptIds: [sourceReceipt.id]
      }
    });

    const writtenEvent = store.snapshot().runEvents.find(
      (event) => event.eventType === "CompactionArtifactWritten" && event.receiptId === receipt.id
    );
    expect(writtenEvent).toMatchObject({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      runId: run.run.id,
      actorId: scope.actorId,
      surface: scope.surface,
      status: "succeeded",
      safePayload: {
        artifactId: artifact.id,
        kind: artifact.kind,
        sourceRunId: artifact.sourceRunId,
        sourceReceiptIds: [sourceReceipt.id],
        contentHash: artifact.contentHash
      }
    });
  });

  it("stores an empty content payload without dropping required receipt linkage", () => {
    const { store, sourceReceipt } = storeWithSourceReceipt();

    const { artifact, receipt } = createCompactionArtifactOnStore(store, {
      ...scope,
      kind: "chat-summary",
      title: "Empty handoff",
      summary: "No additional content was provided.",
      sourceReceiptIds: [sourceReceipt.id],
      content: {},
      now: "2026-06-19T10:00:00.000Z"
    });

    expect(artifact.safeContent).toMatchObject({
      summary: "No additional content was provided.",
      details: {},
      sourceEvents: [],
      sourceReceipts: [expect.objectContaining({ id: sourceReceipt.id })]
    });
    expect(artifact.sourceReceiptIds).toEqual([sourceReceipt.id]);
    expect(receipt.outputHash).toBe(artifact.contentHash);
  });

  it("re-hashes a synthesized receipt with the canonical receipt envelope", () => {
    const { store, sourceReceipt } = storeWithSourceReceipt();
    const input = {
      ...scope,
      kind: "chat-summary" as const,
      title: "Windowed handoff",
      summary: "Receipt is reconstructed when the original is outside the window.",
      sourceReceiptIds: [sourceReceipt.id],
      content: { windowed: true },
      idempotencyKey: "windowed-handoff",
      now: "2026-06-19T11:00:00.000Z"
    };

    const created = createCompactionArtifactOnStore(store, input);
    store.snapshot().receipts = store.snapshot().receipts.filter(
      (receipt) => receipt.id !== created.receipt.id
    );

    const replayed = createCompactionArtifactOnStore(store, input);
    const { receiptHash, ...receiptWithoutHash } = replayed.receipt;

    expect(replayed.existing).toBe(true);
    expect(receiptHash).toBe(hashReceipt(receiptWithoutHash));
  });

  it("keeps the placeholder out of the ledger, marked as synthesized, without a chain position", () => {
    const { store, sourceReceipt } = storeWithSourceReceipt();
    const input = {
      ...scope,
      kind: "chat-summary" as const,
      title: "Windowed handoff",
      summary: "Receipt is reconstructed when the original is outside the window.",
      sourceReceiptIds: [sourceReceipt.id],
      idempotencyKey: "windowed-placeholder",
      now: "2026-06-19T11:00:00.000Z"
    };
    const created = createCompactionArtifactOnStore(store, input);
    store.snapshot().receipts = store.snapshot().receipts.filter((receipt) => receipt.id !== created.receipt.id);
    const ledgerBefore = structuredClone(store.snapshot().receipts);

    const first = createCompactionArtifactOnStore(store, input);
    const second = createCompactionArtifactOnStore(store, input);

    expect(first.receipt).toEqual(second.receipt);
    expect(first.receipt.id).toBe(created.receipt.id);
    expect(first.receipt.outputHash).toBe(created.artifact.contentHash);
    expect(first.receipt.metadata).toEqual({ synthesizedFromArtifact: true, reason: "creation-receipt-windowed-out" });
    expect(first.receipt.sequence).toBeUndefined();
    expect(first.receipt.previousReceiptHash).toBeUndefined();
    // It is a reconstruction, not the ledger row: it must not reproduce the stored row's hash.
    expect(first.receipt.receiptHash).not.toBe(created.receipt.receiptHash);
    expect(store.snapshot().receipts).toEqual(ledgerBefore);
    expect(store.snapshot().compactionArtifacts?.filter((artifact) => artifact.id === created.artifact.id)).toHaveLength(1);
  });

  it("returns the stored creation receipt untouched on an in-window replay, and every ledger row still verifies", () => {
    const { store, sourceReceipt } = storeWithSourceReceipt();
    const input = {
      ...scope,
      kind: "chat-summary" as const,
      title: "In-window handoff",
      summary: "The stored creation receipt is still inside the window.",
      sourceReceiptIds: [sourceReceipt.id],
      idempotencyKey: "in-window-handoff",
      now: "2026-06-19T11:00:00.000Z"
    };
    const created = createCompactionArtifactOnStore(store, input);
    const ledgerBefore = structuredClone(store.snapshot().receipts);

    const replayed = createCompactionArtifactOnStore(store, input);

    expect(replayed.existing).toBe(true);
    expect(replayed.receipt).toEqual(created.receipt);
    expect(replayed.receipt.metadata?.synthesizedFromArtifact).toBeUndefined();
    expect(store.snapshot().receipts).toEqual(ledgerBefore);
    for (const stored of [sourceReceipt, created.receipt]) {
      const held = store.snapshot().receipts.find((receipt) => receipt.id === stored.id)!;
      const { receiptHash, ...unsigned } = held;
      expect(receiptHash).toBe(hashReceipt(unsigned));
      expect(receiptHash).toBe(stored.receiptHash);
    }
  });

  it("rejects artifacts without any in-scope source receipt", () => {
    const store = new InMemoryHubStore(createDemoDataset());

    expect(() =>
      createCompactionArtifactOnStore(store, {
        ...scope,
        kind: "run-summary",
        title: "No source",
        summary: "This should not be persisted.",
        content: {}
      })
    ).toThrow("Compaction artifact requires at least one source receipt id.");
    expect(store.snapshot().compactionArtifacts).toHaveLength(0);
  });

  it("redacts sensitive keys and truncates oversized payload strings before hashing artifact content", () => {
    const { store, sourceReceipt } = storeWithSourceReceipt();
    const oversized = "x".repeat(900);

    const { artifact } = createCompactionArtifactOnStore(store, {
      ...scope,
      kind: "tool-output",
      title: "Oversized payload",
      summary: "Payload should be safe before it is persisted.",
      sourceReceiptIds: [sourceReceipt.id],
      content: {
        notes: oversized,
        apiKey: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx",
        nested: { output: "raw output" }
      }
    });

    const details = artifact.safeContent.details as Record<string, unknown>;
    expect(details.notes).toBe(`${"x".repeat(800)}...[truncated]`);
    expect(details).not.toHaveProperty("apiKey");
    expect(details.nested).toEqual({});
    expect(JSON.stringify(artifact.safeContent)).not.toContain("sk-FAKE_TEST_TOKEN");
    expect(JSON.stringify(artifact.safeContent)).not.toContain(oversized);
    expect(artifact.contentHash).toMatch(/^[a-f0-9]{64}$/);
  });
});



describe("compaction artifact continuation reads", () => {
  function continuationFixture() {
    const { store, sourceReceipt } = storeWithSourceReceipt();
    // An ordinary active seat, so later membership revocation removes read authority.
    store.snapshot().actors.find(actor => actor.id === scope.actorId)!.ownerId = "user_ayse";
    const { artifact } = createCompactionArtifactOnStore(store, {
      ...scope, kind: "run-summary", title: "Continuation integrity", summary: "Historical release note",
      sourceReceiptIds: [sourceReceipt.id], content: { decision: "approval was pending at capture" }
    });
    return { store, sourceReceipt, artifact };
  }

  it("requires the same current artifact state for CLI and MCP explicit source loads", () => {
    const cli = contextReadRequirementsForCliCommand("load", { resourceKind: "compaction-artifact" })!;
    const mcp = resolveSourceLoadReadRequirements(["compaction-artifact"], ["kernel", "capabilities", "execution", "executionControl"]);
    expect(cli.sections).toEqual(["kernel", "executionControl"]);
    expect(mcp.sections).toEqual(cli.sections);
    expect(cli.requiredSections).toEqual(cli.sections);
    expect(mcp.requiredSections).toEqual(cli.requiredSections);
    // A cold hosted snapshot without a backend read proof cannot advertise an empty or stale artifact list.
    expect(() => enforceContextReadRequirements(createDemoDataset(), cli, "supabase", scope)).toThrow(ContextReadRequirementError);
  });

  it("returns matched artifact and receipt digests without asserting current facts or approval", () => {
    const { store, artifact } = continuationFixture();
    const ledgerBefore = structuredClone(store.snapshot().receipts);
    const result = store.loadSources({ ...scope, kinds: ["compaction-artifact"], source: artifact.id });
    expect(result.selected?.content).toEqual(artifact.safeContent);
    expect(result.continuation).toMatchObject({
      artifactIntegrity: "digest-matched", contentHash: artifact.contentHash,
      sourceReceipts: { expected: 1, inspected: 1, matching: 1, changed: 0, unobserved: 0, truncated: false },
      factFreshness: "unknown", currentAuthority: "requires-current-read",
      recovery: { tool: "hub_get_context_frame", ...scope, include: ["facts", "memories"] }
    });
    expect(store.snapshot().receipts).toEqual(ledgerBefore);
  });

  it("resolves an explicit artifact outside the presentation limit while retaining scope and kind filters", () => {
    const { store, artifact } = continuationFixture();
    const result = store.loadSources({ ...scope, kinds: ["compaction-artifact"], source: artifact.id, limit: 0 });
    expect(result.sources).toEqual([]);
    expect(result.selected?.content).toEqual(artifact.safeContent);
    expect(result.continuation?.artifactIntegrity).toBe("digest-matched");
    expect(store.loadSources({ ...scope, kinds: ["skill"], source: artifact.id, limit: 0 }).selected).toBeUndefined();
    expect(store.loadSources({ ...scope, projectId: "project_out_of_scope", source: artifact.id, limit: 0 }).selected).toBeUndefined();
    expect(store.loadSources({ ...scope, actorId: "actor_other", source: artifact.id, limit: 0 }).selected).toBeUndefined();
  });

  it("distinguishes missing history from changed receipt evidence, leaving freshness unknown", () => {
    const { store, artifact, sourceReceipt } = continuationFixture();
    sourceReceipt.receiptHash = sha256({ changed: true });
    const changed = store.loadSources({ ...scope, source: artifact.id });
    expect(changed.continuation).toMatchObject({ sourceReceipts: { changed: 1, unobserved: 0 }, factFreshness: "unknown" });
    store.snapshot().receipts = [];
    const windowed = store.loadSources({ ...scope, source: artifact.id });
    expect(windowed.continuation).toMatchObject({
      artifactIntegrity: "digest-matched", sourceReceipts: { matching: 0, changed: 0, unobserved: 1 }, factFreshness: "unknown"
    });
  });

  it("withholds an oversized historical artifact without asserting corruption or current facts", () => {
    const { store, artifact } = continuationFixture();
    artifact.safeContent.details = { note: "x".repeat(COMPACTION_CONTINUATION_MAX_BYTES + 1) };
    const result = store.loadSources({ ...scope, source: artifact.id });
    expect(result.selected?.content).toBeUndefined();
    expect(result.continuation).toMatchObject({
      artifactIntegrity: "unverified-over-budget", contentBudget: { maxBytes: 65536, overBudget: true, reason: "byte-limit" },
      factFreshness: "unknown", recovery: { tool: "hub_get_context_frame", workspaceId: scope.workspaceId, projectId: scope.projectId }
    });
  });

  it("bounds nodes and depth before attempting a digest of an oversized body", () => {
    const { store, artifact } = continuationFixture();
    const tooMany = new Array(5000).fill(null);
    // Reading or hashing this value would execute the getter. Length admission must refuse first.
    Object.defineProperty(tooMany, "4999", { enumerable: true, get() { throw new Error("unbounded body traversed"); } });
    artifact.safeContent.details = { rows: tooMany };
    const wide = store.loadSources({ ...scope, source: artifact.id });
    expect(wide.selected?.content).toBeUndefined();
    expect(wide.continuation).toMatchObject({ artifactIntegrity: "unverified-over-budget", contentBudget: { reason: "node-limit" } });
    expect(wide.continuation!.contentBudget.visitedNodes).toBeLessThanOrEqual(4096);
    let deep: Record<string, unknown> = {};
    for (let index = 0; index < 40; index++) deep = { child: deep };
    artifact.safeContent.details = deep;
    const nested = store.loadSources({ ...scope, source: artifact.id });
    expect(nested.continuation).toMatchObject({ artifactIntegrity: "unverified-over-budget", contentBudget: { reason: "depth-limit" } });
  });

  it("bounds provenance joins and reports evidence outside either inspected window as unknown", () => {
    const { store, artifact, sourceReceipt } = continuationFixture();
    artifact.sourceReceiptIds = [sourceReceipt.id, ...Array.from({ length: 200 }, (_, index) => `receipt_unobserved_${index}`)];
    store.snapshot().receipts = [...Array.from({ length: 2048 }, (_, index) => ({ ...sourceReceipt, id: `receipt_other_${index}` })), sourceReceipt];
    const result = store.loadSources({ ...scope, source: artifact.id });
    expect(result.continuation).toMatchObject({
      artifactIntegrity: "digest-matched", sourceReceipts: { expected: 201, inspected: 128, matching: 0,
        unobserved: 128, truncated: true, inspectedCurrentRows: 2048, currentRowsTruncated: true }, factFreshness: "unknown"
    });
    expect(result.selected?.summary.sourceReceiptIds).toHaveLength(128);
    expect(result.selected?.summary.sourceReceiptsTruncated).toBe(true);
  });

  it("refuses corrupt content before selected source expansion", () => {
    const { store, artifact } = continuationFixture();
    artifact.safeContent.details = { decision: "tampered authority" };
    expect(() => store.loadSources({ ...scope, source: artifact.id })).toThrow(/content digest does not match/);
    expect(store.loadSources({ ...scope, kinds: ["compaction-artifact"] }).sources.every(row => row.content === undefined)).toBe(true);
  });

  it("refuses previously valid artifact content after the caller's current seat is revoked", () => {
    const { store, artifact } = continuationFixture();
    expect(store.loadSources({ ...scope, source: artifact.id }).selected?.content).toEqual(artifact.safeContent);
    store.snapshot().members = store.snapshot().members.filter(member => member.userId !== "user_ayse");
    expect(() => store.loadSources({ ...scope, source: artifact.id })).toThrow(/current active actor access/);
    expect(store.loadSources({ ...scope, kinds: ["compaction-artifact"] }).sources).toEqual([]);
  });
});
