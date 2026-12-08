import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DELEGATION_DEPENDS_ON_MAX } from "../src/delegation.js";
import { createDemoDataset } from "../src/fixtures.js";
import { DELEGATION_DEPENDS_ON_SDK_IMPACT } from "../src/sdk-evolution.js";
import { InMemoryHubStore } from "../src/store.js";
import { validateCatalogToolInput } from "../src/tool-router/input-validation.js";
import { requireExportedPath } from "./helpers/public-export-absent.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const OTHER_PROJECT = "proj_avenoxos";
const OWNER_ACTOR = "agent_codex";
const OTHER_OWNER_ACTOR = "agent_claude_code";
const EDITOR_ACTOR = "agent_editor_fixture";
const base = { workspaceId: WS, projectId: PROJECT, actorId: OWNER_ACTOR, surface: "codex" as const };

/** Fresh store with one extra actor whose seat is `editor` (it may not see other actors' tasks). */
function fixture() {
  const dataset = createDemoDataset();
  const template = dataset.actors.find((actor) => actor.id === OWNER_ACTOR)!;
  dataset.actors.push({ ...template, id: EDITOR_ACTOR, ownerId: "user_ayse" });
  const store = new InMemoryHubStore(dataset);
  const run = store.startRun({ ...base, title: "dependency fixture" }).run;
  const producer = store.delegateTask({ ...base, runId: run.id, instructions: "producer" }).task;
  return { store, run, producer };
}

function counts(store: InMemoryHubStore) {
  const dataset = store.snapshot();
  return { tasks: dataset.workflowTasks.length, runs: dataset.runs.length, receipts: dataset.receipts.length,
    delegations: (dataset.delegationRecords ?? []).length };
}

describe("delegation dependsOn — bounds and shape", () => {
  it("accepts exactly the maximum number of distinct known prerequisites and refuses one more", () => {
    const { store, run, producer } = fixture();
    const tooMany = Array.from({ length: DELEGATION_DEPENDS_ON_MAX + 1 }, (_unused, index) => `task-${index}`);
    const before = counts(store);
    expect(() => store.delegateTask({ ...base, runId: run.id, instructions: "too many", dependsOn: tooMany }))
      .toThrow(new RegExp(`^Invalid delegation dependsOn: at most ${DELEGATION_DEPENDS_ON_MAX} prerequisite task ids are allowed \\(received ${DELEGATION_DEPENDS_ON_MAX + 1}\\)\\.$`));
    expect(counts(store)).toEqual(before);
    expect(store.delegateTask({ ...base, runId: run.id, instructions: "one", dependsOn: [producer.id] })
      .task.metadata?.dependsOn).toEqual([producer.id]);
  });

  it.each([
    ["a duplicate id", (id: string) => [id, id], /duplicate dependency/],
    ["a blank id", (id: string) => [id, "  "], /required string/],
    ["a non-string id", (id: string) => [id, 7], /required string/],
    ["a non-array value", (id: string) => id, /expected array/]
  ])("refuses %s before anything is written", (_label, build, pattern) => {
    const { store, run, producer } = fixture();
    const before = counts(store);
    expect(() => store.delegateTask({ ...base, runId: run.id, instructions: "bad shape",
      dependsOn: build(producer.id) as unknown as string[] })).toThrow(pattern);
    expect(counts(store)).toEqual(before);
  });

  it("stores an explicit empty list and treats it as no edges", () => {
    const { store, run } = fixture();
    expect(store.delegateTask({ ...base, runId: run.id, instructions: "no edges", dependsOn: [] })
      .task.metadata?.dependsOn).toEqual([]);
  });

  it("refuses prerequisites on a delegation that opens its own run, and opens no run", () => {
    const { store, producer } = fixture();
    const before = counts(store);
    expect(() => store.delegateTask({ ...base, instructions: "implicit run", dependsOn: [producer.id] }))
      .toThrow(/Invalid delegation dependsOn: unknown dependency/);
    expect(counts(store)).toEqual(before);
  });
});

describe("delegation dependsOn — scope and visibility", () => {
  it("refuses a task from another run with the same message as an id that does not exist", () => {
    const { store, run, producer } = fixture();
    const otherRun = store.startRun({ ...base, title: "other run" }).run;
    const foreign = store.delegateTask({ ...base, runId: otherRun.id, instructions: "other run producer" }).task;
    const message = (id: string) => {
      try {
        store.delegateTask({ ...base, runId: run.id, instructions: `consumer of ${id}`, dependsOn: [id] });
      } catch (error) { return (error as Error).message.replace(id, "<id>"); }
      return "accepted";
    };
    expect(message(foreign.id)).toBe("Invalid delegation dependsOn: unknown dependency '<id>'.");
    expect(message("task-that-does-not-exist")).toBe(message(foreign.id));
    expect(message(producer.id)).toBe("accepted");
  });

  it("refuses a task from another project even when the caller names that task's run", () => {
    const { store } = fixture();
    const otherScope = { ...base, projectId: OTHER_PROJECT };
    const otherRun = store.startRun({ ...otherScope, title: "other project" }).run;
    const foreign = store.delegateTask({ ...otherScope, runId: otherRun.id, instructions: "other project producer" }).task;
    expect(() => store.delegateTask({ ...base, runId: otherRun.id, instructions: "cross project", dependsOn: [foreign.id] }))
      .toThrow(/not found in scope|unknown dependency/);
  });

  it("lets a non-admin caller depend only on tasks it created or is assigned to", () => {
    const { store, run, producer } = fixture();
    const editor = { ...base, actorId: EDITOR_ACTOR };
    const before = counts(store);
    // Created by the owner's agent, assigned to nobody: not visible to the editor's agent.
    expect(() => store.delegateTask({ ...editor, runId: run.id, instructions: "editor consumer", dependsOn: [producer.id] }))
      .toThrow(/^Invalid delegation dependsOn: unknown dependency/);
    expect(counts(store)).toEqual(before);

    const assigned = store.delegateTask({ ...base, runId: run.id, instructions: "assigned to editor",
      assignedActorId: EDITOR_ACTOR }).task;
    const own = store.delegateTask({ ...editor, runId: run.id, instructions: "editor's own" }).task;
    expect(store.delegateTask({ ...editor, runId: run.id, instructions: "editor consumer 2",
      dependsOn: [assigned.id, own.id] }).task.metadata?.dependsOn).toEqual([assigned.id, own.id]);
  });

  it("lets an owner-seat caller depend on another actor's task in the same run", () => {
    const { store, run } = fixture();
    const editorTask = store.delegateTask({ ...base, actorId: EDITOR_ACTOR, runId: run.id, instructions: "by editor" }).task;
    expect(store.delegateTask({ ...base, actorId: OTHER_OWNER_ACTOR, surface: "claude-code", runId: run.id,
      instructions: "owner consumer", dependsOn: [editorTask.id] }).task.metadata?.dependsOn).toEqual([editorTask.id]);
  });
});

describe("delegation dependsOn — metadata cannot carry unvalidated edges", () => {
  it("refuses metadata.dependsOn on a single delegation before anything is written", () => {
    const { store, run } = fixture();
    const before = counts(store);
    expect(() => store.delegateTask({ ...base, runId: run.id, instructions: "smuggled",
      metadata: { dependsOn: ["task-in-another-workspace"] } }))
      .toThrow(/^Invalid delegation metadata: metadata\.dependsOn is reserved; pass dependsOn so the edges are validated\.$/);
    expect(counts(store)).toEqual(before);
  });

  it.each([
    ["item metadata", { items: [{ instructions: "a", metadata: { dependsOn: ["x"] } }] }],
    ["batch metadata", { items: [{ instructions: "a" }], metadata: { dependsOn: ["x"] } }]
  ])("refuses metadata.dependsOn in %s before the batch receipt is written", (_label, batch) => {
    const { store, run } = fixture();
    const before = counts(store);
    expect(() => store.delegateBatch({ ...base, runId: run.id, ...batch }))
      .toThrow(/metadata\.dependsOn is reserved/);
    expect(counts(store)).toEqual(before);
  });

  it("refuses an invalid batch item before the batch receipt or any sibling is written", () => {
    const { store, run, producer } = fixture();
    const before = counts(store);
    expect(() => store.delegateBatch({ ...base, runId: run.id, items: [
      { instructions: "fine", dependsOn: [producer.id] },
      { instructions: "bad", dependsOn: ["missing-task"] }
    ] })).toThrow(/Invalid delegation dependsOn: unknown dependency 'missing-task'/);
    expect(counts(store)).toEqual(before);
  });
});

describe("delegation dependsOn — stored rows and replays", () => {
  it.each([
    ["a dangling id", ["task-that-was-never-here"]],
    ["a self edge", ["__self__"]],
    ["a non-array", "producer"],
    ["mixed junk", ["", 4, null]]
  ])("is not blocked by a sibling whose stored edges are %s", (_label, stored) => {
    const { store, run, producer } = fixture();
    const sibling = store.delegateTask({ ...base, runId: run.id, instructions: "sibling" }).task;
    const row = store.snapshot().workflowTasks.find((task) => task.id === sibling.id)!;
    row.metadata = { ...row.metadata,
      dependsOn: Array.isArray(stored) ? stored.map((id) => id === "__self__" ? sibling.id : id) : stored };
    expect(store.delegateTask({ ...base, runId: run.id, instructions: "consumer", dependsOn: [producer.id] })
      .task.metadata?.dependsOn).toEqual([producer.id]);
  });

  it("returns the live task on a replay that names the same prerequisites, in any order", () => {
    const { store, run, producer } = fixture();
    const second = store.delegateTask({ ...base, runId: run.id, instructions: "second producer" }).task;
    const input = { ...base, runId: run.id, instructions: "consumer", idempotencyKey: "consumer-key" };
    const first = store.delegateTask({ ...input, dependsOn: [producer.id, second.id] });
    const replay = store.delegateTask({ ...input, dependsOn: [second.id, producer.id] });
    expect(replay.task.id).toBe(first.task.id);
    expect(replay.deduplicated).toBe(true);
    // A replay that says nothing about prerequisites is still the plain idempotent read.
    expect(store.delegateTask(input).task.id).toBe(first.task.id);
  });

  it("refuses a replay that names different prerequisites instead of silently keeping the old ones", () => {
    const { store, run, producer } = fixture();
    const second = store.delegateTask({ ...base, runId: run.id, instructions: "second producer" }).task;
    const input = { ...base, runId: run.id, instructions: "consumer", idempotencyKey: "consumer-key" };
    const first = store.delegateTask({ ...input, dependsOn: [producer.id] });
    expect(() => store.delegateTask({ ...input, dependsOn: [second.id] }))
      .toThrow(/^Invalid delegation dependsOn: live task .* was created with different prerequisites; a replay cannot change them\.$/);
    expect(() => store.delegateTask({ ...input, dependsOn: [] })).toThrow(/a replay cannot change them/);
    expect(store.snapshot().workflowTasks.find((task) => task.id === first.task.id)!.metadata?.dependsOn)
      .toEqual([producer.id]);
  });
});

describe("delegation dependsOn — governed tool catalog", () => {
  it("advertises dependsOn on hub.delegate_task so the router does not reject the field", () => {
    const tool = createDemoDataset().tools.find((item) => item.name === "hub.delegate_task")!;
    expect(() => validateCatalogToolInput(tool.name, tool.inputSchema as Record<string, unknown>,
      { instructions: "consumer", dependsOn: ["task-a"] })).not.toThrow();
    expect(() => validateCatalogToolInput(tool.name, tool.inputSchema as Record<string, unknown>,
      { instructions: "consumer", dependsOn: "task-a" })).toThrow(/dependsOn/);
  });
});

describe("delegation dependsOn — SDK impact", () => {
  it("classifies run-time prerequisites as runtime-only and states the bound the code enforces", () => {
    expect(DELEGATION_DEPENDS_ON_SDK_IMPACT.ownerCapabilities).toEqual(["delegation", "workflowTasks"]);
    expect(DELEGATION_DEPENDS_ON_SDK_IMPACT.disposition).toBe("runtime-only");
    expect(DELEGATION_DEPENDS_ON_SDK_IMPACT.reason).toContain(`at most ${DELEGATION_DEPENDS_ON_MAX} ids`);
  });

  it("is reachable from the architecture doc, which states the same bound", (context) => {
    requireExportedPath(context, "docs/ARCHITECTURE.md");
    const doc = readFileSync(new URL("../../../docs/ARCHITECTURE.md", import.meta.url), "utf8");
    expect(doc).toContain("DELEGATION_DEPENDS_ON_SDK_IMPACT");
    expect(doc).toContain(`more than ${DELEGATION_DEPENDS_ON_MAX} ids are refused`);
  });
});

it("refuses a live delegation replay naming its actual task as a prerequisite without writes", () => {
  const { store, run, producer } = fixture();
  const input = { ...base, runId: run.id, instructions: "self replay guard", idempotencyKey: "self-replay-key" };
  const delegated = store.delegateTask({ ...input, dependsOn: [producer.id] });
  const before = counts(store);
  expect(() => store.delegateTask({ ...input, dependsOn: [delegated.task.id] })).toThrow(/self|cycle/i);
  expect(counts(store)).toEqual(before);
  const replay = store.delegateTask({ ...input, dependsOn: [producer.id] });
  expect(replay.task.id).toBe(delegated.task.id);
  expect(replay.deduplicated).toBe(true);
  expect(counts(store)).toEqual(before);
});
