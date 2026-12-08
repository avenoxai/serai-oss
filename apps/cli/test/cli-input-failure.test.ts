import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDemoDataset, InMemoryHubStore, type ImportSurface } from "@serai/core";
import * as validators from "../src/cli-validators.js";
import { asCliProblem, cliProblemFailure, renderCliProblem } from "../src/cli-problem.js";
import { handleCrewCommand } from "../src/handlers/crew.js";
import { handleDelegationCommand } from "../src/handlers/delegation.js";
import { handleGovernanceCommand } from "../src/handlers/governance.js";
import { handleIntakeCommandWithPersistence } from "../src/handlers/intake.js";
import { handleMemoryCommand } from "../src/handlers/memory.js";
import { handleModeCommand } from "../src/handlers/mode.js";
import { handleRunsCommand } from "../src/handlers/runs.js";
import { handleScratchpadCommandWithPersistence } from "../src/handlers/scratchpad.js";
import { handleSkillsCommand } from "../src/handlers/skills.js";

const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  return { ...scope, runtimeStore: new InMemoryHubStore(createDemoDataset()) };
}
const unexpectedCall = async (): Promise<never> => { throw new Error("Validation must precede execution"); };

async function refusal(run: () => unknown | Promise<unknown>, value: string, code: string) {
  const error = await Promise.resolve().then(run).then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(Error);
  const problem = asCliProblem(error);
  expect(problem.message).toContain(value);
  expect(problem.retryable).toBe(false);
  expect(cliProblemFailure(problem)).toMatchObject({ code, retryable: false });
  // Render normalizes once more; classification and recovery must survive the real final seam.
  const output = renderCliProblem(problem, { json: true, write: () => undefined, setExitCode: () => undefined });
  const rendered = JSON.parse(output);
  expect(rendered.error.message).toContain(value);
  expect(rendered.failure).toMatchObject({ code, retryable: false });
  expect(rendered.failure.recovery).not.toMatch(/retry|temporarily unavailable|doctor/i);
}

describe("CLI producer input failures retain their final canonical classification", () => {
  it.each(["ref-503", "service unavailable", "ECONNRESET", "timeout"])("rejects enum content %s before writes", async (value) => {
    const cases: Array<() => unknown | Promise<unknown>> = [
      () => handleModeCommand({ ...fixture(), command: "mode:set", flags: { name: value }, invokeGovernedCliTool: unexpectedCall }),
      ...[{ face: value }, { kind: value }, { severity: value }].map(flags => () =>
        handleIntakeCommandWithPersistence({ ...fixture(), flags: { content: "note", surface: "codex", ...flags }, flushRuntimeStore: unexpectedCall })),
      ...[{ kind: value }, { severity: value }].map(flags => () =>
        handleScratchpadCommandWithPersistence({ ...fixture(), argv: ["scratchpad", "write"], flags: { content: "note", surface: "codex", ...flags }, flushRuntimeStore: unexpectedCall })),
      ...[{ resourceKind: value }, { resourceKind: "Tool", actionFamily: value }].map(flags => () =>
        handleGovernanceCommand({ ...fixture(), command: "policy-rule-upsert", flags: { ruleKey: "k", cedarPolicy: "forbid(principal, action, resource);", ...flags } })),
      () => handleGovernanceCommand({ ...fixture(), command: "approvals", flags: { status: value }, statusFlagProvided: true }),
      () => handleMemoryCommand({ ...fixture(), command: "memory:record", argv: ["memory", "record", "--operation", value], flags: { operation: value }, invokeGovernedCliTool: unexpectedCall }),
      () => handleRunsCommand({ ...fixture(), command: "schedules-pause", argv: ["schedules", "pause", "--status", value], flags: { scheduleId: "schedule_1", status: value }, invokeGovernedTool: unexpectedCall, withDoctorHubRoundTrip: async wiring => wiring })
    ];
    for (const run of cases) await refusal(run, value, "UNSUPPORTED_ENUM_VALUE");
  });

  it.each(["ref-503", "service unavailable", "ECONNRESET", "timeout"])("rejects skill enum content %s", async value => {
    const homeDir = mkdtempSync(join(tmpdir(), "serai-cli-input-")); roots.push(homeDir);
    for (const candidate of [
      { command: "enrichment-feedback", argv: [], flags: { trace: "trace_1", verdict: value } },
      { command: "enrichment-feedback", argv: [], flags: { trace: "trace_1", verdict: "useful", component: value } },
      { command: "skill:rate", argv: ["skill", "rate", "my-slug", value], flags: {} }
    ]) {
      await refusal(() => handleSkillsCommand({
        ...fixture(), ...candidate, flags: { homeDir, ...candidate.flags },
        requireActorForCommand: actorId => { if (!actorId) throw new Error("Actor required"); return actorId; },
        assertImportSurface: surface => surface as ImportSurface,
        persistSkillForgeEvaluation: result => result, flushRuntimeStore: unexpectedCall
      }), value, "UNSUPPORTED_ENUM_VALUE");
    }
  });

  it.each(["503", "ECONNRESET", "timeout"])("keeps an invalid clock and scoped project miss %s nonretryable", async value => {
    await refusal(() => handleGovernanceCommand({ ...fixture(), command: "approval:deny-stale", flags: { reason: "stale", olderThanDays: 1, now: value } }), value, "INVALID_TOOL_INPUT");
    await refusal(() => handleCrewCommand({ ...fixture(), projectId: value, command: "crew", flags: { surface: "cli", lifecycle: "session-start", limit: 10 } }), value, "PROJECT_NOT_IN_WORKSPACE");
  });

  it.each(["ref-503", "ECONNRESET", "timeout"])("classifies a genuinely absent local file %s", async name => {
    const projectRoot = mkdtempSync(join(tmpdir(), "serai-cli-input-path-")); roots.push(projectRoot);
    await refusal(() => handleDelegationCommand({
      ...fixture(), command: "fleet:plan", argv: ["fleet", "plan"], flags: { file: `${name}.json`, projectRoot, surface: "codex" },
      flushRuntimeStore: unexpectedCall, refreshRuntimeStoreForPoll: unexpectedCall
    }), name, "INVALID_TOOL_INPUT");
    mkdirSync(join(projectRoot, "directory.json"));
    await expect(handleDelegationCommand({
      ...fixture(), command: "fleet:plan", argv: ["fleet", "plan"], flags: { file: "directory.json", projectRoot, surface: "codex" },
      flushRuntimeStore: unexpectedCall, refreshRuntimeStoreForPoll: unexpectedCall
    })).rejects.toMatchObject({ code: "EISDIR" });
  });

  it.each([
    [Object.assign(new Error("connection reset"), { code: "ECONNRESET" }), "STORE_TEMPORARILY_UNAVAILABLE"],
    [Object.assign(new Error("request deadline"), { name: "TimeoutError" }), "DEADLINE_EXCEEDED"]
  ])("preserves a genuine transport failure %s", (error, code) => {
    const problem = asCliProblem(error);
    expect(problem.retryable).toBe(true);
    expect(cliProblemFailure(problem)).toMatchObject({ code, retryable: true });
    const output = renderCliProblem(problem, { json: true, write: () => undefined, setExitCode: () => undefined });
    expect(JSON.parse(output).failure).toMatchObject({ code, retryable: true });
  });
});

describe("CLI enum assertions keep an echoed caller value from reading as an outage", () => {
  const assertions: Array<[string, (value: string) => unknown]> = [
    ["surface", validators.assertSurface],
    ["risk", validators.assertRisk],
    ["trigger kind", validators.assertTriggerKind],
    ["schedule target kind", validators.assertWorkflowScheduleTargetKind],
    ["versioned resource kind", validators.assertVersionedResourceKind],
    ["dataset status", validators.assertDatasetStatus],
    ["operation status", validators.assertOperationStatus],
    ["operation dataset link role", validators.assertOperationDatasetLinkRole]
  ];
  it.each(["ref-503", "service unavailable", "ECONNRESET", "timeout"])("answers %s as a non-retryable enum refusal", async (value) => {
    for (const [, assertion] of assertions) await refusal(() => assertion(value), value, "UNSUPPORTED_ENUM_VALUE");
  });
});
