import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { requireExportedPath } from "./helpers/public-export-absent.js";
import { dependencyClosure, staleDependents, validateTaskDependencyGraph, type StaleDependentTask } from "../src/task-dependencies.js";

describe("validateTaskDependencyGraph", () => {
  it("accepts empty graphs, diamonds, independent branches and forward references without mutation", () => {
    expect(validateTaskDependencyGraph([])).toEqual([]);
    const nodes = [{ id: "a", dependsOn: ["b", "c"] }, { id: "b", dependsOn: ["d"] },
      { id: "c", dependsOn: ["d"] }, { id: "d" }, { id: "independent" }];
    const before = structuredClone(nodes);
    expect(validateTaskDependencyGraph(nodes)).toEqual([]);
    expect(nodes).toEqual(before);
  });

  it("reports exact self-loop and multi-node cycle paths in submitted order", () => {
    expect(validateTaskDependencyGraph([{ id: "a", dependsOn: ["a"] }])).toEqual([
      { code: "self-dependency", path: "nodes[0].dependsOn[0]", message: "dependency cycle 'a -> a'.", cycle: ["a", "a"] }
    ]);
    const nodes = [{ id: "z", dependsOn: ["b"] }, { id: "b", dependsOn: ["a"] }, { id: "a", dependsOn: ["z"] }];
    expect(validateTaskDependencyGraph(nodes)).toEqual([
      { code: "cycle", path: "nodes[2].dependsOn[0]", message: "dependency cycle 'z -> b -> a -> z'.", cycle: ["z", "b", "a", "z"] }
    ]);
    expect(validateTaskDependencyGraph(nodes)).toEqual(validateTaskDependencyGraph(nodes));
  });

  it("reports duplicate edges and missing producers, treating special IDs literally", () => {
    expect(validateTaskDependencyGraph([{ id: "__proto__", dependsOn: ["constructor", "constructor", "missing"] },
      { id: "constructor" }])).toEqual([
      { code: "duplicate-dependency", path: "nodes[0].dependsOn[1]", message: "duplicate dependency 'constructor'." },
      { code: "unknown-dependency", path: "nodes[0].dependsOn[2]", message: "unknown dependency 'missing'." }
    ]);
  });

  it.each([null, {}, [null], [{ id: "" }], [{ id: "a" }, { id: "a" }],
    [{ id: "a", dependsOn: "a" }], [{ id: "a", dependsOn: [42] }]].map((nodes) => ({ nodes })))("rejects malformed input $nodes", ({ nodes }) => {
    expect(validateTaskDependencyGraph(nodes).length).toBeGreaterThan(0);
  });

  it("bounds nodes and edges and traverses a deep graph without recursion", () => {
    const nodes = Array.from({ length: 10_000 }, (_, i) => ({ id: String(i), dependsOn: i ? [String(i - 1)] : [] }));
    expect(validateTaskDependencyGraph(nodes)).toEqual([]);
    expect(dependencyClosure(nodes, "9999")).toHaveLength(9999);
    expect(validateTaskDependencyGraph([...nodes, { id: "overflow" }])).toEqual([
      { code: "limit", path: "nodes", message: "at most 10000 nodes are allowed." }
    ]);
    expect(validateTaskDependencyGraph([{ id: "a", dependsOn: Array(100_001).fill("a") }])).toEqual([
      { code: "limit", path: "nodes", message: "at most 100000 dependencies are allowed." }
    ]);
    expect(validateTaskDependencyGraph([{ id: "a", dependsOn: Array(100_000).fill("a") }]).some((issue) => issue.code === "limit")).toBe(false);
    expect(validateTaskDependencyGraph(Array.from({ length: 101 }, (_, i) => ({ id: String(i), dependsOn: [String(i)] })))).toHaveLength(100);
  });
});

describe("dependencyClosure", () => {
  it("follows dependency edges shaped like persisted workflow task metadata", () => {
    const tasks = [
      { id: "producer", metadata: {} as { dependsOn?: string[] } },
      { id: "consumer", metadata: { dependsOn: ["producer"] } }
    ];
    expect(dependencyClosure(tasks.map((task) => ({ id: task.id, dependsOn: task.metadata.dependsOn })), "consumer"))
      .toEqual(["producer"]);
  });
  it("returns unique ancestors in dependency traversal order and excludes the task itself", () => {
    const nodes = [{ id: "a", dependsOn: ["b", "c"] }, { id: "b", dependsOn: ["d"] },
      { id: "c", dependsOn: ["d"] }, { id: "d" }, { id: "unused" }];
    expect(dependencyClosure(nodes, "a")).toEqual(["b", "d", "c"]);
    expect(dependencyClosure(nodes, "d")).toEqual([]);
  });
  it("fails closed on missing tasks, malformed graphs and cycles", () => {
    expect(() => dependencyClosure([], "missing")).toThrow(/unknown task 'missing'/);
    expect(() => dependencyClosure([{ id: "a", dependsOn: ["a"] }], "a")).toThrow(/a -> a/);
    expect(() => dependencyClosure([{ id: "a", dependsOn: ["missing"] }], "a")).toThrow(/unknown dependency/);
    expect(() => dependencyClosure([{ id: "a", dependsOn: ["b", "b"] }, { id: "b" }], "a")).toThrow(/duplicate dependency/);
  });
});

// Orvant N3 (core.py:80 producer_generations, :765-782 transitive reasons): the read-only half.
describe("staleDependents", () => {
  const deepFreeze = <T>(value: T): T => {
    if (value && typeof value === "object") { Object.values(value).forEach(deepFreeze); Object.freeze(value); }
    return value;
  };
  const chain = (): StaleDependentTask[] => [
    { id: "P", accepted: true },
    { id: "A", accepted: true, dependsOn: ["P"], consumed: [{ taskId: "P", generation: 1, resultDigest: "d1" }] },
    { id: "B", accepted: true, dependsOn: ["A"], consumed: [{ taskId: "A", generation: 1 }] }
  ];

  it("reports the accepted consumer of an old producer generation and its accepted dependents with paths", () => {
    expect(staleDependents(chain(), [{ taskId: "P", generation: 2, resultDigest: "d2" }])).toEqual({
      stale: [
        { taskId: "A", reason: "producer-regenerated", path: ["P", "A"], consumedGeneration: 1, currentGeneration: 2 },
        { taskId: "B", reason: "upstream-stale", path: ["P", "A", "B"] }
      ],
      coverage: "partial",
      unverified: [{ taskId: "B", producerId: "A", reason: "producer-state-unknown" }],
      unverifiedCount: 1
    });
  });
  it("returns nothing stale and complete coverage when every consumed generation is current", () => {
    const report = staleDependents(chain(), [{ taskId: "P", generation: 1, resultDigest: "d1" }, { taskId: "A", generation: 1 }]);
    expect(report).toEqual({ stale: [], coverage: "complete", unverified: [], unverifiedCount: 0 });
  });
  it("flags a changed result at the same generation, and stays silent when either digest is unrecorded", () => {
    const tasks = chain();
    expect(staleDependents(tasks, [{ taskId: "P", generation: 1, resultDigest: "other" }, { taskId: "A", generation: 1 }]).stale).toEqual([
      { taskId: "A", reason: "producer-result-changed", path: ["P", "A"], consumedGeneration: 1, currentGeneration: 1 },
      { taskId: "B", reason: "upstream-stale", path: ["P", "A", "B"] }
    ]);
    for (const resultDigest of [null, undefined]) {
      expect(staleDependents(tasks, [{ taskId: "P", generation: 1, resultDigest }, { taskId: "A", generation: 1 }]).stale).toEqual([]);
    }
  });
  it("treats any generation difference as stale, including a producer that reads older than what was consumed", () => {
    const report = staleDependents(chain(), [{ taskId: "P", generation: 1 }, { taskId: "A", generation: 3 }]);
    expect(report.stale).toEqual([
      { taskId: "B", reason: "producer-regenerated", path: ["A", "B"], consumedGeneration: 1, currentGeneration: 3 }
    ]);
    const tasks = chain();
    tasks[1]!.consumed = [{ taskId: "P", generation: 5 }];
    expect(staleDependents(tasks, [{ taskId: "P", generation: 2 }]).stale[0])
      .toMatchObject({ taskId: "A", reason: "producer-regenerated", consumedGeneration: 5, currentGeneration: 2 });
  });
  it("reports each diamond task once with the shortest path and prefers a direct finding", () => {
    const tasks: StaleDependentTask[] = [
      { id: "P", accepted: true },
      { id: "L", accepted: true, dependsOn: ["P"], consumed: [{ taskId: "P", generation: 1 }] },
      { id: "R", accepted: true, dependsOn: ["P"], consumed: [{ taskId: "P", generation: 1 }] },
      { id: "J", accepted: true, dependsOn: ["L", "R"] },
      { id: "D", accepted: true, dependsOn: ["J", "P"], consumed: [{ taskId: "P", generation: 1 }] },
      { id: "unrelated", accepted: true }
    ];
    const report = staleDependents(tasks, [{ taskId: "P", generation: 2 }]);
    expect(report.stale.map((entry) => [entry.taskId, entry.reason, entry.path])).toEqual([
      ["L", "producer-regenerated", ["P", "L"]],
      ["R", "producer-regenerated", ["P", "R"]],
      ["J", "upstream-stale", ["P", "L", "J"]],
      ["D", "producer-regenerated", ["P", "D"]]
    ]);
    expect(report.coverage).toBe("complete");
    expect(staleDependents(tasks, [{ taskId: "P", generation: 2 }])).toEqual(report);
  });
  it("propagates through an unaccepted intermediate but reports accepted tasks only, never the producer", () => {
    const tasks = chain();
    tasks[1]!.accepted = false;
    expect(staleDependents(tasks, [{ taskId: "P", generation: 2 }]).stale).toEqual([
      { taskId: "B", reason: "upstream-stale", path: ["P", "A", "B"] }
    ]);
    tasks[2]!.accepted = false;
    expect(staleDependents(tasks, [{ taskId: "P", generation: 2 }]).stale).toEqual([]);
  });
  it("never calls an uncomparable edge fresh: missing consumption or producer state is partial coverage", () => {
    const tasks: StaleDependentTask[] = [
      { id: "P", accepted: true }, { id: "Q", accepted: true },
      { id: "A", accepted: true, dependsOn: ["P", "Q"], consumed: [{ taskId: "Q", generation: 1 }] }
    ];
    expect(staleDependents(tasks, [{ taskId: "P", generation: 2 }])).toEqual({
      stale: [], coverage: "partial", unverifiedCount: 2,
      unverified: [
        { taskId: "A", producerId: "P", reason: "consumption-not-recorded" },
        { taskId: "A", producerId: "Q", reason: "producer-state-unknown" }
      ]
    });
    // No producer state and no recorded consumption: nothing was asked, nothing is claimed.
    expect(staleDependents([{ id: "P", accepted: true }, { id: "A", accepted: true, dependsOn: ["P"] }], []))
      .toEqual({ stale: [], coverage: "complete", unverified: [], unverifiedCount: 0 });
    expect(staleDependents([], [])).toEqual({ stale: [], coverage: "complete", unverified: [], unverifiedCount: 0 });
  });
  it("keeps counting uncomparable edges on a task that is already stale and caps the listed ones at 100", () => {
    const producers = Array.from({ length: 150 }, (_, i) => ({ id: `p${i}`, accepted: true }));
    const consumer: StaleDependentTask = { id: "A", accepted: true, dependsOn: ["first", ...producers.map((p) => p.id)],
      consumed: [{ taskId: "first", generation: 1 }] };
    const report = staleDependents([{ id: "first", accepted: true }, ...producers, consumer],
      [{ taskId: "first", generation: 2 }, ...producers.map((p) => ({ taskId: p.id, generation: 1 }))]);
    expect(report.stale.map((entry) => entry.taskId)).toEqual(["A"]);
    expect(report).toMatchObject({ coverage: "partial", unverifiedCount: 150 });
    expect(report.unverified).toHaveLength(100);
  });
  it("is read-only: frozen inputs are accepted, unchanged, and no acceptance flag is cleared", () => {
    const tasks = deepFreeze(chain());
    const producers = deepFreeze([{ taskId: "P", generation: 2 }]);
    const before = structuredClone(tasks);
    const report = staleDependents(tasks, producers);
    expect(tasks).toEqual(before);
    expect(tasks.every((task) => task.accepted)).toBe(true);
    expect(Object.keys(report).sort()).toEqual(["coverage", "stale", "unverified", "unverifiedCount"]);
  });
  it("never joins a producer id from outside the submitted graph", () => {
    expect(() => staleDependents(chain(), [{ taskId: "foreign-workspace-task", generation: 2 }]))
      .toThrow(/^producers\[0\]\.taskId: unknown task 'foreign-workspace-task'\.$/);
  });
  it("fails closed on invalid graphs with the validator's message", () => {
    expect(() => staleDependents([{ id: "a", accepted: true, dependsOn: ["a"] }], [])).toThrow(/dependency cycle 'a -> a'/);
    expect(() => staleDependents([{ id: "a", accepted: true, dependsOn: ["missing"] }], [])).toThrow(/unknown dependency 'missing'/);
    expect(() => staleDependents(null as unknown as StaleDependentTask[], [])).toThrow(/^nodes: expected array\.$/);
  });
  it.each([
    ["missing accepted flag", (t: StaleDependentTask[]) => { delete (t[1] as Partial<StaleDependentTask>).accepted; }, /^tasks\[1\]\.accepted: required boolean\.$/],
    ["truthy accepted string", (t: StaleDependentTask[]) => { (t[1] as unknown as { accepted: string }).accepted = "yes"; }, /^tasks\[1\]\.accepted: required boolean\.$/],
    ["consumed not an array", (t: StaleDependentTask[]) => { (t[1] as unknown as { consumed: unknown }).consumed = {}; }, /^tasks\[1\]\.consumed: expected array\.$/],
    ["blank consumed id", (t: StaleDependentTask[]) => { t[1]!.consumed = [{ taskId: " ", generation: 1 }]; }, /^tasks\[1\]\.consumed\[0\]\.taskId: required string\.$/],
    ["undeclared consumed producer", (t: StaleDependentTask[]) => { t[1]!.consumed = [{ taskId: "B", generation: 1 }]; }, /'B' is not a declared dependency of 'A'\.$/],
    ["duplicate consumed producer", (t: StaleDependentTask[]) => { t[1]!.consumed = [{ taskId: "P", generation: 1 }, { taskId: "P", generation: 2 }]; }, /duplicate consumed producer 'P'\.$/],
    ["zero generation", (t: StaleDependentTask[]) => { t[1]!.consumed = [{ taskId: "P", generation: 0 }]; }, /^tasks\[1\]\.consumed\[0\]\.generation: required positive integer\.$/],
    ["fractional generation", (t: StaleDependentTask[]) => { t[1]!.consumed = [{ taskId: "P", generation: 1.5 }]; }, /generation: required positive integer\.$/],
    ["empty digest", (t: StaleDependentTask[]) => { t[1]!.consumed = [{ taskId: "P", generation: 1, resultDigest: "" }]; }, /resultDigest: expected non-empty string or null\.$/]
  ])("refuses malformed task facts: %s", (_, mutate, message) => {
    const tasks = chain(); mutate(tasks);
    expect(() => staleDependents(tasks, [{ taskId: "P", generation: 2 }])).toThrow(message);
  });
  it.each([
    ["not an array", {}, /^producers: expected array\.$/],
    ["null entry", [null], /^producers\[0\]\.taskId: required string\.$/],
    ["duplicate state", [{ taskId: "P", generation: 1 }, { taskId: "P", generation: 2 }], /^producers\[1\]\.taskId: duplicate producer state 'P'\.$/],
    ["string generation", [{ taskId: "P", generation: "2" }], /^producers\[0\]\.generation: required positive integer\.$/],
    ["numeric digest", [{ taskId: "P", generation: 2, resultDigest: 7 }], /^producers\[0\]\.resultDigest: expected non-empty string or null\.$/]
  ])("refuses malformed producer states: %s", (_, producers, message) => {
    expect(() => staleDependents(chain(), producers as never)).toThrow(message);
  });
  it("treats special ids literally", () => {
    const tasks: StaleDependentTask[] = [
      { id: "__proto__", accepted: true },
      { id: "constructor", accepted: true, dependsOn: ["__proto__"], consumed: [{ taskId: "__proto__", generation: 1 }] }
    ];
    expect(staleDependents(tasks, [{ taskId: "__proto__", generation: 2 }]).stale).toEqual([
      { taskId: "constructor", reason: "producer-regenerated", path: ["__proto__", "constructor"], consumedGeneration: 1, currentGeneration: 2 }
    ]);
  });
  it("walks a 10,000-task chain without recursion and bounds every explanation path", () => {
    const tasks: StaleDependentTask[] = Array.from({ length: 10_000 }, (_, i) => ({
      id: String(i), accepted: true, ...(i ? { dependsOn: [String(i - 1)] } : {}),
      ...(i === 1 ? { consumed: [{ taskId: "0", generation: 1 }] } : {})
    }));
    const report = staleDependents(tasks, [{ taskId: "0", generation: 2 }]);
    expect(report.stale).toHaveLength(9_999);
    expect(report.stale[62]).toEqual({ taskId: "63", reason: "upstream-stale", path: Array.from({ length: 64 }, (_, i) => String(i)) });
    const last = report.stale.at(-1)!;
    expect(last.path).toHaveLength(64);
    expect(last.path.slice(0, 2)).toEqual(["0", "1"]);
    expect(last.path.at(-1)).toBe("9999");
    expect(last.pathOmitted).toBe(10_000 - 64);
  });
});

describe("Orvant N3 stale dependents SDK impact and attribution", () => {
  const repoFile = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
  it("classifies the projection as runtime-only and read-only", async (context) => {
    const { STALE_DEPENDENTS_SDK_IMPACT: impact } = await import("../src/sdk-evolution.js");
    expect(impact.ownerCapabilities).toEqual(["workflowTasks", "recipes"]);
    expect(impact.staleDependentsProjection.disposition).toBe("runtime-only");
    expect(impact.staleDependentsProjection.reason).toMatch(/never clears an acceptance, writes or mutates/);
    expect(impact.staleDependentsProjection.reason).toMatch(/partial coverage instead of fresh/);
    requireExportedPath(context, "docs/ARCHITECTURE.md");
    expect(repoFile("docs/ARCHITECTURE.md")).toContain("STALE_DEPENDENTS_SDK_IMPACT");
  });
  it("names the Orvant source in NOTICE and keeps every package copy byte-identical", () => {
    const notice = repoFile("NOTICE");
    expect(notice).toContain("core.py:80-83,765-782");
    expect(notice.split("Copyright (c) 2026 Orvant contributors").length - 1).toBe(1);
    for (const pkg of ["packages/core", "apps/cli", "apps/mcp-server", "packages/bench"]) {
      expect(repoFile(`${pkg}/NOTICE`)).toBe(notice);
    }
  });
});
