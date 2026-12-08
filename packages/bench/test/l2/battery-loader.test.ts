import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadBattery, preloadCheckers, resolveChecker, resolveL2BatteryVersion, validateL2TaskSpec } from "../../src/l2/battery.js";
import { L2_KNOWN_BATTERY_TASK_IDS } from "../../src/l2/types.js";

function writeTask(dir: string, taskId: string, task: Record<string, unknown>): void {
  const taskDir = join(dir, taskId);
  mkdirSync(join(taskDir, "fixture"), { recursive: true });
  writeFileSync(join(taskDir, "task.json"), `${JSON.stringify(task, null, 2)}\n`);
  writeFileSync(join(taskDir, "checker.ts"), "export const check = () => ({ success: true, evidence: [] });\n");
  writeFileSync(join(taskDir, "fixture", "input.txt"), `${taskId}\n`);
}

function minimalTask(taskId: string): Record<string, unknown> {
  return {
    schemaVersion: 1,
    taskId,
    title: "Minimal task",
    family: "fact-recall",
    stratum: "presence",
    parity: "hub-only",
    prompt: "Do the fixture task.",
    timeoutMinutes: 10,
    markers: ["marker-" + taskId],
    provenance: {
      kind: "synthetic",
      sourceRefs: ["test"],
      adjudicatedBy: "echo",
      createdAt: "2026-06-12T00:00:00Z"
    },
    expected: {
      summary: "Done",
      checkerModule: "checker.ts"
    },
    hubSeed: {
      facts: [{ slug: "fact-" + taskId, statement: "marker-" + taskId }]
    }
  };
}

describe("validateL2TaskSpec", () => {
  it("collects all structural issues instead of failing fast", () => {
    const issues = validateL2TaskSpec({
      schemaVersion: 2,
      taskId: "bad id",
      family: "unknown",
      stratum: "other",
      parity: "remote",
      prompt: "contains MARK",
      timeoutMinutes: 0,
      markers: ["MARK", "MARK"],
      provenance: { kind: "wrong", sourceRefs: [] },
      expected: {},
      hubSeed: {}
    });
    expect(issues.map((issue) => issue.field)).toEqual(expect.arrayContaining([
      "schemaVersion",
      "taskId",
      "title",
      "family",
      "stratum",
      "parity",
      "timeoutMinutes",
      "markers[1]",
      "prompt",
      "provenance.kind",
      "provenance.sourceRefs",
      "provenance.adjudicatedBy",
      "provenance.createdAt",
      "expected.summary",
      "expected.checkerModule",
      "hubSeed"
    ]));
  });
});

describe("loadBattery", () => {
  it("loads task specs sorted by taskId", async () => {
    const dir = join(tmpdir(), `bench-battery-${process.pid}-${Date.now()}`);
    writeTask(dir, "l2-z-task", minimalTask("l2-z-task"));
    writeTask(dir, "l2-a-task", minimalTask("l2-a-task"));
    await expect(loadBattery(dir)).resolves.toEqual([
      expect.objectContaining({ taskId: "l2-a-task" }),
      expect.objectContaining({ taskId: "l2-z-task" })
    ]);
  });

  it("reports validation failures with file and field paths", async () => {
    const dir = join(tmpdir(), `bench-battery-bad-${process.pid}-${Date.now()}`);
    writeTask(dir, "l2-bad-task", { ...minimalTask("l2-bad-task"), expected: {} });
    await expect(loadBattery(dir)).rejects.toThrow(/l2-bad-task[\\/]task\.json: expected\.summary must be a non-empty string/);
  });

  it("keeps the known battery task-id contract aligned with the checked-in batteries", async () => {
    for (const [version, taskIds] of Object.entries(L2_KNOWN_BATTERY_TASK_IDS)) {
      const dir = fileURLToPath(new URL(`../../battery/v${version.replace("battery-v", "")}/`, import.meta.url));
      const { tasks, manifest } = await loadBattery(dir, { withManifest: true });
      expect(tasks.map((task) => task.taskId)).toEqual([...taskIds]);
      expect(manifest).toMatchObject({ name: version, taskCount: taskIds.length });
      expect(manifest.digest).toMatch(/^[0-9a-f]{64}$/);
    }
  });
});

describe("resolveL2BatteryVersion", () => {
  it("derives known battery versions from versioned battery directories", () => {
    expect(resolveL2BatteryVersion("/repo/packages/bench/battery/v1")).toBe("battery-v1");
    expect(resolveL2BatteryVersion("/repo/packages/bench/battery/v2")).toBe("battery-v2");
    expect(resolveL2BatteryVersion("/repo/packages/bench/battery/v5")).toBe("battery-v5");
    expect(resolveL2BatteryVersion("/repo/packages/bench/battery/v6")).toBe("battery-v6");
  });

  it("labels non-versioned battery directories as custom", () => {
    expect(resolveL2BatteryVersion("/tmp/custom-l2-battery")).toBe("custom");
  });
});

describe("resolveChecker memoization", () => {
  function writeCheckerTask(dir: string, taskId: string): void {
    writeTask(dir, taskId, minimalTask(taskId));
    writeFileSync(
      join(dir, taskId, "checker.ts"),
      "export const check = () => ({ success: true, evidence: [\"ok\"] });\n",
      "utf8"
    );
  }

  it("shares one import per checker path across concurrent resolves", async () => {
    const dir = join(tmpdir(), `bench-battery-memo-${process.pid}-${Date.now()}`);
    writeCheckerTask(dir, "l2-memo-task");
    const [tasks] = await Promise.all([loadBattery(dir)]);
    const task = tasks[0]!;

    // Concurrent same-path resolves must produce the identical function instance —
    // the shared promise is what prevents the live tsx loader from being raced.
    const [first, second, third] = await Promise.all([
      resolveChecker(task, dir),
      resolveChecker(task, dir),
      resolveChecker(task, dir)
    ]);
    expect(second).toBe(first);
    expect(third).toBe(first);
  });

  it("does not poison the cache when an import fails", async () => {
    const dir = join(tmpdir(), `bench-battery-poison-${process.pid}-${Date.now()}`);
    writeTask(dir, "l2-missing-checker", minimalTask("l2-missing-checker"));
    const tasks = await loadBattery(dir);
    const task = tasks[0]!;
    rmSync(join(dir, "l2-missing-checker", "checker.ts"));

    await expect(resolveChecker(task, dir)).rejects.toThrow(/checker module not found/);
    writeFileSync(
      join(dir, "l2-missing-checker", "checker.ts"),
      "export const check = () => ({ success: true, evidence: [] });\n",
      "utf8"
    );
    await expect(resolveChecker(task, dir)).resolves.toBeTypeOf("function");
  });

  it("preloads every unique checker for a battery", async () => {
    const dir = join(tmpdir(), `bench-battery-preload-${process.pid}-${Date.now()}`);
    writeCheckerTask(dir, "l2-preload-a");
    writeCheckerTask(dir, "l2-preload-b");
    const tasks = await loadBattery(dir);

    await expect(preloadCheckers(tasks, dir)).resolves.toBeUndefined();
    const checker = await resolveChecker(tasks[0]!, dir);
    expect(checker).toBeTypeOf("function");
  });

  it("fails fast during preloading if a checker module is missing", async () => {
    const dir = join(tmpdir(), `bench-battery-preload-missing-${process.pid}-${Date.now()}`);
    writeCheckerTask(dir, "l2-preload-missing");
    const tasks = await loadBattery(dir);
    rmSync(join(dir, "l2-preload-missing", "checker.ts"));

    await expect(preloadCheckers(tasks, dir)).rejects.toThrow(/l2-preload-missing: checker module not found/);
  });

  it("fails fast during preloading if a checker module fails to import", async () => {
    const dir = join(tmpdir(), `bench-battery-preload-invalid-${process.pid}-${Date.now()}`);
    writeCheckerTask(dir, "l2-preload-invalid");
    writeFileSync(
      join(dir, "l2-preload-invalid", "checker.ts"),
      "throw new Error(\"syntax or top-level import crash\");\n",
      "utf8"
    );
    const tasks = await loadBattery(dir);

    await expect(preloadCheckers(tasks, dir)).rejects.toThrow(/l2-preload-invalid: failed to import checker module at/);
  });

  it("fails fast during preloading if a checker module does not export check", async () => {
    const dir = join(tmpdir(), `bench-battery-preload-nocheck-${process.pid}-${Date.now()}`);
    writeCheckerTask(dir, "l2-preload-nocheck");
    writeFileSync(
      join(dir, "l2-preload-nocheck", "checker.ts"),
      "export const wrong = 123;\n",
      "utf8"
    );
    const tasks = await loadBattery(dir);

    await expect(preloadCheckers(tasks, dir)).rejects.toThrow(/l2-preload-nocheck: checker module must export function check/);
  });
});
