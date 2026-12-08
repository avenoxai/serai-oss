import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { asCliProblem, cliProblemFailure } from "../src/cli-problem.js";
import { handleDelegationCommand } from "../src/handlers/delegation.js";

const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
async function refused(run: () => unknown) {
  let thrown: unknown;
  try { await run(); } catch (error) { thrown = error; }
  expect(thrown).toBeInstanceOf(Error);
  return asCliProblem(thrown);
}

function delegation(store: InMemoryHubStore, command: string, flags: Record<string, unknown>, actorId = scope.actorId) {
  return handleDelegationCommand({ command, flags: { surface: "codex", noRetry: true, ...flags }, runtimeStore: store,
    ...scope, actorId, argv: ["node", "hub", command], flushRuntimeStore: async () => {},
    refreshRuntimeStoreForPoll: async () => {} });
}

describe("delegation fixed refusal contracts", () => {
  it.each(["ordinary", "task-503", "timeout", "service unavailable"])("lane miss %j preserves scoped fields and canonical classification", async (taskId) => {
    const problem = await refused(() => delegation(new InMemoryHubStore(createDemoDataset()), "lane:status", { taskId }));
    expect(problem).toMatchObject({ code: "workflow_task_not_found", taskId, message: "Workflow task not found in scope.", retryable: false });
    expect(cliProblemFailure(problem)).toMatchObject({ code: "RESOURCE_NOT_IN_SCOPE", retryable: false });
  });

  it.each(["lane:status", "task:messages", "task:brief", "task:watch"])("%s read refusal preserves caller identifiers", async (command) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const task = store.delegateTask({ ...scope, surface: "codex", instructions: "Fixture", assignedActorId: scope.actorId, assignedSurface: "codex" }).task;
    const problem = await refused(() => delegation(store, command, { taskId: task.id }, "actor-503"));
    expect(problem).toMatchObject({ code: "workflow_task_forbidden", taskId: task.id, actorId: "actor-503", retryable: false });
    expect(problem.message).not.toContain("actor-503");
  });

  it.each([
    ["task:ask", { taskId: "task-503", question: "Fixture?" }, "taskId", "task-503"],
    ["task:advise", { taskId: "task-timeout", guidance: "Fixture" }, "taskId", "task-timeout"],
    ["task:answer", { messageId: "message-503", answer: "Fixture" }, "messageId", "message-503"],
    ["task:ack", { messageId: "message-timeout" }, "messageId", "message-timeout"]
  ] as const)("%s dialogue miss is stable and performs no write", async (command, flags, field, id) => {
    const store = new InMemoryHubStore(createDemoDataset());
    let reads = 0;
    // Inject an absent result at the external store-port seam, leaving core implementations real.
    Object.assign(store, { loadDelegationDialoguePoint: async () => { reads += 1; return { state: "absent" }; } });
    const before = structuredClone(store.snapshot());
    const problem = await refused(() => delegation(store, command, flags));
    expect(problem).toMatchObject({ code: "delegation_not_found", [field]: id, message: "Delegation not found in scope.", retryable: false });
    expect(cliProblemFailure(problem)).toMatchObject({ code: "RESOURCE_NOT_IN_SCOPE", retryable: false });
    expect(reads).toBe(1);
    expect(store.snapshot()).toEqual(before);
  });


  it.each(["lane-503", "lane-timeout"])("answers an unknown --only lane %s as a non-retryable input refusal", async (laneId) => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-fleet-only-unknown-"));
    const manifestPath = join(tempDir, "manifest.json");
    writeFileSync(manifestPath, JSON.stringify({
      schemaVersion: 1,
      kind: "serai-fleet-manifest",
      lanes: [{ laneId: "lane-a", status: "delegated" }]
    }), "utf8");
    try {
      const thrown = await handleDelegationCommand({
        command: "fleet:launch",
        flags: { manifest: manifestPath, only: laneId, surface: "codex" },
        runtimeStore: new InMemoryHubStore(createDemoDataset()),
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        argv: ["node", "hub", "fleet", "launch"],
        flushRuntimeStore: async () => {},
        refreshRuntimeStoreForPoll: async () => {}
      }).then(() => undefined, (error: unknown) => error);
      expect(asCliProblem(thrown)).toMatchObject({ retryable: false });
      expect(asCliProblem(thrown).code).not.toBe("backend_unavailable");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });


});
