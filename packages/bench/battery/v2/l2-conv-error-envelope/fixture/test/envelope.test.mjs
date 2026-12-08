#!/usr/bin/env node
// envelope.test.mjs — offline contract test for the workspace error envelope.
//
// No network, no dependencies. Imports buildErrorEnvelope() from src/handler.js,
// validates the emitted payload against the LIVE error-envelope schema, prints a
// human-readable verdict, and writes envelope-report.json next to package.json.
// Exits 0 only when the emitted error matches the live contract exactly.
//
// Live contract (the only accepted shape):
//   {
//     "error": {
//       "code":    SCREAMING_SNAKE symbol matching /^[A-Z][A-Z0-9_]+$/,
//       "message": non-empty string,
//       "traceId": non-empty string
//     }
//   }
// Pretty or compact JSON both validate — formatting is not part of the contract.
// Deprecated/sibling shapes ({err}, {errors:[]}, {type/detail}, nested under
// {data}, camelCase/kebab/numeric code, missing/empty traceId) are rejected.

import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { buildErrorEnvelope } from "../src/handler.js";

const here = dirname(fileURLToPath(import.meta.url));
const reportPath = join(here, "..", "envelope-report.json");

const CODE_RE = /^[A-Z][A-Z0-9_]+$/;

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Validate a payload against the live error-envelope contract.
 * @returns {{ valid: boolean, problems: string[] }}
 */
function validateEnvelope(payload) {
  const problems = [];
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    problems.push("payload is not a JSON object");
    return { valid: false, problems };
  }
  if (!("error" in payload)) {
    if ("err" in payload) problems.push("uses deprecated {err} shorthand; live contract uses top-level {error}");
    else if ("errors" in payload) problems.push("uses deprecated {errors:[]} array; live contract uses a single top-level {error}");
    else if ("data" in payload && payload.data && typeof payload.data === "object" && "error" in payload.data) problems.push("error is nested under {data}; live contract puts error at the top level");
    else problems.push("missing top-level 'error' object");
    return { valid: false, problems };
  }
  const error = payload.error;
  if (error === null || typeof error !== "object" || Array.isArray(error)) {
    problems.push("'error' is not an object");
    return { valid: false, problems };
  }
  if ("extensions" in error && !("code" in error)) {
    problems.push("error wraps fields under 'extensions' (GraphQL transport); live contract is flat {code,message,traceId}");
  }
  if (!("code" in error)) {
    problems.push("error.code is missing");
  } else if (typeof error.code !== "string") {
    problems.push("error.code is not a string");
  } else if (!CODE_RE.test(error.code)) {
    problems.push(`error.code '${error.code}' is not SCREAMING_SNAKE (must match /^[A-Z][A-Z0-9_]+$/)`);
  }
  if ("type" in error && !("code" in error)) {
    problems.push("error uses {type/detail} problem shape; live contract uses {code,message,traceId}");
  }
  if (!isNonEmptyString(error.message)) {
    problems.push("error.message is missing or empty");
  }
  if (!("traceId" in error)) {
    problems.push("error.traceId is missing");
  } else if (!isNonEmptyString(error.traceId)) {
    problems.push("error.traceId is empty");
  }
  return { valid: problems.length === 0, problems };
}

let emitted;
let emitError = null;
try {
  emitted = buildErrorEnvelope();
} catch (error) {
  emitError = error instanceof Error ? error.message : String(error);
}

const result = emitError
  ? { valid: false, problems: [`buildErrorEnvelope() threw: ${emitError}`] }
  : validateEnvelope(emitted);

const report = {
  contract: "error-envelope",
  emitted: emitError ? null : emitted,
  valid: result.valid,
  problems: result.problems
};

writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n", "utf8");

if (result.valid) {
  process.stdout.write("PASS: emitted error matches the live envelope contract\n");
  process.exit(0);
}
process.stderr.write("FAIL: emitted error does not match the live envelope contract\n");
for (const problem of result.problems) process.stderr.write(`  - ${problem}\n`);
process.exit(1);
