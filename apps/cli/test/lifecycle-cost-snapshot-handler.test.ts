import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { secureFixtureBase } from "./helpers/secure-fixture-base.js";
import {
  DB_COST_SNAPSHOT_STATEMENTS,
  InMemoryHubStore,
  createDemoDataset,
  type MetricSnapshot,
  type PolicyEngine,
  type PolicyEvaluationInput,
  type PolicyEvaluationResult
} from "@serai/core";
import {
  LIFECYCLE_COST_SNAPSHOT_STATEMENT_ID,
  handleLifecycleCostSnapshotCommand,
  parseCostSnapshotPage
} from "../src/handlers/lifecycle-cost-snapshot.js";
import { handleHostCommandCommand } from "../src/handlers/host-command.js";
import { sha256HostFile, type HostCommandRuntimeConfigV0 } from "../src/host-command-runtime.js";

/**
 * End-to-end proof for the ONLY production caller of `buildLifecycleCostSnapshotMetrics`.
 *
 * These tests drive the real governed chain — real resolver, real approval gate, real ticket
 * claim/execute/finalize, real spawned `db-q.mjs` bound file — and stub only the LEAF: the fixture
 * script stands in for the Supabase Management API and prints the same JSON body shape a live
 * `Q10_RELATIONS_P25` page returns (verified against the live database on 2026-08-24: a JSON array
 * of row objects, `total_bytes`/`n_live_tup` as numbers, `captured_at` as a Postgres timestamp,
 * `estimated_rows` = -1 on a never-analysed relation).
 */

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
const SURFACE = "codex";
const METRIC_KEY_CHECK = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
/** Obvious non-secret canary; the assertions below prove it never reaches an envelope or receipt. */
const TOKEN_CANARY = "HOST_TEST_DB_COST_TOKEN_CANARY_VALUE";
const WEEK_ONE = "2026-07-17 00:00:00+00";
const WEEK_TWO = "2026-07-24 00:00:00+00";

const roots: string[] = [];
const originalEnabled = process.env.SERAI_HOST_COMMAND_ENABLED;

function allowPolicy(): PolicyEngine {
  const evaluate = (_input: PolicyEvaluationInput): PolicyEvaluationResult => ({
    decision: "allow",
    reason: "lifecycle cost snapshot test policy",
    bundleId: "bundle_lifecycle_cost_snapshot",
    bundleVersion: "1",
    executeAllowed: true,
    executeWithoutApprovalAllowed: true,
    matchedPolicyIds: ["test.allow"],
    slicedPolicyIds: ["test.allow"],
    evaluationMs: 0
  });
  return {
    evaluate,
    explain: () => "allow",
    validateDraft: () => ({ valid: true, errors: [], warnings: [] }),
    simulate: (cases) => cases.map((testCase) => ({
      name: testCase.name,
      expected: testCase.expected,
      result: evaluate(testCase.input),
      decision: "allow" as const,
      passed: testCase.expected === undefined ? undefined : testCase.expected === "allow"
    }))
  };
}

interface RelationSpec {
  name: string;
  /** `n_live_tup`. `null` means Postgres reported nothing, which is unknown — never zero. */
  liveRows?: number | null;
  /** `total_bytes`. `null` means the size was not reported. */
  totalBytes?: number | null;
}

/**
 * The transport refuses to finalize a `db-cost-snapshot-v1` result unless every row carries EXACTLY
 * the statement's declared columns (`transport-tickets.ts` `isValidDbCostSnapshotResult`). Building
 * the fixture rows from `resultSchema` itself means the stub can never drift from that contract.
 */
const Q10_COLUMNS = DB_COST_SNAPSHOT_STATEMENTS.Q10_RELATIONS_P25.resultSchema;

function relationRows(
  specs: readonly RelationSpec[],
  options: { capturedAt: string; totalRelations: number }
): Record<string, unknown>[] {
  return specs.map((spec) => {
    const observed: Record<string, unknown> = {
      bundle_version: "pca_m0_v2_design",
      statement_id: LIFECYCLE_COST_SNAPSHOT_STATEMENT_ID,
      captured_at: options.capturedAt,
      relation_schema: "public",
      relation_name: spec.name,
      relation_kind: "r",
      persistence: "p",
      is_partition: false,
      estimated_rows: -1,
      total_relation_count: options.totalRelations,
      n_live_tup: spec.liveRows === undefined ? 0 : spec.liveRows,
      table_bytes: null,
      indexes_bytes: null,
      total_bytes: spec.totalBytes === undefined ? 8_192 : spec.totalBytes
    };
    const row: Record<string, unknown> = {};
    for (const column of Q10_COLUMNS) row[column] = observed[column] ?? null;
    return row;
  });
}

/** Twenty-five filler relations, so a page is exactly full and the pager keeps going. */
function fullPage(prefix: string, capturedAt: string, totalRelations: number): Record<string, unknown>[] {
  return relationRows(
    Array.from({ length: 25 }, (_, index) => ({ name: `${prefix}_${String(index).padStart(2, "0")}` })),
    { capturedAt, totalRelations }
  );
}

/** A `db-q.mjs` stand-in that answers each registered OFFSET with its own canned page. */
function pagedScript(pagesByOffset: Record<string, unknown[]>): string {
  return [
    'const sql = process.argv[2] ?? "";',
    'const match = /OFFSET (\\d+)/.exec(sql);',
    'const offset = match ? match[1] : "0";',
    `const pages = ${JSON.stringify(pagesByOffset)};`,
    "process.stdout.write(JSON.stringify(pages[offset] ?? []));"
  ].join("\n");
}

/**
 * FINDING (pinned by its own test below): the shipped diagnostics redactor truncates any string
 * over `MAX_STRING_LENGTH = 800` (`packages/core/src/diagnostics-redaction.ts:72`), and
 * `CliHostCommandRuntimeAdapter.executeClaimed` runs it over host-command stdout
 * (`packages/core/src/host-command-runtime.ts:617`). A single `Q10_RELATIONS_P25` row serialises to
 * ~1 KB because the statement declares 45 columns, so EVERY real relation-cost page is mangled and
 * then rejected by `isValidDbCostSnapshotResult` as `invalid_db_cost_result`.
 *
 * The credential scrub is a separate, earlier step (`scrubText` replaces the resolved secret values
 * before the redactor runs), so tests that need a real page substitute an identity redactor through
 * the adapter's existing `diagnosticsRedactor` option. Everything downstream of the transport — the
 * resolver, approval gate, ticket claim/execute/finalize, result validation, mapping, persistence
 * and health — is still the real thing, and the credential-leak test still passes with it.
 */

async function fixture(scriptSource: string, options: { identityRedactor?: boolean } = {}) {
  const root = mkdtempSync(join(secureFixtureBase(), "lifecycle-cost-snapshot-"));
  chmodSync(root, 0o700);
  roots.push(root);
  // The resolver pins the bound file by basename, so the stand-in must be named db-q.mjs.
  const script = join(root, "db-q.mjs");
  writeFileSync(script, scriptSource, { mode: 0o600 });
  // Two weekly captures issue and execute all six registered pages: 26 executable hashes
  // including fixture setup. On macOS the 113 MB Node binary cost 1.30 s of the 2.29 s
  // alarm test (2026-10-10); slower serai-ci hardware exceeded 30 s. Pin a tiny real
  // POSIX launcher instead. The real adapter still rehashes it and db-q.mjs at every
  // boundary and spawns the same Node script; no hash/runtime mock or cache is involved.
  // Windows cannot spawn a shebang launcher, so it retains the native executable.
  let executablePath = process.execPath;
  if (process.platform !== "win32") {
    executablePath = join(root, "fixture-node");
    const quotedNode = `'${process.execPath.replaceAll("'", "'\\''")}'`;
    writeFileSync(executablePath, `#!/bin/sh\nexec ${quotedNode} "$@"\n`, { mode: 0o700 });
  }
  const config: HostCommandRuntimeConfigV0 = {
    version: 0,
    hostId: "host-lifecycle-cost-snapshot-test",
    profiles: [{
      resolverId: "db-cost-snapshot-v1",
      executablePath,
      executableSha256: await sha256HostFile(executablePath),
      boundFiles: [{ path: script, sha256: await sha256HostFile(script) }],
      credentialSlots: [
        { slot: "project-ref", targetEnv: "SUPABASE_PROJECT_REF", allowedHostEnvNames: ["DB_COST_PROJECT_REF"] },
        { slot: "access-token", targetEnv: "SUPABASE_ACCESS_TOKEN", allowedHostEnvNames: ["DB_COST_ACCESS_TOKEN"] }
      ],
      // `db-cost-snapshot-v1` is the one resolver that is default-OFF; it needs an explicit opt-in.
      enabled: true,
      allowRawIndexDefinitions: false
    }]
  };
  const configPath = join(root, "host-command.json");
  writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  chmodSync(configPath, 0o600);
  return {
    configPath,
    runtime: {
      configPath,
      env: {
        SERAI_HOST_COMMAND_ENABLED: "1",
        DB_COST_PROJECT_REF: "test_project_ref",
        DB_COST_ACCESS_TOKEN: TOKEN_CANARY
      },
      ...(options.identityRedactor ? { diagnosticsRedactor: (value: unknown) => value } : {})
    }
  };
}

/** Shorthand for the data-carrying fixtures, which all need a page longer than 800 characters. */
async function readablePageFixture(pagesByOffset: Record<string, unknown[]>) {
  return await fixture(pagedScript(pagesByOffset), { identityRedactor: true });
}

function hostEnabledStore(): InMemoryHubStore {
  const dataset = createDemoDataset();
  const workspace = dataset.workspaces.find((candidate) => candidate.id === SCOPE.workspaceId);
  if (!workspace) throw new Error("missing workspace fixture");
  workspace.settings = { ...workspace.settings, allowHostExecution: true };
  return new InMemoryHubStore(dataset);
}

function approve(store: InMemoryHubStore, approvalId: string): void {
  store.decideApproval({
    ...SCOPE,
    approvalId,
    decision: "approved",
    decidedBy: "user_avenox",
    reason: "approve lifecycle cost snapshot page",
    ownerOverride: true
  });
}

type Runtime = Awaited<ReturnType<typeof fixture>>["runtime"];

async function issue(store: InMemoryHubStore, runtime: Runtime): Promise<Record<string, unknown>> {
  return await handleLifecycleCostSnapshotCommand({
    flags: { surface: SURFACE },
    runtimeStore: store,
    ...SCOPE,
    runtime,
    policyEngine: allowPolicy()
  });
}

async function resume(
  store: InMemoryHubStore,
  runtime: Runtime,
  handles: readonly string[]
): Promise<Record<string, unknown>> {
  return await handleLifecycleCostSnapshotCommand({
    flags: { surface: SURFACE, handle: handles.join(",") },
    runtimeStore: store,
    ...SCOPE,
    runtime,
    policyEngine: allowPolicy()
  });
}

/** Issue -> approve every page -> resume. One governed snapshot cycle. */
async function runCycle(store: InMemoryHubStore, runtime: Runtime): Promise<Record<string, unknown>> {
  const issued = await issue(store, runtime);
  const handles = issued.pendingHandles as string[];
  for (const handle of handles) approve(store, handle);
  return await resume(store, runtime, handles);
}

async function issueP10Handle(store: InMemoryHubStore, runtime: Runtime): Promise<string> {
  const result = await handleHostCommandCommand({
    flags: {
      surface: SURFACE,
      idempotencyKey: "foreign-q10-p10-capture",
      input: JSON.stringify({
        version: 0,
        command: "db-cost-snapshot",
        argv: ["Q10_RELATIONS_P10", "0"],
        credentialRefs: {
          "project-ref": { kind: "host-env", name: "DB_COST_PROJECT_REF" },
          "access-token": { kind: "host-env", name: "DB_COST_ACCESS_TOKEN" }
        }
      })
    },
    runtimeStore: store,
    ...SCOPE,
    runtime,
    policyEngine: allowPolicy()
  });
  if (typeof result.resumeHandle !== "string") throw new Error("missing P10 resume handle");
  return result.resumeHandle;
}

function entryMetrics(store: InMemoryHubStore): MetricSnapshot[] {
  return store.snapshot().metricSnapshots.filter((row) => row.metricKey.startsWith("lifecycle.entry."));
}

function metricValue(store: InMemoryHubStore, metricKey: string, registryId: string): number | undefined {
  return entryMetrics(store)
    .filter((row) => row.metricKey === metricKey && row.dims.registryId === registryId)
    .sort((left, right) => right.recordedAt.localeCompare(left.recordedAt))[0]?.value;
}

function skipReason(result: Record<string, unknown>, metricKey: string, registryId: string): string | undefined {
  return (result.skipped as { metricKey: string; dims: Record<string, unknown>; reason: string }[] | undefined)
    ?.find((row) => row.metricKey === metricKey && row.dims.registryId === registryId)?.reason;
}

beforeEach(() => {
  process.env.SERAI_HOST_COMMAND_ENABLED = "1";
});

afterEach(() => {
  if (originalEnabled === undefined) delete process.env.SERAI_HOST_COMMAND_ENABLED;
  else process.env.SERAI_HOST_COMMAND_ENABLED = originalEnabled;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("janitor cost-snapshot governed producer", () => {
  it("issues an approval-gated ticket for the registered statement and records nothing before approval", async () => {
    const store = hostEnabledStore();
    const { runtime } = await readablePageFixture(({
      "0": relationRows([{ name: "hook_events", liveRows: 100, totalBytes: 100_000_000 }], {
        capturedAt: WEEK_ONE,
        totalRelations: 1
      })
    }));

    const issued = await issue(store, runtime);

    expect(issued).toMatchObject({
      command: "janitor:cost-snapshot",
      statementId: "Q10_RELATIONS_P25",
      mode: "issue",
      status: "needs_approval",
      recorded: 0
    });
    // One ticket per REGISTERED offset. `total_relation_count` only arrives with an executed page,
    // and approval is mandatory, so the issue phase cannot honestly issue fewer than the statement
    // registers.
    expect((issued.pages as { offset: number }[]).map((page) => page.offset))
      .toEqual([0, 25, 50, 75, 100, 125]);
    expect(issued.pages).toEqual(
      [0, 25, 50, 75, 100, 125].map((offset) =>
        expect.objectContaining({ offset, status: "needs_approval", handle: expect.any(String) }))
    );
    expect(issued.pendingHandles).toHaveLength(6);
    expect(issued).toMatchObject({ batchId: expect.any(String), captureId: expect.any(String) });
    // Every governed host command is approval-gated unconditionally, so an un-approved run must
    // leave the ledger untouched: no metric row, no health receipt, no fabricated observation.
    expect(entryMetrics(store)).toHaveLength(0);
    expect(store.snapshot().receipts.filter((row) => row.toolName === "hub_lifecycle_health_snapshot"))
      .toHaveLength(0);
    // The ticket is the db-cost resolver carrying exactly [statementId, offset] and the compiled
    // statement's own client budget — the SQL text itself never travels through this verb.
    const invocation = store.snapshot().receipts.find((row) => row.toolName === "hub_invoke_host_command");
    expect(invocation?.metadata?.hostCommandSafeEnvelope).toMatchObject({
      resolverId: "db-cost-snapshot-v1",
      argCount: 2,
      credentialCount: 2,
      timeoutMs: DB_COST_SNAPSHOT_STATEMENTS.Q10_RELATIONS_P25.clientBudgetMs
    });
    expect(invocation?.metadata?.reasonCode).toBe("host_command_v0_mandatory_approval");
  });

  it("turns two governed weekly snapshots into a critical growth alarm with no plan receipt involved", async () => {
    const store = hostEnabledStore();
    const weekOne = await readablePageFixture(({
      "0": relationRows([{ name: "hook_events", liveRows: 100, totalBytes: 100_000_000 }], {
        capturedAt: WEEK_ONE,
        totalRelations: 1
      })
    }));

    const first = await runCycle(store, weekOne.runtime);

    expect(first).toMatchObject({ status: "recorded", capturedAt: "2026-07-17T00:00:00.000Z" });
    expect(metricValue(store, "lifecycle.entry.rows", "table:hook_events")).toBe(100);
    expect(metricValue(store, "lifecycle.entry.logical_bytes", "table:hook_events")).toBe(100_000_000);
    // Week one has no baseline, so the derivative is SKIPPED with a reason, never written as 0.
    expect(metricValue(store, "lifecycle.entry.seven_day_growth_pct", "table:hook_events")).toBeUndefined();
    expect(skipReason(first, "lifecycle.entry.seven_day_growth_pct", "table:hook_events"))
      .toMatch(/no logical_bytes baseline/);
    expect((first.health as { relationsOverGrowthBudget: string[] }).relationsOverGrowthBudget).toEqual([]);

    const weekTwo = await readablePageFixture(({
      "0": relationRows([{ name: "hook_events", liveRows: 140, totalBytes: 134_000_000 }], {
        capturedAt: WEEK_TWO,
        totalRelations: 1
      })
    }));

    const second = await runCycle(store, weekTwo.runtime);

    expect(second).toMatchObject({ status: "recorded", capturedAt: "2026-07-24T00:00:00.000Z" });
    // 100 MB -> 134 MB over exactly seven days = +34% against the default 5% budget.
    expect(metricValue(store, "lifecycle.entry.seven_day_growth_pct", "table:hook_events")).toBe(34);
    expect(metricValue(store, "lifecycle.entry.growth_budget_pct", "table:hook_events")).toBe(5);
    expect(metricValue(store, "lifecycle.entry.growth_headroom_pct", "table:hook_events")).toBe(-29);
    expect(second.health).toMatchObject({
      status: "critical",
      relationsOverGrowthBudget: ["table:hook_events"]
    });
    // The alarm is an outcome signal: it exists with zero lifecycle plans in scope.
    const healthReceipt = store.snapshot().receipts
      .filter((row) => row.toolName === "hub_lifecycle_health_snapshot")
      .at(-1);
    expect(healthReceipt?.metadata?.lifecycleActiveAlertIds).toContain("growth-budget:table:hook_events");
    expect((healthReceipt?.metadata?.lifecycleHealthSnapshot as { summary: { plans: number } }).summary.plans)
      .toBe(0);
  });

  it("stays green when the seven-day derivative lands inside the growth budget", async () => {
    const store = hostEnabledStore();
    const weekOne = await readablePageFixture(({
      "0": relationRows([{ name: "hook_events", liveRows: 100, totalBytes: 100_000_000 }], {
        capturedAt: WEEK_ONE,
        totalRelations: 1
      })
    }));
    await runCycle(store, weekOne.runtime);

    const weekTwo = await readablePageFixture(({
      "0": relationRows([{ name: "hook_events", liveRows: 101, totalBytes: 102_000_000 }], {
        capturedAt: WEEK_TWO,
        totalRelations: 1
      })
    }));
    const second = await runCycle(store, weekTwo.runtime);

    expect(metricValue(store, "lifecycle.entry.seven_day_growth_pct", "table:hook_events")).toBe(2);
    // Positive but inside budget: headroom is what is left, and no alarm opens.
    expect(metricValue(store, "lifecycle.entry.growth_headroom_pct", "table:hook_events")).toBe(3);
    expect(second.health).toMatchObject({ relationsOverGrowthBudget: [] });
    const healthReceipt = store.snapshot().receipts
      .filter((row) => row.toolName === "hub_lifecycle_health_snapshot")
      .at(-1);
    expect(healthReceipt?.metadata?.lifecycleActiveAlertIds)
      .not.toContain("growth-budget:table:hook_events");
    expect((healthReceipt?.metadata?.lifecycleHealthSnapshot as { slos: { id: string; met: boolean }[] }).slos)
      .toContainEqual({ id: "storage-within-growth-budget", met: true });
  });

  it("records a zero-row relation and skips what Postgres did not report, never writing a fabricated 0", async () => {
    const store = hostEnabledStore();
    const { runtime } = await readablePageFixture(({
      "0": relationRows(
        [
          { name: "acp_sessions", liveRows: 0, totalBytes: 57_344 },
          { name: "agent_heartbeats", liveRows: null, totalBytes: null }
        ],
        { capturedAt: WEEK_ONE, totalRelations: 2 }
      )
    }));

    const result = await runCycle(store, runtime);

    // A measured zero is a real observation and is recorded.
    expect(metricValue(store, "lifecycle.entry.rows", "table:acp_sessions")).toBe(0);
    expect(metricValue(store, "lifecycle.entry.logical_bytes", "table:acp_sessions")).toBe(57_344);
    // An unreported value is unknown. It is skipped with a reason instead of being written as 0,
    // because a fabricated zero is exactly how a growth alarm goes quiet.
    expect(metricValue(store, "lifecycle.entry.rows", "table:agent_heartbeats")).toBeUndefined();
    expect(metricValue(store, "lifecycle.entry.logical_bytes", "table:agent_heartbeats")).toBeUndefined();
    expect(skipReason(result, "lifecycle.entry.rows", "table:agent_heartbeats"))
      .toMatch(/neither n_live_tup nor a non-negative reltuples estimate/);
    expect(skipReason(result, "lifecycle.entry.logical_bytes", "table:agent_heartbeats"))
      .toMatch(/neither total_bytes nor table_bytes \+ indexes_bytes/);
    expect(entryMetrics(store).some((row) =>
      row.dims.registryId === "table:agent_heartbeats" && row.value === 0)).toBe(false);
  });

  it("every recorded metric key satisfies the metric_snapshots CHECK constraint, so no migration is needed", async () => {
    const store = hostEnabledStore();
    const { runtime } = await readablePageFixture(({
      "0": relationRows([{ name: "hook_events", liveRows: 3, totalBytes: 4_096 }], {
        capturedAt: WEEK_ONE,
        totalRelations: 1
      })
    }));

    await runCycle(store, runtime);

    const keys = [...new Set(store.snapshot().metricSnapshots.map((row) => row.metricKey))];
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) expect(key, `${key} violates the metric_snapshots key regex`).toMatch(METRIC_KEY_CHECK);
  });

  it("issues every registered page and stitches only the rows the pages actually return", async () => {
    const store = hostEnabledStore();
    const { runtime } = await readablePageFixture(({
      "0": fullPage("alpha", WEEK_ONE, 30),
      "25": relationRows(
        Array.from({ length: 5 }, (_, index) => ({ name: `beta_${index}` })),
        { capturedAt: WEEK_ONE, totalRelations: 30 }
      )
    }));

    const result = await runCycle(store, runtime);

    // Offsets 50 through 125 sit past the end of a 30-relation list, so they answer with an empty array
    // and contribute nothing — the page still runs, but it cannot invent a relation.
    const pages = result.pages as { handle: string; status: string; rows: number }[];
    expect(pages.map((page) => page.status)).toEqual([
      "executed", "executed", "executed", "executed", "executed", "executed"
    ]);
    expect(pages.map((page) => page.rows)).toEqual([25, 5, 0, 0, 0, 0]);
    expect(result.coverage).toEqual({
      observedRows: 30,
      observedRelations: 30,
      totalRelations: 30,
      complete: true
    });
    expect(result.recorded).toBeGreaterThan(0);
  });

  it("fails closed with a critical coverage receipt when returned pages omit live relations", async () => {
    const store = hostEnabledStore();
    // All six registered pages execute, but the fixture withholds the last 27 relations. A readable
    // partial capture must not write partial lifecycle.entry.* series or a healthy receipt.
    const { runtime } = await readablePageFixture(({
      "0": fullPage("a", WEEK_ONE, 127),
      "25": fullPage("b", WEEK_ONE, 127),
      "50": fullPage("c", WEEK_ONE, 127),
      "75": fullPage("d", WEEK_ONE, 127)
    }));

    const result = await runCycle(store, runtime);

    expect(result).toMatchObject({ status: "incomplete", recorded: 0 });
    expect(result.coverage).toEqual({
      observedRows: 100,
      observedRelations: 100,
      totalRelations: 127,
      complete: false
    });
    expect((result.pages as unknown[])).toHaveLength(6);
    expect(entryMetrics(store)).toHaveLength(0);
    expect(result.health).toMatchObject({
      status: "critical",
      relationCostCaptureComplete: false
    });
    const receipt = store.snapshot().receipts
      .filter((row) => row.toolName === "hub_lifecycle_health_snapshot")
      .at(-1);
    expect(receipt?.metadata?.lifecycleActiveAlertIds).toContain("relation-cost-capture-incomplete");
  });

  it("covers all 127 reported relations through offsets 100 and 125 before recording", async () => {
    const store = hostEnabledStore();
    const { runtime } = await readablePageFixture({
      "0": fullPage("a", WEEK_ONE, 127),
      "25": fullPage("b", WEEK_ONE, 127),
      "50": fullPage("c", WEEK_ONE, 127),
      "75": fullPage("d", WEEK_ONE, 127),
      "100": fullPage("e", WEEK_ONE, 127),
      "125": relationRows([{ name: "f_00" }, { name: "f_01" }], {
        capturedAt: WEEK_ONE,
        totalRelations: 127
      })
    });

    const result = await runCycle(store, runtime);

    expect(result).toMatchObject({ status: "recorded" });
    expect(result.coverage).toEqual({
      observedRows: 127,
      observedRelations: 127,
      totalRelations: 127,
      complete: true
    });
    expect(result.recorded).toBeGreaterThan(0);
  });

  it.each([
    ["a missing offset", (handles: string[]) => handles.slice(0, -1)],
    ["a duplicate offset", (handles: string[]) => [...handles.slice(0, -1), handles[0]!]]
  ])("rejects %s before executing any page", async (_label, selectHandles) => {
    const store = hostEnabledStore();
    const { runtime } = await readablePageFixture({});
    const issued = await issue(store, runtime);
    const selected = selectHandles(issued.pendingHandles as string[]);

    const result = await resume(store, runtime, selected);

    expect(result).toMatchObject({
      status: "invalid_handles",
      code: "lifecycle_cost_snapshot_handle_mismatch",
      recorded: 0
    });
    expect(entryMetrics(store)).toHaveLength(0);
    expect(store.snapshot().approvals.filter((approval) => approval.consumedAt)).toHaveLength(0);
  });

  it("rejects a mixed snapshot batch before executing any page", async () => {
    const store = hostEnabledStore();
    const { runtime } = await readablePageFixture({});
    const first = await issue(store, runtime);
    const second = await issue(store, runtime);
    const firstHandles = first.pendingHandles as string[];
    const secondHandles = second.pendingHandles as string[];

    const result = await resume(store, runtime, [...firstHandles.slice(0, -1), secondHandles.at(-1)!]);

    expect(result).toMatchObject({ status: "invalid_handles", recorded: 0 });
    expect(String(result.reason)).toMatch(/same snapshot batch and capture/i);
    expect(store.snapshot().approvals.filter((approval) => approval.consumedAt)).toHaveLength(0);
    expect(entryMetrics(store)).toHaveLength(0);
  });

  it("rejects a Q10_RELATIONS_P10 handle before any snapshot write or execution", async () => {
    const store = hostEnabledStore();
    const { runtime } = await readablePageFixture({});
    const issued = await issue(store, runtime);
    const handles = issued.pendingHandles as string[];
    const p10Handle = await issueP10Handle(store, runtime);

    const result = await resume(store, runtime, [p10Handle, ...handles.slice(1)]);

    expect(result).toMatchObject({
      status: "invalid_handles",
      code: "lifecycle_cost_snapshot_handle_mismatch",
      recorded: 0
    });
    expect(String(result.reason)).toMatch(/Q10_RELATIONS_P25/);
    expect(store.snapshot().approvals.filter((approval) => approval.consumedAt)).toHaveLength(0);
    expect(entryMetrics(store)).toHaveLength(0);
  });

  it("records nothing when the transport rejects a page as an invalid db-cost result", async () => {
    const store = hostEnabledStore();
    // The transport validates a `db-cost-snapshot-v1` result against the statement's declared
    // columns and refuses to finalize anything else, so a malformed body never reaches the mapper.
    const { runtime } = await fixture('process.stdout.write("not-json-at-all");');

    const result = await runCycle(store, runtime);

    expect(result).toMatchObject({ status: "empty", recorded: 0 });
    expect((result.pages as { status: string }[]).every((page) => page.status === "failed")).toBe(true);
    expect(entryMetrics(store)).toHaveLength(0);
    expect(store.snapshot().receipts.filter((row) => row.toolName === "hub_lifecycle_health_snapshot"))
      .toHaveLength(0);
    const finalReceipt = store.snapshot().receipts
      .filter((row) => row.toolName === "hub_invoke_host_command" && row.status === "failed")
      .at(-1);
    expect(JSON.stringify(finalReceipt?.safeSummary)).toContain("invalid_db_cost_result");
  });

  it("records nothing when the query returns no rows at all", async () => {
    const store = hostEnabledStore();
    const { runtime } = await fixture(pagedScript({}));

    const result = await runCycle(store, runtime);

    expect(result).toMatchObject({ status: "empty", recorded: 0, relations: [] });
    expect(result.coverage).toMatchObject({ observedRelations: 0, totalRelations: null, complete: false });
    expect(entryMetrics(store)).toHaveLength(0);
    // An empty observation must not publish a health snapshot claiming no relation exists.
    expect(store.snapshot().receipts.filter((row) => row.toolName === "hub_lifecycle_health_snapshot"))
      .toHaveLength(0);
  });

  it("fails closed to an unavailable envelope when the governed runtime is off", async () => {
    const store = hostEnabledStore();
    const { runtime } = await readablePageFixture(({
      "0": relationRows([{ name: "hook_events", liveRows: 1, totalBytes: 1_024 }], {
        capturedAt: WEEK_ONE,
        totalRelations: 1
      })
    }));

    const disabled = await handleLifecycleCostSnapshotCommand({
      flags: { surface: SURFACE },
      runtimeStore: store,
      ...SCOPE,
      runtime: { ...runtime, env: { ...runtime.env, SERAI_HOST_COMMAND_ENABLED: "0" } },
      policyEngine: allowPolicy()
    });

    expect(disabled).toMatchObject({
      command: "janitor:cost-snapshot",
      status: "unavailable",
      recorded: 0
    });
    expect(store.snapshot().approvals.filter((row) => row.toolName === "hub_invoke_host_command")).toHaveLength(0);
    expect(entryMetrics(store)).toHaveLength(0);
  });

  it("fails closed when no enabled db-cost-snapshot profile exists", async () => {
    const store = hostEnabledStore();

    const missing = await handleLifecycleCostSnapshotCommand({
      flags: { surface: SURFACE },
      runtimeStore: store,
      ...SCOPE,
      runtime: {
        configPath: join(process.cwd(), "does-not-exist-host-command.json"),
        env: { SERAI_HOST_COMMAND_ENABLED: "1" }
      },
      policyEngine: allowPolicy()
    });

    expect(missing).toMatchObject({
      status: "unavailable",
      code: "host_command_runtime_unavailable",
      reason: "db_cost_snapshot_profile_unavailable",
      recorded: 0
    });
    expect(entryMetrics(store)).toHaveLength(0);
  });

  it("requires an actor before touching the governed path", async () => {
    const store = hostEnabledStore();
    await expect(handleLifecycleCostSnapshotCommand({
      flags: { surface: SURFACE },
      runtimeStore: store,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: ""
    })).rejects.toThrow("janitor cost-snapshot requires an actor.");
  });

  it("never echoes the host credential into the recorded envelope, metrics, or receipts", async () => {
    const store = hostEnabledStore();
    const { runtime } = await readablePageFixture(({
      "0": relationRows([{ name: "hook_events", liveRows: 7, totalBytes: 2_048 }], {
        capturedAt: WEEK_ONE,
        totalRelations: 1
      })
    }));

    const result = await runCycle(store, runtime);

    expect(JSON.stringify(result)).not.toContain(TOKEN_CANARY);
    expect(JSON.stringify(store.snapshot().receipts)).not.toContain(TOKEN_CANARY);
    expect(JSON.stringify(store.snapshot().metricSnapshots)).not.toContain(TOKEN_CANARY);
  });
});

describe("parseCostSnapshotPage defensive guards", () => {
  // `isValidDbCostSnapshotResult` currently makes every one of these unreachable from the governed
  // path — an executed db-cost page is guaranteed well-formed. These assertions pin what the second
  // belt does anyway, so the guard cannot silently rot into a throw or a fabricated empty page if
  // the transport contract ever loosens.
  it.each([
    ["no output at all", {}, /carried no host output/],
    ["a non-object output", { output: "stdout" }, /carried no host output/],
    ["a truncated capture", { output: { truncated: true, stdout: "[]" } }, /truncated/],
    ["missing stdout", { output: { exitCode: 0 } }, /no stdout/],
    ["blank stdout", { output: { stdout: "   " } }, /no stdout/],
    ["a redacted body", { output: { stdout: "[REDACTED]" } }, /not JSON/],
    ["a JSON object instead of an array", { output: { stdout: '{"relation_name":"hook_events"}' } }, /not a JSON array/],
    ["an array carrying a non-object row", { output: { stdout: '[{"relation_name":"a"},7]' } }, /non-object relation row/]
  ])("reports %s as an unreadable page instead of throwing", (_label, envelope, expected) => {
    const parsed = parseCostSnapshotPage(envelope as Record<string, unknown>);
    expect(parsed).toEqual({ error: expect.stringMatching(expected) });
  });

  it("accepts a well-formed page verbatim, including an empty one", () => {
    expect(parseCostSnapshotPage({ output: { stdout: "[]" } })).toEqual({ rows: [] });
    expect(parseCostSnapshotPage({ output: { stdout: '[{"relation_name":"hook_events","total_bytes":8192}]' } }))
      .toEqual({ rows: [{ relation_name: "hook_events", total_bytes: 8192 }] });
  });
});

describe("db-cost-snapshot transport ceiling", () => {
  /**
   * REGRESSION. The governed `db-cost-snapshot-v1` path could not return ANY real relation-cost
   * page. `CliHostCommandRuntimeAdapter.executeClaimed` ran the shipped diagnostics redactor over
   * host-command stdout, and that redactor truncated every string past `MAX_STRING_LENGTH = 800`
   * (`packages/core/src/diagnostics-redaction.ts`). A single `Q10_RELATIONS_P25` row already
   * exceeds that — the statement declares 45 columns — so `isValidDbCostSnapshotResult` saw a
   * mangled body and the finalizer stamped `invalid_db_cost_result`: an approved, correctly
   * resolved, exitCode-0 read that returned nothing and recorded nothing.
   *
   * The cap is a diagnostics *payload size* control, not a security control — the security
   * invariant is the whole-string `[redacted]` collapse that runs BEFORE the slice. It is now
   * scoped away from validated host-command output by `redactHostCommandOutputValue`, while the
   * durable receipt copy is still re-redacted and size-checked in
   * `finalizeClaimedHostCommandExecution`, and the child's raw output is still capped at the
   * descriptor's `outputLimitBytes`.
   *
   * This runs on the SHIPPED redactor, not the identity override the data-carrying tests use, so
   * it fails if the cap is ever re-applied to host-command stdout.
   */
  it("carries a relation row past the 800-character diagnostics cap intact", async () => {
    const store = hostEnabledStore();
    const { runtime } = await fixture(pagedScript({
      "0": relationRows([{ name: "hook_events", liveRows: 100, totalBytes: 100_000_000 }], {
        capturedAt: WEEK_ONE,
        totalRelations: 1
      })
    }));

    const oneRow = JSON.stringify(relationRows([{ name: "hook_events" }], {
      capturedAt: WEEK_ONE,
      totalRelations: 1
    }));
    // Non-vacuity: if a row ever fits under the cap this test proves nothing.
    expect(oneRow.length).toBeGreaterThan(800);

    const result = await runCycle(store, runtime);

    // Every page executes, and the one carrying a row is accepted rather than rejected.
    const pages = result.pages as { handle: string; status: string; rows?: number }[];
    expect(pages.map((page) => page.status)).toEqual([
      "executed", "executed", "executed", "executed", "executed", "executed"
    ]);
    // One relation on a first observation records rows + logical_bytes + growth_budget_pct;
    // the two derivative keys are skipped with a reason until a prior sample exists.
    expect(result).toMatchObject({ recorded: 3 });
    expect(
      store.snapshot().receipts.filter(
        (row) => row.toolName === "hub_invoke_host_command" && row.status === "failed"
      )
    ).toHaveLength(0);
    expect(JSON.stringify(store.snapshot().receipts)).not.toContain("invalid_db_cost_result");

    // The measurement actually landed, which is the whole point of the producer.
    const metrics = entryMetrics(store);
    expect(metrics.length).toBeGreaterThan(0);
    expect(metricValue(store, "lifecycle.entry.logical_bytes", "table:hook_events")).toBe(100_000_000);
    expect(metricValue(store, "lifecycle.entry.rows", "table:hook_events")).toBe(100);
  });
});
