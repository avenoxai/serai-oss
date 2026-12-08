import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import type { RunEventRecord, RunRecord, ToolCallReceipt, WorkflowTask } from "../src/types.js";

describe("operation-cycle late materialization compensation", () => {
  it("terminalizes durable children, voids success evidence, and frees the retry slot", async () => {
    let slotOpen = false;
    let cycleNumber = 0;
    const durable = {
      runs: new Map<string, Record<string, unknown>>(),
      tasks: new Map<string, Record<string, unknown>>(),
      cycles: new Map<string, Record<string, unknown>>(),
      receipts: new Map<string, ToolCallReceipt>()
    };
    const client = {
      rpc: async (name: string, args: Record<string, unknown>) => {
        expect(name).toBe("operation_cycle_open_once");
        if (slotOpen) return { data: null, error: null };
        slotOpen = true;
        cycleNumber += 1;
        durable.cycles.set(String(args.p_cycle_id), { id: args.p_cycle_id, status: "open" });
        return { data: { id: args.p_cycle_id, cycle_number: cycleNumber, metadata: {} }, error: null };
      },
      from: (table: string) => ({
        update: (values: Record<string, unknown>) => ({
          eq: async (_column: string, id: string) => {
            const target = table === "runs" ? durable.runs : table === "workflow_tasks" ? durable.tasks : durable.cycles;
            target.set(id, { ...(target.get(id) ?? { id }), ...values });
            if (table === "operation_cycles" && values.status === "abandoned") slotOpen = false;
            return { error: null };
          }
        })
      })
    } as unknown as SupabaseClient;

    const seedStore = new InMemoryHubStore(createDemoDataset());
    const operation = seedStore.createOperation({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "Compensated growth cycle",
      slug: "compensated-growth-cycle",
      status: "active",
      kpis: []
    }).record;
    const store = new SupabaseHubStore(seedStore.snapshot(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client
    });
    const seam = store as unknown as {
      resolveScope: () => Promise<{ workspaceId: string; projectId: string; ownerId: string }>;
      resolveOptionalActorId: () => Promise<string>;
      flush: () => Promise<{ writtenTables: string[] }>;
      appendRun: (run: RunRecord) => RunRecord;
      appendRunEvent: (event: RunEventRecord) => RunEventRecord;
      appendReceipt: (receipt: ToolCallReceipt) => ToolCallReceipt;
      appendWorkflowTask: (task: WorkflowTask) => WorkflowTask;
      appendOperationCycle: SupabaseHubStore["appendOperationCycle"];
    };
    seam.resolveScope = async () => ({ workspaceId: "10000000-0000-4000-8000-000000000001", projectId: "20000000-0000-4000-8000-000000000001", ownerId: "50000000-0000-4000-8000-000000000001" });
    seam.resolveOptionalActorId = async () => "40000000-0000-4000-8000-000000000001";

    const upsert = <T extends { id: string }>(rows: T[], record: T): T => {
      const index = rows.findIndex((row) => row.id === record.id);
      if (index >= 0) rows[index] = record;
      else rows.push(record);
      return record;
    };
    const snapshot = store.snapshot();
    seam.appendRun = (run) => {
      durable.runs.set(run.id, { id: run.id, status: run.status });
      return upsert(snapshot.runs, run);
    };
    seam.appendRunEvent = (event) => upsert(snapshot.runEvents, event);
    seam.appendWorkflowTask = (task) => {
      durable.tasks.set(task.id, { id: task.id, status: task.status });
      return upsert(snapshot.workflowTasks, task);
    };
    seam.appendReceipt = (receipt) => {
      durable.receipts.set(receipt.id, receipt);
      return upsert(snapshot.receipts, receipt);
    };
    seam.appendOperationCycle = (cycle) => upsert(snapshot.operationCycles, cycle);

    let flushCount = 0;
    seam.flush = async () => {
      flushCount += 1;
      if (flushCount === 2) throw new Error("injected late cycle persistence failure");
      return { writtenTables: [] };
    };

    const input = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex" as const,
      operationRef: operation.slug,
      windowStart: "2026-07-06T00:00:00.000Z",
      windowEnd: "2026-07-13T00:00:00.000Z"
    };

    await expect(store.openOperationCycleAtomic(input)).rejects.toThrow(/retryable operation cycle open materialization failure/i);
    const failedCycle = snapshot.operationCycles.find((cycle) => cycle.operationId === operation.id)!;
    expect(durable.runs.get(failedCycle.runId!)).toMatchObject({ status: "failed", finished_at: expect.any(String) });
    expect(durable.tasks.get(failedCycle.taskId!)).toMatchObject({ status: "failed", completed_at: expect.any(String) });
    expect(durable.cycles.get(failedCycle.id)).toMatchObject({ status: "abandoned", closed_at: expect.any(String) });
    expect(snapshot.runs.find((run) => run.id === failedCycle.runId)).toMatchObject({ status: "failed" });
    expect(snapshot.workflowTasks.find((task) => task.id === failedCycle.taskId)).toMatchObject({ status: "failed" });
    expect([...durable.receipts.values()]).toContainEqual(expect.objectContaining({
      status: "failed",
      toolName: "hub_operation_cycle_open_compensate",
      metadata: expect.objectContaining({
        operationCycleCompensation: true,
        cycleId: failedCycle.id,
        voidsReceiptId: failedCycle.receiptId
      })
    }));

    const retried = await store.openOperationCycleAtomic(input);
    expect(retried.outcome).toBe("opened");
    expect(retried.cycle.cycleNumber).toBe(2);
  });
});
