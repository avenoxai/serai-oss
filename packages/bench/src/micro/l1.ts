import { readFileSync } from "node:fs";
import {
  createBufferingBenchTraceCollector,
  type BenchTraceRecord,
  type RetrievalUsageRecord,
  type SkillUsageRecord,
  type ToolCallReceipt
} from "@serai/core";
import { computeL1Metrics, type BenchL1Metrics, type BenchSessionBundle } from "../l1.js";
import { buildMicroFrame, microDataset, MICRO_TASK_SET } from "./tasks.js";

/**
 * SystemEval L1 has two deterministic lanes:
 * - `measureL1WiringMicroBench` keeps the original demo-dataset trace wiring guard.
 * - `measureL1MicroBench` evaluates floors against a frozen rich replay fixture with
 *   retrieval usage, helped skill usage, and frame traces.
 *
 * The rich replay makes L1 load-bearing in the inner perf gate without waiting on a
 * live bench-l2 run. The demo wiring lane stays because it proves current frame
 * compilation still emits the trace families L1 consumes.
 */

type L1FloorRateKey = "neverUsedRate" | "hintHitRate" | "badHintRate";

export type L1FloorReadyMetrics = Omit<BenchL1Metrics, L1FloorRateKey> & Record<L1FloorRateKey, number>;

export interface L1MicroBenchResult<TMetrics extends BenchL1Metrics = BenchL1Metrics> {
  metrics: TMetrics;
  traceCount: number;
  byKind: Record<string, number>;
  /** Total ranked-candidate OBSERVATIONS summed across all retrieval.rank traces
   * (not distinct ids — a source seen in two traces counts twice). */
  rankCandidateObservations: number;
  /** Total SELECTED candidate observations summed across rank traces. */
  selectedItemObservations: number;
}

interface L1RichReplayFixture {
  schemaVersion: "serai.l1-rich-replay.v1";
  sessionRef: string;
  traces: BenchTraceRecord[];
  retrievalUsage: RetrievalUsageRecord[];
  skillUsage: SkillUsageRecord[];
  receipts: ToolCallReceipt[];
}

const RICH_REPLAY_FIXTURE_URL = new URL("../../corpus/perf/l1-rich-replay-v1/fixture.json", import.meta.url);

function readRichReplayFixture(): L1RichReplayFixture {
  const raw = JSON.parse(readFileSync(RICH_REPLAY_FIXTURE_URL, "utf8"));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("L1 rich replay fixture must be an object");
  const fixture = raw as Partial<L1RichReplayFixture>;
  if (fixture.schemaVersion !== "serai.l1-rich-replay.v1") throw new Error("L1 rich replay fixture schema mismatch");
  if (typeof fixture.sessionRef !== "string" || fixture.sessionRef.length === 0) throw new Error("L1 rich replay fixture sessionRef missing");
  if (!Array.isArray(fixture.traces) || !Array.isArray(fixture.retrievalUsage) || !Array.isArray(fixture.skillUsage) || !Array.isArray(fixture.receipts)) {
    throw new Error("L1 rich replay fixture arrays missing");
  }
  return {
    schemaVersion: fixture.schemaVersion,
    sessionRef: fixture.sessionRef,
    traces: fixture.traces,
    retrievalUsage: fixture.retrievalUsage,
    skillUsage: fixture.skillUsage,
    receipts: fixture.receipts
  };
}

function summarizeL1Bundle(bundle: BenchSessionBundle): L1MicroBenchResult {
  const byKind: Record<string, number> = {};
  let rankCandidateObservations = 0;
  let selectedItemObservations = 0;
  for (const trace of bundle.traces) {
    byKind[trace.decisionKind] = (byKind[trace.decisionKind] ?? 0) + 1;
    if (trace.payload.kind === "retrieval.rank") {
      rankCandidateObservations += trace.payload.candidates.length;
      selectedItemObservations += trace.payload.candidates.filter((candidate) => candidate.selected === true).length;
    }
  }

  const metrics = computeL1Metrics(bundle);
  return { metrics, traceCount: bundle.traces.length, byKind, rankCandidateObservations, selectedItemObservations };
}

function requireFloorRates(metrics: BenchL1Metrics): L1FloorReadyMetrics {
  const floorRateKeys: L1FloorRateKey[] = ["neverUsedRate", "hintHitRate", "badHintRate"];
  const missing = floorRateKeys.filter((key) => metrics[key] === undefined);
  if (missing.length > 0) {
    throw new Error(`L1 rich replay fixture has insufficient floor data for: ${missing.join(", ")}`);
  }
  return metrics as L1FloorReadyMetrics;
}

/** Build every micro-task frame with a deterministic trace collector. */
export function measureL1WiringMicroBench(): L1MicroBenchResult {
  const dataset = microDataset();
  const traces: BenchTraceRecord[] = [];
  let id = 0;
  for (const task of MICRO_TASK_SET) {
    const collector = createBufferingBenchTraceCollector({
      sessionRef: "l1_micro_wiring",
      idFactory: () => `l1_${id++}`,
      random: () => 0
    });
    buildMicroFrame(dataset, task, collector);
    traces.push(...collector.drain());
  }

  return summarizeL1Bundle({
    sessionRef: "l1_micro_wiring",
    traces,
    retrievalUsage: [],
    skillUsage: [],
    receipts: []
  });
}

/** Evaluate L1 floors against the frozen rich replay fixture. */
export function measureL1MicroBench(): L1MicroBenchResult<L1FloorReadyMetrics> {
  const fixture = readRichReplayFixture();
  const result = summarizeL1Bundle({
    sessionRef: fixture.sessionRef,
    traces: fixture.traces,
    retrievalUsage: fixture.retrievalUsage,
    skillUsage: fixture.skillUsage,
    receipts: fixture.receipts
  });
  return { ...result, metrics: requireFloorRates(result.metrics) };
}
