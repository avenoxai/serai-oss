import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApprovalPlan, validateApprovalForTool } from "../src/approvals.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createReceipt, sha256 } from "../src/receipt.js";
import { JsonlHubStore } from "../src/store/jsonl.js";
import { InMemoryHubStore } from "../src/store/in-memory.js";
import { forceReleaseApprovalReservation, invokeToolThroughHub } from "../src/tool-router.js";
import { ToolInvocationOutboxLedger } from "../src/tool-router/outbox.js";
import type { ToolCatalogEntry } from "../src/types.js";
import { SqliteHubStore } from "../src/store/sqlite.js";

const NOW = "2026-09-12T00:00:00.000Z";
const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
const toolInput = { campaignName: "local-fixture-only" };
function approvalFixture() {
  const { approval } = createApprovalPlan({ ...scope, toolName: "fixture.send", riskLevel: "external", reason: "fixture effect", input: toolInput });
  approval.status = "approved";
  delete approval.requestReceiptId;
  return approval;
}

describe("approval authority boundaries", () => {
  let directory: string;
  const stores: SqliteHubStore[] = [];
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    directory = mkdtempSync(join(tmpdir(), "serai-approval-security-"));
  });
  afterEach(() => {
    for (const store of stores.splice(0)) store.close();
    vi.useRealTimers();
    rmSync(directory, { recursive: true, force: true });
  });
  function sqlite() {
    const store = new SqliteHubStore(createDemoDataset(), join(directory, "store.sqlite"));
    stores.push(store);
    return store;
  }

  function effectStore(backend: "memory" | "jsonl" | "sqlite") {
    const dataset = createDemoDataset();
    dataset.tools.push({ id: "fixture-tool", ...scope, scope: "project", name: "fixture.send", provider: "composio", providerToolSlug: "FIXTURE_SEND", integrationConnectionId: "int_composio", namespace: "fixture", description: "local effect fixture", riskLevel: "external", requiresApproval: true, inputSchema: { campaignName: "string" } } satisfies ToolCatalogEntry);
    const store = backend === "sqlite"
      ? new SqliteHubStore(dataset, join(directory, "effect.sqlite"))
      : backend === "jsonl"
        ? new JsonlHubStore(dataset, join(directory, "effect.jsonl"))
        : new InMemoryHubStore(dataset);
    if (store instanceof SqliteHubStore) stores.push(store);
    const approval = approvalFixture();
    store.appendApproval(approval);
    return { store, approval };
  }

  it.each(["memory", "jsonl", "sqlite"] as const)("DB-02: %s cannot reopen a successful consumption across sessions", async (backend) => {
    const { store, approval } = effectStore(backend);
    let effects = 0;
    const invoke = (sessionId: string) => invokeToolThroughHub({ ...scope, surface: "codex", sessionId, store, toolName: approval.toolName, toolInput, approvalId: approval.id, composioAdapter: { executeTool: async () => { effects += 1; return { successful: true, data: { effects } }; } } });
    const first = await invoke("fixture-session-a");
    expect(first.decision).toBe("executed");
    let releaseError: unknown;
    try {
      await forceReleaseApprovalReservation({
        ...scope, store, approvalId: approval.id, reason: "attempt to reuse finalized approval"
      });
    } catch (error) {
      releaseError = error;
    }
    expect(releaseError).toBeInstanceOf(Error);
    expect((releaseError as Error).message).toMatch(/has a finalized execution and cannot be released/);
    expect(store.releaseApprovalConsumption(approval.id, first.receipt.id)).toBeUndefined();
    if (store instanceof JsonlHubStore) {
      const reopened = new JsonlHubStore(createDemoDataset(), join(directory, "effect.jsonl"));
      expect(reopened.snapshot().approvals.find((item) => item.id === approval.id)?.consumedReceiptId).toBe(first.receipt.id);
      expect(reopened.releaseApprovalConsumption(approval.id, first.receipt.id)).toBeUndefined();
    }
    const retry = await invoke("fixture-session-b");
    expect({ effects, released: !releaseError, retryExecuted: retry.decision === "executed" }).toEqual({ effects: 1, released: false, retryExecuted: false });
    expect(store.snapshot().approvals.find((item) => item.id === approval.id)?.consumedReceiptId).toBe(first.receipt.id);
  });

  it.each([false, true])("DB-01: caller keys cannot reopen ambiguous effects (legacy recovery=%s)", async (recoverLegacy) => {
    const { store, approval } = effectStore("memory");
    let effects = 0;
    const invoke = (idempotencyKey: string) => invokeToolThroughHub({ ...scope, surface: "codex", sessionId: "fixture-session", store, toolName: approval.toolName, toolInput, approvalId: approval.id, idempotencyKey, useOutboxLedger: true, composioAdapter: { executeTool: async () => { effects += 1; return { successful: false, error: "fixture transport lost reply after local effect" }; } } });
    const first = await invoke("fixture-key-one");
    expect(first.decision).toBe("failed");
    const saga = store.snapshot().toolInvocationOutbox![0]!;
    expect(saga).toMatchObject({ state: "needs_manual", idempotent: false });
    if (recoverLegacy) {
      // Replay a pre-upgrade crash row: the old router treated a caller key as dedupe.
      store.appendToolInvocationOutboxRecord({ ...saga, state: "pending_effect", idempotent: true, providerIdempotencyKey: "fixture-key-one" });
      const ledger = new ToolInvocationOutboxLedger({ dataset: store.snapshot() });
      const recovery = await ledger.recoverOutbox(store, { buildReceipt: () => { throw new Error("unconfirmed effect must not invent success"); } });
      expect(recovery.needsManual).toEqual([saga.id]);
      expect(recovery.compensated).toEqual([]);
    }
    await invoke("fixture-key-two");
    expect(effects).toBe(1);
    expect(store.snapshot().approvals.find((item) => item.id === approval.id)?.consumptionReservationId).toBe(first.receipt.id);
  });

  it.each(["memory", "jsonl", "sqlite"] as const)("DB-02: %s preserves owner recovery of a genuine pre-terminal reservation", async (backend) => {
    const { store, approval } = effectStore(backend);
    await expect(store.reserveApprovalConsumption(approval.id, "wedged-reservation")).resolves.toBeDefined();
    expect(store.releaseApprovalConsumption(approval.id, "unrelated-reservation")).toBeUndefined();
    const released = await forceReleaseApprovalReservation({ ...scope, store, approvalId: approval.id, reason: "fixture verified dispatch never started" });
    expect(released.approval.consumptionReservationId).toBeUndefined();
    expect(released.receipt.status).toBe("executed");
    await expect(store.reserveApprovalConsumption(approval.id, "fresh-reservation")).resolves.toBeDefined();
  });

  it("DB-01: definitive unavailable-adapter failure releases authority without an effect", async () => {
    const { store, approval } = effectStore("memory");
    const result = await invokeToolThroughHub({ ...scope, surface: "codex", store, toolName: approval.toolName, toolInput, approvalId: approval.id, idempotencyKey: "no-dispatch", useOutboxLedger: true });
    expect(result.decision).toBe("blocked");
    expect(result.receipt.metadata?.executorOutcome).toBe("not_configured");
    expect(store.snapshot().toolInvocationOutbox?.[0]?.state).toBe("compensated");
    expect(store.snapshot().approvals.find((item) => item.id === approval.id)?.consumptionReservationId).toBeUndefined();
  });

  it.each(["memory", "jsonl", "sqlite"] as const)("DB-02: %s refuses release in the final-receipt-before-consume crash window", async (backend) => {
    const { store, approval } = effectStore(backend);
    const reservationId = "receipt-before-consume";
    await store.reserveApprovalConsumption(approval.id, reservationId);
    store.appendReceipt(createReceipt({
      ...scope, id: reservationId, approvalId: approval.id, toolName: approval.toolName,
      riskLevel: "external", status: "executed", input: toolInput
    }));
    // Deliberately stop before consumeApproval: receipt persistence proves the effect finished.
    expect(store.releaseApprovalConsumption(approval.id, reservationId)).toBeUndefined();
    expect(store.snapshot().approvals.find((item) => item.id === approval.id)?.consumptionReservationId).toBe(reservationId);
  });

  it.each([0, 1])("DB-03: SQLite rejects authority expired by %i ms between validation and reservation", async (lateMs) => {
    const store = sqlite();
    const approval = approvalFixture();
    approval.expiresAt = new Date(Date.now() + 1000).toISOString();
    store.appendApproval(approval);
    const validation = validateApprovalForTool({ ...scope, dataset: store.snapshot(), approvalId: approval.id, tool: { id: "fixture-tool", ...scope, scope: "project", name: approval.toolName, provider: "composio", namespace: "fixture", description: "fixture", riskLevel: "external", requiresApproval: true, inputSchema: {} }, inputHash: sha256(toolInput) });
    expect(validation.valid).toBe(true);
    vi.setSystemTime(new Date(Date.now() + 1000 + lateMs));
    let effects = 0;
    const reserved = await store.reserveApprovalConsumption(approval.id, "expired-reservation", NOW);
    if (reserved) effects += 1;
    expect({ effects, reserved }).toEqual({ effects: 0, reserved: undefined });
    expect(store.snapshot().approvals.find((item) => item.id === approval.id)?.consumptionReservationId).toBeUndefined();
  });

  it("DB-03: SQLite finalizes its valid reservation after approval expiry", async () => {
    const store = sqlite();
    const approval = approvalFixture();
    approval.expiresAt = new Date(Date.now() + 1000).toISOString();
    store.appendApproval(approval);
    await expect(store.reserveApprovalConsumption(approval.id, "valid-reservation")).resolves.toBeDefined();
    vi.setSystemTime(new Date(Date.now() + 1001));
    store.appendReceipt(createReceipt({ ...scope, id: "valid-reservation", approvalId: approval.id, toolName: approval.toolName, riskLevel: "external", status: "executed", input: toolInput }));
    expect(store.consumeApproval(approval.id, "valid-reservation")?.consumedReceiptId).toBe("valid-reservation");
  });
});
