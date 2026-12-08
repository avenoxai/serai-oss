import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  computeL2BatteryManifest,
  L2_KNOWN_BATTERY_TASK_IDS,
  L2_RELEASE_BATTERY_DIGEST,
  type L2ArmId,
  type L2RunReport
} from "@serai/bench";
import {
  createDemoDataset,
  InMemoryHubStore,
  sha256,
  type BenchExperimentEventRecord,
  type MetricSnapshot,
  type ToolCallReceipt,
  type WorkspaceTuningOverrideRecord
} from "@serai/core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { handleBenchCommand, type BenchCommandInput } from "../src/handlers/bench.js";
import { l2BenchActorId, l2BenchWorkspaceId } from "../src/bench/l2-seed.js";

// The live `bench-l2 run` path spends real agent cells through @serai/bench's runL2Cells. The
// live-run tests below swap ONLY that runner (and the adapter factory it is handed) for a fake,
// so the handler's own pre-flight, post-run stamp and report persistence run for real. Every
// other @serai/bench export stays the real module.
const liveRun = vi.hoisted(() => ({
  runL2Cells: undefined as undefined | ((options: unknown) => Promise<{ outcomes: unknown[] }>)
}));
vi.mock("@serai/bench", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@serai/bench")>();
  return {
    ...actual,
    createCodexAdapter: () => ({ id: "codex", testDouble: true }),
    createClaudeAdapter: () => ({ id: "claude", testDouble: true }),
    runL2Cells: async (options: unknown) => {
      if (!liveRun.runL2Cells) throw new Error("bench-l2 report persistence test: no fake cell runner installed; refusing real agent spend.");
      return await liveRun.runL2Cells(options);
    }
  };
});

const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
const ACTOR_ID = "agent_codex";
const RUN_ID = "bench-report-persistence-run";
const TASK_ID = L2_KNOWN_BATTERY_TASK_IDS["battery-v1"][0]!;
const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = resolve(cliRoot, "../..");
const batteryDir = resolve(workspaceRoot, "packages", "bench", "battery", "v1");

type PersistenceResult = {
  report: L2RunReport;
  warning?: string;
  persistence: {
    status: "persisted" | "deduplicated" | "skipped";
    snapshotCount: number;
    notice: string;
    metricSnapshots?: MetricSnapshot[];
    receipt?: ToolCallReceipt;
  };
};

afterEach(() => {
  vi.unstubAllEnvs();
  liveRun.runL2Cells = undefined;
});

function input(runtimeStore: InMemoryHubStore, flags: Record<string, unknown> = {}): BenchCommandInput {
  return {
    command: "bench-l2-report",
    flags: {
      battery: batteryDir,
      runId: RUN_ID,
      ...flags
    },
    runtimeStore,
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    argv: [],
    flushRuntimeStore: async () => {},
    requireActorForCommand: (actorId) => actorId,
    l2Defaults: {
      reps: 4,
      concurrency: 6,
      agent: {
        model: "gpt-6-astra",
        reasoningEffort: "high"
      }
    }
  };
}

function experimentEvent(
  arm: Extract<L2ArmId, "hub-incumbent" | "hub-candidate">,
  outcome: "success" | "failure",
  id: string,
  batteryDigest: string | null
): BenchExperimentEventRecord {
  return {
    id,
    at: "2026-07-30T12:00:00.000Z",
    completedAt: arm === "hub-incumbent"
      ? "2026-07-30T12:01:00.000Z"
      : "2026-07-30T12:02:00.000Z",
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    runId: RUN_ID,
    adapter: "codex",
    battery: "battery-v1",
    codeVersion: "bench-report-test-sha",
    tuningVersion: arm === "hub-incumbent" ? "incumbent-v1" : "candidate-v1",
    runStatus: "completed",
    expectedArmCells: 1,
    scenarioId: TASK_ID,
    arm,
    scorerVersion: "checker-v1",
    seed: "9",
    metadata: {
      ...(batteryDigest ? { batteryDigest } : {}),
      cellId: `${RUN_ID}:${TASK_ID}:${arm}:r0`,
      rep: 0,
      outcome,
      success: outcome === "success",
      markerUsed: outcome === "success",
      groundTruthReadObserved: true,
      ktokInjectedUncached: arm === "hub-incumbent" ? 4 : 3,
      ktokInjectedCached: 1,
      durationMs: arm === "hub-incumbent" ? 20 : 18,
      retried: false,
      evidence: [`${arm} fixture`]
    }
  };
}

async function storeWithArms(
  arms: readonly L2ArmId[],
  batteryDigest: string | null = L2_RELEASE_BATTERY_DIGEST
): Promise<InMemoryHubStore> {
  const store = new InMemoryHubStore(createDemoDataset());
  const events = arms.flatMap((arm) => {
    if (arm === "hub-incumbent") {
      return [experimentEvent(arm, "failure", "00000000-0000-4000-8000-000000000701", batteryDigest)];
    }
    if (arm === "hub-candidate") {
      return [experimentEvent(arm, "success", "00000000-0000-4000-8000-000000000702", batteryDigest)];
    }
    return [];
  });
  await store.appendBenchExperimentEvents(events);
  return store;
}

function enableStoreEnvironment(): void {
  vi.stubEnv("SUPABASE_URL", "https://bench-persistence.test");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test-only-service-role");
}

describe("bench-l2 report evidence persistence", () => {
  it("treats a renamed local battery as the same identity when its stored digest matches", async () => {
    const root = mkdtempSync(join(tmpdir(), "serai-bench-renamed-battery-"));
    const renamedBatteryDir = join(root, "release-copy");
    cpSync(resolve(batteryDir, TASK_ID), resolve(renamedBatteryDir, TASK_ID), { recursive: true });
    // Manifest v2 hashes the checker's transitive import closure; the copy must carry the
    // battery-root `_shared.ts` sibling or the (deliberately fail-loud) closure walk throws.
    cpSync(resolve(batteryDir, "_shared.ts"), resolve(renamedBatteryDir, "_shared.ts"));
    const digest = computeL2BatteryManifest(renamedBatteryDir).digest;
    const store = await storeWithArms(["hub-incumbent", "hub-candidate"], digest);

    try {
      const result = await handleBenchCommand(input(store, { battery: renamedBatteryDir })) as PersistenceResult;

      expect(result.report.batteryVersion).toBe("custom");
      expect(result.report.batteryDigest).toBe(digest);
      expect(result.report.batteryDigestVerification).toMatchObject({ status: "verified", storedDigest: digest });
      expect(result.report.evidenceProfile.cohort.complete).toBe(true);
      expect(result.warning).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps the stored digest and warns when local replay content has a different identity", async () => {
    const storedDigest = "0".repeat(64);
    const store = await storeWithArms(["hub-incumbent", "hub-candidate"], storedDigest);

    const result = await handleBenchCommand(input(store)) as PersistenceResult;

    expect(result.report.batteryDigest).toBe(storedDigest);
    expect(result.report.batteryDigestVerification).toMatchObject({
      status: "mismatch",
      storedDigest,
      localDigest: L2_RELEASE_BATTERY_DIGEST,
      storedEventCount: 2,
      eventCount: 2
    });
    expect(result.report.evidenceProfile.cohort.complete).toBe(false);
    expect(result.warning).toBe(
      `battery digest mismatch: stored ${storedDigest}; local --battery ${L2_RELEASE_BATTERY_DIGEST}`
    );
  });

  it("marks pre-digest histories as unverified while preserving the legacy local digest", async () => {
    const store = await storeWithArms(["hub-incumbent", "hub-candidate"], null);

    const result = await handleBenchCommand(input(store)) as PersistenceResult;

    expect(result.report.batteryDigest).toBe(L2_RELEASE_BATTERY_DIGEST);
    expect(result.report.batteryDigestVerification).toMatchObject({
      status: "unverified",
      note: "digest unverified: pre-digest run",
      localDigest: L2_RELEASE_BATTERY_DIGEST,
      storedEventCount: 0,
      eventCount: 2
    });
    expect(result.report.evidenceProfile.cohort.complete).toBe(false);
    expect(result.warning).toBe("digest unverified: pre-digest run");
  });

  it("appends cross-arm contrast snapshots and one reconstruction receipt", async () => {
    enableStoreEnvironment();
    const store = await storeWithArms(["hub-incumbent", "hub-candidate"]);

    const result = await handleBenchCommand(input(store)) as PersistenceResult;
    const snapshots = store.snapshot().metricSnapshots.filter((row) => row.runRef === RUN_ID);
    const receipts = store.snapshot().receipts.filter((row) => row.toolName === "hub_bench_l2_report");

    expect(result.persistence.status).toBe("persisted");
    expect(result.persistence.snapshotCount).toBe(snapshots.length);
    expect(snapshots.length).toBeGreaterThanOrEqual(4);
    expect(new Set(snapshots.map((row) => row.metricKey))).toEqual(new Set([
      "bench.hublift_pp",
      "bench.utility",
      "bench.ktok_uncached",
      "bench.ktok_cached"
    ]));
    expect(snapshots.every((row) =>
      row.dims.contrast === "hub-candidate_vs_hub-incumbent"
    )).toBe(true);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      idempotencyKey: expect.stringMatching(/^bench-l2-report:/),
      outputHash: sha256(result.report),
      metadata: {
        battery: "battery-v1",
        arms: ["hub-candidate", "hub-incumbent"],
        reportHash: sha256(result.report),
        snapshotCount: snapshots.length
      }
    });
  });

  it("does not persist a single-arm reconstruction", async () => {
    enableStoreEnvironment();
    const store = await storeWithArms(["hub-incumbent"]);

    const result = await handleBenchCommand(input(store)) as PersistenceResult;

    expect(result.persistence).toMatchObject({
      status: "skipped",
      snapshotCount: 0,
      notice: expect.stringContaining("does not contain both")
    });
    expect(store.snapshot().metricSnapshots.filter((row) => row.runRef === RUN_ID)).toHaveLength(0);
    expect(store.snapshot().receipts.filter((row) => row.toolName === "hub_bench_l2_report")).toHaveLength(0);
  });

  it("degrades without store environment to an explicit JSON-only result", async () => {
    const store = await storeWithArms(["hub-incumbent", "hub-candidate"]);
    const reportDir = mkdtempSync(join(tmpdir(), "serai-bench-report-persistence-"));
    const reportPath = join(reportDir, "report.json");

    try {
      const result = await handleBenchCommand(input(store, { reportPath })) as PersistenceResult;
      const written = JSON.parse(readFileSync(reportPath, "utf8")) as L2RunReport;

      expect(written.runId).toBe(RUN_ID);
      expect(result.persistence).toMatchObject({
        status: "skipped",
        snapshotCount: 0,
        notice: expect.stringContaining("JSON-only")
      });
      expect(store.snapshot().metricSnapshots.filter((row) => row.runRef === RUN_ID)).toHaveLength(0);
      expect(store.snapshot().receipts.filter((row) => row.toolName === "hub_bench_l2_report")).toHaveLength(0);
    } finally {
      rmSync(reportDir, { recursive: true, force: true });
    }
  });

  it("deduplicates snapshots and the receipt when the same run is reported again", async () => {
    enableStoreEnvironment();
    const store = await storeWithArms(["hub-incumbent", "hub-candidate"]);

    const first = await handleBenchCommand(input(store)) as PersistenceResult;
    const second = await handleBenchCommand(input(store)) as PersistenceResult;
    const snapshots = store.snapshot().metricSnapshots.filter((row) => row.runRef === RUN_ID);
    const receipts = store.snapshot().receipts.filter((row) => row.toolName === "hub_bench_l2_report");

    expect(first.persistence.status).toBe("persisted");
    expect(second.persistence.status).toBe("deduplicated");
    expect(second.persistence.receipt?.id).toBe(first.persistence.receipt?.id);
    expect(second.persistence.snapshotCount).toBe(first.persistence.snapshotCount);
    expect(snapshots).toHaveLength(first.persistence.snapshotCount);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.outputHash).toBe(sha256(second.report));
  });
});

function tuningRecord(workspaceId: string, revision: number, values: Record<string, unknown>): WorkspaceTuningOverrideRecord {
  return {
    id: `override-${revision}`,
    workspaceId,
    revision,
    values,
    status: "active",
    proposedBy: "actor",
    proposedAt: "2026-10-02T00:00:00.000Z",
    activatedAt: "2026-10-02T00:00:01.000Z"
  };
}

/** A demo store that also carries the seeded hub-incumbent bench workspace a live run requires. */
function liveRunStore(): InMemoryHubStore {
  const dataset = createDemoDataset();
  const template = dataset.workspaces[0]!;
  dataset.workspaces.push({ ...template, id: l2BenchWorkspaceId("hub-incumbent"), slug: "bench-l2-incumbent-fixture" });
  return new InMemoryHubStore(dataset);
}

function liveRunInput(runtimeStore: InMemoryHubStore, reportPath: string, runId: string): BenchCommandInput {
  return {
    command: "bench-l2-run",
    flags: {
      live: true,
      battery: batteryDir,
      arms: "incumbent",
      reps: 1,
      seed: 7,
      concurrency: 1,
      // Not a harness-reporting surface, so the run installs no scratch harness into the cell home.
      surface: "cursor",
      runId,
      reportPath
    },
    runtimeStore,
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: l2BenchActorId("hub-incumbent"),
    argv: [],
    flushRuntimeStore: async () => {},
    requireActorForCommand: (actorId) => actorId,
    l2Defaults: {
      reps: 1,
      concurrency: 1,
      agent: { model: "gpt-6-astra", reasoningEffort: "high" }
    }
  };
}

function fakeOutcomes(options: unknown): Array<Record<string, unknown>> {
  const tasks = (options as { tasks: Array<{ taskId: string }> }).tasks;
  return tasks.map((task) => ({
    cellId: `fixture:${task.taskId}:hub-incumbent:r0`,
    taskId: task.taskId,
    arm: "hub-incumbent",
    rep: 0,
    outcome: "success",
    success: true,
    groundTruthReadObserved: true,
    evidence: ["paid fixture outcome"]
  }));
}

describe("bench-l2 run keeps a paid battery when the post-run stamp refuses", () => {
  it("writes an invalid-marked report when tuning changes mid-run", async () => {
    const store = liveRunStore();
    const reportDir = mkdtempSync(join(tmpdir(), "serai-bench-l2-invalid-report-"));
    const reportPath = join(reportDir, "bench-l2-midrun.json");
    const runId = "bench-l2-midrun-tuning-change";
    let paidOutcomes: Array<Record<string, unknown>> = [];
    liveRun.runL2Cells = async (options) => {
      paidOutcomes = fakeOutcomes(options);
      // Someone activates an override on the measured workspace while the battery runs.
      const changed = tuningRecord(l2BenchWorkspaceId("hub-incumbent"), 8, { "retrieval.lexicalIdfEnabled": 1 });
      Object.assign(store, { getActiveWorkspaceTuningOverride: async () => changed });
      return { outcomes: paidOutcomes };
    };

    try {
      const error = await handleBenchCommand(liveRunInput(store, reportPath, runId))
        .then(() => undefined, (caught: unknown) => caught as Error);

      expect(error?.message).toMatch(/^INVALID_EVIDENCE: hub-incumbent workspace tuning changed during the run/);
      expect(error?.message).toContain(reportPath);
      expect(error?.message).not.toMatch(/activate/i);
      expect(paidOutcomes.length).toBeGreaterThan(0);
      expect(existsSync(reportPath)).toBe(true);
      const written = JSON.parse(readFileSync(reportPath, "utf8")) as Record<string, unknown>;
      expect(written).toMatchObject({
        invalid: true,
        invalidReason: expect.stringMatching(/^INVALID_EVIDENCE: hub-incumbent workspace tuning changed during the run/),
        runId,
        outcomes: paidOutcomes
      });
      // Nothing was stamped: no experiment events, metric snapshots or run receipt.
      expect(await store.listBenchExperimentEvents({ workspaceId: WORKSPACE_ID, runId })).toEqual([]);
      expect(store.snapshot().metricSnapshots.filter((row) => row.runRef === runId)).toEqual([]);
      expect(store.snapshot().receipts.filter((row) => row.toolName === "hub_bench_l2_run")).toEqual([]);
    } finally {
      rmSync(reportDir, { recursive: true, force: true });
      // The live path mints one scratch cell home per invocation and leaves it for the operator.
      for (const name of readdirSync(tmpdir()).filter((entry) => entry.startsWith(`serai-bench-home-${runId}-`))) {
        rmSync(join(tmpdir(), name), { recursive: true, force: true });
      }
    }
  });

  it("preflight runs before any spend: a refused pre-flight never reaches the cell runner", async () => {
    const store = liveRunStore();
    const reportDir = mkdtempSync(join(tmpdir(), "serai-bench-l2-preflight-"));
    const reportPath = join(reportDir, "bench-l2-preflight.json");
    const cellRunner = vi.fn(async (options: unknown) => ({ outcomes: fakeOutcomes(options) }));
    liveRun.runL2Cells = cellRunner;
    // A stored override the current code cannot apply is knowable before the battery spends.
    Object.assign(store, {
      getActiveWorkspaceTuningOverride: async () => tuningRecord(l2BenchWorkspaceId("hub-incumbent"), 3, { "fixture.retired_knob": 1 })
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await expect(handleBenchCommand(liveRunInput(store, reportPath, "bench-l2-preflight-refusal")))
        .rejects.toThrow(/^INVALID_EVIDENCE: .* \(STORED_TUNING_OVERRIDE_INVALID\) on 1 attempt\(s\)/);
      expect(cellRunner).not.toHaveBeenCalled();
      expect(existsSync(reportPath)).toBe(false);
    } finally {
      warn.mockRestore();
      rmSync(reportDir, { recursive: true, force: true });
    }
  });
});
