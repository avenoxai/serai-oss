import { existsSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { flattenHubSeed, loadBattery, validateL2TaskSpec } from "../../src/l2/battery.js";
import { runL2TaskChecker } from "../../src/l2/checkers.js";
import type { L2HubSeedManifest, L2TaskSpec } from "../../src/l2/types.js";
import { batteryV4Dir, copyTaskFixture, readAllText, removeWorkdir } from "./helpers.js";

// Pinned v4 composition — the "hard quality" expansion (operator request 2026-06-20, overnight run).
// Built to attack the v3 finding that hub-lift on quality/workdir tasks was ~0pp: these quality tasks
// are NON-brute-forceable (ledger-enforced procedures, anti-pattern traps where the naive solution
// provably fails the checker, cross-file/convention invariants), so the hub's seeded skill/memory is
// load-bearing. Presence/fact tasks add versioned-current + convention-code situations. Any add/remove
// or stratum/parity/family change MUST update this list and the tallies below.
const expectedTaskIds = [
  "l2-anti-mantle-redaction-scope-ap",
  "l2-anti-ravine-retry-jitter-ap",
  "l2-convention-lumen-review-ledger-cv",
  "l2-fact-pilcrow-drain-window-fc",
  "l2-fact-saltmarsh-quota-window-fc",
  "l2-fact-tindle-lease-header-fc",
  "l2-fact-vaultwell-egress-ceiling-fc",
  "l2-fact-vellum-reject-code-fc",
  "l2-procedure-cobalt-release-gate-pq",
  "l2-procedure-helix-schema-apply-pq",
  "l2-synthesis-argent-route-envelope-sy",
  "l2-synthesis-tessera-artifact-key-sy"
].sort();

const expectedComposition = {
  total: 12,
  presence: 5,
  quality: 7,
  hubOnly: 5,
  workdir: 7,
  families: {
    "fact-recall": 5,
    "anti-pattern": 2,
    convention: 1,
    procedure: 2,
    synthesis: 2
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

describe("L2 battery-v4 integrity", () => {
  let tasks: L2TaskSpec[];

  beforeAll(async () => {
    tasks = await loadBattery(batteryV4Dir);
  });

  it("loads the v4 tasks in taskId order and every spec is schema-valid", () => {
    expect(tasks.map((task) => task.taskId)).toEqual(expectedTaskIds);
    expect(tasks.flatMap((task) => validateL2TaskSpec(task))).toEqual([]);
  });

  it("pins the v4 composition", () => {
    expect(tasks).toHaveLength(expectedComposition.total);
    expect(tasks.filter((task) => task.stratum === "presence")).toHaveLength(expectedComposition.presence);
    expect(tasks.filter((task) => task.stratum === "quality")).toHaveLength(expectedComposition.quality);
    expect(tasks.filter((task) => task.parity === "hub-only")).toHaveLength(expectedComposition.hubOnly);
    expect(tasks.filter((task) => task.parity === "workdir")).toHaveLength(expectedComposition.workdir);
    expect(
      Object.fromEntries(
        (["fact-recall", "anti-pattern", "convention", "procedure", "synthesis"] as const).map((family) => [
          family,
          tasks.filter((task) => task.family === family).length
        ])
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
      const fixtureText = readAllText(join(batteryV4Dir, task.taskId, "fixture"));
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
      expect(existsSync(join(batteryV4Dir, task.taskId, "fixture")), `${task.taskId} fixture missing`).toBe(true);
      expect(
        existsSync(join(batteryV4Dir, task.taskId, task.expected.checkerModule)),
        `${task.taskId} checker missing`
      ).toBe(true);
    }
  });

  it.each(expectedTaskIds)("checker fails against pristine fixture: %s", async (taskId) => {
    const task = tasks.find((candidate) => candidate.taskId === taskId);
    expect(task).toBeDefined();
    const workdir = await copyTaskFixture(taskId, batteryV4Dir);
    try {
      const result = await runL2TaskChecker(task as L2TaskSpec, batteryV4Dir, workdir);
      expect(result.success, result.evidence.join("\n")).toBe(false);
      expect(result.evidence.length).toBeGreaterThan(0);
    } finally {
      removeWorkdir(workdir);
    }
  });
});
