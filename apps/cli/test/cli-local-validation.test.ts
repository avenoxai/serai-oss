import { describe, expect, it, vi } from "vitest";

import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { localCliCommandSpecs } from "../src/cli-required-flags.js";
import { parseNumericMap, parseSourceWeightOverrides, parseStrictIsoTimestamp, preflightCliArguments } from "../src/cli-validators.js";
import { runHub } from "./cli-subprocess-helpers.js";
import { handleMemoryCommand } from "../src/handlers/memory.js";
import { asCliProblem, CliInputError, cliProblemFailure } from "../src/cli-problem.js";
import {
  buildCommandHelpPayload,
  renderCommandHelp
} from "../src/cli-help.js";

const UUID = "11111111-1111-4111-8111-111111111111";

const FLAG_CATALOG = [
  { name: "actor", description: "Actor id." },
  { name: "aliases", description: "Memory aliases." },
  { name: "apiKey", description: "Unrelated global flag." },
  { name: "approval", description: "Approval id." },
  { name: "audience", description: "Memory audience." },
  { name: "content", description: "Content body." },
  { name: "confidence", description: "Memory confidence." },
  { name: "crewId", description: "Memory crew." },
  { name: "decision", description: "Approval decision." },
  { name: "diagnostics", description: "Completion diagnostics JSON." },
  { name: "input", description: "JSON input." },
  { name: "idempotencyKey", description: "Replay key." },
  { name: "json", description: "Emit JSON." },
  { name: "kind", description: "Scratchpad note kind." },
  { name: "maxAudience", description: "Memory audience ceiling." },
  { name: "memoryPriors", description: "Memory prior rows." },
  { name: "namespace", description: "Memory namespace." },
  { name: "note", description: "Progress note body." },
  { name: "operation", description: "Memory operation." },
  { name: "project", description: "Project id." },
  { name: "resourceId", description: "Resource id." },
  { name: "rationale", description: "Memory rationale." },
  { name: "reason", description: "Reason." },
  { name: "runStatus", description: "Run status." },
  { name: "subject", description: "Subject." },
  { name: "sourceReceipt", description: "Evidence receipts." },
  { name: "stableEntityRef", description: "Stable entity reference." },
  { name: "surface", description: "Agent surface." },
  { name: "taskId", description: "Task id." },
  { name: "validAt", description: "World-validity start." },
  { name: "validUntil", description: "World-validity end." },
  { name: "workspace", description: "Workspace id." }
];

describe("local CLI argument validation", () => {
  it.each([
    {
      name: "missing idempotency key",
      command: "memory:record",
      flags: { operation: "ADD", namespace: "agent", subject: "deploy", content: "gate", sourceReceipt: "receipt_1" },
      message: /^memory mutation requires --idempotencyKey\.$/
    },
    {
      name: "missing candidate fields for ADD",
      command: "memory:record",
      flags: { operation: "ADD", idempotencyKey: "add-1", sourceReceipt: "receipt_1" },
      message: /^memory record ADD\/UPDATE requires --namespace\. memory record ADD\/UPDATE requires --subject\. memory record ADD\/UPDATE requires --content\.$/
    },
    {
      name: "missing priors for UPDATE",
      command: "memory:record",
      flags: {
        operation: "UPDATE", namespace: "agent", subject: "deploy", content: "gate",
        idempotencyKey: "update-1", sourceReceipt: "receipt_1"
      },
      message: /^memory record UPDATE\/DELETE requires --memoryPriors with at least one prior\.$/
    },
    {
      name: "unknown memory operation",
      command: "memory:record",
      flags: { operation: "UPSERT", idempotencyKey: "upsert-1", sourceReceipt: "receipt_1" },
      message: /^Unknown memory operation "UPSERT"\. Expected one of: ADD, UPDATE, NOOP, DELETE$/
    },
    {
      name: "bad enum",
      command: "approval:decide",
      flags: { approval: UUID, decision: "maybe" },
      message: /^Approval decision must be one of: approve, deny, approved, rejected\.$/
    },
    {
      name: "malformed UUID",
      command: "task-complete",
      flags: { taskId: "11111111-not-a-uuid", input: "{\"summary\":\"done\"}" },
      message: /^--taskId must be a valid UUID \(got "11111111-not-a-uuid"\)\.$/
    },
    {
      name: "unparseable JSON",
      command: "task-complete",
      flags: { taskId: UUID, input: "{\"summary\":" },
      message: /^--input must be a JSON object\.$/
    },
    {
      name: "scratchpad enum outside the public contract",
      command: "scratchpad:write",
      flags: { content: "note", kind: "complaint" },
      message: /^Unknown scratchpad kind "complaint"\. Expected one of: friction, bug, improvement, idea, praise$/
    },
    {
      name: "task note with neither --note nor --content (G094)",
      command: "task:note",
      flags: { taskId: UUID },
      message: /^task note requires --note or --content\.$/
    },
    {
      name: "task note with a malformed task UUID (G094)",
      command: "task:note",
      flags: { taskId: "not-a-uuid", note: "checked in" },
      message: /^--taskId must be a valid UUID \(got "not-a-uuid"\)\.$/
    }
  ])("rejects $name in the pure argument preflight", ({ command, flags, message }) => {
    expect(() => preflightCliArguments(command, flags)).toThrow(message);
  });

  // One refusal names every unmet requirement, in spec order, so a caller repairs the call in a
  // single round-trip. Each sentence is the unchanged single-requirement message.
  it.each([
    {
      name: "ADD with no inputs at all",
      command: "memory:record",
      argv: ["memory", "record"],
      flags: {},
      message: "memory mutation requires --idempotencyKey. memory mutation requires --sourceReceipt evidence. " +
        "memory record ADD/UPDATE requires --namespace. memory record ADD/UPDATE requires --subject. " +
        "memory record ADD/UPDATE requires --content."
    },
    {
      name: "UPDATE with no inputs at all",
      command: "memory:record",
      argv: ["memory", "record", "--operation", "UPDATE"],
      flags: { operation: "UPDATE" },
      message: "memory mutation requires --idempotencyKey. memory mutation requires --sourceReceipt evidence. " +
        "memory record ADD/UPDATE requires --namespace. memory record ADD/UPDATE requires --subject. " +
        "memory record ADD/UPDATE requires --content. " +
        "memory record UPDATE/DELETE requires --memoryPriors with at least one prior."
    },
    {
      name: "DELETE missing evidence and priors but carrying a key",
      command: "memory:record",
      argv: ["memory", "record", "--operation", "DELETE"],
      flags: { operation: "DELETE", idempotencyKey: "delete-1" },
      message: "memory mutation requires --sourceReceipt evidence. " +
        "memory record UPDATE/DELETE requires --memoryPriors with at least one prior."
    },
    {
      name: "NOOP with blank evidence and key",
      command: "memory:record",
      argv: ["memory", "record", "--operation", "NOOP"],
      flags: { operation: "NOOP", idempotencyKey: "  ", sourceReceipt: "" },
      message: "memory mutation requires --idempotencyKey. memory mutation requires --sourceReceipt evidence."
    },
    {
      name: "approval decide with neither id nor decision",
      command: "approval:decide",
      argv: ["approval", "decide"],
      flags: {},
      message: "approval decide requires --approval <id>. approval decide requires --decision approve|deny."
    }
  ])("reports every unmet requirement at once: $name", ({ command, argv, flags, message }) => {
    let thrown: unknown;
    try {
      preflightCliArguments(command, flags, argv);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe(message);
  });

  it("reports missing requirements before a malformed value, as the single-requirement path does", () => {
    expect(() => preflightCliArguments(
      "memory:record",
      { operation: "UPDATE", memoryPriors: "{}", namespace: "agent", subject: "s", content: "c" },
      ["memory", "record", "--operation", "UPDATE"]
    )).toThrow(/^memory mutation requires --idempotencyKey\. memory mutation requires --sourceReceipt evidence\.$/);
  });

  it.each([
    {
      command: "memory:record",
      flags: {
        operation: "add", namespace: "agent", subject: "deploy", content: "Use the release gate.",
        sourceReceipt: "receipt_1", idempotencyKey: "add-1"
      }
    },
    {
      command: "memory:record",
      flags: { operation: "NOOP", sourceReceipt: "receipt_1", idempotencyKey: "noop-1" }
    },
    {
      command: "memory:record",
      flags: {
        operation: "DELETE",
        memoryPriors: '[{"id":"memory_1","expectedRevision":1,"relation":"supersedes"}]',
        sourceReceipt: "receipt_1",
        idempotencyKey: "delete-1"
      }
    },
    {
      command: "approval:decide",
      flags: { approval: UUID, decision: "approve" }
    },
    {
      command: "task-complete",
      flags: { taskId: UUID, runStatus: "succeeded", input: "{\"summary\":\"done\"}" }
    },
    {
      command: "scratchpad:write",
      flags: { content: "The retry hint helped.", kind: "praise" }
    },
    {
      command: "task:note",
      flags: { taskId: UUID, note: "checked in" }
    },
    {
      // The handler accepts --content as the note body, so the preflight must too.
      command: "task:note",
      flags: { taskId: UUID, content: "checked in" }
    },
    {
      // `hub task note <taskId> --note ...` is a valid POSITIONAL form: preflighting
      // --taskId as required would reject input the handler happily accepts.
      command: "task:note",
      flags: { note: "checked in" }
    }
  ])("accepts a well-formed $command invocation", ({ command, flags }) => {
    expect(() => preflightCliArguments(command, flags)).not.toThrow();
  });

  it("treats the shared oclif operation default as ADD when memory record argv omitted the flag", () => {
    expect(() => preflightCliArguments("memory:record", {
      // This is the shared parser default used by version/operation verbs, not
      // an authored memory operation.
      operation: "update",
      namespace: "agent",
      subject: "deploy",
      content: "Use the release gate.",
      sourceReceipt: "receipt_1",
      idempotencyKey: "implicit-add"
    }, ["memory", "record", "--namespace", "agent"])).not.toThrow();
  });
});

describe("flat `hub memory` preflight", () => {
  // `namespace` and `operation` carry shared oclif defaults, exactly as index.ts hands them over.
  const DEFAULTS = { namespace: "agent.note", operation: "update" };
  const priors = JSON.stringify([{ id: "mem_1", expectedRevision: 1, relation: "supersedes" }]);

  const refused = [
    {
      name: "no idempotency key",
      argv: ["memory", "--subject", "s"],
      flags: { subject: "s", content: "c", sourceReceipt: "receipt_1" },
      message: "memory mutation requires --idempotencyKey."
    },
    {
      name: "no evidence",
      argv: ["memory", "--subject", "s"],
      flags: { subject: "s", content: "c", idempotencyKey: "flat-1" },
      message: "memory mutation requires --sourceReceipt evidence."
    },
    {
      name: "UPDATE without priors",
      argv: ["memory", "--operation", "UPDATE"],
      flags: { operation: "UPDATE", subject: "s", content: "c", idempotencyKey: "flat-2", sourceReceipt: "receipt_1" },
      message: "memory record UPDATE/DELETE requires --memoryPriors with at least one prior."
    },
    {
      name: "DELETE without priors",
      argv: ["memory", "--operation=delete"],
      flags: { operation: "delete", idempotencyKey: "flat-3", sourceReceipt: "receipt_1" },
      message: "memory record UPDATE/DELETE requires --memoryPriors with at least one prior."
    },
    {
      name: "an unknown operation",
      argv: ["memory", "--operation", "MERGE"],
      flags: { operation: "MERGE", idempotencyKey: "flat-4", sourceReceipt: "receipt_1" },
      message: 'Unknown memory operation "MERGE". Expected one of: ADD, UPDATE, NOOP, DELETE'
    },
    {
      name: "priors that are not an array",
      argv: ["memory", "--operation", "UPDATE"],
      flags: { operation: "UPDATE", memoryPriors: "{}", idempotencyKey: "flat-5", sourceReceipt: "receipt_1" },
      message: "--memoryPriors must be a JSON array."
    }
  ] as const;

  it.each(refused)("refuses $name before any store is selected", ({ argv, flags, message }) => {
    expect(() => preflightCliArguments("memory", { ...DEFAULTS, ...flags }, argv)).toThrow(new Error(message));
  });

  // Moving a refusal earlier must not invent one: everything the preflight refuses, the handler
  // refuses too, with the same sentence, and without reaching the governed tool.
  it.each(refused)("the handler refuses $name with the same sentence", async ({ argv, flags, message }) => {
    const invoke = vi.fn(async () => ({ accepted: true }));
    const refusal = handleMemoryCommand({
      command: "memory",
      argv: [...argv],
      flags: { ...DEFAULTS, ...flags },
      runtimeStore: new InMemoryHubStore(createDemoDataset()),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      invokeGovernedCliTool: invoke
    });
    if ("operation" in flags && flags.operation === "MERGE") {
      await expect(refusal).rejects.toBeInstanceOf(CliInputError);
      await expect(refusal).rejects.toMatchObject({ message, code: "UNSUPPORTED_ENUM_VALUE", transient: false });
    } else {
      await expect(refusal).rejects.toThrow(new Error(message));
    }
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "the documented flat example (no --namespace authored)",
      argv: ["memory", "--subject", "s", "--content", "c"],
      flags: { subject: "s", content: "c", idempotencyKey: "flat-6", sourceReceipt: "receipt_1" }
    },
    {
      // The flat verb defaults subject and content; only `memory record` requires them.
      name: "a write that leaves --subject and --content to the handler defaults",
      argv: ["memory", "--idempotencyKey", "flat-7"],
      flags: { subject: undefined, content: undefined, namespace: undefined, idempotencyKey: "flat-7", sourceReceipt: "receipt_1" }
    },
    {
      name: "a NOOP with evidence only",
      argv: ["memory", "--operation", "NOOP"],
      flags: { operation: "NOOP", idempotencyKey: "flat-8", sourceReceipt: "receipt_1" }
    },
    {
      name: "an UPDATE with priors and no candidate flags",
      argv: ["memory", "--operation", "UPDATE"],
      flags: { operation: "UPDATE", memoryPriors: priors, idempotencyKey: "flat-9", sourceReceipt: "receipt_1" }
    }
  ])("accepts $name, and so does the handler", async ({ argv, flags }) => {
    const merged = { ...DEFAULTS, ...flags };
    expect(() => preflightCliArguments("memory", merged, argv)).not.toThrow();
    const invoke = vi.fn(async () => ({ accepted: true }));
    await handleMemoryCommand({
      command: "memory",
      argv: [...argv],
      flags: merged,
      runtimeStore: new InMemoryHubStore(createDemoDataset()),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      invokeGovernedCliTool: invoke
    });
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["namespace", "memory record ADD/UPDATE requires --namespace."],
    ["subject", "memory record ADD/UPDATE requires --subject."],
    ["content", "memory record ADD/UPDATE requires --content."]
  ] as const)("names only the missing candidate flag %s", (missing, message) => {
    const flags = {
      ...DEFAULTS,
      subject: "subject",
      content: "content",
      [missing]: undefined,
      idempotencyKey: "flat-10",
      sourceReceipt: "receipt_1"
    };
    expect(() => preflightCliArguments("memory:record", flags, ["memory", "record"])).toThrow(new Error(message));
    expect(() => preflightCliArguments("memory", flags, ["memory"])).not.toThrow();
  });

  it("aggregates every missing candidate flag in one refusal", () => {
    const flags = {
      ...DEFAULTS,
      namespace: undefined,
      subject: undefined,
      content: undefined,
      idempotencyKey: "flat-11",
      sourceReceipt: "receipt_1"
    };
    expect(() => preflightCliArguments("memory:record", flags, ["memory", "record"]))
      .toThrow(/^memory record ADD\/UPDATE requires --namespace\. memory record ADD\/UPDATE requires --subject\. memory record ADD\/UPDATE requires --content\.$/);
  });

  it.each(["memory:search", "memory:list", "memory:delete"])("gives %s no borrowed write rules", (command) => {
    expect(() => preflightCliArguments(command, { ...DEFAULTS }, command.split(":"))).not.toThrow();
  });

  it("adds no `memory` key to the spec table, so help and the CLI reference are unchanged", () => {
    expect(Object.keys(localCliCommandSpecs)).not.toContain("memory");
    expect(buildCommandHelpPayload("memory", FLAG_CATALOG).detail?.synopsis)
      .toBe("Submit an evidence-backed memory mutation; defaults to ADD and requires idempotency and source receipts.");
  });
});

describe("per-verb scoped help", () => {
  it.each([
    ["memory:record", ["operation", "namespace", "subject", "content", "memoryPriors", "sourceReceipt", "idempotencyKey"]],
    ["approval:decide", ["approval", "decision"]],
    ["task-complete", ["taskId", "runStatus", "input"]],
    ["task:note", ["taskId", "note", "content"]]
  ] as const)("shows only %s flags instead of the global catalog", (command, expectedFlags) => {
    const payload = buildCommandHelpPayload(command, FLAG_CATALOG);
    const rendered = renderCommandHelp(payload);

    expect(payload.detail).toBeDefined();
    expect(payload.flags.map((flag) => flag.name)).toEqual(expect.arrayContaining([...expectedFlags]));
    expect(payload.flags.map((flag) => flag.name)).not.toContain("apiKey");
    expect(rendered).toContain(`Usage: hub ${command.replace(":", " ")} [flags]`);
    for (const flag of expectedFlags) expect(rendered).toContain(`--${flag}`);
    if (command === "memory:record") {
      expect(rendered).toContain("ADD and UPDATE require");
      expect(rendered).toContain("NOOP and DELETE do not accept or require dummy candidate content");
    }
    expect(rendered).not.toContain("--apiKey");
    expect(rendered.length).toBeLessThan(8_000);
  });
});

// The preflight refuses locally, before any store is chosen. Its message echoes the offending
// value, so a value that reads like an outage ("timeout") must not turn the refusal into
// "backend temporarily unavailable, retry".
describe("local CLI argument refusals are not backend outages", () => {
  it.each([
    ["task", ["task", "note", "--taskId", "timeout", "--note", "x"], /--taskId must be a valid UUID \(got "timeout"\)/],
    ["approval", ["approval", "decide", "--approvalId", "timeout 503", "--decision", "approve"], /--approvalId must be a valid UUID/],
    ["enum", ["task", "complete", "--taskId", UUID, "--runStatus", "timeout"], /Unknown run status "timeout"/]
  ])("reports a bad %s argument as invalid_arguments, not retryable", async (_label, argv, message) => {
    const result = await runHub([...argv, "--json"], { SERAI_RUNTIME_MODE: "" });
    expect(result.code).toBe(1);
    const problem = JSON.parse(result.stdout).error;
    expect(problem).toMatchObject({ code: "invalid_arguments", retryable: false });
    expect(problem.message).toMatch(message);
    expect(`${result.stdout}${result.stderr}`).not.toMatch(/temporarily unavailable/i);
  }, 120_000);
});

// These parsers sit behind handlers (goal create/update, hook and watch windows) rather than the
// preflight, and echo the offending token. An outage-shaped token must stay a refusal.
describe("flag parsers keep an echoed token from reading as a backend outage", () => {
  it.each(["ref-503", "service unavailable", "ECONNRESET", "timeout"])("keeps %s non-retryable", (token) => {
    const refusals: Array<[() => unknown, string]> = [
      [() => parseNumericMap(token), "INVALID_TOOL_INPUT"],
      [() => parseNumericMap(`${token}=oops`), "INVALID_TOOL_INPUT"],
      [() => parseSourceWeightOverrides(`${token}=1`), "UNSUPPORTED_ENUM_VALUE"],
      [() => parseStrictIsoTimestamp(token, "--since"), "INVALID_TOOL_INPUT"]
    ];
    for (const [run, code] of refusals) {
      let thrown: unknown;
      try { run(); } catch (error) { thrown = error; }
      const problem = asCliProblem(thrown);
      expect(problem.message).toContain(token);
      expect(problem.retryable).toBe(false);
      expect(cliProblemFailure(problem)).toMatchObject({ code, retryable: false });
    }
  });
});
