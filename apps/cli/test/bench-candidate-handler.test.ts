import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createDemoDataset,
  hydrationSectionsForCliCommand,
  InMemoryHubStore,
  JsonlHubStore,
  type HubStore
} from "@serai/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { l2BenchWorkspaceId } from "../src/bench/l2-seed.js";
import {
  handleBenchCandidateCommand,
  type BenchCandidateCommandInput
} from "../src/handlers/bench-candidate.js";

const OPERATOR_WORKSPACE = "ws_demo";
const CYCLE_ID = "w0-cycle-001";

function manifest(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    id: "entity-anchor-enable",
    class: "retrieval-tuning",
    values: { "retrieval.entityAnchorEnabled": 1 },
    bounds: { "retrieval.entityAnchorEnabled": { min: 0, max: 1 } },
    acceptanceFamilies: ["conflict", "needle"],
    queuePosition: 1,
    notes: "Neutral prior evidence.",
    ...overrides
  };
}

describe("handleBenchCandidateCommand", () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-05T18:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const directory of tempDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  function tempDirectory(): string {
    const directory = mkdtempSync(join(tmpdir(), "serai-bench-candidate-"));
    tempDirs.push(directory);
    return directory;
  }

  function writeManifest(directory: string, name: string, value: unknown): string {
    const path = join(directory, name);
    writeFileSync(path, JSON.stringify(value));
    return path;
  }

  function commandInput(
    store: HubStore,
    manifestPath: string,
    options: { flags?: Record<string, unknown>; flush?: () => Promise<void>; actorId?: string } = {}
  ): BenchCandidateCommandInput {
    return {
      flags: { manifest: manifestPath, cycleId: CYCLE_ID, ...(options.flags ?? {}) },
      runtimeStore: store,
      workspaceId: OPERATOR_WORKSPACE,
      actorId: options.actorId ?? "agent_codex",
      flushRuntimeStore: options.flush ?? (async () => {})
    };
  }

  it("uses the narrow tuning-stage hydration diet", () => {
    expect(hydrationSectionsForCliCommand("bench-stage-candidate")).toEqual([
      "kernel",
      "workspace",
      "governance",
      "approvals",
      "receipts",
      "versionLedger"
    ]);
  });

  it("rejects out-of-bounds manifests before writing candidate state", async () => {
    const directory = tempDirectory();
    const path = writeManifest(directory, "invalid.json", manifest({
      values: { "retrieval.entityAnchorEnabled": 2 }
    }));
    const store = new InMemoryHubStore(createDemoDataset());

    await expect(handleBenchCandidateCommand(commandInput(store, path))).rejects.toThrow(/out-of-bounds/);
    await expect(store.listWorkspaceTuningOverrides({
      workspaceId: l2BenchWorkspaceId("hub-candidate")
    })).resolves.toEqual([]);
  });

  it("rejects every attempt to point the verb at a non-candidate workspace", async () => {
    const directory = tempDirectory();
    const path = writeManifest(directory, "valid.json", manifest());
    const store = new InMemoryHubStore(createDemoDataset());

    await expect(handleBenchCandidateCommand(commandInput(store, path, {
      flags: { targetWorkspaceId: l2BenchWorkspaceId("hub-incumbent") }
    }))).rejects.toThrow(/target scope is fixed to l2BenchWorkspaceId\("hub-candidate"\)/);
    await expect(store.listWorkspaceTuningOverrides({
      workspaceId: l2BenchWorkspaceId("hub-incumbent")
    })).resolves.toEqual([]);
  });

  it("rejects a viewer before reading the manifest or mutating benchmark state", async () => {
    const directory = tempDirectory();
    const missingManifestPath = join(directory, "missing.json");
    const store = new InMemoryHubStore(createDemoDataset());
    const flush = vi.fn(async () => {});
    const before = {
      workspaces: store.snapshot().workspaces.length,
      actors: store.snapshot().actors.length,
      approvals: store.snapshot().approvals.length,
      receipts: store.snapshot().receipts.length,
      resourceVersions: store.snapshot().resourceVersions.length,
      overrides: store.snapshot().workspaceTuningOverrides.length
    };

    await expect(handleBenchCandidateCommand(commandInput(store, missingManifestPath, {
      actorId: "agent_readonly",
      flush
    }))).rejects.toThrow(/Actor agent_readonly requires write permission to execute bench-stage-candidate\./);

    expect(flush).not.toHaveBeenCalled();
    expect({
      workspaces: store.snapshot().workspaces.length,
      actors: store.snapshot().actors.length,
      approvals: store.snapshot().approvals.length,
      receipts: store.snapshot().receipts.length,
      resourceVersions: store.snapshot().resourceVersions.length,
      overrides: store.snapshot().workspaceTuningOverrides.length
    }).toEqual(before);
  });

  it("emits one dedicated receipt and returns the same revision on an idempotent repeat", async () => {
    const directory = tempDirectory();
    const path = writeManifest(directory, "valid.json", manifest());
    const store = new InMemoryHubStore(createDemoDataset());
    const flush = vi.fn(async () => {});

    const first = await handleBenchCandidateCommand(commandInput(store, path, { flush }));
    const repeated = await handleBenchCandidateCommand(commandInput(store, path, { flush }));

    expect(first).toMatchObject({
      idempotent: false,
      candidateWorkspaceId: l2BenchWorkspaceId("hub-candidate"),
      override: { revision: 1, status: "active" },
      receipt: { toolName: "hub_bench_stage_candidate", status: "executed" }
    });
    expect(repeated).toMatchObject({
      idempotent: true,
      idempotencyKey: first.idempotencyKey,
      override: { id: first.override.id, revision: 1, status: "active" },
      version: { id: first.version.id },
      receipt: { id: first.receipt.id }
    });
    expect(flush).toHaveBeenCalledTimes(4);
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_bench_stage_candidate")).toEqual([
      expect.objectContaining({
        id: first.receipt.id,
        idempotencyKey: first.idempotencyKey,
        metadata: expect.objectContaining({
          cycleId: CYCLE_ID,
          manifestHash: first.manifestHash,
          resourceVersionId: first.version.id,
          benchOnly: true
        })
      })
    ]);
  });

  it("always supersedes the active candidate when the same cycle receives a new manifest hash", async () => {
    const directory = tempDirectory();
    const firstPath = writeManifest(directory, "first.json", manifest());
    const secondPath = writeManifest(directory, "second.json", manifest({
      id: "entity-anchor-boost",
      values: {
        "retrieval.entityAnchorEnabled": 1,
        "retrieval.entityAnchorBoost": 60
      },
      bounds: {
        "retrieval.entityAnchorEnabled": { min: 0, max: 1 },
        "retrieval.entityAnchorBoost": { min: 0, max: 100 }
      },
      queuePosition: 2
    }));
    const store = new InMemoryHubStore(createDemoDataset());

    const first = await handleBenchCandidateCommand(commandInput(store, firstPath));
    const second = await handleBenchCandidateCommand(commandInput(store, secondPath));
    const revisions = await store.listWorkspaceTuningOverrides({
      workspaceId: l2BenchWorkspaceId("hub-candidate"),
      limit: 10
    });

    expect(second.manifestHash).not.toBe(first.manifestHash);
    expect(second).toMatchObject({
      idempotent: false,
      override: { revision: 2, status: "active" },
      superseded: [{ id: first.override.id, status: "superseded", supersededById: second.override.id }]
    });
    expect(revisions).toEqual([
      expect.objectContaining({ id: second.override.id, revision: 2, status: "active" }),
      expect.objectContaining({ id: first.override.id, revision: 1, status: "superseded", supersededById: second.override.id })
    ]);
  });

  it("preserves idempotency and receipt identity across JSONL process restarts", async () => {
    const directory = tempDirectory();
    const path = writeManifest(directory, "valid.json", manifest());
    const storePath = join(directory, "hub.jsonl");
    const firstStore = new JsonlHubStore(createDemoDataset(), storePath);
    const first = await handleBenchCandidateCommand(commandInput(firstStore, path));

    const restartedStore = new JsonlHubStore(createDemoDataset(), storePath);
    const repeated = await handleBenchCandidateCommand(commandInput(restartedStore, path));

    expect(repeated).toMatchObject({
      idempotent: true,
      override: { id: first.override.id, revision: 1, status: "active" },
      version: { id: first.version.id },
      receipt: { id: first.receipt.id }
    });
    await expect(restartedStore.listWorkspaceTuningOverrides({
      workspaceId: l2BenchWorkspaceId("hub-candidate")
    })).resolves.toHaveLength(1);
    expect(restartedStore.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_bench_stage_candidate")).toHaveLength(1);
  });
});
