import { describe, expect, it } from "vitest";
import { CODEX_FLEET_REASONING_EFFORTS } from "@serai/core";

import { buildL2AgentRunSpec } from "../../src/l2/arms.js";
import { L2_AGENT_DEFAULTS, type L2TaskSpec } from "../../src/l2/types.js";

// FW-L8-c. L2_AGENT_DEFAULTS is the single statement of the L2 agent-under-test default: apps/cli
// imports it instead of restating it, so the CLI's listing verb and its dry-run plan can no longer
// advertise different efforts. These guards pin that the value stays spawnable (codex only accepts
// the six efforts core enumerates) and that the run-spec builder actually applies it.

const task: L2TaskSpec = {
  schemaVersion: 1,
  taskId: "l2-agent-defaults-fixture",
  title: "Agent defaults fixture",
  family: "fact-recall",
  stratum: "presence",
  parity: "hub-only",
  prompt: "Write the answer into output.txt.",
  timeoutMinutes: 1,
  markers: ["AGENT-DEFAULTS-MARKER"],
  provenance: {
    kind: "synthetic",
    sourceRefs: ["test"],
    adjudicatedBy: "echo",
    createdAt: "2026-06-01T00:00:00.000Z"
  },
  expected: { summary: "output exists", checkerModule: "checker.ts" },
  hubSeed: {}
};

describe("L2_AGENT_DEFAULTS", () => {
  it("names a reasoning effort codex actually accepts", () => {
    // A typo or a retired tier here fails every live cell at spawn time, not at review time.
    expect(CODEX_FLEET_REASONING_EFFORTS as readonly string[]).toContain(L2_AGENT_DEFAULTS.reasoningEffort);
  });

  it("names a non-empty gpt model id", () => {
    expect(L2_AGENT_DEFAULTS.model).toMatch(/^gpt-[a-z0-9.-]+$/);
  });

  it("is frozen, so a caller cannot mutate the shared default for every later cell", () => {
    expect(Object.isFrozen(L2_AGENT_DEFAULTS)).toBe(true);
  });
});

describe("buildL2AgentRunSpec agent defaults", () => {
  it("applies both defaults when the caller passes neither", () => {
    const spec = buildL2AgentRunSpec({
      arm: "hub-off",
      task,
      workdir: "/tmp/l2-agent-defaults-fixture"
    });

    expect(spec.model).toBe(L2_AGENT_DEFAULTS.model);
    expect(spec.reasoningEffort).toBe(L2_AGENT_DEFAULTS.reasoningEffort);
  });

  it("lets an explicit model and effort win over the defaults", () => {
    const spec = buildL2AgentRunSpec({
      arm: "hub-off",
      task,
      workdir: "/tmp/l2-agent-defaults-fixture",
      model: "gpt-6-astra-preview",
      reasoningEffort: "low"
    });

    expect(spec.model).toBe("gpt-6-astra-preview");
    expect(spec.reasoningEffort).toBe("low");
    // The override must not have leaked back into the shared constant.
    expect(L2_AGENT_DEFAULTS.reasoningEffort).not.toBe("low");
  });

  it("falls back per field: an explicit effort alone still takes the default model", () => {
    const spec = buildL2AgentRunSpec({
      arm: "hub-off",
      task,
      workdir: "/tmp/l2-agent-defaults-fixture",
      reasoningEffort: "max"
    });

    expect(spec.model).toBe(L2_AGENT_DEFAULTS.model);
    expect(spec.reasoningEffort).toBe("max");
  });
});
