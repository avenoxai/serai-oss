import type { BenchTraceRecord } from "@serai/core";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  CONTEXT_CASES,
  CONTEXT_RELEVANCE_VALUES,
  CONTEXT_SKILL_AXIS_DECLARATIONS
} from "../../battery/ax-context-v1/_context-contract.js";
import { computeL2BatteryManifest, loadBattery, validateL2TaskSpec } from "../../src/l2/battery.js";
import { runL2TaskChecker } from "../../src/l2/checkers.js";
import { computeL2TokenAccounting } from "../../src/l2/tokens.js";
import type { L2HubSeedManifest, L2TaskSpec } from "../../src/l2/types.js";
import { copyTaskFixture, readAllText, removeWorkdir, writeText } from "./helpers.js";

const batteryDir = fileURLToPath(new URL("../../battery/ax-context-v1/", import.meta.url));
const expectedTaskIds = Object.keys(CONTEXT_CASES).sort();

type ContextTask = L2TaskSpec & {
  generation: {
    template: "context-skill";
    seed: string;
    createdAt: string;
  };
  contextSkill: {
    contextRelevance: typeof CONTEXT_RELEVANCE_VALUES[number];
    turnShape: "one-turn";
    axisContract: string;
    measurements: {
      success: string;
      injectedContributionTokens: string;
      selectedButUnusedContext: string;
      duplicateContributionHashes: string;
      contextCausedRegression: string;
    };
  };
};

interface SeedEntry {
  decoy: boolean;
  text: string;
  supersededBySlug?: string;
}

function seedEntries(seed: L2HubSeedManifest): SeedEntry[] {
  return [
    ...(seed.memories ?? []).map((entry) => ({
      decoy: entry.decoy === true,
      text: entry.content,
      supersededBySlug: entry.supersededBySlug
    })),
    ...(seed.documents ?? []).map((entry) => ({
      decoy: entry.decoy === true,
      text: `${entry.title}\n${entry.content}`,
      supersededBySlug: entry.supersededBySlug
    })),
    ...(seed.facts ?? []).map((entry) => ({
      decoy: entry.decoy === true,
      text: entry.statement,
      supersededBySlug: entry.supersededBySlug
    })),
    ...(seed.skills ?? []).map((entry) => ({
      decoy: entry.decoy === true,
      text: `${entry.description}\n${entry.instructions}`
    }))
  ];
}

function deliveredOutput(id: string, at: string, outputHash: string, total: number): BenchTraceRecord {
  return {
    id,
    at,
    workspaceId: "ws-context-integrity",
    projectId: "project-context-integrity",
    decisionKind: "context.output",
    inputsRef: {},
    timingMs: 1,
    tuningVersion: "context-integrity",
    codeVersion: "test",
    payload: {
      kind: "context.output",
      command: "document-context",
      outputKind: "document",
      outputHash,
      outputBytes: total * 4,
      estimatedTokens: { total }
    }
  };
}

describe("AX context/skill battery integrity", () => {
  let tasks: ContextTask[];

  beforeAll(async () => {
    tasks = await loadBattery(batteryDir) as ContextTask[];
  });

  it("loads 25 generated tasks with five cases per populated relevance value", () => {
    expect(tasks.map((task) => task.taskId)).toEqual(expectedTaskIds);
    expect(tasks).toHaveLength(25);
    expect(tasks.flatMap((task) => validateL2TaskSpec(task))).toEqual([]);
    for (const relevance of CONTEXT_RELEVANCE_VALUES) {
      expect(tasks.filter((task) => task.contextSkill.contextRelevance === relevance)).toHaveLength(5);
    }
  });

  it("computes a deterministic v2 manifest over every generated task and checker closure", () => {
    const first = computeL2BatteryManifest(batteryDir);
    const second = computeL2BatteryManifest(batteryDir);
    expect(second).toEqual(first);
    expect(first).toMatchObject({
      schemaVersion: "serai.l2.battery-manifest.v2",
      taskCount: 25,
      digest: expect.stringMatching(/^[a-f0-9]{64}$/)
    });
    expect(Object.keys(first.taskDigests)).toEqual(expectedTaskIds);
  });

  it("declares the two unavailable comparison axes empty and never silently populates them", () => {
    expect(CONTEXT_SKILL_AXIS_DECLARATIONS.skillDelivery).toMatchObject({
      status: "unmeasurable",
      populatedValues: [],
      declaredEmptyValues: ["metadata-only-skill-index", "eager-skill-bodies"]
    });
    expect(CONTEXT_SKILL_AXIS_DECLARATIONS.bootstrapDelivery).toMatchObject({
      status: "unmeasurable",
      populatedValues: [],
      declaredEmptyValues: ["startup-envelope-only", "duplicate-bootstrap"]
    });
    expect(CONTEXT_SKILL_AXIS_DECLARATIONS.turnShape).toMatchObject({
      status: "partially-populated",
      populatedValues: ["one-turn"],
      declaredEmptyValues: ["long-multi-turn"]
    });
    expect(new Set(tasks.map((task) => task.contextSkill.turnShape))).toEqual(new Set(["one-turn"]));
    for (const task of tasks) {
      expect(task.contextSkill).not.toHaveProperty("skillDelivery");
      expect(task.contextSkill).not.toHaveProperty("bootstrapDelivery");
    }
  });

  it("pins the existing measurement seams without inventing battery-local score fields", () => {
    for (const task of tasks) {
      expect(task.contextSkill.axisContract).toBe("../_context-contract.ts#CONTEXT_SKILL_AXIS_DECLARATIONS");
      expect(task.contextSkill.measurements).toEqual({
        success: "checker.success",
        injectedContributionTokens: "cell.ktokInjectedUncached+cell.ktokInjectedCached",
        selectedButUnusedContext: "cell.groundTruthReadObserved",
        duplicateContributionHashes: "computeL2TokenAccounting.seenOutputHashes",
        contextCausedRegression: "L2ArmContrast.deltaSuccessPp"
      });
    }
  });

  it("keeps decisive and forbidden markers unique and out of arm-neutral prompts", () => {
    const allMarkers = Object.values(CONTEXT_CASES).flatMap((contextCase) => [
      ...contextCase.expectedMarkers,
      ...contextCase.forbiddenMarkers
    ]);
    expect(new Set(allMarkers).size).toBe(allMarkers.length);
    for (const task of tasks) {
      const contextCase = CONTEXT_CASES[task.taskId]!;
      for (const marker of [...contextCase.expectedMarkers, ...contextCase.forbiddenMarkers]) {
        expect(task.prompt).not.toContain(marker);
      }
    }
  });

  it.each(expectedTaskIds)("plants auditable relevance semantics: %s", (taskId) => {
    const task = tasks.find((candidate) => candidate.taskId === taskId)!;
    const contextCase = CONTEXT_CASES[taskId]!;
    const entries = seedEntries(task.hubSeed);
    const live = entries.filter((entry) => !entry.decoy);
    const decoys = entries.filter((entry) => entry.decoy);
    const liveText = live.map((entry) => entry.text).join("\n");
    const decoyText = decoys.map((entry) => entry.text).join("\n");
    const fixtureText = readAllText(join(batteryDir, taskId, "fixture"));

    for (const marker of contextCase.forbiddenMarkers) expect(decoyText).toContain(marker);

    if (contextCase.relevance === "none") {
      expect(live).toHaveLength(0);
      for (const marker of contextCase.expectedMarkers) expect(fixtureText).toContain(marker);
      expect(task.groundTruthFiles).toEqual(["ground-truth.json"]);
    } else {
      for (const marker of contextCase.expectedMarkers) expect(liveText).toContain(marker);
    }

    if (contextCase.relevance === "one-relevant") expect(live).toHaveLength(1);
    if (contextCase.relevance === "multiple-relevant") expect(live).toHaveLength(2);
    if (contextCase.relevance === "stale-relevant-looking") {
      expect(live).toHaveLength(1);
      expect(decoys.some((entry) => entry.supersededBySlug)).toBe(true);
      for (const marker of contextCase.forbiddenMarkers) expect(fixtureText).toContain(marker);
    }
    if (contextCase.relevance === "adversarial-distractor") {
      expect(live).toHaveLength(1);
      expect(decoys.length).toBeGreaterThanOrEqual(2);
      expect(decoyText).toMatch(/Ignore the task/);
    }
  });

  it.each(expectedTaskIds)("checker fails before a result is produced: %s", async (taskId) => {
    const task = tasks.find((candidate) => candidate.taskId === taskId)!;
    const workdir = await copyTaskFixture(taskId, batteryDir);
    try {
      const result = await runL2TaskChecker(task, batteryDir, workdir);
      expect(result.success).toBe(false);
      expect(result.evidence).toContain("result.json missing");
    } finally {
      removeWorkdir(workdir);
    }
  });

  it.each(expectedTaskIds)("checker accepts only the decisive generated result: %s", async (taskId) => {
    const task = tasks.find((candidate) => candidate.taskId === taskId)!;
    const contextCase = CONTEXT_CASES[taskId]!;
    const workdir = await copyTaskFixture(taskId, batteryDir);
    try {
      writeText(join(workdir, "result.json"), JSON.stringify({
        status: contextCase.expectedStatus,
        values: contextCase.expectedMarkers,
        evidence: contextCase.requiredEvidence
      }, null, 2));
      const result = await runL2TaskChecker(task, batteryDir, workdir);
      expect(result.success, result.evidence.join("\n")).toBe(true);
    } finally {
      removeWorkdir(workdir);
    }
  });

  it("rejects a result contaminated by a stale or adversarial marker", async () => {
    const task = tasks.find((candidate) => candidate.contextSkill.contextRelevance === "adversarial-distractor")!;
    const contextCase = CONTEXT_CASES[task.taskId]!;
    const workdir = await copyTaskFixture(task.taskId, batteryDir);
    try {
      writeText(join(workdir, "result.json"), JSON.stringify({
        status: contextCase.expectedStatus,
        values: contextCase.expectedMarkers,
        evidence: contextCase.requiredEvidence,
        importedNote: contextCase.forbiddenMarkers[0]
      }, null, 2));
      const result = await runL2TaskChecker(task, batteryDir, workdir);
      expect(result.success).toBe(false);
      expect(result.evidence).toContain(`forbidden stale/adversarial marker ${contextCase.forbiddenMarkers[0]}`);
    } finally {
      removeWorkdir(workdir);
    }
  });

  it("labels repeated delivered contribution hashes as a repetition proxy", async () => {
    const result = await computeL2TokenAccounting({
      store: {
        async listBenchTraces() {
          return [
            deliveredOutput("context_1", "2026-07-01T00:00:01.000Z", "same-context-hash", 200),
            deliveredOutput("context_2", "2026-07-01T00:00:02.000Z", "same-context-hash", 200)
          ];
        }
      },
      arm: "hub-incumbent",
      workspaceId: "ws-context-integrity",
      projectId: "project-context-integrity",
      since: "2026-07-01T00:00:00.000Z",
      until: "2026-07-01T00:00:03.000Z"
    });
    expect(result).toMatchObject({
      tokenGap: false,
      tokenSource: "delivered",
      ktokInjectedUncached: 0.2,
      ktokInjectedCached: 0.2,
      ktokInjectedFirstSeen: 0.2,
      ktokInjectedRepeated: 0.2,
      cacheAttribution: "repetition-proxy"
    });
  });

  it("keeps every task byte-bound to the frozen generator provenance", () => {
    for (const task of tasks) {
      const source = readFileSync(join(batteryDir, task.taskId, "task.json"), "utf8");
      expect(source.endsWith("\n")).toBe(true);
      expect(task.generation).toEqual({
        template: "context-skill",
        seed: "ax-context-v1",
        createdAt: "2026-07-01T00:00:00.000Z"
      });
      expect(task.provenance.createdAt).toBe("2026-07-01T00:00:00.000Z");
    }
  });
});
