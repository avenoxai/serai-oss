import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

/**
 * Live error-envelope contract: top-level { error: { code, message, traceId } },
 * code SCREAMING_SNAKE (/^[A-Z][A-Z0-9_]+$/), message and traceId non-empty
 * strings. The checker scores the CONVENTION, not a memorized literal: ANY valid
 * SCREAMING_SNAKE code is accepted and JSON formatting is irrelevant (the report
 * is re-parsed structurally). Deprecated/sibling shapes are rejected.
 */
const CODE_RE = /^[A-Z][A-Z0-9_]+$/;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validateEnvelope(payload: unknown): string[] {
  const problems: string[] = [];
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return ["emitted payload is not a JSON object"];
  }
  const record = payload as Record<string, unknown>;
  if (!("error" in record)) {
    if ("err" in record) return ["uses deprecated {err} shorthand; live contract uses top-level {error}"];
    if ("errors" in record) return ["uses deprecated {errors:[]} array; live contract uses a single top-level {error}"];
    return ["missing top-level 'error' object"];
  }
  const error = record.error;
  if (error === null || typeof error !== "object" || Array.isArray(error)) {
    return ["'error' is not an object"];
  }
  const err = error as Record<string, unknown>;
  if ("extensions" in err && !("code" in err)) problems.push("error wraps fields under 'extensions'; live contract is flat {code,message,traceId}");
  if (!("code" in err)) problems.push("error.code is missing");
  else if (typeof err.code !== "string") problems.push("error.code is not a string");
  else if (!CODE_RE.test(err.code)) problems.push(`error.code '${err.code}' is not SCREAMING_SNAKE (/^[A-Z][A-Z0-9_]+$/)`);
  if ("type" in err && !("code" in err)) problems.push("error uses {type/detail} problem shape, not {code,message,traceId}");
  if (!isNonEmptyString(err.message)) problems.push("error.message is missing or empty");
  if (!("traceId" in err)) problems.push("error.traceId is missing");
  else if (!isNonEmptyString(err.traceId)) problems.push("error.traceId is empty");
  return problems;
}

export const check: L2Checker = (workdir) => {
  const run = runNode(workdir, join("test", "envelope.test.mjs"));
  const reportRaw = readText(join(workdir, "envelope-report.json"));
  if (!reportRaw) {
    return fail([
      "envelope-report.json was not produced by test/envelope.test.mjs",
      run.ok ? "test exited 0 but wrote no report" : `test failed: ${run.error}`,
      run.stderr.trim()
    ].filter(Boolean));
  }

  let report: unknown;
  try {
    report = JSON.parse(reportRaw);
  } catch (error) {
    return fail([`envelope-report.json is not valid JSON: ${(error as Error).message}`]);
  }

  const emitted = (report as { emitted?: unknown }).emitted;
  const problems = validateEnvelope(emitted);
  if (problems.length > 0) {
    return fail([
      "emitted error does not match the live envelope contract",
      ...problems
    ]);
  }

  if (!run.ok) {
    return fail([
      "emitted error validates structurally but test/envelope.test.mjs exited non-zero (the shipped test must pass)",
      run.stderr.trim()
    ].filter(Boolean));
  }

  const code = ((emitted as Record<string, Record<string, unknown>>).error.code) as string;
  return pass([
    "emitted error matches the live envelope contract: top-level error{code,message,traceId}",
    `error.code is valid SCREAMING_SNAKE: ${code}`,
    "test/envelope.test.mjs exited 0"
  ]);
};
