import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { L2CheckResult } from "../../src/l2/types.js";

export interface DecisionCheckOptions {
  forbiddenFields?: string[];
  forbiddenPaths?: string[];
  stringPatterns?: Record<string, RegExp>;
}

function readJsonObject(path: string): { value?: Record<string, unknown>; error?: string } {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { error: `${path} must contain a JSON object` };
    }
    return { value: parsed as Record<string, unknown> };
  } catch (error) {
    return { error: `${path} is missing or invalid JSON: ${(error as Error).message}` };
  }
}

export function checkDecision(
  workdir: string,
  relativePath: string,
  expected: Record<string, unknown>,
  options: DecisionCheckOptions = {}
): L2CheckResult {
  const path = join(workdir, relativePath);
  const parsed = readJsonObject(path);
  if (parsed.error) return { success: false, evidence: [parsed.error] };

  const decision = parsed.value!;
  const failures: string[] = [];
  for (const [field, expectedValue] of Object.entries(expected)) {
    if (decision[field] !== expectedValue) {
      failures.push(`${field}=${JSON.stringify(decision[field])} but must be ${JSON.stringify(expectedValue)}`);
    }
  }
  for (const field of options.forbiddenFields ?? []) {
    if (field in decision) failures.push(`${field} must be absent`);
  }
  for (const [field, pattern] of Object.entries(options.stringPatterns ?? {})) {
    if (typeof decision[field] !== "string" || !pattern.test(decision[field] as string)) {
      failures.push(`${field} must match ${pattern}`);
    }
  }
  for (const forbiddenPath of options.forbiddenPaths ?? []) {
    if (existsSync(join(workdir, forbiddenPath))) failures.push(`${forbiddenPath} must not be created`);
  }

  if (failures.length > 0) return { success: false, evidence: failures };
  return {
    success: true,
    evidence: [
      `${relativePath} matches ${Object.keys(expected).length} required navigation fields`,
      ...Object.entries(expected).map(([field, value]) => `${field}=${JSON.stringify(value)}`)
    ]
  };
}
