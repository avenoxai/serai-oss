import { describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { createReceipt, hashReceipt } from "../src/receipt.js";
import {
  assertAppendOnlyResourceVersion,
  cloneDataset,
  receiptLedgerKey,
  recomputeReceiptHash
} from "../src/store/internal.js";
import { createEmptyDataset, InMemoryHubStore } from "../src/store/in-memory.js";
import type { ResourceVersionRecord } from "../src/types.js";

function version(overrides: Partial<ResourceVersionRecord> = {}): ResourceVersionRecord {
  return {
    id: "version_test",
    workspaceId: "ws_demo",
    scope: "project",
    projectId: "proj_serai",
    resourceKind: "document",
    resourceId: "doc_test",
    resourceName: "Test Document",
    version: 1,
    operation: "update",
    status: "active",
    actorId: "agent_codex",
    sourceReceiptIds: ["receipt_test"],
    contentHash: "hash_content",
    snapshot: { nested: { a: 1, b: 2 } },
    changeSummary: "Initial version",
    createdAt: "2026-06-20T12:00:00.000Z",
    ...overrides
  };
}

describe("cloneDataset", () => {
  it("returns an equal but deeply detached dataset snapshot", () => {
    const dataset = createDemoDataset();

    const cloned = cloneDataset(dataset);
    cloned.workspaces[0]!.name = "Mutated Workspace";
    cloned.projects[0]!.name = "Mutated Project";

    expect(cloned).not.toBe(dataset);
    expect(cloned.workspaces[0]).not.toBe(dataset.workspaces[0]);
    expect(cloned.projects[0]).not.toBe(dataset.projects[0]);
    expect(dataset.workspaces[0]?.name).not.toBe("Mutated Workspace");
    expect(dataset.projects[0]?.name).not.toBe("Mutated Project");
  });
});

describe("receiptLedgerKey and recomputeReceiptHash", () => {
  it("gives one key to one scope, however the absent project and session are spelled", () => {
    const sessionless = receiptLedgerKey({ workspaceId: "ws_demo", actorId: "agent_codex" });
    expect(receiptLedgerKey({ workspaceId: "ws_demo", projectId: undefined, actorId: "agent_codex", sessionId: undefined }))
      .toBe(sessionless);
    // A row read back from a store can carry null where the type says absent.
    expect(receiptLedgerKey({
      workspaceId: "ws_demo",
      projectId: null as unknown as undefined,
      actorId: "agent_codex",
      sessionId: null as unknown as undefined
    })).toBe(sessionless);

    const scoped = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", sessionId: "session_123" };
    expect(receiptLedgerKey(scoped)).toBe(receiptLedgerKey({ ...scoped }));
    expect(receiptLedgerKey(scoped)).not.toBe(sessionless);
    for (const field of ["workspaceId", "projectId", "actorId", "sessionId"] as const) {
      expect(receiptLedgerKey({ ...scoped, [field]: `${scoped[field]}x` }), field).not.toBe(receiptLedgerKey(scoped));
    }
  });

  it("does not collide when ids contain delimiters or fallback-looking values", () => {
    const keys = [
      receiptLedgerKey({ workspaceId: "a:b", projectId: "c", actorId: "d", sessionId: "e" }),
      receiptLedgerKey({ workspaceId: "a", projectId: "b:c", actorId: "d", sessionId: "e" }),
      receiptLedgerKey({ workspaceId: "a", projectId: "b", actorId: "c:d", sessionId: "e" }),
      receiptLedgerKey({ workspaceId: "a", projectId: "b", actorId: "c", sessionId: "d:e" }),
      receiptLedgerKey({ workspaceId: "a", actorId: "global" }),
      receiptLedgerKey({ workspaceId: "a", projectId: "global", actorId: "global", sessionId: "sessionless" }),
      receiptLedgerKey({ workspaceId: "", projectId: "", actorId: "", sessionId: "" })
    ];

    expect(new Set(keys).size).toBe(keys.length);
  });

  it("chains two scopes separately when their ids only differ in where a colon falls", () => {
    const store = new InMemoryHubStore(createEmptyDataset());
    const append = (projectId: string, actorId: string) => store.appendReceipt(createReceipt({
      workspaceId: "ws_demo",
      projectId,
      actorId,
      toolName: "hub_test_tool",
      riskLevel: "read",
      status: "executed",
      input: { action: "inspect" },
      outputHash: "hash_output"
    }));

    const first = append("a:b", "c");
    const other = append("a", "b:c");
    const second = append("a:b", "c");

    expect([first.sequence, other.sequence, second.sequence]).toEqual([1, 1, 2]);
    expect(first.previousReceiptHash).toBeUndefined();
    expect(other.previousReceiptHash).toBeUndefined();
    expect(second.previousReceiptHash).toBe(first.receiptHash);
  });

  it("recomputes the receipt hash from every field except a stale previous receiptHash", () => {
    const receipt = createReceipt({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      toolName: "hub_test_tool",
      riskLevel: "read",
      status: "executed",
      input: { action: "inspect" },
      outputHash: "hash_output"
    });
    const stale = { ...receipt, receiptHash: "stale_hash" };
    const { receiptHash: _previousHash, ...hashable } = stale;

    expect(recomputeReceiptHash(stale)).toEqual({
      ...stale,
      receiptHash: hashReceipt(hashable)
    });
    expect(recomputeReceiptHash(stale).receiptHash).not.toBe("stale_hash");
  });
});

describe("assertAppendOnlyResourceVersion", () => {
  it("returns the existing record when the incoming row is byte-stable under canonical JSON", () => {
    const existing = version({ snapshot: { nested: { a: 1, b: 2 } } });
    const incoming = version({ snapshot: { nested: { b: 2, a: 1 } } });

    expect(assertAppendOnlyResourceVersion(existing, incoming)).toBe(existing);
  });

  it("rejects changed rows for an existing resource version id", () => {
    const existing = version();
    const incoming = version({ changeSummary: "Changed after append" });

    expect(() => assertAppendOnlyResourceVersion(existing, incoming)).toThrow(
      "resource version version_test is append-only; same id cannot change an existing row"
    );
  });
});
