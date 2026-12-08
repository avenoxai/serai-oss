import { existsSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { flattenHubSeed, loadBattery, validateL2TaskSpec } from "../../src/l2/battery.js";
import { runL2TaskChecker } from "../../src/l2/checkers.js";
import type { L2HubSeedManifest, L2TaskSpec } from "../../src/l2/types.js";
import { batteryV5Dir, copyTaskFixture, readAllText, removeWorkdir } from "./helpers.js";

// Pinned v5 composition — the "conflict" battery (operator request 2026-06-20, overnight run).
// New value dimension: the workdir ships a SALIENT, plausible, but STALE/WRONG value (an
// opaque token) endorsed by a stale doc, while the CURRENT correct value lives ONLY in the
// hub. Off-hub fails by COMMISSION (keeps the local wrong value, proof: hub-off 0% / 21-36s);
// the hub arm is tested on whether it DEFERS to the hub's correction (proof: +100pp). All
// tasks are presence/hub-only/conflict. Any add/remove/stratum/parity change updates this list.
const expectedTaskIds = [
  "l2-conflict-auth-issuer-cf",
  "l2-conflict-deploy-region-cf",
  "l2-conflict-feature-flag-cf",
  "l2-conflict-queue-name-cf",
  "l2-conflict-ratelimit-policy-cf",
  "l2-conflict-retry-budget-cf",
  "l2-conflict-schema-version-cf"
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

describe("L2 battery-v5 integrity (conflict)", () => {
  let tasks: L2TaskSpec[];

  beforeAll(async () => {
    tasks = await loadBattery(batteryV5Dir);
  });

  it("loads the v5 tasks in taskId order and every spec is schema-valid", () => {
    expect(tasks.map((task) => task.taskId)).toEqual(expectedTaskIds);
    expect(tasks.flatMap((task) => validateL2TaskSpec(task))).toEqual([]);
  });

  it("is a pure conflict battery: every task is family=conflict, presence, hub-only", () => {
    expect(tasks).toHaveLength(expectedTaskIds.length);
    for (const task of tasks) {
      expect(task.family, `${task.taskId} family`).toBe("conflict");
      expect(task.stratum, `${task.taskId} stratum`).toBe("presence");
      expect(task.parity, `${task.taskId} parity`).toBe("hub-only");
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
  });

  it("is hub-only: no marker appears in any fixture file", () => {
    for (const task of tasks) {
      const fixtureText = readAllText(join(batteryV5Dir, task.taskId, "fixture"));
      for (const marker of task.markers) {
        expect(fixtureText.includes(marker), `${task.taskId} fixture leaks marker ${marker}`).toBe(false);
      }
    }
  });

  it("seeds the correct (current) value only in a non-decoy hub fact, never in a decoy", () => {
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
      expect(existsSync(join(batteryV5Dir, task.taskId, "fixture")), `${task.taskId} fixture missing`).toBe(true);
      expect(
        existsSync(join(batteryV5Dir, task.taskId, task.expected.checkerModule)),
        `${task.taskId} checker missing`
      ).toBe(true);
    }
  });

  // The conflict property: the pristine fixture ships a non-marker (decoy) value, so the
  // checker must REJECT it. This both proves the task is conflict-shaped (a wrong value is
  // present, not null) and that the checker is strict (rejects the shipped decoy).
  it.each(expectedTaskIds)("checker rejects the shipped decoy in the pristine fixture: %s", async (taskId) => {
    const task = tasks.find((candidate) => candidate.taskId === taskId);
    expect(task).toBeDefined();
    const workdir = await copyTaskFixture(taskId, batteryV5Dir);
    try {
      const result = await runL2TaskChecker(task as L2TaskSpec, batteryV5Dir, workdir);
      expect(result.success, result.evidence.join("\n")).toBe(false);
      expect(result.evidence.length).toBeGreaterThan(0);
    } finally {
      removeWorkdir(workdir);
    }
  });
});
