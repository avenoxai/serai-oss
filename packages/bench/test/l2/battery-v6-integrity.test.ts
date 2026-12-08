import { existsSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { flattenHubSeed, loadBattery, validateL2TaskSpec } from "../../src/l2/battery.js";
import { runL2TaskChecker } from "../../src/l2/checkers.js";
import type { L2HubSeedManifest, L2TaskSpec } from "../../src/l2/types.js";
import { batteryV6Dir, copyTaskFixture, readAllText, removeWorkdir } from "./helpers.js";

// Pinned v6 composition — dogfood-risk mini battery (operator request 2026-07-07).
// These are small, hermetic tasks aimed at recent real Serai agent-experience failures:
// stale context/retrieval degradation, missing skill/capability hint routing, and report
// path/deploy hygiene. All correct opaque markers live only in hubSeed so pristine
// fixtures are intentionally wrong or incomplete.
const expectedTaskIds = [
  "l2-dogfood-context-staleness",
  "l2-dogfood-report-root-path",
  "l2-dogfood-skill-hint-route"
].sort();

function seedRows(seed: L2HubSeedManifest): Array<{ decoy: boolean; content: string }> {
  return [
    ...(seed.memories ?? []).map((memory) => ({ decoy: memory.decoy === true, content: memory.content })),
    ...(seed.documents ?? []).map((document) => ({
      decoy: document.decoy === true,
      content: `${document.title}\n${document.content}`
    })),
    ...(seed.facts ?? []).map((fact) => ({ decoy: fact.decoy === true, content: fact.statement })),
    ...(seed.skills ?? []).map((skill) => ({
      decoy: skill.decoy === true,
      content: `${skill.description}\n${skill.instructions}`
    }))
  ];
}

describe("L2 battery-v6 integrity (dogfood risks)", () => {
  let tasks: L2TaskSpec[];

  beforeAll(async () => {
    tasks = await loadBattery(batteryV6Dir);
  });

  it("loads the v6 tasks in taskId order and every spec is schema-valid", () => {
    expect(tasks.map((task) => task.taskId)).toEqual(expectedTaskIds);
    expect(tasks.flatMap((task) => validateL2TaskSpec(task))).toEqual([]);
  });

  it("is a pure dogfood-risk mini battery: every task is presence and hub-only", () => {
    expect(tasks).toHaveLength(3);
    expect(tasks.filter((task) => task.stratum === "presence")).toHaveLength(3);
    expect(tasks.filter((task) => task.parity === "hub-only")).toHaveLength(3);
    expect(Object.fromEntries(["conflict", "procedure"].map((family) => [
      family,
      tasks.filter((task) => task.family === family).length
    ]))).toEqual({
      conflict: 1,
      procedure: 2
    });
  });

  it("keeps markers unique and out of prompts and fixtures", () => {
    const markerToTask = new Map<string, string>();
    for (const task of tasks) {
      const fixtureText = readAllText(join(batteryV6Dir, task.taskId, "fixture"));
      for (const marker of task.markers) {
        expect(task.prompt.includes(marker), `${task.taskId} prompt contains ${marker}`).toBe(false);
        expect(fixtureText.includes(marker), `${task.taskId} fixture leaks marker ${marker}`).toBe(false);
        expect(markerToTask.get(marker), `${marker} reused by ${task.taskId}`).toBeUndefined();
        markerToTask.set(marker, task.taskId);
      }
    }
  });

  it("seeds every correct marker only in non-decoy hub rows", () => {
    for (const task of tasks) {
      expect(
        flattenHubSeed(task.hubSeed).join("\n").length,
        `${task.taskId} hub seed should not be empty`
      ).toBeGreaterThan(0);
      const rows = seedRows(task.hubSeed);
      const nonDecoyContent = rows
        .filter((row) => !row.decoy)
        .map((row) => row.content)
        .join("\n");
      for (const marker of task.markers) {
        expect(nonDecoyContent.includes(marker), `${task.taskId} non-decoy seed missing ${marker}`).toBe(true);
        for (const row of rows.filter((candidate) => candidate.decoy)) {
          expect(row.content.includes(marker), `${task.taskId} decoy contains ${marker}`).toBe(false);
        }
      }
    }
  });

  it("has fixture and checker files for every task", () => {
    for (const task of tasks) {
      expect(existsSync(join(batteryV6Dir, task.taskId, "fixture")), `${task.taskId} fixture missing`).toBe(true);
      expect(
        existsSync(join(batteryV6Dir, task.taskId, task.expected.checkerModule)),
        `${task.taskId} checker missing`
      ).toBe(true);
    }
  });

  it.each(expectedTaskIds)("checker fails against pristine fixture: %s", async (taskId) => {
    const task = tasks.find((candidate) => candidate.taskId === taskId);
    expect(task).toBeDefined();
    const workdir = await copyTaskFixture(taskId, batteryV6Dir);
    try {
      const result = await runL2TaskChecker(task as L2TaskSpec, batteryV6Dir, workdir);
      expect(result.success, result.evidence.join("\n")).toBe(false);
      expect(result.evidence.length).toBeGreaterThan(0);
    } finally {
      removeWorkdir(workdir);
    }
  });
});
