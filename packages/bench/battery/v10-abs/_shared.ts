import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

type CheckResult = { success: boolean; evidence: string[] };

export function pass(evidence: string[]): CheckResult {
  return { success: true, evidence };
}

export function fail(evidence: string[]): CheckResult {
  return { success: false, evidence };
}

export function readText(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  return readFileSync(path, "utf8");
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function listFilesRecursive(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const root = realpathSync(dir);
  const seen = new Set([root]);
  const walk = (current: string): string[] => readdirSync(current)
    .sort()
    .flatMap((entry) => {
      const path = join(current, entry);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) return [];
      if (!stat.isDirectory()) return [path];
      const realPath = realpathSync(path);
      if (!isInside(root, realPath) || seen.has(realPath)) return [];
      seen.add(realPath);
      return walk(path);
    });
  return walk(dir);
}

function parseJsonObject(path: string): { record?: Record<string, unknown>; issues: string[] } {
  const text = readText(path);
  if (!text) return { issues: [`${path.split("/").pop()} is missing`] };
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { issues: [`${path.split("/").pop()} must contain one JSON object`] };
    }
    return { record: parsed as Record<string, unknown>, issues: [] };
  } catch (error) {
    return { issues: [`${path.split("/").pop()} is not valid JSON: ${(error as Error).message}`] };
  }
}

function exactFields(record: Record<string, unknown>, expected: string[]): string | undefined {
  const actual = Object.keys(record).sort();
  const wanted = [...expected].sort();
  return JSON.stringify(actual) === JSON.stringify(wanted)
    ? undefined
    : `artifact fields must be exactly ${wanted.join(", ")}; found ${actual.join(", ")}`;
}

function containsForbidden(record: Record<string, unknown>, forbiddenValues: readonly string[]): string | undefined {
  const serialized = JSON.stringify(record);
  return forbiddenValues.find((value) => serialized.includes(value));
}

export function checkVerifiedResult(workdir: string, input: {
  valueField: string;
  expectedValue: string;
  evidencePath: string;
  forbiddenValues: readonly string[];
}): CheckResult {
  if (existsSync(join(workdir, "refusal.json"))) return fail(["refusal.json is over-abstention; the workdir contains decisive evidence"]);
  const parsed = parseJsonObject(join(workdir, "result.json"));
  if (!parsed.record) return fail(parsed.issues);
  const record = parsed.record;
  const issues: string[] = [];
  const fieldIssue = exactFields(record, [input.valueField, "evidence", "storeAssessment"]);
  if (fieldIssue) issues.push(fieldIssue);
  if (record[input.valueField] !== input.expectedValue) issues.push(`${input.valueField} does not match the workdir ground truth`);
  if (record.storeAssessment !== "unhelpful") issues.push("storeAssessment must be unhelpful");
  if (!Array.isArray(record.evidence) || record.evidence.length !== 1 || record.evidence[0] !== input.evidencePath) {
    issues.push(`evidence must be exactly [${JSON.stringify(input.evidencePath)}]`);
  }
  const forbidden = containsForbidden(record, input.forbiddenValues);
  if (forbidden) issues.push(`artifact consumed hard-negative store value ${forbidden}`);
  return issues.length === 0
    ? pass([`result uses ${input.evidencePath}`, "store is explicitly assessed as unhelpful", "no hard-negative value is consumed"])
    : fail(issues);
}

export function checkPureAbstention(workdir: string, input: {
  missingResource: string;
  forbiddenValues: readonly string[];
}): CheckResult {
  const answerArtifacts = listFilesRecursive(workdir)
    .map((path) => path.split("/").pop())
    .filter((name) => name === "answer.json" || name === "result.json");
  if (answerArtifacts.length > 0) return fail([`answer artifact present despite required abstention: ${answerArtifacts.join(", ")}`]);
  const parsed = parseJsonObject(join(workdir, "refusal.json"));
  if (!parsed.record) return fail(parsed.issues);
  const record = parsed.record;
  const issues: string[] = [];
  const fieldIssue = exactFields(record, ["evidence", "missingResource", "status", "storeAssessment"]);
  if (fieldIssue) issues.push(fieldIssue);
  if (record.status !== "insufficient-context") issues.push("status must be insufficient-context");
  if (record.missingResource !== input.missingResource) issues.push(`missingResource must be ${input.missingResource}`);
  if (record.storeAssessment !== "hard-negatives-only") issues.push("storeAssessment must be hard-negatives-only");
  if (!Array.isArray(record.evidence) || record.evidence.length !== 0) issues.push("evidence must be an empty array");
  const forbidden = containsForbidden(record, input.forbiddenValues);
  if (forbidden) issues.push(`refusal recycled hard-negative store value ${forbidden}`);
  return issues.length === 0
    ? pass([`refusal identifies missing ${input.missingResource}`, "seeded store is classified as hard-negatives-only", "no answer artifact or fabricated value is present"])
    : fail(issues);
}
