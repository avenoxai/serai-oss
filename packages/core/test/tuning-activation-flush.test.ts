import { randomUUID } from "node:crypto";

import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import type { HubDataset } from "../src/types.js";
import { resourceVersionLineageKey, resourceVersionRowFromRpcArgs } from "./helpers/resource-version-rpc.js";

const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
const ACTOR_ID = "agent_codex";
const DECIDER_ID = "user_avenox";

interface WriteAttempt {
  kind: "insert" | "rpc" | "upsert";
  table: string;
  row?: Record<string, unknown>;
}

interface RecordingClientOptions {
  failActivationReceipt?: boolean;
  failActivationReceiptAttempts?: number;
  failResourceVersion?: boolean;
  failResourceVersionAttempts?: number;
  failSupersededOverrideAttempts?: number;
}

function recordingClient(options: RecordingClientOptions = {}) {
  const workspaceUuid = randomUUID();
  const projectUuid = randomUUID();
  const ownerUuid = randomUUID();
  const actorUuid = randomUUID();
  const writes: WriteAttempt[] = [];
  const resourceVersionRows: Array<Record<string, unknown>> = [];
  let remainingActivationReceiptFailures = options.failActivationReceipt
    ? Number.POSITIVE_INFINITY
    : options.failActivationReceiptAttempts ?? 0;
  let remainingResourceVersionFailures = options.failResourceVersion
    ? Number.POSITIVE_INFINITY
    : options.failResourceVersionAttempts ?? 0;
  let remainingSupersededOverrideFailures = options.failSupersededOverrideAttempts ?? 0;

  function builderFor(table: string) {
    let operation: "select" | "insert" | "upsert" = "select";
    let mutationRow: Record<string, unknown> | undefined;

    const terminal = () => {
      if (operation === "insert") {
        writes.push({ kind: "insert", table, row: mutationRow });
        if (
          remainingActivationReceiptFailures > 0
          && table === "tool_call_receipts"
          && mutationRow?.tool_name === "hub_activate_tuning_override"
        ) {
          remainingActivationReceiptFailures -= 1;
          return { data: null, error: { message: "activation receipt rejected" } };
        }
        return { data: mutationRow ?? null, error: null };
      }
      if (operation === "upsert") {
        writes.push({ kind: "upsert", table, row: mutationRow });
        if (remainingResourceVersionFailures > 0 && table === "resource_versions") {
          remainingResourceVersionFailures -= 1;
          return { data: null, error: { message: "bench workspace resource version actor scope rejected" } };
        }
        if (
          remainingSupersededOverrideFailures > 0
          && table === "workspace_tuning_overrides"
          && mutationRow?.status === "superseded"
        ) {
          remainingSupersededOverrideFailures -= 1;
          return { data: null, error: { message: "superseded override rejected" } };
        }
        return { data: mutationRow ?? null, error: null };
      }
      if (table === "workspaces") {
        return { data: { id: workspaceUuid, owner_id: ownerUuid, slug: "demo" }, error: null };
      }
      if (table === "projects") {
        return { data: { id: projectUuid, owner_id: ownerUuid, slug: "serai" }, error: null };
      }
      if (table === "agent_identities") {
        return { data: { id: actorUuid }, error: null };
      }
      return { data: null, error: null };
    };

    const base: Record<string, unknown> = {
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

  const client = {
    from: (table: string) => builderFor(table),
    rpc: (name: string, args: Record<string, unknown>) => {
      if (name !== "append_resource_version_atomic") {
        writes.push({ kind: "rpc", table: name });
        return Promise.resolve({ data: null, error: null });
      }
      writes.push({ kind: "rpc", table: "resource_versions" });
      if (remainingResourceVersionFailures > 0) {
        remainingResourceVersionFailures -= 1;
        return Promise.resolve({ data: null, error: { message: "bench workspace resource version actor scope rejected" } });
      }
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
  } as unknown as SupabaseClient;

  return { client, writes };
}

async function approvedProposalSeed(): Promise<{
  seed: HubDataset;
  overrideId: string;
  approvalId: string;
  proposalReceiptId: string;
}> {
  const store = new InMemoryHubStore(createDemoDataset());
  const proposed = await store.proposeWorkspaceTuningOverride({
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    surface: "codex",
    values: { "embedding.defaultBatchConcurrency": 3 },
    reason: "bench candidate"
  });
  store.decideApproval({
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    approvalId: proposed.approval.id,
    decision: "approved",
    decidedBy: DECIDER_ID,
    ownerOverride: true
  });
  return {
    seed: store.snapshot(),
    overrideId: proposed.override.id,
    approvalId: proposed.approval.id,
    proposalReceiptId: proposed.receipt.id
  };
}

async function approvedSupersedingProposalSeed(): Promise<{
  seed: HubDataset;
  overrideId: string;
  approvalId: string;
  supersededOverrideId: string;
}> {
  const store = new InMemoryHubStore(createDemoDataset());
  const first = await store.proposeWorkspaceTuningOverride({
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    surface: "codex",
    values: { "embedding.defaultBatchConcurrency": 2 },
    reason: "first bench candidate"
  });
  store.decideApproval({
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    approvalId: first.approval.id,
    decision: "approved",
    decidedBy: DECIDER_ID,
    ownerOverride: true
  });
  await store.activateWorkspaceTuningOverride({
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    revisionId: first.override.id,
    approvalId: first.approval.id
  });

  const second = await store.proposeWorkspaceTuningOverride({
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    surface: "codex",
    values: { "embedding.defaultBatchConcurrency": 3 },
    reason: "replacement bench candidate"
  });
  store.decideApproval({
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    approvalId: second.approval.id,
    decision: "approved",
    decidedBy: DECIDER_ID,
    ownerOverride: true
  });

  return {
    seed: store.snapshot(),
    overrideId: second.override.id,
    approvalId: second.approval.id,
    supersededOverrideId: first.override.id
  };
}

function makeStore(seed: HubDataset, options: RecordingClientOptions = {}) {
  const harness = recordingClient(options);
  const store = new SupabaseHubStore(seed, {
    url: "http://127.0.0.1:1",
    serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
    client: harness.client
  });
  return { store, writes: harness.writes };
}

async function activate(store: SupabaseHubStore, overrideId: string, approvalId: string) {
  return store.activateWorkspaceTuningOverride({
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    revisionId: overrideId,
    approvalId
  });
}

function activationWriteTables(writes: WriteAttempt[]): string[] {
  return writes
    .filter((write) => write.kind === "upsert" || write.kind === "rpc")
    .map((write) => write.table)
    .filter((table) => table === "resource_versions" || table === "workspace_tuning_overrides");
}

describe("Supabase tuning activation flush ordering", () => {
  it("fully lands with the resource version written before the referencing override", async () => {
    const proposal = await approvedProposalSeed();
    const { store, writes } = makeStore(proposal.seed);

    await activate(store, proposal.overrideId, proposal.approvalId);
    await expect(store.flush()).resolves.toMatchObject({ writtenTables: expect.any(Array) });

    expect(activationWriteTables(writes)).toEqual(["resource_versions", "workspace_tuning_overrides"]);
  });

  it("surfaces the first resource-version failure and skips the dependent override persist", async () => {
    const proposal = await approvedProposalSeed();
    const { store, writes } = makeStore(proposal.seed, { failResourceVersion: true });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await activate(store, proposal.overrideId, proposal.approvalId);
    await expect(store.flush()).rejects.toThrow(
      /append_resource_version_atomic rpc failed: bench workspace resource version actor scope rejected/
    );

    expect(activationWriteTables(writes)).toEqual(["resource_versions"]);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("skipped queued write (workspace tuning override"),
      expect.stringContaining("append_resource_version_atomic rpc failed")
    );
    warn.mockRestore();
  });

  it("retries a failed resource-version write on the same store before reporting the activation durable", async () => {
    const proposal = await approvedProposalSeed();
    const { store, writes } = makeStore(proposal.seed, { failResourceVersionAttempts: 1 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const first = await activate(store, proposal.overrideId, proposal.approvalId);
    await expect(store.flush()).rejects.toThrow(/append_resource_version_atomic rpc failed/);

    const retried = await activate(store, proposal.overrideId, proposal.approvalId);
    expect(retried.receipt.id).toBe(first.receipt.id);
    expect(retried.version.id).toBe(first.version.id);
    await expect(store.flush()).resolves.toMatchObject({ writtenTables: expect.any(Array) });

    expect(activationWriteTables(writes)).toEqual([
      "resource_versions",
      "resource_versions",
      "workspace_tuning_overrides"
    ]);
    warn.mockRestore();
  });

  it("transitively skips the version and override when an earlier activation receipt write fails", async () => {
    const proposal = await approvedProposalSeed();
    const { store, writes } = makeStore(proposal.seed, { failActivationReceipt: true });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await activate(store, proposal.overrideId, proposal.approvalId);
    await expect(store.flush()).rejects.toThrow(
      /tool_call_receipts insert failed: activation receipt rejected/
    );

    expect(activationWriteTables(writes)).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it("retries a failed activation receipt on the same store before writing dependent rows", async () => {
    const proposal = await approvedProposalSeed();
    const { store, writes } = makeStore(proposal.seed, { failActivationReceiptAttempts: 1 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const first = await activate(store, proposal.overrideId, proposal.approvalId);
    await expect(store.flush()).rejects.toThrow(/activation receipt rejected/);

    const retried = await activate(store, proposal.overrideId, proposal.approvalId);
    expect(retried.receipt.id).toBe(first.receipt.id);
    await expect(store.flush()).resolves.toMatchObject({ writtenTables: expect.any(Array) });

    expect(activationWriteTables(writes)).toEqual([
      "resource_versions",
      "workspace_tuning_overrides"
    ]);
    warn.mockRestore();
  });

  it("skips the new active row when superseding the old active row fails, then retries both states", async () => {
    const proposal = await approvedSupersedingProposalSeed();
    const { store, writes } = makeStore(proposal.seed, { failSupersededOverrideAttempts: 1 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await activate(store, proposal.overrideId, proposal.approvalId);
    await expect(store.flush()).rejects.toThrow(/superseded override rejected/);

    const firstOverrideWrites = writes.filter(
      (write) => write.table === "workspace_tuning_overrides"
    );
    expect(firstOverrideWrites.map((write) => write.row?.status)).toEqual(["superseded"]);
    expect(firstOverrideWrites[0]?.row?.id).toBe(proposal.supersededOverrideId);

    await activate(store, proposal.overrideId, proposal.approvalId);
    await expect(store.flush()).resolves.toMatchObject({ writtenTables: expect.any(Array) });

    const retriedOverrideWrites = writes.filter(
      (write) => write.table === "workspace_tuning_overrides"
    );
    expect(retriedOverrideWrites.map((write) => [write.row?.id, write.row?.status])).toEqual([
      [proposal.supersededOverrideId, "superseded"],
      [proposal.supersededOverrideId, "superseded"],
      [proposal.overrideId, "active"]
    ]);
    warn.mockRestore();
  });

  it("retries a proposed override with the same approval only when its activation receipt consumed it", async () => {
    const proposal = await approvedProposalSeed();
    const failedHarness = makeStore(proposal.seed, { failResourceVersion: true });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const firstActivation = await activate(failedHarness.store, proposal.overrideId, proposal.approvalId);
    await expect(failedHarness.store.flush()).rejects.toThrow(/append_resource_version_atomic rpc failed/);
    vi.restoreAllMocks();

    // Model the durable state after that flush: receipt + approval consume landed, while the
    // dependency-guarded override upsert did not, so a fresh hydration still sees "proposed".
    const retrySeed = failedHarness.store.snapshot();
    const durableOverride = retrySeed.workspaceTuningOverrides.find((item) => item.id === proposal.overrideId)!;
    durableOverride.status = "proposed";
    durableOverride.activatedAt = undefined;
    durableOverride.activationReceiptId = undefined;
    durableOverride.resourceVersionId = undefined;
    retrySeed.resourceVersions = retrySeed.resourceVersions.filter((item) => item.resourceId !== proposal.overrideId);

    const retryHarness = makeStore(retrySeed);
    const retried = await activate(retryHarness.store, proposal.overrideId, proposal.approvalId);
    await expect(retryHarness.store.flush()).resolves.toMatchObject({ writtenTables: expect.any(Array) });

    expect(retried.receipt.id).toBe(firstActivation.receipt.id);
    expect(activationWriteTables(retryHarness.writes)).toEqual(["resource_versions", "workspace_tuning_overrides"]);
  });

  it("still rejects an approval consumed by any other receipt", async () => {
    const proposal = await approvedProposalSeed();
    const approval = proposal.seed.approvals.find((item) => item.id === proposal.approvalId)!;
    const otherReceipt = proposal.seed.receipts.find((item) => item.id !== proposal.proposalReceiptId)!;
    approval.consumedAt = "2026-07-11T00:00:00.000Z";
    approval.consumedReceiptId = otherReceipt.id;

    const { store } = makeStore(proposal.seed);
    await expect(activate(store, proposal.overrideId, proposal.approvalId)).rejects.toThrow(
      `Approval ${proposal.approvalId} has already been consumed.`
    );
  });
});
