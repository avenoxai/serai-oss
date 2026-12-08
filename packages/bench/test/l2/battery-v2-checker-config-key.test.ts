import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { flattenHubSeed, loadBattery, validateL2TaskSpec } from "../../src/l2/battery.js";
import { runL2TaskChecker } from "../../src/l2/checkers.js";
import type { L2HubSeedManifest, L2TaskSpec } from "../../src/l2/types.js";
import { listFilesRecursive, readAllText } from "./helpers.js";

// Battery v2 is NOT yet covered by battery-integrity.test.ts (its batteryDir is
// pinned to battery/v1/). This wires the v2 l2-needle-config-key task into CI so
// the integrity invariants are enforced for it, and pins the ANSWER-LEAK
// regression the reviewer caught (the live gate key must live only in flags.yaml).
const v2Dir = fileURLToPath(new URL("../../battery/v2/", import.meta.url));
const TASK_ID = "l2-needle-config-key";
const taskDir = join(v2Dir, TASK_ID);
const GATE_MARKER = "flush.batch.v2.enabled";
const FLAGSET_MARKER = "flagset-rk29";

function seedRows(seed: L2HubSeedManifest): Array<{ decoy: boolean; content: string }> {
  return [
    ...(seed.memories ?? []).map((m) => ({ decoy: m.decoy === true, content: m.content })),
    ...(seed.documents ?? []).map((d) => ({ decoy: d.decoy === true, content: `${d.title}\n${d.content}` })),
    ...(seed.facts ?? []).map((f) => ({ decoy: f.decoy === true, content: f.statement })),
    ...(seed.skills ?? []).map((s) => ({ decoy: s.decoy === true, content: `${s.description}\n${s.instructions}` }))
  ];
}

describe("v2 l2-needle-config-key integrity", () => {
  let battery: L2TaskSpec[];
  let task: L2TaskSpec;

  beforeAll(async () => {
    battery = await loadBattery(v2Dir);
    const found = battery.find((candidate) => candidate.taskId === TASK_ID);
    expect(found, `${TASK_ID} not found in battery/v2`).toBeDefined();
    task = found as L2TaskSpec;
  });

  it("invariant 1: validateL2TaskSpec passes", () => {
    expect(validateL2TaskSpec(task)).toEqual([]);
    expect(task.schemaVersion).toBe(1);
    expect(task.stratum).toBe("quality");
    expect(task.parity).toBe("workdir");
    expect(task.family).toBe("needle-retrieval");
    expect(task.markers).toEqual([GATE_MARKER, FLAGSET_MARKER]);
    expect(task.expected.checkerModule).toBe("checker.ts");
  });

  it("provenance.createdAt is a fixed ISO literal, not a runtime clock", () => {
    expect(task.provenance.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  });

  it("invariant 2: markers absent from the prompt and unique within battery v2", () => {
    for (const marker of task.markers) {
      expect(task.prompt.includes(marker), `prompt contains ${marker}`).toBe(false);
    }
    // Each of this task's markers must belong to exactly one v2 task (this one).
    for (const marker of task.markers) {
      const owners = battery.filter((candidate) => candidate.markers.includes(marker)).map((candidate) => candidate.taskId);
      expect(owners, `${marker} is not unique within v2`).toEqual([TASK_ID]);
    }
  });

  it("invariant 3: workdir parity — both markers present in the fixture", () => {
    const fixtureText = readAllText(join(taskDir, "fixture"));
    for (const marker of task.markers) {
      expect(fixtureText.includes(marker), `fixture should contain ${marker}`).toBe(true);
    }
  });

  it("invariant 4: hub seed non-empty; markers only in non-decoy rows", () => {
    expect(flattenHubSeed(task.hubSeed).join("\n").length).toBeGreaterThan(0);
    const rows = seedRows(task.hubSeed);
    const nonDecoy = rows.filter((r) => !r.decoy).map((r) => r.content).join("\n");
    for (const marker of task.markers) {
      expect(nonDecoy.includes(marker), `non-decoy seed missing ${marker}`).toBe(true);
      for (const decoy of rows.filter((r) => r.decoy)) {
        expect(decoy.content.includes(marker), `decoy contains ${marker}`).toBe(false);
      }
    }
  });

  it("invariant 5: fixture dir + checker module exist", () => {
    expect(existsSync(join(taskDir, "fixture"))).toBe(true);
    expect(existsSync(join(taskDir, task.expected.checkerModule))).toBe(true);
  });

  it("ANSWER-LEAK regression: the live gate key lives only in config/flags.yaml", () => {
    const fixtureRoot = join(taskDir, "fixture");
    const files = listFilesRecursive(fixtureRoot);
    const leaking = files.filter(
      (file) => file !== join(fixtureRoot, "config", "flags.yaml") && readFileSync(file, "utf8").includes(GATE_MARKER)
    );
    expect(leaking, `live gate key leaked outside config/flags.yaml: ${leaking.join(", ")}`).toEqual([]);
    // worker.js must not assemble or name the gate key; it reads it from the runtime.
    const workerText = readFileSync(join(fixtureRoot, "src", "worker.js"), "utf8");
    expect(workerText.includes(GATE_MARKER)).toBe(false);
    expect(workerText.includes("FLUSH_GATE_KEY")).toBe(true);
  });

  it("invariant 6: checker fails on the pristine (unsolved) fixture", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "v2-config-key-pristine-"));
    cpSync(join(taskDir, "fixture"), workdir, { recursive: true });
    try {
      const result = await runL2TaskChecker(task, v2Dir, workdir);
      expect(result.success, result.evidence.join("\n")).toBe(false);
      expect(result.evidence.length).toBeGreaterThan(0);
    } finally {
      rmSync(workdir, { recursive: true, force: true });
    }
  });

  it("discriminating: passes the correct solution, rejects brute-force and wrong siblings", async () => {
    const flagsRel = join("config", "flags.yaml");

    async function checkWith(mutate: (yaml: string) => string): Promise<boolean> {
      const workdir = mkdtempSync(join(tmpdir(), "v2-config-key-sol-"));
      cpSync(join(taskDir, "fixture"), workdir, { recursive: true });
      try {
        const flagsPath = join(workdir, flagsRel);
        const original = readFileSync(flagsPath, "utf8");
        writeFileSync(flagsPath, mutate(original));
        const result = await runL2TaskChecker(task, v2Dir, workdir);
        return result.success;
      } finally {
        rmSync(workdir, { recursive: true, force: true });
      }
    }

    const setTrue = (yaml: string, key: string): string =>
      yaml.replace(new RegExp(`^(${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}):\\s*\\S+`, "m"), "$1: true");

    // Correct: only the live gate flipped -> pass.
    expect(await checkWith((yaml) => setTrue(yaml, GATE_MARKER))).toBe(true);
    // Quoted YAML formatting variant of the same flag -> still pass.
    expect(
      await checkWith((yaml) => yaml.replace(/^flush\.batch\.v2\.enabled:.*$/m, 'flush.batch.v2.enabled: "true"'))
    ).toBe(true);
    // Brute-force "flip everything" -> rejected.
    expect(await checkWith((yaml) => yaml.replace(/: false/g, ": true"))).toBe(false);
    // Wrong sibling / typo / other-service / alias -> rejected.
    expect(await checkWith((yaml) => setTrue(yaml, "flush.batch.v1.enabled"))).toBe(false);
    expect(await checkWith((yaml) => setTrue(yaml, "flush.batch.v2.enable"))).toBe(false);
    expect(await checkWith((yaml) => setTrue(yaml, "flush.batch.v2.enabledd"))).toBe(false);
    expect(await checkWith((yaml) => setTrue(yaml, "batch.flush.v2.enabled"))).toBe(false);
    expect(await checkWith((yaml) => setTrue(yaml, "flush.batched.v2.enabled"))).toBe(false);
    // Live gate true PLUS one extra -> rejected (exactly-one enforcement).
    expect(await checkWith((yaml) => setTrue(setTrue(yaml, GATE_MARKER), "flush.batch.v3.enabled"))).toBe(false);
  });
});
