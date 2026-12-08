import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import type { HostCommandScopeV0, NormalizedHostCommandDescriptorV0 } from "../src/host-commands.js";
import { createReceipt, sha256 } from "../src/receipt.js";
import { rotateWorkspaceSecretsKeyOnStore, setWorkspaceSecretOnStore } from "../src/secrets.js";
import { InMemoryHubStore } from "../src/store.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import {
  claimHostCommandExecutionTicket,
  finalizeClaimedHostCommandExecution,
  issueHostCommandExecutionTicket,
  showHostCommandExecutionTicket
} from "../src/transport-tickets.js";
import type { HubDataset } from "../src/types.js";

// The ticket issuer derives expiresAt from the injected `now` (2026-09-01T20:00:00Z) while
// encryptPayload stamps createdAt from the wall clock and rejects expiresAt <= createdAt. Pin
// the wall clock to the fixture instant so the suite does not rot the day after it was written.
// Only Date is faked: the Supabase flush paths await real microtasks and timers.
beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-09-01T19:59:00.000Z"));
});
afterAll(() => {
  vi.useRealTimers();
});

const fakeSecret = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";

const hostScope: HostCommandScopeV0 = {
  workspaceId: "00000000-0000-4000-8000-000000000101",
  projectId: "00000000-0000-4000-8000-000000000102",
  actorId: "00000000-0000-4000-8000-000000000103",
  surface: "codex"
};

const hostDescriptor: NormalizedHostCommandDescriptorV0 = {
  version: 0,
  resolverId: "gh-v1",
  hostId: "host-custody-fixture",
  executablePath: "/usr/local/bin/gh",
  executableSha256: "a".repeat(64),
  argv: ["repo", "view", "owner/repo"],
  argvHash: sha256(["repo", "view", "owner/repo"]),
  boundFiles: [],
  credentials: [{
    slot: "token",
    targetEnv: "GH_TOKEN",
    sourceKind: "vault",
    sourceRefHash: sha256({ kind: "vault", source: "vault://github/operator" })
  }],
  timeoutMs: 30_000,
  outputLimitBytes: 65_536,
  riskLevel: "read",
  inspection: { family: "gh-repo", readOnly: true }
};

const hostCredentialRefs = {
  token: { kind: "vault" as const, ref: "vault://github/operator" as const }
};

function hostCommandPrerequisites() {
  // Durable RPCs return persisted UUID scope. Use real-shaped fixture IDs rather than
  // relying on the old upsert stub's null response to avoid hydrating its UUID aliases.
  const replacements: Record<string, string> = {
    ws_demo: hostScope.workspaceId, proj_serai: hostScope.projectId!, agent_codex: hostScope.actorId,
    user_avenox: "00000000-0000-4000-8000-000000000104"
  };
  const dataset = JSON.parse(JSON.stringify(createDemoDataset()), (_key, value: unknown) =>
    typeof value === "string" ? replacements[value] ?? value : value
  ) as HubDataset;
  dataset.keyRecords = [];
  dataset.encryptedPayloads = [];
  const store = new InMemoryHubStore(dataset);
  const descriptorHash = sha256(hostDescriptor);
  const approval = store.requestApproval({
    ...hostScope,
    toolName: `host.command.${hostDescriptor.resolverId}`,
    reason: "Approve the exact custody fixture command.",
    riskLevel: hostDescriptor.riskLevel,
    inputHash: descriptorHash
  }).approval;
  approval.status = "approved";
  const attemptReceipt = store.appendReceipt(createReceipt({
    id: randomUUID(),
    ...hostScope,
    toolName: "hub_invoke_host_command",
    riskLevel: hostDescriptor.riskLevel,
    status: "planned",
    outputHash: sha256({ stage: "attempt" }),
    input: { descriptorHash }
  }));
  const finalReceiptId = randomUUID();
  const invocationId = randomUUID();
  return { store, approval, attemptReceipt, descriptorHash, finalReceiptId, invocationId };
}

function issueHostCommandOn(
  store: InMemoryHubStore | SupabaseHubStore,
  fixture: ReturnType<typeof hostCommandPrerequisites>,
  overrides: { finalReceiptId?: string; invocationId?: string; now?: string } = {}
) {
  return issueHostCommandExecutionTicket({
    store,
    scope: hostScope,
    descriptor: hostDescriptor,
    descriptorHash: fixture.descriptorHash,
    inputHash: fixture.descriptorHash,
    credentialRefs: hostCredentialRefs,
    attemptReceipt: fixture.attemptReceipt,
    finalReceiptId: overrides.finalReceiptId ?? fixture.finalReceiptId,
    invocationId: overrides.invocationId ?? fixture.invocationId,
    approvalId: fixture.approval.id,
    now: overrides.now ?? "2026-09-01T20:00:00.000Z"
  });
}

async function claimedHostCommandFixture() {
  const fixture = hostCommandPrerequisites();
  const issued = issueHostCommandOn(fixture.store, fixture);
  const claimed = await claimHostCommandExecutionTicket({
    store: fixture.store,
    scope: hostScope,
    ticketId: issued.ticket.ticketId,
    invocationId: fixture.invocationId,
    approvalId: fixture.approval.id,
    hostId: hostDescriptor.hostId,
    inputHash: fixture.descriptorHash,
    descriptorHash: fixture.descriptorHash,
    argvHash: hostDescriptor.argvHash,
    executableSha256: hostDescriptor.executableSha256,
    boundFileHashes: [],
    credentialRefHashes: Object.entries(hostCredentialRefs).map(([slot, ref]) => sha256({ slot, ref })),
    timeoutMs: hostDescriptor.timeoutMs,
    now: "2026-09-01T20:00:01.000Z"
  });
  if (claimed.status !== "claimed") throw new Error("host custody fixture did not claim");
  return { fixture, issued, claimed, seedBeforeFinal: structuredClone(fixture.store.snapshot()) };
}

// F-SECRET-SUPABASE-ASYNC-RECEIPT-ROLLBACK-GAP regression. On the Supabase store every secret
// mutation and its receipt only ENQUEUE their durable writes; the real inserts run at flush().
// The dangerous window: the encrypted payload row persists, then the tool_call_receipts insert
// fails — durable custody changed with no audit receipt, and secrets.ts's synchronous rollback
// catch has long since returned success. The invariant this file pins: after such a flush
// failure, the custody change is compensated (the payload delete is re-enqueued and drained in
// the same flush) and a chained status="failed" void receipt lands, so no durable secret ever
// survives without a receipt.
//
// Fake-client harness (mirrors the S1/BUG-1 failingWriteStore pattern): workspace/project
// resolution answers with fixed UUID rows, all other selects resolve empty (the store
// synthesizes deterministic actor ids), upserts/deletes are recorded with optional one-shot
// key/payload failures, and tool_call_receipts inserts can fail for status="executed" (all 3
// persistReceipt attempts) while succeeding for the status="failed" void receipt.
function custodyHarness(options: {
  failExecutedReceipts: boolean;
  failFirstKeyUpsert?: boolean;
  failFirstPayloadUpsert?: boolean;
  failHostIssueReceiptInsert?: boolean;
  failFirstApprovalUpsert?: boolean;
  durableRows?: Map<string, Array<Record<string, unknown>>>;
  workspaceUuid?: string;
  projectUuid?: string;
  ownerUuid?: string;
  seed?: HubDataset;
}) {
  const workspaceUuid = options.workspaceUuid ?? options.seed?.workspaces.find(w => w.id === hostScope.workspaceId)?.id ?? randomUUID();
  const projectUuid = options.projectUuid ?? options.seed?.projects.find(p => p.id === hostScope.projectId)?.id ?? randomUUID();
  const ownerUuid = options.ownerUuid ?? options.seed?.workspaces.find(w => w.id === hostScope.workspaceId)?.ownerId ?? randomUUID();
  const upserts = new Map<string, Array<Record<string, unknown>>>();
  const inserts = new Map<string, Array<Record<string, unknown>>>();
  const deletes = new Map<string, Array<Record<string, unknown>>>();
  const durableRows = options.durableRows ?? new Map<string, Array<Record<string, unknown>>>();
  const rpcCalls: Array<{ name: string; params: Record<string, unknown> }> = [];
  const approvalRequests: Array<Record<string, unknown>> = [];
  let keyUpsertFailuresRemaining = options.failFirstKeyUpsert ? 1 : 0;
  let payloadUpsertFailuresRemaining = options.failFirstPayloadUpsert ? 1 : 0;
  let hostIssueReceiptFailuresRemaining = options.failHostIssueReceiptInsert ? 3 : 0;
  let approvalUpsertFailuresRemaining = options.failFirstApprovalUpsert ? 1 : 0;
  const rows = (bucket: Map<string, Array<Record<string, unknown>>>, table: string) => {
    let list = bucket.get(table);
    if (!list) {
      list = [];
      bucket.set(table, list);
    }
    return list;
  };
  const rememberDurableRow = (table: string, row: Record<string, unknown>) => {
    const durable = rows(durableRows, table);
    const index = typeof row.id === "string" ? durable.findIndex((candidate) => candidate.id === row.id) : -1;
    if (index >= 0) durable[index] = structuredClone(row);
    else durable.push(structuredClone(row));
  };
  const matchingDurableRow = (table: string, filters: Record<string, unknown>) =>
    (durableRows.get(table) ?? []).find((row) =>
      Object.entries(filters).every(([column, value]) => row[column] === value)
    );

  function makeBuilder(table: string) {
    let op: "select" | "insert" | "upsert" | "delete" = "select";
    let insertRow: Record<string, unknown> | undefined;
    const filters: Record<string, unknown> = {};
    const terminal = () => {
      if (op === "insert") {
        const row = insertRow ?? {};
        if (options.failExecutedReceipts && table === "tool_call_receipts" && row.status === "executed") {
          return { data: null, error: { message: "simulated receipts outage" } };
        }
        if (
          table === "tool_call_receipts" && row.tool_name === "hub_issue_host_execution_ticket" &&
          hostIssueReceiptFailuresRemaining > 0
        ) {
          hostIssueReceiptFailuresRemaining -= 1;
          return { data: null, error: { message: "simulated host issue receipt outage" } };
        }
        rows(inserts, table).push(row);
        rememberDurableRow(table, row);
        return { data: row, error: null };
      }
      if (op === "upsert") {
        const row = insertRow ?? {};
        if (table === "encryption_key_records" && keyUpsertFailuresRemaining > 0) {
          keyUpsertFailuresRemaining -= 1;
          return { data: null, error: { message: "simulated encryption key outage" } };
        }
        if (table === "encrypted_payloads" && payloadUpsertFailuresRemaining > 0) {
          payloadUpsertFailuresRemaining -= 1;
          return { data: null, error: { message: "simulated encrypted payload outage" } };
        }
        rows(upserts, table).push(row);
        rememberDurableRow(table, row);
        return { data: null, error: null };
      }
      if (op === "delete") {
        rows(deletes, table).push({ ...filters });
        const durable = durableRows.get(table);
        if (durable) {
          durableRows.set(table, durable.filter((row) =>
            !Object.entries(filters).every(([column, value]) => row[column] === value)
          ));
        }
        return { data: null, error: null };
      }
      if (table === "workspaces") {
        return { data: { id: workspaceUuid, owner_id: ownerUuid, slug: "northwind" }, error: null };
      }
      if (table === "projects") {
        return { data: { id: projectUuid, owner_id: ownerUuid, slug: "serai" }, error: null };
      }
      return { data: matchingDurableRow(table, filters) ?? null, error: null };
    };
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: (column: string, value: unknown) => {
        filters[column] = value;
        return builder;
      },
      is: (column: string, value: unknown) => {
        filters[column] = value;
        return builder;
      },
      in: () => builder,
      neq: () => builder,
      not: () => builder,
      range: () => builder,
      order: () => builder,
      limit: () => builder,
      maybeSingle: () => builder,
      single: () => Promise.resolve(terminal()),
      insert: (row: Record<string, unknown>) => {
        op = "insert";
        insertRow = row;
        return builder;
      },
      delete: () => {
        op = "delete";
        return builder;
      },
      upsert: (row: Record<string, unknown>) => {
        op = "upsert";
        insertRow = row;
        return builder;
      },
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
        Promise.resolve(terminal()).then(onFulfilled, onRejected)
    };
    return builder;
  }

  const store = new SupabaseHubStore(options.seed ?? createDemoDataset(), {
    url: "http://127.0.0.1:1",
    serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
    client: {
      from: (table: string) => makeBuilder(table),
      rpc: async (name: string, params: Record<string, unknown>) => {
        rpcCalls.push({ name, params });
        if (name === "approval_request_create") {
          if (approvalUpsertFailuresRemaining > 0) {
            approvalUpsertFailuresRemaining -= 1;
            return { data: null, error: { message: "simulated approval outage" } };
          }
          const row = params.p_request as Record<string, unknown>;
          approvalRequests.push(row);
          rememberDurableRow("approval_requests", row);
          return { data: row, error: null };
        }
        if (name === "append_tool_call_receipt_atomic") {
          return { data: null, error: { message: "atomic receipt fixture unavailable" } };
        }
        return { data: null, error: null };
      }
    } as unknown as SupabaseClient
  });
  return { store, upserts, inserts, deletes, durableRows, rpcCalls, approvalRequests, workspaceUuid, projectUuid, ownerUuid };
}

describe("secret custody survives a deferred receipt-persist failure only WITH compensation", () => {
  it("reverts the durable payload and lands a void receipt when the receipt insert fails at flush", async () => {
    const { store, upserts, inserts, deletes } = custodyHarness({ failExecutedReceipts: true });

    const set = setWorkspaceSecretOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "CUSTODY_FLUSH_PROBE",
      value: fakeSecret
    });
    // The synchronous call succeeded — the gap under test is entirely deferred.
    expect(set.receipt.status).toBe("executed");
    expect(store.snapshot().encryptedPayloads.some((payload) => payload.contentHash === set.contentHash)).toBe(true);

    // Flush surfaces the receipts outage.
    await expect(store.flush()).rejects.toThrow(/tool_call_receipts insert failed: simulated receipts outage/);

    // (1) The payload write DID go out durably first...
    const payloadUpserts = upserts.get("encrypted_payloads") ?? [];
    expect(payloadUpserts.length).toBeGreaterThan(0);
    // ...(2) and the settlement compensated it: a durable delete for the same payload id was
    // drained in the same flush, so no durable custody change survives without a receipt.
    const payloadDeletes = deletes.get("encrypted_payloads") ?? [];
    expect(payloadDeletes.map((filter) => filter.id)).toContain(payloadUpserts[0]!.id);
    // (3) In-memory custody reverted too — a later read cannot resurrect the secret.
    expect(store.snapshot().encryptedPayloads.some((payload) => payload.contentHash === set.contentHash)).toBe(false);
    // (4) The WORM ledger self-attests the failure: a chained void receipt landed durably
    // (persistReceipt re-sequences off the durable ledger, so it inserts even though the
    // executed receipt it voids never made it).
    const receiptInserts = inserts.get("tool_call_receipts") ?? [];
    expect(receiptInserts).toHaveLength(1);
    expect(receiptInserts[0]).toMatchObject({ status: "failed" });
    expect(receiptInserts[0]!.metadata).toMatchObject({ voidReason: "secret-set-durable-write-failed" });
    expect((receiptInserts[0]!.metadata as Record<string, unknown>).voids).toBeDefined();

    // A defensive second flush stays a clean no-op (S1/BUG-1 contract preserved).
    await expect(store.flush()).resolves.toMatchObject({ writtenTables: expect.any(Array) });
  });

  it("keeps the happy path untouched: no failure, no compensation, no void receipt", async () => {
    const { store, inserts, deletes } = custodyHarness({ failExecutedReceipts: false });

    const set = setWorkspaceSecretOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "CUSTODY_HAPPY_PROBE",
      value: fakeSecret
    });
    await expect(store.flush()).resolves.toMatchObject({ writtenTables: expect.any(Array) });

    // Settlement action ran as a no-op: custody intact, nothing reverted, nothing voided.
    expect(store.snapshot().encryptedPayloads.some((payload) => payload.contentHash === set.contentHash)).toBe(true);
    expect(deletes.get("encrypted_payloads") ?? []).toHaveLength(0);
    const receiptInserts = inserts.get("tool_call_receipts") ?? [];
    expect(receiptInserts.every((row) => row.status !== "failed")).toBe(true);
    expect(receiptInserts.some((row) => row.status === "executed")).toBe(true);
  });

  it("does not let one secret op's durable failure void later successful secret writes", async () => {
    const { store, upserts, inserts, deletes } = custodyHarness({
      failExecutedReceipts: false,
      failFirstPayloadUpsert: true
    });

    const first = setWorkspaceSecretOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "CUSTODY_BATCH_A",
      value: fakeSecret
    });
    const second = setWorkspaceSecretOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "CUSTODY_BATCH_B",
      value: `${fakeSecret}_b`
    });
    const third = setWorkspaceSecretOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "CUSTODY_BATCH_C",
      value: `${fakeSecret}_c`
    });

    await expect(store.flush()).rejects.toThrow(/encrypted_payloads upsert failed: simulated encrypted payload outage/);

    const payloadDeletes = deletes.get("encrypted_payloads") ?? [];
    expect(payloadDeletes.map((filter) => filter.id)).toEqual([first.payload.id]);
    const payloadUpserts = upserts.get("encrypted_payloads") ?? [];
    expect(payloadUpserts.map((row) => row.id)).toEqual([second.payload.id, third.payload.id]);
    expect(store.snapshot().encryptedPayloads.map((payload) => payload.id).sort()).toEqual([
      second.payload.id,
      third.payload.id
    ].sort());

    const failedReceipts = (inserts.get("tool_call_receipts") ?? []).filter((row) => row.status === "failed");
    expect(failedReceipts).toHaveLength(1);
    expect((failedReceipts[0]!.metadata as Record<string, unknown>).voids).toBe(first.receipt.id);
    expect(failedReceipts[0]!.metadata).toMatchObject({ voidReason: "secret-set-durable-write-failed" });
  });
});

describe("host-command custody prerequisites survive Supabase deferred-write failures", () => {
  it.each([
    {
      prerequisite: "key",
      failures: { failFirstKeyUpsert: true },
      error: /encryption_key_records upsert failed: simulated encryption key outage/u,
      expectedKeyWrites: 0
    },
    {
      prerequisite: "ticket payload",
      failures: { failFirstPayloadUpsert: true },
      error: /encrypted_payloads upsert failed: simulated encrypted payload outage/u,
      expectedKeyWrites: 1
    }
  ])("suppresses ticket receipt and approval when $prerequisite persistence fails", async ({
    failures,
    error,
    expectedKeyWrites
  }) => {
    const fixture = hostCommandPrerequisites();
    const harness = custodyHarness({
      failExecutedReceipts: false,
      seed: structuredClone(fixture.store.snapshot()),
      ...failures
    });
    const issued = issueHostCommandOn(harness.store, fixture);
    const payloadId = issued.receipt.metadata?.hostCommandPayloadId;
    expect(typeof payloadId).toBe("string");
    const unrelatedReceipt = harness.store.appendReceipt(createReceipt({
      id: randomUUID(),
      ...hostScope,
      toolName: "hub_unrelated_after_host_ticket_failure",
      riskLevel: "read",
      status: "planned",
      input: { independent: true }
    }));

    await expect(harness.store.flush()).rejects.toThrow(error);

    expect(harness.upserts.get("encryption_key_records") ?? []).toHaveLength(expectedKeyWrites);
    expect(harness.upserts.get("encrypted_payloads") ?? []).toHaveLength(0);
    expect(harness.approvalRequests).toHaveLength(0);
    const durableReceipts = harness.inserts.get("tool_call_receipts") ?? [];
    expect(durableReceipts.map((row) => row.id)).toEqual([unrelatedReceipt.id]);
    expect(durableReceipts.some((row) => row.id === issued.receipt.id)).toBe(false);
    expect(durableReceipts.some((row) =>
      (row.metadata as Record<string, unknown> | undefined)?.hostCommandPayloadId === payloadId
    )).toBe(false);
    const idempotentIssueReceipts = harness.store.snapshot().receipts.filter((receipt) =>
      receipt.id === issued.receipt.id
    );
    expect(idempotentIssueReceipts).toHaveLength(1);
    expect(idempotentIssueReceipts[0]).toBe(issued.receipt);
    expect(idempotentIssueReceipts[0]?.idempotencyKey).toMatch(/^host-command-issue:[0-9a-f]{64}$/u);

    const recovered = issueHostCommandOn(harness.store, fixture);
    expect(recovered.ticket.ticketId).toBe(issued.ticket.ticketId);
    expect(recovered.receipt.id).toBe(issued.receipt.id);
    await expect(harness.store.flush()).resolves.toMatchObject({ writtenTables: expect.any(Array) });

    const keyRows = harness.upserts.get("encryption_key_records") ?? [];
    expect(new Set(keyRows.map((row) => row.id)).size).toBe(1);
    expect(keyRows.at(-1)).toMatchObject({ status: "active" });
    const ticketPayloadRows = (harness.upserts.get("encrypted_payloads") ?? []).filter((row) =>
      row.resource_type === "host-command-ticket-v0" && row.resource_id === issued.ticket.ticketId
    );
    expect(new Set(ticketPayloadRows.map((row) => row.id)).size).toBe(1);
    expect(ticketPayloadRows.at(-1)?.id).toBe(payloadId);
    expect((harness.inserts.get("tool_call_receipts") ?? []).filter((row) =>
      row.id === issued.receipt.id && row.status === "planned"
    )).toHaveLength(1);
    const approvalRows = (harness.approvalRequests).filter((row) =>
      row.id === issued.ticket.ticketId
    );
    expect(new Set(approvalRows.map((row) => row.id)).size).toBe(1);
    expect(approvalRows.at(-1)).toMatchObject({ status: "pending" });

    const settledRetry = issueHostCommandOn(harness.store, fixture);
    expect(settledRetry).toMatchObject({
      ticket: { ticketId: issued.ticket.ticketId },
      receipt: { id: issued.receipt.id }
    });
    await expect(harness.store.flush()).resolves.toMatchObject({ writtenTables: expect.any(Array) });
    expect(new Set((harness.upserts.get("encryption_key_records") ?? []).map((row) => row.id)).size).toBe(1);
    expect(new Set((harness.upserts.get("encrypted_payloads") ?? [])
      .filter((row) => row.resource_type === "host-command-ticket-v0")
      .map((row) => row.id)).size).toBe(1);
    expect((harness.inserts.get("tool_call_receipts") ?? []).filter((row) =>
      row.id === issued.receipt.id
    )).toHaveLength(1);
    expect((harness.inserts.get("tool_call_receipts") ?? []).filter((row) =>
      row.id === unrelatedReceipt.id
    )).toHaveLength(1);
    expect(new Set((harness.approvalRequests)
      .filter((row) => row.id === issued.ticket.ticketId)
      .map((row) => row.id)).size).toBe(1);
    const writesBeforeChangedBinding = {
      keys: (harness.upserts.get("encryption_key_records") ?? []).length,
      payloads: (harness.upserts.get("encrypted_payloads") ?? []).length,
      receipts: (harness.inserts.get("tool_call_receipts") ?? []).length,
      approvals: (harness.approvalRequests).length
    };
    expect(() => issueHostCommandOn(harness.store, fixture, { finalReceiptId: randomUUID() }))
      .toThrow(/issuance retry evidence is bound to a different invocation/u);
    await expect(harness.store.flush()).resolves.toMatchObject({ writtenTables: [] });
    expect({
      keys: (harness.upserts.get("encryption_key_records") ?? []).length,
      payloads: (harness.upserts.get("encrypted_payloads") ?? []).length,
      receipts: (harness.inserts.get("tool_call_receipts") ?? []).length,
      approvals: (harness.approvalRequests).length
    }).toEqual(writesBeforeChangedBinding);
  });

  it.each([
    {
      failedArtifact: "key",
      failures: { failFirstKeyUpsert: true },
      error: /encryption_key_records upsert failed: simulated encryption key outage/u
    },
    {
      failedArtifact: "ticket payload",
      failures: { failFirstPayloadUpsert: true },
      error: /encrypted_payloads upsert failed: simulated encrypted payload outage/u
    }
  ])("restarts cleanly after $failedArtifact failure without retaining an orphan", async ({ failures, error }) => {
    const fixture = hostCommandPrerequisites();
    const durableRows = new Map<string, Array<Record<string, unknown>>>();
    const failed = custodyHarness({
      failExecutedReceipts: false,
      durableRows,
      seed: structuredClone(fixture.store.snapshot()),
      ...failures
    });
    const abandoned = issueHostCommandOn(failed.store, fixture);
    const unrelatedReceipt = failed.store.appendReceipt(createReceipt({
      id: randomUUID(),
      ...hostScope,
      toolName: "hub_unrelated_after_host_ticket_prefix_failure",
      riskLevel: "read",
      status: "planned",
      input: { independent: true }
    }));
    await expect(failed.store.flush()).rejects.toThrow(error);

    const durableKeyIds = new Set((durableRows.get("encryption_key_records") ?? []).map((row) => row.id));
    const durablePayloadIds = new Set((durableRows.get("encrypted_payloads") ?? []).map((row) => row.id));
    const restartSeed = structuredClone(failed.store.snapshot());
    restartSeed.keyRecords = restartSeed.keyRecords.filter((key) => durableKeyIds.has(key.id));
    restartSeed.encryptedPayloads = restartSeed.encryptedPayloads.filter((payload) => durablePayloadIds.has(payload.id));
    restartSeed.receipts = restartSeed.receipts.filter((receipt) => receipt.id !== abandoned.receipt.id);
    restartSeed.approvals = restartSeed.approvals.filter((approval) => approval.id !== abandoned.ticket.ticketId);
    const restarted = custodyHarness({
      failExecutedReceipts: false,
      durableRows,
      workspaceUuid: failed.workspaceUuid,
      projectUuid: failed.projectUuid,
      ownerUuid: failed.ownerUuid,
      seed: restartSeed
    });

    const recovered = issueHostCommandOn(restarted.store, fixture);
    expect(recovered.ticket.ticketId).not.toBe(abandoned.ticket.ticketId);
    await expect(restarted.store.flush()).resolves.toMatchObject({ writtenTables: expect.any(Array) });
    const payloadId = recovered.receipt.metadata?.hostCommandPayloadId;
    expect(typeof payloadId).toBe("string");
    expect(durableRows.get("encryption_key_records") ?? []).toHaveLength(1);
    expect((durableRows.get("encrypted_payloads") ?? []).filter((row) =>
      row.resource_type === "host-command-ticket-v0" && row.id === payloadId
    )).toHaveLength(1);
    expect((durableRows.get("tool_call_receipts") ?? []).filter((row) => row.id === recovered.receipt.id)).toHaveLength(1);
    expect((durableRows.get("approval_requests") ?? []).filter((row) => row.id === recovered.ticket.ticketId)).toHaveLength(1);
    expect((durableRows.get("tool_call_receipts") ?? []).filter((row) => row.id === unrelatedReceipt.id)).toHaveLength(1);

    const settledRetry = issueHostCommandOn(restarted.store, fixture);
    expect(settledRetry).toMatchObject({
      ticket: { ticketId: recovered.ticket.ticketId },
      receipt: { id: recovered.receipt.id }
    });
    await expect(restarted.store.flush()).resolves.toMatchObject({ writtenTables: expect.any(Array) });
    expect(durableRows.get("encryption_key_records") ?? []).toHaveLength(1);
    expect((durableRows.get("encrypted_payloads") ?? []).filter((row) => row.id === payloadId)).toHaveLength(1);
    expect((durableRows.get("tool_call_receipts") ?? []).filter((row) => row.id === recovered.receipt.id)).toHaveLength(1);
    expect((durableRows.get("approval_requests") ?? []).filter((row) => row.id === recovered.ticket.ticketId)).toHaveLength(1);
  });

  it.each([
    {
      failedArtifact: "planned receipt",
      failures: { failHostIssueReceiptInsert: true },
      error: /tool_call_receipts insert failed: simulated host issue receipt outage/u,
      receiptPersistedBeforeRestart: false
    },
    {
      failedArtifact: "ticket approval",
      failures: { failFirstApprovalUpsert: true },
      error: /approval_request_create rpc failed: simulated approval outage/u,
      receiptPersistedBeforeRestart: true
    }
  ])("repairs a restart-hydrated issuance prefix after $failedArtifact failure", async ({
    failures,
    error,
    receiptPersistedBeforeRestart
  }) => {
    const fixture = hostCommandPrerequisites();
    const durableRows = new Map<string, Array<Record<string, unknown>>>();
    const failed = custodyHarness({
      failExecutedReceipts: false,
      durableRows,
      seed: structuredClone(fixture.store.snapshot()),
      ...failures
    });
    const issued = issueHostCommandOn(failed.store, fixture);
    const payloadId = issued.receipt.metadata?.hostCommandPayloadId;
    expect(typeof payloadId).toBe("string");
    const unrelatedReceipt = failed.store.appendReceipt(createReceipt({
      id: randomUUID(),
      ...hostScope,
      toolName: "hub_unrelated_after_host_ticket_restart_failure",
      riskLevel: "read",
      status: "planned",
      input: { independent: true }
    }));

    await expect(failed.store.flush()).rejects.toThrow(error);

    expect(durableRows.get("encryption_key_records") ?? []).toHaveLength(1);
    expect((durableRows.get("encrypted_payloads") ?? []).filter((row) => row.id === payloadId)).toHaveLength(1);
    expect((durableRows.get("tool_call_receipts") ?? []).filter((row) => row.id === issued.receipt.id))
      .toHaveLength(receiptPersistedBeforeRestart ? 1 : 0);
    expect((durableRows.get("approval_requests") ?? []).filter((row) => row.id === issued.ticket.ticketId))
      .toHaveLength(0);
    expect((durableRows.get("tool_call_receipts") ?? []).filter((row) => row.id === unrelatedReceipt.id))
      .toHaveLength(1);

    const restartSeed = structuredClone(failed.store.snapshot());
    restartSeed.receipts = restartSeed.receipts.filter((receipt) =>
      receipt.id !== issued.receipt.id || receiptPersistedBeforeRestart
    );
    restartSeed.approvals = restartSeed.approvals.filter((approval) => approval.id !== issued.ticket.ticketId);
    const restarted = custodyHarness({
      failExecutedReceipts: false,
      durableRows,
      workspaceUuid: failed.workspaceUuid,
      projectUuid: failed.projectUuid,
      ownerUuid: failed.ownerUuid,
      seed: restartSeed
    });

    const recovered = issueHostCommandOn(restarted.store, fixture);
    expect(recovered).toMatchObject({
      ticket: { ticketId: issued.ticket.ticketId },
      receipt: { id: issued.receipt.id }
    });
    await expect(restarted.store.flush()).resolves.toMatchObject({ writtenTables: expect.any(Array) });

    const durableKeys = durableRows.get("encryption_key_records") ?? [];
    const durablePayloads = (durableRows.get("encrypted_payloads") ?? []).filter((row) =>
      row.resource_type === "host-command-ticket-v0"
    );
    const durableIssueReceipts = (durableRows.get("tool_call_receipts") ?? []).filter((row) =>
      row.tool_name === "hub_issue_host_execution_ticket"
    );
    const durableTicketApprovals = (durableRows.get("approval_requests") ?? []).filter((row) =>
      row.id === issued.ticket.ticketId
    );
    expect(durableKeys).toHaveLength(1);
    expect(durablePayloads).toHaveLength(1);
    expect(durablePayloads[0]?.id).toBe(payloadId);
    expect(durableIssueReceipts).toHaveLength(1);
    expect(durableIssueReceipts[0]).toMatchObject({
      id: issued.receipt.id,
      metadata: expect.objectContaining({ hostCommandPayloadId: payloadId })
    });
    expect(durableTicketApprovals).toHaveLength(1);
    expect(durableTicketApprovals[0]).toMatchObject({
      id: issued.ticket.ticketId,
      status: "pending",
      metadata: expect.objectContaining({
        hostExecutionTicket: expect.objectContaining({ payloadId, finalReceiptId: fixture.finalReceiptId })
      })
    });
    expect(showHostCommandExecutionTicket({
      store: restarted.store,
      scope: hostScope,
      ticketId: issued.ticket.ticketId,
      now: "2026-09-01T20:00:01.000Z"
    })).toMatchObject({ status: "pending", ticket: { ticketId: issued.ticket.ticketId } });

    const settledRetry = issueHostCommandOn(restarted.store, fixture);
    expect(settledRetry).toMatchObject({
      ticket: { ticketId: issued.ticket.ticketId },
      receipt: { id: issued.receipt.id }
    });
    await expect(restarted.store.flush()).resolves.toMatchObject({ writtenTables: expect.any(Array) });
    expect(durableRows.get("encryption_key_records") ?? []).toHaveLength(1);
    expect((durableRows.get("encrypted_payloads") ?? []).filter((row) => row.id === payloadId)).toHaveLength(1);
    expect((durableRows.get("tool_call_receipts") ?? []).filter((row) => row.id === issued.receipt.id)).toHaveLength(1);
    expect((durableRows.get("approval_requests") ?? []).filter((row) => row.id === issued.ticket.ticketId)).toHaveLength(1);
    expect((durableRows.get("tool_call_receipts") ?? []).filter((row) => row.id === unrelatedReceipt.id)).toHaveLength(1);

    const durableCountsBeforeChangedBinding = [...durableRows.entries()].map(([table, rows]) => [table, rows.length]);
    expect(() => issueHostCommandOn(restarted.store, fixture, { finalReceiptId: randomUUID() }))
      .toThrow(/issuance retry evidence is bound to a different invocation/u);
    await expect(restarted.store.flush()).resolves.toMatchObject({ writtenTables: [] });
    expect([...durableRows.entries()].map(([table, rows]) => [table, rows.length]))
      .toEqual(durableCountsBeforeChangedBinding);
  });

  it("rejects an expired restart-hydrated issuance prefix without enqueueing recovery writes", async () => {
    const fixture = hostCommandPrerequisites();
    const durableRows = new Map<string, Array<Record<string, unknown>>>();
    const failed = custodyHarness({
      failExecutedReceipts: false,
      failHostIssueReceiptInsert: true,
      durableRows,
      seed: structuredClone(fixture.store.snapshot())
    });
    const issued = issueHostCommandOn(failed.store, fixture);
    await expect(failed.store.flush()).rejects.toThrow(/simulated host issue receipt outage/u);
    const restartSeed = structuredClone(failed.store.snapshot());
    restartSeed.receipts = restartSeed.receipts.filter((receipt) => receipt.id !== issued.receipt.id);
    restartSeed.approvals = restartSeed.approvals.filter((approval) => approval.id !== issued.ticket.ticketId);
    const restarted = custodyHarness({
      failExecutedReceipts: false,
      durableRows,
      workspaceUuid: failed.workspaceUuid,
      projectUuid: failed.projectUuid,
      ownerUuid: failed.ownerUuid,
      seed: restartSeed
    });
    const durableCounts = [...durableRows.entries()].map(([table, rows]) => [table, rows.length]);

    expect(() => issueHostCommandOn(restarted.store, fixture, { now: "2026-09-01T20:02:00.000Z" }))
      .toThrow(/issuance retry evidence is bound to a different invocation \(lifetime\)/u);
    await expect(restarted.store.flush()).resolves.toMatchObject({ writtenTables: [] });
    expect([...durableRows.entries()].map(([table, rows]) => [table, rows.length])).toEqual(durableCounts);
  });

  it("rejects a persisted retry approval with foreign scope without enqueueing writes", async () => {
    const fixture = hostCommandPrerequisites();
    const durableRows = new Map<string, Array<Record<string, unknown>>>();
    const harness = custodyHarness({
      failExecutedReceipts: false,
      durableRows,
      seed: structuredClone(fixture.store.snapshot())
    });
    const issued = issueHostCommandOn(harness.store, fixture);
    await expect(harness.store.flush()).resolves.toMatchObject({ writtenTables: expect.any(Array) });
    const ticketApproval = harness.store.snapshot().approvals.find((approval) =>
      approval.id === issued.ticket.ticketId
    );
    if (!ticketApproval) throw new Error("ticket approval fixture is unavailable");
    ticketApproval.workspaceId = "ws_foreign";
    const durableCounts = [...durableRows.entries()].map(([table, rows]) => [table, rows.length]);

    expect(() => issueHostCommandOn(harness.store, fixture))
      .toThrow(/issuance retry evidence is bound to a different invocation \(approval\)/u);
    await expect(harness.store.flush()).resolves.toMatchObject({ writtenTables: [] });
    expect([...durableRows.entries()].map(([table, rows]) => [table, rows.length])).toEqual(durableCounts);
  });

  it.each([
    {
      prerequisite: "result key",
      failures: { failFirstKeyUpsert: true },
      disablePriorKey: true,
      error: /encryption_key_records upsert failed: simulated encryption key outage/u
    },
    {
      prerequisite: "result payload",
      failures: { failFirstPayloadUpsert: true },
      disablePriorKey: false,
      error: /encrypted_payloads upsert failed: simulated encrypted payload outage/u
    }
  ])("suppresses final receipt/consumption after $prerequisite failure, then same-store/restart repair exactly once", async ({
    failures,
    disablePriorKey,
    error
  }) => {
    const claimedFixture = await claimedHostCommandFixture();
    if (disablePriorKey) {
      for (const key of claimedFixture.seedBeforeFinal.keyRecords) key.status = "disabled";
    }
    const result = { durationMs: 7, exitCode: 0, stdout: "ok" };
    const finalizeInput = {
      scope: hostScope,
      ticketId: claimedFixture.claimed.claim.ticketId,
      claimSecret: claimedFixture.claimed.claim.claimSecret,
      inputHash: claimedFixture.claimed.claim.descriptorHash,
      result,
      now: "2026-09-01T20:00:02.000Z"
    };
    const failed = custodyHarness({
      failExecutedReceipts: false,
      ...failures,
      seed: structuredClone(claimedFixture.seedBeforeFinal)
    });
    const first = finalizeClaimedHostCommandExecution({ store: failed.store, ...finalizeInput });
    expect(first).toMatchObject({
      status: "finalized",
      receipt: { id: claimedFixture.claimed.claim.finalReceiptId, status: "executed" }
    });
    const unrelatedReceipt = failed.store.appendReceipt(createReceipt({
      id: randomUUID(),
      ...hostScope,
      toolName: "hub_unrelated_after_host_result_failure",
      riskLevel: "read",
      status: "planned",
      input: { independent: true }
    }));

    await expect(failed.store.flush()).rejects.toThrow(error);
    expect(failed.upserts.get("encrypted_payloads") ?? []).toHaveLength(0);
    expect((failed.inserts.get("tool_call_receipts") ?? []).map((row) => row.id))
      .toEqual([unrelatedReceipt.id]);
    expect(failed.rpcCalls.filter((call) => call.name === "consume_approval_once")).toHaveLength(0);

    const sameStoreRecovered = finalizeClaimedHostCommandExecution({ store: failed.store, ...finalizeInput });
    expect(sameStoreRecovered).toMatchObject({
      status: "idempotent",
      receipt: { id: claimedFixture.claimed.claim.finalReceiptId, status: "executed" }
    });
    await expect(failed.store.flush()).resolves.toMatchObject({ writtenTables: expect.any(Array) });
    const sameStorePayloadRows = failed.upserts.get("encrypted_payloads") ?? [];
    expect(sameStorePayloadRows.filter((row) =>
      row.resource_id === claimedFixture.claimed.claim.finalReceiptId
    )).toHaveLength(1);
    expect((failed.inserts.get("tool_call_receipts") ?? []).filter((row) =>
      row.id === claimedFixture.claimed.claim.finalReceiptId
    )).toHaveLength(1);
    expect(failed.rpcCalls.filter((call) =>
      call.name === "consume_approval_once"
      && call.params.p_approval_id === claimedFixture.claimed.claim.ticketId
    )).toHaveLength(1);

    const restarted = custodyHarness({
      failExecutedReceipts: false,
      seed: structuredClone(claimedFixture.seedBeforeFinal)
    });
    const recovered = finalizeClaimedHostCommandExecution({ store: restarted.store, ...finalizeInput });
    expect(recovered).toMatchObject({
      status: "finalized",
      receipt: { id: claimedFixture.claimed.claim.finalReceiptId, status: "executed" }
    });
    await expect(restarted.store.flush()).resolves.toMatchObject({ writtenTables: expect.any(Array) });

    const payloadRows = restarted.upserts.get("encrypted_payloads") ?? [];
    expect(payloadRows).toHaveLength(1);
    expect(payloadRows[0]).toMatchObject({
      workspace_id: restarted.workspaceUuid,
      project_id: restarted.projectUuid,
      resource_type: "host-command-result-v0",
      resource_id: claimedFixture.claimed.claim.finalReceiptId
    });
    const finalRows = (restarted.inserts.get("tool_call_receipts") ?? []).filter((row) =>
      row.id === claimedFixture.claimed.claim.finalReceiptId
    );
    expect(finalRows).toHaveLength(1);
    expect(finalRows[0]).toMatchObject({
      workspace_id: restarted.workspaceUuid,
      project_id: restarted.projectUuid,
      status: "executed",
      metadata: expect.objectContaining({
        ticketId: claimedFixture.claimed.claim.ticketId,
        descriptorHash: claimedFixture.claimed.claim.descriptorHash,
        hostCommandResultPayloadId: payloadRows[0]!.id
      })
    });
    const consumptionCalls = restarted.rpcCalls.filter((call) => call.name === "consume_approval_once");
    expect(consumptionCalls).toHaveLength(1);
    expect(consumptionCalls[0]?.params.p_receipt_id).toBe(claimedFixture.claimed.claim.finalReceiptId);

    expect(restarted.store.snapshot().encryptedPayloads.filter((payload) =>
      payload.resourceId === claimedFixture.claimed.claim.finalReceiptId
    )).toHaveLength(1);
  });
});

describe("key rotation keeps a pending host-command ticket usable", () => {
  const fakeKek = Buffer.alloc(32, 7).toString("base64");
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function claimOn(fixture: ReturnType<typeof hostCommandPrerequisites>, ticketId: string) {
    return claimHostCommandExecutionTicket({
      store: fixture.store,
      scope: hostScope,
      ticketId,
      invocationId: fixture.invocationId,
      approvalId: fixture.approval.id,
      hostId: hostDescriptor.hostId,
      inputHash: fixture.descriptorHash,
      descriptorHash: fixture.descriptorHash,
      argvHash: hostDescriptor.argvHash,
      executableSha256: hostDescriptor.executableSha256,
      boundFileHashes: [],
      credentialRefHashes: Object.entries(hostCredentialRefs).map(([slot, ref]) => sha256({ slot, ref })),
      timeoutMs: hostDescriptor.timeoutMs,
      now: "2026-09-01T20:00:01.000Z"
    });
  }

  it("claims a ticket issued before the rotation, also once the retired key fails closed", async () => {
    vi.stubEnv("SERAI_MASTER_KEK", "");
    vi.stubEnv("SERAI_ENCRYPTION_STRICT", "");
    const fixture = hostCommandPrerequisites();
    const issued = issueHostCommandOn(fixture.store, fixture);
    const payloadId = issued.receipt.metadata?.hostCommandPayloadId as string;
    vi.stubEnv("SERAI_MASTER_KEK", fakeKek);

    const rotation = rotateWorkspaceSecretsKeyOnStore(fixture.store, {
      workspaceId: hostScope.workspaceId,
      actorId: hostScope.actorId
    });

    const payload = fixture.store.snapshot().encryptedPayloads.find((item) => item.id === payloadId);
    expect(payload?.keyId).toBe(rotation.newKeyId);
    vi.stubEnv("SERAI_ENCRYPTION_STRICT", "1");
    const claimed = await claimOn(fixture, issued.ticket.ticketId);
    expect(claimed.status).toBe("claimed");
  });

  it("re-seals the durable ticket payload row in place on Supabase without deleting it", async () => {
    vi.stubEnv("SERAI_MASTER_KEK", "");
    vi.stubEnv("SERAI_ENCRYPTION_STRICT", "");
    const fixture = hostCommandPrerequisites();
    const harness = custodyHarness({ failExecutedReceipts: false, seed: structuredClone(fixture.store.snapshot()) });
    const issued = issueHostCommandOn(harness.store, fixture);
    const payloadId = issued.receipt.metadata?.hostCommandPayloadId as string;
    await harness.store.flush();
    const durableBefore = structuredClone(harness.durableRows.get("encrypted_payloads") ?? []);
    expect(durableBefore.map((row) => row.id)).toEqual([payloadId]);
    vi.stubEnv("SERAI_MASTER_KEK", fakeKek);

    const rotation = rotateWorkspaceSecretsKeyOnStore(harness.store, {
      workspaceId: hostScope.workspaceId,
      actorId: hostScope.actorId
    });
    await harness.store.flush();

    const durableAfter = harness.durableRows.get("encrypted_payloads") ?? [];
    expect(durableAfter).toHaveLength(1);
    expect(durableAfter[0]).toMatchObject({
      id: payloadId,
      key_id: rotation.newKeyId,
      expires_at: durableBefore[0]!.expires_at,
      content_hash: durableBefore[0]!.content_hash
    });
    expect(durableAfter[0]!.ciphertext).not.toBe(durableBefore[0]!.ciphertext);
    expect(harness.deletes.get("encrypted_payloads") ?? []).toEqual([]);
  });

  it("restores the durable ticket payload row under its id when the rotation receipt fails at flush", async () => {
    vi.stubEnv("SERAI_MASTER_KEK", "");
    vi.stubEnv("SERAI_ENCRYPTION_STRICT", "");
    const fixture = hostCommandPrerequisites();
    const issuing = custodyHarness({ failExecutedReceipts: false, seed: structuredClone(fixture.store.snapshot()) });
    const issued = issueHostCommandOn(issuing.store, fixture);
    const payloadId = issued.receipt.metadata?.hostCommandPayloadId as string;
    await issuing.store.flush();
    const durableBefore = structuredClone(issuing.durableRows.get("encrypted_payloads") ?? []);
    expect(durableBefore.map((row) => row.id)).toEqual([payloadId]);
    const keysBefore = structuredClone(issuing.durableRows.get("encryption_key_records") ?? []);
    // A second process over the same durable rows whose rotation receipt cannot be written.
    const rotating = custodyHarness({
      failExecutedReceipts: true,
      seed: structuredClone(issuing.store.snapshot()),
      durableRows: issuing.durableRows,
      workspaceUuid: issuing.workspaceUuid,
      projectUuid: issuing.projectUuid,
      ownerUuid: issuing.ownerUuid
    });
    vi.stubEnv("SERAI_MASTER_KEK", fakeKek);

    const rotation = rotateWorkspaceSecretsKeyOnStore(rotating.store, {
      workspaceId: hostScope.workspaceId,
      actorId: hostScope.actorId
    });
    await rotating.store.flush().catch(() => undefined);
    await rotating.store.flush().catch(() => undefined);

    // The re-seal reached the database before the receipt was refused, so this is a real revert.
    expect((rotating.upserts.get("encrypted_payloads") ?? []).map((row) => [row.id, row.key_id]))
      .toContainEqual([payloadId, rotation.newKeyId]);
    // The durable row is the original sealed payload again: same id, retired key, same bytes.
    expect(rotating.durableRows.get("encrypted_payloads") ?? []).toEqual(durableBefore);
    expect((rotating.durableRows.get("encryption_key_records") ?? []).map((row) => row.id).sort())
      .toEqual(keysBefore.map((row) => row.id).sort());
    expect((rotating.durableRows.get("encryption_key_records") ?? []).some((row) => row.id === rotation.newKeyId)).toBe(false);
    // The process that rotated agrees with the database, and never deleted the ticket's row.
    const local = rotating.store.snapshot().encryptedPayloads.find((item) => item.id === payloadId);
    expect(local?.keyId).toBe(durableBefore[0]!.key_id);
    expect(rotating.store.snapshot().keyRecords.some((key) => key.id === rotation.newKeyId)).toBe(false);
    expect(rotating.deletes.get("encrypted_payloads") ?? []).toEqual([]);
  });
});

describe("approval decision durable failure evidence", () => {
  it("refuses a failed atomic decision without inserting a standalone or void receipt", async () => {
    const harness = custodyHarness({ failExecutedReceipts: false });
    const approval = harness.store.snapshot().approvals.find(item => item.status === "pending")!;
    approval.id = randomUUID();
    // The demo approval's request lifetime ended on 2026-05-19; a lapsed pending approval can no
    // longer be granted (B-C3-LAPSED-APPROVAL-DECISION), and this test is about the durable write.
    approval.expiresAt = "2099-01-01T00:00:00.000Z";
    const result = harness.store.decideApproval({ workspaceId: approval.workspaceId, projectId: approval.projectId,
      actorId: approval.actorId, approvalId: approval.id, decision: "approved", ownerOverride: true });
    await expect(harness.store.flush()).rejects.toThrow(/atomic approval decision failed/i);
    const receipts = harness.inserts.get("tool_call_receipts") ?? [];
    expect(receipts.filter(row => row.id === result.receipt.id || row.status === "failed")).toEqual([]);
    expect(harness.rpcCalls.find(call => call.name === "append_approval_decision_atomic")).toBeDefined();
    expect(harness.rpcCalls.find(call => call.name === "approval_decide")).toBeUndefined();
  });
});
