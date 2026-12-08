import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { evaluateHookEvent } from "../src/harness.js";
import { classifyHarnessPreTool, defaultHarnessEnforcementConfig } from "../src/harness-enforcement.js";
import { CONNECT_VERIFICATION_TASK, hookReceiptProvenance } from "../src/receipt.js";

const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const };
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-09-01T12:00:00Z")); });
afterEach(() => vi.useRealTimers());

describe("hook receipt provenance", () => {
  it.each([
    ["SessionStart", "real project work", { eventName: "SessionStart", surface: "codex" }],
    ["SessionStart", CONNECT_VERIFICATION_TASK, { eventName: "SessionStart", surface: "codex", connectVerification: true }],
    ["UserPromptSubmit", "real project work", { eventName: "UserPromptSubmit", surface: "codex" }]
  ] as const)("stamps real %s evaluation for task %s", (eventName, task, hook) => {
    const evaluation = evaluateHookEvent(createDemoDataset(), {
      ...scope, eventName, task, usedCitationIds: ["citation_provenance"], retrievalReceiptId: "retrieval_provenance"
    });
    expect(evaluation.receipt?.metadata?.hook).toEqual(hook);
    expect(evaluation.receipt?.metadata?.usedCitationIds).toEqual(["citation_provenance"]);
    expect(evaluation.receipt?.metadata?.retrievalReceiptId).toBe("retrieval_provenance");
    expect(evaluation.receipt).not.toHaveProperty("input");
    expect(evaluation.receipt?.metadata?.hook).not.toHaveProperty("task");
    expect(evaluation.receipt?.metadata?.hook).not.toHaveProperty("toolInput");
  });

  it("preserves quick enforcement metadata on its real writer", () => {
    const decision = classifyHarnessPreTool(createDemoDataset(), {
      ...scope, eventName: "PreToolUse", toolName: "Write", toolInput: { file_path: "/repo/.agents/skills/release/SKILL.md" }
    }, { ...defaultHarnessEnforcementConfig, mode: "binding", guardSkillWrites: true });
    expect(decision.receipt?.metadata).toMatchObject({
      hook: { eventName: "PreToolUse", surface: "codex" },
      auditRoute: "harness.quick_pretool", harnessDecisionCategory: "skill-write-guard"
    });
    expect(decision.receipt?.metadata?.toolInputHash).toEqual(expect.any(String));
  });

  it("omits unavailable surface and matches only the exact verification task", () => {
    expect(hookReceiptProvenance({ eventName: "Stop", task: `${CONNECT_VERIFICATION_TASK} extra` })).toEqual({ hook: { eventName: "Stop" } });
  });
});
