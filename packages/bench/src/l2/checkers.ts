import type { L2CheckResult, L2Checker, L2TaskSpec } from "./types.js";
import { resolveChecker } from "./battery.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeResult(value: unknown): L2CheckResult {
  if (!isRecord(value)) {
    return { success: false, evidence: ["checker returned a non-object result"] };
  }
  if (typeof value.success !== "boolean") {
    return { success: false, evidence: ["checker result success must be boolean"] };
  }
  if (!Array.isArray(value.evidence) || !value.evidence.every((entry) => typeof entry === "string")) {
    return { success: false, evidence: ["checker result evidence must be string[]"] };
  }
  return { success: value.success, evidence: value.evidence };
}

function formatThrown(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}

export async function runL2Checker(checker: L2Checker, workdir: string): Promise<L2CheckResult> {
  try {
    return normalizeResult(await checker(workdir));
  } catch (error) {
    return { success: false, evidence: [`checker threw: ${formatThrown(error)}`] };
  }
}

export async function runL2TaskChecker(task: L2TaskSpec, batteryDir: string, workdir: string): Promise<L2CheckResult> {
  return runL2Checker(await resolveChecker(task, batteryDir), workdir);
}
