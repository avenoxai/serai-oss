import { JsonlHubStore } from "@serai/core/store/jsonl";
import { SqliteHubStore } from "@serai/core/store/sqlite";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createDemoDataset, createEmptyDataset, createReceipt, evaluateHookEvent, evaluateToolPolicy,
  findHarnessProfile, getDefaultPolicyEngine, hashReceipt, sha256,
  type HookEvaluationInput, type PolicyDecision, type SeatRole, type ToolCallReceipt, type ToolCatalogEntry
} from "@serai/core";
import { MICRO_FROZEN_NOW, withFrozenClock } from "../micro/clock.js";
import { measureLatencyMicroBench } from "../micro/latency.js";
import { microDataset } from "../micro/tasks.js";
import { metric, type MeasureProbe, type SystemMeasureReport } from "./report.js";

export type MeasureConfiguration = SystemMeasureReport["configuration"];
const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" } as const;

export function measureGovernance(): MeasureProbe {
  const tool: ToolCatalogEntry = {
    id: "system_measure_read", ...SCOPE, scope: "project", provider: "native", name: "measure.read",
    namespace: "measure", description: "Offline fixture", riskLevel: "read", requiresApproval: false, inputSchema: {}
  };
  const cases: Array<{ id: string; tool?: ToolCatalogEntry; role?: SeatRole; approved?: boolean; owner?: boolean; resourceWrite?: boolean; expected: PolicyDecision }> = [
    { id: "owner-read", tool, role: "owner", expected: "allow" },
    { id: "viewer-read", tool, role: "viewer", expected: "allow" },
    { id: "missing-tool", role: "owner", expected: "block" },
    { id: "missing-seat", tool, expected: "block" },
    { id: "viewer-write", resourceWrite: true, role: "viewer", expected: "block" },
    { id: "owner-write", tool: { ...tool, riskLevel: "write" }, role: "owner", expected: "needs_approval" },
    { id: "approved-write", tool: { ...tool, riskLevel: "write" }, role: "owner", approved: true, expected: "allow" },
    { id: "external", tool: { ...tool, riskLevel: "external" }, role: "owner", expected: "needs_approval" },
    { id: "destructive", tool: { ...tool, riskLevel: "destructive" }, role: "owner", expected: "needs_approval" },
    { id: "owner-elevation-missing", tool, role: "owner", owner: true, expected: "block" }
  ];
  const outcomes = cases.map(entry => {
    // Seat write authority belongs to the non-tool resource action; tool execute policy alone
    // admits registered calls to the approval gate, so it is not a write-permission check.
    const result = entry.resourceWrite
      ? getDefaultPolicyEngine().evaluate({ ...SCOPE, surface: "codex", actorRole: entry.role,
        resource: { kind: "Memory", id: "measurement-memory", workspaceId: SCOPE.workspaceId }, actionFamily: "write" })
      : evaluateToolPolicy({ ...SCOPE, surface: "codex", tool: entry.tool, actorRole: entry.role,
        approvalPresent: entry.approved, ownerLevelAction: entry.owner });
    const consistent = result.decision === entry.expected &&
      result.executeWithoutApprovalAllowed === (entry.resourceWrite ? undefined : result.decision === "allow" && !entry.approved) &&
      result.executeAllowed === (result.decision !== "block");
    return { id: entry.id, expected: entry.expected, observed: result.decision, consistent, engineFailure: result.reasonCode === "engine_failure" };
  });
  return { id: "governance.decisions", fixtureDigest: sha256({ version: 1, cases }),
    status: outcomes.every(row => row.consistent && !row.engineFailure) ? "PASS" : "FAIL",
    metrics: [metric("correct_rate", outcomes.filter(row => row.consistent && !row.engineFailure).length / cases.length, "ratio", "higher", cases.length),
      ...outcomes.map(row => metric(`${row.id}.correct`, row.consistent && !row.engineFailure ? 1 : 0, "ratio", "higher", 1))],
    evidence: { cases: outcomes, execution: "policy-only; no tool executes" } };
}

function receipt(index: number): ToolCallReceipt {
  return withFrozenClock(MICRO_FROZEN_NOW, () => createReceipt({
    id: `receipt_system_measure_${index}`, ...SCOPE, sessionId: "session_system_measure",
    toolName: "measure.read", riskLevel: "read", status: "executed", input: { index }, idempotencyKey: `measurement-${index}`
  }));
}

export function receiptChainIsValid(receipts: ToolCallReceipt[]): boolean {
  if (receipts.length === 0) return false;
  let previous: string | undefined;
  return receipts.every((row, index) => {
    const { receiptHash, ...body } = row;
    const valid = row.sequence === index + 1 && row.previousReceiptHash === previous && hashReceipt(body) === receiptHash;
    previous = receiptHash;
    return valid;
  });
}

function percentile(samples: number[], fraction: number): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.ceil(fraction * sorted.length) - 1]!;
}

export function measureStore(kind: "jsonl" | "sqlite", configuration: MeasureConfiguration): MeasureProbe {
  const directory = mkdtempSync(join(tmpdir(), "serai-system-measure-"));
  const file = join(directory, kind === "sqlite" ? "hub.sqlite" : "hub.jsonl");
  const stores: SqliteHubStore[] = [];
  const open = () => {
    const seed = createDemoDataset();
    if (kind === "jsonl") return new JsonlHubStore(seed, file);
    const store = new SqliteHubStore(seed, file);
    stores.push(store);
    return store;
  };
  try {
    const start = performance.now();
    const store = open();
    const openMs = performance.now() - start;
    const samples: number[] = [];
    for (let index = 0; index < configuration.storeReceipts; index++) {
      const row = receipt(index);
      const tick = performance.now();
      store.appendReceipt(row);
      samples.push(performance.now() - tick);
    }
    const duplicates = store.snapshot().receipts.length;
    store.appendReceipt(receipt(0));
    const deduplicated = store.snapshot().receipts.length === duplicates;
    if (store instanceof SqliteHubStore) store.close();
    const reopenStart = performance.now();
    const reopened = open();
    const reopenMs = performance.now() - reopenStart;
    const readTimes: number[] = [];
    let loaded: ToolCallReceipt[] = [];
    for (let index = 0; index < configuration.timingIterations; index++) {
      const tick = performance.now();
      loaded = reopened.snapshot().receipts.filter(row => row.sessionId === "session_system_measure");
      readTimes.push(performance.now() - tick);
    }
    const chainValid = receiptChainIsValid(loaded);
    const fixtureDigest = sha256({ version: 1, kind, seed: createDemoDataset(), configuration });
    return {
      id: `store.${kind}`, fixtureDigest,
      status: loaded.length === configuration.storeReceipts && chainValid && deduplicated ? "PASS" : "FAIL",
      metrics: [
        metric("open", openMs, "ms", "lower", 1),
        metric("append_p50", percentile(samples, 0.5), "ms", "lower", samples.length),
        metric("append_p95", percentile(samples, 0.95), "ms", "lower", samples.length),
        metric("reopen", reopenMs, "ms", "lower", 1),
        metric("snapshot_read_p95", percentile(readTimes, 0.95), "ms", "lower", readTimes.length),
        metric("journal_bytes", statSync(file).size, "bytes", "informational", 1),
        metric("roundtrip_receipts", loaded.length, "count", "higher", configuration.storeReceipts),
        metric("valid_chain", chainValid ? 1 : 0, "ratio", "higher", loaded.length || 1),
        metric("idempotency", deduplicated ? 1 : 0, "ratio", "higher", 1)
      ],
      evidence: { workload: "fresh demo seed, sequential durable receipt append, duplicate, close/reopen, warm snapshot reads",
        chainValid, deduplicated, expectedReceipts: configuration.storeReceipts, seedReceipts: createDemoDataset().receipts.length,
        readBoundary: "snapshot projection, not a SQL indexed query", timing: "wall-clock performance.now; fixture dates frozen" }
    };
  } finally {
    for (const store of stores) { try { store.close(); } catch { /* already closed */ } }
    rmSync(directory, { recursive: true, force: true });
  }
}

export function measureReceiptIntegrity(): MeasureProbe {
  const directory = mkdtempSync(join(tmpdir(), "serai-system-receipts-"));
  try {
    const file = join(directory, "tamper.jsonl");
    const store = new JsonlHubStore(createEmptyDataset(), file);
    store.appendReceipt(receipt(0));
    store.appendReceipt(receipt(1));
    const valid = receiptChainIsValid(store.snapshot().receipts);
    const modified = structuredClone(store.snapshot().receipts);
    modified[0]!.toolName = "measure.tampered";
    const changedHashDetected = !receiptChainIsValid(modified);
    const lines = readFileSync(file, "utf8").trimEnd().split("\n");
    const event = JSON.parse(lines[0]!) as { record: ToolCallReceipt };
    event.record.toolName = "measure.tampered";
    lines[0] = JSON.stringify(event);
    writeFileSync(file, `${lines.join("\n")}\n`);
    let replayRejected = false;
    try { new JsonlHubStore(createEmptyDataset(), file); }
    catch (error) { replayRejected = error instanceof Error && /receipt.*hash|hash.*receipt/i.test(error.message); }
    const cases = { valid, changedHashDetected, replayRejected };
    return { id: "receipts.integrity", fixtureDigest: sha256({ version: 1, receipts: [receipt(0), receipt(1)], cases: Object.keys(cases) }),
      status: Object.values(cases).every(Boolean) ? "PASS" : "FAIL",
      metrics: [metric("correct_rate", Object.values(cases).filter(Boolean).length / 3, "ratio", "higher", 3)], evidence: { cases,
        limitation: "unkeyed hashes do not detect deletion of a ledger suffix or a privileged writer re-signing history" } };
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

export function measureContextLatency(configuration: MeasureConfiguration): MeasureProbe {
  const dataset = microDataset();
  const result = measureLatencyMicroBench({ dataset, iterations: configuration.timingIterations, warmup: configuration.warmup });
  return { id: "context.latency", fixtureDigest: sha256({ version: 1, dataset, configuration, scenario: result.scenario }), status: "PASS",
    metrics: [metric("warm_p50", result.p50Ms, "ms", "lower", result.iterations), metric("warm_p95", result.p95Ms, "ms", "lower", result.iterations)],
    evidence: { ...result, boundary: "warm in-process bundle+frame; excludes process start, hydration and remote providers" } };
}

export async function measureHooks(root: string, configuration: MeasureConfiguration): Promise<MeasureProbe> {
  // Read the authoritative CLI budget table through a host seam; bench build stays inside its package.
  const module = await import(pathToFileURL(join(root, "apps/cli/src/hook-budgets.ts")).href) as {
    HOOK_EVENT_BUDGETS: Record<string, { internalMs: number; harnessTimeoutSec: number }>
  };
  const events = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"] as const;
  const inputs: HookEvaluationInput[] = events.map(eventName => ({ ...SCOPE, surface: "codex", sessionId: "system_measure_hook", eventName,
    task: "Read the Serai architecture", toolName: "hub_get_context", toolInput: {}, noSkillReason: "Offline fixture" }));
  const outcomes = inputs.map(input => {
    const eventName = input.eventName;
    const budget = module.HOOK_EVENT_BUDGETS[eventName];
    if (!budget || !Number.isFinite(budget.internalMs) || budget.internalMs <= 0) throw new Error("Hook budget unavailable");
    const samples: number[] = [];
    let observedDecision: string | undefined;
    for (let index = 0; index < configuration.warmup + configuration.timingIterations; index++) {
      const dataset = createDemoDataset();
      if (!findHarnessProfile(dataset, input)) throw new Error("Fixture harness profile missing");
      const elapsed = withFrozenClock(MICRO_FROZEN_NOW, () => {
        const tick = performance.now();
        const result = evaluateHookEvent(dataset, input);
        observedDecision = result.decision;
        return performance.now() - tick;
      });
      if (index >= configuration.warmup) samples.push(elapsed);
    }
    return { eventName, budgetMs: budget.internalMs, p50Ms: percentile(samples, 0.5), p95Ms: percentile(samples, 0.95),
      deadlineExceeds: samples.filter(value => value > budget.internalMs).length, observedDecision };
  });
  return { id: "hooks.core-latency", fixtureDigest: sha256({ version: 1, seed: createDemoDataset(), inputs, configuration,
    budgets: events.map(event => [event, module.HOOK_EVENT_BUDGETS[event]]) }),
    status: outcomes.every(row => row.deadlineExceeds === 0) ? "PASS" : "FAIL",
    metrics: outcomes.flatMap(row => [
      metric(`${row.eventName}.p50`, row.p50Ms, "ms", "lower", configuration.timingIterations),
      metric(`${row.eventName}.p95`, row.p95Ms, "ms", "lower", configuration.timingIterations),
      metric(`${row.eventName}.budget_fraction`, row.p95Ms / row.budgetMs, "ratio", "informational", configuration.timingIterations),
      metric(`${row.eventName}.deadline_exceeds`, row.deadlineExceeds, "count", "lower", configuration.timingIterations)
    ]), evidence: { events: outcomes, boundary: "core evaluation only; excludes installed launcher, auth, store hydration, persistence and host timeout enforcement" } };
}
