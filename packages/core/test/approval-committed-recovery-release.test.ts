import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApprovalPlan, hasCommittedApprovalEffect } from "../src/approvals.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store/in-memory.js";
import { JsonlHubStore } from "../src/store/jsonl.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import { forceReleaseApprovalReservation, invokeToolThroughHub } from "../src/tool-router.js";
import type { ToolCallReceipt, ToolCatalogEntry } from "../src/types.js";

const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
const body = { message: "harmless-fixture-counter" };
const backends = ["memory", "jsonl", "sqlite"] as const;
type Backend = typeof backends[number];
type Evidence = "both" | "recovery" | "outbox";

function failFinalReceipt(receipt: ToolCallReceipt, recoveryToo: boolean): void {
  if (receipt.metadata?.finalizationStage === "final"
    || (recoveryToo && receipt.metadata?.attemptPurpose === "post_side_effect_recovery")) {
    throw new Error("fixture final persistence crash");
  }
}
class CrashMemory extends InMemoryHubStore {
  failFinal = true;
  failRecovery = false;
  override appendReceipt(receipt: ToolCallReceipt) {
    if (this.failFinal) failFinalReceipt(receipt, this.failRecovery);
    return super.appendReceipt(receipt);
  }
}
class CrashJsonl extends JsonlHubStore {
  failFinal = true;
  failRecovery = false;
  override appendReceipt(receipt: ToolCallReceipt) {
    if (this.failFinal) failFinalReceipt(receipt, this.failRecovery);
    return super.appendReceipt(receipt);
  }
}
class CrashSqlite extends SqliteHubStore {
  failFinal = true;
  failRecovery = false;
  override appendReceipt(receipt: ToolCallReceipt) {
    if (this.failFinal) failFinalReceipt(receipt, this.failRecovery);
    return super.appendReceipt(receipt);
  }
}

describe("committed approval evidence before final receipt persistence", () => {
  let directory: string;
  const sqliteStores: SqliteHubStore[] = [];
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-12T00:00:00.000Z"));
    directory = mkdtempSync(join(tmpdir(), "serai-committed-release-"));
  });
  afterEach(() => {
    for (const store of sqliteStores.splice(0)) store.close();
    rmSync(directory, { recursive: true, force: true });
    vi.useRealTimers();
  });

  function fixture(backend: Backend) {
    const seed = createDemoDataset();
    seed.tools.push({
      id: "fixture-review-tool", ...scope, scope: "project", name: "fixture.send",
      provider: "composio", providerToolSlug: "FIXTURE_SEND", integrationConnectionId: "int_composio",
      namespace: "fixture", description: "harmless counter", riskLevel: "external",
      requiresApproval: true, inputSchema: { message: "string" }
    } satisfies ToolCatalogEntry);
    const file = join(directory, `${backend}.store`);
    const store = backend === "sqlite" ? new CrashSqlite(structuredClone(seed), file)
      : backend === "jsonl" ? new CrashJsonl(structuredClone(seed), file)
        : new CrashMemory(structuredClone(seed));
    if (store instanceof SqliteHubStore) sqliteStores.push(store);
    const { approval } = createApprovalPlan({
      ...scope, toolName: "fixture.send", riskLevel: "external", reason: "fixture", input: body
    });
    approval.status = "approved";
    delete approval.requestReceiptId;
    store.appendApproval(approval);
    let effects = 0;
    const invoke = (target: InMemoryHubStore, sessionId: string, idempotencyKey: string, evidence: Evidence) => invokeToolThroughHub({
      ...scope, store: target, sessionId, idempotencyKey, surface: "codex",
      toolName: "fixture.send", toolInput: body, approvalId: approval.id,
      composioAdapter: { executeTool: async () => ({ successful: true, data: { counter: ++effects } }) },
      enrichment: false, useOutboxLedger: evidence !== "recovery"
    });
    function reopen() {
      if (store instanceof SqliteHubStore) {
        store.close();
        sqliteStores.splice(sqliteStores.indexOf(store), 1);
        const reopened = new SqliteHubStore(structuredClone(seed), file);
        sqliteStores.push(reopened);
        return reopened;
      }
      if (store instanceof JsonlHubStore) return new JsonlHubStore(structuredClone(seed), file);
      store.failFinal = false;
      return store;
    }
    return { store, approval, invoke, reopen, effects: () => effects };
  }

  const cases = backends.flatMap((backend) => (["both", "recovery", "outbox"] as const)
    .flatMap((evidence) => (["direct", "owner"] as const).map((release) => ({ backend, evidence, release }))));
  it.each(cases)("$backend/$evidence rejects $release release after commit and restart", async ({ backend, evidence, release }) => {
    const f = fixture(backend);
    f.store.failRecovery = evidence === "outbox";
    await expect(f.invoke(f.store, "session-a", "key-a", evidence)).rejects.toThrow(/final receipt append failed/);
    expect(f.effects()).toBe(1);
    const store = f.reopen();
    const snapshot = store.snapshot();
    const reservation = snapshot.approvals.find((item) => item.id === f.approval.id)!.consumptionReservationId!;
    expect(snapshot.receipts.some((receipt) => receipt.id === reservation)).toBe(false);
    expect(snapshot.toolInvocationOutbox?.some((row) => row.state === "effect_observed") ?? false).toBe(evidence !== "recovery");
    expect(snapshot.receipts.some((receipt) => receipt.metadata?.executorOutcome === "executed"
      && receipt.metadata.attemptPurpose === "post_side_effect_recovery")).toBe(evidence !== "outbox");
    if (release === "owner") {
      await expect(forceReleaseApprovalReservation({
        ...scope, store, approvalId: f.approval.id, reason: "fixture owner release request"
      })).rejects.toThrow(/cannot be released|could not be released/);
    } else {
      expect(store.releaseApprovalConsumption(f.approval.id, reservation)).toBeUndefined();
    }
    // Same-session recovery finishes receipt + consumption, never the provider effect.
    if (evidence !== "outbox") {
      const recovered = await f.invoke(store, "session-a", "key-a", evidence);
      expect(recovered.decision).toBe("executed");
      expect(recovered.output).toMatchObject({ recovered: true });
      expect(store.snapshot().approvals.find((item) => item.id === f.approval.id)?.consumedReceiptId).toBe(reservation);
    }
    const retry = await f.invoke(store, "session-b", "key-b", evidence);
    expect(retry.decision).not.toBe("executed");
    expect(f.effects()).toBe(1);
  });

  it("ignores unrelated or unconfirmed outbox evidence despite a matching reservation id", async () => {
    const f = fixture("memory");
    f.store.failRecovery = true;
    await expect(f.invoke(f.store, "session-a", "key-a", "outbox")).rejects.toThrow(/final receipt append failed/);
    const snapshot = f.store.snapshot();
    const row = snapshot.toolInvocationOutbox![0]!;
    const approval = snapshot.approvals.find((item) => item.id === f.approval.id)!;
    expect(hasCommittedApprovalEffect(snapshot, approval, row.finalReceiptId)).toBe(true);
    const mismatches = {
      workspaceId: "unrelated-workspace", projectId: "unrelated-project", actorId: "unrelated-actor",
      approvalId: "unrelated-approval", finalReceiptId: "unrelated-reservation",
      toolName: "unrelated.tool", inputHash: "unrelated-input", state: "pending_effect"
    };
    for (const [field, value] of Object.entries(mismatches)) {
      expect(hasCommittedApprovalEffect({
        ...snapshot, toolInvocationOutbox: [{ ...row, [field]: value }]
      }, approval, row.finalReceiptId), field).toBe(false);
    }
    expect(hasCommittedApprovalEffect(snapshot, { ...approval, sessionId: "different-session" }, row.finalReceiptId)).toBe(false);
  });

  it("requires exact recovery scope, outcome and pre-dispatch receipt linkage", async () => {
    const f = fixture("memory");
    await expect(f.invoke(f.store, "session-a", "key-a", "recovery")).rejects.toThrow(/final receipt append failed/);
    const snapshot = f.store.snapshot();
    const approval = snapshot.approvals.find((item) => item.id === f.approval.id)!;
    const recovery = snapshot.receipts.find((receipt) => receipt.metadata?.attemptPurpose === "post_side_effect_recovery")!;
    const reservation = approval.consumptionReservationId!;
    expect(hasCommittedApprovalEffect(snapshot, approval, reservation)).toBe(true);
    const replaceRecovery = (replacement: ToolCallReceipt) => ({
      ...snapshot, receipts: snapshot.receipts.map((receipt) => receipt.id === recovery.id ? replacement : receipt)
    });
    const mismatches = {
      workspaceId: "unrelated-workspace", projectId: "unrelated-project", actorId: "unrelated-actor",
      approvalId: "unrelated-approval", toolName: "unrelated-tool", sessionId: "different-session", status: "failed"
    };
    for (const [field, value] of Object.entries(mismatches)) {
      expect(hasCommittedApprovalEffect(replaceRecovery({ ...recovery, [field]: value }), approval, reservation), field).toBe(false);
    }
    const metadataMismatches = {
      finalReceiptId: "unrelated-reservation", approvalId: "unrelated-approval", targetToolName: "unrelated-tool",
      targetInputHash: "unrelated-input", executorOutcome: "adapter_failed", receiptStatus: "failed", decision: "failed",
      attemptStage: "before_execution", attemptPurpose: "pre_side_effect_audit", finalizationStage: "final",
      invocationId: "unrelated-invocation", toolInvocationAttemptId: "unrelated-attempt", toolInvocationAttemptHash: "unrelated-hash",
      targetToolId: "unrelated-catalog-id", targetProvider: "unrelated-provider"
    };
    for (const [field, value] of Object.entries(metadataMismatches)) {
      expect(hasCommittedApprovalEffect(replaceRecovery({
        ...recovery, metadata: { ...recovery.metadata, [field]: value }
      }), approval, reservation), field).toBe(false);
    }
    expect(hasCommittedApprovalEffect({ ...snapshot, receipts: [recovery] }, approval, reservation)).toBe(false);
    expect(hasCommittedApprovalEffect(snapshot, { ...approval, sessionId: "different-session" }, reservation)).toBe(false);
  });

});
