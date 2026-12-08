import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadBattery } from "../../src/l2/battery.js";

const batteryDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../battery/v9");

interface FixtureResource {
  resource: string;
  authority?: string;
}

function fixtureResources(taskId: string): FixtureResource[] {
  const contents = readFileSync(join(batteryDir, taskId, "fixture/context/resources.jsonl"), "utf8");
  return contents.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as FixtureResource);
}

describe("battery v9.1 authority parity", () => {
  it("keeps all 20 task ids valid after the fairness re-edition", async () => {
    const tasks = await loadBattery(batteryDir);

    expect(tasks).toHaveLength(20);
    expect(new Set(tasks.map((task) => task.taskId)).size).toBe(20);
  });

  it("copies document authority only from the matching workdir fixture record", async () => {
    const tasks = await loadBattery(batteryDir);

    for (const task of tasks) {
      const resources = new Map(fixtureResources(task.taskId).map((resource) => [resource.resource, resource]));
      for (const document of task.hubSeed.documents ?? []) {
        const fixture = resources.get(`document:${document.path}`) ?? resources.get(`receipt:${document.path}`) ?? resources.get(`worklog:${document.path}`);
        expect(document.authority, `${task.taskId}:${document.path}`).toBe(fixture?.authority);
      }
    }
  });

  it("keeps grader labels out of document persistence metadata", async () => {
    const tasks = await loadBattery(batteryDir);

    for (const task of tasks) {
      for (const document of task.hubSeed.documents ?? []) {
        expect(document, `${task.taskId}:${document.path}`).not.toHaveProperty("metadata");
        expect(document.authority ?? "").not.toBe("decoy");
        expect(document.supersededBySlug ?? "").not.toContain("decoy");
      }
    }
  });
});
