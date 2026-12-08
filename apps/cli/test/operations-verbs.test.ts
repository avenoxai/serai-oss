import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { handleDatasetsCommand } from "../src/handlers/datasets.js";
import { handleOperationsCommand } from "../src/handlers/operations.js";
import { SPAWN_CHILD_WATCHDOG_MS, useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";
import { cliNodeArgs } from "./cli-launch.js";

// This suite spawns a fresh CLI per case across the operations verb family. cliNodeArgs keeps
// source mode by default and uses the current FULL build only under SERAI_TEST_BUILT_CLI=1.
// A single child costs seconds
// under fleet load, so the package's 30s default is an arithmetic false red here, not a hang
// signal. See spawn-suite-timeouts.ts.
useSpawnSuiteTimeouts();

// Spawned-CLI e2e for the Operations Layer v1 verbs (`hub dataset …` / `hub operation …`,
// ADR docs/architecture/adr-operations-layer-v1.md) against the demo-seeded JSONL store.
// Write verbs are governed (hub.dataset_* / hub.operation_* catalog tools, requiresApproval in the
// demo posture), so every mutation is the needs_approval → approve (--ownerOverride) →
// re-invoke (--approvalId) dance from cli.test.ts. Reads hit the store directly.

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = resolve(cliRoot, "../..");
const cliEntry = resolve(cliRoot, "src/index.ts");
const tsxLoader = pathToFileURL(resolve(cliRoot, "node_modules/tsx/dist/loader.mjs")).href;

interface RunResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

// Shared per-child SIGKILL watchdog; see spawn-suite-timeouts.ts for why it is 60s.
const RUN_HUB_TIMEOUT_MS = SPAWN_CHILD_WATCHDOG_MS;
const MULTI_COMMAND_TEST_TIMEOUT_MS = 300_000;

async function runHub(args: string[], env?: Record<string, string>): Promise<RunResult> {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  return await new Promise<RunResult>((resolveResult, reject) => {
    const child = spawn(process.execPath, cliNodeArgs(args, ["--import", tsxLoader, cliEntry]), {
      cwd: workspaceRoot,
      env: {
        ...parentEnv,
        NO_COLOR: "1",
        SERAI_RUNTIME_MODE: "demo",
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
    let settled = false;
    let exitCode: number | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      finish();
    };
    timer = setTimeout(() => {
      child.kill("SIGKILL");
      settle(() =>
        reject(
          new Error(
            `runHub timed out after ${RUN_HUB_TIMEOUT_MS}ms: hub ${args.join(" ")}\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`
          )
        )
      );
    }, RUN_HUB_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      settle(() => reject(error));
    });
    child.on("close", (code) => {
      exitCode = code;
      settle(() => resolveResult({ stdout, stderr, code: exitCode }));
    });
    child.stdin.end("");
  });
}

function parseJson(stdout: string): any {
  return JSON.parse(stdout);
}

// Explicit demo scope: the repo-binding workspace does not exist in the demo store, and
// NODE_ENV=test (inherited from vitest) makes explicit demo scope legal.
const SCOPE = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "codex", "--json"];

async function approveGeneratedApproval(approvalId: string, env: Record<string, string>): Promise<void> {
  const decision = await runHub([
    "approval",
    "decide",
    "--json",
    "--approval",
    approvalId,
    "--decision",
    "approve",
    "--reason",
    "test approval",
    // The CLI agent both requested and decides → self-approval, allowed via owner override.
    "--ownerOverride"
  ], env);
  expect(decision.code).toBe(0);
}

// The governed-verb dance: gate (needs_approval) → approve → re-invoke with --approvalId.
async function runGoverned(args: string[], env: Record<string, string>): Promise<any> {
  const gate = await runHub([...args, ...SCOPE], env);
  const gateParsed = parseJson(gate.stdout);
  // Exit 0 only when the governed tool actually ran; a pending approval exits 1.
  expect(gate.code, `gate failed: ${gate.stderr}\n${gate.stdout}`).toBe(gateParsed.decision === "executed" ? 0 : 1);
  if (gateParsed.decision === "executed") return gateParsed;
  expect(gateParsed.decision, JSON.stringify(gateParsed)).toBe("needs_approval");
  const approvalId = gateParsed.approval?.id;
  expect(approvalId).toBeTruthy();
  await approveGeneratedApproval(approvalId as string, env);
  const executed = await runHub([...args, "--approvalId", approvalId as string, ...SCOPE], env);
  expect(executed.code, `re-invoke failed: ${executed.stderr}\n${executed.stdout}`).toBe(0);
  return parseJson(executed.stdout);
}

const ROW_SCHEMA = JSON.stringify({
  type: "object",
  properties: {
    impressions: { type: "number" },
    posts: { type: "integer" }
  },
  required: ["impressions"]
});

function growthRows(): string {
  return JSON.stringify([
    { observedAt: "2026-07-02T00:00:00.000Z", dims: { channel: "x" }, values: { impressions: 1200, posts: 3 } },
    { observedAt: "2026-07-03T00:00:00.000Z", dims: { channel: "x" }, values: { impressions: 800, posts: 2 } },
    { observedAt: "2026-07-04T00:00:00.000Z", dims: { channel: "farcaster" }, values: { impressions: 300 } }
  ]);
}

describe("hub dataset / hub operation verbs (Operations Layer v1)", () => {
  let storeDir = "";
  let env: Record<string, string> = {};

  beforeAll(() => {
    storeDir = mkdtempSync(join(tmpdir(), "serai-cli-operations-"));
    env = {
      HOME: storeDir,
      SERAI_STORE_PATH: join(storeDir, "store.jsonl"),
      SERAI_SYNC_DAEMON: "0"
    };
  });

  afterAll(() => {
    rmSync(storeDir, { recursive: true, force: true });
  });

  it("bare topics guide to their subcommands instead of Unknown command", async () => {
    const dataset = await runHub(["dataset", ...SCOPE], env);
    expect(dataset.code).not.toBe(0);
    expect(`${dataset.stdout}${dataset.stderr}`).toMatch(/hub dataset requires a subcommand: create, list, describe, ingest, void-ingest, query/);

    const operation = await runHub(["operation", ...SCOPE], env);
    expect(operation.code).not.toBe(0);
    expect(`${operation.stdout}${operation.stderr}`).toMatch(/hub operation requires a subcommand: create, update, set-status, link-dataset, brief, cycle-open, cycle-close/);
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);

  it("dataset create → ingest → query round-trip with the governed approval dance", async () => {
    // Create (governed write; mints record + receipt + resource version).
    const created = await runGoverned([
      "dataset", "create",
      "--name", "Growth metrics",
      "--slug", "growth-metrics",
      "--description", "Weekly growth observations",
      "--rowSchema", ROW_SCHEMA,
      "--dims", "channel"
    ], env);
    expect(created.decision).toBe("executed");
    expect(created.record).toMatchObject({ slug: "growth-metrics", status: "active", dims: ["channel"] });
    expect(created.version).toMatchObject({ resourceKind: "dataset", resourceId: created.record.id });

    // Ingest without --idempotencyKey: the CLI auto-derives a deterministic batch key (stable
    // across the needs_approval → approved re-invoke) and prints it.
    const ingested = await runGoverned([
      "dataset", "ingest", "growth-metrics",
      "--input", growthRows()
    ], env);
    expect(ingested.decision).toBe("executed");
    expect(ingested.idempotencyKey).toMatch(/^ingest-[0-9a-f]{24}$/);
    expect(ingested.ingest).toMatchObject({
      rowCount: 3,
      status: "succeeded",
      idempotencyKey: ingested.idempotencyKey
    });
    expect(ingested.replayed).toBe(false);

    // Replaying the identical batch converges on the SAME ingest (idempotent, no duplicate rows).
    // The auto-derived batch key hashes {datasetRef, rows} only, so it is identical here; the
    // metadata makes this a genuinely new governed invocation with its own approval (approvals pin
    // the exact input hash, so a byte-identical gated input would converge on the consumed one).
    const replayed = await runGoverned([
      "dataset", "ingest", "growth-metrics",
      "--input", growthRows(),
      "--metadata", JSON.stringify({ attempt: 2 })
    ], env);
    expect(replayed.decision).toBe("executed");
    expect(replayed.replayed).toBe(true);
    expect(replayed.idempotencyKey).toBe(ingested.idempotencyKey);
    expect(replayed.ingest.id).toBe(ingested.ingest.id);

    // Structured deterministic aggregate query (read; no approval).
    const aggregate = await runHub([
      "dataset", "query",
      "--input", JSON.stringify({
        dataset: "growth-metrics",
        groupBy: ["dims.channel"],
        aggregates: [{ fn: "sum", field: "values.impressions", as: "total" }],
        orderBy: [{ field: "total", dir: "desc" }]
      }),
      ...SCOPE
    ], env);
    expect(aggregate.code).toBe(0);
    const aggregateParsed = parseJson(aggregate.stdout);
    expect(aggregateParsed.result.mode).toBe("aggregate");
    expect(aggregateParsed.result.groups).toEqual([
      { group: { "dims.channel": "x" }, values: { total: 2000 } },
      { group: { "dims.channel": "farcaster" }, values: { total: 300 } }
    ]);
    expect(aggregateParsed.result.truncated).toBe(false);

    // Plain row select with a where filter, deterministic default ordering.
    const select = await runHub([
      "dataset", "query",
      "--input", JSON.stringify({
        dataset: "growth-metrics",
        where: [{ field: "dims.channel", op: "eq", value: "x" }]
      }),
      ...SCOPE
    ], env);
    expect(select.code).toBe(0);
    const selectParsed = parseJson(select.stdout);
    expect(selectParsed.result.mode).toBe("rows");
    expect(selectParsed.result.returned).toBe(2);
    expect(selectParsed.result.rows.map((row: any) => row.values.impressions)).toEqual([1200, 800]);

    // Describe + list read back schema and freshness.
    const described = await runHub(["dataset", "describe", "growth-metrics", ...SCOPE], env);
    expect(described.code).toBe(0);
    const describedParsed = parseJson(described.stdout);
    expect(describedParsed.dataset).toMatchObject({
      slug: "growth-metrics",
      rowCount: 3,
      ingestCount: 1,
      voidedIngestCount: 0,
      lastObservedAt: "2026-07-04T00:00:00.000Z"
    });

    const listed = await runHub(["datasets", ...SCOPE], env);
    expect(listed.code).toBe(0);
    const listedParsed = parseJson(listed.stdout);
    expect(listedParsed.datasets.some((entry: any) => entry.slug === "growth-metrics")).toBe(true);
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);

  it("rejects an invalid ingest batch atomically, listing the offending row index", async () => {
    const created = await runGoverned([
      "dataset", "create",
      "--name", "Reject fixture",
      "--slug", "reject-fixture",
      "--rowSchema", ROW_SCHEMA,
      "--dims", "channel"
    ], env);
    expect(created.decision).toBe("executed");

    // Row 1 is invalid twice over (string impressions + unknown dim). The gate approves, the
    // executor rejects the WHOLE batch, and the invocation reads back as a failed decision.
    const badRows = JSON.stringify([
      { observedAt: "2026-07-02T00:00:00.000Z", dims: { channel: "x" }, values: { impressions: 10 } },
      { observedAt: "2026-07-03T00:00:00.000Z", dims: { region: "eu" }, values: { impressions: "lots" } }
    ]);
    const gate = await runHub(["dataset", "ingest", "reject-fixture", "--input", badRows, ...SCOPE], env);
    expect(gate.code).toBe(1);
    const gateParsed = parseJson(gate.stdout);
    expect(gateParsed.decision).toBe("needs_approval");
    await approveGeneratedApproval(gateParsed.approval.id, env);
    const failed = await runHub(["dataset", "ingest", "reject-fixture", "--input", badRows, "--approvalId", gateParsed.approval.id, ...SCOPE], env);
    // A rejected batch is a `failed` decision: the envelope prints and the verb exits 1.
    expect(failed.code).toBe(1);
    const failedParsed = parseJson(failed.stdout);
    expect(failedParsed.decision).toBe("failed");
    expect(failedParsed.reason).toMatch(/Dataset ingest rejected: 1 invalid row\(s\) at index 1/);

    // Atomicity: the valid row 0 did NOT land.
    const described = await runHub(["dataset", "describe", "reject-fixture", ...SCOPE], env);
    expect(parseJson(described.stdout).dataset.rowCount).toBe(0);
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);

  it("rejects rows supplied without --input/--file and a bad query limit with typed errors", async () => {
    const missingRows = await runHub(["dataset", "ingest", "growth-metrics", ...SCOPE], env);
    expect(missingRows.code).not.toBe(0);
    expect(`${missingRows.stdout}${missingRows.stderr}`).toMatch(/dataset ingest requires rows via --input '<json>' or --file <path>/);

    // Amendment v1.1 #9: limit is rejected, never clamped.
    const badLimit = await runHub([
      "dataset", "query",
      "--input", JSON.stringify({ dataset: "growth-metrics", limit: 0 }),
      ...SCOPE
    ], env);
    expect(badLimit.code).not.toBe(0);
    expect(`${badLimit.stdout}${badLimit.stderr}`).toMatch(/limit must be between 1 and 2000/);
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);

  it("operation lifecycle: create → link-dataset → cycle-open (single-open invariant) → close computes KPIs → brief compounds", async () => {
    // Dataset feeding the computed KPI.
    const dataset = await runGoverned([
      "dataset", "create",
      "--name", "Ops KPI metrics",
      "--slug", "ops-kpi-metrics",
      "--rowSchema", ROW_SCHEMA,
      "--dims", "channel"
    ], env);
    expect(dataset.decision).toBe("executed");

    // Three KPIs: computed (dataset source, half-open window), agent-reported, and one that will
    // read back insufficient-data.
    const kpis = JSON.stringify([
      {
        key: "weekly_impressions",
        label: "Weekly impressions",
        direction: "gte",
        target: 100,
        source: {
          dataset: "ops-kpi-metrics",
          aggregate: { fn: "sum", field: "values.impressions" },
          where: [
            { field: "observed_at", op: "gte", value: "$cycleStart" },
            { field: "observed_at", op: "lt", value: "$cycleEnd" }
          ]
        }
      },
      { key: "manual_score", label: "Manual score", direction: "gte", target: 10 },
      { key: "unmeasured", label: "Never measured", direction: "lte", target: 5 }
    ]);
    const operation = await runGoverned([
      "operation", "create",
      "--name", "Serai growth ops",
      "--slug", "serai-growth-ops",
      "--objective", "Grow Serai reach week over week",
      "--kpis", kpis,
      "--playbookSkill", "example-weekly-playbook"
    ], env);
    expect(operation.decision).toBe("executed");
    expect(operation.record).toMatchObject({ slug: "serai-growth-ops", status: "draft" });
    expect(operation.record.kpis).toHaveLength(3);
    expect(operation.version).toMatchObject({ resourceKind: "operation" });

    const linked = await runGoverned([
      "operation", "link-dataset", "serai-growth-ops",
      "--dataset", "ops-kpi-metrics",
      "--role", "write"
    ], env);
    expect(linked.decision).toBe("executed");
    expect(linked.link).toMatchObject({ datasetId: dataset.record.id, role: "write" });

    // Cycle-open now rejects non-active operations (production-honest-v1): activate first,
    // by id so the governed call's identity stays distinct from the later slug-based set-status.
    const preActivated = await runGoverned([
      "operation", "set-status", operation.record.id,
      "--status", "active"
    ], env);
    expect(preActivated.decision).toBe("executed");
    expect(preActivated.record.status).toBe("active");

    // Manual open with an explicit data window; the task lands assigned (spine repair 1).
    const opened = await runGoverned([
      "operation", "cycle-open", "serai-growth-ops",
      "--windowStart", "2026-07-01T00:00:00.000Z",
      "--windowEnd", "2026-07-08T00:00:00.000Z"
    ], env);
    expect(opened.decision).toBe("executed");
    expect(opened.outcome).toBe("opened");
    expect(opened.overrun).toBe(false);
    expect(opened.cycle).toMatchObject({
      cycleNumber: 1,
      status: "open",
      windowStart: "2026-07-01T00:00:00.000Z",
      windowEnd: "2026-07-08T00:00:00.000Z"
    });
    expect(opened.runId).toBeTruthy();
    expect(opened.task).toMatchObject({ kind: "operation-cycle", assignedActorId: "agent_codex" });

    // Single-open-cycle invariant: a second open converges on the typed overrun outcome. (The
    // idempotencyKey differentiates this gated input from the later reopen call.)
    const overrun = await runGoverned(["operation", "cycle-open", "serai-growth-ops", "--idempotencyKey", "overrun-1"], env);
    expect(overrun.decision).toBe("executed");
    expect(overrun.outcome).toBe("cycle_already_open");
    expect(overrun.overrun).toBe(true);
    expect(overrun.cycle.id).toBe(opened.cycle.id);

    // Accumulate observations inside the cycle window (2026-07-02..04 < window_end).
    const ingested = await runGoverned([
      "dataset", "ingest", "ops-kpi-metrics",
      "--input", growthRows()
    ], env);
    expect(ingested.decision).toBe("executed");

    // Close: computed KPI from the dataset, agent-reported from --reportedKpis, and the third
    // honestly insufficient-data — never a fabricated neutral.
    const closed = await runGoverned([
      "operation", "cycle-close",
      "--cycleId", opened.cycle.id,
      "--summary", "Shipped 5 posts; impressions above target.",
      "--nextCycleNotes", "Double down on threads next cycle.",
      "--reportedKpis", JSON.stringify({ manual_score: 42 })
    ], env);
    expect(closed.decision).toBe("executed");
    expect(closed.cycle.status).toBe("completed");
    expect(closed.cycle.kpiMeasurements).toEqual({
      weekly_impressions: { value: 2300, source: "computed" },
      manual_score: { value: 42, source: "agent-reported" },
      unmeasured: { value: null, source: "insufficient-data" }
    });
    expect(closed.cycle.outcomeSummary).toBe("Shipped 5 posts; impressions above target.");
    expect(closed.cycle.nextCycleNotes).toBe("Double down on threads next cycle.");

    // The deterministic compounding brief reads the ledger back.
    const brief = await runHub(["operation", "brief", "serai-growth-ops", ...SCOPE], env);
    expect(brief.code).toBe(0);
    const briefParsed = parseJson(brief.stdout);
    const impressionsKpi = briefParsed.brief.kpis.find((kpi: any) => kpi.key === "weekly_impressions");
    expect(impressionsKpi).toMatchObject({
      lastValue: 2300,
      lastSource: "computed",
      onTrack: true,
      delta: 2200
    });
    expect(briefParsed.brief.recentCycles).toHaveLength(1);
    expect(briefParsed.brief.recentCycles[0]).toMatchObject({
      cycleNumber: 1,
      status: "completed",
      nextCycleNotes: "Double down on threads next cycle."
    });
    expect(briefParsed.brief.openCycle).toBeUndefined();
    expect(briefParsed.brief.datasets).toEqual([
      expect.objectContaining({ slug: "ops-kpi-metrics", role: "write", rowCount: 3 })
    ]);
    expect(briefParsed.brief.playbook.skillSlug).toBe("example-weekly-playbook");

    // Abandon path: a new cycle opens (number 2), abandoning frees the single-open slot.
    const reopened = await runGoverned(["operation", "cycle-open", "serai-growth-ops", "--idempotencyKey", "reopen-1"], env);
    expect(reopened.outcome).toBe("opened");
    expect(reopened.cycle.cycleNumber).toBe(2);
    const abandoned = await runGoverned([
      "operation", "cycle-abandon",
      "--cycleId", reopened.cycle.id,
      "--reason", "test wind-down"
    ], env);
    expect(abandoned.decision).toBe("executed");
    expect(abandoned.cycle.status).toBe("abandoned");
    expect(abandoned.cycle.outcomeSummary).toBe("Cycle abandoned: test wind-down");

    // Set-status + list readback.
    const activated = await runGoverned(["operation", "set-status", "serai-growth-ops", "--status", "active"], env);
    expect(activated.decision).toBe("executed");
    expect(activated.record.status).toBe("active");

    const listed = await runHub(["operations", ...SCOPE], env);
    expect(listed.code).toBe(0);
    const listedParsed = parseJson(listed.stdout);
    const row = listedParsed.operations.find((entry: any) => entry.slug === "serai-growth-ops");
    expect(row).toBeDefined();
    expect(row.status).toBe("active");
    expect(row.openCycle ?? undefined).toBeUndefined();
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);

  it("workflow schedules can target an operation (targetKind operation)", async () => {
    const operation = await runGoverned([
      "operation", "create",
      "--name", "Scheduled ops fixture",
      "--slug", "scheduled-ops-fixture",
      "--objective", "Recurring cycle target"
    ], env);
    expect(operation.decision).toBe("executed");

    const schedule = await runHub([
      "schedules", "create",
      "--title", "Weekly growth cycle",
      "--targetKind", "operation",
      "--targetOperation", operation.record.id,
      "--nextRunAt", "2026-08-01T00:00:00.000Z",
      "--intervalMinutes", "10080",
      ...SCOPE
    ], env);
    expect(schedule.code, `${schedule.stderr}\n${schedule.stdout}`).toBe(0);
    const scheduleParsed = parseJson(schedule.stdout);
    expect(scheduleParsed.schedule).toMatchObject({
      targetKind: "operation",
      targetOperationId: operation.record.id,
      intervalMinutes: 10080
    });

    // Core enforces the target reference: operation targetKind without targetOperationId fails.
    const missingTarget = await runHub([
      "schedules", "create",
      "--title", "Broken schedule",
      "--targetKind", "operation",
      "--nextRunAt", "2026-08-01T00:00:00.000Z",
      ...SCOPE
    ], env);
    expect(missingTarget.code).not.toBe(0);
    expect(`${missingTarget.stdout}${missingTarget.stderr}`).toMatch(/requires targetOperationId/);
  }, MULTI_COMMAND_TEST_TIMEOUT_MS);
});

// In-process: `hub operations --limit` bounds the listing; slice's negative end must not leak through.
describe("hub operations --limit", () => {
  const store = new InMemoryHubStore(createDemoDataset());
  for (const name of ["Alpha ops", "Beta ops", "Gamma ops"]) {
    store.createOperation({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", name, status: "active" });
  }
  const list = (limit: number) => (handleOperationsCommand({
    command: "operations",
    flags: { limit },
    runtimeStore: store,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    argv: ["operations"],
    invokeGovernedCliTool: async () => ({})
  }) as Promise<{ operations: unknown[] }>).then((result) => result.operations);

  it("treats a negative --limit as an empty page instead of dropping only the last rows", async () => {
    expect(await list(1000)).toHaveLength(3);
    expect(await list(2)).toHaveLength(2);
    expect(await list(0)).toEqual([]);
    expect(await list(-1)).toEqual([]);
    expect(await list(-1000)).toEqual([]);
  });
});

// In-process: the handler's own reading of `--intervalMinutes`, with the governed call captured.
// oclif hands the handler a number (`Flags.integer`); the strings cover a raw flag record.
describe("hub operation cycle-open --intervalMinutes", () => {
  // The whole message, anchored: it is fixed text and never carries the refused value.
  const REFUSAL = /^operation cycle-open requires --intervalMinutes to be a positive integer when provided\.$/;

  async function cycleOpen(flags: Record<string, unknown>): Promise<Array<{ toolName: string; toolInput: Record<string, unknown> }>> {
    const calls: Array<{ toolName: string; toolInput: Record<string, unknown> }> = [];
    await handleOperationsCommand({
      command: "operation:cycle-open",
      flags,
      runtimeStore: new InMemoryHubStore(createDemoDataset()),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      argv: ["operation:cycle-open", "growth-ops"],
      invokeGovernedCliTool: async (toolName, toolInput) => {
        calls.push({ toolName, toolInput });
        return { decision: "executed" };
      }
    });
    return calls;
  }

  it.each([
    "0", "", "abc", "-5", "1.5", " 30 ", "30 ", "0x1e", "3e1", "+30", "30m", "1_000", "Infinity", "NaN", "   ",
    "9007199254740993"
  ])("refuses the string %j before the governed call", async (intervalMinutes) => {
    const calls: unknown[] = [];
    await expect(handleOperationsCommand({
      command: "operation:cycle-open",
      flags: { intervalMinutes },
      runtimeStore: new InMemoryHubStore(createDemoDataset()),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      argv: ["operation:cycle-open", "growth-ops"],
      invokeGovernedCliTool: async (...call) => { calls.push(call); return {}; }
    })).rejects.toThrow(REFUSAL);
    expect(calls).toEqual([]);
  });

  it.each([0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, true, false])(
    "refuses the raw value %j before the governed call",
    async (intervalMinutes) => {
      await expect(cycleOpen({ intervalMinutes })).rejects.toThrow(REFUSAL);
    }
  );

  it.each([
    ["a string", ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-")],
    ["a long string", "9".repeat(5_000)],
    ["an object", { nested: ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-") }],
    ["an array", [30]]
  ])("refuses %s with the same fixed message and does not repeat the value", async (_label, intervalMinutes) => {
    const calls: unknown[] = [];
    const failure = await handleOperationsCommand({
      command: "operation:cycle-open",
      flags: { intervalMinutes },
      runtimeStore: new InMemoryHubStore(createDemoDataset()),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      argv: ["operation:cycle-open", "growth-ops"],
      invokeGovernedCliTool: async (...call) => { calls.push(call); return {}; }
    }).then(() => undefined, (error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe(
      "operation cycle-open requires --intervalMinutes to be a positive integer when provided."
    );
    expect(calls).toEqual([]);
  });

  it.each([["30", 30], [30, 30], ["1", 1], ["030", 30], [10080, 10080]])(
    "forwards %j as the number %i",
    async (intervalMinutes, expected) => {
      const calls = await cycleOpen({ intervalMinutes });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.toolName).toBe("hub.operation_cycle_open");
      expect(calls[0]!.toolInput).toMatchObject({ operationRef: "growth-ops", intervalMinutes: expected });
    }
  );

  it.each([[{}], [{ intervalMinutes: undefined }], [{ intervalMinutes: null }]])(
    "forwards undefined when the flag is absent (%j)",
    async (flags) => {
      const calls = await cycleOpen(flags);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.toolInput.intervalMinutes).toBeUndefined();
    }
  );
});

// In-process: `hub datasets --limit` pages the scoped dataset list. A negative limit used to reach
// `slice(0, -n)`, which keeps everything except the last n rows.
describe("hub datasets --limit", () => {
  async function list(command: string, limit: number): Promise<number> {
    const dataset = createDemoDataset();
    dataset.datasets = ["one", "two", "three"].map((slug, index) => ({
      id: `dataset_${slug}_cli`,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      ownerId: "agent_codex",
      name: slug,
      slug,
      description: `${slug} dataset`,
      status: "active",
      rowSchema: { type: "object", properties: {} },
      dims: [],
      createdAt: `2026-06-10T12:00:0${index}.000Z`,
      updatedAt: `2026-06-10T12:00:0${index}.000Z`
    })) as NonNullable<typeof dataset.datasets>;
    const result = await handleDatasetsCommand({
      command,
      flags: { limit },
      runtimeStore: new InMemoryHubStore(dataset),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      argv: [command],
      invokeGovernedCliTool: async () => ({})
    }) as { datasets: unknown[] };
    return result.datasets.length;
  }

  it.each(["datasets", "dataset:list"])("treats a negative --limit as an empty page on %s", async (command) => {
    expect(await list(command, 2)).toBe(2);
    expect(await list(command, 0)).toBe(0);
    expect(await list(command, -1)).toBe(0);
    expect(await list(command, -1000)).toBe(0);
    expect(await list(command, 1.9)).toBe(1);
  });
});
