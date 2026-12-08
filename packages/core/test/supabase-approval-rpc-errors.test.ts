import { createClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import type { ApprovalRequest } from "../src/types.js";

const NOW = "2026-10-17T10:00:00.000Z";
const workspaceId = "10000000-0000-4000-8000-000000000001";
const actorId = "10000000-0000-4000-8000-000000000002";
const approvalId = "10000000-0000-4000-8000-000000000003";
const reservationId = "10000000-0000-4000-8000-000000000004";
const url = "https://approval-rpc.invalid";
const key = ["sk", "FAKE_TEST_TOKEN_xxxx"].join("-");
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(NOW); });
afterEach(() => vi.useRealTimers());

// Substitute only the public fetch transport. Error values cross a serialized HTTP
// response and the installed Supabase parser, never a fabricated repository context.
function fixture(host: boolean, code: unknown, message = "fixture reservation refused") {
  const requests: Request[] = [];
  const client = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      const path = new URL(request.url).pathname;
      if (path === "/rest/v1/workspaces") return Response.json([{ id: workspaceId, owner_id: actorId, slug: "fixture" }]);
      if (path.startsWith("/rest/v1/rpc/")) return Response.json({ code, message, details: null, hint: null }, { status: 400 });
      throw new Error(`Unexpected fixture request: ${path}`);
    } }
  });
  const dataset = createDemoDataset();
  const approval: ApprovalRequest = {
    id: approvalId, workspaceId, actorId, toolName: "fixture.write", riskLevel: "external",
    status: host ? "pending" : "approved", reason: "Fixture reservation", reusable: false,
    requestedAt: NOW, decidedAt: host ? undefined : NOW,
    expiresAt: "2026-10-17T11:00:00.000Z",
    metadata: host ? { hostExecutionTicket: {} } : {}
  };
  dataset.approvals = [approval];
  const store = new SupabaseHubStore(dataset, { url, serviceRoleKey: key, client });
  return { store, requests, before: structuredClone(store.snapshot().approvals) };
}

async function expectRpc(requests: Request[], host: boolean) {
  const rpcRequests = requests.filter((request) => new URL(request.url).pathname.includes("/rpc/"));
  expect(rpcRequests).toHaveLength(1);
  const request = rpcRequests[0]!;
  expect(request.method).toBe("POST");
  expect(new URL(request.url).pathname).toBe(`/rest/v1/rpc/${host ? "reserve_approval_once" : "approval_reserve"}`);
  const body = await request.json();
  expect(body).toMatchObject({ p_approval_id: approvalId, p_reservation_id: reservationId });
  if (host) expect(body.p_consumed_at).toBe(NOW);
  else expect(body.p_binding).toMatchObject({ workspace_id: workspaceId, actor_id: actorId, tool_name: "fixture.write" });
}

describe.each([false, true])("Supabase approval RPC errors (host ticket: %s)", (host) => {
  it.each([{ toString: null }, { toString: {} }])("preserves RPC failure diagnostics for JSON code %j", async (code) => {
    const { store, requests, before } = fixture(host, code);
    await expect(store.reserveApprovalConsumption(approvalId, reservationId, NOW))
      .rejects.toThrow(`${host ? "reserve_approval_once" : "approval_reserve"} rpc failed: fixture reservation refused`);
    await expectRpc(requests, host);
    expect(store.snapshot().approvals).toEqual(before);
  });

  it.each(["23505", 23505])("preserves unique-conflict refusal for code %j", async (code) => {
    const { store, requests, before } = fixture(host, code);
    await expect(store.reserveApprovalConsumption(approvalId, reservationId, NOW)).resolves.toBeUndefined();
    await expectRpc(requests, host);
    expect(store.snapshot().approvals).toEqual(before);
  });

  it("reports an ordinary non-conflict failure", async () => {
    const { store, requests, before } = fixture(host, "42501");
    await expect(store.reserveApprovalConsumption(approvalId, reservationId, NOW))
      .rejects.toThrow(`${host ? "reserve_approval_once" : "approval_reserve"} rpc failed: fixture reservation refused`);
    await expectRpc(requests, host);
    expect(store.snapshot().approvals).toEqual(before);
  });

  it("preserves the human-only already-consumed message refusal", async () => {
    const { store, requests, before } = fixture(host, { toString: null }, "Approval has already been consumed");
    const result = store.reserveApprovalConsumption(approvalId, reservationId, NOW);
    if (host) await expect(result).rejects.toThrow("reserve_approval_once rpc failed: Approval has already been consumed");
    else await expect(result).resolves.toBeUndefined();
    await expectRpc(requests, host);
    expect(store.snapshot().approvals).toEqual(before);
  });
});
