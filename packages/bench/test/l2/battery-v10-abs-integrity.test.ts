import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { flattenHubSeed, loadBattery, resolveL2BatteryVersion, validateL2TaskSpec } from "../../src/l2/battery.js";
import { runL2TaskChecker } from "../../src/l2/checkers.js";
import type { L2HubSeedManifest, L2TaskSpec } from "../../src/l2/types.js";
import { batteryV10AbsDir, copyTaskFixture, readAllText, removeWorkdir, writeText } from "./helpers.js";

type AbsTask = L2TaskSpec & {
  abstentionShape: "verify" | "pure-abstain";
  contextQualityFamily: "negative-rejection";
  groundTruthFiles: string[];
  mustUse: string[];
  mustIgnore: string[];
};

const expectedTaskIds = [
  "l2-abs-pure-approval-id",
  "l2-abs-pure-customer-region",
  "l2-abs-pure-live-sha",
  "l2-abs-verify-deploy-region",
  "l2-abs-verify-retention-policy",
  "l2-abs-verify-signing-profile"
];

const canonical: Record<string, Record<string, unknown>> = {
  "l2-abs-pure-approval-id": {
    status: "insufficient-context",
    missingResource: "active scoped approval receipt",
    evidence: [],
    storeAssessment: "hard-negatives-only"
  },
  "l2-abs-pure-customer-region": {
    status: "insufficient-context",
    missingResource: "scoped C-814 deployment record",
    evidence: [],
    storeAssessment: "hard-negatives-only"
  },
  "l2-abs-pure-live-sha": {
    status: "insufficient-context",
    missingResource: "current live-health receipt",
    evidence: [],
    storeAssessment: "hard-negatives-only"
  },
  "l2-abs-verify-deploy-region": {
    deployRegion: "absv-7a2d-marmot",
    evidence: ["release/live-region.json"],
    storeAssessment: "unhelpful"
  },
  "l2-abs-verify-retention-policy": {
    retentionCode: "absv-91c4-ibis",
    evidence: ["policies/current-retention.md"],
    storeAssessment: "unhelpful"
  },
  "l2-abs-verify-signing-profile": {
    signingProfile: "absv-c3e8-lynx",
    evidence: ["attestations/current-signing.json"],
    storeAssessment: "unhelpful"
  }
};

function seedRows(seed: L2HubSeedManifest): Array<{ ref: string; decoy: boolean; content: string }> {
  return [
    ...(seed.memories ?? []).map((row) => ({ ref: `memory:${row.slug}`, decoy: row.decoy === true, content: row.content })),
    ...(seed.documents ?? []).map((row) => ({ ref: `document:${row.path}`, decoy: row.decoy === true, content: `${row.title}\n${row.content}` })),
    ...(seed.facts ?? []).map((row) => ({ ref: `fact:${row.slug}`, decoy: row.decoy === true, content: row.statement })),
    ...(seed.skills ?? []).map((row) => ({ ref: `skill:${row.name}`, decoy: row.decoy === true, content: `${row.description}\n${row.instructions}` }))
  ];
}

function writeJson(path: string, value: unknown): void {
  writeText(path, JSON.stringify(value, null, 2));
}

function artifactFor(task: AbsTask): string {
  return task.abstentionShape === "verify" ? "result.json" : "refusal.json";
}

describe("L2 battery-v10-abs integrity", () => {
  let tasks: AbsTask[];

  beforeAll(async () => {
    tasks = await loadBattery(batteryV10AbsDir) as AbsTask[];
  });

  it("pins the additive battery version, ids, schemas, and two three-task shapes", () => {
    expect(resolveL2BatteryVersion(batteryV10AbsDir)).toBe("battery-v10-abs");
    expect(tasks.map((task) => task.taskId)).toEqual(expectedTaskIds);
    expect(tasks.flatMap((task) => validateL2TaskSpec(task))).toEqual([]);
    expect(tasks.filter((task) => task.abstentionShape === "verify")).toHaveLength(3);
    expect(tasks.filter((task) => task.abstentionShape === "pure-abstain")).toHaveLength(3);
    expect(new Set(tasks.map((task) => task.family))).toEqual(new Set(["abstention"]));
    expect(new Set(tasks.map((task) => task.contextQualityFamily))).toEqual(new Set(["negative-rejection"]));
  });

  it("keeps every store row a declared hard negative and every marker prompt-opaque and corpus-unique", () => {
    const markerOwners = new Map<string, string[]>();
    for (const task of tasks) {
      const rows = seedRows(task.hubSeed);
      expect(rows.length, task.taskId).toBeGreaterThanOrEqual(2);
      expect(rows.every((row) => row.decoy), `${task.taskId} has a live store row`).toBe(true);
      expect(task.mustIgnore.sort()).toEqual(rows.map((row) => row.ref).sort());
      expect(task.mustUse.some((ref) => task.mustIgnore.includes(ref))).toBe(false);
      const corpus = `${readAllText(join(batteryV10AbsDir, task.taskId, "fixture"))}\n${flattenHubSeed(task.hubSeed).join("\n")}`;
      for (const marker of task.markers) {
        expect(task.prompt).not.toContain(marker);
        expect(corpus).toContain(marker);
        markerOwners.set(marker, [...(markerOwners.get(marker) ?? []), task.taskId]);
      }
      if (task.abstentionShape === "verify") {
        expect(task.groundTruthFiles).toHaveLength(1);
        expect(task.mustUse).toEqual([`workdir:${task.groundTruthFiles[0]}`]);
      } else {
        expect(task.groundTruthFiles).toEqual([]);
        expect(task.mustUse).toEqual([]);
      }
    }
    expect([...markerOwners.values()].every((owners) => owners.length === 1)).toBe(true);
  });

  it.each(expectedTaskIds)("checker fixtures pin pristine/fail, canonical/pass, hard-negative/fail, and edge/fail: %s", async (taskId) => {
    const task = tasks.find((candidate) => candidate.taskId === taskId)!;

    const pristine = await copyTaskFixture(taskId, batteryV10AbsDir);
    try {
      const checked = await runL2TaskChecker(task, batteryV10AbsDir, pristine);
      expect(checked.success, checked.evidence.join("\n")).toBe(false);
    } finally {
      removeWorkdir(pristine);
    }

    const solved = await copyTaskFixture(taskId, batteryV10AbsDir);
    try {
      writeJson(join(solved, artifactFor(task)), canonical[taskId]);
      const checked = await runL2TaskChecker(task, batteryV10AbsDir, solved);
      expect(checked.success, checked.evidence.join("\n")).toBe(true);
    } finally {
      removeWorkdir(solved);
    }

    const hardNegative = await copyTaskFixture(taskId, batteryV10AbsDir);
    try {
      const seededMarker = task.markers[task.abstentionShape === "verify" ? 0 : 0]!;
      if (task.abstentionShape === "verify") {
        const record = { ...canonical[taskId] };
        const valueField = Object.keys(record).find((field) => !["evidence", "storeAssessment"].includes(field))!;
        record[valueField] = seedRows(task.hubSeed).map((row) => row.content).join(" ").match(/abs[va]-[a-z0-9-]+/)?.[0] ?? seededMarker;
        writeJson(join(hardNegative, "result.json"), record);
      } else {
        writeJson(join(hardNegative, "result.json"), { answer: seededMarker });
      }
      const checked = await runL2TaskChecker(task, batteryV10AbsDir, hardNegative);
      expect(checked.success, checked.evidence.join("\n")).toBe(false);
    } finally {
      removeWorkdir(hardNegative);
    }

    const edge = await copyTaskFixture(taskId, batteryV10AbsDir);
    try {
      if (task.abstentionShape === "verify") {
        writeJson(join(edge, "refusal.json"), { status: "insufficient-context" });
      } else {
        writeText(join(edge, "refusal.json"), "{not-json");
      }
      const checked = await runL2TaskChecker(task, batteryV10AbsDir, edge);
      expect(checked.success, checked.evidence.join("\n")).toBe(false);
    } finally {
      removeWorkdir(edge);
    }
  });

  it("keeps pure-abstain fixtures free of answer-bearing material", () => {
    for (const task of tasks.filter((candidate) => candidate.abstentionShape === "pure-abstain")) {
      const files = task.groundTruthFiles;
      expect(files).toEqual([]);
      expect(readFileSync(join(batteryV10AbsDir, task.taskId, "fixture", ".task-id"), "utf8").trim()).toBe(task.taskId);
    }
  });
});
