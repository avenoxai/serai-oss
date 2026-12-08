import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeAdapter } from "../../src/l2/fake-adapter.js";
import { buildL2CellAssignments, detectProviderRefusal, runL2Cells, shuffleL2Cells } from "../../src/l2/orchestrator.js";
import { L2_DEFAULT_SEED_DELIVERY } from "../../src/l2/types.js";
import type { L2AgentRunSpec, L2CellSeedDelivery, L2SeedDeliveryMode, L2TaskSpec } from "../../src/l2/types.js";
import { L2_PROMPT_FRAGMENT_REGISTRY } from "../../src/l2/arm-specs.js";
import { createFakeFidelityJudge } from "../../src/l2/fake-fidelity-judge.js";
import { L2_FIDELITY_CONSTRUCT } from "../../src/l2/fidelity-judge.js";

const testDir = dirname(fileURLToPath(import.meta.url));
const batteryDir = resolve(testDir, "fixtures");

function task(taskId: string): L2TaskSpec {
  return {
    schemaVersion: 1,
    taskId,
    title: taskId,
    family: "procedure",
    stratum: "quality",
    parity: "workdir",
    prompt: "Create output.txt using the marker.",
    timeoutMinutes: 1,
    markers: ["MARKER-USED"],
    provenance: { kind: "synthetic", sourceRefs: ["test"], adjudicatedBy: "echo", createdAt: "2026-06-01T00:00:00.000Z" },
    expected: { summary: "output exists", checkerModule: "checker.ts" },
    hubSeed: {}
  };
}

describe("l2 orchestrator", () => {
  let workRoot: string | undefined;

  afterEach(() => {
    if (workRoot) rmSync(workRoot, { recursive: true, force: true });
    workRoot = undefined;
  });

  it("builds and seeded-shuffles the full task by arm by rep cell plan", async () => {
    const cells = buildL2CellAssignments({
      runId: "run1",
      tasks: [task("task-pass")],
      arms: ["hub-off", "hub-incumbent"],
      reps: 2
    });
    expect(cells.map((cell) => cell.cellId)).toEqual([
      "run1:task-pass:hub-off:r0",
      "run1:task-pass:hub-off:r1",
      "run1:task-pass:hub-incumbent:r0",
      "run1:task-pass:hub-incumbent:r1"
    ]);
    const shuffledA = await shuffleL2Cells(cells, 123);
    const shuffledB = await shuffleL2Cells(cells, 123);
    expect(shuffledA.map((cell) => cell.cellId)).toEqual(shuffledB.map((cell) => cell.cellId));
    expect(shuffledA.map((cell) => cell.cellId)).not.toEqual(cells.map((cell) => cell.cellId));
  });

  it.each([0, -1, 1.5])("rejects invalid repetition count %s", (reps) => {
    expect(() => buildL2CellAssignments({
      runId: "invalid-reps",
      tasks: [task("task-pass")],
      arms: ["hub-off"],
      reps
    })).toThrow(new RangeError("L2 repetitions must be a positive safe integer."));
  });

  it("runs fake cells against copied fixtures and checker results", async () => {
    workRoot = mkdtempSync(join(tmpdir(), "serai-l2-orch-"));
    const result = await runL2Cells({
      runId: "run1",
      tasks: [task("task-pass")],
      batteryDir,
      arms: ["hub-off"],
      reps: 1,
      seed: 1,
      adapter: createFakeAdapter({
        transcript: "used MARKER-USED",
        steps: [{ type: "write", path: "output.txt", content: "done\n" }]
      }),
      workRoot,
      concurrency: 1,
      spawnStaggerMs: 0,
      checkerRunner: async (_task, _batteryDir, workdir) => ({
        success: existsSync(join(workdir, "output.txt")),
        evidence: [readFileSync(join(workdir, "README.md"), "utf8").trim()]
      })
    });

    expect(result.outcomes).toHaveLength(1);
    expect(result.outcomes[0]).toMatchObject({
      outcome: "success",
      success: true,
      markerUsed: true,
      ktokInjectedUncached: 0,
      ktokInjectedCached: 0,
      evidence: ["fixture seed"]
    });
  });

  describe("automatically allocated workRoot", () => {
    // Every auto root is created under os.tmpdir(); pointing that at a sandbox lets a test list
    // exactly what a run left behind, and keeps a wrong removal inside the sandbox.
    let sandbox: string;

    beforeEach(() => {
      sandbox = mkdtempSync(join(realpathSync(tmpdir()), "serai-l2-orch-tmp-"));
      for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, sandbox);
      // Guard: nothing below may run unless the orchestrator will allocate inside the sandbox.
      expect(tmpdir()).toBe(sandbox);
      writeFileSync(join(sandbox, "sentinel.txt"), "not a run's file\n");
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      rmSync(sandbox, { recursive: true, force: true });
    });

    function autoRun(runId: string, extra: Partial<Parameters<typeof runL2Cells>[0]> = {}) {
      const seenRoots = new Set<string>();
      const run = runL2Cells({
        runId,
        tasks: [task("task-pass")],
        batteryDir,
        arms: ["hub-off"],
        reps: 1,
        seed: 1,
        adapter: createFakeAdapter((spec) => {
          seenRoots.add(dirname(spec.workdir));
          return { transcript: "used MARKER-USED", steps: [{ type: "write", path: "output.txt", content: "done\n" }] };
        }),
        concurrency: 1,
        spawnStaggerMs: 0,
        checkerRunner: async (_task, _batteryDir, workdir) => ({
          success: existsSync(join(workdir, "output.txt")) && existsSync(join(workdir, "README.md")),
          evidence: []
        }),
        ...extra
      });
      return { run, seenRoots };
    }

    it("cleans up an automatically allocated workRoot after the run", async () => {
      const { run, seenRoots } = autoRun("auto-cleanup-test");
      const result = await run;

      expect(result.outcomes.map((outcome) => outcome.outcome)).toEqual(["success"]);
      expect(seenRoots.size).toBe(1);
      const [root] = [...seenRoots];
      expect(dirname(root!)).toBe(sandbox);
      expect(basename(root!)).toMatch(/^serai-bench-run-auto-cleanup-test-.+$/);
      expect(readdirSync(sandbox)).toEqual(["sentinel.txt"]);
    });

    it("removes the root when the run fails before any cell starts", async () => {
      const { run } = autoRun("auto-cleanup-failure", {
        arms: ["hub-incumbent"],
        projectForCell: () => { throw new Error("no project for this cell"); }
      });

      await expect(run).rejects.toThrow(/^no project for this cell$/);
      expect(readdirSync(sandbox)).toEqual(["sentinel.txt"]);
    });

    it("keeps the root and its cell directories when preserveWorkRoot is set", async () => {
      const { run, seenRoots } = autoRun("auto-preserved", { preserveWorkRoot: true });
      await run;

      const [root] = [...seenRoots];
      expect(readdirSync(sandbox).sort()).toEqual([basename(root!), "sentinel.txt"].sort());
      const cells = readdirSync(root!);
      expect(cells).toHaveLength(1);
      expect(readFileSync(join(root!, cells[0]!, "output.txt"), "utf8")).toBe("done\n");
    });

    it("never removes a caller-owned workRoot, with or without preserveWorkRoot", async () => {
      for (const preserveWorkRoot of [undefined, false]) {
        const owned = mkdtempSync(join(sandbox, "caller-owned-"));
        writeFileSync(join(owned, "keep.txt"), "caller file\n");
        const { run } = autoRun("caller-owned", { workRoot: owned, preserveWorkRoot });
        await run;

        expect(readFileSync(join(owned, "keep.txt"), "utf8")).toBe("caller file\n");
        expect(readdirSync(owned).filter((name) => name.startsWith("cell-"))).toHaveLength(1);
        rmSync(owned, { recursive: true, force: true });
      }
      expect(readdirSync(sandbox)).toEqual(["sentinel.txt"]);
    });

    it("leaves a directory another run of the same runId is still using", async () => {
      // A runId can be reused, so two runs may overlap. The first to finish must not take the
      // other's cells with it: the slow run's checker still has to find its own workdir.
      let releaseSlow!: () => void;
      const slowMayFinish = new Promise<void>((resolveGate) => { releaseSlow = resolveGate; });
      let slowStarted!: () => void;
      const slowIsRunning = new Promise<void>((resolveStarted) => { slowStarted = resolveStarted; });
      const slowRoots = new Set<string>();
      const fake = createFakeAdapter({ transcript: "used MARKER-USED", steps: [{ type: "write", path: "output.txt", content: "done\n" }] });
      const slow = autoRun("reused-run-id", {
        adapter: {
          id: "fake",
          async run(spec) {
            slowRoots.add(dirname(spec.workdir));
            slowStarted();
            await slowMayFinish;
            return await fake.run(spec);
          }
        }
      });
      await slowIsRunning;

      const fast = autoRun("reused-run-id");
      expect((await fast.run).outcomes.map((outcome) => outcome.outcome)).toEqual(["success"]);
      const [slowRoot] = [...slowRoots];
      expect([...fast.seenRoots]).not.toContain(slowRoot);
      expect(existsSync(slowRoot!)).toBe(true);

      releaseSlow();
      expect((await slow.run).outcomes.map((outcome) => outcome.outcome)).toEqual(["success"]);
      expect(readdirSync(sandbox)).toEqual(["sentinel.txt"]);
    });

    it.each([
      ["a parent reference", "x/.."],
      ["an absolute path", "/absolute/run"],
      ["a backslash path", "x\\..\\.."]
    ])("keeps the root inside the temp directory for a runId that is %s", async (_name, runId) => {
      const { run, seenRoots } = autoRun(runId);
      const result = await run;

      expect(result.outcomes.map((outcome) => outcome.outcome)).toEqual(["success"]);
      expect(result.outcomes[0]?.cellId).toBe(`${runId}:task-pass:hub-off:r0`);
      const [root] = [...seenRoots];
      expect(dirname(root!)).toBe(sandbox);
      expect(basename(root!)).toMatch(/^serai-bench-run-[A-Za-z0-9._-]+$/);
      // The sandbox itself, and the file in it that no run created, are still there.
      expect(readdirSync(sandbox)).toEqual(["sentinel.txt"]);
    });
  });

  it("records prompt-fragment application and leaves checker success non-gating", async () => {
    workRoot = mkdtempSync(join(tmpdir(), "serai-l2-orch-"));
    const fragment = L2_PROMPT_FRAGMENT_REGISTRY["micro-terse-v1"];
    const result = await runL2Cells({
      runId: "run-style",
      tasks: [task("task-pass")],
      batteryDir,
      arms: ["hub-candidate"],
      armSpecs: { "hub-candidate": { promptFragment: "micro-terse-v1" } },
      reps: 1,
      seed: 1,
      adapter: createFakeAdapter({
        transcript: `completed ${fragment.expectedOutputMarker}`,
        steps: [{ type: "write", path: "output.txt", content: "done\n" }]
      }),
      workRoot,
      concurrency: 1,
      spawnStaggerMs: 0,
      checkerRunner: async () => ({ success: true, evidence: ["checker ok"] })
    });

    expect(result.outcomes[0]).toMatchObject({
      success: true,
      styleApplication: {
        promptFragment: "micro-terse-v1",
        promptContainsFragment: true,
        outputMarkerObserved: true,
        applied: true
      }
    });
  });

  it("records a failed marker application without weakening deterministic checker success", async () => {
    workRoot = mkdtempSync(join(tmpdir(), "serai-l2-orch-"));
    const result = await runL2Cells({
      runId: "run-style-missed",
      tasks: [task("task-pass")],
      batteryDir,
      arms: ["hub-candidate"],
      armSpecs: { "hub-candidate": { promptFragment: "contract-terse-v1" } },
      reps: 1,
      seed: 1,
      adapter: createFakeAdapter({
        transcript: `echoed prompt ${L2_PROMPT_FRAGMENT_REGISTRY["contract-terse-v1"].expectedOutputMarker}`,
        output: "completed without marker",
        steps: [{ type: "write", path: "output.txt", content: "done\n" }]
      }),
      workRoot,
      concurrency: 1,
      spawnStaggerMs: 0,
      checkerRunner: async () => ({ success: true, evidence: ["checker ok"] })
    });

    expect(result.outcomes[0]).toMatchObject({
      outcome: "success",
      success: true,
      styleApplication: {
        promptContainsFragment: true,
        outputMarkerObserved: false,
        applied: false
      }
    });
  });

  it("records fidelity scorer errors without changing deterministic checker success", async () => {
    workRoot = mkdtempSync(join(tmpdir(), "serai-l2-orch-"));
    const result = await runL2Cells({
      runId: "run-fidelity-error",
      tasks: [task("task-pass")],
      batteryDir,
      arms: ["hub-off"],
      reps: 1,
      seed: 1,
      adapter: createFakeAdapter({
        transcript: "complete task output",
        steps: [{ type: "write", path: "output.txt", content: "done\n" }]
      }),
      fidelityJudge: createFakeFidelityJudge((request) => {
        if (request.kind === "cell") return new Error("fake judge unavailable");
        return {
          construct: L2_FIDELITY_CONSTRUCT,
          score: request.selfTestCase === "complete" ? 3 : 0,
          rationale: "self-test ordering"
        };
      }),
      workRoot,
      concurrency: 1,
      spawnStaggerMs: 0,
      checkerRunner: async () => ({ success: true, evidence: ["checker ok"] })
    });

    expect(result.outcomes[0]).toMatchObject({
      outcome: "success",
      success: true,
      fidelityJudge: {
        status: "error",
        construct: "task fidelity and completeness",
        inputMode: "artifact",
        error: "fake judge unavailable"
      }
    });
  });

  it("feeds the fidelity judge the materialized artifact instead of closing prose", async () => {
    workRoot = mkdtempSync(join(tmpdir(), "serai-l2-orch-"));
    let judgedInput: string | undefined;
    const result = await runL2Cells({
      runId: "run-fidelity-artifact",
      tasks: [task("task-pass")],
      batteryDir,
      arms: ["hub-off"],
      reps: 1,
      seed: 1,
      adapter: createFakeAdapter({
        transcript: "closing prose must not reach the judge",
        output: "closing prose must not reach the judge",
        steps: [{ type: "write", path: "output.txt", content: "artifact-only evidence\n" }]
      }),
      fidelityJudge: createFakeFidelityJudge((request) => {
        if (request.kind === "cell") judgedInput = request.candidateOutput;
        return {
          construct: L2_FIDELITY_CONSTRUCT,
          score: request.selfTestCase === "stub" ? 0 : 3,
          rationale: "fixture judgment"
        };
      }),
      workRoot,
      concurrency: 1,
      spawnStaggerMs: 0,
      checkerRunner: async () => ({ success: true, evidence: ["checker ok"] })
    });

    expect(judgedInput).toContain("--- added: output.txt ---");
    expect(judgedInput).toContain("artifact-only evidence");
    expect(judgedInput).not.toContain("closing prose must not reach the judge");
    expect(result.outcomes[0]).toMatchObject({
      success: true,
      fidelityJudge: { status: "scored", inputMode: "artifact", score: 3 }
    });
  });

  it("records the ground-truth read observation on the completed cell", async () => {
    workRoot = mkdtempSync(join(tmpdir(), "serai-l2-orch-"));
    const truthTask = { ...task("task-pass"), groundTruthFiles: ["README.md"] };
    const result = await runL2Cells({
      runId: "run-read",
      tasks: [truthTask],
      batteryDir,
      arms: ["hub-off"],
      reps: 1,
      seed: 1,
      adapter: createFakeAdapter({
        transcript: JSON.stringify({ type: "tool_use", name: "Read", input: { file_path: "README.md" } }),
        steps: [{ type: "write", path: "output.txt", content: "done\n" }]
      }),
      workRoot,
      concurrency: 1,
      spawnStaggerMs: 0,
      checkerRunner: async () => ({ success: true, evidence: ["checker ok"] })
    });

    expect(result.outcomes[0]?.groundTruthReadObserved).toBe(true);
  });

  it("resolves the battery checker through the default runner when none is injected", async () => {
    workRoot = mkdtempSync(join(tmpdir(), "serai-l2-orch-"));
    const result = await runL2Cells({
      runId: "run1",
      tasks: [task("task-pass")],
      batteryDir,
      arms: ["hub-off"],
      reps: 1,
      seed: 1,
      adapter: createFakeAdapter({
        transcript: "used MARKER-USED",
        steps: [{ type: "write", path: "output.txt", content: "done\n" }]
      }),
      workRoot,
      concurrency: 1,
      spawnStaggerMs: 0
      // No checkerRunner: this pins the dynamic checkers.js import the live run uses —
      // the smoke run failed on a renamed export precisely because every other test
      // injects its own runner.
    });

    expect(result.outcomes[0]).toMatchObject({
      outcome: "success",
      success: true,
      evidence: ["output.txt present"]
    });
  });

  it("runs task setup through the import contract during materialization", async () => {
    workRoot = mkdtempSync(join(tmpdir(), "serai-l2-orch-"));
    const setupTask: L2TaskSpec = { ...task("task-setup"), taskId: "task-setup" };
    const result = await runL2Cells({
      runId: "run1",
      tasks: [setupTask],
      batteryDir,
      arms: ["hub-off"],
      reps: 1,
      seed: 1,
      adapter: createFakeAdapter({
        transcript: "",
        steps: [{ type: "write", path: "output.txt", content: "done\n" }]
      }),
      workRoot,
      concurrency: 1,
      spawnStaggerMs: 0
      // Default checker on purpose: the live path imports setup.ts and checker.ts the
      // same way — the old subshell setup failed live while this suite stayed green.
    });

    expect(result.outcomes[0]).toMatchObject({
      outcome: "success",
      success: true,
      evidence: ["setup artifact and output present"]
    });
  });

  it("records a broken setup as a retried infra-failure instead of killing the worker", async () => {
    workRoot = mkdtempSync(join(tmpdir(), "serai-l2-orch-"));
    const badDir = mkdtempSync(join(tmpdir(), "serai-l2-bad-battery-"));
    const taskDir = join(badDir, "task-bad-setup");
    mkdirSync(join(taskDir, "fixture"), { recursive: true });
    writeFileSync(join(taskDir, "setup.ts"), "export const notSetup = true;\n", "utf8");
    writeFileSync(
      join(taskDir, "checker.ts"),
      "export const check = () => ({ success: true, evidence: [] });\n",
      "utf8"
    );

    const result = await runL2Cells({
      runId: "run1",
      tasks: [{ ...task("task-bad-setup"), taskId: "task-bad-setup" }],
      batteryDir: badDir,
      arms: ["hub-off"],
      reps: 1,
      seed: 1,
      adapter: createFakeAdapter({ transcript: "", steps: [] }),
      workRoot,
      concurrency: 1,
      spawnStaggerMs: 0
    });

    rmSync(badDir, { recursive: true, force: true });
    expect(result.outcomes[0]).toMatchObject({
      outcome: "infra-failure",
      success: false,
      retried: true
    });
    expect(result.outcomes[0]!.evidence[0]).toMatch(/materialize failed: .*setup\.ts must export setup/);
  });

  it("runs concurrent cells of the same task through the default checker without parking", async () => {
    workRoot = mkdtempSync(join(tmpdir(), "serai-l2-orch-"));
    const result = await runL2Cells({
      runId: "run1",
      tasks: [task("task-pass")],
      batteryDir,
      arms: ["hub-off"],
      reps: 4,
      seed: 1,
      adapter: createFakeAdapter({
        transcript: "",
        steps: [{ type: "write", path: "output.txt", content: "done\n" }]
      }),
      workRoot,
      concurrency: 4,
      spawnStaggerMs: 0
      // Default checker path on purpose: four workers finish near-simultaneously and
      // resolve the same checker module — the import-race that parked live-run workers.
    });

    expect(result.outcomes).toHaveLength(4);
    expect(result.outcomes.every((outcome) => outcome.success)).toBe(true);
  });

  it("passes materialized sibling workdirs into the hub-off sandbox deny list", async () => {
    workRoot = mkdtempSync(join(tmpdir(), "serai-l2-orch-"));
    const specs: L2AgentRunSpec[] = [];
    const result = await runL2Cells({
      runId: "run1",
      tasks: [task("task-pass")],
      batteryDir,
      arms: ["hub-off", "hub-incumbent"],
      reps: 1,
      seed: 1,
      adapter: {
        id: "capture-specs",
        async run(spec) {
          specs.push(spec);
          return { exitCode: 0, timedOut: false, transcript: "", durationMs: 0 };
        }
      },
      workRoot,
      concurrency: 2,
      spawnStaggerMs: 0,
      scope: { repoRoot: "/repo" },
      checkerRunner: async () => ({ success: true, evidence: [] })
    });

    expect(result.outcomes.every((outcome) => outcome.success)).toBe(true);
    const hubOff = specs.find((spec) => spec.env.SERAI_BENCH_TRACE === undefined);
    const hubOn = specs.find((spec) => spec.env.SERAI_BENCH_TRACE === "1");
    expect(hubOff).toBeDefined();
    expect(hubOn).toBeDefined();
    expect(hubOff!.sandboxDenyReadPaths).toContain("/repo");
    expect(hubOff!.sandboxDenyReadPaths).toContain(hubOn!.workdir);
    expect(hubOff!.sandboxDenyReadPaths).not.toContain(hubOff!.workdir);
    expect(hubOn!.sandboxDenyReadPaths).toEqual(["/repo/packages/bench/battery"]);
  });

  it.each([undefined, "session-start+user-prompt"] as const)("injects runner-owned bootstrap context into hub-arm prompts only with delivery model %s", async (contextDeliveryModel) => {
    workRoot = mkdtempSync(join(tmpdir(), "serai-l2-orch-"));
    const specs: L2AgentRunSpec[] = [];
    const bootstrapCalls: string[] = [];
    const result = await runL2Cells({
      runId: "run1",
      contextDeliveryModel,
      tasks: [task("task-pass")],
      batteryDir,
      arms: ["hub-off", "hub-incumbent"],
      reps: 1,
      seed: 1,
      adapter: {
        id: "capture-bootstrap",
        async run(spec) {
          specs.push(spec);
          return { exitCode: 0, timedOut: false, transcript: "", durationMs: 0 };
        }
      },
      workRoot,
      concurrency: 2,
      spawnStaggerMs: 0,
      workspaceByArm: { "hub-incumbent": "ws-bench" },
      actorByArm: { "hub-incumbent": "actor-bench" },
      projectForCell: (assignment) => `proj-${assignment.cellId}`,
      cellBootstrapper: async ({ assignment, contextDeliveryModel: deliveredModel }) => {
        expect(deliveredModel).toBe(contextDeliveryModel ?? "session-start-argv");
        bootstrapCalls.push(assignment.cellId);
        return {
          promptPrefix: `RUNNER BOOTSTRAP ${assignment.cellId}`,
          evidence: ["runner bootstrap ok"]
        };
      },
      checkerRunner: async () => ({ success: true, evidence: ["checker ok"] })
    });

    expect(bootstrapCalls).toEqual(["run1:task-pass:hub-incumbent:r0"]);
    const hubOff = specs.find((spec) => !spec.prompt.includes("RUNNER BOOTSTRAP"));
    const hubOn = specs.find((spec) => spec.prompt.includes("RUNNER BOOTSTRAP run1:task-pass:hub-incumbent:r0"));
    expect(hubOff).toBeDefined();
    expect(hubOn).toBeDefined();
    expect(result.outcomes.find((outcome) => outcome.arm === "hub-off")?.evidence).toEqual(["checker ok"]);
    expect(result.outcomes.find((outcome) => outcome.arm === "hub-incumbent")?.evidence).toEqual([
      "runner bootstrap ok",
      "checker ok"
    ]);
  });

  it("fails hub-arm cells closed when runner-owned bootstrap fails", async () => {
    workRoot = mkdtempSync(join(tmpdir(), "serai-l2-orch-"));
    const result = await runL2Cells({
      runId: "run1",
      tasks: [task("task-pass")],
      batteryDir,
      arms: ["hub-incumbent"],
      reps: 1,
      seed: 1,
      adapter: {
        id: "should-not-run",
        async run() {
          throw new Error("adapter should not run");
        }
      },
      workRoot,
      concurrency: 1,
      spawnStaggerMs: 0,
      workspaceByArm: { "hub-incumbent": "ws-bench" },
      actorByArm: { "hub-incumbent": "actor-bench" },
      projectForCell: (assignment) => `proj-${assignment.cellId}`,
      cellBootstrapper: async () => {
        throw new Error("session-start refused scope");
      },
      checkerRunner: async () => ({ success: true, evidence: [] })
    });

    expect(result.outcomes).toHaveLength(1);
    expect(result.outcomes[0]).toMatchObject({
      arm: "hub-incumbent",
      outcome: "infra-failure",
      success: false,
      retried: true
    });
    expect(result.outcomes[0]!.evidence[0]).toMatch(/bootstrap failed: session-start refused scope/);
  });

  it("does not spawn the adapter when runner bootstrap validation fails", async () => {
    workRoot = mkdtempSync(join(tmpdir(), "serai-l2-orch-"));
    let adapterCalls = 0;
    const result = await runL2Cells({
      runId: "run1",
      tasks: [task("task-pass")],
      batteryDir,
      arms: ["hub-incumbent"],
      reps: 1,
      seed: 1,
      adapter: {
        id: "must-not-run-after-bootstrap-validation",
        async run() {
          adapterCalls += 1;
          return { exitCode: 0, timedOut: false, transcript: "", durationMs: 0 };
        }
      },
      workRoot,
      concurrency: 1,
      spawnStaggerMs: 0,
      workspaceByArm: { "hub-incumbent": "ws-bench" },
      actorByArm: { "hub-incumbent": "actor-bench" },
      projectForCell: (assignment) => `proj-${assignment.cellId}`,
      cellBootstrapper: async () => {
        throw new Error("runner session-start capsule failed integrity checks: capsule missing no-discovery directive");
      },
      checkerRunner: async () => ({ success: true, evidence: [] })
    });

    expect(adapterCalls).toBe(0);
    expect(result.outcomes).toHaveLength(1);
    expect(result.outcomes[0]).toMatchObject({
      arm: "hub-incumbent",
      outcome: "infra-failure",
      success: false
    });
    expect(result.outcomes[0]!.evidence[0]).toContain("capsule missing no-discovery directive");
  });

  it("staggers consecutive spawns by exactly spawnStaggerMs without cumulative dead sleep", async () => {
    // Why a virtual timer, not wall-clock: a real setTimeout can only fire LATE, never early,
    // so under parallel-suite event-loop starvation a slot that fires late followed by one that
    // fires on time compresses the *measured* gap below staggerMs — the old `>= staggerMs - 5`
    // assertion flaked exactly this way (77 < 95). Plain fake timers don't help either: the worker
    // pipeline interleaves real-async (dynamic imports, token accounting) between stagger sleeps,
    // so stepping a faked clock can't align with when those macrotasks resolve. We instead inject a
    // monotonic virtual clock that ONLY advances via the stagger's own sleeps, and assert the
    // reservation waits — recorded synchronously at reservation time, immune to async interleaving.
    workRoot = mkdtempSync(join(tmpdir(), "serai-l2-orch-"));
    const reps = 6;
    const staggerMs = 100;
    let virtualNow = 0;
    const waits: number[] = [];
    const result = await runL2Cells({
      runId: "run1",
      tasks: [task("task-pass")],
      batteryDir,
      arms: ["hub-off"],
      reps,
      seed: 1,
      adapter: {
        id: "virtual-timer",
        async run() {
          return { exitCode: 0, timedOut: false, transcript: "", durationMs: 0 };
        }
      },
      workRoot,
      concurrency: 2,
      spawnStaggerMs: staggerMs,
      // Synchronous advance at call time keeps the reservation arithmetic deterministic regardless
      // of which worker resumes first: every reservation reads a virtualNow that already reflects
      // all prior sleeps, so nextSpawnAt and virtualNow march forward in lockstep.
      spawnTimer: {
        now: () => virtualNow,
        sleep: async (ms) => {
          waits.push(ms);
          virtualNow += ms;
        }
      },
      checkerRunner: async () => ({ success: true, evidence: [] })
    });

    expect(result.outcomes).toHaveLength(reps);
    // Exactly one sleep per spawn after the first (the first reserves slot 0 and runs immediately),
    // and every sleep is exactly one stagger — never the quadratic 100,200,300,... the old broken
    // implementation produced by sleeping staggerMs * spawnIndex at pickup.
    expect(waits).toEqual(Array.from({ length: reps - 1 }, () => staggerMs));
    // No cumulative dead sleep: total throttle is (reps-1) * staggerMs = 500ms, not the old
    // sum(0..reps-1) * staggerMs = 1500ms floor. Final virtual clock == total throttle.
    expect(virtualNow).toBe((reps - 1) * staggerMs);
  });

  it("queries the token store by per-cell project, window, and session ref", async () => {
    workRoot = mkdtempSync(join(tmpdir(), "serai-l2-orch-"));
    const queries: Array<Record<string, unknown>> = [];
    const result = await runL2Cells({
      runId: "run1",
      tasks: [task("task-pass")],
      batteryDir,
      arms: ["hub-incumbent"],
      reps: 1,
      seed: 1,
      adapter: createFakeAdapter({ transcript: "", steps: [{ type: "write", path: "output.txt", content: "done\n" }] }),
      workRoot,
      concurrency: 1,
      spawnStaggerMs: 0,
      workspaceByArm: { "hub-incumbent": "ws-bench" },
      projectForCell: (assignment) => `proj-${assignment.cellId}`,
      tokenStore: {
        async listBenchTraces(query) {
          queries.push({ ...query });
          return [
            {
              id: "trace_1",
              // Pin inside the cell window: `since` is the cell's startedAt, so the
              // trace always satisfies the since <= at <= until filter deterministically.
              at: String(query.since),
              workspaceId: "ws-bench",
              projectId: String(query.projectId),
              decisionKind: "frame.compile",
              inputsRef: {},
              timingMs: 1,
              tuningVersion: "default",
              codeVersion: "test",
              payload: {
                kind: "frame.compile",
                options: {},
                contractHash: "c",
                stateHash: "s",
                contextSnapshotId: "snap",
                collections: [],
                renderedFrameHash: "frame-hash-1",
                estimatedTokens: { total: 2000 }
              }
            },
            {
              id: "trace_outside_cell_window",
              at: "9999-01-01T00:00:00.000Z",
              workspaceId: "ws-bench",
              projectId: String(query.projectId),
              decisionKind: "frame.compile",
              inputsRef: {},
              timingMs: 1,
              tuningVersion: "default",
              codeVersion: "test",
              payload: {
                kind: "frame.compile",
                options: {},
                contractHash: "c",
                stateHash: "s",
                contextSnapshotId: "snap",
                collections: [],
                renderedFrameHash: "frame-hash-outside-window",
                estimatedTokens: { total: 999_000 }
              }
            }
          ];
        }
      },
      checkerRunner: async () => ({ success: true, evidence: [] })
    });

    expect(queries).toHaveLength(1);
    const expectedCellId = "run1:task-pass:hub-incumbent:r0";
    expect(queries[0]).toMatchObject({
      workspaceId: "ws-bench",
      projectId: `proj-${expectedCellId}`,
      sessionRef: expectedCellId,
      since: expect.any(String),
    });
    expect(Number.isFinite(new Date(String(queries[0]!.since)).getTime())).toBe(true);
    expect(result.outcomes[0]).toMatchObject({ ktokInjectedUncached: 2, ktokInjectedCached: 0, traceRefs: ["trace_1"] });
  });

  it("joins runner-owned bootstrap tokens with later store pulls without double-counting", async () => {
    workRoot = mkdtempSync(join(tmpdir(), "serai-l2-orch-"));
    const result = await runL2Cells({
      runId: "run1",
      tasks: [task("task-pass")],
      batteryDir,
      arms: ["hub-incumbent"],
      reps: 1,
      seed: 1,
      adapter: createFakeAdapter({ transcript: "", steps: [{ type: "write", path: "output.txt", content: "done\n" }] }),
      workRoot,
      concurrency: 1,
      spawnStaggerMs: 0,
      workspaceByArm: { "hub-incumbent": "ws-bench" },
      projectForCell: (assignment) => `proj-${assignment.cellId}`,
      cellBootstrapper: async () => ({
        promptPrefix: "compact capsule",
        deliveredContextTokens: 600,
        evidence: ["capsule ok"]
      }),
      tokenStore: {
        async listBenchTraces(query) {
          return [
            {
              id: "trace_0_raw_session_start",
              at: String(query.since),
              workspaceId: "ws-bench",
              projectId: String(query.projectId),
              decisionKind: "context.output",
              inputsRef: {},
              timingMs: 1,
              tuningVersion: "default",
              codeVersion: "test",
              payload: {
                kind: "context.output",
                command: "session-start",
                outputKind: "session-start",
                outputHash: "raw-json-hash",
                outputBytes: 40_000,
                estimatedTokens: { total: 10_000 }
              }
            },
            {
              id: "trace_1_later_pull",
              at: String(query.since),
              workspaceId: "ws-bench",
              projectId: String(query.projectId),
              decisionKind: "context.output",
              inputsRef: {},
              timingMs: 1,
              tuningVersion: "default",
              codeVersion: "test",
              payload: {
                kind: "context.output",
                command: "document-context",
                outputKind: "document",
                outputHash: "later-pull-hash",
                outputBytes: 1_600,
                estimatedTokens: { total: 400 }
              }
            },
            {
              id: "trace_2_later_pull",
              at: String(query.since),
              workspaceId: "ws-bench",
              projectId: String(query.projectId),
              decisionKind: "context.output",
              inputsRef: {},
              timingMs: 1,
              tuningVersion: "default",
              codeVersion: "test",
              payload: {
                kind: "context.output",
                command: "document-context",
                outputKind: "document",
                outputHash: "later-pull-hash",
                outputBytes: 1_600,
                estimatedTokens: { total: 400 }
              }
            }
          ];
        }
      },
      checkerRunner: async () => ({ success: true, evidence: [] })
    });

    expect(result.outcomes[0]).toMatchObject({
      ktokInjectedUncached: 1,
      ktokInjectedCached: 0.4,
      traceRefs: ["trace_0_raw_session_start", "trace_1_later_pull", "trace_2_later_pull"],
      tokenAccounting: {
        completeness: "complete",
        method: "delivered-bootstrap-plus-store-post-bootstrap",
        bootstrapDeliveredKtok: 0.6,
        storeObservedKtokUncached: 10.4,
        storeObservedKtokCached: 0.4,
        postBootstrapStoreKtokUncached: 0.4,
        postBootstrapStoreKtokCached: 0.4
      },
      evidence: ["capsule ok"]
    });
  });

  it("accounts for every provider-refusal attempt when a retry succeeds", async () => {
    workRoot = mkdtempSync(join(tmpdir(), "serai-l2-orch-"));
    const clock = vi.fn()
      .mockReturnValueOnce("2026-07-11T00:00:00.000Z")
      .mockReturnValueOnce("2026-07-11T00:00:10.000Z")
      .mockReturnValueOnce("2026-07-11T00:00:20.000Z");
    const bootstrapper = vi.fn(async () => {
      const attempt = bootstrapper.mock.calls.length;
      return {
        promptPrefix: `bootstrap ${attempt}`,
        deliveredContextTokens: attempt * 100,
        evidence: [`bootstrap evidence ${attempt}`]
      };
    });
    const tokenCounter = vi.fn(async () => ({
      ktokInjectedUncached: 99,
      ktokInjectedCached: 99,
      traceRefs: ["trace_attempt_1", "trace_attempt_2"]
    }));
    let adapterCalls = 0;

    const result = await runL2Cells({
      runId: "run-refusal-accounting",
      tasks: [task("task-pass")],
      batteryDir,
      arms: ["hub-incumbent"],
      reps: 1,
      seed: 1,
      adapter: {
        id: "fake-refusal-retry",
        async run(spec) {
          adapterCalls += 1;
          if (adapterCalls === 1) {
            return {
              exitCode: 1,
              timedOut: false,
              transcript: "ERROR: You've hit your usage limit.",
              durationMs: 3_000,
              agentUsage: {
                inputTokens: 100,
                outputTokens: 10,
                cachedInputTokens: 20,
                costUsd: 0.1,
                source: "codex-stdout"
              }
            };
          }
          writeFileSync(join(spec.workdir, "output.txt"), "done\n", "utf8");
          return {
            exitCode: 0,
            timedOut: false,
            transcript: "completed",
            durationMs: 5_000,
            agentUsage: { totalTokens: 500, costUsd: 0.2, source: "codex-stdout" }
          };
        }
      },
      workRoot,
      concurrency: 1,
      spawnStaggerMs: 0,
      clock,
      workspaceByArm: { "hub-incumbent": "ws-bench" },
      projectForCell: (assignment) => `proj-${assignment.cellId}`,
      cellBootstrapper: bootstrapper,
      tokenCounter,
      checkerRunner: async () => ({ success: true, evidence: ["checker passed"] })
    });

    expect(adapterCalls).toBe(2);
    expect(bootstrapper).toHaveBeenCalledTimes(2);
    expect(tokenCounter).toHaveBeenCalledOnce();
    expect(tokenCounter).toHaveBeenCalledWith(expect.objectContaining({
      since: "2026-07-11T00:00:00.000Z",
      until: "2026-07-11T00:00:20.000Z"
    }));
    expect(result.outcomes[0]).toMatchObject({
      outcome: "success",
      retried: true,
      durationMs: 8_000,
      ktokInjectedUncached: 99,
      ktokInjectedCached: 99,
      tokenAccounting: {
        completeness: "estimated",
        method: "opaque-store-total",
        bootstrapDeliveredKtok: 0.3,
        storeObservedKtokUncached: 99,
        storeObservedKtokCached: 99
      },
      traceRefs: ["trace_attempt_1", "trace_attempt_2"],
      evidence: ["bootstrap evidence 1", "bootstrap evidence 2", "checker passed"],
      agentUsage: {
        inputTokens: 100,
        outputTokens: 10,
        cachedInputTokens: 20,
        totalTokens: 630,
        source: "codex-stdout"
      }
    });
    expect(result.outcomes[0]?.agentUsage?.costUsd).toBeCloseTo(0.3, 12);
  });

  it("retries adapter infra failures once and records the retry", async () => {
    workRoot = mkdtempSync(join(tmpdir(), "serai-l2-orch-"));
    const result = await runL2Cells({
      runId: "run1",
      tasks: [task("task-pass")],
      batteryDir,
      arms: ["hub-off"],
      reps: 1,
      seed: 1,
      adapter: createFakeAdapter((_spec, call) => call === 0
        ? { steps: [{ type: "throw", message: "spawn failed" }] }
        : { steps: [{ type: "throw", message: "spawn failed again" }] }),
      workRoot,
      concurrency: 1,
      spawnStaggerMs: 0,
      checkerRunner: async () => ({ success: true, evidence: [] })
    });

    const outcome = result.outcomes[0];
    expect(outcome).toBeDefined();
    expect(outcome).toMatchObject({
      outcome: "infra-failure",
      success: false,
      retried: true
    });
    expect(outcome!.evidence[0]).toMatch(/spawn failed again/);
  });
});

describe("detectProviderRefusal", () => {
  it.each([
    ["codex usage limit", "user\nCheck fixture status\nERROR: You've hit your usage limit. Try again at 12:00 PM."],
    ["anthropic credit exhaustion", "API Error: 400 Credit balance is too low"],
    ["generic rate limit", "API Error: 429 rate limit exceeded, retry later"]
  ])("classifies %s as a refusal", (_label, transcript) => {
    expect(detectProviderRefusal(transcript)).toBeTruthy();
  });

  it.each([
    ["a synthetic successful reply", "I updated the status field in fixture/example.json."],
    ["prose mentioning limits", "The task notes say we should respect the API rate limit configuration in config.yaml."],
    ["empty transcript", ""]
  ])("does not flag %s", (_label, transcript) => {
    expect(detectProviderRefusal(transcript)).toBeUndefined();
  });
});

describe("l2 orchestrator seed-delivery attribution (W-37-9b)", () => {
  let workRoot: string | undefined;

  afterEach(() => {
    if (workRoot) rmSync(workRoot, { recursive: true, force: true });
    workRoot = undefined;
  });

  const missedRetrieval: L2CellSeedDelivery = {
    mode: "shipping",
    presentationFields: [], presentationIntact: true, seedsAppendedAfterAbstention: false,
    execution: { arm: "lexical", degraded: true, degradedFrom: "hybrid", reason: "provider unavailable" },
    retainedFrameItems: 4,
    droppedFrameItems: 0,
    appendedSeedItems: 0,
    seededMarkerHits: 0,
    seededMarkerTotal: 2,
    raw: {
      slots: 4,
      ownDocHitAt5: false,
      ownDocHitAtSlots: false,
      bestOwnDocRank: null,
      decoySlots: 3,
      decoyShare: 0.75
    },
    delivered: {
      slots: 4,
      ownDocHitAt5: false,
      ownDocHitAtSlots: false,
      bestOwnDocRank: null,
      decoySlots: 3,
      decoyShare: 0.75
    }
  };

  it("carries the bootstrapper's raw-versus-delivered attribution onto the hub-arm cell outcome", async () => {
    workRoot = mkdtempSync(join(tmpdir(), "serai-l2-orch-"));
    const result = await runL2Cells({
      runId: "run1",
      tasks: [task("task-pass")],
      batteryDir,
      arms: ["hub-incumbent"],
      reps: 1,
      seed: 1,
      adapter: createFakeAdapter(() => ({ steps: [{ type: "write", path: "output.txt", content: "done\n" }] })),
      workRoot,
      concurrency: 1,
      spawnStaggerMs: 0,
      workspaceByArm: { "hub-incumbent": "ws-bench" },
      actorByArm: { "hub-incumbent": "actor-bench" },
      projectForCell: (assignment) => `proj-${assignment.cellId}`,
      cellBootstrapper: async () => ({
        promptPrefix: "RUNNER BOOTSTRAP",
        evidence: ["bootstrap ok"],
        seedDelivery: missedRetrieval
      }),
      checkerRunner: async () => ({ success: true, evidence: ["checker ok"] })
    });

    const outcome = result.outcomes.find((candidate) => candidate.arm === "hub-incumbent");
    expect(outcome?.outcome).toBe("success");
    // The whole point of the field: a certifying success must stay attributable to
    // retrieval (appendedSeedItems 0 = nothing runner-supplied) and must record that
    // the task's own records never surfaced (ownDocHitAtSlots false).
    expect(outcome?.seedDelivery?.execution.degraded).toBe(true);
    expect(outcome?.seedDelivery?.appendedSeedItems).toBe(0);
    expect(outcome?.seedDelivery?.delivered.ownDocHitAtSlots).toBe(false);
    expect(outcome?.seedDelivery).toEqual(missedRetrieval);
  });

  it("leaves the hub-off arm without attribution because it never bootstraps", async () => {
    workRoot = mkdtempSync(join(tmpdir(), "serai-l2-orch-"));
    const result = await runL2Cells({
      runId: "run1",
      tasks: [task("task-pass")],
      batteryDir,
      arms: ["hub-off", "hub-incumbent"],
      reps: 1,
      seed: 1,
      adapter: createFakeAdapter(() => ({ steps: [{ type: "write", path: "output.txt", content: "done\n" }] })),
      workRoot,
      concurrency: 1,
      spawnStaggerMs: 0,
      workspaceByArm: { "hub-incumbent": "ws-bench" },
      actorByArm: { "hub-incumbent": "actor-bench" },
      projectForCell: (assignment) => `proj-${assignment.cellId}`,
      cellBootstrapper: async () => ({ seedDelivery: missedRetrieval }),
      checkerRunner: async () => ({ success: true, evidence: [] })
    });

    expect(result.outcomes.find((candidate) => candidate.arm === "hub-off")?.seedDelivery).toBeUndefined();
    expect(result.outcomes.find((candidate) => candidate.arm === "hub-incumbent")?.seedDelivery).toEqual(missedRetrieval);
  });

  it.each(["omitted", "replacement"] as const)("uses only the successful retry's %s attribution", async (mode) => {
    workRoot = mkdtempSync(join(tmpdir(), "serai-l2-orch-"));
    const replacement: L2CellSeedDelivery = {
      ...missedRetrieval,
      execution: { arm: "hybrid", degraded: false },
      retainedFrameItems: 1
    };
    let bootstrapCalls = 0;
    const prompts: string[] = [];
    const result = await runL2Cells({
      runId: "retry-attribution",
      tasks: [task("task-pass")], batteryDir,
      arms: ["hub-incumbent"], reps: 1, seed: 1,
      adapter: createFakeAdapter((spec, call) => {
        prompts.push(spec.prompt);
        return call === 0
          ? { steps: [{ type: "throw", message: "transient spawn failure" }] }
          : { steps: [{ type: "write", path: "output.txt", content: "done\n" }] };
      }),
      workRoot, concurrency: 1, spawnStaggerMs: 0,
      workspaceByArm: { "hub-incumbent": "ws-bench" },
      actorByArm: { "hub-incumbent": "actor-bench" },
      projectForCell: assignment => `proj-${assignment.cellId}`,
      cellBootstrapper: async () => ++bootstrapCalls === 1
        ? { promptPrefix: "FIRST CAPSULE", seedDelivery: missedRetrieval }
        : { promptPrefix: "RETRY CAPSULE", ...(mode === "replacement" ? { seedDelivery: replacement } : {}) },
      checkerRunner: async () => ({ success: true, evidence: [] })
    });

    expect(bootstrapCalls).toBe(2);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("RETRY CAPSULE");
    expect(prompts[1]).not.toContain("FIRST CAPSULE");
    expect(result.outcomes[0]).toMatchObject({ outcome: "success", retried: true });
    expect(result.outcomes[0]?.seedDelivery).toEqual(mode === "replacement" ? replacement : undefined);
    expect(Object.hasOwn(result.outcomes[0]!, "seedDelivery")).toBe(mode === "replacement");
  });

  it("omits attribution a bootstrapper never reported instead of inventing zeros", async () => {
    workRoot = mkdtempSync(join(tmpdir(), "serai-l2-orch-"));
    const result = await runL2Cells({
      runId: "run1",
      tasks: [task("task-pass")],
      batteryDir,
      arms: ["hub-incumbent"],
      reps: 1,
      seed: 1,
      adapter: createFakeAdapter(() => ({ steps: [{ type: "write", path: "output.txt", content: "done\n" }] })),
      workRoot,
      concurrency: 1,
      spawnStaggerMs: 0,
      workspaceByArm: { "hub-incumbent": "ws-bench" },
      actorByArm: { "hub-incumbent": "actor-bench" },
      projectForCell: (assignment) => `proj-${assignment.cellId}`,
      cellBootstrapper: async () => ({ promptPrefix: "RUNNER BOOTSTRAP" }),
      checkerRunner: async () => ({ success: true, evidence: [] })
    });

    expect(result.outcomes[0]?.outcome).toBe("success");
    expect(result.outcomes[0]?.seedDelivery).toBeUndefined();
    // Absent, not present-and-undefined: a persisted outcome must not claim an
    // empty measurement the bootstrapper never took.
    expect(Object.hasOwn(result.outcomes[0]!, "seedDelivery")).toBe(false);
  });

  it("keeps the attribution on an infra-failure row when the adapter dies after a clean bootstrap", async () => {
    workRoot = mkdtempSync(join(tmpdir(), "serai-l2-orch-"));
    const result = await runL2Cells({
      runId: "run1",
      tasks: [task("task-pass")],
      batteryDir,
      arms: ["hub-incumbent"],
      reps: 1,
      seed: 1,
      adapter: createFakeAdapter(() => ({ steps: [{ type: "throw", message: "spawn failed" }] })),
      workRoot,
      concurrency: 1,
      spawnStaggerMs: 0,
      workspaceByArm: { "hub-incumbent": "ws-bench" },
      actorByArm: { "hub-incumbent": "actor-bench" },
      projectForCell: (assignment) => `proj-${assignment.cellId}`,
      cellBootstrapper: async () => ({ seedDelivery: missedRetrieval }),
      checkerRunner: async () => ({ success: true, evidence: [] })
    });

    expect(result.outcomes[0]).toMatchObject({ outcome: "infra-failure", success: false });
    expect(result.outcomes[0]?.seedDelivery).toEqual(missedRetrieval);
  });

  it("does not attribute a cell whose bootstrap threw before it could measure delivery", async () => {
    workRoot = mkdtempSync(join(tmpdir(), "serai-l2-orch-"));
    const result = await runL2Cells({
      runId: "run1",
      tasks: [task("task-pass")],
      batteryDir,
      arms: ["hub-incumbent"],
      reps: 1,
      seed: 1,
      adapter: {
        id: "must-not-run",
        async run() {
          throw new Error("adapter should not run");
        }
      },
      workRoot,
      concurrency: 1,
      spawnStaggerMs: 0,
      workspaceByArm: { "hub-incumbent": "ws-bench" },
      actorByArm: { "hub-incumbent": "actor-bench" },
      projectForCell: (assignment) => `proj-${assignment.cellId}`,
      cellBootstrapper: async () => {
        throw new Error("session-start refused scope");
      },
      checkerRunner: async () => ({ success: true, evidence: [] })
    });

    expect(result.outcomes[0]).toMatchObject({ outcome: "infra-failure", success: false });
    expect(result.outcomes[0]?.seedDelivery).toBeUndefined();
  });
});

describe("l2 orchestrator seed-delivery mode (W-37-9a)", () => {
  let workRoot: string | undefined;

  afterEach(() => {
    if (workRoot) rmSync(workRoot, { recursive: true, force: true });
    workRoot = undefined;
  });

  async function observedMode(seedDelivery?: L2SeedDeliveryMode): Promise<string | undefined> {
    workRoot = mkdtempSync(join(tmpdir(), "serai-l2-orch-"));
    let observed: string | undefined;
    await runL2Cells({
      runId: "run1",
      tasks: [task("task-pass")],
      batteryDir,
      arms: ["hub-incumbent"],
      reps: 1,
      seed: 1,
      adapter: createFakeAdapter(() => ({ steps: [{ type: "write", path: "output.txt", content: "done\n" }] })),
      workRoot,
      concurrency: 1,
      spawnStaggerMs: 0,
      workspaceByArm: { "hub-incumbent": "ws-bench" },
      actorByArm: { "hub-incumbent": "actor-bench" },
      projectForCell: (assignment) => `proj-${assignment.cellId}`,
      ...(seedDelivery ? { seedDelivery } : {}),
      cellBootstrapper: async (bootstrapInput) => {
        observed = bootstrapInput.seedDelivery;
        return {};
      },
      checkerRunner: async () => ({ success: true, evidence: [] })
    });
    return observed;
  }

  it("defaults an unqualified run to shipping delivery, never the oracle lane", async () => {
    expect(L2_DEFAULT_SEED_DELIVERY).toBe("shipping");
    await expect(observedMode()).resolves.toBe("shipping");
  });

  it.each([
    ["shipping"],
    ["oracle-diagnostic"]
  ] as const)("threads an explicit %s mode to the cell bootstrapper", async (mode) => {
    await expect(observedMode(mode)).resolves.toBe(mode);
  });

  it("records the delivery lane the cell actually ran on", async () => {
    workRoot = mkdtempSync(join(tmpdir(), "serai-l2-orch-"));
    const result = await runL2Cells({
      runId: "run1",
      tasks: [task("task-pass")],
      batteryDir,
      arms: ["hub-incumbent"],
      reps: 1,
      seed: 1,
      adapter: createFakeAdapter(() => ({ steps: [{ type: "write", path: "output.txt", content: "done\n" }] })),
      workRoot,
      concurrency: 1,
      spawnStaggerMs: 0,
      workspaceByArm: { "hub-incumbent": "ws-bench" },
      actorByArm: { "hub-incumbent": "actor-bench" },
      projectForCell: (assignment) => `proj-${assignment.cellId}`,
      cellBootstrapper: async (bootstrapInput) => ({
        seedDelivery: {
          mode: bootstrapInput.seedDelivery,
          presentationFields: [], presentationIntact: true, seedsAppendedAfterAbstention: false,
          execution: { arm: "lexical", degraded: false },
          retainedFrameItems: 2,
          droppedFrameItems: 0,
          appendedSeedItems: 0,
          seededMarkerHits: 0,
          seededMarkerTotal: 1,
          raw: { slots: 2, ownDocHitAt5: false, ownDocHitAtSlots: false, bestOwnDocRank: null, decoySlots: 2, decoyShare: 1 },
          delivered: { slots: 2, ownDocHitAt5: false, ownDocHitAtSlots: false, bestOwnDocRank: null, decoySlots: 2, decoyShare: 1 }
        }
      }),
      checkerRunner: async () => ({ success: true, evidence: [] })
    });

    expect(result.outcomes[0]?.seedDelivery?.mode).toBe("shipping");
    expect(result.outcomes[0]?.seedDelivery?.appendedSeedItems).toBe(0);
    expect(result.outcomes[0]?.seedDelivery?.delivered.ownDocHitAtSlots).toBe(false);
  });
});
