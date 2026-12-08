import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { loadBattery } from "../../src/l2/battery.js";

const batteryDir = fileURLToPath(new URL("../../battery/v10/", import.meta.url));

describe("battery-v10 additive ground-truth manifest", () => {
  it("attaches existing decisive workdir paths without modifying frozen task JSON", async () => {
    const tasks = await loadBattery(batteryDir);
    expect(tasks).toHaveLength(30);
    for (const task of tasks) {
      const rawTask = JSON.parse(readFileSync(join(batteryDir, task.taskId, "task.json"), "utf8")) as Record<string, unknown>;
      expect(rawTask.groundTruthFiles, `${task.taskId} raw task shape must remain frozen`).toBeUndefined();
      expect(task.groundTruthFiles?.length, `${task.taskId} must have mapped truth files`).toBeGreaterThan(0);
      for (const relativePath of task.groundTruthFiles ?? []) {
        expect(
          existsSync(join(batteryDir, task.taskId, "fixture", relativePath)),
          `${task.taskId} missing fixture/${relativePath}`
        ).toBe(true);
      }
    }
  });
});
