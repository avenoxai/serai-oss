import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { commands } from "../src/cli-help.js";
import { isMutationCommand, mutationCommandFor, validateCliCommand } from "../src/cli-problem.js";
import {
  commandVariantFor,
  fallbackDispatchHydrationSections
} from "../src/dispatch/helpers.js";
import { handleFlywheelCommand } from "../src/handlers/flywheel.js";

import type { WiringReport } from "../src/wire.js";
const NOW = "2026-08-23T12:00:00.000Z";
const OLD = "2026-08-01T12:00:00.000Z";
const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const ORCHESTRATOR = "agent_claude_code";

function driftStore(): { store: InMemoryHubStore; delegationId: string } {
  const dataset = createDemoDataset();
  dataset.runs = [];
  dataset.runEvents = [];
  dataset.workflowTasks = [];
  dataset.delegationRecords = [];
  dataset.delegationMessages = [];
  dataset.workflowLiveItems = [];
  dataset.warRoomEvents = [];
  dataset.skillForgeClusters = [];
  dataset.triggerRegistrations = [];
  dataset.scratchpadNotes = [];
  dataset.goalProfiles = [];
  dataset.receipts = [];
  const store = new InMemoryHubStore(dataset);
  const delegated = store.delegateTask({
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ORCHESTRATOR,
    surface: "claude-code",
    assignedActorId: ACTOR,
    assignedSurface: "codex",
    instructions: "Settle the fixture.",
    source: "flywheel-cli-test",
    now: OLD
  });
  store.appendWorkflowTask({
    ...delegated.task,
    status: "succeeded",
    completedAt: NOW,
    updatedAt: NOW
  });
  store.snapshot().workflowLiveItems = [];
  return { store, delegationId: delegated.delegation.id };
}

function handlerInput(store: InMemoryHubStore, flags: Record<string, unknown>, actorId = ACTOR) {
  return {
    command: "reconcile-delegation",
    flags: { surface: "codex", ...flags },
    runtimeStore: store,
    workspaceId: WS,
    projectId: PROJECT,
    actorId,
    argv: ["reconcile-delegation"],
    invokeGovernedTool: async () => ({ decision: "executed" }),
    withDoctorHubRoundTrip: async (wiring: WiringReport) => wiring
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("reconcile-delegation CLI handler", () => {
  it("defaults to dry-run and requires explicit --apply for idempotent settlement", async () => {
    const { store, delegationId } = driftStore();

    const dry = await handleFlywheelCommand(handlerInput(store, {})) as {
      dryRun: boolean;
      found: number;
      settled: number;
    };
    expect(dry).toMatchObject({ dryRun: true, found: 1, settled: 0 });
    expect(store.snapshot().delegationRecords.find((item) => item.id === delegationId)?.status).toBe("waiting_agent");

    const applied = await handleFlywheelCommand(handlerInput(store, { apply: true })) as {
      dryRun: boolean;
      found: number;
      settled: number;
      digest: { summary: { autoSettled: number } };
    };
    expect(applied).toMatchObject({ dryRun: false, found: 1, settled: 1 });
    expect(applied.digest.summary.autoSettled).toBe(1);
    expect(store.snapshot().delegationRecords.find((item) => item.id === delegationId)?.status).toBe("succeeded");

    const replay = await handleFlywheelCommand(handlerInput(store, { apply: true }));
    expect(replay).toMatchObject({ found: 0, settled: 0, receiptIds: [] });
  });

  it("rejects contradictory apply and dry-run flags", async () => {
    const { store } = driftStore();
    await expect(handleFlywheelCommand(handlerInput(store, { apply: true, dryRun: true })))
      .rejects.toThrow(/either --apply or --dryRun/);
  });

  it("classifies apply as a mutation and blocks viewer-backed actors before settlement", async () => {
    const { store, delegationId } = driftStore();

    const hydrationCommand = mutationCommandFor(
      "reconcile-delegation",
      ["reconcile-delegation", "--apply", "--json"]
    );
    expect(hydrationCommand).toBe("reconcile-delegation:apply");
    expect(isMutationCommand(hydrationCommand)).toBe(true);
    await expect(handleFlywheelCommand(handlerInput(store, { apply: true }, "agent_readonly")))
      .rejects.toThrow(/requires write permission to execute reconcile-delegation/);
    expect(store.snapshot().delegationRecords.find((item) => item.id === delegationId)?.status).toBe("waiting_agent");
  });

  it.each([
    ["default dry-run", ["reconcile-delegation", "--json"]],
    ["apply", ["reconcile-delegation", "--apply", "--json"]]
  ] as const)("registers the verb and gives %s a bounded complete hydration diet (G037 class)", (_label, argv) => {
    const commandArgv = [...argv];
    const variant = commandVariantFor("reconcile-delegation", commandArgv);
    const hydrationCommand = mutationCommandFor(variant, commandArgv);
    expect(commands).toContain(variant);
    expect(validateCliCommand("reconcile-delegation", variant, argv, commands)).toBeUndefined();
    expect(fallbackDispatchHydrationSections(hydrationCommand)).toEqual(expect.arrayContaining([
      "execution",
      "receipts",
      "versionLedger",
      "scratchpad",
      "skills",
      "goals",
      "host",
      "capabilities"
    ]));
  });
});
