import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createReceipt } from "../src/receipt.js";
import { createEmptyDataset } from "../src/store/in-memory.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import type { HubDataset, MemoryRecord, ToolCallReceipt } from "../src/types.js";

const directories: string[] = [];
const stores: SqliteHubStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function memory(id: string): MemoryRecord {
  return { id, workspaceId: "ws-runtime-cost", scope: "global", namespace: "project.fact",
    subject: id, content: `retained ${id}`, confidence: 1, source: "human",
    createdAt: "2026-10-09T00:00:00.000Z" };
}

function seed(size: number): HubDataset {
  const dataset = createEmptyDataset();
  for (let index = 0; index < size; index++) dataset.memories.push(memory(`retained-${index}`));
  return dataset;
}

function receipt(id: string): ToolCallReceipt {
  return createReceipt({ id, workspaceId: "ws-runtime-cost", actorId: "actor-runtime-cost",
    toolName: "runtime.fixture", riskLevel: "read", status: "executed", input: { id } });
}

function pathForFixture(): string {
  const directory = mkdtempSync(join(tmpdir(), "serai-runtime-cost-"));
  directories.push(directory);
  return join(directory, "hub.sqlite");
}

/** Count actual JSON materialization while exercising the real journal and transaction. */
function countParses(operation: () => void): number {
  const original = JSON.parse;
  let calls = 0;
  JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
    calls++;
    return original(...args);
  }) as typeof JSON.parse;
  try { operation(); return calls; } finally { JSON.parse = original; }
}

it("does not parse unchanged retained rows again for receipt mutations or peer-refresh reads", () => {
  const measure = (size: number) => {
    const dataset = seed(size);
    const path = pathForFixture();
    const writer = new SqliteHubStore(dataset, path);
    const peer = new SqliteHubStore(dataset, path);
    stores.push(writer, peer);
    const appendParses = countParses(() => writer.appendReceipt(receipt(`own-${size}`)));
    peer.appendReceipt(receipt(`peer-${size}`));
    const refreshParses = countParses(() => writer.syncFromDisk());
    expect(writer.snapshot().memories).toHaveLength(size);
    expect(writer.snapshot().receipts.map((row) => row.id)).toEqual([`own-${size}`, `peer-${size}`]);
    expect(writer.snapshot()).toEqual(peer.snapshot());
    return { appendParses, refreshParses };
  };
  const small = measure(4);
  const large = measure(2_000);
  // The two new receipts still need real decoding. Increasing unrelated retained rows must
  // not add one JSON.parse per row to the rollback image on either write or refresh.
  expect(small.appendParses).toBeGreaterThan(0);
  expect(small.refreshParses).toBeGreaterThan(0);
  expect(large.appendParses).toBeLessThanOrEqual(small.appendParses + 4);
  expect(large.refreshParses).toBeLessThanOrEqual(small.refreshParses + 4);
});

class WorkspaceMutationStore extends SqliteHubStore {
  replaceWorkspaceLabel(label: string, fail = false): void {
    this.mutate(() => {
      const record = this.dataset.workspaces[0]!;
      (record.settings!.nested as { label: string }).label = label;
      this.journal({ type: "workspace", record });
      if (fail) throw new Error("fixture failed after journaling");
    });
  }
}

it("updates cached row identities for in-place changes and restores them after peer catch-up failure", () => {
  const dataset = seed(16);
  dataset.workspaces.push({ id: "ws-runtime-cost", ownerId: "fixture-owner", slug: "runtime-cost",
    name: "Runtime cost", settings: { nested: { label: "initial" } },
    createdAt: "2026-10-09T00:00:00.000Z" });
  const path = pathForFixture();
  const writer = new WorkspaceMutationStore(dataset, path);
  const peer = new WorkspaceMutationStore(dataset, path);
  stores.push(writer, peer);
  const label = () => (writer.snapshot().workspaces[0]!.settings!.nested as { label: string }).label;
  writer.replaceWorkspaceLabel("committed in place");
  writer.appendMemory(memory("first-reanchor"));
  expect(label()).toBe("committed in place");

  peer.replaceWorkspaceLabel("peer committed in place");
  expect(() => writer.replaceWorkspaceLabel("never committed", true))
    .toThrow("fixture failed after journaling");
  expect(label()).toBe("peer committed in place");
  writer.appendMemory(memory("second-reanchor"));
  expect(label()).toBe("peer committed in place");
  const reopened = new SqliteHubStore(dataset, path);
  stores.push(reopened);
  expect(writer.snapshot()).toEqual(reopened.snapshot());
  expect(JSON.stringify(reopened.snapshot())).not.toContain("never committed");
});
