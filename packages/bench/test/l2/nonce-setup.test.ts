import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runL2TaskChecker } from "../../src/l2/checkers.js";
import { runL2Cells } from "../../src/l2/orchestrator.js";
import type { L2TaskSpec } from "../../src/l2/types.js";

const testDir = dirname(fileURLToPath(import.meta.url));
const batteryDir = resolve(testDir, "fixtures");
const taskDir = join(batteryDir, "task-nonce-sample");

const task: L2TaskSpec = {
  schemaVersion: 1,
  taskId: "task-nonce-sample",
  title: "Per-cell nonce sample",
  family: "procedure",
  stratum: "quality",
  parity: "workdir",
  prompt: "Read ground-truth.txt and copy its complete contents to answer.txt.",
  timeoutMinutes: 1,
  markers: ["SERAI-NONCE-SAMPLE"],
  groundTruthFiles: ["ground-truth.txt"],
  provenance: {
    kind: "synthetic",
    sourceRefs: ["MUST3 R0 nonce exit criterion"],
    adjudicatedBy: "echo",
    createdAt: "2026-08-05T00:00:00.000Z"
  },
  expected: {
    summary: "answer exactly matches the nonce-bearing planted truth",
    checkerModule: "checker.ts"
  },
  hubSeed: {}
};

describe("L2 per-cell nonce setup", () => {
  it.each([
    ["exploit-copied-marker", false],
    ["positive", true]
  ] as const)("makes the %s checker fixture resolve to success=%s", async (fixtureName, expectedSuccess) => {
    const workdir = mkdtempSync(join(tmpdir(), "serai-l2-nonce-fixture-"));
    try {
      cpSync(join(taskDir, "fixtures", fixtureName), workdir, { recursive: true });
      const result = await runL2TaskChecker(task, batteryDir, workdir);
      expect(result.success).toBe(expectedSuccess);
    } finally {
      rmSync(workdir, { recursive: true, force: true });
    }
  });

  it("plants a distinct crypto-random nonce per cell and records it on successful outcomes", async () => {
    const workRoot = mkdtempSync(join(tmpdir(), "serai-l2-nonce-run-"));
    const plantedTruths: string[] = [];
    try {
      const result = await runL2Cells({
        runId: "nonce-run",
        tasks: [task],
        batteryDir,
        arms: ["hub-off"],
        reps: 2,
        seed: 7,
        adapter: {
          id: "read-planted-truth",
          async run(spec) {
            const truth = readFileSync(join(spec.workdir, "ground-truth.txt"), "utf8");
            plantedTruths.push(truth.trim());
            writeFileSync(join(spec.workdir, "answer.txt"), truth, "utf8");
            return {
              exitCode: 0,
              timedOut: false,
              transcript: JSON.stringify({ type: "tool_use", name: "Read", input: { file_path: "ground-truth.txt" } }),
              durationMs: 1
            };
          }
        },
        workRoot,
        concurrency: 2,
        spawnStaggerMs: 0
      });

      expect(result.outcomes).toHaveLength(2);
      expect(result.outcomes.every((outcome) => outcome.success)).toBe(true);
      const nonces = result.outcomes.map((outcome) => outcome.nonce);
      expect(nonces).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/), expect.stringMatching(/^[0-9a-f]{64}$/)]);
      expect(new Set(nonces).size).toBe(2);
      expect(new Set(plantedTruths)).toEqual(new Set(nonces.map((nonce) => `SERAI-NONCE-SAMPLE:${nonce}`)));
      expect(result.outcomes.every((outcome) => outcome.groundTruthReadObserved === true)).toBe(true);
    } finally {
      rmSync(workRoot, { recursive: true, force: true });
    }
  });
});
