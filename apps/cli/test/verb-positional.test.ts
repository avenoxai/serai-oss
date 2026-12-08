import { describe, expect, it, vi } from "vitest";

import { CAPABILITY_CARDS, createDemoDataset, InMemoryHubStore } from "@serai/core";
import { asCliProblem } from "../src/cli-problem.js";
import { handleCoachCommand } from "../src/handlers/coach.js";
import { handleDatasetsCommand } from "../src/handlers/datasets.js";
import { handleOperationsCommand } from "../src/handlers/operations.js";
import { locateVerbTokens, positionalAfterVerb, verbArgvStart } from "../src/dispatch/verb-argv.js";

// 2026-09 bug class (GPF-B B7, review MAJOR-1): handlers read their positional at a FIXED argv
// index (argv[2], "the verb is two tokens"). oclif hands a handler the raw argv, so the canonical
// colon spelling `hub operation:link-dataset --dataset growth` put a flag's VALUE at argv[2] and it
// became the target of a governed write, while `hub operation:brief growth-ops` refused a present
// id. Every handler now locates the verb by token through one helper.

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";

describe("locateVerbTokens / verbArgvStart", () => {
  it.each([
    ["colon token", "memory:delete", ["memory:delete", "mem_1"], { begin: 0, end: 1 }],
    ["spaced parent form", "memory:delete", ["memory", "delete", "mem_1"], { begin: 0, end: 2 }],
    ["flat verb", "join", ["join", "code-1"], { begin: 0, end: 1 }],
    ["dashed verb", "skill-get", ["skill-get", "deploy-check"], { begin: 0, end: 1 }],
    ["spaced form of a dashed parent", "skill-improvements:list", ["skill-improvements", "list", "--json"], { begin: 0, end: 2 }],
    ["spaced form of a dashed verb", "task-complete", ["task", "complete", "task_1"], { begin: 0, end: 2 }],
    ["leading boolean flag", "operation:brief", ["--json", "operation", "brief", "growth-ops"], { begin: 1, end: 3 }],
    ["leading value flag", "operation:brief", ["--workspace", "ws_demo", "operation:brief", "growth-ops"], { begin: 2, end: 3 }],
    ["a positional that repeats the sub-verb name", "memory:delete", ["memory", "delete", "delete"], { begin: 0, end: 2 }]
  ] as const)("locates the verb for the %s", (_shape, command, argv, expected) => {
    expect(locateVerbTokens(argv, command)).toEqual(expected);
    expect(verbArgvStart(argv, command)).toBe(expected.end);
  });

  it.each([
    ["an alias label the argv never spells", "log", ["worklog", "append", "log"]],
    ["an empty argv", "memory:delete", []],
    ["a partial parent only", "skill:find", ["skill", "deploy"]]
  ] as const)("reports no verb for %s and treats the start as one token", (_shape, command, argv) => {
    expect(locateVerbTokens(argv, command)).toBeUndefined();
    expect(verbArgvStart(argv, command)).toBe(1);
  });
});

describe("positionalAfterVerb", () => {
  it.each([
    ["task:answer", ["task", "answer", "msg_1"], "msg_1"],
    ["task:answer", ["task:answer", "msg_1"], "msg_1"],
    ["fleet:status", ["fleet", "status", "manifest.json"], "manifest.json"],
    ["lane:note", ["lane", "note", "checked in"], "checked in"],
    ["lane:note", ["lane:note", "checked in"], "checked in"],
    ["vault:connect", ["vault:connect", "https://example.invalid/repo.git"], "https://example.invalid/repo.git"],
    ["join", ["join", "code-1", "--json"], "code-1"],
    // The sub-verb token itself is never a positional (the old flat-index reader returned "import").
    ["recipes:import", ["recipes", "import", "--json", "recipe.yaml"], undefined],
    ["context", ["context", "--json", "ignored"], undefined]
  ] as const)("reads %s %j as %j", (command, argv, expected) => {
    expect(positionalAfterVerb(argv, command)).toBe(expected);
  });

  it.each([
    ["colon", ["operation:link-dataset", "--dataset", "growth"]],
    ["spaced", ["operation", "link-dataset", "--dataset", "growth"]]
  ] as const)("never reads past a flag into its value (%s)", (_shape, argv) => {
    expect(positionalAfterVerb(argv, "operation:link-dataset")).toBeUndefined();
  });

  it("reads a later positional by offset on both spellings", () => {
    expect(positionalAfterVerb(["skill:rate", "deploy-check", "misled"], "skill:rate", 1)).toBe("misled");
    expect(positionalAfterVerb(["skill", "rate", "deploy-check", "misled"], "skill:rate", 1)).toBe("misled");
  });
});

function operationsInput(command: string, argv: string[], flags: Record<string, unknown> = {}) {
  const invoke = vi.fn(async (_toolName: string, toolInput: Record<string, unknown>) => ({ accepted: true, toolInput }));
  return {
    invoke,
    input: {
      command,
      argv,
      flags: { limit: 16, ...flags },
      runtimeStore: new InMemoryHubStore(createDemoDataset()),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      invokeGovernedCliTool: invoke
    }
  };
}

describe("hub operation:* positional", () => {
  it.each([
    ["spaced", ["operation", "brief", "fixture-unknown-op"]],
    ["colon", ["operation:brief", "fixture-unknown-op"]]
  ] as const)("reads the brief target on the %s spelling", async (_shape, argv) => {
    const { input } = operationsInput("operation:brief", [...argv, "--json"]);
    // Reaching the lookup proves the positional was read; the fixture slug does not exist.
    await expect(handleOperationsCommand(input)).rejects.toThrow(/fixture-unknown-op/);
  });

  it.each([
    ["operation:update", "hub.operation_update", {}],
    ["operation:set-status", "hub.operation_set_status", { status: "paused" }],
    ["operation:link-dataset", "hub.operation_link_dataset", { dataset: "growth" }],
    ["operation:cycle-open", "hub.operation_cycle_open", {}]
  ] as const)("targets the typed operation in governed %s on both spellings", async (command, toolName, flags) => {
    const sub = command.slice(command.indexOf(":") + 1);
    const flagArgv = Object.entries(flags).flatMap(([name, value]) => [`--${name}`, String(value)]);
    for (const head of [["operation", sub], [command]]) {
      const { input, invoke } = operationsInput(command, [...head, "growth-ops", ...flagArgv], flags);
      await handleOperationsCommand(input);
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(invoke.mock.calls[0]?.[0]).toBe(toolName);
      expect(invoke.mock.calls[0]?.[1]).toMatchObject({ operationRef: "growth-ops" });
    }
  });

  it.each([
    ["operation:link-dataset", { dataset: "growth" }],
    ["operation:set-status", { status: "paused" }]
  ] as const)("never makes a flag value the target of governed %s when the id is missing", async (command, flags) => {
    const flagArgv = Object.entries(flags).flatMap(([name, value]) => [`--${name}`, String(value)]);
    const { input, invoke } = operationsInput(command, [command, ...flagArgv], flags);
    await expect(handleOperationsCommand(input)).rejects.toThrow(/requires an operation id or slug/);
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe("hub dataset:* positional", () => {
  it.each([
    ["spaced", ["dataset", "describe", "fixture-unknown-dataset"]],
    ["colon", ["dataset:describe", "fixture-unknown-dataset"]]
  ] as const)("reads the describe target on the %s spelling", async (_shape, argv) => {
    const { input } = operationsInput("dataset:describe", [...argv, "--json"]);
    await expect(handleDatasetsCommand(input)).rejects.toMatchObject({
      message: "Dataset not found in scope.",
      code: "dataset_not_found",
      dataset: "fixture-unknown-dataset"
    });
  });

  it.each([
    ["spaced", ["dataset", "update", "growth-metrics", "--name", "Renamed"]],
    ["colon", ["dataset:update", "growth-metrics", "--name", "Renamed"]]
  ] as const)("targets the typed dataset in governed dataset:update (%s)", async (_shape, argv) => {
    const { input, invoke } = operationsInput("dataset:update", [...argv], { name: "Renamed" });
    await handleDatasetsCommand(input);
    expect(invoke).toHaveBeenCalledWith("hub.dataset_update", expect.objectContaining({ datasetRef: "growth-metrics", name: "Renamed" }));
  });

  it("never makes a flag value the target of governed dataset:update", async () => {
    const { input, invoke } = operationsInput("dataset:update", ["dataset:update", "--name", "Renamed"], { name: "Renamed" });
    await expect(handleDatasetsCommand(input)).rejects.toThrow(/requires a dataset id or slug/);
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe("hub coach:card positional", () => {
  const slug = CAPABILITY_CARDS[0]!.slug;
  const coach = (argv: string[]) => handleCoachCommand({
    command: "coach:card",
    argv,
    flags: {},
    runtimeStore: new InMemoryHubStore(createDemoDataset()),
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR
  }) as { card: { slug: string } };

  it.each([
    ["spaced", ["coach", "card", slug, "--json"]],
    ["colon", ["coach:card", slug, "--json"]]
  ] as const)("reads the card slug on the %s spelling", (_shape, argv) => {
    expect(coach([...argv]).card.slug).toBe(slug);
  });

  it("asks for a slug instead of treating a flag as one", () => {
    expect(() => coach(["coach:card", "--workspace", WS])).toThrow(/coach card requires a slug/);
  });
});

// The failure envelope runs the thrown message through the transient classifier, so a miss that
// repeated the requested ref let the ref decide the verdict: `dataset-timeout-metrics` was answered
// as backend_unavailable / retryable, and a caller retried a miss that can never succeed.
describe("hub lookup misses keep a fixed message", () => {
  const refs = ["fixture-timeout-ref", "ref-503", "service unavailable", "ECONNRESET"];

  it.each(refs)("dataset:describe answers %s as a non-retryable dataset_not_found", async (ref) => {
    const { input } = operationsInput("dataset:describe", ["dataset:describe", ref, "--json"]);
    const thrown = await handleDatasetsCommand(input).then(() => undefined, (error: unknown) => error);
    expect(asCliProblem(thrown)).toMatchObject({
      code: "dataset_not_found",
      message: "Dataset not found in scope.",
      dataset: ref,
      retryable: false
    });
  });

  it.each(refs)("coach:card answers %s as a non-retryable coach_card_not_found", (ref) => {
    let thrown: unknown;
    try {
      handleCoachCommand({
        command: "coach:card",
        argv: ["coach:card", ref],
        flags: {},
        runtimeStore: new InMemoryHubStore(createDemoDataset()),
        workspaceId: WS,
        projectId: PROJECT,
        actorId: ACTOR
      });
    } catch (error) {
      thrown = error;
    }
    expect(asCliProblem(thrown)).toMatchObject({
      code: "coach_card_not_found",
      message: "Coach capability card not found.",
      slug: ref,
      retryable: false
    });
  });
});
