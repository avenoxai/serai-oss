import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  applyTuningOverrides,
  createDemoDataset,
  DEFAULT_TUNING,
  InMemoryHubStore,
  sha256,
  type WorkspaceTuningOverrideRecord
} from "@serai/core";
import type { L2RunReport } from "@serai/bench";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  BENCH_CYCLE_LEDGER_FILE,
  handleBenchCycleCommand,
  runBenchCycle,
  type BenchCycleArtifactResult,
  type BenchCycleDependencies,
  type BenchCyclePhase,
  type BenchCycleRunResult,
  type RunBenchCycleInput
} from "../src/handlers/bench-cycle.js";
import { L2_CONFIRMATION_REPORT_FILE } from "../src/bench/evidence-bundle.js";
import { l2BenchWorkspaceId } from "../src/bench/l2-seed.js";
import { createBenchCycleDependencies } from "../src/handlers/bench-cycle.js";
import { defaultRepoRoot } from "../src/onboard.js";

const roots: string[] = [];

afterEach(() => {
  process.exitCode = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixtureRoot(): { root: string; cyclesRoot: string; candidateDir: string } {
  const root = mkdtempSync(join(tmpdir(), "serai-bench-cycle-test-"));
  roots.push(root);
  const cyclesRoot = join(root, "cycles");
  const candidateDir = join(root, "candidates");
  mkdirSync(cyclesRoot, { recursive: true });
  mkdirSync(candidateDir, { recursive: true });
  writeFileSync(join(candidateDir, "entity-anchor.json"), `${JSON.stringify({
    schemaVersion: 1,
    id: "entity-anchor",
    class: "retrieval-tuning",
    values: { "retrieval.entityAnchorEnabled": 1 },
    bounds: { "retrieval.entityAnchorEnabled": { min: 0, max: 1 } },
    acceptanceFamilies: ["conflict", "needle"],
    queuePosition: 1,
    notes: "Frozen W0 fixture"
  }, null, 2)}\n`, "utf8");
  return { root, cyclesRoot, candidateDir };
}

function writeArtifact(path: string, verdict = "pass", extra: Record<string, unknown> = {}): BenchCycleArtifactResult {
  writeFileSync(path, `${JSON.stringify({
    cycleId: "cycle-1",
    manifestHash: "manifest-1",
    codeVersion: "code-1",
    verdict,
    ...extra
  }, null, 2)}\n`, "utf8");
  return { artifactPath: path };
}

function pendingProposalReport(report: L2RunReport): L2RunReport {
  return {
    ...report,
    promotionActuator: {
      mode: "bounded-proposal",
      boundedProposerImplemented: true,
      activationRequiresApproval: true,
      status: "pending-approval",
      reason: "pending",
      proposal: {
        workspaceId: "ws-incumbent",
        approvalId: "approval-1",
        revisionId: "revision-1"
      }
    }
  } as L2RunReport;
}

function dependencies(
  phases: BenchCyclePhase[],
  overrides: Partial<BenchCycleDependencies> = {}
): BenchCycleDependencies {
  return {
    onPhaseStart: (phase) => phases.push(phase),
    invokeCli: async (invocation) => {
      expect(invocation).toEqual({
        command: "bench-stage-candidate",
        args: ["--cycleId", "cycle-1", "--manifest", expect.stringMatching(/manifest\.json$/), "--json"]
      });
      return { manifestHash: "manifest-1", codeVersion: "code-1", revisionId: "candidate-revision-1" };
    },
    runL0: async ({ cycleDir }) => writeArtifact(join(cycleDir, "l0-comparator.json")),
    runL1: async ({ cycleDir }) => writeArtifact(join(cycleDir, "l1-comparator.json")),
    runFramePreflight: async ({ cycleDir }) => writeArtifact(join(cycleDir, "frame-preflight.json")),
    runL2Arm: async ({ arm, budget }) => {
      if (!budget.tryStartCell()) return { arm, incomplete: true };
      budget.recordTokens(10);
      return { arm, completed: true };
    },
    buildL2Report: async ({ cycleDir }) => writeArtifact(join(cycleDir, "l2-report.json"), "pass", {
      report: { batteryVersion: "battery-v10" }
    }),
    proposePromotion: async (_store, report) => pendingProposalReport(report),
    getApprovalState: async () => "pending",
    ...overrides
  };
}

function input(
  fixture: ReturnType<typeof fixtureRoot>,
  deps: BenchCycleDependencies,
  caps: RunBenchCycleInput["caps"] = { maxCellStarts: 10, maxTotalTokens: 1_000, wallClockMs: 10_000 }
): RunBenchCycleInput {
  return {
    cycleId: "cycle-1",
    cyclesRoot: fixture.cyclesRoot,
    candidateDir: fixture.candidateDir,
    codeVersion: "code-1",
    caps,
    store: new InMemoryHubStore(createDemoDataset()),
    dependencies: deps
  };
}

describe("runBenchCycle", () => {
  it("pins the deterministic phase order and reaches exactly one pending incumbent approval", async () => {
    const fixture = fixtureRoot();
    const phases: BenchCyclePhase[] = [];
    const proposePromotion = vi.fn(dependencies(phases).proposePromotion!);
    const deps = dependencies(phases, { proposePromotion });

    const first = await runBenchCycle(input(fixture, deps));
    const second = await runBenchCycle(input(fixture, deps));

    expect(first).toMatchObject({ status: "parked", outcome: "proposed", exitCode: 0 });
    expect(first.ledger?.approval).toMatchObject({ approvalId: "approval-1", state: "pending", resumed: false });
    expect(phases).toEqual([
      "select",
      "stage",
      "l0",
      "l1",
      "frame",
      "l2-candidate",
      "l2-incumbent",
      "report",
      "bundle",
      "ledger"
    ]);
    expect(second).toMatchObject({ status: "parked", outcome: "proposed" });
    expect(proposePromotion).toHaveBeenCalledTimes(1);
    const bundle = JSON.parse(readFileSync(join(fixture.cyclesRoot, "cycle-1", "evidence-bundle.json"), "utf8"));
    expect(Object.keys(bundle.artifacts)).toEqual([
      "l0Comparator",
      "l1Comparator",
      "framePreflight",
      "l2V10Report"
    ]);
  });

  it("returns exit 5 with the holder cycle id when a different fresh cycle contends globally", async () => {
    const fixture = fixtureRoot();
    let releaseL0!: () => void;
    const l0Wait = new Promise<void>((resolve) => { releaseL0 = resolve; });
    let enteredL0!: () => void;
    const l0Entered = new Promise<void>((resolve) => { enteredL0 = resolve; });
    const firstDeps = dependencies([], {
      runL0: async ({ cycleDir }) => {
        enteredL0();
        await l0Wait;
        return writeArtifact(join(cycleDir, "l0-comparator.json"));
      }
    });
    const first = runBenchCycle(input(fixture, firstDeps));
    await l0Entered;

    const second = await runBenchCycle({
      ...input(fixture, dependencies([])),
      cycleId: "cycle-2"
    });
    expect(second).toMatchObject({ status: "locked", exitCode: 5, holderCycleId: "cycle-1" });

    releaseL0();
    await first;
  });

  it("elects exactly one winner when two cycles simultaneously reclaim a stale global lock", async () => {
    const fixture = fixtureRoot();
    const cycleDir = join(fixture.cyclesRoot, "cycle-1");
    mkdirSync(cycleDir, { recursive: true });
    const staleLock = JSON.stringify({
      cycleId: "stale-predecessor",
      pid: 424242,
      acquiredAt: "2026-08-01T00:00:00.000Z",
      lockId: "stale-lock"
    });
    writeFileSync(join(fixture.cyclesRoot, ".cycle.lock"), `${staleLock}\n`, "utf8");
    let contender: Promise<BenchCycleRunResult> | undefined;

    const result = await runBenchCycle(input(fixture, dependencies([], {
      isProcessAlive: () => false,
      onLockReclaim: (path) => {
        if (path !== join(fixture.cyclesRoot, ".cycle.lock") || contender) return;
        contender = runBenchCycle({
          ...input(fixture, dependencies([])),
          cycleId: "cycle-2"
        });
      }
    })));
    const contended = await contender;

    const results = [result, contended!];
    expect(results.map((entry) => entry.status).sort()).toEqual(["locked", "parked"]);
    const parked = results.find((entry) => entry.status === "parked")!;
    const locked = results.find((entry) => entry.status === "locked")!;
    expect(parked).toMatchObject({ outcome: "proposed" });
    expect(locked).toMatchObject({ exitCode: 5, holderCycleId: parked.cycleId });
    expect(existsSync(join(fixture.cyclesRoot, ".cycle.lock"))).toBe(false);
  });

  it("recovers an empty canonical lock and an orphaned dead reclaimer claim", async () => {
    const fixture = fixtureRoot();
    const cycleDir = join(fixture.cyclesRoot, "cycle-1");
    const localLock = join(cycleDir, ".cycle.lock");
    const claimDir = `${localLock}.reclaim`;
    mkdirSync(claimDir, { recursive: true });
    writeFileSync(localLock, "", "utf8");
    writeFileSync(join(claimDir, "orphan.json"), `${JSON.stringify({
      cycleId: "cycle-1",
      pid: 424242,
      acquiredAt: "2026-08-01T00:00:00.000Z",
      lockId: "orphaned-reclaimer"
    })}\n`, "utf8");

    const result = await runBenchCycle(input(fixture, dependencies([], {
      isProcessAlive: () => false
    })));

    expect(result).toMatchObject({ status: "parked", outcome: "proposed" });
    expect(existsSync(localLock)).toBe(false);
    expect(existsSync(join(claimDir, "orphan.json"))).toBe(false);
  });

  it("binds an optional fixed battery-v1 confirmation to the report phase ledger", async () => {
    const fixture = fixtureRoot();
    const deps = dependencies([], {
      buildL2Report: async ({ cycleDir }) => {
        const report = writeArtifact(join(cycleDir, "l2-report.json"), "pass", {
          report: { batteryVersion: "battery-v10" }
        });
        const confirmationArtifactPath = join(cycleDir, L2_CONFIRMATION_REPORT_FILE);
        writeArtifact(confirmationArtifactPath, "pass", {
          report: { batteryVersion: "battery-v1" }
        });
        return { ...report, confirmationArtifactPath };
      }
    });

    const result = await runBenchCycle(input(fixture, deps));

    expect(result).toMatchObject({ status: "parked", outcome: "proposed" });
    const bundle = JSON.parse(readFileSync(join(fixture.cyclesRoot, "cycle-1", "evidence-bundle.json"), "utf8"));
    expect(bundle.artifacts.l2V1Confirmation.path).toBe(L2_CONFIRMATION_REPORT_FILE);
  });

  it.each(["missing", "hash-invalid"] as const)("resumes at the first %s artifact and reruns only the suffix", async (damage) => {
    const fixture = fixtureRoot();
    await runBenchCycle(input(fixture, dependencies([])));
    const framePath = join(fixture.cyclesRoot, "cycle-1", "frame-preflight.json");
    if (damage === "missing") unlinkSync(framePath);
    else writeArtifact(framePath, "pass", { tampered: true });
    const resumedPhases: BenchCyclePhase[] = [];

    const resumed = await runBenchCycle(input(fixture, dependencies(resumedPhases)));

    expect(resumed.status).toBe("parked");
    expect(resumedPhases).toEqual([
      "frame",
      "l2-candidate",
      "l2-incumbent",
      "report",
      "bundle",
      "ledger"
    ]);
  });

  it("stops new cell starts after token exhaustion and closes incomplete evidence", async () => {
    const fixture = fixtureRoot();
    const arms: string[] = [];
    let starts = 0;
    const deps = dependencies([], {
      runL2Arm: async ({ arm, budget }) => {
        arms.push(arm);
        while (budget.tryStartCell()) {
          starts += 1;
          budget.recordTokens(60);
        }
        return { arm, incomplete: true };
      },
      buildL2Report: vi.fn(async ({ cycleDir }) => writeArtifact(join(cycleDir, "l2-report.json")))
    });

    const result = await runBenchCycle(input(fixture, deps, {
      maxCellStarts: 10,
      maxTotalTokens: 100,
      wallClockMs: 10_000
    }));

    expect(result).toMatchObject({ status: "closed", outcome: "exhausted" });
    expect(result.ledger?.evidence.incomplete).toBe(true);
    expect(result.ledger?.usage).toMatchObject({ cellStarts: 2, totalTokens: 120 });
    expect(arms).toEqual(["hub-candidate"]);
    expect(starts).toBe(2);
    expect(deps.buildL2Report).not.toHaveBeenCalled();
  });

  it("parks without agent spend when a cheap gate fails", async () => {
    const fixture = fixtureRoot();
    const runL2Arm = vi.fn(async () => ({}));
    const deps = dependencies([], {
      runL0: async ({ cycleDir }) => writeArtifact(join(cycleDir, "l0-comparator.json"), "fail"),
      runL2Arm
    });

    const result = await runBenchCycle(input(fixture, deps));

    expect(result).toMatchObject({ status: "closed", outcome: "rejected" });
    expect(result.ledger?.terminalPhase).toBe("l0");
    expect(runL2Arm).not.toHaveBeenCalled();
  });

  it("resumes approved and denied decisions once, then remains idempotently closed", async () => {
    for (const [state, outcome] of [["approved", "proposed"], ["denied", "rejected"]] as const) {
      const fixture = fixtureRoot();
      const initialDeps = dependencies([]);
      await runBenchCycle(input(fixture, initialDeps));
      const resumeApproval = vi.fn(async () => {});
      const decidedDeps = dependencies([], {
        getApprovalState: async () => state,
        resumeApproval
      });

      const decided = await runBenchCycle(input(fixture, decidedDeps));
      const repeated = await runBenchCycle(input(fixture, decidedDeps));

      expect(decided).toMatchObject({ status: "closed", outcome });
      expect(repeated).toMatchObject({ status: "closed", outcome });
      expect(resumeApproval).toHaveBeenCalledTimes(1);
    }
  });

  it("blocks a different cycle while any incumbent approval remains pending", async () => {
    const fixture = fixtureRoot();
    await runBenchCycle(input(fixture, dependencies([])));

    const other = await runBenchCycle({
      ...input(fixture, dependencies([])),
      cycleId: "cycle-2"
    });

    expect(other).toMatchObject({ status: "locked", outcome: "blocked", exitCode: 5, holderCycleId: "cycle-1" });
  });
});

describe("runBenchCycle own-ledger read", () => {
  it.each(["null", "[]", '"x"', "7", "{}"])("refuses the JSON value %s in the cycle ledger with the schema message", async (raw) => {
    const fixture = fixtureRoot();
    const cycleDir = join(fixture.cyclesRoot, "cycle-1");
    mkdirSync(cycleDir, { recursive: true });
    const ledgerPath = join(cycleDir, BENCH_CYCLE_LEDGER_FILE);
    writeFileSync(ledgerPath, raw);

    const error = await runBenchCycle(input(fixture, dependencies([]))).then(
      () => undefined,
      (caught: unknown) => caught as Error
    );

    expect(error?.message).toBe(`Unsupported cycle ledger schema at ${ledgerPath}.`);
    expect(error?.message).not.toContain("Cannot read properties");
  });
});

describe("runBenchCycle ledger and artifact writes", () => {
  it.each([
    ["emptied (the name survived, the content did not)", ""],
    ["cut short", '{"schemaVersion":1,"cycleId":"cycle-1","phases":{"sel']
  ])("refuses a cycle ledger that is %s instead of starting the cycle over", async (_label, torn) => {
    const fixture = fixtureRoot();
    const cycleDir = join(fixture.cyclesRoot, "cycle-1");
    mkdirSync(cycleDir, { recursive: true });
    const ledgerPath = join(cycleDir, BENCH_CYCLE_LEDGER_FILE);
    writeFileSync(ledgerPath, torn);
    const phases: BenchCyclePhase[] = [];

    await expect(runBenchCycle(input(fixture, dependencies(phases)))).rejects.toThrow(/JSON/);

    // An unreadable ledger is not "no ledger": no phase ran and the bytes are left for inspection.
    expect(phases).toEqual([]);
    expect(readFileSync(ledgerPath, "utf8")).toBe(torn);
  });

  it("publishes the ledger through a staging name no other writer of this process id can share", async () => {
    const fixture = fixtureRoot();
    const cycleDir = join(fixture.cyclesRoot, "cycle-1");
    mkdirSync(cycleDir, { recursive: true });
    const ledgerPath = join(cycleDir, BENCH_CYCLE_LEDGER_FILE);
    // The name every cycle artifact used to stage under: one per process id.
    const pidOnlyStaging = `${ledgerPath}.${process.pid}.tmp`;
    writeFileSync(pidOnlyStaging, "another writer's staging bytes");

    const result = await runBenchCycle(input(fixture, dependencies([])));

    expect(result).toMatchObject({ status: "parked", outcome: "proposed", exitCode: 0 });
    expect(readFileSync(pidOnlyStaging, "utf8")).toBe("another writer's staging bytes");
    expect(JSON.parse(readFileSync(ledgerPath, "utf8"))).toMatchObject({ schemaVersion: 1, cycleId: "cycle-1" });
    expect(readdirSync(cycleDir).filter((name) => name.endsWith(".tmp"))).toEqual([`${BENCH_CYCLE_LEDGER_FILE}.${process.pid}.tmp`]);
  });
});

describe("handleBenchCycleCommand", () => {
  it("parses hard caps and exposes lock contention as process exit 5", async () => {
    const fixture = fixtureRoot();
    const store = new InMemoryHubStore(createDemoDataset());
    const deps = dependencies([]);
    await runBenchCycle(input(fixture, deps));

    const result: BenchCycleRunResult = await handleBenchCycleCommand({
      command: "bench-cycle-run",
      flags: {
        cycleId: "cycle-2",
        cyclesRoot: fixture.cyclesRoot,
        candidates: fixture.candidateDir,
        maxCellStarts: 4,
        maxTotalTokens: 200,
        wallClockSeconds: 30,
        codeVersion: "code-1"
      },
      runtimeStore: store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      dependencies: deps,
      repoRoot: fixture.root
    });

    expect(result).toMatchObject({ exitCode: 5, holderCycleId: "cycle-1" });
    expect(process.exitCode).toBe(5);
    const ledger = JSON.parse(readFileSync(join(fixture.cyclesRoot, "cycle-1", BENCH_CYCLE_LEDGER_FILE), "utf8"));
    expect(ledger.caps).toEqual({ maxCellStarts: 10, maxTotalTokens: 1000, wallClockMs: 10000 });
  });
});


describe("bench-cycle L1 incumbent identity (W-37-2)", () => {
  const INCUMBENT_OVERRIDE_VALUES = { "retrieval.rrfK": 80 };

  function storeWithDeployedIncumbentOverride(): InMemoryHubStore {
    const dataset = createDemoDataset();
    const override: WorkspaceTuningOverrideRecord = {
      id: "00000000-0000-4000-8000-0000000009a1",
      workspaceId: l2BenchWorkspaceId("hub-incumbent"),
      revision: 7,
      values: INCUMBENT_OVERRIDE_VALUES,
      status: "active",
      proposedBy: "agent_codex",
      approvalId: "00000000-0000-4000-8000-0000000009a2",
      proposalReceiptId: "00000000-0000-4000-8000-0000000009a3",
      activationReceiptId: "00000000-0000-4000-8000-0000000009a4",
      proposedAt: "2026-09-16T09:00:00.000Z",
      activatedAt: "2026-09-16T09:01:00.000Z"
    };
    dataset.workspaceTuningOverrides.push(override);
    return new InMemoryHubStore(dataset);
  }

  function productionDependencies(store: InMemoryHubStore) {
    return createBenchCycleDependencies({
      flags: { surface: "codex" },
      runtimeStore: store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      argv: ["bench-cycle", "run"],
      flushRuntimeStore: async () => {},
      requireActorForCommand: (actorId, command) => {
        if (!actorId) throw new Error(`${command} requires an actor.`);
        return actorId;
      },
      l2Defaults: { reps: 4, concurrency: 6, agent: { model: "gpt-6-astra", reasoningEffort: "high" } },
      repoRoot: defaultRepoRoot()
    });
  }

  function phaseContext(store: InMemoryHubStore, cycleDir: string) {
    return {
      cycleId: "cycle-incumbent-identity",
      cycleDir,
      manifestPath: join(cycleDir, "manifest.json"),
      manifest: {
        schemaVersion: 1 as const,
        id: "entity-anchor",
        class: "retrieval-tuning" as const,
        values: { "retrieval.entityAnchorEnabled": 1 },
        bounds: { "retrieval.entityAnchorEnabled": { min: 0, max: 1 } },
        acceptanceFamilies: ["conflict"],
        queuePosition: 1,
        notes: "W-37-2 fixture"
      },
      manifestHash: "manifest-incumbent-identity",
      codeVersion: "code-incumbent-identity",
      store
    };
  }

  it("records the deployed workspace override as the L1 baseline instead of DEFAULT_TUNING", async () => {
    const store = storeWithDeployedIncumbentOverride();
    const cycleDir = mkdtempSync(join(tmpdir(), "serai-bench-cycle-l1-incumbent-"));
    roots.push(cycleDir);
    const deployedIncumbent = applyTuningOverrides(DEFAULT_TUNING, INCUMBENT_OVERRIDE_VALUES, 7);

    const artifact = await productionDependencies(store).runL1(phaseContext(store, cycleDir));
    const written = JSON.parse(readFileSync(artifact.artifactPath, "utf8"));

    expect(written.incumbentTuningIdentity).toEqual({
      workspaceId: l2BenchWorkspaceId("hub-incumbent"),
      tuningVersion: "1.0.0+ws.7",
      tuningSha256: sha256(deployedIncumbent)
    });
    // The bug this pins: the baseline used to be sha256(DEFAULT_TUNING) no matter what the
    // incumbent workspace actually ran, so a deployed override vanished between tiers.
    expect(written.incumbentTuningIdentity.tuningSha256).not.toBe(sha256(DEFAULT_TUNING));
    // ...and the candidate is the manifest applied ONTO that baseline, not onto the registry.
    expect(written.candidateTuningSha256).toBe(
      sha256(applyTuningOverrides(deployedIncumbent, { "retrieval.entityAnchorEnabled": 1 }, 0))
    );
    expect(written.candidateTuningSha256).not.toBe(
      sha256(applyTuningOverrides(DEFAULT_TUNING, { "retrieval.entityAnchorEnabled": 1 }, 0))
    );
  });

  it("emits the alias-resolved intervention table for the candidate it measured (W-37-5)", async () => {
    const store = storeWithDeployedIncumbentOverride();
    const cycleDir = mkdtempSync(join(tmpdir(), "serai-bench-cycle-l1-interventions-"));
    roots.push(cycleDir);

    const artifact = await productionDependencies(store).runL1(phaseContext(store, cycleDir));
    const written = JSON.parse(readFileSync(artifact.artifactPath, "utf8"));

    expect(written.interventions).toEqual({
      declaredKeys: ["retrieval.entityAnchorEnabled"],
      rows: [{ key: "retrieval.entityAnchorEnabled", before: 0, after: 1, intervention: "CHANGED" }],
      changedKeys: ["retrieval.entityAnchorEnabled"],
      result: "CHANGED"
    });
  });

  it("refuses a candidate whose declared knobs are already active on the incumbent", async () => {
    const dataset = createDemoDataset();
    dataset.workspaceTuningOverrides.push({
      id: "00000000-0000-4000-8000-0000000009b1",
      workspaceId: l2BenchWorkspaceId("hub-incumbent"),
      revision: 9,
      // Exactly the candidate manifest below: applying it changes nothing at all.
      values: { "retrieval.entityAnchorEnabled": 1 },
      status: "active",
      proposedBy: "agent_codex",
      proposedAt: "2026-09-16T09:00:00.000Z",
      activatedAt: "2026-09-16T09:01:00.000Z"
    } satisfies WorkspaceTuningOverrideRecord);
    const store = new InMemoryHubStore(dataset);
    const cycleDir = mkdtempSync(join(tmpdir(), "serai-bench-cycle-l1-nointervention-"));
    roots.push(cycleDir);

    await expect(productionDependencies(store).runL1(phaseContext(store, cycleDir))).rejects.toThrow(
      /^bench-cycle L1 candidate entity-anchor is NO_INTERVENTION against the active incumbent \(1\.0\.0\+ws\.9\): retrieval\.entityAnchorEnabled=1\. Nothing changed, so there is no delta to measure\.$/
    );
    expect(existsSync(join(cycleDir, "l1-comparator.json"))).toBe(false);
  });

  it("falls back to the registry default when the incumbent workspace carries no override", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const cycleDir = mkdtempSync(join(tmpdir(), "serai-bench-cycle-l1-default-"));
    roots.push(cycleDir);

    const artifact = await productionDependencies(store).runL1(phaseContext(store, cycleDir));
    const written = JSON.parse(readFileSync(artifact.artifactPath, "utf8"));

    expect(written.incumbentTuningIdentity).toEqual({
      workspaceId: l2BenchWorkspaceId("hub-incumbent"),
      tuningVersion: DEFAULT_TUNING.tuningVersion,
      tuningSha256: sha256(DEFAULT_TUNING)
    });
  });
});
