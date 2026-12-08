import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createReceipt } from "../src/receipt.js";
import {
  appendOutboxRecord,
  createEmptyDataset,
  drainOutbox,
  InMemoryHubStore,
  readSyncState
} from "../src/store.js";
import type { HubDataset } from "../src/types.js";

// DO-3082: what the outbox drain does with a record queued for workspace A when the replay target
// is bound to workspace B. The drain does not consult the target's hydrated workspace set, and it
// must not: the Supabase store hydrates exactly one workspace per refresh while one sync daemon
// drains every scope's outbox into that single store, and local records may carry seed aliases the
// target resolves on write. What the drain does guarantee is that a replayed record keeps the
// workspace it was queued under: replay never re-scopes a record into the target's tenant.

const CREATED_AT = "2026-10-07T00:00:00.000Z";

function receiptFor(workspaceId: string, toolName: string) {
  return createReceipt({
    workspaceId,
    actorId: "actor_a",
    toolName,
    riskLevel: "read",
    status: "executed",
    input: {}
  });
}

function datasetBoundTo(workspaceId: string, ownerId: string): HubDataset {
  const dataset = createEmptyDataset();
  dataset.workspaces.push({ id: workspaceId, ownerId, slug: workspaceId, name: workspaceId, createdAt: CREATED_AT });
  return dataset;
}

describe("drainOutbox workspace isolation", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "serai-outbox-workspace-"));
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it("never attributes a workspace A record to the workspace B the target is bound to", async () => {
    const receipt = receiptFor("workspace_a", "workspace-isolation-regression");
    appendOutboxRecord(directory, "appendReceipt", [receipt]);
    const target = new InMemoryHubStore(datasetBoundTo("workspace_b", "owner_b"));

    const result = await drainOutbox(directory, target);

    expect(result.errors).toEqual([]);
    const replayed = target.snapshot().receipts;
    expect(replayed.filter((item) => item.workspaceId === "workspace_b")).toEqual([]);
    expect(replayed.map((item) => [item.id, item.workspaceId])).toEqual([[receipt.id, "workspace_a"]]);
    expect(readSyncState(directory).lastPushedSeq).toBe(1);
  });

  it("replays records of two workspaces from one outbox, each under its own workspace", async () => {
    const first = receiptFor("workspace_a", "workspace-isolation-a");
    const second = receiptFor("workspace_b", "workspace-isolation-b");
    appendOutboxRecord(directory, "appendReceipt", [first]);
    appendOutboxRecord(directory, "appendReceipt", [second]);
    const target = new InMemoryHubStore(datasetBoundTo("workspace_a", "owner_a"));

    await expect(drainOutbox(directory, target)).resolves.toMatchObject({ pushed: 2, deferred: false, errors: [] });

    expect(Object.fromEntries(target.snapshot().receipts.map((item) => [item.id, item.workspaceId]))).toEqual({
      [first.id]: "workspace_a",
      [second.id]: "workspace_b"
    });
    expect(readSyncState(directory).lastPushedSeq).toBe(2);
  });
});
