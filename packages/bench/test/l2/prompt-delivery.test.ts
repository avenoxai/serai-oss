import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { countTokens } from "@serai/core";
import { afterEach, describe, expect, it } from "vitest";
import { buildL2ExperimentEvent } from "../../src/l2/collect.js";
import { createFakeAdapter } from "../../src/l2/fake-adapter.js";
import { measureL2PromptDelivery, runL2Cells } from "../../src/l2/orchestrator.js";
import { L2_DEFAULT_CAPSULE_RENDERER } from "../../src/l2/types.js";
import type { L2CapsuleRenderer, L2CellBootstrapper, L2TaskSpec } from "../../src/l2/index.js";

const batteryDir = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures");

function task(taskId: string): L2TaskSpec {
  return {
    schemaVersion: 1,
    taskId,
    title: taskId,
    family: "procedure",
    stratum: "quality",
    parity: "workdir",
    prompt: "Create output.txt using the marker.",
    timeoutMinutes: 1,
    markers: ["MARKER-USED"],
    provenance: { kind: "synthetic", sourceRefs: ["test"], adjudicatedBy: "echo", createdAt: "2026-06-01T00:00:00.000Z" },
    expected: { summary: "output exists", checkerModule: "checker.ts" },
    hubSeed: {}
  };
}

describe("measureL2PromptDelivery", () => {
  it("sizes the injected prefix and the whole prompt with the shared estimator", () => {
    const prefix = "Serai scope: Bench bootstrap=complete";
    const prompt = `${prefix}\n\nPreamble\n\nTask body`;
    expect(measureL2PromptDelivery({ prompt, injectedPrefix: prefix, renderer: "shipping" })).toEqual({
      renderer: "shipping",
      injectedChars: prefix.length,
      injectedTokens: countTokens(prefix, "mixed"),
      promptChars: prompt.length,
      promptTokens: countTokens(prompt, "mixed")
    });
  });

  it("records no injection as renderer none with zero injected size", () => {
    expect(measureL2PromptDelivery({ prompt: "Task body" })).toMatchObject({ renderer: "none", injectedChars: 0, injectedTokens: 0, promptChars: 9 });
    expect(measureL2PromptDelivery({ prompt: "Task body", injectedPrefix: "", renderer: "shipping" }).renderer).toBe("none");
  });

  it("never credits an injection whose renderer was not reported with the certifying default", () => {
    expect(measureL2PromptDelivery({ prompt: "x\n\nTask", injectedPrefix: "x" }).renderer).toBe("unreported");
  });

  it("keeps a SessionStart that delivered nothing (a host timeout) as an attempted shipping injection", () => {
    const sessionStart = { outcome: "host-timeout" as const, wallMs: 20_000, hostTimeoutMs: 20_000 };
    expect(measureL2PromptDelivery({ prompt: "Task body", renderer: "shipping", sessionStart })).toEqual({
      renderer: "shipping",
      injectedChars: 0,
      injectedTokens: 0,
      promptChars: 9,
      promptTokens: countTokens("Task body", "mixed"),
      sessionStart
    });
    // Without a renderer the attempt is still never credited with the certifying default.
    expect(measureL2PromptDelivery({ prompt: "Task body", sessionStart }).renderer).toBe("unreported");
  });
});

describe("runL2Cells prompt delivery (HUBREV-P1)", () => {
  let workRoot: string | undefined;

  afterEach(() => {
    if (workRoot) rmSync(workRoot, { recursive: true, force: true });
    workRoot = undefined;
  });

  async function run(input: {
    arms: Array<"hub-off" | "hub-incumbent">;
    capsuleRenderer?: L2CapsuleRenderer;
    bootstrapper?: L2CellBootstrapper;
  }) {
    workRoot = mkdtempSync(join(tmpdir(), "serai-l2-prompt-delivery-"));
    const prompts = new Map<string, string>();
    const result = await runL2Cells({
      runId: "run1",
      tasks: [task("task-pass")],
      batteryDir,
      arms: input.arms,
      reps: 1,
      seed: 1,
      adapter: createFakeAdapter((spec) => {
        prompts.set(spec.workdir, spec.prompt);
        return { steps: [{ type: "write", path: "output.txt", content: "done\n" }] };
      }),
      workRoot,
      concurrency: 1,
      spawnStaggerMs: 0,
      workspaceByArm: { "hub-incumbent": "ws-bench" },
      actorByArm: { "hub-incumbent": "actor-bench" },
      projectForCell: (assignment) => `proj-${assignment.cellId}`,
      ...(input.capsuleRenderer ? { capsuleRenderer: input.capsuleRenderer } : {}),
      ...(input.bootstrapper ? { cellBootstrapper: input.bootstrapper } : {}),
      checkerRunner: async () => ({ success: true, evidence: [] })
    });
    return { result, prompts: [...prompts.values()] };
  }

  it("defaults hubful cells to the shipping renderer and threads an explicit choice", async () => {
    expect(L2_DEFAULT_CAPSULE_RENDERER).toBe("shipping");
    const observed: L2CapsuleRenderer[] = [];
    const bootstrapper: L2CellBootstrapper = async (input) => {
      observed.push(input.capsuleRenderer);
      return {};
    };
    await run({ arms: ["hub-incumbent"], bootstrapper });
    await run({ arms: ["hub-incumbent"], capsuleRenderer: "runner-capsule", bootstrapper });
    expect(observed).toEqual(["shipping", "runner-capsule"]);
  });

  it("measures the exact prompt the adapter received, per arm", async () => {
    const prefix = "SHIPPING SESSIONSTART INJECTION";
    const { result, prompts } = await run({
      arms: ["hub-off", "hub-incumbent"],
      bootstrapper: async () => ({ promptPrefix: prefix, capsuleRenderer: "shipping" })
    });
    const off = result.outcomes.find((cell) => cell.arm === "hub-off")!;
    const on = result.outcomes.find((cell) => cell.arm === "hub-incumbent")!;
    const onPrompt = prompts.find((prompt) => prompt.startsWith(prefix))!;
    const offPrompt = prompts.find((prompt) => !prompt.startsWith(prefix))!;

    expect(on.promptDelivery).toEqual({
      renderer: "shipping",
      injectedChars: prefix.length,
      injectedTokens: countTokens(prefix, "mixed"),
      promptChars: onPrompt.length,
      promptTokens: countTokens(onPrompt, "mixed")
    });
    expect(off.promptDelivery).toEqual({
      renderer: "none",
      injectedChars: 0,
      injectedTokens: 0,
      promptChars: offPrompt.length,
      promptTokens: countTokens(offPrompt, "mixed")
    });
    // The hub arm's prompt is the off-arm-shaped prompt plus the injection and its preamble.
    expect(on.promptDelivery!.promptChars).toBeGreaterThan(off.promptDelivery!.promptChars + prefix.length);
  });

  it("records the bootstrapper's SessionStart outcome on the cell, including a delivery of nothing", async () => {
    const rendered = { outcome: "rendered" as const, wallMs: 4100, adapterAppendTokens: 42 };
    const renderedRun = await run({
      arms: ["hub-incumbent"],
      bootstrapper: async () => ({ promptPrefix: "INJECTED", capsuleRenderer: "shipping", sessionStart: rendered })
    });
    expect(renderedRun.result.outcomes[0]?.promptDelivery).toMatchObject({ renderer: "shipping", injectedChars: 8, sessionStart: rendered });

    const killed = { outcome: "host-timeout" as const, wallMs: 20_000, hostTimeoutMs: 20_000 };
    const killedRun = await run({
      arms: ["hub-incumbent"],
      bootstrapper: async () => ({ capsuleRenderer: "shipping", sessionStart: killed })
    });
    const outcome = killedRun.result.outcomes[0]!;
    expect(outcome.outcome).toBe("success");
    expect(outcome.promptDelivery).toMatchObject({ renderer: "shipping", injectedChars: 0, sessionStart: killed });
    // Nothing was injected, so the agent saw the off-arm-shaped prompt.
    expect(killedRun.prompts[0]?.startsWith("INJECTED")).toBe(false);
  });

  it("omits the measurement when the adapter was never reached", async () => {
    const { result } = await run({
      arms: ["hub-incumbent"],
      bootstrapper: async () => { throw new Error("bootstrap exploded"); }
    });
    expect(result.outcomes[0]?.outcome).toBe("infra-failure");
    expect(Object.hasOwn(result.outcomes[0]!, "promptDelivery")).toBe(false);
  });

  it("persists the measurement in the durable experiment-event metadata", async () => {
    const { result } = await run({
      arms: ["hub-incumbent"],
      bootstrapper: async () => ({ promptPrefix: "INJECTED", capsuleRenderer: "shipping" })
    });
    const outcome = result.outcomes[0]!;
    const event = buildL2ExperimentEvent({
      outcome,
      workspaceId: "ws-bench",
      runId: "run1",
      adapter: "codex",
      battery: "fixtures",
      seed: 1,
      scorerVersion: "checker-v1",
      codeVersion: "abc123",
      tuningVersion: "t1",
      expectedArmCells: 1,
      at: "2026-09-24T00:00:00.000Z",
      completedAt: "2026-09-24T00:01:00.000Z"
    });
    expect(event.metadata?.promptDelivery).toEqual(outcome.promptDelivery);
    expect(Object.hasOwn(event.metadata ?? {}, "measuredSetup")).toBe(false);
    const setup = {
      surface: "codex",
      harnessProfile: { id: "profile-bench", scope: "global" as const, surface: "all", events: ["SessionStart"], rulesDigest: "b".repeat(64) },
      home: { kind: "scratch" as const, files: 0, digest: "c".repeat(64) }
    };
    const pinned = buildL2ExperimentEvent({
      outcome,
      workspaceId: "ws-bench",
      runId: "run1",
      adapter: "codex",
      battery: "fixtures",
      seed: 1,
      scorerVersion: "checker-v1",
      codeVersion: "abc123",
      tuningVersion: "t1",
      measuredSetup: setup,
      expectedArmCells: 1,
      at: "2026-09-24T00:00:00.000Z",
      completedAt: "2026-09-24T00:01:00.000Z"
    });
    expect(pinned.metadata?.measuredSetup).toEqual(setup);
    const unmeasured = buildL2ExperimentEvent({
      outcome: { ...outcome, promptDelivery: undefined },
      workspaceId: "ws-bench",
      runId: "run1",
      adapter: "codex",
      battery: "fixtures",
      seed: 1,
      scorerVersion: "checker-v1",
      codeVersion: "abc123",
      tuningVersion: "t1",
      expectedArmCells: 1,
      at: "2026-09-24T00:00:00.000Z",
      completedAt: "2026-09-24T00:01:00.000Z"
    });
    expect(Object.hasOwn(unmeasured.metadata ?? {}, "promptDelivery")).toBe(false);
  });
});
