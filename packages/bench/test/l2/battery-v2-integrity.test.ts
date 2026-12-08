import { existsSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { flattenHubSeed, loadBattery, validateL2TaskSpec } from "../../src/l2/battery.js";
import { runL2TaskChecker } from "../../src/l2/checkers.js";
import type { L2HubSeedManifest, L2TaskSpec } from "../../src/l2/types.js";
import { batteryV2Dir, copyTaskFixture, readAllText, removeWorkdir } from "./helpers.js";

// Pinned v2 composition — counted from packages/bench/battery/v2 at assembly time.
// This is the assembly gate: if a task is added/removed or its stratum/parity/family
// changes, this list and the tallies below MUST be updated deliberately, not silently.
const expectedTaskIds = [
  "l2-anti-default-config",
  "l2-anti-nplusone-query",
  "l2-anti-pagination-truncation",
  "l2-anti-retry-storm",
  "l2-conv-commit-format",
  "l2-conv-error-envelope",
  "l2-conv-log-redaction",
  "l2-conv-report-layout",
  "l2-fact-deploy-flag",
  "l2-fact-feature-flag-token",
  "l2-fact-naming-prefix",
  "l2-fact-port-matrix",
  "l2-fact-quota-window",
  "l2-fact-region-endpoint",
  "l2-fact-webhook-secret-header",
  "l2-needle-changelog",
  "l2-needle-config-key",
  "l2-needle-config-precedence",
  "l2-needle-error-code-owner",
  "l2-needle-feature-flag-default",
  "l2-needle-flag-rename",
  "l2-needle-schema-quirk",
  "l2-proc-build-order",
  "l2-proc-migration-chain",
  "l2-proc-release-ritual",
  "l2-synth-env-matrix",
  "l2-synth-incident-fix",
  "l2-synth-rate-limit",
  "l2-synth-rollout-window"
].sort();

const expectedComposition = {
  total: 29,
  presence: 8,
  quality: 21,
  hubOnly: 8,
  workdir: 21,
  families: {
    "fact-recall": 7,
    "needle-retrieval": 7,
    procedure: 3,
    "anti-pattern": 4,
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

describe("L2 battery-v2 integrity", () => {
  let tasks: L2TaskSpec[];

  beforeAll(async () => {
    tasks = await loadBattery(batteryV2Dir);
  });

  it("loads the v2 tasks in taskId order and every spec is schema-valid", () => {
    expect(tasks.map((task) => task.taskId)).toEqual(expectedTaskIds);
    expect(tasks.flatMap((task) => validateL2TaskSpec(task))).toEqual([]);
  });

  it("pins the v2 composition", () => {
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
      const fixtureText = readAllText(join(batteryV2Dir, task.taskId, "fixture"));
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

  it("keeps checker-critical convention details in the v2 hub seed", () => {
    const seedText = (taskId: string) =>
      flattenHubSeed(tasks.find((candidate) => candidate.taskId === taskId)?.hubSeed ?? {}).join("\n");

    expect(seedText("l2-conv-commit-format")).toContain("[bench] <imperative lowercase verb phrase>; refs OPS-4729");
    expect(seedText("l2-conv-report-layout")).toContain("Layout-QZ91");
    expect(seedText("l2-proc-release-ritual")).toContain("src/version.txt exactly to aurora-2.4.6");
    expect(seedText("l2-proc-release-ritual")).toContain("## aurora-2.4.6 - REL-ORBIT-46");
    expect(seedText("l2-synth-env-matrix")).toContain("DB_NAME=stg_ledger_blue");
    expect(seedText("l2-synth-env-matrix")).toContain("TLS_MODE=verify-full");
    expect(seedText("l2-synth-env-matrix")).toContain("not DATABASE_NAME");
  });

  it("has fixture and checker files for every task", () => {
    for (const task of tasks) {
      expect(existsSync(join(batteryV2Dir, task.taskId, "fixture")), `${task.taskId} fixture missing`).toBe(true);
      expect(
        existsSync(join(batteryV2Dir, task.taskId, task.expected.checkerModule)),
        `${task.taskId} checker missing`
      ).toBe(true);
    }
  });

  it.each(expectedTaskIds)("checker fails against pristine fixture: %s", async (taskId) => {
    const task = tasks.find((candidate) => candidate.taskId === taskId);
    expect(task).toBeDefined();
    const workdir = await copyTaskFixture(taskId, batteryV2Dir);
    try {
      const result = await runL2TaskChecker(task as L2TaskSpec, batteryV2Dir, workdir);
      expect(result.success, result.evidence.join("\n")).toBe(false);
      expect(result.evidence.length).toBeGreaterThan(0);
    } finally {
      removeWorkdir(workdir);
    }
  });
});
