import { replaySystemEvalArtifact } from "../system-eval/history-contract.js";
import { readSystemMeasureReport } from "./report.js";
import { bytesDigest, readEvidenceBytes } from "./storage.js";

/** One authority for system report structure, metadata, health and comparison consistency. */
export function readSystemMeasureFile(path: string, maxBytes = 8 * 1024 * 1024) {
  return readSystemMeasureReport(JSON.parse(readEvidenceBytes(path, maxBytes).toString("utf8")));
}

export interface NativeSystemEvalArtifact {
  status: "READABLE" | "UNAVAILABLE";
  source: string;
  sha256: string | null;
  reported: Record<string, unknown> | null;
  replay: ReturnType<typeof replaySystemEvalArtifact> | null;
  warnings: string[];
  releaseQualification: "NOT_EVALUATED";
  agentTaskBenefit: "UNKNOWN";
}
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === "string");

/** Native artifacts are readable context; they cannot fill missing offline worker obligations. */
export function readNativeSystemEvalArtifact(path: string, maxBytes = 8 * 1024 * 1024): NativeSystemEvalArtifact {
  const result: NativeSystemEvalArtifact = { status: "UNAVAILABLE", source: path, sha256: null, reported: null, replay: null,
    warnings: [], releaseQualification: "NOT_EVALUATED", agentTaskBenefit: "UNKNOWN" };
  try {
    const bytes = readEvidenceBytes(path, maxBytes); result.sha256 = bytesDigest(bytes);
    const value: unknown = JSON.parse(bytes.toString("utf8"));
    if (!record(value) || value.schemaVersion !== "serai.system-eval-report.v1" || !record(value.verdict) ||
        !record(value.provenance) || !record(value.provenance.git) || !record(value.admission) ||
        value.admission.schemaVersion !== "serai.system-eval-admission.v1" || typeof value.admission.complete !== "boolean" ||
        !strings(value.admission.limits) || !strings(value.admission.unmetObligations) || !Array.isArray(value.admission.obligations) ||
        !["missingAxes", "missingFloors", "floorViolations"].every(key => strings(value[key])) ||
        !["inputConflicts", "inputFreshnessWarnings", "inputCoverageWarnings", "axes"].every(key => Array.isArray(value[key])) ||
        !["steering", "candidate", "release"].includes(String(value.verdict.mode)) || !strings(value.verdict.reasons) ||
        typeof value.commitReady !== "boolean" || typeof value.floorsOk !== "boolean" ||
        !Number.isFinite(value.diagnosticScore) || !(value.score === null || typeof value.score === "number" && Number.isFinite(value.score))) {
      throw new Error("Malformed native SystemEval report");
    }
    const replay = replaySystemEvalArtifact(value);
    if (replay.status !== "REPLAYED") throw new Error("Native observation binding failed");
    return { ...result, status: "READABLE", reported: value, replay,
      warnings: ["Native values, missing evidence and admission limits are preserved. Source obligations have not been independently re-admitted here.",
        "Matching commit metadata does not establish current input identity or refresh the original observation time."] };
  } catch { return { ...result, warnings: ["Native artifact is missing, malformed, unbound or outside the read budget."] }; }
}
