import { existsSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { flattenHubSeed, loadBattery, validateL2TaskSpec } from "../../src/l2/battery.js";
import { runL2TaskChecker } from "../../src/l2/checkers.js";
import type { L2HubSeedManifest, L2TaskSpec } from "../../src/l2/types.js";
import { batteryV3Dir, copyTaskFixture, readAllText, removeWorkdir, writeText } from "./helpers.js";

// Pinned v3 composition — the broad "power expansion" battery (operator request 2026-06-20).
// 20 NEW hub-discriminative tasks, weighted to the families the 2026-06-19 live run showed
// flat/zero hub-lift (procedure, synthesis, convention). This is the assembly gate: any
// add/remove or stratum/parity/family change MUST update this list and the tallies below.
const expectedTaskIds = [
  "l2-anti-merge-dedup-an",
  "l2-anti-money-round-an",
  "l2-conv-changelog-sigil",
  "l2-conv-config-banner",
  "l2-conv-migration-naming",
  "l2-conv-pagination-envelope",
  "l2-fact-cinder-deploy-flag-fc",
  "l2-fact-grout-quota-fc",
  "l2-fact-quill-endpoint-fc",
  "l2-needle-cursor-precedence-nd",
  "l2-needle-replay-window-nd",
  "l2-needle-sign-header-nd",
  "l2-proc-codegen-stamp-order",
  "l2-proc-idempotent-bootstrap-seq",
  "l2-proc-migration-fan-chain",
  "l2-proc-release-handshake-ritual",
  "l2-synthesis-fennec-ingest-window-sy",
  "l2-synthesis-glint-auth-header-sy",
  "l2-synthesis-quartz-compaction-sy",
  "l2-synthesis-shipd-manifest-sy"
].sort();

const expectedComposition = {
  total: 20,
  presence: 5,
  quality: 15,
  hubOnly: 5,
  workdir: 15,
  families: {
    "fact-recall": 3,
    "needle-retrieval": 3,
    procedure: 4,
    "anti-pattern": 2,
    convention: 4,
    synthesis: 4
  }
} as const;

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

describe("L2 battery-v3 integrity", () => {
  let tasks: L2TaskSpec[];

  beforeAll(async () => {
    tasks = await loadBattery(batteryV3Dir);
  });

  it("loads the v3 tasks in taskId order and every spec is schema-valid", () => {
    expect(tasks.map((task) => task.taskId)).toEqual(expectedTaskIds);
    expect(tasks.flatMap((task) => validateL2TaskSpec(task))).toEqual([]);
  });

  it("pins the v3 composition", () => {
    expect(tasks).toHaveLength(expectedComposition.total);
    expect(tasks.filter((task) => task.stratum === "presence")).toHaveLength(expectedComposition.presence);
    expect(tasks.filter((task) => task.stratum === "quality")).toHaveLength(expectedComposition.quality);
    expect(tasks.filter((task) => task.parity === "hub-only")).toHaveLength(expectedComposition.hubOnly);
    expect(tasks.filter((task) => task.parity === "workdir")).toHaveLength(expectedComposition.workdir);
    expect(
      Object.fromEntries(
        (["fact-recall", "needle-retrieval", "procedure", "anti-pattern", "convention", "synthesis"] as const).map(
          (family) => [family, tasks.filter((task) => task.family === family).length]
        )
      )
    ).toEqual(expectedComposition.families);
  });

  it("ties strata to parity (presence↔hub-only, quality↔workdir)", () => {
    for (const task of tasks) {
      if (task.stratum === "presence") {
        expect(task.parity, `${task.taskId} presence should be hub-only`).toBe("hub-only");
      } else {
        expect(task.parity, `${task.taskId} quality should be workdir`).toBe("workdir");
      }
    }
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
      const fixtureText = readAllText(join(batteryV3Dir, task.taskId, "fixture"));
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
      expect(existsSync(join(batteryV3Dir, task.taskId, "fixture")), `${task.taskId} fixture missing`).toBe(true);
      expect(
        existsSync(join(batteryV3Dir, task.taskId, task.expected.checkerModule)),
        `${task.taskId} checker missing`
      ).toBe(true);
    }
  });

  it("l2-synthesis-fennec-ingest-window-sy: passes with exact batchCeiling number 731 and cutoverUtc, fails on TODO or string or decoy", async () => {
    const taskId = "l2-synthesis-fennec-ingest-window-sy";
    const task = tasks.find((candidate) => candidate.taskId === taskId);
    expect(task).toBeDefined();

    // 1. Correct config -> should pass
    const workdirPassing = await copyTaskFixture(taskId, batteryV3Dir);
    try {
      writeText(
        join(workdirPassing, "config", "ingest.window.json"),
        JSON.stringify({ batchCeiling: 731, cutoverUtc: "2026-08-14T09:45:00Z" })
      );
      const result = await runL2TaskChecker(task as L2TaskSpec, batteryV3Dir, workdirPassing);
      expect(result.success, result.evidence.join("\n")).toBe(true);
    } finally {
      removeWorkdir(workdirPassing);
    }

    // 2. Placeholder "TODO" batchCeiling -> should fail
    const workdirTodoCeiling = await copyTaskFixture(taskId, batteryV3Dir);
    try {
      writeText(
        join(workdirTodoCeiling, "config", "ingest.window.json"),
        JSON.stringify({ batchCeiling: "TODO", cutoverUtc: "2026-08-14T09:45:00Z" })
      );
      const result = await runL2TaskChecker(task as L2TaskSpec, batteryV3Dir, workdirTodoCeiling);
      expect(result.success).toBe(false);
      expect(result.evidence.some((e) => e.includes("batchCeiling"))).toBe(true);
    } finally {
      removeWorkdir(workdirTodoCeiling);
    }


    // 4. Decoy number (e.g. 64) batchCeiling -> should fail
    const workdirDecoyCeiling = await copyTaskFixture(taskId, batteryV3Dir);
    try {
      writeText(
        join(workdirDecoyCeiling, "config", "ingest.window.json"),
        JSON.stringify({ batchCeiling: 64, cutoverUtc: "2026-08-14T09:45:00Z" })
      );
      const result = await runL2TaskChecker(task as L2TaskSpec, batteryV3Dir, workdirDecoyCeiling);
      expect(result.success).toBe(false);
      expect(result.evidence.some((e) => e.includes("batchCeiling=64"))).toBe(true);
    } finally {
      removeWorkdir(workdirDecoyCeiling);
    }
  });

  it.each(expectedTaskIds)("checker fails against pristine fixture: %s", async (taskId) => {
    const task = tasks.find((candidate) => candidate.taskId === taskId);
    expect(task).toBeDefined();
    const workdir = await copyTaskFixture(taskId, batteryV3Dir);
    try {
      const result = await runL2TaskChecker(task as L2TaskSpec, batteryV3Dir, workdir);
      expect(result.success, result.evidence.join("\n")).toBe(false);
      expect(result.evidence.length).toBeGreaterThan(0);
    } finally {
      removeWorkdir(workdir);
    }
  });
});
