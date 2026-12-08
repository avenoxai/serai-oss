import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import {
  appendMetricSnapshots,
  buildMetricSnapshotBatch,
  computeHubAdoption,
  createReceipt,
  evaluateMetricSnapshotRegressions,
  HUB_ADOPTION_DEFAULT_WINDOW_DAYS,
  listMetricSnapshots,
  METRIC_SNAPSHOT_TOOL,
  normalizeMetricWindowDays,
  resolveWorkspaceTuning,
  sha256,
  type HubStore,
  type BenchExperimentEventRecord,
  type HubAdoptionFreezeProvenance,
  type HubAdoptionInterpretation,
  type HubAdoptionTrend,
  type LedgerWindowCounts,
  type MetricRegression,
  type MetricSnapshotDims,
  type MetricSnapshotSource,
  type UUID
} from "@serai/core";
import { findGitRoot } from "../agent-config.js";
import { CliInputError } from "../cli-problem.js";
import { assertSurface } from "../cli-validators.js";
import { collectHookLatency, hookLatencyMetricRows } from "../hook-latency.js";

type HubAdoptionReadout = {
  version: string;
  funnelVersion?: string;
  scope: { workspaceId: UUID; projectId?: UUID };
  computedAt: string;
  windowDays: number;
  windowStart: string;
  total: HubAdoptionRow;
  byActorSurface: HubAdoptionRow[];
  truncatedRows: number;
  coverage: {
    rows: number;
    window: { start: string; end: string; days: number };
    observedSpan: { oldest: string | null; newest: string | null };
    complete: boolean;
  };
  windowCoverage: {
    source: "store-snapshot";
    truncated: boolean | "unknown";
    hookEvents: { available?: number; considered: number; cap: number; truncated: boolean | "unknown"; hydratedWindow?: number; authoritativeWindow?: number | null; oldestConsideredAt?: string; newestConsideredAt?: string };
    receipts: { available?: number; considered: number; cap: number; truncated: boolean | "unknown"; hydratedWindow?: number; authoritativeWindow?: number | null; oldestConsideredAt?: string; newestConsideredAt?: string };
    effectiveWindowStart?: string;
    effectiveWindowDays?: number;
    note?: string;
  };
  measurementGaps?: string[];
  missingSignals: Array<{ section: string; signal: string; reason: string }>;
  interpretation?: HubAdoptionInterpretation;
  trend?: HubAdoptionTrend | null;
};

type HubAdoptionRow = {
  actorId: UUID | "total";
  surface: string;
  observedToolCalls: number;
  hubRoutedCalls: number;
  bypassEvents: number;
  routedRate?: number | null;
  declinedRate?: number | null;
  bypassByKind: Record<"egress-bash" | "external-mcp" | "destructive-bash" | "credential-bash", number>;
  bypassRate: number | null;
  topBypassCommands: Array<{ commandHead: string; count: number }>;
  topBypassTools: Array<{ toolName: string; count: number }>;
  funnel?: {
    observedDirect: number | null;
    nudgeOffered: number | null;
    routeAttempted: number | null;
    policyAllowed: number | null;
    dispatched: number | null;
    succeeded: number | null;
  };
  missBuckets?: { inexpressible: number; declined: number; unknown: number };
};

export type HubAdoptionCliPayload = HubAdoptionReadout & {
  command: "adoption";
  humanLines: string[];
};

export interface MetricsCommandInput {
  command: string;
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  /** Where `metrics snapshot` reads Claude Code hook transcripts; defaults to this repo and $HOME. */
  hookLatencyRoots?: { projectRoot?: string; homeDir?: string };
}

function formatRate(value: number | null): string {
  return typeof value === "number" ? `${(value * 100).toFixed(1)}%` : "n/a";
}

export function renderHubAdoptionLines(readout: HubAdoptionReadout): string[] {
  const scopeLabel = `${readout.scope.workspaceId}${readout.scope.projectId ? `/${readout.scope.projectId}` : ""}`;
  const funnel = readout.total.funnel ?? {
    observedDirect: readout.total.observedToolCalls,
    nudgeOffered: null,
    routeAttempted: null,
    policyAllowed: null,
    dispatched: null,
    succeeded: readout.total.hubRoutedCalls
  };
  const missBuckets = readout.total.missBuckets ?? { inexpressible: 0, declined: 0, unknown: readout.total.bypassEvents };
  const coverage = readout.coverage;
  const lines = [
    `adoption window=${readout.windowDays}d scope=${scopeLabel} source=${readout.windowCoverage.source}`,
    `coverage: rows=${coverage.rows} window=${coverage.window.start}..${coverage.window.end} (${coverage.window.days}d) observed=${coverage.observedSpan.oldest ?? "n/a"}..${coverage.observedSpan.newest ?? "n/a"} complete=${coverage.complete}`,
    `funnel: observed=${funnel.observedDirect ?? "n/a"} offered=${funnel.nudgeOffered ?? "n/a"} attempted=${funnel.routeAttempted ?? "n/a"} allowed=${funnel.policyAllowed ?? "n/a"} dispatched=${funnel.dispatched ?? "n/a"} succeeded=${funnel.succeeded ?? "n/a"}`,
    `outcomes: routed=${readout.total.hubRoutedCalls} routed_rate=${formatRate(readout.total.routedRate ?? null)} declined=${missBuckets.declined} declined_rate=${formatRate(readout.total.declinedRate ?? null)} bypass=${readout.total.bypassEvents} tagged_bypass_proxy=${formatRate(readout.total.bypassRate)} inexpressible=${missBuckets.inexpressible} unknown=${missBuckets.unknown}`,
    `bypass: egress=${readout.total.bypassByKind["egress-bash"]} external_mcp=${readout.total.bypassByKind["external-mcp"]} destructive=${readout.total.bypassByKind["destructive-bash"]} credential=${readout.total.bypassByKind["credential-bash"]}`
  ];
  const adoptionRatioGaps = readout.measurementGaps?.filter((gap) => gap.startsWith("adoptionRatio:")) ?? [];
  if (readout.interpretation) {
    const { ratio, observation } = readout.interpretation;
    lines.push(`ratio basis: successful governed / (successful governed + expressible direct) = ${ratio.numerator}/${ratio.denominator}; denominator coverage=${formatRate(ratio.denominatorCoverage)} unknown share=${formatRate(ratio.unknownShare)}; ${ratio.status}`);
    lines.push(`hook observation: ${observation.cohortsWithDirectHooks}/${observation.actorSurfaceCohorts} actor/surface cohorts have direct hooks; installation coverage and uncaptured activity=UNKNOWN`);
    lines.push("governance benefit=UNKNOWN: routing observations do not establish authorization correctness, avoided harm, task value or savings");
  }
  if (readout.trend) {
    const trend = readout.trend;
    lines.push(trend.status === "comparable-observations"
      ? `trend: observed routed share ${trend.routedRateDeltaPercentagePoints! >= 0 ? "+" : ""}${trend.routedRateDeltaPercentagePoints!.toFixed(2)}pp versus ${trend.previousWindow.start}..${trend.previousWindow.end}; governance benefit=UNKNOWN`
      : `trend: INCOMPARABLE versus ${trend.previousWindow.start}..${trend.previousWindow.end}; ${trend.breaks.join(", ")}`);
    lines.push(`observed count changes: routed=${trend.countChanges.routed} declined=${trend.countChanges.declined} unknown=${trend.countChanges.unknown} inexpressible=${trend.countChanges.inexpressible}`);
  }
  if (adoptionRatioGaps.length > 0) {
    lines.push(`! ADOPTION RATIO UNAVAILABLE: ${adoptionRatioGaps.join("; ")}`);
  }
  if (readout.windowCoverage.truncated === true) {
    lines.push(`! evidence truncated: ${readout.windowCoverage.note ?? "a feeder hit its row cap; older in-window activity is not counted"}`);
  } else if (readout.windowCoverage.truncated === "unknown") {
    lines.push(`! evidence completeness UNKNOWN: ${readout.windowCoverage.note ?? "authoritative window counts were unavailable"}`);
  }
  if (readout.measurementGaps?.length) lines.push(`measurement gaps: ${readout.measurementGaps.join("; ")}`);
  if (readout.total.topBypassCommands.length) {
    lines.push(`top bypass commands: ${readout.total.topBypassCommands.map((item) => `${item.commandHead}=${item.count}`).join(", ")}`);
  }
  if (readout.total.topBypassTools.length) {
    lines.push(`top bypass tools: ${readout.total.topBypassTools.map((item) => `${item.toolName}=${item.count}`).join(", ")}`);
  }
  for (const row of readout.byActorSurface.slice(0, 8)) {
    lines.push(
      `${String(row.actorId).padEnd(20)} ${row.surface.padEnd(12)} observed=${row.observedToolCalls} hub=${row.hubRoutedCalls} bypass=${row.bypassEvents} routed_rate=${formatRate(row.routedRate ?? null)} tagged_bypass_proxy=${formatRate(row.bypassRate)}`
    );
  }
  if (readout.truncatedRows > 0) lines.push(`... ${readout.truncatedRows} more actor/surface rows`);
  return lines;
}

export function renderHubAdoptionProvenanceLine(provenance: HubAdoptionFreezeProvenance): string {
  const hook = `hook_events=${provenance.hookEvents.hydrated}/${provenance.hookEvents.authoritative ?? "?"}`;
  const receipts = `receipts=${provenance.toolCallReceipts.hydrated}/${provenance.toolCallReceipts.authoritative ?? "?"}`;
  const verdict = provenance.mode === "hydrated-incomplete"
    ? "! hub adoption REFUSED — window incompletely hydrated (routed/bypass rate not frozen)"
    : provenance.mode === "hydrated-complete"
      ? "hub adoption frozen over a complete window"
      : "hub adoption completeness unverified (no authoritative counts)";
  return `hub-adoption provenance [${provenance.windowDays}d ${provenance.windowStart}..${provenance.windowEnd}] ${hook} ${receipts} — ${verdict}`;
}

function resolveCodeVersion(): string | undefined {
  const envVersion = process.env.SERAI_COMMIT?.trim();
  if (envVersion) return envVersion.slice(0, 12);
  const result = spawnSync("git", ["rev-parse", "--short=12", "HEAD"], { cwd: process.cwd(), encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() || undefined : undefined;
}

function parseSource(value: unknown): MetricSnapshotSource {
  const source = value === undefined ? "projection" : String(value);
  if (source !== "projection" && source !== "bench" && source !== "manual") {
    throw new Error("--source must be projection, bench, or manual.");
  }
  return source;
}

function parseDims(value: unknown): MetricSnapshotDims | undefined {
  const entries = Array.isArray(value) ? value : value === undefined ? [] : [value];
  if (entries.length === 0) return undefined;
  const dims: MetricSnapshotDims = {};
  for (const entry of entries) {
    const text = String(entry);
    const separator = text.indexOf("=");
    if (separator <= 0) throw new CliInputError(`--dim must use k=v; got ${text}.`, "INVALID_TOOL_INPUT");
    const key = text.slice(0, separator).trim();
    const raw = text.slice(separator + 1).trim();
    if (!key || !raw) throw new CliInputError(`--dim must use non-empty k=v; got ${text}.`, "INVALID_TOOL_INPUT");
    dims[key] = raw;
  }
  return dims;
}

function canonicalDims(dims: MetricSnapshotDims): string {
  return JSON.stringify(Object.fromEntries(Object.entries(dims).sort(([left], [right]) => left.localeCompare(right))));
}

function numericFlag(value: unknown, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`${name} must be a non-negative number.`);
  return parsed;
}

function parseThresholdOverrides(value: unknown): Record<string, number> {
  const entries = Array.isArray(value) ? value : value === undefined ? [] : [value];
  const overrides: Record<string, number> = {};
  for (const entry of entries) {
    const text = String(entry);
    const separator = text.lastIndexOf("=");
    if (separator <= 0) throw new CliInputError(`--threshold must use metric=drop; got ${text}.`, "INVALID_TOOL_INPUT");
    const key = text.slice(0, separator).trim();
    const drop = Number(text.slice(separator + 1));
    if (!key || !Number.isFinite(drop) || drop < 0) {
      throw new CliInputError(`--threshold must use a metric key/prefix and non-negative drop; got ${text}.`, "INVALID_TOOL_INPUT");
    }
    overrides[key] = drop;
  }
  return overrides;
}

async function readBenchExperimentEventsForWindow(
  store: HubStore,
  workspaceId: UUID,
  since: string
): Promise<BenchExperimentEventRecord[]> {
  const pageSize = 1000;
  const byId = new Map<string, BenchExperimentEventRecord>();
  let cursor = since;
  for (let pageNumber = 0; pageNumber < 100; pageNumber += 1) {
    const page = await store.listBenchExperimentEvents({ workspaceId, since: cursor, limit: pageSize });
    const sizeBefore = byId.size;
    for (const event of page) byId.set(event.id, event);
    if (page.length < pageSize) return [...byId.values()];
    const nextCursor = page.at(-1)!.at;
    if (nextCursor <= cursor || byId.size === sizeBefore) {
      throw new Error("bench experiment event pagination could not advance without truncating the metric snapshot");
    }
    // `since` is inclusive. The next page repeats the tail timestamp, and id de-duplication
    // preserves all rows while allowing subsequent timestamps through.
    cursor = nextCursor;
  }
  throw new Error("bench experiment event pagination exceeded 100 pages; refusing a truncated metric snapshot");
}

function renderRegressionTable(regressions: readonly MetricRegression[]): string[] {
  if (regressions.length === 0) return ["metric guard: no regressions"];
  return [
    "metric guard: regressions detected",
    "metric                         window   dims                                     previous       current          drop     threshold",
    ...regressions.map((item) => {
      const dims = canonicalDims(item.dims);
      return `${item.metricKey.padEnd(30)} ${item.window.padEnd(8)} ${dims.padEnd(40)} ${String(item.previous).padStart(10)} ${String(item.current).padStart(12)} ${String(item.drop).padStart(12)} ${String(item.threshold).padStart(12)}`;
    })
  ];
}

export async function handleMetricsCommand(input: MetricsCommandInput): Promise<Record<string, unknown>> {
  const { command, flags, runtimeStore, workspaceId, projectId } = input;
  if (command === "adoption") {
    const requestedWindowDays = typeof flags.days === "number" ? flags.days : undefined;
    const windowDays = requestedWindowDays !== undefined && Number.isFinite(requestedWindowDays) && requestedWindowDays > 0
      ? Math.floor(requestedWindowDays)
      : HUB_ADOPTION_DEFAULT_WINDOW_DAYS;
    const now = new Date().toISOString();
    const since = new Date(Date.parse(now) - windowDays * 24 * 60 * 60 * 1000).toISOString();
    const previousEnd = new Date(Date.parse(since) - 1).toISOString();
    const previousStart = new Date(Date.parse(previousEnd) - windowDays * 24 * 60 * 60 * 1000).toISOString();
    const countWindow = async (start: string, end: string): Promise<LedgerWindowCounts | undefined> => {
      try {
        return await runtimeStore.countLedgerWindow({ workspaceId, projectId, since: start, until: end });
      } catch {
        // Retained observations still display; a comparable trend requires both count proofs.
        return undefined;
      }
    };
    const [windowAuthorityCounts, previousAuthorityCounts] = await Promise.all([
      countWindow(since, now), countWindow(previousStart, previousEnd)
    ]);
    const snapshot = runtimeStore.snapshot();
    const comparisonBaseline = computeHubAdoption(snapshot, { workspaceId, projectId }, {
      windowDays, now: previousEnd, windowAuthorityCounts: previousAuthorityCounts, catalogAvailable: false
    });
    const readout = computeHubAdoption(snapshot, { workspaceId, projectId }, {
      windowDays,
      now,
      topN: typeof flags.topN === "number" ? flags.topN : undefined,
      windowAuthorityCounts,
      comparisonBaseline,
      // This command deliberately hydrates only kernel, host and receipts. Absence of the
      // catalog is unknown evidence, not proof that an external call was inexpressible, and
      // core refuses the ratio while such a call is in the window.
      catalogAvailable: false
    });
    return {
      command: "adoption",
      ...readout,
      humanLines: renderHubAdoptionLines(readout)
    } satisfies HubAdoptionCliPayload;
  }

  if (command === "metrics:snapshot") {
    if (!input.actorId) throw new Error("metrics snapshot requires an actor.");
    const tuning = await resolveWorkspaceTuning(runtimeStore, workspaceId);
    const source = parseSource(flags.source);
    if (source !== "projection") {
      throw new Error("metrics snapshot freezes computed projections; --source must be projection.");
    }
    const now = typeof flags.now === "string" ? flags.now : new Date().toISOString();
    // Normalize once so the count window, the bench-events read window, and the projection window
    // are the SAME (a sub-day --days used to floor to 0 and empty both reads).
    const windowDays = normalizeMetricWindowDays(typeof flags.days === "number" ? flags.days : undefined);
    const nowMs = Date.parse(now);
    if (!Number.isFinite(nowMs)) throw new Error(`Metric snapshot batch now is invalid: ${now}.`);
    const since = new Date(nowMs - windowDays * 24 * 60 * 60 * 1000).toISOString();
    // Completeness gate: fetch authoritative store-side counts for the hub-adoption window BEFORE
    // freezing, so a partially hydrated snapshot cannot bake in a wrong routed/bypass rate.
    const windowAuthorityCounts = await runtimeStore.countLedgerWindow({ workspaceId, projectId, since, until: now });
    // bench_experiment_events intentionally do not hydrate into HubDataset. Read the bounded
    // append-only stream explicitly and let the pure projection enforce project/window scope.
    const benchEvents = await readBenchExperimentEventsForWindow(runtimeStore, workspaceId, since);
    const codeVersion = typeof flags.codeVersion === "string" ? flags.codeVersion : resolveCodeVersion();
    const runRef = typeof flags.runId === "string" ? flags.runId : undefined;
    const batch = buildMetricSnapshotBatch(runtimeStore, { workspaceId, projectId }, {
      now,
      windowDays,
      codeVersion,
      tuningVersion: tuning.tuningVersion,
      runRef,
      source,
      healthTuning: tuning,
      benchEvents,
      windowAuthorityCounts
    });
    // HOOK-LATENCY-METRIC (GPT0916-36-D1): hook wall time is a published series that may go red,
    // not doctor-only text. It is measured on THIS host from Claude Code's transcripts over the same
    // window, and rides the batch as extra rows: no new flag, no new top-level JSON key.
    const hookLatencyCwd = process.cwd();
    const hookLatency = collectHookLatency({
      projectRoot: input.hookLatencyRoots?.projectRoot ?? findGitRoot(hookLatencyCwd) ?? hookLatencyCwd,
      homeDir: input.hookLatencyRoots?.homeDir ?? homedir(),
      nowMs,
      windowDays
    });
    const recordedAt = new Date(nowMs).toISOString();
    const rows = [
      ...batch.rows,
      ...hookLatencyMetricRows(hookLatency).map((row) => ({
        ...row, recordedAt, codeVersion, tuningVersion: tuning.tuningVersion, runRef
      }))
    ];
    const provenance = batch.hubAdoptionProvenance;
    const dryRun = flags.dryRun === true;
    const snapshots = dryRun ? [] : appendMetricSnapshots(runtimeStore, { workspaceId, projectId }, rows);
    const receipt = dryRun ? undefined : runtimeStore.appendReceipt(createReceipt({
      workspaceId,
      projectId,
      actorId: input.actorId,
      toolName: METRIC_SNAPSHOT_TOOL,
      riskLevel: "write",
      status: "executed",
      outputHash: sha256(snapshots),
      input: { source, rowCount: snapshots.length, skippedCount: batch.skipped.length, hubAdoptionProvenance: provenance },
      // metadata is the durable READABLE channel (input is only hashed): window bounds, hydrated-vs-
      // authoritative input counts, and the completeness mode the routed/bypass rate was frozen under.
      metadata: { rowCount: snapshots.length, skippedCount: batch.skipped.length, hubAdoptionProvenance: provenance }
    }));
    return {
      command,
      dryRun,
      rows: dryRun ? rows : snapshots,
      skipped: batch.skipped,
      hubAdoptionProvenance: provenance,
      receipt,
      humanLines: [
        `metric snapshot: ${dryRun ? "dry-run" : "persisted"} rows=${dryRun ? rows.length : snapshots.length} skipped=${batch.skipped.length}`,
        renderHubAdoptionProvenanceLine(provenance)
      ]
    };
  }

  if (command === "metrics:guard") {
    const snapshots = listMetricSnapshots(runtimeStore, { workspaceId, projectId }, { limit: -1 });
    const regressions = evaluateMetricSnapshotRegressions(snapshots, {
      benchHubLiftDropPp: numericFlag(flags.benchDrop, 10, "--benchDrop"),
      healthDrop: numericFlag(flags.healthDrop, 0.05, "--healthDrop"),
      overrides: parseThresholdOverrides(flags.threshold)
    });
    let scratchpad;
    if (regressions.length > 0) {
      if (!input.actorId) throw new Error("metrics guard requires an actor to record regressions in scratchpad.");
      const result = runtimeStore.createScratchpadNote({
        dataset: runtimeStore.snapshot(),
        workspaceId,
        projectId,
        actorId: input.actorId,
        surface: assertSurface(String(flags.surface)),
        kind: "friction",
        area: "metrics:guard",
        title: `Metric regressions detected (${regressions.length})`,
        body: regressions.map((item) =>
          `${item.metricKey} [${item.window}] ${canonicalDims(item.dims)} dropped ${item.drop} (threshold ${item.threshold}; ${item.previous} -> ${item.current})`
        ).join("\n"),
        metadata: { regressions }
      });
      scratchpad = { note: result.record, receipt: result.receipt };
      process.exitCode = 1;
    }
    return {
      command,
      passed: regressions.length === 0,
      regressions,
      scratchpad,
      humanLines: renderRegressionTable(regressions)
    };
  }

  if (command === "metrics:trend") {
    const metricKey = typeof flags.metric === "string" ? flags.metric.trim() : "";
    if (!metricKey) throw new Error("metrics trend requires --metric <key>.");
    const rows = listMetricSnapshots(runtimeStore, { workspaceId, projectId }, {
      metricKey,
      dims: parseDims(flags.dim),
      window: typeof flags.window === "string" ? flags.window : undefined,
      limit: typeof flags.limit === "number" ? flags.limit : undefined
    });
    const series = rows.map((row, index) => ({
      ...row,
      delta: index + 1 < rows.length ? Number((row.value - rows[index + 1]!.value).toFixed(12)) : null
    }));
    return {
      command,
      metricKey,
      series,
      humanLines: series.length === 0
        ? [`metric trend: ${metricKey} — no snapshots`]
        : series.map((row) => `${row.recordedAt} value=${row.value} delta=${row.delta === null ? "n/a" : row.delta}`)
    };
  }

  throw new Error(`Unsupported metrics command: ${command}`);
}
