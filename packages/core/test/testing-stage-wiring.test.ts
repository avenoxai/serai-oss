import { describe, expect, it } from "vitest";
import { buildContextBundle } from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createHarnessProfile } from "../src/harness.js";
import { scratchpadSessionStartNote } from "../src/scratchpad.js";
import type { AgentHarnessProfile } from "../src/types.js";

/**
 * End-to-end wiring for the internal-testing stage: the durable harness-profile flag has to
 * survive the whole path an agent actually travels — profile row → context bundle → the
 * session-start text every surface injects. A unit-green renderer with a broken bundle hop
 * would inject nothing and look fine.
 *
 * resolveActiveMode (which the bundle reuses to find the governing profile) matches surface
 * EXACTLY, and the demo profiles are surface "all"/"mcp" — so a surface:"codex" profile is the
 * only match for the ws_demo/proj_serai/codex scope used here.
 */
function seedTestingStage(
  dataset: ReturnType<typeof createDemoDataset>,
  testingStage: AgentHarnessProfile["rules"]["testingStage"]
) {
  const profile = createHarnessProfile({ workspaceId: "ws_demo", projectId: "proj_serai", surface: "codex" });
  profile.rules.testingStage = testingStage;
  dataset.harnessProfiles.push(profile);
  return profile;
}

const base = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const,
  task: "wire the testing stage"
};

describe("testing stage → context bundle", () => {
  it("omits the field entirely when no profile opted in", () => {
    const bundle = buildContextBundle(createDemoDataset(), base);
    expect(bundle.testingStage).toBeUndefined();
  });

  it("omits the field when a profile carries the rules but disabled", () => {
    const dataset = createDemoDataset();
    seedTestingStage(dataset, { enabled: false, label: "hub v1" });
    expect(buildContextBundle(dataset, base).testingStage).toBeUndefined();
  });

  it("boots the resolved stage at zero pressure when the context frame has no session activity", () => {
    const dataset = createDemoDataset();
    seedTestingStage(dataset, { enabled: true, label: "hub v1", minNotesPerSession: 3, nudgeEveryNToolCalls: 5 });
    expect(buildContextBundle(dataset, base).testingStage).toEqual({
      enabled: true,
      label: "hub v1",
      minNotesPerSession: 0,
      nudgeEveryNToolCalls: 5,
      source: "profile"
    });
  });

  it("clamps out-of-range cadence while keeping context-boot note pressure at zero", () => {
    const dataset = createDemoDataset();
    seedTestingStage(dataset, { enabled: true, minNotesPerSession: 99, nudgeEveryNToolCalls: 0 });
    expect(buildContextBundle(dataset, base).testingStage).toMatchObject({
      minNotesPerSession: 0,
      nudgeEveryNToolCalls: 1
    });
  });

  it("does not leak the stage to a different workspace's bundle", () => {
    const dataset = createDemoDataset();
    seedTestingStage(dataset, { enabled: true });
    const foreign = buildContextBundle(dataset, { ...base, workspaceId: "ws_demo", projectId: "proj_avenoxos" });
    expect(foreign.testingStage).toBeUndefined();
  });
});

describe("testing stage → session-start injection", () => {
  it("upgrades the injected note from one line to the full briefing", () => {
    const dataset = createDemoDataset();
    const off = buildContextBundle(dataset, base);
    const offNote = scratchpadSessionStartNote({
      transport: "cli",
      env: {},
      ...(off.testingStage ? { testingStage: off.testingStage } : {})
    })!;

    seedTestingStage(dataset, { enabled: true, minNotesPerSession: 3 });
    const on = buildContextBundle(dataset, base);
    const onNote = scratchpadSessionStartNote({
      transport: "cli",
      env: {},
      ...(on.testingStage ? { testingStage: on.testingStage } : {})
    })!;

    expect(offNote.split("\n")).toHaveLength(1);
    expect(onNote.split("\n").length).toBeGreaterThan(5);
    expect(onNote).toContain("INTERNAL TESTING STAGE");
    expect(onNote).toBe([
      "INTERNAL TESTING STAGE: this hub is under active internal test and you are the instrument. Reporting friction is part of the task, not an aside.",
      "Log it the moment it happens — do not batch to the end of the session, you will forget the specifics that make a report actionable:",
      "- a hub call that failed, hung, or returned something you did not expect",
      "- a verb/tool/flag you had to guess at, retry, or look up because the error did not say",
      "- anything that cost you an extra step, an extra round-trip, or an extra thought",
      "- a missing capability you expected the hub to have",
      "- something that worked unusually well (praise is signal too — it says what to keep)",
      'Write: hub scratchpad write --kind <friction|bug|improvement|idea|praise> --area "<hub part>" --content "<note>"',
      'Failed tool: hub report-tool-issue --tool "<native-or-MCP identifier>" --content "<what happened>"',
      "Log every instance; there is no per-session target. Be specific and blunt: exact call, exact error, what you expected. Surface, agent type, and session are recorded automatically — no need to restate them."
    ].join("\n"));
  });
});
