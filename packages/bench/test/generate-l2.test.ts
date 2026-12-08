import { HUB_ERROR_CATEGORIES, HUB_ERROR_TAXONOMY } from "@serai/core";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTEXT_RELEVANCE_VALUES,
  CONTEXT_SKILL_AXIS_DECLARATIONS,
  FAILURE_RECOVERY_PROMPT_FRAGMENT_AXIS,
  generateL2Battery,
  listL2Templates,
  resolveL2Template,
  serializeL2Battery,
  writeL2Battery,
  type GeneratedL2TaskSpec
} from "../src/generate/index.js";
import { computeL2BatteryManifest, loadBattery, validateL2TaskSpec } from "../src/l2/battery.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function listFiles(dir: string, root = dir): string[] {
  return readdirSync(dir)
    .sort()
    .flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? listFiles(path, root) : [relative(root, path)];
    });
}

function batteryBytes(dir: string): string {
  return listFiles(dir)
    .map((path) => `${path}\n${readFileSync(join(dir, path), "utf8")}`)
    .join("\n");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("L2 task generator", () => {
  it("ships the AX-14b template library and rejects unknown templates", () => {
    expect(listL2Templates()).toEqual(["failure-recovery", "context-skill"]);
    expect(resolveL2Template("failure-recovery")).toBe("failure-recovery");
    expect(() => resolveL2Template("unknown")).toThrowError(
      "Unknown L2 generator template 'unknown'. Available: failure-recovery, context-skill"
    );
  });

  it.each(listL2Templates())("emits byte-identical %s batteries for the same seed", (template) => {
    const first = serializeL2Battery(generateL2Battery({ template, seed: "ax14b" }));
    const second = serializeL2Battery(generateL2Battery({ template, seed: "ax14b" }));
    expect(second).toBe(first);
  });

  it.each(listL2Templates())("changes %s content identity when the seed changes", (template) => {
    const first = serializeL2Battery(generateL2Battery({ template, seed: "ax14b-a" }));
    const second = serializeL2Battery(generateL2Battery({ template, seed: "ax14b-b" }));
    expect(second).not.toBe(first);
  });

  it("derives 32 failure tasks from the canonical taxonomy with four per category", () => {
    const battery = generateL2Battery({ template: "failure-recovery", seed: "ax-failure-v1" });
    expect(battery.tasks).toHaveLength(32);
    expect(battery.tasks.flatMap((task) => validateL2TaskSpec(task))).toEqual([]);
    expect(new Set(battery.tasks.flatMap((task) => task.markers)).size).toBe(32);

    for (const category of HUB_ERROR_CATEGORIES) {
      expect(battery.tasks.filter((task) => task.failureRecovery?.category === category)).toHaveLength(4);
    }
    for (const task of battery.tasks) {
      const metadata = task.failureRecovery;
      expect(metadata).toBeDefined();
      const canonical = HUB_ERROR_TAXONOMY[metadata!.code];
      expect(metadata).toMatchObject({
        category: canonical.category,
        retryable: canonical.retryable,
        restartRequired: canonical.restartRequired,
        doNotRetrySameRoute: canonical.doNotRetrySameRoute,
        promptFragmentAxis: FAILURE_RECOVERY_PROMPT_FRAGMENT_AXIS
      });
      expect(task.provenance.createdAt).toBe("2026-07-01T00:00:00.000Z");
    }
  });

  it("crosses every context-relevance value while leaving unsupported axes declared-empty", () => {
    const battery = generateL2Battery({ template: "context-skill", seed: "ax-context-v1" });
    expect(battery.tasks).toHaveLength(25);
    expect(battery.tasks.flatMap((task) => validateL2TaskSpec(task))).toEqual([]);
    for (const relevance of CONTEXT_RELEVANCE_VALUES) {
      expect(battery.tasks.filter((task) => task.contextSkill?.contextRelevance === relevance)).toHaveLength(5);
    }
    expect(CONTEXT_SKILL_AXIS_DECLARATIONS.turnShape).toMatchObject({
      populatedValues: ["one-turn"],
      declaredEmptyValues: ["long-multi-turn"]
    });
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
  });

  it.each(listL2Templates())("writes a loadable %s battery with deterministic manifest identity", async (template) => {
    const firstDir = makeTempDir(`bench-l2-${template}-a-`);
    const secondDir = makeTempDir(`bench-l2-${template}-b-`);
    const options = { template, seed: `seed-${template}` } as const;
    const firstPaths = writeL2Battery({ ...options, outDir: firstDir });
    const secondPaths = writeL2Battery({ ...options, outDir: secondDir });

    expect(firstPaths.length).toBeGreaterThan(0);
    expect(secondPaths).toHaveLength(firstPaths.length);
    expect(batteryBytes(secondDir)).toBe(batteryBytes(firstDir));
    expect((await loadBattery(firstDir)).map((task) => task.taskId)).toEqual(
      (await loadBattery(secondDir)).map((task) => task.taskId)
    );
    expect(computeL2BatteryManifest(secondDir).digest).toBe(computeL2BatteryManifest(firstDir).digest);
  });

  it("keeps task metadata JSON-safe and generated paths traversal-free", () => {
    for (const template of listL2Templates()) {
      const battery = generateL2Battery({ template, seed: "json-safe" });
      expect(() => JSON.parse(JSON.stringify(battery.tasks satisfies readonly GeneratedL2TaskSpec[]))).not.toThrow();
      expect(Object.keys(battery.files).every((path) => !path.startsWith("/") && !path.split(/[\\/]/).includes(".."))).toBe(true);
    }
  });
});
