import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset as originalDataset } from "../src/fixtures.js";
import { approvalLifetimeState } from "../src/approvals.js";
import { createReceipt } from "../src/receipt.js";
import { InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import type { StoreEvent } from "../src/store/jsonl-events.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import type { HubDataset, ToolCallReceipt } from "../src/types.js";
import { resourceVersionLineageKey, resourceVersionRowFromRpcArgs } from "./helpers/resource-version-rpc.js";

const WORKSPACE_ID = "00000000-0000-4000-8000-000000000001";
const PROJECT_ID = "00000000-0000-4000-8000-000000000002";
const ACTOR_ID = "00000000-0000-4000-8000-000000000003";
const DECIDER_ID = "00000000-0000-4000-8000-000000000004";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-07-11T12:00:00.000Z"));
});
afterEach(() => vi.useRealTimers());

function createDemoDataset(): HubDataset {
  const aliases: Record<string, string> = {
    ws_demo: WORKSPACE_ID, proj_serai: PROJECT_ID, agent_codex: ACTOR_ID, user_avenox: DECIDER_ID
  };
  return JSON.parse(JSON.stringify(originalDataset()), (_key, value: unknown) =>
    typeof value === "string" ? aliases[value] ?? value : value) as HubDataset;
}

interface WriteAttempt {
  kind: "insert" | "rpc" | "upsert";
  table: string;
  row?: Record<string, unknown>;
}

function recordingClient(options: { failActivationReceiptAttempts?: number } = {}) {
  const workspaceUuid = WORKSPACE_ID;
  const projectUuid = PROJECT_ID;
  const ownerUuid = DECIDER_ID;
  const actorUuid = ACTOR_ID;
  const approvalRows = new Map<string, Record<string, unknown>>();
  const writes: WriteAttempt[] = [];
  const resourceVersionRows: Array<Record<string, unknown>> = [];
  const receiptRows = new Map<string, Record<string, unknown>>();
  let remainingActivationReceiptFailures = options.failActivationReceiptAttempts ?? 0;

  function builderFor(table: string) {
    let operation: "select" | "insert" | "upsert" = "select";
    let mutationRow: Record<string, unknown> | undefined;
    const filters = new Map<string, unknown>();
    const terminal = () => {
      if (operation !== "select") {
        writes.push({ kind: operation, table, row: mutationRow });
        if (table === "tool_call_receipts" && mutationRow) {
          if (remainingActivationReceiptFailures > 0 && mutationRow.tool_name === "hub_activate_tuning_override") {
            remainingActivationReceiptFailures -= 1;
            return { data: null, error: { message: "activation receipt rejected" } };
          }
          // Match the durable unique index's full ledger scope, independent of store hydration.
          const scopeColumns = ["workspace_id", "project_id", "actor_id", "session_id"];
          const duplicateKey = mutationRow.idempotency_key != null && [...receiptRows.values()].some((row) =>
            row.idempotency_key === mutationRow!.idempotency_key
            && scopeColumns.every((column) => row[column] === mutationRow![column])
          );
          if (receiptRows.has(String(mutationRow.id)) || duplicateKey) {
            return { data: null, error: { code: "23505", message: "duplicate receipt identity" } };
          }
          receiptRows.set(String(mutationRow.id), structuredClone(mutationRow));
        }
        return { data: mutationRow ?? null, error: null };
      }
      if (table === "tool_call_receipts") {
        const rows = [...receiptRows.values()].filter((row) =>
          [...filters].every(([column, value]) => row[column] === value)
        );
        return { data: rows.at(-1) ?? null, error: null };
      }
      if (table === "workspaces") return { data: { id: workspaceUuid, owner_id: ownerUuid, slug: "demo" }, error: null };
      if (table === "projects") return { data: { id: projectUuid, owner_id: ownerUuid, slug: "serai" }, error: null };
      if (table === "agent_identities") return { data: { id: actorUuid }, error: null };
      return { data: null, error: null };
    };
    const base: Record<string, unknown> = {
      eq: (column: string, value: unknown) => { filters.set(column, value); return proxy; },
      is: (column: string, value: unknown) => { filters.set(column, value); return proxy; },
      insert: (row: Record<string, unknown>) => {
        operation = "insert";
        mutationRow = row;
        return proxy;
      },
      upsert: (row: Record<string, unknown>) => {
        operation = "upsert";
        mutationRow = row;
        return proxy;
      },
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
        Promise.resolve(terminal()).then(onFulfilled, onRejected)
    };
    const proxy = new Proxy(base, {
      get(target, property, receiver) {
        if (property in target) return Reflect.get(target, property, receiver);
        return () => proxy;
      }
    });
    return proxy;
  }

  return {
    client: {
      from: (table: string) => builderFor(table),
      rpc: (name: string, args: Record<string, unknown>) => {
        if (name === "approval_request_create") {
          const row = { ...args.p_request as Record<string, unknown> };
          const existing = approvalRows.get(String(row.id));
          approvalRows.set(String(row.id), existing ?? row);
          writes.push({ kind: "rpc", table: name, row });
          return Promise.resolve({ data: existing ?? row, error: null });
        }
        if (name === "append_approval_decision_atomic") {
          const row = approvalRows.get(String(args.p_approval_id));
          if (row) Object.assign(row, {
            status: args.p_decision, decided_by: ownerUuid,
            decided_at: new Date().toISOString(), decision_receipt_id: args.p_id, decision_reason: args.p_reason
          });
          writes.push({ kind: "rpc", table: name });
          const receipt = Object.fromEntries(Object.entries(args).filter(([key]) => key.startsWith("p_")).map(([key, value]) => [key.slice(2), value]));
          const fields: Record<string, string> = { ...args.p_receipt_hash_fields as Record<string, string>, sequence: "1" };
          delete fields.receiptHash; delete fields.previousReceiptHash;
          receipt.sequence = 1; receipt.previous_receipt_hash = null;
          receipt.receipt_hash = createHash("sha256").update("{" + Object.keys(fields).sort().map(key => JSON.stringify(key) + ":" + fields[key]).join(",") + "}").digest("hex");
          return Promise.resolve({ data: { approval: row ?? null, receipt }, error: null });
        }
        if (name !== "append_resource_version_atomic") {
          writes.push({ kind: "rpc", table: name });
          return Promise.resolve({ data: null, error: null });
        }
        writes.push({ kind: "rpc", table: "resource_versions" });
        const lineage = resourceVersionLineageKey(args);
        const previous = [...resourceVersionRows].reverse().find((row) => resourceVersionLineageKey({
          p_workspace_id: row.workspace_id,
          p_resource_kind: row.resource_kind,
          p_resource_id: row.resource_id
        }) === lineage);
        const row = resourceVersionRowFromRpcArgs(args, previous);
        resourceVersionRows.push(row);
        return Promise.resolve({ data: row, error: null });
      }
    } as unknown as SupabaseClient,
    writes,
    receiptRows
  };
}

async function proposeApproved(store: InMemoryHubStore | SupabaseHubStore, concurrency: number) {
  const proposal = await store.proposeWorkspaceTuningOverride({
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    surface: "codex",
    values: { "embedding.defaultBatchConcurrency": concurrency },
    reason: `candidate ${concurrency}`
  });
  store.decideApproval({
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    approvalId: proposal.approval.id,
    decision: "approved",
    decidedBy: DECIDER_ID,
    ownerOverride: true
  });
  return proposal;
}

async function activationRecoverySeed(evidence: "receipt" | "reservation") {
  const store = new InMemoryHubStore(createDemoDataset());
  const first = await proposeApproved(store, 3);
  await activate(store, first.override.id, first.approval.id);
  const second = await proposeApproved(store, 4);
  const attempted = await activate(store, second.override.id, second.approval.id);
  const seed = store.snapshot();

  const oldOverride = seed.workspaceTuningOverrides.find((item) => item.id === first.override.id)!;
  oldOverride.status = "active";
  oldOverride.supersededAt = undefined;
  oldOverride.supersededById = undefined;
  const newOverride = seed.workspaceTuningOverrides.find((item) => item.id === second.override.id)!;
  newOverride.status = "proposed";
  newOverride.activatedAt = undefined;
  newOverride.activationReceiptId = undefined;
  newOverride.resourceVersionId = undefined;
  seed.resourceVersions = seed.resourceVersions.filter((item) => item.resourceId !== second.override.id);

  const approval = seed.approvals.find((item) => item.id === second.approval.id)!;
  if (evidence === "reservation") {
    approval.consumedReceiptId = undefined;
    approval.consumptionReservationId = attempted.receipt.id;
  }
  return { seed, first, second, attempted };
}

function makeStore(
  kind: "memory" | "supabase",
  seed: HubDataset,
  failure?: "refuse" | "expire" | "throw",
  harness = recordingClient()
) {
  const consumptionError = new Error("simulated approval consumption failure");
  class MemoryStore extends InMemoryHubStore {
    override consumeApproval(...args: Parameters<InMemoryHubStore["consumeApproval"]>) {
      if (failure === "throw") throw consumptionError;
      return failure === "refuse" ? undefined : super.consumeApproval(...args);
    }

    override appendReceipt(receipt: ToolCallReceipt) {
      const appended = super.appendReceipt(receipt);
      if (failure === "expire" && receipt.toolName === "hub_activate_tuning_override" && receipt.status === "executed") {
        vi.setSystemTime(new Date("2026-07-11T12:01:00.001Z"));
      }
      return appended;
    }
  }
  class SupabaseStore extends SupabaseHubStore {
    override consumeApproval(...args: Parameters<SupabaseHubStore["consumeApproval"]>) {
      if (failure === "throw") throw consumptionError;
      return failure === "refuse" ? undefined : super.consumeApproval(...args);
    }

    override appendReceipt(receipt: ToolCallReceipt) {
      const appended = super.appendReceipt(receipt);
      if (failure === "expire" && receipt.toolName === "hub_activate_tuning_override" && receipt.status === "executed") {
        vi.setSystemTime(new Date("2026-07-11T12:01:00.001Z"));
      }
      return appended;
    }
  }
  if (kind === "memory") return { store: new MemoryStore(seed), writes: [] as WriteAttempt[], consumptionError };
  return {
    store: new SupabaseStore(seed, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-"),
      client: harness.client
    }),
    writes: harness.writes,
    consumptionError
  };
}

function activate(store: InMemoryHubStore | SupabaseHubStore, revisionId: string, approvalId: string) {
  return store.activateWorkspaceTuningOverride({
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    revisionId,
    approvalId
  });
}

async function flush(store: InMemoryHubStore | SupabaseHubStore) {
  if (store instanceof SupabaseHubStore) await store.flush();
}

describe.each(["memory", "supabase"] as const)("%s tuning activation recovery", (kind) => {
  it("refuses a grant that lapses during the success receipt append", async () => {
    const seed = new InMemoryHubStore(createDemoDataset());
    const proposal = await proposeApproved(seed, 3);
    proposal.approval.requestedAt = "2026-07-11T11:55:00.000Z";
    proposal.approval.decidedAt = "2026-07-11T11:56:00.000Z";
    proposal.approval.expiresAt = "2026-07-11T13:00:00.000Z";
    proposal.approval.metadata = { ...proposal.approval.metadata, lifetime: { kind: "gate", grantTtlMinutes: 5 } };
    const { store, writes } = makeStore(kind, seed.snapshot(), "expire");
    const before = structuredClone(store.snapshot());
    await expect(activate(store, proposal.override.id, proposal.approval.id)).rejects.toThrow(
      new RegExp("^Approval " + proposal.approval.id + " could not be consumed\\.$")
    );
    const after = store.snapshot();
    expect(after.approvals).toEqual(before.approvals);
    expect(after.workspaceTuningOverrides).toEqual(before.workspaceTuningOverrides);
    expect(after.resourceVersions).toEqual(before.resourceVersions);
    const attempts = after.receipts.filter((row) => row.approvalId === proposal.approval.id
      && row.toolName === "hub_activate_tuning_override");
    expect(attempts.map((row) => row.status)).toEqual(["executed", "failed"]);
    expect(attempts[1]!.metadata).toMatchObject({ voids: attempts[0]!.id, finalizationStage: "approval_consume_refused" });
    await flush(store);
    if (kind === "supabase") {
      expect(writes).toContainEqual(expect.objectContaining({
        table: "tool_call_receipts",
        row: expect.objectContaining({ status: "failed", metadata: expect.objectContaining({ voids: attempts[0]!.id }) })
      }));
    }
  });

  it.each([undefined, "2026-07-11T13:00:00.000Z"])("reports the grant deadline when its wait deadline is %s", async (expiresAt) => {
    const seed = new InMemoryHubStore(createDemoDataset());
    const proposal = await proposeApproved(seed, 3);
    proposal.approval.decidedAt = "2026-07-11T11:55:00.000Z";
    proposal.approval.expiresAt = expiresAt;
    proposal.approval.metadata = { ...proposal.approval.metadata, lifetime: { kind: "gate", grantTtlMinutes: 5 } };
    const { store } = makeStore(kind, seed.snapshot());
    const before = structuredClone(store.snapshot());
    await expect(activate(store, proposal.override.id, proposal.approval.id)).rejects.toThrow(
      new RegExp("^Approval " + proposal.approval.id + " expired at 2026-07-11T12:00:00\\.000Z; request a new tuning override approval\\.$")
    );
    expect(store.snapshot()).toEqual(before);
  });

  it("voids a thrown consumption failure and preserves the original error", async () => {
    const seed = new InMemoryHubStore(createDemoDataset());
    const proposal = await proposeApproved(seed, 3);
    const { store, writes, consumptionError } = makeStore(kind, seed.snapshot(), "throw");
    const before = structuredClone(store.snapshot());
    await expect(activate(store, proposal.override.id, proposal.approval.id)).rejects.toBe(consumptionError);
    expect(consumptionError.message).toMatch(/^simulated approval consumption failure$/);
    const after = store.snapshot();
    expect(after.approvals).toEqual(before.approvals);
    expect(after.workspaceTuningOverrides).toEqual(before.workspaceTuningOverrides);
    expect(after.resourceVersions).toEqual(before.resourceVersions);
    const attempts = after.receipts.filter((row) => row.approvalId === proposal.approval.id
      && row.toolName === "hub_activate_tuning_override");
    expect(attempts.map((row) => row.status)).toEqual(["executed", "failed"]);
    expect(attempts[1]!.metadata).toMatchObject({
      voids: attempts[0]!.id, voidReason: "approval-consume-refused", finalizationStage: "approval_consume_refused"
    });
    await flush(store);
    if (kind === "supabase") {
      expect(writes).toContainEqual(expect.objectContaining({
        table: "tool_call_receipts",
        row: expect.objectContaining({
          status: "failed", metadata: expect.objectContaining({ voids: attempts[0]!.id })
        })
      }));
    }
  });

  it("reports an invalid grant deadline without an expiry timestamp", async () => {
    const seed = new InMemoryHubStore(createDemoDataset());
    const proposal = await proposeApproved(seed, 3);
    proposal.approval.decidedAt = "not-a-date";
    proposal.approval.expiresAt = undefined;
    proposal.approval.metadata = { ...proposal.approval.metadata, lifetime: { kind: "gate", grantTtlMinutes: 5 } };
    const { store } = makeStore(kind, seed.snapshot());
    const before = structuredClone(store.snapshot());
    await expect(activate(store, proposal.override.id, proposal.approval.id)).rejects.toThrow(
      new RegExp("^Approval " + proposal.approval.id + " expired at an invalid deadline; request a new tuning override approval\\.$")
    );
    expect(store.snapshot()).toEqual(before);
  });
  it("rechecks expiry immediately before minting the success receipt", async () => {
    const seed = new InMemoryHubStore(createDemoDataset());
    const proposal = await proposeApproved(seed, 3);
    proposal.approval.expiresAt = "2026-07-11T12:01:00.000Z";
    const { store } = makeStore(kind, seed.snapshot());
    const before = structuredClone(store.snapshot());
    const values = store.snapshot().workspaceTuningOverrides.find((row) => row.id === proposal.override.id)!.values;
    Object.defineProperty(values, "embedding.defaultBatchConcurrency", {
      configurable: true, enumerable: true,
      get: () => {
        vi.setSystemTime(new Date("2026-07-11T12:01:00.001Z"));
        return 3;
      }
    });
    await expect(activate(store, proposal.override.id, proposal.approval.id)).rejects.toThrow(
      new RegExp("^Approval " + proposal.approval.id
        + " expired at 2026-07-11T12:01:00\\.000Z; request a new tuning override approval\\.$")
    );
    expect(store.snapshot()).toEqual(before);
  });

  it.each(["refuse", "expire"] as const)("voids the success receipt when consumption fails (%s)", async (failure) => {
    const seed = new InMemoryHubStore(createDemoDataset());
    const proposal = await proposeApproved(seed, 3);
    proposal.approval.expiresAt = "2026-07-11T12:01:00.000Z";
    const { store } = makeStore(kind, seed.snapshot(), failure);
    const before = structuredClone(store.snapshot());
    await expect(activate(store, proposal.override.id, proposal.approval.id)).rejects.toThrow(
      new RegExp("^Approval " + proposal.approval.id + " could not be consumed\\.$")
    );
    const after = store.snapshot();
    expect(after.approvals).toEqual(before.approvals);
    expect(after.workspaceTuningOverrides).toEqual(before.workspaceTuningOverrides);
    expect(after.resourceVersions).toEqual(before.resourceVersions);
    const attempts = after.receipts.filter((row) =>
      row.toolName === "hub_activate_tuning_override" && row.approvalId === proposal.approval.id
    );
    expect(attempts.map((row) => row.status)).toEqual(["executed", "failed"]);
    expect(attempts[1]!.metadata).toMatchObject({
      proposalReceiptId: proposal.override.proposalReceiptId,
      voids: attempts[0]!.id,
      voidReason: "approval-consume-refused",
      finalizationStage: "approval_consume_refused"
    });
    if (failure === "refuse") {
      const { store: retry } = makeStore(kind, after);
      const recovered = await activate(retry, proposal.override.id, proposal.approval.id);
      expect(recovered.receipt.id).not.toBe(attempts[0]!.id);
      expect(retry.snapshot().approvals.find((row) => row.id === proposal.approval.id)?.consumedReceiptId)
        .toBe(recovered.receipt.id);
    }
  });

  it("refuses to recover a consumed activation whose success receipt was voided", async () => {
    const recovery = await activationRecoverySeed("receipt");
    const audit = new InMemoryHubStore(recovery.seed);
    audit.appendReceipt(createReceipt({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      toolName: "hub_activate_tuning_override",
      riskLevel: "write",
      status: "failed",
      approvalId: recovery.second.approval.id,
      input: { revisionId: recovery.second.override.id },
      metadata: {
        voids: recovery.attempted.receipt.id,
        voidReason: "approval-consume-refused",
        finalizationStage: "approval_consume_refused"
      }
    }));
    const { store } = makeStore(kind, audit.snapshot());
    const before = structuredClone(store.snapshot());
    await expect(activate(store, recovery.second.override.id, recovery.second.approval.id)).rejects.toThrow(
      new RegExp("^Approval " + recovery.second.approval.id + " has already been consumed\\.$")
    );
    expect(store.snapshot()).toEqual(before);
  });

  it.each((["receipt", "reservation"] as const).flatMap((evidence) =>
    ([false, true] as const).map((grant) => ({ evidence, grant }))
  ))("recovers after expiry using the original activation $evidence (grant=$grant)", async ({ evidence, grant }) => {
    const recovery = await activationRecoverySeed(evidence);
    const approval = recovery.seed.approvals.find((row) => row.id === recovery.second.approval.id)!;
    approval.expiresAt = grant ? "2026-07-11T13:00:00.000Z" : "2026-07-11T12:01:00.000Z";
    if (grant) {
      approval.requestedAt = "2026-07-11T11:55:00.000Z";
      approval.decidedAt = "2026-07-11T11:56:00.000Z";
      approval.metadata = { ...approval.metadata, lifetime: { kind: "gate", grantTtlMinutes: 5 } };
    }
    vi.setSystemTime(new Date("2026-07-11T12:01:00.001Z"));
    const { store } = makeStore(kind, recovery.seed);
    expect(approvalLifetimeState(approval, Date.now())).toMatchObject({
      kind: grant ? "grant" : "wait", deadline: "2026-07-11T12:01:00.000Z", expired: true
    });
    const resumed = await activate(store, recovery.second.override.id, recovery.second.approval.id);
    await flush(store);
    expect(resumed.receipt.id).toBe(recovery.attempted.receipt.id);
    expect(resumed.override.status).toBe("active");
    expect(store.snapshot().approvals.find((row) => row.id === recovery.second.approval.id)?.consumedAt)
      .toBe(recovery.second.approval.consumedAt);
  });

  it.each([false, true])("repeats activation after expiry without duplicating receipts or versions (grant=%s)", async (grant) => {
    const seed = new InMemoryHubStore(createDemoDataset());
    const proposal = await proposeApproved(seed, 3);
    proposal.approval.expiresAt = grant ? "2026-07-11T13:00:00.000Z" : "2026-07-11T12:01:00.000Z";
    if (grant) {
      proposal.approval.requestedAt = "2026-07-11T11:55:00.000Z";
      proposal.approval.decidedAt = "2026-07-11T11:56:00.000Z";
      proposal.approval.metadata = { ...proposal.approval.metadata, lifetime: { kind: "gate", grantTtlMinutes: 5 } };
    }
    const { store } = makeStore(kind, seed.snapshot());
    const first = await activate(store, proposal.override.id, proposal.approval.id);
    await flush(store);
    const before = structuredClone(store.snapshot());
    vi.setSystemTime(new Date("2026-07-11T12:01:00.001Z"));
    expect(approvalLifetimeState(proposal.approval, Date.now())).toMatchObject({
      kind: grant ? "grant" : "wait", deadline: "2026-07-11T12:01:00.000Z", expired: true
    });
    const repeated = await activate(store, proposal.override.id, proposal.approval.id);
    await flush(store);
    expect(repeated.receipt.id).toBe(first.receipt.id);
    expect(repeated.version.id).toBe(first.version.id);
    expect(store.snapshot()).toEqual(before);
  });

  it.each([
    { label: "expired", expiresAt: "2026-07-11T12:00:00.000Z", grant: false },
    { label: "malformed", expiresAt: "not-a-date", grant: false },
    { label: "expired gate grant", expiresAt: "2026-07-11T13:00:00.000Z", grant: true }
  ])("refuses fresh consumption with an $label approval before recording success", async ({ expiresAt, grant }) => {
    const seed = new InMemoryHubStore(createDemoDataset());
    const proposal = await proposeApproved(seed, 3);
    proposal.approval.expiresAt = expiresAt;
    if (grant) {
      proposal.approval.requestedAt = "2026-07-11T11:54:00.000Z";
      proposal.approval.decidedAt = "2026-07-11T11:55:00.000Z";
      proposal.approval.metadata = { ...proposal.approval.metadata, lifetime: { kind: "gate", grantTtlMinutes: 5 } };
    }
    const { store } = makeStore(kind, seed.snapshot());
    const before = structuredClone(store.snapshot());
    await expect(activate(store, proposal.override.id, proposal.approval.id)).rejects.toThrow(
      new RegExp("^Approval " + proposal.approval.id + " expired at " + (grant ? "2026-07-11T12:00:00.000Z" : expiresAt).replaceAll(".", "\\.")
        + "; request a new tuning override approval\\.$")
    );
    expect(store.snapshot()).toEqual(before);
  });

  it.each(["receipt", "reservation"] as const)(
    "resumes a proposed override after its approval was consumed by the activation %s",
    async (evidence) => {
      const recovery = await activationRecoverySeed(evidence);
      const { store } = makeStore(kind, recovery.seed);

      const resumed = await activate(store, recovery.second.override.id, recovery.second.approval.id);
      await flush(store);

      expect(resumed.receipt.id).toBe(recovery.attempted.receipt.id);
      expect(resumed.override).toMatchObject({ id: recovery.second.override.id, status: "active" });
      expect(resumed.superseded).toEqual([
        expect.objectContaining({
          id: recovery.first.override.id,
          status: "superseded",
          supersededById: recovery.second.override.id
        })
      ]);
      expect(store.snapshot().approvals.find((item) => item.id === recovery.second.approval.id)).toMatchObject({
        consumedReceiptId: recovery.attempted.receipt.id
      });
    }
  );

  it("rejects an approval consumed by a different action with the existing exact message", async () => {
    const seedStore = new InMemoryHubStore(createDemoDataset());
    const proposal = await proposeApproved(seedStore, 3);
    const seed = seedStore.snapshot();
    const foreignReceipt = seed.receipts.find((item) => item.id !== proposal.receipt.id)!;
    const approval = seed.approvals.find((item) => item.id === proposal.approval.id)!;
    approval.consumedAt = "2026-07-11T00:00:00.000Z";
    approval.consumedReceiptId = foreignReceipt.id;
    const { store } = makeStore(kind, seed);

    await expect(activate(store, proposal.override.id, proposal.approval.id)).rejects.toThrow(
      new RegExp(`^Approval ${proposal.approval.id} has already been consumed\\.$`)
    );
  });

  it("returns the original activation result when activated twice", async () => {
    const seedStore = new InMemoryHubStore(createDemoDataset());
    const proposal = await proposeApproved(seedStore, 3);
    const { store } = makeStore(kind, seedStore.snapshot());

    const first = await activate(store, proposal.override.id, proposal.approval.id);
    await flush(store);
    const second = await activate(store, proposal.override.id, proposal.approval.id);
    await flush(store);

    expect(second.receipt.id).toBe(first.receipt.id);
    expect(second.version.id).toBe(first.version.id);
    expect(second.override).toMatchObject({ status: "active", activationReceiptId: first.receipt.id });
  });
});

describe("Supabase tuning activation durable attempt identity", () => {
  it.each([false, true])("does not reuse a voided activation key omitted from a fresh receipt window (omitVoid=%s)", async (omitVoid) => {
    const seed = new InMemoryHubStore(createDemoDataset());
    const proposal = await proposeApproved(seed, 3);
    const harness = recordingClient();
    const { store } = makeStore("supabase", seed.snapshot(), "refuse", harness);

    await expect(activate(store, proposal.override.id, proposal.approval.id)).rejects.toThrow(
      new RegExp("^Approval " + proposal.approval.id + " could not be consumed\\.$")
    );
    await flush(store);
    const afterFailure = store.snapshot();
    const failedAttemptReceipts = afterFailure.receipts.filter((row) =>
      row.toolName === "hub_activate_tuning_override" && row.approvalId === proposal.approval.id
    );
    expect(failedAttemptReceipts.map((row) => row.status)).toEqual(["executed", "failed"]);
    const failedReceipt = failedAttemptReceipts[0]!;
    const durableAttempt = structuredClone(harness.receiptRows.get(failedReceipt.id)!);
    const durableVoid = structuredClone(harness.receiptRows.get(failedAttemptReceipts[1]!.id)!);
    expect(durableAttempt).toMatchObject({ status: "executed", idempotency_key: failedReceipt.idempotencyKey });
    expect(durableVoid).toMatchObject({ status: "failed", metadata: { voids: failedReceipt.id } });

    // Only the hydration window loses rows: both the attempt and its void remain durable.
    const freshSeed = structuredClone(afterFailure);
    const omittedIds = new Set((omitVoid ? failedAttemptReceipts : [failedReceipt]).map((row) => row.id));
    freshSeed.receipts = freshSeed.receipts.filter((row) => !omittedIds.has(row.id));
    const { store: freshStore } = makeStore("supabase", freshSeed, undefined, harness);
    const retried = await activate(freshStore, proposal.override.id, proposal.approval.id);
    await flush(freshStore);

    expect(retried.receipt.id).not.toBe(failedReceipt.id);
    expect(retried.receipt.idempotencyKey).not.toBe(failedReceipt.idempotencyKey);
    expect(harness.receiptRows.size).toBe(3);
    expect(harness.receiptRows.get(failedReceipt.id)).toEqual(durableAttempt);
    expect(harness.receiptRows.get(failedAttemptReceipts[1]!.id)).toEqual(durableVoid);
    expect(harness.receiptRows.get(retried.receipt.id)).toMatchObject({
      status: "executed", idempotency_key: retried.receipt.idempotencyKey,
      metadata: { activationAttemptId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i) }
    });
    expect(freshStore.snapshot().approvals.find((row) => row.id === proposal.approval.id)?.consumedReceiptId)
      .toBe(retried.receipt.id);

    const beforeReplay = structuredClone(freshStore.snapshot());
    const repeated = await activate(freshStore, proposal.override.id, proposal.approval.id);
    await flush(freshStore);
    expect(repeated.receipt).toEqual(retried.receipt);
    expect(repeated.version.id).toBe(retried.version.id);
    expect(freshStore.snapshot()).toEqual(beforeReplay);
    expect(harness.receiptRows.size).toBe(3);
  });

  it("reuses the same attempt identity after an activation receipt flush failure", async () => {
    const seed = new InMemoryHubStore(createDemoDataset());
    const proposal = await proposeApproved(seed, 3);
    const harness = recordingClient({ failActivationReceiptAttempts: 1 });
    const { store } = makeStore("supabase", seed.snapshot(), undefined, harness);
    const first = await activate(store, proposal.override.id, proposal.approval.id);
    const originalReceipt = structuredClone(first.receipt);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await expect(flush(store)).rejects.toThrow(/activation receipt rejected/);
      expect(harness.receiptRows.size).toBe(0);
      const retried = await activate(store, proposal.override.id, proposal.approval.id);
      expect(retried.receipt).toEqual(originalReceipt);
      await flush(store);
      expect(harness.receiptRows.size).toBe(1);
      expect(harness.receiptRows.get(retried.receipt.id)).toMatchObject({
        idempotency_key: originalReceipt.idempotencyKey,
        metadata: originalReceipt.metadata
      });
      const attemptWrites = harness.writes.filter((write) => write.kind === "insert" && write.table === "tool_call_receipts");
      expect(attemptWrites).toHaveLength(2);
      expect(attemptWrites.map((write) => write.row?.idempotency_key))
        .toEqual([originalReceipt.idempotencyKey, originalReceipt.idempotencyKey]);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("JSONL tuning activation consumption failures", () => {
  it("durably voids success when approval_consumed journal append throws", async () => {
    class ConsumptionJournalFailureStore extends JsonlHubStore {
      readonly consumptionError = new Error("simulated approval_consumed journal failure");
      protected override journal(event: StoreEvent): void {
        if (event.type === "approval_consumed") throw this.consumptionError;
        super.journal(event);
      }
    }
    const directory = mkdtempSync(join(tmpdir(), "tuning-consume-journal-"));
    const journalPath = join(directory, "store.jsonl");
    try {
      const store = new ConsumptionJournalFailureStore(createDemoDataset(), journalPath);
      const proposal = await proposeApproved(store, 3);
      const before = structuredClone(store.snapshot());
      await expect(activate(store, proposal.override.id, proposal.approval.id)).rejects.toBe(store.consumptionError);
      expect(store.consumptionError.message).toMatch(/^simulated approval_consumed journal failure$/);
      const reopened = new JsonlHubStore(createDemoDataset(), journalPath);
      const after = reopened.snapshot();
      const approval = after.approvals.find((row) => row.id === proposal.approval.id);
      expect(approval?.status).toBe("approved");
      expect(approval?.consumedAt).toBeUndefined();
      expect(approval?.consumedReceiptId).toBeUndefined();
      expect(after.workspaceTuningOverrides).toEqual(before.workspaceTuningOverrides);
      expect(after.resourceVersions).toEqual(before.resourceVersions);
      const attempts = after.receipts.filter((row) => row.approvalId === proposal.approval.id
        && row.toolName === "hub_activate_tuning_override");
      expect(attempts.map((row) => row.status)).toEqual(["executed", "failed"]);
      expect(attempts[1]!.metadata).toMatchObject({
        voids: attempts[0]!.id, voidReason: "approval-consume-refused", finalizationStage: "approval_consume_refused"
      });
      const retried = await activate(reopened, proposal.override.id, proposal.approval.id);
      expect(retried.receipt.id).not.toBe(attempts[0]!.id);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("Supabase tuning activation write order", () => {
  it("persists the proposed row before superseding the old active row, then activates it", async () => {
    const seedStore = new InMemoryHubStore(createDemoDataset());
    const first = await proposeApproved(seedStore, 3);
    await activate(seedStore, first.override.id, first.approval.id);
    const harness = recordingClient();
    const store = new SupabaseHubStore(seedStore.snapshot(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-"),
      client: harness.client
    });
    const second = await proposeApproved(store, 4);

    await activate(store, second.override.id, second.approval.id);
    await store.flush();

    const overrideWrites = harness.writes
      .filter((write) => write.kind === "upsert" && write.table === "workspace_tuning_overrides")
      .map((write) => write.row);
    expect(overrideWrites).toEqual([
      expect.objectContaining({ id: expect.any(String), status: "proposed" }),
      expect.objectContaining({ status: "superseded", superseded_by_id: expect.any(String) }),
      expect.objectContaining({ status: "active" })
    ]);
  });
});
