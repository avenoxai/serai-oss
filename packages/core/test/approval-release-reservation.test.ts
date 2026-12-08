// F1 companion regression — the Supabase release wrapper must not false-report success when the
// durable ledger refuses a release.
//
// The `release_approval_reservation` RPC (20260528001100) only releases rows where
// `consumption_reservation_id = p_reservation_id AND consumed_receipt_id IS NULL` — it refuses
// FINALIZED consumes by design. Pre-fix, `releaseApprovalConsumptionReservation` treated ANY null
// RPC result as "not durable yet" and fell back to the hydrated-only release, so force-releasing a
// finalized approval reported success while the durable row stayed consumed (and the hydrated
// dataset desynced). Post-fix the wrapper consults fresh durable state: a null RPC result with an
// EXISTING durable row fails closed (undefined); a missing durable row keeps the original
// fallback so pre-persistence release flows (the normal orchestrator failed-pre-dispatch path on
// aliased/demo rows) work exactly as before.
//
// Seam note: the RPC path is only exercisable end-to-end via the live-Postgres backstop
// (supabase-store.test.ts gates on a disposable Supabase env). These tests pin the WRAPPER logic
// at the same stub-client seam that file already uses for rpc-shaped assertions — the branch
// decisions (rpc row / refused-with-row / refused-without-row) are exactly what regressed.

import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { ApprovalRequest } from "../src/types.js";
import {
  releaseApprovalConsumptionReservation,
  type SupabaseStoreContext
} from "../src/supabase-store.js";

const NOW = "2026-07-06T12:00:00.000Z";

function seedApproval(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id: randomUUID(),
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    toolName: "f1.gated_external",
    reason: "approved external send",
    riskLevel: "external",
    status: "approved",
    requestedAt: NOW,
    ...overrides
  };
}

/** The full row shape mapApprovalRow needs when the RPC release succeeds. */
function releasedRow(approval: ApprovalRequest): Record<string, unknown> {
  return {
    id: approval.id,
    workspace_id: "00000000-0000-4000-8000-00000000ws00",
    project_id: null,
    actor_id: "00000000-0000-4000-8000-00000000ac00",
    tool_name: approval.toolName,
    reason: approval.reason,
    risk: approval.riskLevel,
    status: approval.status,
    requested_at: approval.requestedAt,
    consumed_at: null,
    consumed_receipt_id: null,
    consumption_reservation_id: null
  };
}

interface StubBehavior {
  rpcResult: Record<string, unknown> | null;
  durableRow: Record<string, unknown> | null;
  lookupError?: { message: string };
}

/** Minimal SupabaseStoreContext over a real dataset slice + a stub PostgREST client. Only the
 *  members the wrapper actually touches are provided; everything else traps loudly. */
function stubContext(approvals: ApprovalRequest[], behavior: StubBehavior) {
  const calls = { rpc: [] as Array<Record<string, unknown>>, lookups: 0 };
  const client = {
    rpc: async (_fn: string, args: Record<string, unknown>) => {
      calls.rpc.push(args);
      return { data: behavior.rpcResult, error: null };
    },
    from: (_table: string) => ({
      select: (_columns: string) => ({
        eq: (_column: string, _value: unknown) => ({
          maybeSingle: async () => {
            calls.lookups += 1;
            return { data: behavior.durableRow, error: behavior.lookupError ?? null };
          }
        })
      })
    })
  };
  const ctx = {
    dataset: { approvals },
    client,
    idAliases: new Map<string, string>(),
    resolveAlias: (value: string) => value,
    recordStoreWrite: () => {}
  } as unknown as SupabaseStoreContext;
  return { ctx, calls };
}

describe("releaseApprovalConsumptionReservation (Supabase wrapper)", () => {
  it("releases a durably reserved (wedged) approval via the RPC and syncs the hydrated row", async () => {
    const approval = seedApproval({
      consumedAt: NOW,
      consumptionReservationId: "reservation_wedged"
      // consumed_receipt_id is NULL durably: reserved, never finalized — the hatch's target.
    });
    const { ctx, calls } = stubContext([approval], { rpcResult: releasedRow(approval), durableRow: null });

    const released = await releaseApprovalConsumptionReservation(ctx, approval.id, "reservation_wedged");

    expect(released).toBeDefined();
    expect(released?.consumedAt).toBeUndefined();
    expect(released?.consumptionReservationId).toBeUndefined();
    expect(released?.consumedReceiptId).toBeUndefined();
    // The RPC was addressed at the resolved durable UUID.
    expect(calls.rpc).toEqual([{ p_approval_id: approval.id, p_reservation_id: "reservation_wedged" }]);
    // No fallback lookup was needed: the RPC released it.
    expect(calls.lookups).toBe(0);
  });

  it("fails closed when the RPC refuses AND the durable row exists (finalized consume)", async () => {
    // Regression (security cross-review 2026-07-06): pre-fix this returned the locally-released
    // approval — a false success that desynced the hydrated dataset from the durable ledger.
    const approval = seedApproval({
      consumedAt: NOW,
      consumedReceiptId: "receipt_finalized",
      consumptionReservationId: "receipt_finalized"
    });
    const { ctx, calls } = stubContext([approval], { rpcResult: null, durableRow: { id: approval.id } });

    const released = await releaseApprovalConsumptionReservation(ctx, approval.id, "receipt_finalized");

    expect(released).toBeUndefined();
    expect(calls.lookups).toBe(1);
    // The hydrated row was NOT mutated: the durable ledger still owns the consume.
    const after = ctx.dataset.approvals.find((item) => item.id === approval.id);
    expect(after?.consumedAt).toBe(NOW);
    expect(after?.consumedReceiptId).toBe("receipt_finalized");
    expect(after?.consumptionReservationId).toBe("receipt_finalized");
  });

  it("falls back to the hydrated release when NO durable row exists (approval not yet persisted)", async () => {
    // The original purpose of the fallback (ea08d4d0): rows that only exist in the hydrated
    // dataset (persistApproval still enqueued / aliased demo flows) must stay releasable so the
    // orchestrator's normal failed-pre-dispatch release keeps working.
    const approval = seedApproval({
      consumedAt: NOW,
      consumedReceiptId: "reservation_local",
      consumptionReservationId: "reservation_local"
    });
    const { ctx, calls } = stubContext([approval], { rpcResult: null, durableRow: null });

    const released = await releaseApprovalConsumptionReservation(ctx, approval.id, "reservation_local");

    expect(released).toBeDefined();
    expect(released?.consumedAt).toBeUndefined();
    expect(released?.consumedReceiptId).toBeUndefined();
    expect(released?.consumptionReservationId).toBeUndefined();
    expect(calls.lookups).toBe(1);
  });

  it("throws with an exact message when the durable lookup itself fails", async () => {
    const approval = seedApproval({ consumedAt: NOW, consumptionReservationId: "reservation_x" });
    const { ctx } = stubContext([approval], {
      rpcResult: null,
      durableRow: null,
      lookupError: { message: "connection reset" }
    });

    await expect(releaseApprovalConsumptionReservation(ctx, approval.id, "reservation_x")).rejects.toThrow(
      /^approval_requests release lookup failed: connection reset$/
    );
  });

  it("returns undefined for an approval id absent from the hydrated dataset", async () => {
    const { ctx, calls } = stubContext([], { rpcResult: null, durableRow: null });
    await expect(releaseApprovalConsumptionReservation(ctx, randomUUID(), "r1")).resolves.toBeUndefined();
    // Short-circuits before any network call.
    expect(calls.rpc).toHaveLength(0);
    expect(calls.lookups).toBe(0);
  });
});
