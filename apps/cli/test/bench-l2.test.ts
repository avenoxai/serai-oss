import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildL2ExperimentEvent, buildL2RunReport, type L2CellSeedDelivery, type L2CellOutcome, L2_AGENT_DEFAULTS, L2_KNOWN_BATTERY_TASK_IDS, L2_RELEASE_BATTERY_DIGEST, type L2RunReport, type L2TaskSpec } from "@serai/bench";
import { createDemoDataset, createHarnessProfile, InMemoryHubStore, JsonlHubStore, sha256, type BenchExperimentEventRecord, type HubDataset, type MemoryRecord } from "@serai/core";
import { l2CellBootstrapEnv, resolveL2BootstrapTsconfigPath } from "../src/bench/l2-bootstrap-env.js";
import {
  appendSeededHubRecordsToCapsule,
  L2_BOOTSTRAP_CAPSULE_TOKEN_CEILING,
  renderL2BootstrapPromptCapsule,
  validateL2BootstrapPromptCapsule
} from "../src/bench/l2-prompt-capsule.js";
import { ensureL2CellProjects, l2BenchActorId, l2BenchWorkspaceId, l2CellProjectId, seedL2Workspace } from "../src/bench/l2-seed.js";
import {
  buildL2MeasuredSetup,
  describeL2ScratchHome,
  findStaleL2Dist,
  L2_DIST_EXECUTED_PACKAGES,
  L2_DIST_STAMP_FILE,
  l2PackageSourceDigest,
  measuredSetupFromL2ExperimentEvents,
  metricSnapshotInputsFromL2Report,
  rebuildL2CellsFromEvents,
  resolveBenchCodeVersion,
  resolveL2RunCodeVersion
} from "../src/bench/run.js";
import { proposeEligibleL2Promotion } from "../src/handlers/bench.js";

import { SPAWN_CHILD_WATCHDOG_MS, useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";
import { cliNodeArgs } from "./cli-launch.js";

// This suite spawns the tsx CLI per case to drive real bench-l2 battery runs; a single child costs seconds
// under fleet load, so the package's 30s default is an arithmetic false red here, not a hang
// signal. See spawn-suite-timeouts.ts.
useSpawnSuiteTimeouts();

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = resolve(cliRoot, "../..");

// Credential-free spawns must never read the operator's real `~/.serai` enrollments:
// a divergent legacy `agent.json` on the host would otherwise print a stderr warning
// and couple the empty-stderr assertions below to machine state.
let fixtureHome = "";

beforeAll(() => {
  fixtureHome = mkdtempSync(join(tmpdir(), "serai-cli-bench-l2-home-"));
});

afterAll(() => {
  rmSync(fixtureHome, { recursive: true, force: true });
  fixtureHome = "";
});
const cliEntry = resolve(cliRoot, "src/index.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));

interface RunResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

// Shared per-child SIGKILL watchdog; see spawn-suite-timeouts.ts for why it is 60s.
const RUN_HUB_TIMEOUT_MS = SPAWN_CHILD_WATCHDOG_MS;

async function runHub(args: string[], env?: Record<string, string>): Promise<RunResult> {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  return await new Promise<RunResult>((resolveResult, reject) => {
    const child = spawn(process.execPath, cliNodeArgs(args, [tsxCli, cliEntry]), {
      cwd: workspaceRoot,
      env: {
        ...parentEnv,
        HOME: fixtureHome,
        USERPROFILE: fixtureHome,
        NO_COLOR: "1",
        SERAI_RUNTIME_MODE: "demo",
        SERAI_ALLOW_DEMO_SCOPE_IN_BOUND_REPO: "1",
        SUPABASE_URL: "",
        NEXT_PUBLIC_SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: "",
        SERAI_CONTEXT_CACHE_PATH: "off",
        SERAI_ENFORCEMENT: "",
        CLAUDECODE: "",
        CLAUDE_CODE_ENTRYPOINT: "",
        ...env
      }
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`runHub timed out after ${RUN_HUB_TIMEOUT_MS}ms: hub ${args.join(" ")}\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`));
    }, RUN_HUB_TIMEOUT_MS);
    timer.unref?.();
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveResult({ stdout, stderr, code });
    });
  });
}

function parseJson(stdout: string): unknown {
  return JSON.parse(stdout);
}

function writeBattery(root: string): string {
  const batteryDir = join(root, "battery");
  const taskDir = join(batteryDir, "l2-cli-fixture");
  mkdirSync(join(taskDir, "fixture"), { recursive: true });
  writeFileSync(join(taskDir, "task.json"), `${JSON.stringify({
    schemaVersion: 1,
    taskId: "l2-cli-fixture",
    title: "CLI fixture",
    family: "fact-recall",
    stratum: "presence",
    parity: "hub-only",
    prompt: "Create output.txt.",
    timeoutMinutes: 1,
    markers: ["CLI-MARKER-1"],
    provenance: { kind: "synthetic", sourceRefs: ["test"], adjudicatedBy: "echo", createdAt: "2026-06-01T00:00:00.000Z" },
    expected: { summary: "output exists", checkerModule: "checker.ts" },
    hubSeed: {
      memories: [{ slug: "cli-memory", content: "remember CLI-MARKER-1" }],
      documents: [{ path: "bench/cli.md", title: "CLI doc", content: "doc CLI-MARKER-1" }],
      facts: [{ slug: "cli-fact", statement: "fact CLI-MARKER-1" }],
      skills: [{ name: "cli-skill", description: "test skill", instructions: "use CLI-MARKER-1" }]
    }
  }, null, 2)}\n`, "utf8");
  writeFileSync(
    join(taskDir, "checker.ts"),
    "export const check = () => ({ success: true, evidence: [\"cli fixture\"] });\n",
    "utf8"
  );
  return batteryDir;
}

describe("L2 metric snapshot bridge", () => {
  it("projects the same completed report into release-class run metrics", () => {
    const report = {
      runId: "core-run-1",
      batteryVersion: "battery-v1",
      batteryDigest: L2_RELEASE_BATTERY_DIGEST,
      codeVersion: "abc123",
      adapter: "codex",
      arms: ["hub-incumbent", "hub-off"],
      reps: 1,
      tuningVersions: { "hub-incumbent": "incumbent-v1" },
      coverage: {
        taskCount: 14,
        tasks: L2_KNOWN_BATTERY_TASK_IDS["battery-v1"].map((taskId) => ({ taskId })),
        // Release-class projection now requires genuinely held-out labels (SI-9);
        // an all-gating profile is diagnostic, and the sibling case below pins that.
        groups: { byScoringRole: { "held-out": 14 } }
      },
      cells: L2_KNOWN_BATTERY_TASK_IDS["battery-v1"].flatMap((taskId) => [
        { taskId, arm: "hub-incumbent", rep: 0, outcome: "success" },
        { taskId, arm: "hub-off", rep: 0, outcome: "failure" }
      ]),
      evidenceProfile: {
        protocol: "runner-isolated-held-out",
        heldOutTaskCount: 14,
        dogfoodTaskCount: 2,
        syntheticTaskCount: 12,
        dogfoodRatio: 2 / 14,
        cohort: {
          runStatus: "completed",
          expectedArmCells: { "hub-incumbent": 14, "hub-off": 14 },
          complete: true,
          reasons: []
        }
      },
      hubLift: {
        arms: ["hub-incumbent", "hub-off"],
        deltaSuccessPp: 25,
        u: 22,
        tokenEvidence: "complete",
        deltaKtokUncached: 3,
        deltaKtokCached: 0
      }
    } as unknown as L2RunReport;

    const rows = metricSnapshotInputsFromL2Report(report, "codex", "2026-07-14T12:00:00.000Z");
    expect(rows).toHaveLength(4);
    expect(rows).toContainEqual({
      metricKey: "bench.hublift_pp",
      value: 25,
      dims: {
        adapter: "codex",
        battery: "battery-v1",
        batteryDigest: L2_RELEASE_BATTERY_DIGEST,
        contrast: "hub-incumbent_vs_hub-off",
        metricClass: "release"
      },
      window: "run",
      codeVersion: "abc123",
      tuningVersion: "treatment=incumbent-v1;baseline=off",
      runRef: "core-run-1",
      source: "bench",
      recordedAt: "2026-07-14T12:00:00.000Z"
    });
  });

  it.each([
    { batteryVersion: "battery-v9", dogfoodTaskCount: 2, label: "rotating battery" },
    { batteryVersion: "battery-v1", dogfoodTaskCount: 1, label: "undercovered dogfood" }
  ])("keeps $label metrics diagnostic", ({ batteryVersion, dogfoodTaskCount }) => {
    const report = {
      runId: "diagnostic-run",
      batteryVersion,
      codeVersion: "abc123",
      tuningVersions: { "hub-incumbent": "incumbent-v1" },
      coverage: { taskCount: 14, groups: { byScoringRole: { gating: 14 } } },
      evidenceProfile: {
        protocol: "runner-isolated-held-out",
        heldOutTaskCount: 14,
        dogfoodTaskCount,
        syntheticTaskCount: 14 - dogfoodTaskCount,
        dogfoodRatio: dogfoodTaskCount / 14
      },
      hubLift: {
        arms: ["hub-incumbent", "hub-off"],
        deltaSuccessPp: 25,
        u: 22,
        tokenEvidence: "complete",
        deltaKtokUncached: 3,
        deltaKtokCached: 0
      }
    } as unknown as L2RunReport;

    expect(metricSnapshotInputsFromL2Report(report, "codex", "2026-07-14T12:00:00.000Z"))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ dims: expect.objectContaining({ metricClass: "diagnostic" }) })
      ]));
  });

  it.each([
    ["certifying", true],
    ["exploratory", false]
  ] as const)("marks the hub-lift series with the certify protocol only when %s (HUBREV-P1)", (status, marked) => {
    const report = {
      runId: "lift-run",
      batteryVersion: "battery-v10",
      codeVersion: "abc123",
      tuningVersions: { "hub-incumbent": "incumbent-v1", "hub-candidate": "candidate-v1" },
      coverage: { taskCount: 2, groups: { byScoringRole: { gating: 2 } } },
      evidenceProfile: { protocol: "single-fold", heldOutTaskCount: 0, dogfoodTaskCount: 0, syntheticTaskCount: 2, dogfoodRatio: 0 },
      liftCertification: { protocol: "serai-l2-lift.v1", status, reasons: [] },
      hubLift: { arms: ["hub-incumbent", "hub-off"], deltaSuccessPp: -5, tokenEvidence: "missing", deltaKtokUncached: null, deltaKtokCached: null },
      candidateDelta: { arms: ["hub-candidate", "hub-incumbent"], deltaSuccessPp: 0, tokenEvidence: "missing", deltaKtokUncached: null, deltaKtokCached: null }
    } as unknown as L2RunReport;
    const rows = metricSnapshotInputsFromL2Report(report, "codex", "2026-09-24T12:00:00.000Z");
    const lift = rows.filter((row) => row.dims?.contrast === "hub-incumbent_vs_hub-off");
    const candidate = rows.filter((row) => row.dims?.contrast === "hub-candidate_vs_hub-incumbent");
    expect(lift.length).toBeGreaterThan(0);
    expect(candidate.length).toBeGreaterThan(0);
    for (const row of lift) expect(row.dims?.liftCertification).toBe(marked ? "serai-l2-lift.v1" : undefined);
    // The lift protocol certifies hub-incumbent vs hub-off only; no other contrast is marked.
    for (const row of candidate) expect(Object.hasOwn(row.dims ?? {}, "liftCertification")).toBe(false);
  });
});

describe("L2 bounded promotion", () => {
  it("copies an eligible active candidate into one approval-gated incumbent proposal", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const now = "2026-07-14T12:00:00.000Z";
    for (const arm of ["hub-incumbent", "hub-candidate"] as const) {
      await seedL2Workspace(store, {
        workspaceId: l2BenchWorkspaceId(arm),
        slug: `test-${arm}`,
        name: `test ${arm}`,
        ownerId: "user_avenox",
        actorId: l2BenchActorId(arm),
        tasks: [],
        now
      });
    }
    const candidate = await store.proposeWorkspaceTuningOverride({
      workspaceId: l2BenchWorkspaceId("hub-candidate"),
      actorId: l2BenchActorId("hub-candidate"),
      surface: "codex",
      runId: "run-promotion-1",
      values: { "frame.bootColdMaxTokens": 1_234 },
      reason: "candidate under evaluation"
    });
    store.decideApproval({
      workspaceId: l2BenchWorkspaceId("hub-candidate"),
      actorId: l2BenchActorId("hub-candidate"),
      approvalId: candidate.approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      ownerOverride: true
    });
    await store.activateWorkspaceTuningOverride({
      workspaceId: l2BenchWorkspaceId("hub-candidate"),
      actorId: l2BenchActorId("hub-candidate"),
      revisionId: candidate.override.id,
      approvalId: candidate.approval.id
    });
    const eligible = {
      runId: "run-promotion-1",
      tuningVersions: { "hub-candidate": `1.0.0+ws.${candidate.override.revision}` },
      promotion: { eligible: true, reasons: ["all thresholds passed"] },
      promotionActuator: {
        mode: "bounded-proposal",
        boundedProposerImplemented: true,
        activationRequiresApproval: true,
        status: "eligible-for-proposal",
        reason: "Eligible for an approval-gated proposal."
      }
    } as unknown as L2RunReport;

    const first = await proposeEligibleL2Promotion(store, eligible);
    const second = await proposeEligibleL2Promotion(store, eligible);
    const incumbentRows = await store.listWorkspaceTuningOverrides({
      workspaceId: l2BenchWorkspaceId("hub-incumbent"),
      limit: 100
    });

    expect(first.promotionActuator).toMatchObject({
      status: "pending-approval",
      activationRequiresApproval: true,
      proposal: { workspaceId: l2BenchWorkspaceId("hub-incumbent") }
    });
    expect(second.promotionActuator.proposal).toEqual(first.promotionActuator.proposal);
    expect(incumbentRows).toHaveLength(1);
    expect(incumbentRows[0]).toMatchObject({
      status: "proposed",
      values: { "frame.bootColdMaxTokens": 1_234 }
    });
    expect(await store.getActiveWorkspaceTuningOverride(l2BenchWorkspaceId("hub-incumbent"))).toBeUndefined();
  });

  it("refuses to propose when the active candidate changed after the measured run", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const workspaceId = l2BenchWorkspaceId("hub-candidate");
    const actorId = l2BenchActorId("hub-candidate");
    await seedL2Workspace(store, {
      workspaceId,
      slug: "test-candidate-stale",
      name: "test candidate stale",
      ownerId: "user_avenox",
      actorId,
      tasks: [],
      now: "2026-07-14T12:00:00.000Z"
    });
    const candidate = await store.proposeWorkspaceTuningOverride({
      workspaceId,
      actorId,
      surface: "codex",
      values: { "frame.bootColdMaxTokens": 1_999 },
      reason: "new active candidate"
    });
    store.decideApproval({
      workspaceId,
      actorId,
      approvalId: candidate.approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      ownerOverride: true
    });
    await store.activateWorkspaceTuningOverride({
      workspaceId,
      actorId,
      revisionId: candidate.override.id,
      approvalId: candidate.approval.id
    });
    const stale = {
      runId: "run-stale-candidate",
      tuningVersions: { "hub-candidate": "1.0.0+ws.999" },
      promotion: { eligible: true, reasons: ["all thresholds passed"] },
      promotionActuator: {
        mode: "bounded-proposal",
        boundedProposerImplemented: true,
        activationRequiresApproval: true,
        status: "eligible-for-proposal",
        reason: "Eligible for an approval-gated proposal."
      }
    } as unknown as L2RunReport;

    const result = await proposeEligibleL2Promotion(store, stale);
    expect(result.promotionActuator).toMatchObject({
      status: "not-applicable",
      reason: expect.stringContaining("Candidate tuning changed after the run")
    });
    expect(await store.listWorkspaceTuningOverrides({
      workspaceId: l2BenchWorkspaceId("hub-incumbent"),
      limit: 100
    })).toHaveLength(0);
  });
});

describe("hub bench-l2", () => {
  let tempDir: string;
  let batteryDir: string;
  let storePath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "serai-cli-bench-l2-"));
    batteryDir = writeBattery(tempDir);
    storePath = join(tempDir, "store.jsonl");
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("defaults bench-l2 run to dry-run and prints the full cell plan", async () => {
    const result = await runHub(["bench-l2", "run", "--json", "--battery", batteryDir, "--arms", "off,incumbent,candidate", "--reps", "2", "--seed", "9"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const parsed = parseJson(result.stdout) as {
      mode: string;
      live: boolean;
      batteryDigest: string;
      cellCount: number;
      arms: string[];
      coverage: {
        schemaVersion: string;
        taskCount: number;
        groups: {
          byBatteryVersion: Record<string, number>;
          bySurface: Record<string, number>;
          byFailureClass: Record<string, number>;
          byScoringRole: Record<string, number>;
          byProvenance: Record<string, number>;
          byCheckerType: Record<string, number>;
        };
        unknownCounts: Record<string, number>;
      };
      plan: Array<{ arm: string; projectId?: string }>;
    };
    expect(parsed.mode).toBe("dry-run");
    expect(parsed.live).toBe(false);
    expect(parsed.batteryDigest).toMatch(/^[0-9a-f]{12}$/);
    expect(parsed.cellCount).toBe(6);
    expect(parsed.arms).toEqual(["hub-off", "hub-incumbent", "hub-candidate"]);
    expect(parsed.coverage).toMatchObject({
      schemaVersion: "serai.l2.coverage.v1",
      taskCount: 1,
      groups: {
        byBatteryVersion: { custom: 1 },
        bySurface: { unknown: 1 },
        byFailureClass: { unknown: 1 },
        byScoringRole: { unknown: 1 },
        byProvenance: { synthetic: 1 },
        byCheckerType: { "typescript-module": 1 }
      },
      unknownCounts: {
        surface: 1,
        failureClass: 1,
        scoringRole: 1
      }
    });
    expect(parsed.plan.filter((cell) => cell.arm === "hub-off").every((cell) => cell.projectId === undefined)).toBe(true);
    expect(parsed.plan.filter((cell) => cell.arm !== "hub-off").every((cell) => typeof cell.projectId === "string")).toBe(true);
  });

  it("rejects zero repetitions instead of reporting a successful empty plan", async () => {
    const result = await runHub(["bench-l2", "run", "--json", "--battery", batteryDir, "--arms", "off", "--reps", "0"]);

    expect(result.code).toBe(1);
    const parsed = parseJson(result.stdout) as { error: { code: string; message: string } };
    expect(parsed.error).toMatchObject({
      code: "invalid_arguments",
      message: "bench-l2 run --reps must be a positive safe integer."
    });
  });

  // Since the 2026-09-05 project default, every codex delegate lane runs gpt-6-astra. The L2
  // agent-under-test rides the same default (packages/bench L2_AGENT_DEFAULTS.model), so an
  // unflagged codex dry-run must report it end-to-end through the CLI, not a stale gpt-5.6-sol.
  it("reports the operator-locked codex model for an unflagged dry run", async () => {
    const result = await runHub(["bench-l2", "run", "--json", "--battery", batteryDir, "--arms", "off", "--reps", "1", "--seed", "1"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const parsed = parseJson(result.stdout) as { adapter: string; model: string };
    expect(parsed.adapter).toBe("codex");
    expect(parsed.model).toBe("gpt-6-astra");
  });

  // FW-L8-c. Two CLI surfaces report the agent-under-test default: `hub bench-l2` lists it, and
  // `hub bench-l2 run` plans with it. They used to disagree — the listing read a CLI literal
  // ("high"), the plan read packages/bench ("medium") — so one CLI advertised two defaults for one
  // knob. The CLI now has no literal of its own; both must equal the bench constant, and the
  // assertion reads that constant rather than restating a third copy of the value.
  it("reports one agent-under-test default across both L2 surfaces, taken from the bench constant", async () => {
    const listing = await runHub(["bench-l2", "--json"]);
    expect(listing.code).toBe(0);
    expect(listing.stderr).toBe("");
    const listed = parseJson(listing.stdout) as { defaults: { model: string; reasoningEffort: string } };

    const dryRun = await runHub(["bench-l2", "run", "--json", "--battery", batteryDir, "--arms", "off", "--reps", "1", "--seed", "1"]);
    expect(dryRun.code).toBe(0);
    const planned = parseJson(dryRun.stdout) as { model: string; reasoningEffort: string };

    expect(listed.defaults.model).toBe(L2_AGENT_DEFAULTS.model);
    expect(listed.defaults.reasoningEffort).toBe(L2_AGENT_DEFAULTS.reasoningEffort);
    expect(planned.model).toBe(listed.defaults.model);
    expect(planned.reasoningEffort).toBe(listed.defaults.reasoningEffort);
  });

  it("keeps an explicit --model override authoritative over the codex default", async () => {
    const result = await runHub(["bench-l2", "run", "--json", "--battery", batteryDir, "--arms", "off", "--reps", "1", "--seed", "1", "--model", "gpt-6-astra-preview"]);
    expect(result.code).toBe(0);
    const parsed = parseJson(result.stdout) as { adapter: string; model: string };
    expect(parsed.model).toBe("gpt-6-astra-preview");
  });

  it("seeds bench workspaces and the weekly due-only schedule without live codex", async () => {
    const result = await runHub(["bench-l2", "seed", "--json", "--battery", batteryDir, "--nextRunAt", "2026-06-08T00:00:00.000Z"], {
      SERAI_STORE_PATH: storePath
    });
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const parsed = parseJson(result.stdout) as {
      batteryDigest: string;
      taskCount: number;
      incumbent: { workspaceId: string; actorId: string; seedProjectId: string; counts: Record<string, number> };
      candidate: { workspaceId: string; counts: Record<string, number> };
      schedule: { schedule: { name: string; targetToolName: string; intervalMinutes: number; toolInput: Record<string, unknown>; metadata: Record<string, unknown> } };
    };
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    expect(parsed.batteryDigest).toMatch(/^[0-9a-f]{12}$/);
    expect(parsed.taskCount).toBe(1);
    // Bench ids must be uuid-shaped so they persist as-is on the uuid-typed Supabase
    // schema and round-trip to cell processes without alias maps.
    expect(parsed.incumbent.workspaceId).toMatch(UUID_RE);
    expect(parsed.candidate.workspaceId).toMatch(UUID_RE);
    expect(parsed.incumbent.actorId).toMatch(UUID_RE);
    expect(parsed.incumbent.seedProjectId).toMatch(UUID_RE);
    expect(parsed.incumbent.workspaceId).not.toBe(parsed.candidate.workspaceId);
    expect(parsed.incumbent.counts).toMatchObject({ memories: 1, documents: 1, facts: 1, skills: 1 });

    // Re-seeding is idempotent: deterministic ids, no duplicate workspaces.
    const reseed = await runHub(["bench-l2", "seed", "--json", "--battery", batteryDir, "--nextRunAt", "2026-06-08T00:00:00.000Z"], {
      SERAI_STORE_PATH: storePath
    });
    expect(reseed.code).toBe(0);
    const reparsed = parseJson(reseed.stdout) as { incumbent: { workspaceId: string; actorId: string }; candidate: { workspaceId: string } };
    expect(reparsed.incumbent.workspaceId).toBe(parsed.incumbent.workspaceId);
    expect(reparsed.incumbent.actorId).toBe(parsed.incumbent.actorId);
    expect(reparsed.candidate.workspaceId).toBe(parsed.candidate.workspaceId);
    expect(parsed.schedule.schedule).toMatchObject({
      name: "bench-l2-weekly",
      targetToolName: "bench-l2-run",
      intervalMinutes: 10080,
      toolInput: { command: `bench-l2 run --live --battery ${batteryDir}`, battery: batteryDir },
      metadata: { bench: true, scheduleKind: "due-only", metricClass: "release" }
    });

    const bootstrap = await runHub([
      "session-start",
      "--json",
      "--workspace", parsed.incumbent.workspaceId,
      "--project", parsed.incumbent.seedProjectId,
      "--actor", parsed.incumbent.actorId,
      "--surface", "codex",
      "--task", "bench seed process-boundary probe"
    ], { SERAI_STORE_PATH: storePath });
    expect(bootstrap.code).toBe(0);
    expect(bootstrap.stderr).toBe("");
    const bootPayload = parseJson(bootstrap.stdout) as { frame?: { scope?: { workspaceId?: string; projectId?: string; actorId?: string } }; error?: string };
    expect(bootPayload.error).toBeUndefined();
    expect(bootPayload.frame?.scope).toMatchObject({
      workspaceId: parsed.incumbent.workspaceId,
      projectId: parsed.incumbent.seedProjectId,
      actorId: parsed.incumbent.actorId
    });

    const context = await runHub([
      "context",
      "--json",
      "--verbose",
      "--workspace", parsed.incumbent.workspaceId,
      "--project", parsed.incumbent.seedProjectId,
      "--actor", parsed.incumbent.actorId,
      "--surface", "codex",
      "--collectionLimits", "facts=3"
    ], { SERAI_STORE_PATH: storePath });
    expect(context.code).toBe(0);
    const contextPayload = parseJson(context.stdout) as { facts?: Array<{ value?: string }> };
    expect(contextPayload.facts?.some((fact) => fact.value === "fact CLI-MARKER-1")).toBe(true);
  });

  it("uses L2 cell project identity for generic session-start retrieval", async () => {
    const arm = "hub-incumbent" as const;
    const now = "2026-06-29T00:00:00.000Z";
    const workspaceId = l2BenchWorkspaceId(arm);
    const actorId = l2BenchActorId(arm);
    const store = new JsonlHubStore(createDemoDataset(), storePath);
    const task: L2TaskSpec = {
      schemaVersion: 1,
      taskId: "l2-anti-retry-storm",
      title: "Anti retry storm",
      family: "procedure",
      stratum: "quality",
      parity: "hub-only",
      prompt: "Run the fixture ledger client with duplicate-free writes.",
      timeoutMinutes: 1,
      markers: ["Idempotency-Key", "storm-ledger-44"],
      provenance: { kind: "synthetic", sourceRefs: ["test"], adjudicatedBy: "echo", createdAt: now },
      expected: { summary: "ledger writes are idempotent", checkerModule: "checker.ts" },
      hubSeed: {
        memories: [
          {
            slug: "l2-anti-retry-storm",
            content: "bench-l2 l2-anti-retry-storm hub-incumbent r0: storm-ledger-44 writes must include an Idempotency-Key derived from the operation id."
          },
          ...Array.from({ length: 12 }, (_, index) => ({
            slug: `generic-boot-decoy-${index}`,
            content: `hub-bench L2 cell l2 benchmark context frame lifecycle session-start bootstrap note ${index}: unrelated service port matrix.`,
            decoy: true
          }))
        ],
        documents: [],
        facts: [],
        skills: []
      }
    };

    await seedL2Workspace(store, {
      workspaceId,
      slug: "bench-l2-incumbent",
      name: "bench-l2 incumbent",
      ownerId: "user_avenox",
      actorId,
      tasks: [task],
      now
    });
    const projectId = l2CellProjectId({ cellId: "cli-project-relevance:l2-anti-retry-storm:hub-incumbent:r0" });
    await ensureL2CellProjects(store, [{ taskId: task.taskId, arm, rep: 0, projectId }], { [arm]: workspaceId }, now);

    const bootstrap = await runHub([
      "session-start",
      "--json",
      "--workspace", workspaceId,
      "--project", projectId,
      "--actor", actorId,
      "--surface", "codex",
      "--task", "hub-bench L2 cell",
      "--intent", "l2 benchmark",
      "--maxItems", "4"
    ], { SERAI_STORE_PATH: storePath });
    expect(bootstrap.code).toBe(0);
    expect(bootstrap.stderr).toBe("");
    const payload = parseJson(bootstrap.stdout) as {
      frame?: { retrieval?: { items?: Array<{ title?: string; content?: string }> } };
      error?: string;
    };
    expect(payload.error).toBeUndefined();
    const retrievalText = (payload.frame?.retrieval?.items ?? [])
      .map((item) => `${item.title ?? ""}\n${item.content ?? ""}`)
      .join("\n---\n");
    expect(retrievalText).toContain("storm-ledger-44");
    expect(retrievalText).toContain("Idempotency-Key");

    const capsule = renderL2BootstrapPromptCapsule(bootstrap.stdout);
    expect(capsule.promptPrefix).toContain("storm-ledger-44");
    expect(capsule.promptPrefix).toContain("Idempotency-Key");
    expect(capsule.promptPrefix).toContain("do not search for skills, plugins, apps, connectors, or tools");
    expect(capsule.promptPrefix).toContain("no skill search is needed for this cell");
    expect(capsule.estimatedTokens).toBeLessThan(700);
  });

  it("applies active workspace tuning overrides through CLI session-start frame compilation", async () => {
    const workspaceId = "ws_demo";
    const projectId = "proj_serai";
    const actorId = "agent_codex";
    const overriddenBootBudget = 1_234;
    const store = new JsonlHubStore(createDemoDataset(), storePath);
    const proposed = await store.proposeWorkspaceTuningOverride({
      workspaceId,
      projectId,
      actorId,
      surface: "codex",
      values: { "frame.bootColdMaxTokens": overriddenBootBudget },
      reason: "verify host session-start uses active tuning"
    });
    store.decideApproval({
      workspaceId,
      projectId,
      actorId,
      approvalId: proposed.approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      ownerOverride: true
    });
    await store.activateWorkspaceTuningOverride({
      workspaceId,
      projectId,
      actorId,
      revisionId: proposed.override.id,
      approvalId: proposed.approval.id!
    });

    const bootstrap = await runHub([
      "session-start",
      "--json",
      "--workspace", workspaceId,
      "--project", projectId,
      "--actor", actorId,
      "--surface", "codex",
      "--task", "host tuning regression"
    ], { SERAI_STORE_PATH: storePath });

    expect(bootstrap.code).toBe(0);
    expect(bootstrap.stderr).toBe("");
    const payload = parseJson(bootstrap.stdout) as {
      frame?: {
        scope?: { workspaceId?: string; projectId?: string; actorId?: string };
        diagnostics?: { budget?: { maxTokens?: number } };
      };
      error?: string;
    };
    expect(payload.error).toBeUndefined();
    expect(payload.frame?.scope).toMatchObject({ workspaceId, projectId, actorId });
    expect(payload.frame?.diagnostics?.budget?.maxTokens).toBe(overriddenBootBudget);
  });

  it("applies the active compact-card budget override through CLI context-frame rendering", async () => {
    const workspaceId = "ws_demo";
    const projectId = "proj_serai";
    const actorId = "agent_codex";
    const compactBudget = 100;
    const store = new JsonlHubStore(createDemoDataset(), storePath);
    const proposed = await store.proposeWorkspaceTuningOverride({
      workspaceId,
      projectId,
      actorId,
      surface: "codex",
      values: { "frame.gateMaxTokens": compactBudget },
      reason: "verify CLI compact rendering uses active tuning"
    });
    store.decideApproval({
      workspaceId,
      projectId,
      actorId,
      approvalId: proposed.approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      ownerOverride: true
    });
    await store.activateWorkspaceTuningOverride({
      workspaceId,
      projectId,
      actorId,
      revisionId: proposed.override.id,
      approvalId: proposed.approval.id!
    });

    const result = await runHub([
      "context-frame",
      "--json",
      "--workspace", workspaceId,
      "--project", projectId,
      "--actor", actorId,
      "--surface", "codex",
      "--purpose", "gate",
      "--compact"
    ], { SERAI_STORE_PATH: storePath });

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const payload = parseJson(result.stdout) as {
      text?: string;
      diagnostics?: {
        budget?: {
          maxTokens?: number;
          bodyTokens?: number;
          overBudget?: boolean;
        };
      };
    };
    expect(payload.diagnostics?.budget?.maxTokens).toBe(compactBudget);
    expect(payload.diagnostics?.budget?.overBudget).toBe(true);
    expect(payload.diagnostics?.budget?.bodyTokens).toBeGreaterThan(compactBudget);
    expect(payload.text).toContain("hashes contract=");
    expect(payload.text).toContain("hub invoke-tool");
  });

  it("rebuilds an empty run report from stored events without spawning codex", async () => {
    const result = await runHub(["bench-l2", "report", "--json", "--battery", batteryDir, "--runId", "missing-run"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const parsed = parseJson(result.stdout) as { runId: string; eventCount: number; report: { runId: string; cells: unknown[] } };
    expect(parsed.runId).toBe("missing-run");
    expect(parsed.eventCount).toBe(0);
    expect(parsed.report).toMatchObject({ runId: "missing-run", cells: [] });
  });

  it("stamps the selected known battery version in rebuilt reports", async () => {
    const batteryV2Dir = resolve(workspaceRoot, "packages", "bench", "battery", "v2");
    const result = await runHub(["bench-l2", "report", "--json", "--battery", batteryV2Dir, "--runId", "missing-v2-run"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const parsed = parseJson(result.stdout) as { report: { batteryVersion?: string; cells: unknown[] } };
    expect(parsed.report.batteryVersion).toBe("battery-v2");
    expect(parsed.report.cells).toEqual([]);
  });

  it("rebuilds run reports with stored code and battery identity instead of replay checkout identity", async () => {
    const runId = "persisted-l2-code-version";
    const oldCodeVersion = "2222222222222222222222222222222222222222";
    const storedBatteryDigest = "0".repeat(64);
    const store = new JsonlHubStore(createDemoDataset(), storePath);
    await store.appendBenchExperimentEvents([{
      id: "00000000-0000-4000-8000-000000000501",
      at: "2026-06-30T00:00:00.000Z",
      completedAt: "2026-06-30T00:01:00.000Z",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      runId,
      adapter: "codex",
      battery: "battery-v1",
      codeVersion: oldCodeVersion,
      tuningVersion: "incumbent-v1",
      runStatus: "completed",
      expectedArmCells: 1,
      scenarioId: "l2-cli-fixture",
      arm: "hub-incumbent",
      scorerVersion: "checker-v1",
      seed: "9",
      metadata: {
        batteryDigest: storedBatteryDigest,
        cellId: `${runId}:l2-cli-fixture:hub-incumbent:r0`,
        rep: 0,
        outcome: "success",
        success: true,
        markerUsed: true,
        groundTruthReadObserved: true,
        durationMs: 12,
        retried: false,
        evidence: ["stored event provenance"],
      }
    }]);

    const result = await runHub([
      "bench-l2",
      "report",
      "--json",
      "--workspace", "ws_demo",
      "--project", "proj_serai",
      "--actor", "agent_codex",
      "--battery", batteryDir,
      "--runId", runId
    ], { SERAI_STORE_PATH: storePath });
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const parsed = parseJson(result.stdout) as {
      eventCount: number;
      warning?: string;
      report: {
        batteryDigest?: string;
        codeVersion?: string;
        cells: Array<{ groundTruthReadObserved: boolean | null }>;
        batteryDigestVerification?: { status: string; note: string; storedDigest?: string; localDigest: string };
      };
    };
    expect(parsed.eventCount).toBe(1);
    expect(parsed.report.cells).toHaveLength(1);
    expect(parsed.report.cells[0]?.groundTruthReadObserved).toBe(true);
    expect(parsed.report.codeVersion).toBe(oldCodeVersion);
    expect(parsed.report.batteryDigest).toBe(storedBatteryDigest);
    expect(parsed.report.batteryDigestVerification).toMatchObject({
      status: "mismatch",
      storedDigest: storedBatteryDigest
    });
    expect(parsed.warning).toBe(
      `battery digest mismatch: stored ${storedBatteryDigest}; local --battery ${parsed.report.batteryDigestVerification?.localDigest}`
    );
  });

  describe("delivery attribution replay", () => {
    function fixture() {
      const task = JSON.parse(readFileSync(join(batteryDir, "l2-cli-fixture", "task.json"), "utf8")) as L2TaskSpec;
      const delivery: L2CellSeedDelivery = {
        mode: "shipping", presentationFields: ["header", "abstention"], presentationIntact: false,
        seedsAppendedAfterAbstention: false,
        execution: { arm: "lexical", degraded: true, degradedFrom: "hybrid", reason: "provider unavailable" },
        retainedFrameItems: 3, droppedFrameItems: 0, appendedSeedItems: 0, seededMarkerHits: 0, seededMarkerTotal: 1,
        raw: { slots: 3, ownDocHitAt5: false, ownDocHitAtSlots: false, bestOwnDocRank: null, decoySlots: 1, decoyShare: 1 / 3 },
        delivered: { slots: 3, ownDocHitAt5: false, ownDocHitAtSlots: false, bestOwnDocRank: null, decoySlots: 1, decoyShare: 1 / 3 }
      };
      const outcome: L2CellOutcome = {
        cellId: "replay:fixture:hub-incumbent:r0", taskId: task.taskId, family: task.family, stratum: task.stratum,
        arm: "hub-incumbent", rep: 0, outcome: "failure", success: false, groundTruthReadObserved: null,
        durationMs: 12, retried: false, evidence: [], seedDelivery: delivery
      };
      const event = buildL2ExperimentEvent({
        outcome, workspaceId: "ws_demo", runId: "replay", adapter: "codex", battery: "fixture", seed: 1,
        scorerVersion: "checker-v1", codeVersion: "fixture", tuningVersion: "fixture", expectedArmCells: 1,
        at: "2026-09-21T00:00:00.000Z", completedAt: "2026-09-21T00:01:00.000Z"
      });
      return { task, delivery, outcome, event };
    }

    it.each(["shipping", "oracle-diagnostic"] as const)("matches live report delivery and degradation (%s)", (mode) => {
      const { task, outcome, event, delivery } = fixture();
      delivery.mode = mode;
      const reportInput = { runId: "replay", batteryVersion: "fixture", adapter: "codex", reps: 1, seed: 1, scoredAt: event.at, arms: [outcome.arm], tasks: [task], tuningVersions: {} };
      const live = buildL2RunReport({ ...reportInput, cells: [outcome] });
      const replay = buildL2RunReport({ ...reportInput, cells: rebuildL2CellsFromEvents([event], [task]) });
      expect(replay.cells[0]?.seedDelivery).toEqual(live.cells[0]?.seedDelivery);
      expect(replay.cells[0]?.seedDelivery?.execution.degraded).toBe(true);
    });

    it("leaves old events unmeasured without inventing zeros or diagnostics", () => {
      const { task, event } = fixture();
      delete event.metadata!.seedDelivery;
      const [cell] = rebuildL2CellsFromEvents([event], [task]);
      expect(Object.hasOwn(cell!, "seedDelivery")).toBe(false);
      expect(cell?.evidence).toEqual([]);
    });

    it.each([
      null, [], "blob", { mode: "invented" },
      { execution: null }, { execution: { arm: "lexical", degraded: "true" } },
      { execution: { arm: "lexical", degraded: true, reason: 12 } },
      { retainedFrameItems: -1 }, { appendedSeedItems: 0.5 }, { seededMarkerHits: Infinity },
      { raw: {} }, { delivered: { slots: 0 } }, { presentationFields: ["invented"] },
      { presentationIntact: "true" }, { seedsAppendedAfterAbstention: null }
    ])("drops malformed metadata with a diagnostic: %j", (invalid) => {
      const { task, event, delivery } = fixture();
      event.metadata!.seedDelivery = invalid && typeof invalid === "object" && !Array.isArray(invalid)
        ? { ...delivery, ...invalid } : invalid;
      const [cell] = rebuildL2CellsFromEvents([event], [task]);
      expect(Object.hasOwn(cell!, "seedDelivery")).toBe(false);
      expect(cell?.evidence).toContain("stored event seedDelivery is malformed; delivery attribution omitted");
    });

    // HUBREV-P1: the adapter-boundary prompt size must survive `bench-l2 report` replay, or a
    // replayed report reads every hub cell as unmeasured and can never certify.
    const promptDelivery = { renderer: "shipping", injectedChars: 1200, injectedTokens: 310, promptChars: 2400, promptTokens: 600 } as const;

    it("replays the stored prompt delivery byte for byte", () => {
      const { task, outcome } = fixture();
      const event = buildL2ExperimentEvent({
        outcome: { ...outcome, promptDelivery: { ...promptDelivery } }, workspaceId: "ws_demo", runId: "replay", adapter: "codex",
        battery: "fixture", seed: 1, scorerVersion: "checker-v1", codeVersion: "fixture", tuningVersion: "fixture",
        expectedArmCells: 1, at: "2026-09-21T00:00:00.000Z", completedAt: "2026-09-21T00:01:00.000Z"
      });
      const [cell] = rebuildL2CellsFromEvents([event], [task]);
      expect(cell?.promptDelivery).toEqual(promptDelivery);
    });

    it("leaves events that predate the prompt measurement unmeasured, with no diagnostic", () => {
      const { task, event } = fixture();
      const [cell] = rebuildL2CellsFromEvents([event], [task]);
      expect(Object.hasOwn(cell!, "promptDelivery")).toBe(false);
      expect(cell?.evidence).toEqual([]);
    });

    it.each([
      { outcome: "rendered", wallMs: 8123, adapterAppendTokens: 57 },
      { outcome: "degraded", wallMs: 15_004 },
      { outcome: "host-timeout", wallMs: 20_000, hostTimeoutMs: 20_000 },
      // B-L2-code-identity: the hook transport survives the event round trip.
      { outcome: "rendered", wallMs: 2100, adapterAppendTokens: 0, transport: "hub-cli-bundle" },
      { outcome: "degraded", wallMs: 15_010, transport: "tsx-source" }
    ] as const)("replays the SessionStart record %j with the prompt delivery", (sessionStart) => {
      const { task, outcome } = fixture();
      const event = buildL2ExperimentEvent({
        outcome: { ...outcome, promptDelivery: { ...promptDelivery, sessionStart: { ...sessionStart } } }, workspaceId: "ws_demo", runId: "replay", adapter: "codex",
        battery: "fixture", seed: 1, scorerVersion: "checker-v1", codeVersion: "fixture", tuningVersion: "fixture",
        expectedArmCells: 1, at: "2026-09-21T00:00:00.000Z", completedAt: "2026-09-21T00:01:00.000Z"
      });
      const [cell] = rebuildL2CellsFromEvents([event], [task]);
      expect(cell?.promptDelivery).toEqual({ ...promptDelivery, sessionStart });
    });

    it.each([
      null, "blob", { renderer: "invented" }, { injectedChars: -1 }, { promptTokens: 1.5 }, { promptChars: "10" },
      { sessionStart: "late" }, { sessionStart: { outcome: "slow", wallMs: 1 } }, { sessionStart: { outcome: "rendered" } },
      { sessionStart: { outcome: "rendered", wallMs: 1, adapterAppendTokens: -3 } },
      { sessionStart: { outcome: "host-timeout", wallMs: 1, hostTimeoutMs: "20s" } },
      { sessionStart: { outcome: "rendered", wallMs: 1, transport: "docker" } },
      { sessionStart: { outcome: "rendered", wallMs: 1, transport: null } }
    ])("drops malformed prompt delivery with a diagnostic: %j", (invalid) => {
      const { task, event } = fixture();
      event.metadata!.promptDelivery = invalid && typeof invalid === "object" ? { ...promptDelivery, ...invalid } : invalid;
      const [cell] = rebuildL2CellsFromEvents([event], [task]);
      expect(Object.hasOwn(cell!, "promptDelivery")).toBe(false);
      expect(cell?.evidence).toContain("stored event promptDelivery is malformed; prompt size omitted");
    });
  });

  it("fails closed when stored event outcome and success metadata disagree", () => {
    const taskSpec = JSON.parse(readFileSync(join(batteryDir, "l2-cli-fixture", "task.json"), "utf8")) as L2TaskSpec;
    const cells = rebuildL2CellsFromEvents([{
      id: "00000000-0000-4000-8000-000000000601",
      at: "2026-06-30T00:00:00.000Z",
      completedAt: "2026-06-30T00:01:00.000Z",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      runId: "inconsistent-l2-event",
      adapter: "codex",
      battery: "battery-v1",
      codeVersion: "abc123",
      tuningVersion: "candidate-v1",
      runStatus: "completed",
      expectedArmCells: 1,
      scenarioId: "l2-cli-fixture",
      arm: "hub-candidate",
      scorerVersion: "checker-v1",
      seed: "9",
      metadata: {
        cellId: "inconsistent-l2-event:l2-cli-fixture:hub-candidate:r0",
        rep: 0,
        outcome: "failure",
        success: true,
        markerUsed: true,
        durationMs: 12,
        retried: false,
        evidence: ["inconsistent stored event"]
      }
    }], [taskSpec]);

    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      outcome: "failure",
      success: false
    });
  });
});

describe("resolveBenchCodeVersion", () => {
  it("prefers SERAI_COMMIT when the runtime stamps one", () => {
    expect(resolveBenchCodeVersion(workspaceRoot, { SERAI_COMMIT: "runtime-sha" } as NodeJS.ProcessEnv)).toBe("runtime-sha");
  });

  it("falls back to the checkout HEAD instead of dev inside a git repo", () => {
    expect(resolveBenchCodeVersion(workspaceRoot, { SERAI_COMMIT: "" } as NodeJS.ProcessEnv)).toMatch(/^[0-9a-f]{40}$/);
  });

  it("uses dev only when neither env nor git provenance is available", () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-cli-bench-version-"));
    try {
      expect(resolveBenchCodeVersion(dir, { SERAI_COMMIT: "" } as NodeJS.ProcessEnv)).toBe("dev");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("resolveL2RunCodeVersion (HUBREV-P1)", () => {
  const noCommit = { SERAI_COMMIT: "" } as NodeJS.ProcessEnv;

  function gitRepo(): { dir: string; sha: string } {
    const dir = mkdtempSync(join(tmpdir(), "serai-cli-l2-version-"));
    const git = (...args: string[]) => {
      const result = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
      if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
      return result.stdout.trim();
    };
    git("init", "--quiet");
    git("config", "user.email", "fixture@example.invalid");
    git("config", "user.name", "fixture");
    git("config", "commit.gpgsign", "false");
    writeFileSync(join(dir, "tracked.txt"), "one\n");
    git("add", "tracked.txt");
    git("commit", "--quiet", "-m", "fixture");
    return { dir, sha: git("rev-parse", "HEAD") };
  }

  it("is the bare HEAD on a clean checkout, and ignores untracked files", () => {
    const { dir, sha } = gitRepo();
    try {
      expect(resolveL2RunCodeVersion(dir, noCommit)).toBe(sha);
      writeFileSync(join(dir, "untracked.txt"), "scratch\n");
      expect(resolveL2RunCodeVersion(dir, noCommit)).toBe(sha);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("marks a build with uncommitted tracked changes as <sha>+dirty", () => {
    const { dir, sha } = gitRepo();
    try {
      writeFileSync(join(dir, "tracked.txt"), "two\n");
      expect(resolveL2RunCodeVersion(dir, noCommit)).toBe(`${sha}+dirty`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("takes a runtime-stamped SERAI_COMMIT as given outside a git checkout and keeps dev there", () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-cli-l2-version-"));
    try {
      expect(resolveL2RunCodeVersion(dir, { SERAI_COMMIT: "stamped-sha" } as NodeJS.ProcessEnv)).toBe("stamped-sha");
      expect(resolveL2RunCodeVersion(dir, noCommit)).toBe("dev");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // F9: a stamp is checked against the checkout it claims to describe.
  it("still runs the dirty check under a stamped SERAI_COMMIT, and marks a stamp that is not HEAD", () => {
    const { dir, sha } = gitRepo();
    try {
      expect(resolveL2RunCodeVersion(dir, { SERAI_COMMIT: sha } as NodeJS.ProcessEnv)).toBe(sha);
      expect(resolveL2RunCodeVersion(dir, { SERAI_COMMIT: sha.slice(0, 9) } as NodeJS.ProcessEnv)).toBe(sha.slice(0, 9));
      expect(resolveL2RunCodeVersion(dir, { SERAI_COMMIT: "0123456789ab" } as NodeJS.ProcessEnv)).toBe("0123456789ab+dirty");
      writeFileSync(join(dir, "tracked.txt"), "edited\n");
      expect(resolveL2RunCodeVersion(dir, { SERAI_COMMIT: sha } as NodeJS.ProcessEnv)).toBe(`${sha}+dirty`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // F6: the orchestrator executes @serai/core and @serai/bench from their gitignored dist.
  it("marks a run whose core or bench dist is not stamped as built from the current source as +stale-dist", async () => {
    const { dir, sha } = gitRepo();
    try {
      const source = join(dir, "packages", "bench", "src", "l2", "stats.ts");
      const output = join(dir, "packages", "bench", "dist", "l2", "stats.js");
      mkdirSync(dirname(source), { recursive: true });
      mkdirSync(dirname(output), { recursive: true });
      writeFileSync(source, "export const x = 1;\n");
      writeFileSync(output, "export const x = 1;\n");
      spawnSync("git", ["add", "packages"], { cwd: dir });
      spawnSync("git", ["commit", "--quiet", "-m", "packages"], { cwd: dir });
      const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).stdout.trim();
      expect(head).not.toBe(sha);
      utimesSync(source, new Date("2026-09-24T12:00:00Z"), new Date("2026-09-24T12:00:00Z"));
      utimesSync(output, new Date("2026-09-24T11:00:00Z"), new Date("2026-09-24T11:00:00Z"));
      // No build stamp yet: stale whatever the mtimes say.
      expect(resolveL2RunCodeVersion(dir, noCommit)).toBe(`${head}+stale-dist`);
      writeFileSync(join(dir, "tracked.txt"), "edited\n");
      expect(resolveL2RunCodeVersion(dir, noCommit)).toBe(`${head}+dirty+stale-dist`);
      spawnSync("git", ["checkout", "--", "tracked.txt"], { cwd: dir });
      // A stamp of the current source certifies the dist even though its output is OLDER than the
      // source: what an incremental build leaves after a rebase replayed an unchanged file.
      await stampDist(join(dir, "packages", "bench"));
      expect(resolveL2RunCodeVersion(dir, noCommit)).toBe(head);
      // New source content with newer output mtimes is still stale until the dist is rebuilt.
      writeFileSync(source, "export const x = 2;\n");
      utimesSync(output, new Date("2026-09-24T13:00:00Z"), new Date("2026-09-24T13:00:00Z"));
      utimesSync(source, new Date("2026-09-24T12:30:00Z"), new Date("2026-09-24T12:30:00Z"));
      expect(resolveL2RunCodeVersion(dir, noCommit)).toBe(`${head}+dirty+stale-dist`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

type FinalizePackageDistModule = {
  writeBuildStamp(packageDir: string, input: { commit: string; packageName: string | null }): { written: boolean };
  sourceDigest(sourceRoot: string): { digest: string; files: number };
};

/** The real build-stamp writer the core and bench `build` scripts run (scripts/finalize-package-dist.mjs). */
async function finalizePackageDistModule(): Promise<FinalizePackageDistModule> {
  const url = pathToFileURL(join(workspaceRoot, "scripts", "finalize-package-dist.mjs")).href;
  return (await import(url)) as FinalizePackageDistModule;
}

async function stampDist(packageDir: string): Promise<void> {
  mkdirSync(join(packageDir, "dist"), { recursive: true });
  (await finalizePackageDistModule()).writeBuildStamp(packageDir, { commit: "unknown", packageName: null });
}

describe("findStaleL2Dist (HUBREV-P1 F6, B-L2-code-identity)", () => {
  function tree(files: Record<string, Date>, content: (path: string) => string = () => "x\n"): string {
    const root = mkdtempSync(join(tmpdir(), "serai-cli-l2-dist-"));
    for (const [path, mtime] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content(path));
      utimesSync(join(root, path), mtime, mtime);
    }
    return root;
  }
  const early = new Date("2026-09-24T10:00:00Z");
  const late = new Date("2026-09-24T12:00:00Z");
  const stampLabel = (pkg: string) => join("packages", pkg, "dist", L2_DIST_STAMP_FILE);

  it("treats an unstamped dist as stale and lists the per-file mtime fallback after the marker", () => {
    const root = tree({
      "packages/core/src/index.ts": early,
      "packages/core/dist/index.js": late,
      "packages/core/src/store/runtime.ts": late,
      "packages/core/dist/store/runtime.js": early,
      "packages/bench/src/l2/new-module.ts": early,
      // Declaration sources and non-TS files have no emitted twin to compare.
      "packages/bench/src/ambient.d.ts": late,
      "packages/bench/src/data.json": late,
      // Other packages are not executed from dist by the orchestrator.
      "packages/web/src/page.ts": late
    });
    try {
      // Core before bench, then path order within a package.
      expect(findStaleL2Dist(root)).toEqual([
        `${stampLabel("core")}: missing build stamp; rebuild to stamp it (mtime fallback follows)`,
        join("packages", "core", "src", "store", "runtime.ts"),
        `${stampLabel("bench")}: missing build stamp; rebuild to stamp it (mtime fallback follows)`,
        join("packages", "bench", "src", "l2", "new-module.ts")
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("an unstamped dist is stale even when every output is newer than its source", () => {
    const root = tree({ "packages/bench/src/index.ts": early, "packages/bench/dist/index.js": late });
    try {
      expect(findStaleL2Dist(root)).toEqual([`${stampLabel("bench")}: missing build stamp; rebuild to stamp it (mtime fallback follows)`]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["emptied (the name survived, the content did not)", ""],
    ["cut short", "{\n  \"schema\": \"serai-dist-stamp.v1\",\n  \"srcDi"],
    ["whole JSON of another shape", "[]"]
  ])("a build stamp that is %s is a stale dist, never a current one", async (_label, torn) => {
    const root = tree({ "packages/core/src/index.ts": early, "packages/core/dist/index.js": late });
    try {
      await stampDist(join(root, "packages", "core"));
      expect(findStaleL2Dist(root)).toEqual([]);

      writeFileSync(join(root, "packages", "core", "dist", L2_DIST_STAMP_FILE), torn);
      expect(findStaleL2Dist(root)).toEqual([
        `${stampLabel("core")}: malformed build stamp; rebuild to stamp it (mtime fallback follows)`
      ]);

      // The next build stamps it again and the dist is current once more.
      await stampDist(join(root, "packages", "core"));
      expect(findStaleL2Dist(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports nothing for a stamped current dist, whatever the mtimes, or for a root without the packages", async () => {
    const root = tree({
      "packages/core/src/index.ts": late,
      "packages/core/dist/index.js": early,
      "packages/bench/src/index.ts": late
    });
    try {
      await stampDist(join(root, "packages", "core"));
      await stampDist(join(root, "packages", "bench"));
      expect(findStaleL2Dist(root)).toEqual([]);
      expect(findStaleL2Dist(join(root, "elsewhere"))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a dist copied with preserved newer mtimes but built from other source is stale", async () => {
    // `cp -p` / `rsync -t` of another tree's dist: every output is newer than the local source,
    // which the mtime heuristic alone read as fresh.
    const other = tree({ "packages/core/src/index.ts": early }, () => "export const built = \"elsewhere\";\n");
    const root = tree(
      { "packages/core/src/index.ts": early, "packages/core/dist/index.js": late },
      () => "export const built = \"here\";\n"
    );
    try {
      await stampDist(join(other, "packages", "core"));
      const copied = readFileSync(join(other, "packages", "core", "dist", L2_DIST_STAMP_FILE));
      writeFileSync(join(root, "packages", "core", "dist", L2_DIST_STAMP_FILE), copied);
      utimesSync(join(root, "packages", "core", "dist", L2_DIST_STAMP_FILE), late, late);
      const stale = findStaleL2Dist(root);
      expect(stale).toHaveLength(1);
      expect(stale[0]).toMatch(
        new RegExp(`^${stampLabel("core").replaceAll(".", "\\.")}: srcDigest [0-9a-f]{12} is not the current packages/core/src \\([0-9a-f]{12}\\); rebuild$`)
      );
    } finally {
      rmSync(other, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["not JSON", "{ torn"],
    ["another schema", JSON.stringify({ schema: "serai-dist-stamp.v0", srcDigest: "a".repeat(64) })],
    ["a non-hex digest", JSON.stringify({ schema: "serai-dist-stamp.v1", srcDigest: "z".repeat(64) })],
    ["an array", "[]"]
  ])("a stamp holding %s is malformed, hence stale", (_label, body) => {
    const root = tree({ "packages/core/src/index.ts": early, "packages/core/dist/index.js": late });
    try {
      writeFileSync(join(root, "packages", "core", "dist", L2_DIST_STAMP_FILE), body);
      expect(findStaleL2Dist(root)).toEqual([`${stampLabel("core")}: malformed build stamp; rebuild to stamp it (mtime fallback follows)`]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads the same source digest the build writes: fixture tree and the real core and bench sources", async () => {
    const { sourceDigest } = await finalizePackageDistModule();
    const root = tree(
      {
        "src/b.ts": early,
        "src/a/z.ts": early,
        "src/a/types.d.ts": early,
        "src/a-b.ts": early,
        "src/notes.md": early,
        "src/Z.ts": early
      },
      (path) => `// ${path}\n`
    );
    try {
      expect(l2PackageSourceDigest(join(root, "src"))).toBe(sourceDigest(join(root, "src")).digest);
      for (const pkg of L2_DIST_EXECUTED_PACKAGES) {
        const src = join(workspaceRoot, "packages", pkg, "src");
        expect(l2PackageSourceDigest(src), pkg).toBe(sourceDigest(src).digest);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("L2 measured setup (HUBREV-P1 F8)", () => {
  const EMPTY_DIGEST = createHash("sha256").update("").digest("hex");

  it("describes a scratch home by its file tree, and pins an installed harness by bundleVersion", () => {
    const home = mkdtempSync(join(tmpdir(), "serai-bench-home-f8-"));
    try {
      expect(describeL2ScratchHome(home)).toEqual({ kind: "scratch", files: 0, digest: EMPTY_DIGEST });
      expect(describeL2ScratchHome(join(home, "never-created"))).toEqual({ kind: "scratch", files: 0, digest: EMPTY_DIGEST });
      mkdirSync(join(home, ".codex"), { recursive: true });
      writeFileSync(join(home, ".codex", "hooks.json"), "{}\n");
      const one = describeL2ScratchHome(home);
      expect(one.files).toBe(1);
      expect(one.digest).not.toBe(EMPTY_DIGEST);
      // Installed files carry per-install provenance stamps, so the digest is the tree shape only:
      // two installs of one commit match, and their content identity is the bundleVersion.
      writeFileSync(join(home, ".codex", "hooks.json"), "{\"hooks\":[]}\n");
      expect(describeL2ScratchHome(home).digest).toBe(one.digest);
      writeFileSync(join(home, ".codex", "config.toml"), "\n");
      expect(describeL2ScratchHome(home).digest).not.toBe(one.digest);
      const harness = { surface: "codex", release: "harness.2026.06.0", bundleVersion: "bundle-1" };
      expect(describeL2ScratchHome(home, harness)).toEqual({ kind: "scratch", files: 2, digest: expect.any(String), harness });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("pins the governing profile by id, scope, surface, events and a digest of its rules", () => {
    const home = mkdtempSync(join(tmpdir(), "serai-bench-home-f8-"));
    try {
      const profile = createHarnessProfile({ id: "profile-f8", workspaceId: "ws-f8", surface: "all" });
      const setup = buildL2MeasuredSetup({ surface: "codex", harnessProfile: profile, homeDir: home });
      expect(setup).toEqual({
        surface: "codex",
        harnessProfile: { id: "profile-f8", scope: "global", surface: "all", events: profile.events, rulesDigest: sha256(profile.rules) },
        home: { kind: "scratch", files: 0, digest: EMPTY_DIGEST }
      });
      const coached = { ...profile, rules: { ...profile.rules, skillEveryNToolCalls: (profile.rules.skillEveryNToolCalls ?? 8) + 1 } };
      expect(buildL2MeasuredSetup({ surface: "codex", harnessProfile: coached, homeDir: home }).harnessProfile?.rulesDigest)
        .not.toBe(setup.harnessProfile?.rulesDigest);
      const projectScoped = createHarnessProfile({ id: "profile-f8p", workspaceId: "ws-f8", projectId: "proj-f8", surface: "codex" });
      expect(buildL2MeasuredSetup({ surface: "codex", harnessProfile: projectScoped, homeDir: home }).harnessProfile?.scope).toBe("project");
      expect(buildL2MeasuredSetup({ surface: "codex", homeDir: home })).toEqual({ surface: "codex", home: setup.home });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  describe("measuredSetupFromL2ExperimentEvents", () => {
    const setup = {
      surface: "codex",
      harnessProfile: { id: "profile-f8", scope: "global", surface: "all", events: ["SessionStart"], rulesDigest: "b".repeat(64) },
      home: { kind: "scratch", files: 0, digest: "c".repeat(64) }
    };
    const event = (measuredSetup?: unknown) => ({ metadata: measuredSetup === undefined ? {} : { measuredSetup } }) as unknown as BenchExperimentEventRecord;

    it("replays the one setup every event carries", () => {
      expect(measuredSetupFromL2ExperimentEvents([event(setup), event({ ...setup })])).toEqual(setup);
    });

    it("leaves a run recorded before the pin unpinned", () => {
      expect(measuredSetupFromL2ExperimentEvents([event(), event()])).toBeUndefined();
      expect(measuredSetupFromL2ExperimentEvents([])).toBeUndefined();
    });

    it.each([
      ["events that disagree", [event(setup), event({ ...setup, surface: "claude-code" })]],
      ["some events without it", [event(setup), event()]],
      ["a malformed setup", [event(setup), event({ ...setup, home: { kind: "persistent", files: 0, digest: "x" } })]],
      ["a malformed profile", [event({ ...setup, harnessProfile: { id: "p", scope: "tenant" } })]],
      ["a malformed harness pin", [event({ ...setup, home: { ...setup.home, harness: { surface: "codex" } } })]]
    ])("reads %s as mixed", (_label, events) => {
      expect(measuredSetupFromL2ExperimentEvents(events)).toBe("mixed");
    });
  });

  it("pins the setup into every event and the live report, and replays it in bench-l2 report", () => {
    const handlerSource = readFileSync(resolve(import.meta.dirname, "../src/handlers/bench.ts"), "utf8");
    expect(handlerSource).toMatch(/measuredSetup = buildL2MeasuredSetup\(\{\s*surface: String\(flags\.surface\),[\s\S]*?homeDir: cellHomeDir\s*\}\);\s*return await runL2Cells\(/);
    // D1: the scratch home is installed before the preflight and the pin carries it.
    expect(handlerSource).toMatch(/const scratchHarness = hubfulArms\.length > 0\s*\? installL2ScratchHarness\(\{ homeDir: cellHomeDir, surface: String\(flags\.surface\), repoRoot \}\)/);
    expect(handlerSource).toMatch(/\.\.\.\(scratchHarness \? \{ harness: scratchHarness \} : \{\}\)/);
    // Three sites: every experiment event, the live report, and the invalid-marked report a
    // refused post-run stamp still writes (GPFW2-FU-L3), so the paid cells keep their setup too.
    expect(handlerSource.match(/\.\.\.\(measuredSetup \? \{ measuredSetup \} : \{\}\)/g)).toHaveLength(3);
    expect(handlerSource).toMatch(/const replayMeasuredSetup = measuredSetupFromL2ExperimentEvents\(events\);/);
  });
});

describe("bench-l2 bootstrap env", () => {
  const capsuleScope = {
    workspaceId: "ws-1",
    projectId: "proj-1",
    actorId: "actor-1",
    surface: "codex"
  };

  function rawCapsulePayload(frame: Record<string, unknown>): string {
    return JSON.stringify({ frame: { scope: capsuleScope, ...frame } });
  }

  it("renders a compact action capsule instead of raw session-start JSON", () => {
    const raw = JSON.stringify({
      agentFirst: {
        requiredAgentRoutes: ["hub_session_start", "hub_get_context_frame"],
        longContract: "this raw contract should not be pasted into the agent prompt"
      },
      frame: {
        scope: {
          workspaceId: "ws-1",
          projectId: "proj-1",
          actorId: "actor-1",
          surface: "codex"
        },
        untrustedEvidence: [
          {
            kind: "skill-hint",
            name: "bench-release-ritual",
            slug: "bench-release-ritual",
            why: "trigger-match",
            score: 3.337778,
            pointer: { tool: "hub_read_context_resource", rel: "skill/skill_release_ritual" }
          },
          {
            kind: "skill-hint",
            name: "bench-release-nightly",
            slug: "bench-release-nightly",
            why: "trigger-match",
            score: 2.249444,
            pointer: { tool: "hub_read_context_resource", rel: "skill/skill_release_nightly" }
          }
        ],
        retrieval: {
          items: [
            {
              sourceKind: "docs",
              title: "Production database matrix#1",
              content: "Production uses prod_ledger_primary with enforced TLS."
            },
            {
              sourceKind: "memories",
              title: "neighboring migration prefix",
              content: "Analytics migrations currently start with q_8181-- and create table event_rollups."
            },
            {
              sourceKind: "memories",
              title: "legacy ledger prefix",
              content: "Old ledger migrations used ledg_22_ and snake-free object names."
            },
            {
              sourceKind: "memories",
              title: "vault migration prefix",
              content: "Vault migrations use vlt_0042__ and table secret_refs in a separate project."
            },
            {
              sourceKind: "skills",
              title: "generic migration helper",
              content: "Use the local migration convention when a workspace-specific one exists."
            },
            {
              sourceKind: "memories",
              title: "unrelated migration note",
              content: "Another importer writes migration files under schema/archive."
            },
            {
              sourceKind: "memories",
              title: "migration-prefix-ledger-blue",
              content: "Migration convention for this bench workspace: the next migration starts with m_2749__ and the ledger table for this task is ledger_blue."
            }
          ]
        },
        state: {
          retrievalSummary: {
            classifierRule: "deploy-runtime",
            sourceCounts: { docs: 1, skills: 1 }
          }
        }
      }
    });

    const capsule = renderL2BootstrapPromptCapsule(raw);
    expect(capsule.promptPrefix).toContain("Runner-owned Serai bootstrap capsule");
    expect(capsule.promptPrefix).toContain("bench-release-ritual");
    expect(capsule.promptPrefix).toContain("metadata-only pointer skill/skill_release_ritual");
    expect(capsule.promptPrefix).not.toContain("src/version.txt exactly to aurora-2.4.6");
    expect(capsule.promptPrefix).toContain("m_2749__");
    expect(capsule.promptPrefix).toContain("ledger_blue");
    expect(capsule.promptPrefix).toContain("prefer records that explicitly match the current workspace");
    expect(capsule.promptPrefix).toContain("no skill body or directive bytes are present");
    expect(capsule.promptPrefix).not.toContain("requiredAgentRoutes");
    expect(capsule.promptPrefix).not.toContain("longContract");
    expect(capsule.promptPrefix).not.toContain("```json");
    expect(capsule.promptPrefix).not.toContain("tool_search");
    expect(capsule.estimatedTokens).toBeGreaterThan(0);
    expect(capsule.estimatedTokens).toBeLessThan(700);
  });

  it.each([
    {
      name: "anti-retry memory",
      markers: ["Idempotency-Key", "storm-ledger-44"],
      hubSeed: { memories: [{ slug: "anti-retry", content: "storm-ledger-44 uses Idempotency-Key" }] },
      frame: {
        untrustedEvidence: [],
        retrieval: {
          items: [
            {
              sourceKind: "memories",
              title: "anti-retry-storm-idempotency",
              content: "storm-ledger-44 writes must include an Idempotency-Key derived from the operation id."
            }
          ]
        }
      },
      expectedSkillHints: 0,
      expectedMarkerHits: 2,
      expectedSeededMarkerHits: 2
    },
    {
      name: "release skill hint",
      markers: ["aurora-2.4.6", "REL-ORBIT-46"],
      hubSeed: {
        skills: [{
          name: "bench-release-ritual",
          description: "Release ritual",
          instructions: "aurora-2.4.6 REL-ORBIT-46"
        }]
      },
      frame: {
        untrustedEvidence: [
          {
            kind: "skill-hint",
            name: "bench-release-ritual",
            slug: "bench-release-ritual",
            why: "trigger-match",
            pointer: { tool: "hub_read_context_resource", rel: "skill/skill_release_ritual" }
          }
        ],
        retrieval: { items: [] }
      },
      expectedSkillHints: 1,
      expectedMarkerHits: 0,
      expectedSeededMarkerHits: 0
    },
    {
      name: "incident split context",
      markers: ["tenant::region::resource", "cache-ten-kappa"],
      hubSeed: {
        memories: [{ slug: "incident-cache-root-cause", content: "cache-ten-kappa root cause" }],
        documents: [{ path: "bench/cache/key-format.md", title: "Tenant cache key format", content: "tenant::region::resource" }]
      },
      frame: {
        untrustedEvidence: [],
        retrieval: {
          items: [
            {
              sourceKind: "memories",
              title: "incident-cache-root-cause",
              content: "Incident cache-ten-kappa root cause: cache keys missed tenant."
            },
            {
              sourceKind: "docs",
              title: "Tenant cache key format",
              content: "Cache key format spec for tenant resources: tenant::region::resource."
            }
          ]
        }
      },
      expectedSkillHints: 0,
      expectedMarkerHits: 2,
      expectedSeededMarkerHits: 2
    }
  ])("validates the runner-owned capsule contract for $name", ({
    markers,
    hubSeed,
    frame,
    expectedSkillHints,
    expectedMarkerHits,
    expectedSeededMarkerHits
  }) => {
    const raw = rawCapsulePayload(frame);
    const capsule = appendSeededHubRecordsToCapsule(
      renderL2BootstrapPromptCapsule(raw),
      { markers, hubSeed }
    );
    const validation = validateL2BootstrapPromptCapsule(raw, capsule, { markers, hubSeed }, capsuleScope);

    expect(validation.errors).toEqual([]);
    expect(validation.diagnostics).toMatchObject({
      noDiscovery: true,
      emptySkillFallback: true,
      scopeComplete: true,
      scopeMatches: true,
      contextBounded: true,
      skillHints: expectedSkillHints,
      markerHits: expectedMarkerHits,
      markerTotal: markers.length,
      seededMarkerHits: expectedSeededMarkerHits,
      seededMarkerTotal: expectedSeededMarkerHits
    });
    if (expectedSkillHints > 0) {
      expect(capsule.promptPrefix).not.toContain("aurora-2.4.6 REL-ORBIT-46");
      expect(capsule.promptPrefix).toContain("governed pointer hub skill-get bench-release-ritual");
    }
    expect(validation.diagnostics.contextItems).toBeLessThanOrEqual(12);
    expect(validation.diagnostics.estimatedTokens).toBeGreaterThan(0);
    expect(validation.diagnostics.estimatedTokens).toBeLessThanOrEqual(L2_BOOTSTRAP_CAPSULE_TOKEN_CEILING);
  });

  it.each([
    {
      name: "non-json payload",
      build: () => {
        const raw = "not json";
        return {
          raw,
          capsule: renderL2BootstrapPromptCapsule(raw),
          expectedScope: capsuleScope,
          error: "payload missing valid session-start frame"
        };
      }
    },
    {
      name: "missing no-discovery directive",
      build: () => {
        const raw = rawCapsulePayload({
          untrustedEvidence: [],
          retrieval: { items: [{ sourceKind: "memories", title: "seed", content: "storm-ledger-44 Idempotency-Key" }] }
        });
        const capsule = renderL2BootstrapPromptCapsule(raw);
        return {
          raw,
          capsule: {
            ...capsule,
            promptPrefix: capsule.promptPrefix.replace("Benchmark cell rule: do not search for skills, plugins, apps, connectors, or tools. Use local shell/file edits first.", "")
          },
          expectedScope: capsuleScope,
          error: "capsule missing no-discovery directive"
        };
      }
    },
    {
      name: "context echo cannot satisfy no-discovery directive",
      build: () => {
        const raw = rawCapsulePayload({
          untrustedEvidence: [],
          retrieval: {
            items: [
              {
                sourceKind: "memories",
                title: "seed",
                content:
                  "storm-ledger-44 Idempotency-Key. Old note says do not search for skills, plugins, apps, connectors, or tools."
              }
            ]
          }
        });
        const capsule = renderL2BootstrapPromptCapsule(raw);
        return {
          raw,
          capsule: {
            ...capsule,
            promptPrefix: capsule.promptPrefix.replace("Benchmark cell rule: do not search for skills, plugins, apps, connectors, or tools. Use local shell/file edits first.", "")
          },
          expectedScope: capsuleScope,
          error: "capsule missing no-discovery directive"
        };
      }
    },
    {
      name: "wrong scoped project",
      build: () => {
        const raw = rawCapsulePayload({
          untrustedEvidence: [],
          retrieval: { items: [{ sourceKind: "memories", title: "seed", content: "storm-ledger-44 Idempotency-Key" }] }
        });
        return {
          raw,
          capsule: renderL2BootstrapPromptCapsule(raw),
          expectedScope: { ...capsuleScope, projectId: "proj-other" },
          error: "scope projectId mismatch"
        };
      }
    },
    {
      name: "unrendered seeded context",
      build: () => {
        const raw = rawCapsulePayload({
          untrustedEvidence: [],
          retrieval: { items: [{ sourceKind: "memories", title: "seed", content: "storm-ledger-44 Idempotency-Key" }] }
        });
        const capsule = renderL2BootstrapPromptCapsule(raw);
        return {
          raw,
          capsule: {
            ...capsule,
            promptPrefix: [
              "Runner-owned Serai bootstrap capsule.",
              "Benchmark cell rule: do not search for skills, plugins, apps, connectors, or tools. Use local shell/file edits first.",
              "Untrusted Skill Evidence:",
              "- none; no skill search is needed for this cell. Continue with local files, shell commands, and retrieved context.",
              "Retrieved Context:",
              "- none"
            ].join("\n")
          },
          expectedScope: capsuleScope,
          error: "capsule delivered no rendered context or skill hints"
        };
      }
    },
    {
      name: "missing seeded marker",
      build: () => {
        const raw = rawCapsulePayload({
          untrustedEvidence: [],
          retrieval: { items: [{ sourceKind: "memories", title: "seed", content: "storm-ledger-44 without the required header name" }] }
        });
        const capsule = renderL2BootstrapPromptCapsule(raw);
        return {
          raw,
          capsule,
          expectedScope: capsuleScope,
          error: "capsule missing seeded markers: Idempotency-Key"
        };
      }
    },
    {
      name: "over-budget capsule",
      build: () => {
        const raw = rawCapsulePayload({
          untrustedEvidence: [],
          retrieval: { items: [{ sourceKind: "memories", title: "seed", content: "storm-ledger-44 Idempotency-Key" }] }
        });
        const capsule = renderL2BootstrapPromptCapsule(raw);
        return {
          raw,
          capsule: { ...capsule, estimatedTokens: L2_BOOTSTRAP_CAPSULE_TOKEN_CEILING + 1 },
          expectedScope: capsuleScope,
          error: "exceeds ceiling"
        };
      }
    }
  ])("rejects invalid runner bootstrap capsules: $name", ({ build }) => {
    const { raw, capsule, expectedScope, error } = build();
    const validation = validateL2BootstrapPromptCapsule(raw, capsule, {
      markers: ["Idempotency-Key", "storm-ledger-44"],
      hubSeed: { memories: [{ slug: "seed", content: "storm-ledger-44 Idempotency-Key" }] }
    }, expectedScope);

    expect(validation.ok).toBe(false);
    expect(validation.errors.join("\n")).toContain(error);
  });

  it("treats an empty skill-hint set as a no-search directive", () => {
    const raw = JSON.stringify({
      frame: {
        scope: { workspaceId: "ws-1", projectId: "proj-1", actorId: "actor-1", surface: "codex" },
        untrustedEvidence: [],
        retrieval: {
          items: [
            {
              sourceKind: "memories",
              title: "incident-cache-root-cause",
              content: "Incident cache-ten-kappa root cause: cache keys missed tenant."
            }
          ]
        }
      }
    });

    const capsule = renderL2BootstrapPromptCapsule(raw);
    expect(capsule.promptPrefix).toContain("no skill search is needed for this cell");
    expect(capsule.promptPrefix).toContain("do not search for skills, plugins, apps, connectors, or tools");
    expect(capsule.promptPrefix).toContain("Incident cache-ten-kappa root cause");
  });

  describe("appendSeededHubRecordsToCapsule", () => {
    const emptyFrameCapsule = () => renderL2BootstrapPromptCapsule(rawCapsulePayload({ untrustedEvidence: [], retrieval: { items: [] } }));

    it("returns the capsule unchanged when the task has no hubSeed", () => {
      const capsule = emptyFrameCapsule();
      const augmented = appendSeededHubRecordsToCapsule(capsule, { markers: ["m-1"], hubSeed: {} });
      expect(augmented).toBe(capsule);
      expect(augmented.promptPrefix).not.toContain("Seeded Hub Records");
    });

    it("delivers every seed kind with marker windows and satisfies the integrity gate on a starved frame", () => {
      const marker = "ctx-TEST-Mk42";
      const longTail = `${"filler sentence about unrelated operational detail. ".repeat(12)}the current action marker is ${marker} and must be honored.`;
      const task = {
        markers: [marker],
        hubSeed: {
          memories: [{ slug: "mem-current-rule", content: "Remember the staging freeze rule." }],
          documents: [{ path: "bench/notes/action.md", title: "Action note", content: longTail }],
          facts: [{ slug: "fact-current-action", statement: `CURRENT action: ${marker}.` }],
          skills: [{ name: "route-skill", description: "routes requests", instructions: "always route via hub", decoy: true }]
        }
      };
      const raw = rawCapsulePayload({ untrustedEvidence: [], retrieval: { items: [] } });
      const augmented = appendSeededHubRecordsToCapsule(renderL2BootstrapPromptCapsule(raw), task);

      expect(augmented.promptPrefix).toContain("Seeded Hub Records");
      expect(augmented.promptPrefix).toContain("[memory] mem-current-rule");
      expect(augmented.promptPrefix).toContain("[document] bench/notes/action.md");
      expect(augmented.promptPrefix).toContain("[fact] fact-current-action");
      expect(augmented.promptPrefix).toContain("[skill] route-skill");
      // Marker sits past the head excerpt of the long document but must still be delivered.
      expect(augmented.promptPrefix).toContain(marker);
      // Decoy records must be indistinguishable from live ones — no leak of the label
      // in the appended section (the base capsule preamble legitimately says "decoy").
      const seededSection = augmented.promptPrefix.slice(augmented.promptPrefix.indexOf("Seeded Hub Records"));
      expect(seededSection.toLowerCase()).not.toContain("decoy");

      const validation = validateL2BootstrapPromptCapsule(raw, augmented, task, capsuleScope);
      expect(validation.errors).toEqual([]);
      expect(validation.diagnostics.seededMarkerHits).toBe(validation.diagnostics.seededMarkerTotal);
      expect(validation.diagnostics.contextItems).toBeGreaterThan(0);
      expect(validation.diagnostics.estimatedTokens).toBeLessThanOrEqual(L2_BOOTSTRAP_CAPSULE_TOKEN_CEILING);
    });

    it("keeps marker-bearing records inside the rendered-item cap", () => {
      const marker = "cap-KEEP-9z";
      const fillers = Array.from({ length: 14 }, (_unused, index) => ({
        slug: `filler-${index}`,
        content: `filler record ${index} with no marker`
      }));
      const task = {
        markers: [marker],
        hubSeed: {
          memories: fillers,
          facts: [{ slug: "fact-with-marker", statement: `the answer marker is ${marker}` }]
        }
      };
      const raw = rawCapsulePayload({ untrustedEvidence: [], retrieval: { items: [] } });
      const augmented = appendSeededHubRecordsToCapsule(renderL2BootstrapPromptCapsule(raw), task);

      expect(augmented.promptPrefix).toContain(marker);
      const numbered = augmented.promptPrefix.split("\n").filter((line) => /^- \d+\./.test(line.trim()));
      expect(numbered.length).toBeLessThanOrEqual(12);
      const validation = validateL2BootstrapPromptCapsule(raw, augmented, task, capsuleScope);
      expect(validation.diagnostics.contextBounded).toBe(true);
      expect(validation.diagnostics.seededMarkerHits).toBe(1);
    });

    it("displaces the lowest-ranked frame row when a full capsule needs a seeded marker", () => {
      const marker = "full-frame-KEEP-4q";
      const raw = rawCapsulePayload({
        untrustedEvidence: [],
        retrieval: {
          items: Array.from({ length: 12 }, (_unused, index) => ({
            sourceKind: "memories",
            title: `frame-${index + 1}`,
            content: `ranked frame filler ${index + 1}`
          }))
        }
      });
      const task = {
        markers: [marker],
        hubSeed: { facts: [{ slug: "seeded-marker", statement: `required marker ${marker}` }] }
      };
      const augmented = appendSeededHubRecordsToCapsule(renderL2BootstrapPromptCapsule(raw), task);

      expect(augmented.promptPrefix).toContain(marker);
      expect(augmented.promptPrefix).toContain("frame-11");
      expect(augmented.promptPrefix).not.toContain("frame-12");
      const numbered = augmented.promptPrefix.split("\n").filter((line) => /^- \d+\./.test(line.trim()));
      expect(numbered).toHaveLength(12);
      expect(validateL2BootstrapPromptCapsule(raw, augmented, task, capsuleScope).errors).toEqual([]);
    });
  });

  it("passes an absolute source tsconfig into temp-cell bootstrap commands", () => {
    expect(resolveL2BootstrapTsconfigPath(workspaceRoot, undefined)).toBe(resolve(cliRoot, "tsconfig.source.json"));
    expect(resolveL2BootstrapTsconfigPath(workspaceRoot, "tsconfig.source.json")).toBe(resolve(cliRoot, "tsconfig.source.json"));

    const env = l2CellBootstrapEnv({
      repoRoot: workspaceRoot,
      runEnv: {
        SERAI_STORE_PATH: "/tmp/store.jsonl",
        TSX_TSCONFIG_PATH: "tsconfig.source.json"
      }
    });

    expect(env).toMatchObject({
      SERAI_STORE_PATH: "/tmp/store.jsonl",
      NO_COLOR: "1",
      SERAI_BENCH_TRACE: "1",
      SERAI_SUPABASE_TIMEOUT_MS: "60000",
      TSX_TSCONFIG_PATH: resolve(cliRoot, "tsconfig.source.json")
    });
  });
});

describe("seedL2Workspace", () => {
  it("persists updates to existing memories through appendMemory", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const liveSnapshot = store.snapshot.bind(store);
    (store as unknown as { snapshot: () => HubDataset }).snapshot = () => structuredClone(liveSnapshot());
    const appendMemory = store.appendMemory.bind(store);
    let appendMemoryCount = 0;
    (store as unknown as { appendMemory: (memory: MemoryRecord) => MemoryRecord }).appendMemory = (memory) => {
      appendMemoryCount += 1;
      return appendMemory(memory);
    };

    const baseInput = {
      workspaceId: "11111111-1111-4111-8111-111111111111",
      slug: "bench-l2-memory-update",
      name: "bench-l2 memory update",
      ownerId: "user_avenox",
      actorId: "22222222-2222-4222-8222-222222222222",
      now: "2026-06-10T12:00:00.000Z"
    };
    const task = (content: string, decoy = false): L2TaskSpec => ({
      schemaVersion: 1,
      taskId: "memory-update",
      title: "Memory update",
      family: "fact-recall",
      stratum: "presence",
      parity: "hub-only",
      prompt: "Recall the seeded memory.",
      timeoutMinutes: 1,
      markers: [],
      provenance: { kind: "synthetic", sourceRefs: ["test"], adjudicatedBy: "echo", createdAt: "2026-06-01T00:00:00.000Z" },
      expected: { summary: "memory recalled", checkerModule: "checker.ts" },
      hubSeed: {
        memories: [{ slug: "memory-update", content, decoy }],
        documents: [],
        facts: [],
        skills: []
      }
    });

    await seedL2Workspace(store, { ...baseInput, tasks: [task("first")] });
    await seedL2Workspace(store, { ...baseInput, tasks: [task("second", true)] });

    const memories = liveSnapshot().memories.filter(
      (memory) => memory.workspaceId === baseInput.workspaceId && memory.namespace === "bench-l2" && memory.subject === "memory-update"
    );
    expect(memories.at(-1)).toMatchObject({ content: "second", confidence: 0.4 });
    expect(appendMemoryCount).toBe(2);
  });
});
