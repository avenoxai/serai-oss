import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildOpsStatus,
  recordDependencyDegradationObservation,
  type BuildOpsStatusInput,
  type OpsStatusRow
} from "../src/ops-status.js";
import { createEmptyDataset, InMemoryHubStore } from "../src/store.js";
import type { HubDataset, SkillSyncState, WorkflowSchedule, WorkflowTask } from "../src/types.js";

const WS = "ws_ops";
const PROJECT = "proj_ops";
const ACTOR = "actor_ops";
const NOW = "2026-07-16T12:00:00.000Z";

function ago(minutes: number): string {
  return new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
}

function store(dataset = createEmptyDataset()): InMemoryHubStore {
  return new InMemoryHubStore(dataset);
}

function syncState(status: SkillSyncState["status"]): SkillSyncState {
  return {
    id: `sync_${status}`, workspaceId: WS, projectId: PROJECT, scope: "project", surface: "codex",
    rootPath: "/tmp/skills", slug: "ops-skill", contentSha: "sha", lastSyncedAt: ago(2),
    status, createdAt: ago(3), updatedAt: ago(1)
  };
}

function recurringSchedule(nextRunAt: string): WorkflowSchedule {
  return {
    id: "schedule_ops", workspaceId: WS, projectId: PROJECT, scope: "project", name: "Ops janitor",
    actorId: ACTOR, surface: "codex", status: "active", targetKind: "janitor", intervalMinutes: 1,
    nextRunAt, createdBy: ACTOR, createdAt: ago(60), updatedAt: ago(1)
  };
}

function fleetTask(status: WorkflowTask["status"], updatedAt: string): WorkflowTask {
  return {
    id: `fleet_${status}`, workspaceId: WS, projectId: PROJECT, scope: "project", kind: "delegation",
    status, title: `Fleet ${status}`, actorId: ACTOR, safeInput: {}, sourceReceiptIds: [],
    createdAt: ago(120), updatedAt,
    ...(status === "succeeded" ? { completedAt: updatedAt } : {})
  };
}

async function statusFor(
  key: OpsStatusRow["key"],
  dataset: HubDataset = createEmptyDataset(),
  input: Partial<BuildOpsStatusInput> = {}
): Promise<OpsStatusRow["status"]> {
  const rows = await buildOpsStatus(store(dataset), { workspaceId: WS, projectId: PROJECT, now: NOW, ...input });
  return rows.find((row) => row.key === key)!.status;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => vi.useRealTimers());

describe("buildOpsStatus", () => {
  it("returns exactly six unknown rows when no signals exist; unknown is not red", async () => {
    const rows = await buildOpsStatus(store(), { workspaceId: WS, projectId: PROJECT, now: NOW });
    expect(rows.map((row) => row.key)).toEqual([
      "serving", "supabase", "sync", "scheduler-janitor", "fleets", "dependencies"
    ]);
    expect(rows.map((row) => row.status)).toEqual(Array(6).fill("unknown"));
    expect(rows.every((row) => row.status !== "red")).toBe(true);
  });

  it.each([
    ["ready", "green"],
    ["degraded", "amber"],
    ["down", "red"],
    ["unknown", "unknown"]
  ] as const)("maps serving readiness %s to %s", async (status, expected) => {
    expect(await statusFor("serving", undefined, {
      serving: { status, checkedAt: ago(1), reason: `Serving ${status}.` }
    })).toBe(expected);
  });

  it.each([
    ["ready", "green"],
    ["degraded", "amber"],
    ["down", "red"],
    ["unknown", "unknown"]
  ] as const)("maps injected Supabase readiness %s to %s", async (status, expected) => {
    expect(await statusFor("supabase", undefined, {
      supabaseReadiness: { probeKind: "readiness", status, checkedAt: ago(1), reason: `Readiness ${status}.` }
    })).toBe(expected);
  });

  it.each([
    ["synced", "green"],
    ["queued", "amber"],
    ["conflict", "red"]
  ] as const)("maps sync state %s to %s", async (status, expected) => {
    const dataset = createEmptyDataset();
    dataset.skillSyncStates.push(syncState(status));
    expect(await statusFor("sync", dataset)).toBe(expected);
  });

  it("links durable sync status to the existing skill control surface", async () => {
    const dataset = createEmptyDataset();
    dataset.skillSyncStates.push(syncState("conflict"));
    const rows = await buildOpsStatus(store(dataset), { workspaceId: WS, projectId: PROJECT, now: NOW });
    expect(rows.find((row) => row.key === "sync")?.drilldown.href).toBe("/app/skills");
  });

  it.each([
    ["2026-07-16T12:01:00.000Z", "green"],
    ["2026-07-16T12:00:00.000Z", "amber"],
    ["2026-07-16T11:58:00.000Z", "red"]
  ] as const)("maps recurring scheduler cadence at %s to %s", async (nextRunAt, expected) => {
    const dataset = createEmptyDataset();
    dataset.workflowSchedules.push(recurringSchedule(nextRunAt));
    expect(await statusFor("scheduler-janitor", dataset)).toBe(expected);
  });

  it("uses janitor receipts as the last-good signal without reading janitor internals", async () => {
    const dataset = createEmptyDataset();
    dataset.workflowSchedules.push(recurringSchedule("2026-07-16T12:01:00.000Z"));
    dataset.receipts.push({
      id: "receipt_janitor", workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
      toolName: "hub_janitor_expired_approvals", riskLevel: "write", inputHash: "hash",
      status: "executed", startedAt: ago(1), completedAt: ago(1)
    });
    const row = (await buildOpsStatus(store(dataset), { workspaceId: WS, projectId: PROJECT, now: NOW }))
      .find((entry) => entry.key === "scheduler-janitor")!;
    expect(row.status).toBe("amber");
    expect(row.lastGoodAt).toBe(ago(1));
  });

  it.each([
    ["succeeded", ago(1), "green"],
    ["running", ago(11), "amber"],
    ["running", ago(25 * 60), "red"]
  ] as const)("maps fleet %s at %s to %s", async (taskStatus, updatedAt, expected) => {
    const dataset = createEmptyDataset();
    dataset.workflowTasks.push(fleetTask(taskStatus, updatedAt));
    expect(await statusFor("fleets", dataset)).toBe(expected);
  });

  it.each([
    [5, 0, "green"],
    [3, 2, "amber"],
    [2, 3, "red"]
  ] as const)("maps five-minute dependency traffic %i executed/%i degraded to %s", async (executed, degraded, expected) => {
    const opsStore = store();
    for (let index = 0; index < executed; index += 1) {
      recordDependencyDegradationObservation(opsStore, {
        workspaceId: WS, projectId: PROJECT, observedAt: ago(index), hydration: "executed"
      });
    }
    for (let index = 0; index < degraded; index += 1) {
      recordDependencyDegradationObservation(opsStore, {
        workspaceId: WS, projectId: PROJECT, observedAt: ago(index), mem0: "timeout"
      });
    }
    const row = (await buildOpsStatus(opsStore, { workspaceId: WS, projectId: PROJECT, now: NOW }))
      .find((entry) => entry.key === "dependencies")!;
    expect(row.status).toBe(expected);
    expect(row.reason).toContain(`${degraded}/5`);
  });

  it("bounds dependency observations to five minutes and requires meaningful traffic", async () => {
    const opsStore = store();
    recordDependencyDegradationObservation(opsStore, {
      workspaceId: WS, projectId: PROJECT, observedAt: ago(6), mem0: "timeout"
    });
    recordDependencyDegradationObservation(opsStore, {
      workspaceId: WS, projectId: PROJECT, observedAt: NOW, hydration: "degraded", mem0: "skipped"
    });
    const row = (await buildOpsStatus(opsStore, { workspaceId: WS, projectId: PROJECT, now: NOW }))
      .find((entry) => entry.key === "dependencies")!;
    expect(row.status).toBe("unknown");
    expect(row.reason).toMatch(/below the 5-observation floor/);
  });

  it("rejects malformed readiness clocks and empty degradation observations", async () => {
    await expect(buildOpsStatus(store(), {
      workspaceId: WS,
      serving: { status: "ready", checkedAt: "bad-clock" }
    })).rejects.toThrow(/Ops status serving\.checkedAt must be an ISO timestamp; got bad-clock\./);
    expect(() => recordDependencyDegradationObservation(store(), { workspaceId: WS, mem0: "skipped" }))
      .toThrow(/Dependency observation requires hydration or a non-skipped mem0 result\./);
  });
});
