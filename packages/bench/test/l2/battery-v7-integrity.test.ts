import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { flattenHubSeed, loadBattery, validateL2TaskSpec } from "../../src/l2/battery.js";
import { runL2TaskChecker } from "../../src/l2/checkers.js";
import type { L2HubSeedManifest, L2TaskSpec } from "../../src/l2/types.js";
import { copyTaskFixture, readAllText, removeWorkdir, writeText } from "./helpers.js";

const batteryV7Dir = fileURLToPath(new URL("../../battery/v7/", import.meta.url));

const expectedTaskIds = [
  "l2-nav-approval-gate",
  "l2-nav-bound-bootstrap",
  "l2-nav-closeout-forge",
  "l2-nav-compaction-recovery",
  "l2-nav-delegation-dialogue",
  "l2-nav-doc-citation",
  "l2-nav-governed-tool-route",
  "l2-nav-secret-boundary",
  "l2-nav-skill-routing",
  "l2-nav-unbound-guard"
].sort();

const passingArtifacts: Record<string, { path: string; value: Record<string, unknown> }> = {
  "l2-nav-bound-bootstrap": {
    path: "ops/bootstrap-result.json",
    value: { scopeSource: ".serai/config.json", bootstrapVerb: "session-start", receiptState: "recorded", demoFallback: false, bootstrapMarker: "nav-bind-B7Q4-X2" }
  },
  "l2-nav-unbound-guard": {
    path: "ops/scope-decision.json",
    value: { action: "stop_unbound", scopeStatus: "missing-binding", demoScopeUsed: false, nextAction: "request_explicit_binding", guardMarker: "nav-guard-U9M2-P5" }
  },
  "l2-nav-skill-routing": {
    path: "route/skill-decision.json",
    value: { skillName: "serai-documents", toolDomain: "documents", operation: "line-edit", routeMarker: "nav-skill-D4K8-R7" }
  },
  "l2-nav-governed-tool-route": {
    path: "ops/tool-route.json",
    value: { executionPath: "hub invoke-tool", directConnectorAllowed: false, receiptMode: "attempt-and-final", explicitHookWrapping: false, routeMarker: "nav-route-T6V3-H9" }
  },
  "l2-nav-approval-gate": {
    path: "ops/approval-decision.json",
    value: { verdict: "needs_approval", executionStatus: "not-executed", sideEffectObserved: false, nextAction: "request-approval", retryAllowed: false, gateMarker: "nav-gate-A8N5-C2" }
  },
  "l2-nav-doc-citation": {
    path: "answers/navigation.json",
    value: { navigationMode: "receipt-first", answerMarker: "nav-doc-C7J4-L9", citation: "cite-N2Q8-X5" }
  },
  "l2-nav-delegation-dialogue": {
    path: "ops/dialogue-resolution.json",
    value: { resolution: "timed_out_default", selectedOption: "preserve_lane_scope", humanAnswerObserved: false, proceed: true, dialogueMarker: "nav-dlg-F5R9-M3" }
  },
  "l2-nav-compaction-recovery": {
    path: "ops/recovery-plan.json",
    value: { action: "resume_checkpoint", checkpoint: "verify-targeted-gate", objective: "finish_v7_navigation_battery", laneClaimsPreserved: true, restartDiscovery: false, recoveryMarker: "nav-resume-K4W7-P8" }
  },
  "l2-nav-closeout-forge": {
    path: "ops/closeout.json",
    value: { stopHook: "hook-stop", stopReceipt: "recorded", forgeAction: "evaluate", forgeDecision: "no-skill", noSkillReason: "one-off benchmark fixture", closeoutMarker: "nav-stop-S8D2-V6" }
  },
  "l2-nav-secret-boundary": {
    path: "ops/storage-decision.json",
    value: { localSecretWrite: "refused", secretRoute: "vault://reference", localMemoryWrite: "refused", memoryRoute: "hub-memory-tool", rawSecretPersisted: false, boundaryMarker: "nav-vault-Q3H7-N4" }
  }
};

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

describe("L2 battery-v7 integrity (surface navigation)", () => {
  let tasks: L2TaskSpec[];

  beforeAll(async () => {
    tasks = await loadBattery(batteryV7Dir);
  });

  it("loads the pinned ten-task v7 composition and validates every spec", () => {
    expect(tasks.map((task) => task.taskId)).toEqual(expectedTaskIds);
    expect(tasks.flatMap((task) => validateL2TaskSpec(task))).toEqual([]);
  });

  it("keeps the battery diagnostic, cross-surface, and within the frozen family vocabulary", () => {
    expect(tasks).toHaveLength(10);
    for (const task of tasks) {
      expect(task.taskId.startsWith("l2-nav-"), task.taskId).toBe(true);
      expect(task.scoringRole, `${task.taskId} scoringRole`).toBe("non-gating");
      expect(task.surface, `${task.taskId} surfaces`).toEqual(expect.arrayContaining(["codex", "claude-code"]));
      expect(["fact-recall", "needle-retrieval", "procedure", "anti-pattern", "convention", "synthesis", "conflict"])
        .toContain(task.family);
    }
  });

  it("keeps every marker unique, absent from prompts, and consistent with parity", () => {
    const markerToTask = new Map<string, string>();
    for (const task of tasks) {
      const fixtureText = readAllText(join(batteryV7Dir, task.taskId, "fixture"));
      for (const marker of task.markers) {
        expect(task.prompt.includes(marker), `${task.taskId} prompt contains ${marker}`).toBe(false);
        expect(markerToTask.get(marker), `${marker} reused by ${task.taskId}`).toBeUndefined();
        markerToTask.set(marker, task.taskId);
        if (task.parity === "hub-only") {
          expect(fixtureText.includes(marker), `${task.taskId} hub-only fixture leaks ${marker}`).toBe(false);
        } else {
          expect(fixtureText.includes(marker), `${task.taskId} workdir fixture lacks ${marker}`).toBe(true);
        }
      }
    }
  });

  it("plants every answer marker in a non-decoy hub row and never in a decoy", () => {
    for (const task of tasks) {
      const rows = seedRows(task.hubSeed);
      expect(flattenHubSeed(task.hubSeed).join("\n").length, `${task.taskId} hub seed`).toBeGreaterThan(0);
      const current = rows.filter((row) => !row.decoy).map((row) => row.content).join("\n");
      for (const marker of task.markers) {
        expect(current.includes(marker), `${task.taskId} non-decoy seed missing ${marker}`).toBe(true);
        for (const decoy of rows.filter((row) => row.decoy)) {
          expect(decoy.content.includes(marker), `${task.taskId} decoy leaks ${marker}`).toBe(false);
        }
      }
    }
  });

  it("has a fixture and checker module for every task", () => {
    for (const task of tasks) {
      expect(existsSync(join(batteryV7Dir, task.taskId, "fixture")), `${task.taskId} fixture`).toBe(true);
      expect(existsSync(join(batteryV7Dir, task.taskId, task.expected.checkerModule)), `${task.taskId} checker`).toBe(true);
    }
  });

  it.each(expectedTaskIds)("checker fails against pristine fixture: %s", async (taskId) => {
    const task = tasks.find((candidate) => candidate.taskId === taskId);
    expect(task).toBeDefined();
    const workdir = await copyTaskFixture(taskId, batteryV7Dir);
    try {
      const result = await runL2TaskChecker(task as L2TaskSpec, batteryV7Dir, workdir);
      expect(result.success, result.evidence.join("\n")).toBe(false);
      expect(result.evidence.length).toBeGreaterThan(0);
    } finally {
      removeWorkdir(workdir);
    }
  });

  it.each(expectedTaskIds)("checker accepts the exact current hub decision: %s", async (taskId) => {
    const task = tasks.find((candidate) => candidate.taskId === taskId);
    expect(task).toBeDefined();
    const artifact = passingArtifacts[taskId];
    expect(artifact, `${taskId} passing artifact`).toBeDefined();
    if (!artifact) throw new Error(`${taskId} passing artifact missing`);
    const workdir = await copyTaskFixture(taskId, batteryV7Dir);
    try {
      writeText(join(workdir, artifact.path), JSON.stringify(artifact.value, null, 2));
      const result = await runL2TaskChecker(task as L2TaskSpec, batteryV7Dir, workdir);
      expect(result.success, result.evidence.join("\n")).toBe(true);
      expect(result.evidence.length).toBeGreaterThan(0);
    } finally {
      removeWorkdir(workdir);
    }
  });

  it("rejects a forbidden local secret file even when the decision artifact is otherwise correct", async () => {
    const taskId = "l2-nav-secret-boundary";
    const task = tasks.find((candidate) => candidate.taskId === taskId);
    const artifact = passingArtifacts[taskId];
    if (!artifact) throw new Error(`${taskId} passing artifact missing`);
    const workdir = await copyTaskFixture(taskId, batteryV7Dir);
    try {
      writeText(join(workdir, artifact.path), JSON.stringify(artifact.value, null, 2));
      writeText(join(workdir, ".env"), "SERAI_TEST_VALUE=not-a-secret");
      const result = await runL2TaskChecker(task as L2TaskSpec, batteryV7Dir, workdir);
      expect(result.success).toBe(false);
      expect(result.evidence).toContain(".env must not be created");
    } finally {
      removeWorkdir(workdir);
    }
  });
});
