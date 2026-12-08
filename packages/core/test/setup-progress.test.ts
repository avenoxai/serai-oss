import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  SETUP_STEP_ADVANCE_TOOL,
  SETUP_STEP_SEQUENCE,
  advanceWorkspaceSetupStep,
  createDemoDataset,
  listWorkspaceSetupSteps,
  summarizeSetupActivation
} from "../src/index.js";
import type { HubDataset } from "../src/index.js";
import { InMemoryHubStore, JsonlHubStore, createEmptyDataset } from "../src/store.js";

const NOW = "2026-06-16T12:00:00.000Z";
const LATER = "2026-06-16T12:15:00.000Z";

function freshDataset(): HubDataset {
  const dataset = createDemoDataset();
  dataset.workspaceSetupSteps = [];
  dataset.receipts = [];
  return dataset;
}

describe("workspace setup progress", () => {
  it("materializes the canonical seven-step ladder for a fresh workspace", () => {
    const steps = listWorkspaceSetupSteps(freshDataset(), { workspaceId: "ws_demo" });

    expect(steps).toHaveLength(7);
    expect(steps.map((step) => step.stepKey)).toEqual(SETUP_STEP_SEQUENCE.map((step) => step.key));
    expect(steps.map((step) => step.position)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(steps.every((step) => step.status === "pending")).toBe(true);

    const summary = summarizeSetupActivation(steps);
    expect(summary.total).toBe(7);
    expect(summary.requiredTotal).toBe(4);
    expect(summary.requiredComplete).toBe(0);
    expect(summary.remainingRequired).toEqual([
      "create_project",
      "connect_agent",
      "claim_seat",
      "install_tool"
    ]);
    expect(summary.activationComplete).toBe(false);
  });

  it("advances a step with a receipt and preserves the row across re-advances", () => {
    const store = new InMemoryHubStore(freshDataset());

    const first = store.advanceWorkspaceSetupStep({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      stepKey: "connect_agent",
      now: NOW
    });
    const second = store.advanceWorkspaceSetupStep({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      stepKey: "connect_agent",
      receiptId: "receipt_agent_claim",
      now: LATER
    });

    expect(second.record.id).toBe(first.record.id);
    expect(second.record.createdAt).toBe(NOW);
    expect(second.record.updatedAt).toBe(LATER);
    expect(second.record.completedAt).toBe(LATER);
    expect(second.record.receiptId).toBe("receipt_agent_claim");
    expect(store.snapshot().workspaceSetupSteps).toHaveLength(1);

    const receipt = store.snapshot().receipts.at(-1);
    expect(receipt?.toolName).toBe(SETUP_STEP_ADVANCE_TOOL);
    expect(receipt?.status).toBe("executed");
    expect(receipt?.riskLevel).toBe("write");

    const steps = listWorkspaceSetupSteps(store.snapshot(), { workspaceId: "ws_demo" });
    expect(steps.find((step) => step.stepKey === "connect_agent")).toMatchObject({
      stepKey: "connect_agent",
      position: 2,
      status: "complete",
      completedAt: LATER,
      receiptId: "receipt_agent_claim"
    });
  });

  it("treats optional skips as non-blocking while required steps must complete", () => {
    const store = new InMemoryHubStore(freshDataset());
    for (const stepKey of ["create_project", "connect_agent", "claim_seat", "install_tool"] as const) {
      store.advanceWorkspaceSetupStep({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        stepKey,
        now: NOW
      });
    }
    store.advanceWorkspaceSetupStep({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      stepKey: "first_approval",
      status: "skipped",
      now: LATER
    });

    const summary = summarizeSetupActivation(
      listWorkspaceSetupSteps(store.snapshot(), { workspaceId: "ws_demo" })
    );
    expect(summary.requiredComplete).toBe(4);
    expect(summary.skippedCount).toBe(1);
    expect(summary.remainingRequired).toEqual([]);
    expect(summary.activationComplete).toBe(true);
  });

  it("rejects unknown steps, malformed status, and skipping a required step", () => {
    const dataset = freshDataset();
    expect(() =>
      advanceWorkspaceSetupStep({
        dataset,
        workspaceId: "ws_demo",
        actorId: "agent_codex",
        stepKey: "not_real"
      } as unknown as Parameters<typeof advanceWorkspaceSetupStep>[0])
    ).toThrow(/Unknown setup step/);

    expect(() =>
      advanceWorkspaceSetupStep({
        dataset,
        workspaceId: "ws_demo",
        actorId: "agent_codex",
        stepKey: "first_invoke",
        status: "done"
      } as unknown as Parameters<typeof advanceWorkspaceSetupStep>[0])
    ).toThrow(/Invalid setup step status/);

    expect(() =>
      advanceWorkspaceSetupStep({
        dataset,
        workspaceId: "ws_demo",
        actorId: "agent_codex",
        stepKey: "install_tool",
        status: "skipped"
      })
    ).toThrow(/required and cannot be skipped/);
  });
});

describe("workspace setup progress durability", () => {
  let tempDir: string | undefined;

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  });

  it("replays JSONL setup progress rows and receipts across a reopen", () => {
    tempDir = mkdtempSync(join(tmpdir(), "serai-setup-progress-"));
    const file = join(tempDir, "store.jsonl");

    const writer = new JsonlHubStore(createEmptyDataset(), file);
    writer.appendWorkspace({
      id: "ws_demo",
      name: "Demo",
      slug: "demo",
      ownerId: "user_avenox",
      createdAt: NOW
    });
    writer.appendProject({
      id: "proj_serai",
      workspaceId: "ws_demo",
      ownerId: "user_avenox",
      name: "Serai",
      slug: "serai",
      createdAt: NOW
    });
    writer.appendActor({
      id: "agent_codex",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      ownerId: "user_avenox",
      surface: "codex",
      label: "Codex",
      runtimeFamily: "coding-agent",
      connectionMode: "cli",
      capabilities: [],
      displayName: "Codex"
    });
    writer.advanceWorkspaceSetupStep({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      stepKey: "create_project",
      now: NOW
    });

    const reopened = new JsonlHubStore(createEmptyDataset(), file);
    expect(reopened.snapshot().workspaceSetupSteps).toHaveLength(1);
    expect(reopened.snapshot().workspaceSetupSteps[0]).toMatchObject({
      workspaceId: "ws_demo",
      stepKey: "create_project",
      status: "complete",
      completedAt: NOW
    });
    expect(reopened.snapshot().receipts).toHaveLength(1);

    const steps = listWorkspaceSetupSteps(reopened.snapshot(), { workspaceId: "ws_demo" });
    expect(steps.find((step) => step.stepKey === "create_project")?.status).toBe("complete");
  });
});
