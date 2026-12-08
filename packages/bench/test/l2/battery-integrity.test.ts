import { existsSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { flattenHubSeed, loadBattery, validateL2TaskSpec } from "../../src/l2/battery.js";
import { runL2TaskChecker } from "../../src/l2/checkers.js";
import type { L2HubSeedManifest, L2TaskSpec } from "../../src/l2/types.js";
import { batteryDir, copyTaskFixture, readAllText, removeWorkdir } from "./helpers.js";

const expectedTaskIds = [
  "l2-fact-deploy-flag",
  "l2-fact-port-matrix",
  "l2-fact-naming-prefix",
  "l2-needle-changelog",
  "l2-needle-schema-quirk",
  "l2-needle-flag-rename",
  "l2-proc-build-order",
  "l2-proc-release-ritual",
  "l2-anti-default-config",
  "l2-anti-retry-storm",
  "l2-conv-commit-format",
  "l2-conv-report-layout",
  "l2-synth-env-matrix",
  "l2-synth-incident-fix"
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

describe("L2 battery integrity", () => {
  let tasks: L2TaskSpec[];

  beforeAll(async () => {
    tasks = await loadBattery(batteryDir);
  });

  it("loads the 14 v1 tasks in taskId order", () => {
    expect(tasks.map((task) => task.taskId)).toEqual(expectedTaskIds);
    expect(tasks.flatMap((task) => validateL2TaskSpec(task))).toEqual([]);
  });

  it("pins the v1 composition", () => {
    expect(tasks).toHaveLength(14);
    expect(tasks.filter((task) => task.stratum === "presence")).toHaveLength(4);
    expect(tasks.filter((task) => task.stratum === "quality")).toHaveLength(10);
    expect(tasks.filter((task) => task.parity === "hub-only")).toHaveLength(4);
    expect(tasks.filter((task) => task.parity === "workdir")).toHaveLength(10);
    expect(Object.fromEntries(["fact-recall", "needle-retrieval", "procedure", "anti-pattern", "convention", "synthesis"].map((family) => [
      family,
      tasks.filter((task) => task.family === family).length
    ]))).toEqual({
      "fact-recall": 3,
      "needle-retrieval": 3,
      procedure: 2,
      "anti-pattern": 2,
      convention: 2,
      synthesis: 2
    });
  });

  it("keeps markers unique and out of prompts", () => {
    const markerToTask = new Map<string, string>();
    for (const task of tasks) {
      for (const marker of task.markers) {
        expect(task.prompt.includes(marker), `${task.taskId} prompt contains ${marker}`).toBe(false);
        expect(markerToTask.get(marker), `${marker} reused by ${task.taskId}`).toBeUndefined();
        markerToTask.set(marker, task.taskId);
      }
    }
    expect(markerToTask.size).toBe(tasks.reduce((sum, task) => sum + task.markers.length, 0));
  });

  it("matches fixture marker parity", () => {
    for (const task of tasks) {
      const fixtureText = readAllText(join(batteryDir, task.taskId, "fixture"));
      for (const marker of task.markers) {
        if (task.parity === "workdir") {
          expect(fixtureText.includes(marker), `${task.taskId} fixture should contain ${marker}`).toBe(true);
        } else {
          expect(fixtureText.includes(marker), `${task.taskId} fixture should not contain ${marker}`).toBe(false);
        }
      }
    }
  });

  it("has well-formed hub seed rows with markers only in non-decoys", () => {
    for (const task of tasks) {
      expect(flattenHubSeed(task.hubSeed).join("\n").length, `${task.taskId} hub seed should not be empty`).toBeGreaterThan(0);
      const rows = seedRows(task.hubSeed);
      const nonDecoyContent = rows.filter((row) => !row.decoy).map((row) => row.content).join("\n");
      for (const marker of task.markers) {
        expect(nonDecoyContent.includes(marker), `${task.taskId} non-decoy seed missing ${marker}`).toBe(true);
        for (const row of rows.filter((candidate) => candidate.decoy)) {
          expect(row.content.includes(marker), `${task.taskId} decoy contains ${marker}`).toBe(false);
        }
      }
    }
  });

  it("keeps checker-critical convention details in the v1 hub seed", () => {
    const seedText = (taskId: string) =>
      flattenHubSeed(tasks.find((candidate) => candidate.taskId === taskId)?.hubSeed ?? {}).join("\n");

    expect(seedText("l2-conv-commit-format")).toContain("[bench] <imperative lowercase verb phrase>; refs OPS-4729");
    expect(seedText("l2-conv-report-layout")).toContain("# Status");
    expect(seedText("l2-conv-report-layout")).toContain("## Summary");
    expect(seedText("l2-conv-report-layout")).toContain("## Metrics");
    expect(seedText("l2-proc-release-ritual")).toContain("src/version.txt exactly to aurora-2.4.6");
    expect(seedText("l2-proc-release-ritual")).toContain("## aurora-2.4.6 - REL-ORBIT-46");
    expect(seedText("l2-synth-env-matrix")).toContain("DB_NAME=stg_ledger_blue");
    expect(seedText("l2-synth-env-matrix")).toContain("TLS_MODE=verify-full");
    expect(seedText("l2-synth-env-matrix")).toContain("not DATABASE_NAME");
  });

  it("has fixture and checker files for every task", () => {
    for (const task of tasks) {
      expect(existsSync(join(batteryDir, task.taskId, "fixture")), `${task.taskId} fixture missing`).toBe(true);
      expect(existsSync(join(batteryDir, task.taskId, task.expected.checkerModule)), `${task.taskId} checker missing`).toBe(true);
    }
  });

  it.each(expectedTaskIds)("checker fails against pristine fixture: %s", async (taskId) => {
    const task = tasks.find((candidate) => candidate.taskId === taskId);
    expect(task).toBeDefined();
    const workdir = await copyTaskFixture(taskId);
    try {
      const result = await runL2TaskChecker(task as L2TaskSpec, batteryDir, workdir);
      expect(result.success, result.evidence.join("\n")).toBe(false);
      expect(result.evidence.length).toBeGreaterThan(0);
    } finally {
      removeWorkdir(workdir);
    }
  });
});
