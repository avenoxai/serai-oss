import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { HubStore } from "@serai/core";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("workflow lease capability provenance at MCP read isolation", () => {
  let root: string;
  let store: (HubStore & { close?: () => void }) | undefined;
  let context: typeof import("../src/server-context.js");
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "serai-mcp-lease-"));
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    vi.stubEnv("SERAI_MCP_SURFACE", "mcp");
    vi.stubEnv("SERAI_STORE_MODE", "sqlite");
    vi.stubEnv("SERAI_STORE_PATH", join(root, "store.sqlite"));
    vi.stubEnv("SERAI_SQLITE_CREATE_IF_MISSING", "1");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime("2026-10-09T12:00:00.000Z");
    context = await import("../src/server-context.js");
    const { registerWorkflowsTools } = await import("../src/tools/workflows.js");
    registerWorkflowsTools();
  }, 60_000);
  afterAll(() => {
    store?.close?.();
    if (root) rmSync(root, { recursive: true, force: true });
  });
  it("preserves the real SQLite claim guarantee and expired linked state through an isolated memory read", async () => {
    store = context.getRuntimeStore();
    expect(store.capabilities).toMatchObject({ backendKind: "sqlite", workflowClaimAtomicity: "local-file-linearizable" });
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "mcp" as const };
    const delegated = store.delegateTask({ ...scope, instructions: "Inspect a durable abandoned MCP task", assignedActorId: scope.actorId });
    const claimed = store.claimWorkflowTask({ ...scope, taskId: delegated.task.id, leaseSeconds: 60 });
    vi.setSystemTime("2026-10-09T12:01:00.000Z");

    const entry = context.toolLoader.getEntry("hub_get_workflow_task")!;
    let readBackend: string | undefined;
    const response = await context.executeToolEntry("hub_get_workflow_task", {
      ...entry,
      handler: async (input, handlerContext) => {
        readBackend = handlerContext?.store.capabilities.backendKind;
        expect(handlerContext?.sourceBackendCapabilities).toEqual(store!.capabilities);
        return entry.handler(input, handlerContext);
      }
    }, { ...scope, taskId: delegated.task.id });
    expect(readBackend, JSON.stringify(response)).toBe("in-memory");
    const result = JSON.parse(response.content[0].text);
    expect(result.recovery).toMatchObject({
      taskStatus: "running",
      lease: { state: "expired", owned: false, recoveryAction: "reclaim", claimAtomicity: "local-file-linearizable" },
      run: { id: delegated.task.runId, status: "running" }, delegation: { id: delegated.delegation.id, status: "running" }
    });
    expect(JSON.stringify(result.recovery)).not.toContain(claimed.task.claimToken!);

    const listEntry = context.toolLoader.getEntry("hub_list_workflow_tasks")!;
    const listResponse = await context.executeToolEntry("hub_list_workflow_tasks", listEntry, { ...scope, status: ["running"] });
    const listed = JSON.parse(listResponse.content[0].text);
    expect(listed.projection).toBe("compact");
    expect(listed.tasks.find((task: { id: string }) => task.id === delegated.task.id)?.recovery).toEqual(result.recovery);
  });
});
