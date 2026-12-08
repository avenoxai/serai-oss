import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import {
  buildL2PairedBatteryArtifact,
  type L2PairedBatteryArtifact,
  type L2RunReport,
  type L2TaskSpec
} from "@serai/bench";

import { loadL2BatteryWithManifestForCli } from "./run.js";

export interface L2FrameCorpusIdentity {
  version: string;
  corpusHash: string;
  taskIds: string[];
}

export interface L2PairedBatteryRunnerInput {
  batteryDir: string;
  baselineReportPath: string;
  frameReportPath: string;
  outPath?: string;
  now?: () => string;
  loadCorpusIdentity?: (batteryDir: string) => Promise<L2FrameCorpusIdentity>;
  loadReport?: (path: string, label: string) => L2RunReport;
}

export async function loadL2FrameCorpusIdentity(batteryDir: string): Promise<L2FrameCorpusIdentity> {
  if (!existsSync(batteryDir)) {
    throw new Error(`bench-l2 frame relevance fixtures not found: ${batteryDir}`);
  }
  const { tasks, manifest } = await loadL2BatteryWithManifestForCli(batteryDir);
  if (tasks.length === 0) {
    throw new Error(`bench-l2 frame relevance fixtures are empty: ${batteryDir}`);
  }
  return {
    version: manifest.name,
    corpusHash: manifest.digest,
    taskIds: tasks.map((task: L2TaskSpec) => task.taskId).sort()
  };
}

export function loadL2RunReportFile(path: string, label: string): L2RunReport {
  if (!existsSync(path)) throw new Error(`${label} not found: ${path}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`${label} is not readable JSON (${path}): ${(error as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} must contain one L2 report object (${path}).`);
  }
  const report = parsed as Partial<L2RunReport>;
  if (
    typeof report.runId !== "string"
    || typeof report.seed !== "number"
    || !Number.isSafeInteger(report.seed)
    || !Array.isArray(report.cells)
    || !Array.isArray(report.arms)
  ) {
    throw new Error(`${label} is not an L2 run report (${path}).`);
  }
  return parsed as L2RunReport;
}

export async function runL2PairedBattery(
  input: L2PairedBatteryRunnerInput
): Promise<L2PairedBatteryArtifact> {
  const corpus = await (input.loadCorpusIdentity ?? loadL2FrameCorpusIdentity)(input.batteryDir);
  const loadReport = input.loadReport ?? loadL2RunReportFile;
  const baseline = loadReport(input.baselineReportPath, "bench-l2 paired baseline report");
  const frameRelevance = loadReport(input.frameReportPath, "bench-l2 paired frame-relevance report");
  const artifact = buildL2PairedBatteryArtifact({
    baseline,
    frameRelevance,
    generatedAt: input.now?.() ?? new Date().toISOString(),
    expectedCorpusHash: corpus.corpusHash,
    expectedTaskIds: corpus.taskIds
  });

  if (input.outPath) {
    mkdirSync(dirname(input.outPath), { recursive: true });
    writeFileSync(input.outPath, `${JSON.stringify(artifact, null, 2)}\n`, "utf8");
  }
  return artifact;
}
