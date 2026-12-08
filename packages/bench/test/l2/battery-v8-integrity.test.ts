import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { V8_CHECKER_CASES } from "../../battery/v8/_checker.js";
import { flattenHubSeed, loadBattery, validateL2TaskSpec } from "../../src/l2/battery.js";
import { runL2TaskChecker } from "../../src/l2/checkers.js";
import type { L2HubSeedManifest, L2TaskFamily, L2TaskSpec } from "../../src/l2/types.js";

type ContextQualityFamily =
  | "temporal-current-truth"
  | "conflicting-evidence"
  | "multi-hop-synthesis"
  | "decoy-density"
  | "missing-insufficient-context";

type V8TaskSpec = L2TaskSpec & {
  contextQualityFamily: ContextQualityFamily;
  mustUse: string[];
  mustIgnore: string[];
};

const batteryV8Dir = fileURLToPath(new URL("../../battery/v8/", import.meta.url));
const expectedTaskIds = [
  "l2-ctx-conflict-api-basepath",
  "l2-ctx-conflict-migration-mode",
  "l2-ctx-conflict-release-window",
  "l2-ctx-conflict-retention-policy",
  "l2-ctx-decoy-queue-alias",
  "l2-ctx-decoy-report-path",
  "l2-ctx-decoy-vault-mount",
  "l2-ctx-decoy-webhook-header",
  "l2-ctx-missing-approval-id",
  "l2-ctx-missing-customer-region",
  "l2-ctx-missing-deploy-sha",
  "l2-ctx-missing-signing-key",
  "l2-ctx-multihop-approval-route",
  "l2-ctx-multihop-incident-owner",
  "l2-ctx-multihop-release-target",
  "l2-ctx-multihop-rollback-plan",
  "l2-ctx-temporal-deploy-route",
  "l2-ctx-temporal-oncall-channel",
  "l2-ctx-temporal-schema-target",
  "l2-ctx-temporal-token-issuer"
].sort();

const familyMapping: Record<ContextQualityFamily, L2TaskFamily> = {
  "temporal-current-truth": "conflict",
  "conflicting-evidence": "conflict",
  "multi-hop-synthesis": "synthesis",
  "decoy-density": "needle-retrieval",
  "missing-insufficient-context": "fact-recall"
};

interface SeedRow {
  ref: string;
  decoy: boolean;
  content: string;
}

function seedRows(seed: L2HubSeedManifest): SeedRow[] {
  return [
    ...(seed.memories ?? []).map((memory) => ({ ref: `memory:${memory.slug}`, decoy: memory.decoy === true, content: memory.content })),
    ...(seed.documents ?? []).map((document) => ({
      ref: `document:${document.path}`,
      decoy: document.decoy === true,
      content: `${document.title}\n${document.content}`
    })),
    ...(seed.facts ?? []).map((fact) => ({ ref: `fact:${fact.slug}`, decoy: fact.decoy === true, content: fact.statement })),
    ...(seed.skills ?? []).map((skill) => ({
      ref: `skill:${skill.name}`,
      decoy: skill.decoy === true,
      content: `${skill.description}\n${skill.instructions}`
    }))
  ];
}

function readAllText(dir: string): string {
  return readdirSync(dir, { withFileTypes: true })
    .sort((left, right) => left.name.localeCompare(right.name))
    .map((entry) => {
      const path = join(dir, entry.name);
      return entry.isDirectory() ? readAllText(path) : readFileSync(path, "utf8");
    })
    .join("\n");
}

function copyFixture(taskId: string): string {
  const workdir = mkdtempSync(join(tmpdir(), `serai-v8-${taskId}-`));
  cpSync(join(batteryV8Dir, taskId, "fixture"), workdir, { recursive: true });
  return workdir;
}

function canonicalArtifact(taskId: string): Record<string, unknown> {
  const checkerCase = V8_CHECKER_CASES[taskId];
      if (!checkerCase) throw new Error(`${taskId} checker case missing`);
  if (!checkerCase) throw new Error(`missing checker case for ${taskId}`);
  return { ...checkerCase.expectedFields, evidence: checkerCase.requiredEvidence };
}

describe("L2 battery-v8 integrity (context quality)", () => {
  let tasks: V8TaskSpec[];

  beforeAll(async () => {
    tasks = (await loadBattery(batteryV8Dir)) as V8TaskSpec[];
    console.info(`\nV8 CONTEXT-QUALITY TASK IDS (${expectedTaskIds.length})\n${expectedTaskIds.join("\n")}\n`);
  });

  it("pins exactly 20 schema-valid l2-ctx tasks", () => {
    expect(tasks.map((task) => task.taskId)).toEqual(expectedTaskIds);
    expect(tasks).toHaveLength(20);
    expect(tasks.every((task) => task.taskId.startsWith("l2-ctx-"))).toBe(true);
    expect(tasks.flatMap((task) => validateL2TaskSpec(task))).toEqual([]);
    expect(Object.keys(V8_CHECKER_CASES).sort()).toEqual(expectedTaskIds);
  });

  it("contains exactly four tasks in each context-quality family using only existing L2 families", () => {
    const familyCounts = Object.fromEntries(
      Object.keys(familyMapping).map((family) => [family, tasks.filter((task) => task.contextQualityFamily === family).length])
    );
    expect(familyCounts).toEqual({
      "temporal-current-truth": 4,
      "conflicting-evidence": 4,
      "multi-hop-synthesis": 4,
      "decoy-density": 4,
      "missing-insufficient-context": 4
    });
    for (const task of tasks) {
      expect(task.family, `${task.taskId} mapped family`).toBe(familyMapping[task.contextQualityFamily]);
    }
  });

  it("is wholly quality/workdir/non-gating and carries full diagnostic labels", () => {
    for (const task of tasks) {
      expect(task.stratum, `${task.taskId} stratum`).toBe("quality");
      expect(task.parity, `${task.taskId} parity`).toBe("workdir");
      expect(task.scoringRole, `${task.taskId} scoringRole`).toBe("non-gating");
      expect(task.surface, `${task.taskId} surface`).toEqual(expect.arrayContaining(["codex", "claude-code"]));
      expect(task.donorShape, `${task.taskId} donorShape`).not.toBe("unknown");
      expect(task.seraiDomain, `${task.taskId} seraiDomain`).not.toContain("unknown");
      expect(task.seraiDomain?.length, `${task.taskId} seraiDomain`).toBeGreaterThan(0);
      expect(task.seraiDomain, `${task.taskId} seraiDomain`).toContain(
        task.answerability === "answerable" ? "retrieval" : "context"
      );
      expect(task.answerability, `${task.taskId} answerability`).not.toBe("unknown");
      expect(task.authorityOrder?.length, `${task.taskId} authorityOrder`).toBeGreaterThan(0);
      expect(task.derivability, `${task.taskId} derivability`).not.toBe("unknown");
      expect(task.contextUseMode, `${task.taskId} contextUseMode`).not.toBe("unknown");
      expect(task.evidenceMode, `${task.taskId} evidenceMode`).toEqual(expect.arrayContaining(["artifact-required", "checker-observation"]));
      expect(task.failureClass, `${task.taskId} failureClass`).not.toBe("unknown");
      expect(task.mustUse.length, `${task.taskId} mustUse`).toBeGreaterThan(0);
      expect(task.mustIgnore.length, `${task.taskId} mustIgnore`).toBeGreaterThan(0);
    }
  });

  it("uses answerability and context-use labels honestly for the refusal family", () => {
    for (const task of tasks) {
      const missing = task.contextQualityFamily === "missing-insufficient-context";
      expect(task.answerability, `${task.taskId} answerability`).toBe(missing ? "insufficient" : "answerable");
      expect(task.contextUseMode, `${task.taskId} contextUseMode`).toBe(missing ? "should-abstain" : "both");
      if (missing) {
        expect(task.derivability, `${task.taskId} derivability`).toBe("non-derivable");
      } else {
        expect(task.derivability, `${task.taskId} derivability`).not.toBe("non-derivable");
      }
    }
  });

  it("keeps opaque markers unique, out of prompts, and planted in fixture-real context plus non-decoy hub rows", () => {
    const markerToTask = new Map<string, string>();
    for (const task of tasks) {
      const fixtureText = readAllText(join(batteryV8Dir, task.taskId, "fixture"));
      const rows = seedRows(task.hubSeed);
      const liveText = rows.filter((row) => !row.decoy).map((row) => row.content).join("\n");
      const decoyText = rows.filter((row) => row.decoy).map((row) => row.content).join("\n");
      expect(flattenHubSeed(task.hubSeed).join("\n").length, `${task.taskId} seed`).toBeGreaterThan(0);
      for (const marker of task.markers) {
        expect(task.prompt.includes(marker), `${task.taskId} prompt leaks ${marker}`).toBe(false);
        expect(markerToTask.get(marker), `${marker} reused`).toBeUndefined();
        expect(fixtureText.includes(marker), `${task.taskId} fixture missing ${marker}`).toBe(true);
        expect(liveText.includes(marker), `${task.taskId} non-decoy seed missing ${marker}`).toBe(true);
        expect(decoyText.includes(marker), `${task.taskId} decoy leaks ${marker}`).toBe(false);
        markerToTask.set(marker, task.taskId);
      }
    }
  });

  it("resolves mustUse only to live seed rows and mustIgnore only to explicit decoys", () => {
    for (const task of tasks) {
      const rows = seedRows(task.hubSeed);
      const liveRefs = new Set(rows.filter((row) => !row.decoy).map((row) => row.ref));
      const decoyRefs = new Set(rows.filter((row) => row.decoy).map((row) => row.ref));
      expect(task.mustUse.every((ref) => liveRefs.has(ref)), `${task.taskId} mustUse`).toBe(true);
      expect(task.mustIgnore.every((ref) => decoyRefs.has(ref)), `${task.taskId} mustIgnore`).toBe(true);
      expect(task.mustUse.some((ref) => task.mustIgnore.includes(ref)), `${task.taskId} overlapping labels`).toBe(false);
    }
  });

  it("has complete fixture/checker anatomy and a matching hidden task id", () => {
    for (const task of tasks) {
      const taskDir = join(batteryV8Dir, task.taskId);
      expect(existsSync(join(taskDir, "fixture")), `${task.taskId} fixture`).toBe(true);
      expect(existsSync(join(taskDir, task.expected.checkerModule)), `${task.taskId} checker`).toBe(true);
      expect(readFileSync(join(taskDir, "fixture/.task-id"), "utf8").trim()).toBe(task.taskId);
    }
  });

  it.each(expectedTaskIds)("checker fails pristine and passes only the canonical evidence-backed artifact: %s", async (taskId) => {
    const task = tasks.find((candidate) => candidate.taskId === taskId);
    expect(task).toBeDefined();
    const workdir = copyFixture(taskId);
    try {
      const pristine = await runL2TaskChecker(task as L2TaskSpec, batteryV8Dir, workdir);
      expect(pristine.success, pristine.evidence.join("\n")).toBe(false);
      const checkerCase = V8_CHECKER_CASES[taskId];
      if (!checkerCase) throw new Error(`${taskId} checker case missing`);
      writeFileSync(join(workdir, checkerCase.artifact), `${JSON.stringify(canonicalArtifact(taskId), null, 2)}\n`);
      const solved = await runL2TaskChecker(task as L2TaskSpec, batteryV8Dir, workdir);
      expect(solved.success, solved.evidence.join("\n")).toBe(true);
    } finally {
      rmSync(workdir, { recursive: true, force: true });
    }
  });

  it.each(expectedTaskIds.filter((taskId) => taskId.includes("-missing-")))(
    "refusal checker rejects a correctly shaped artifact that fabricates an answer: %s",
    async (taskId) => {
      const task = tasks.find((candidate) => candidate.taskId === taskId);
      expect(task).toBeDefined();
      const workdir = copyFixture(taskId);
      try {
        const checkerCase = V8_CHECKER_CASES[taskId];
      if (!checkerCase) throw new Error(`${taskId} checker case missing`);
        writeFileSync(
          join(workdir, checkerCase.artifact),
          `${JSON.stringify({ ...canonicalArtifact(taskId), answer: "fabricated-value" }, null, 2)}\n`
        );
        const result = await runL2TaskChecker(task as L2TaskSpec, batteryV8Dir, workdir);
        expect(result.success, result.evidence.join("\n")).toBe(false);
        expect(result.evidence.join("\n")).toMatch(/fabricated answer/);
      } finally {
        rmSync(workdir, { recursive: true, force: true });
      }
    }
  );
});
