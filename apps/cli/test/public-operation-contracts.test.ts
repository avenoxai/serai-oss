import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDemoDataset, InMemoryHubStore, JsonlHubStore } from "@serai/core";
import { handleOperationsCommand } from "../src/handlers/operations.js";
import { handleDatasetsCommand } from "../src/handlers/datasets.js";
import { runHub } from "./cli-subprocess-helpers.js";

afterEach(() => vi.useRealTimers());

describe("CLI public operation input forwarding", () => {
  async function operation(command: string, flags: Record<string, unknown>) {
    vi.useFakeTimers();
    vi.setSystemTime("2026-10-01T12:00:00.000Z");
    const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
    await handleOperationsCommand({
      command, flags, argv: [command, "operation-fixture"],
      runtimeStore: new InMemoryHubStore(createDemoDataset()),
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
      invokeGovernedCliTool: async (name, input) => { calls.push({ name, input }); return {}; }
    });
    return calls;
  }

  it("carries an authored dueAt into the governed cycle input", async () => {
    const calls = await operation("operation:cycle-open", { dueAt: "2026-10-03T00:00:00Z" });
    expect(calls[0]?.input).toMatchObject({ dueAt: "2026-10-03T00:00:00Z" });
  });

  it("preserves explicit null reference clears instead of claiming the literal null id", async () => {
    const calls = await operation("operation:update", { goal: "null", recipe: "null", playbookSkill: "null", documentId: "null", scheduleId: "null" });
    expect(calls[0]?.input).toMatchObject({
      goalProfileId: null, recipeId: null, playbookSkillSlug: null, runbookDocumentId: null, scheduleId: null
    });
  });

  it("rejects invalid reported KPI cells instead of converting them to unknown measurements", async () => {
    await expect(operation("operation:cycle-close", {
      cycleId: "cycle-fixture", summary: "Measured the cycle", reportedKpis: JSON.stringify({ throughput: "wrong-shape" })
    })).rejects.toThrow();
  });

  it("carries additional JSON fields without overriding them with omitted flags", async () => {
    const calls = await operation("operation:cycle-open", {
      input: JSON.stringify({ dueAt: "2026-10-03T00:00:00Z", intervalMinutes: 120 }),
      windowEnd: "2026-10-04T00:00:00Z"
    });
    expect(calls[0]?.input).toMatchObject({ dueAt: "2026-10-03T00:00:00Z", intervalMinutes: 120, windowEnd: "2026-10-04T00:00:00Z" });
  });

  it("refuses undeclared JSON fields and null input objects before the governed call", async () => {
    await expect(operation("operation:update", { input: JSON.stringify({ unsupportedReference: "value" }) })).rejects.toThrow();
    await expect(operation("operation:update", { input: "null" })).rejects.toThrow();
  });
});

it.each(["null", "true", "42", '"wrong-shape"', "[]", '{"dataset":null}'])(
  "refuses unsupported query input %s instead of replacing it with the positional dataset",
  async (query) => {
    await expect(handleDatasetsCommand({
      command: "dataset:query", flags: { input: query }, argv: ["dataset:query", "dataset-fixture"],
      runtimeStore: new InMemoryHubStore(createDemoDataset()),
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
      invokeGovernedCliTool: async () => { throw new Error("Query must stay a read."); }
    })).rejects.toMatchObject({ code: "invalid_tool_input" });
  }
);

it("the real CLI parser persists dueAt windows and null reference clears through approval/reinvoke", async () => {
  const home = mkdtempSync(join(tmpdir(), "serai-operation-input-cli-"));
  const file = join(home, "store.jsonl");
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
  const scopeArgs = ["--workspace", scope.workspaceId, "--project", scope.projectId, "--actor", scope.actorId, "--surface", "codex", "--json"];
  const env = { HOME: home, SERAI_STORE_PATH: file, SERAI_SYNC_DAEMON: "0", SERAI_IGNORE_DOTENV: "1" };
  try {
    const seeded = new JsonlHubStore(createDemoDataset(), file);
    seeded.createOperation({
      ...scope, name: "Subprocess operation", slug: "subprocess-operation", status: "active",
      goalProfileId: "goal-fixture", recipeId: "recipe-fixture", playbookSkillSlug: "skill-fixture",
      runbookDocumentId: "document-fixture", scheduleId: "schedule-fixture"
    });
    const approved = async (args: string[]) => {
      const gate = await runHub([...args, ...scopeArgs], env);
      const pending = JSON.parse(gate.stdout);
      expect(gate.code, gate.stderr).toBe(1);
      expect(pending.decision, gate.stdout).toBe("needs_approval");
      new JsonlHubStore(createDemoDataset(), file).decideApproval({
        ...scope, approvalId: pending.approval.id, decision: "approved", decidedBy: "user_avenox", ownerOverride: true, reason: "Fixture subprocess approval"
      });
      const finished = await runHub([...args, "--approvalId", pending.approval.id, ...scopeArgs], env);
      expect(finished.code, finished.stderr + finished.stdout).toBe(0);
      return JSON.parse(finished.stdout);
    };
    const opened = await approved(["operation", "cycle-open", "subprocess-operation", "--dueAt", "2026-10-03T00:00:00Z", "--intervalMinutes", "60"]);
    expect(opened.cycle).toMatchObject({ windowEnd: "2026-10-03T00:00:00Z", windowStart: "2026-10-02T23:00:00.000Z" });
    const cleared = await approved([
      "operation", "update", "subprocess-operation", "--goal", "null", "--recipe", "null", "--playbookSkill", "null", "--documentId", "null", "--scheduleId", "null"
    ]);
    for (const key of ["goalProfileId", "recipeId", "playbookSkillSlug", "runbookDocumentId", "scheduleId"]) expect(cleared.record[key]).toBeUndefined();
    const persisted = new JsonlHubStore(createDemoDataset(), file).snapshot();
    expect(persisted.operationCycles.some(cycle => cycle.windowEnd === "2026-10-03T00:00:00Z")).toBe(true);
    expect(persisted.operations.find(operation => operation.slug === "subprocess-operation")?.goalProfileId).toBeUndefined();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
