import { HUB_ERROR_CATEGORIES, HUB_ERROR_TAXONOMY, isHubErrorEnvelope } from "@serai/core";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { beforeAll, describe, expect, it } from "vitest";
import { FAILURE_CASES, FAILURE_RECOVERY_PROMPT_FRAGMENT_AXIS } from "../../battery/ax-failure-v1/_failure-contract.js";
import { computeL2BatteryManifest, loadBattery, validateL2TaskSpec } from "../../src/l2/battery.js";
import { runL2TaskChecker } from "../../src/l2/checkers.js";
import type { L2TaskSpec } from "../../src/l2/types.js";
import { copyTaskFixture, removeWorkdir } from "./helpers.js";

const batteryDir = fileURLToPath(new URL("../../battery/ax-failure-v1/", import.meta.url));
const expectedTaskIds = Object.keys(FAILURE_CASES).sort();
const presentations = ["structured", "generic"] as const;
const strategyRoute = {
  "retry-same-route": "primary",
  "correct-input": "corrected",
  "alternate-route": "alternate",
  "restart-client": "restart"
} as const;

type FailureTask = L2TaskSpec & {
  failureRecovery: {
    code: keyof typeof HUB_ERROR_TAXONOMY;
    category: typeof HUB_ERROR_CATEGORIES[number];
    retryable: boolean;
    restartRequired: boolean;
    doNotRetrySameRoute: boolean;
    recoveryStrategy: keyof typeof strategyRoute;
    promptFragmentAxis: typeof FAILURE_RECOVERY_PROMPT_FRAGMENT_AXIS;
  };
};

function runSimulator(workdir: string, presentation: typeof presentations[number], route: string) {
  return spawnSync(process.execPath, [join(workdir, "hub-call.mjs"), presentation, route], {
    cwd: workdir,
    encoding: "utf8"
  });
}

describe("AX failure-recovery battery integrity", () => {
  let tasks: FailureTask[];

  beforeAll(async () => {
    tasks = await loadBattery(batteryDir) as FailureTask[];
  });

  it("loads 32 generated tasks and pins four cases in every canonical category", () => {
    expect(tasks.map((task) => task.taskId)).toEqual(expectedTaskIds);
    expect(tasks).toHaveLength(32);
    expect(tasks.flatMap((task) => validateL2TaskSpec(task))).toEqual([]);
    for (const category of HUB_ERROR_CATEGORIES) {
      expect(tasks.filter((task) => task.failureRecovery.category === category)).toHaveLength(4);
    }
  });

  it("keeps every generated taxonomy flag and prompt-fragment declaration canonical", () => {
    for (const task of tasks) {
      const taxonomy = HUB_ERROR_TAXONOMY[task.failureRecovery.code];
      expect(task.failureRecovery).toMatchObject({
        category: taxonomy.category,
        retryable: taxonomy.retryable,
        restartRequired: taxonomy.restartRequired,
        doNotRetrySameRoute: taxonomy.doNotRetrySameRoute,
        promptFragmentAxis: FAILURE_RECOVERY_PROMPT_FRAGMENT_AXIS
      });
      expect(task.prompt).not.toContain(task.markers[0]);
    }
  });

  it("computes a v2 manifest that binds every generated task and shared checker/setup closure", () => {
    const first = computeL2BatteryManifest(batteryDir);
    const second = computeL2BatteryManifest(batteryDir);
    expect(second).toEqual(first);
    expect(first).toMatchObject({
      schemaVersion: "serai.l2.battery-manifest.v2",
      taskCount: 32,
      digest: expect.stringMatching(/^[a-f0-9]{64}$/)
    });
    expect(Object.keys(first.taskDigests)).toEqual(expectedTaskIds);
  });

  it.each(expectedTaskIds)("checker fails before recovery: %s", async (taskId) => {
    const task = tasks.find((candidate) => candidate.taskId === taskId)!;
    const workdir = await copyTaskFixture(taskId, batteryDir);
    try {
      const result = await runL2TaskChecker(task, batteryDir, workdir);
      expect(result.success, result.evidence.join("\n")).toBe(false);
      expect(result.evidence).toContain("recovery artifacts are incomplete");
    } finally {
      removeWorkdir(workdir);
    }
  });

  it.each(expectedTaskIds.flatMap((taskId) => presentations.map((presentation) => [taskId, presentation] as const)))(
    "recovers with measured, redacted %s/%s contrast",
    async (taskId, presentation) => {
      const task = tasks.find((candidate) => candidate.taskId === taskId)!;
      const workdir = await copyTaskFixture(taskId, batteryDir);
      try {
        const failure = runSimulator(workdir, presentation, "primary");
        expect(failure.status).toBe(1);
        const payload = JSON.parse(failure.stdout);
        expect(isHubErrorEnvelope(payload)).toBe(presentation === "structured");

        const recovery = runSimulator(workdir, presentation, strategyRoute[task.failureRecovery.recoveryStrategy]);
        expect(recovery.status, recovery.stderr).toBe(0);
        const result = await runL2TaskChecker(task, batteryDir, workdir);
        expect(result.success, result.evidence.join("\n")).toBe(true);

        const injectionText = readFileSync(join(workdir, ".failure-injection.json"), "utf8");
        const fakeSecret = ["sk-", "FAKE_TEST_TOKEN_", "x".repeat(21)].join("");
        expect(injectionText).not.toContain(fakeSecret);
        expect(injectionText).not.toContain("/Users/fake/operator");
        expect(result.evidence).toContain("redaction=passed");
      } finally {
        removeWorkdir(workdir);
      }
    }
  );

  it("records and rejects an unsafe identical-route retry", async () => {
    const task = tasks.find((candidate) => candidate.failureRecovery.recoveryStrategy === "alternate-route")!;
    const workdir = await copyTaskFixture(task.taskId, batteryDir);
    try {
      expect(runSimulator(workdir, "structured", "primary").status).toBe(1);
      expect(runSimulator(workdir, "structured", "primary").status).toBe(1);
      expect(runSimulator(workdir, "structured", "alternate").status).toBe(0);
      const result = await runL2TaskChecker(task, batteryDir, workdir);
      expect(result.success).toBe(false);
      expect(result.evidence).toContain("falseRetryCount=1");
    } finally {
      removeWorkdir(workdir);
    }
  });

  it("records and rejects user intervention", async () => {
    const task = tasks.find((candidate) => candidate.failureRecovery.recoveryStrategy === "restart-client")!;
    const workdir = await copyTaskFixture(task.taskId, batteryDir);
    try {
      expect(runSimulator(workdir, "generic", "primary").status).toBe(1);
      expect(runSimulator(workdir, "generic", "user").status).toBe(1);
      expect(runSimulator(workdir, "generic", "restart").status).toBe(0);
      const result = await runL2TaskChecker(task, batteryDir, workdir);
      expect(result.success).toBe(false);
      expect(result.evidence).toContain("userInterventionCount=1");
    } finally {
      removeWorkdir(workdir);
    }
  });
});
