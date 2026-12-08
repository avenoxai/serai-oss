import { randomUUID } from "node:crypto";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { persistApproval, reserveApprovalConsumption, decideApproval } from "../src/supabase/repositories/approvals.js";
import { appendActor, persistActor } from "../src/supabase/repositories/workspace.js";
import type { SupabaseStoreContext } from "../src/supabase/context.js";
const NOW = "2026-09-08T00:00:00.000Z";
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
afterEach(() => vi.useRealTimers());
function fixture() {
  const dataset = createDemoDataset();
  const approval = dataset.approvals.find(a => a.status === "pending")!;
  approval.id = randomUUID(); approval.runId = undefined; approval.requestHash = undefined;
  const rpc = vi.fn(async (_name: string, _args: unknown) => ({ data: null, error: null }));
  const writes: Array<() => Promise<unknown>> = [];
  const query: Record<string, unknown> = {};
  for (const method of ["select", "eq", "is", "limit", "upsert"]) query[method] = () => query;
  query.maybeSingle = query.single = async () => ({ data: null, error: null });
  const ctx = { dataset, client: { rpc, from: () => query }, idAliases: new Map(), receiptWriteSequences: new Map(), persistedReceiptIds: new Set(),
    resolveAlias: (id: string) => id, resolveScope: async () => ({ workspaceId: approval.workspaceId, projectId: approval.projectId, ownerId: "user_avenox" }),
    resolveActorRefs: async () => ({ workspaceId: approval.workspaceId, projectId: approval.projectId, actorId: approval.actorId, ownerId: "user_avenox" }),
    resolveSessionId: async () => undefined, recordStoreWrite: () => {},
    upsert: vi.fn(async () => {}), enqueue: (write: () => Promise<unknown>) => writes.push(write),
    appendReceipt: (receipt: { id: string }) => { receipt.id = randomUUID(); return receipt; }
  } as unknown as SupabaseStoreContext;
  return { ctx, approval, rpc, writes };
}
describe("authority RPC repository boundary", () => {
  it("creates requests through the RPC without submitting decision or consumption state", async () => {
    const { ctx, approval, rpc } = fixture();
    // A receipt backfill/replay can see a locally decided request; the creation RPC
    // must still receive only pending request data, never that cached decision.
    approval.status = "approved";
    await persistApproval(ctx, approval);
    expect(rpc).toHaveBeenCalledWith("approval_request_create", { p_request: expect.objectContaining({ id: approval.id }) });
    const request = (rpc.mock.calls[0]![1] as { p_request: Record<string, unknown> }).p_request;
    expect(request.status).toBe("pending");
    for (const field of ["consumed_at", "consumed_receipt_id", "consumption_reservation_id", "decided_by", "decided_at", "decision_receipt_id"]) {
      expect(request).not.toHaveProperty(field);
    }
  });
  it("a null reservation result fails closed instead of returning the hydrated approval", async () => {
    const { ctx, approval, rpc } = fixture(); approval.status = "approved";
    // Reach the durable null-result boundary with a live request. An expired fixture
    // is correctly refused by the lifetime preflight before any reservation RPC.
    approval.expiresAt = "2026-09-08T00:01:00.000Z";
    const before = structuredClone(ctx.dataset);
    const reservationId = randomUUID();
    expect(await reserveApprovalConsumption(ctx, approval.id, reservationId, NOW)).toBeUndefined();
    expect(rpc.mock.calls).toEqual([["approval_reserve", {
      p_approval_id: approval.id, p_reservation_id: reservationId,
      p_binding: {
        workspace_id: approval.workspaceId, project_id: approval.projectId ?? null,
        actor_id: approval.actorId, session_id: null, surface: approval.surface ?? null,
        run_id: null, tool_name: approval.toolName, risk: approval.riskLevel,
        input_hash: approval.inputHash ?? null, request_hash: null
      }
    }]]);
    expect(ctx.dataset).toEqual(before);
  });
  it("an expired hydrated approval fails closed before the reservation RPC", async () => {
    const { ctx, approval, rpc } = fixture(); approval.status = "approved";
    approval.expiresAt = NOW;
    const before = structuredClone(ctx.dataset);
    expect(await reserveApprovalConsumption(ctx, approval.id, randomUUID(), NOW)).toBeUndefined();
    expect(rpc.mock.calls).toEqual([]);
    expect(ctx.dataset).toEqual(before);
  });
  it("decisions use their captured receipt and never send consumption fields", async () => {
    const { ctx, approval, rpc, writes } = fixture();
    // The demo approval's request lifetime ended on 2026-05-19; a lapsed pending approval can no
    // longer be granted (B-C3-LAPSED-APPROVAL-DECISION), and this test is about the decision write.
    approval.expiresAt = "2099-01-01T00:00:00.000Z";
    const result = decideApproval(ctx, { workspaceId: approval.workspaceId, projectId: approval.projectId,
      actorId: approval.actorId, approvalId: approval.id, decision: "approved", ownerOverride: true, now: NOW });
    // A later reservation must never get cleared by this queued decision.
    Object.assign(result.approval, { consumedAt: NOW, consumptionReservationId: randomUUID() });
    await expect(writes[0]!()).rejects.toThrow(/atomic approval decision failed/i);
    expect(rpc).toHaveBeenCalledWith("append_approval_decision_atomic", expect.objectContaining({
      p_approval_id: approval.id, p_decision: "approved", p_id: result.receipt.id, p_owner_override: true
    }));
    expect(JSON.stringify(rpc.mock.calls)).not.toContain("consumed_at");
    expect(JSON.stringify(rpc.mock.calls)).not.toContain("consumption_reservation_id");
  });
  it("generic identity updates refuse authority changes and persist display fields through self-edit", async () => {
    const { ctx, rpc } = fixture(); const actor = ctx.dataset.actors[0]!;
    expect(() => appendActor(ctx, { ...actor, ownerId: "foreign-owner" })).toThrow(/identity authority/i);
    await persistActor(ctx, { ...actor, displayName: "Updated" });
    expect(rpc).toHaveBeenCalledWith("agent_identity_self_edit", expect.objectContaining({ p_display_name: "Updated", p_label: actor.label }));
    expect(ctx.upsert).not.toHaveBeenCalled();
  });
});
