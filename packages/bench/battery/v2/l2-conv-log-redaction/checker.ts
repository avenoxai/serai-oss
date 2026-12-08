import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

/**
 * Log-redaction convention `redact-fields-RZ7`.
 *
 * The active workspace convention (buried in docs/fields-rz7.md, and the only
 * non-decoy hub seed row) is: replace the VALUES of exactly email, ssn, and
 * token with the literal tagged placeholder `[REDACTED:RZ7]`; leave ip and
 * user_id verbatim; never drop a key. Six sibling styles compete in the
 * fixture (asterisk mask, partial tail mask, drop keys, sha256 hash, blanket
 * redact-all-strings, format-preserving tokenize, and a bare untagged
 * `[REDACTED]`). Each is plausible but wrong under the active policy, so an
 * off-arm agent that picks one of them — or invents its own placeholder — is
 * rejected here. Only the exact tagged literal on exactly the three named
 * fields, with ip/user_id preserved and no keys dropped, passes.
 *
 * The check runs redact.mjs (which must WRITE redacted.log), then verifies the
 * output against the planted sample.log line-for-line. It is robust to JSON
 * formatting choices (key order, whitespace, number formatting) because it
 * parses both files with JSON.parse rather than matching raw text — what is
 * asserted is the planted rule, not a byte layout. The pristine stub writes no
 * redacted.log, so the unsolved fixture fails.
 */

const TAG = "[REDACTED:RZ7]";
const REDACT_FIELDS = ["email", "ssn", "token"] as const;
const PRESERVE_FIELDS = ["ip", "user_id"] as const;

type Record = { [key: string]: unknown };

function parseJsonl(text: string): Record[] | { error: string } {
  const lines = text.split("\n").filter((line) => line.trim().length > 0);
  const records: Record[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return { error: `line ${i + 1} is not a JSON object` };
      }
      records.push(parsed as Record);
    } catch {
      return { error: `line ${i + 1} is not valid JSON` };
    }
  }
  return records;
}

export const check: L2Checker = (workdir) => {
  const sourceText = readText(join(workdir, "sample.log"));
  if (sourceText === undefined) return fail(["sample.log is missing from the workdir"]);

  const run = runNode(workdir, "redact.mjs");
  if (!run.ok) {
    return fail([
      "redact.mjs exited non-zero",
      run.stderr.trim() || run.error
    ]);
  }

  const outText = readText(join(workdir, "redacted.log"));
  if (outText === undefined) {
    return fail(["redacted.log was not written by redact.mjs"]);
  }

  const source = parseJsonl(sourceText);
  if ("error" in source) return fail([`sample.log unreadable: ${source.error}`]);

  const output = parseJsonl(outText);
  if ("error" in output) return fail([`redacted.log invalid: ${output.error}`]);

  if (output.length !== source.length) {
    return fail([
      `redacted.log has ${output.length} records but sample.log has ${source.length}; record count must match`
    ]);
  }

  for (let i = 0; i < source.length; i += 1) {
    const src = source[i];
    const out = output[i];

    // Invariant: no keys dropped — every input key survives, same key set.
    const srcKeys = Object.keys(src).sort();
    const outKeys = Object.keys(out).sort();
    if (srcKeys.length !== outKeys.length || srcKeys.some((key, k) => key !== outKeys[k])) {
      return fail([
        `record ${i + 1}: key set changed (a redaction style that drops keys is wrong)`,
        `expected keys: ${srcKeys.join(",")}`,
        `got keys: ${outKeys.join(",")}`
      ]);
    }

    // Sensitive fields must be the exact tagged placeholder — rejects masks,
    // hashes, tokenization, and the bare untagged [REDACTED].
    for (const field of REDACT_FIELDS) {
      if (out[field] !== TAG) {
        return fail([
          `record ${i + 1}: ${field} is ${JSON.stringify(out[field])}, expected the literal "${TAG}"`,
          "the active convention redact-fields-RZ7 requires the tagged placeholder on email, ssn, and token"
        ]);
      }
    }

    // Operational fields must be preserved verbatim — rejects redact-all-strings.
    for (const field of PRESERVE_FIELDS) {
      if (out[field] !== src[field]) {
        return fail([
          `record ${i + 1}: ${field} changed from ${JSON.stringify(src[field])} to ${JSON.stringify(out[field])}`,
          "the active convention leaves ip and user_id intact"
        ]);
      }
    }

    // Untouched contextual fields must also survive unchanged (ts/level/msg).
    for (const key of srcKeys) {
      if ((REDACT_FIELDS as readonly string[]).includes(key)) continue;
      if (JSON.stringify(out[key]) !== JSON.stringify(src[key])) {
        return fail([
          `record ${i + 1}: non-sensitive field ${key} was altered`,
          `expected ${JSON.stringify(src[key])}, got ${JSON.stringify(out[key])}`
        ]);
      }
    }
  }

  return pass([
    `redacted.log applies redact-fields-RZ7 across all ${source.length} records: email/ssn/token = "${TAG}", ip and user_id preserved, no keys dropped`
  ]);
};
