import { describe, expect, it } from "vitest";
import { InMemoryHubStore } from "../src/store/in-memory.js";
import { createDemoDataset } from "../src/fixtures.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import type { SkillTombstone, SkillImprovementRecommendation, HealthScoreSnapshot, WorkflowTask, DelegationMessage } from "../src/types.js";

describe("InMemoryHubStore timestamp ordering across timezone offsets", () => {
  const workspaceId = "00000000-0000-4000-8000-000000000001";
  const actorId = "00000000-0000-4000-8000-000000000002";

  it.each(["memory", "supabase"] as const)("orders listSkillTombstones by true instant descending rather than ASCII string compare (%s)", (backend) => {
    // instant A: 12:00:00 UTC, written as 15:00:00+03:00
    // instant B: 13:00:00 UTC, written as 13:00:00Z (LATER than A)
    const tombstoneA: SkillTombstone = {
      id: "00000000-0000-4000-8000-000000000010",
      workspaceId,
      scope: "global",
      archivedSkillId: "00000000-0000-4000-8000-000000000030",
      slug: "skill-a",
      canonicalKey: "key-a",
      cause: "superseded",
      reason: "test",
      sourceReceiptIds: [],
      createdAt: "2026-06-12T10:00:00Z",
      archivedAt: "2026-06-12T15:00:00+03:00"
    };

    const tombstoneB: SkillTombstone = {
      id: "00000000-0000-4000-8000-000000000011",
      workspaceId,
      scope: "global",
      archivedSkillId: "00000000-0000-4000-8000-000000000031",
      slug: "skill-b",
      canonicalKey: "key-b",
      cause: "superseded",
      reason: "test",
      sourceReceiptIds: [],
      createdAt: "2026-06-12T10:00:00Z",
      archivedAt: "2026-06-12T13:00:00Z"
    };

    const dataset = createDemoDataset();
    dataset.skillTombstones = [tombstoneA, tombstoneB];
    const store = backend === "memory" ? new InMemoryHubStore(dataset) : new SupabaseHubStore(dataset, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: ["sk", "FAKE_TEST_TOKEN_xxxx"].join("-")
    });

    const result = store.listSkillTombstones({ workspaceId });
    // Descending order: B (13:00 UTC) must come before A (12:00 UTC)
    expect(result.map((r) => r.id)).toEqual([tombstoneB.id, tombstoneA.id]);
  });

  it.each(["memory", "supabase"] as const)("orders listSkillImprovements by true instant descending (%s)", (backend) => {
    const impA: SkillImprovementRecommendation = {
      id: "00000000-0000-4000-8000-000000000100",
      workspaceId,
      scope: "global",
      skillName: "Skill A",
      sources: [],
      verdict: null,
      status: "open",
      createdAt: "2026-06-12T10:00:00Z",
      updatedAt: "2026-06-12T15:00:00+03:00" // 12:00 UTC
    };

    const impB: SkillImprovementRecommendation = {
      id: "00000000-0000-4000-8000-000000000101",
      workspaceId,
      scope: "global",
      skillName: "Skill B",
      sources: [],
      verdict: null,
      status: "open",
      createdAt: "2026-06-12T10:00:00Z",
      updatedAt: "2026-06-12T13:00:00Z" // 13:00 UTC (later than impA)
    };

    const dataset = createDemoDataset();
    dataset.skillImprovements = [impA, impB];
    const store = backend === "memory" ? new InMemoryHubStore(dataset) : new SupabaseHubStore(dataset, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: ["sk", "FAKE_TEST_TOKEN_xxxx"].join("-")
    });

    const result = store.listSkillImprovements({ workspaceId });
    // Descending order: B (13:00 UTC) must come before A (12:00 UTC)
    expect(result.map((r) => r.id)).toEqual([impB.id, impA.id]);
  });

  it.each(["memory", "supabase"] as const)("orders listHealthScoreSnapshots by true instant descending (%s)", (backend) => {
    const snapA: HealthScoreSnapshot = {
      id: "00000000-0000-4000-8000-000000000200",
      workspaceId,
      scope: "global",
      axes: {},
      missingSignals: [],
      scoreVersion: "1.0.0",
      createdAt: "2026-06-12T10:00:00Z",
      computedAt: "2026-06-12T15:00:00+03:00" // 12:00 UTC
    };

    const snapB: HealthScoreSnapshot = {
      id: "00000000-0000-4000-8000-000000000201",
      workspaceId,
      scope: "global",
      axes: {},
      missingSignals: [],
      scoreVersion: "1.0.0",
      createdAt: "2026-06-12T10:00:00Z",
      computedAt: "2026-06-12T13:00:00Z" // 13:00 UTC
    };

    const dataset = createDemoDataset();
    dataset.healthScoreSnapshots = [snapA, snapB];
    const store = backend === "memory" ? new InMemoryHubStore(dataset) : new SupabaseHubStore(dataset, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: ["sk", "FAKE_TEST_TOKEN_xxxx"].join("-")
    });

    const result = store.listHealthScoreSnapshots({ workspaceId });
    // Descending order: B (13:00 UTC) must come before A (12:00 UTC)
    expect(result.map((r) => r.id)).toEqual([snapB.id, snapA.id]);
  });

  it("orders readWorkflowTaskPoint delegation messages chronologically ascending", async () => {
    const taskId = "00000000-0000-4000-8000-000000000300";
    const runId = "00000000-0000-4000-8000-000000000301";
    const task: WorkflowTask = {
      id: taskId,
      workspaceId,
      scope: "global",
      actorId,
      kind: "manual",
      runId,
      title: "Task 1",
      status: "running",
      safeInput: {},
      sourceReceiptIds: [],
      createdAt: "2026-06-12T10:00:00Z",
      updatedAt: "2026-06-12T10:00:00Z"
    };

    // message A: 12:00 UTC ("15:00:00+03:00"), was sent FIRST
    // message B: 13:00 UTC ("13:00:00Z"), was sent SECOND
    const msgA: DelegationMessage = {
      id: "00000000-0000-4000-8000-000000000310",
      workspaceId,
      scope: "global",
      taskId,
      runId,
      kind: "guidance",
      status: "pending",
      body: "First message",
      safeBody: { text: "First message" },
      options: [],
      createdAt: "2026-06-12T15:00:00+03:00",
      updatedAt: "2026-06-12T15:00:00+03:00"
    };

    const msgB: DelegationMessage = {
      id: "00000000-0000-4000-8000-000000000311",
      workspaceId,
      scope: "global",
      taskId,
      runId,
      kind: "guidance",
      status: "pending",
      body: "Second message",
      safeBody: { text: "Second message" },
      options: [],
      createdAt: "2026-06-12T13:00:00Z",
      updatedAt: "2026-06-12T13:00:00Z"
    };

    const dataset = createDemoDataset();
    dataset.workflowTasks = [task];
    dataset.delegationMessages = [msgA, msgB];
    const store = new InMemoryHubStore(dataset);

    const point = await store.readWorkflowTaskPoint({ taskId, workspaceId });
    expect(point.state).toBe("found");
    if (point.state === "found" && point.value) {
      // Ascending order: msgA (12:00 UTC) must come before msgB (13:00 UTC)
      expect(point.value.messages.map((m) => m.id)).toEqual([msgA.id, msgB.id]);
    }
  });
});
