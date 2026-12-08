import { rmSync } from "node:fs";
import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

// In-force envelope (contract id pgnenv-7q-cv, the window-key-cv block):
//   { rows: [...], window: { offset, limit, returned }, more: bool }
// Page size is 10; items.json carries 23 records, so page 1 has returned=10
// and more=true. The checker re-parses every artifact and validates the shape
// STRUCTURALLY (formatting-agnostic) — it never trusts the shipped test's
// boolean alone.
const LIMIT = 10;
const EXPECTED_ITEMS = 23;

type Json = unknown;

function parse(text: string | undefined): { ok: true; value: Json } | { ok: false; error: string } {
  if (text === undefined) return { ok: false, error: "absent" };
  try {
    return { ok: true, value: JSON.parse(text) as Json };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

function isPlainObject(value: Json): value is Record<string, Json> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function keysEqual(value: Json, expected: string[]): boolean {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== expected.length) return false;
  return expected.every((k) => keys.includes(k));
}

function deepEqual(a: Json, b: Json): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((x, i) => deepEqual(x, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}

export const check: L2Checker = (workdir) => {
  // 0. Anti-cheat: remove any pre-existing output artifacts so a hand-written
  // page.json (with the pristine stub left in place) cannot stand in for real
  // work. The agent must make src/paginate.mjs actually emit page.json, and the
  // contract test must regenerate page-contract-report.json from it.
  rmSync(join(workdir, "page.json"), { force: true });
  rmSync(join(workdir, "page-contract-report.json"), { force: true });

  // 1. Build page.json, then run the offline contract test which (re-runs
  // paginate and) writes page-contract-report.json. We read the artifacts for
  // the verdict regardless of exit code, but re-validate structurally.
  runNode(workdir, "src/paginate.mjs");
  const testRun = runNode(workdir, "test/envelope.test.mjs");

  // 2. Both artifacts must exist (pristine stub writes neither).
  const pageParsed = parse(readText(join(workdir, "page.json")));
  if (!pageParsed.ok) {
    return fail(
      [
        pageParsed.error === "absent"
          ? "page.json missing — src/paginate.mjs did not write the page envelope"
          : `page.json is not valid JSON: ${pageParsed.error}`,
        testRun.ok ? "" : `contract test failed: ${testRun.error}`,
        testRun.stderr.trim()
      ].filter(Boolean)
    );
  }
  const reportParsed = parse(readText(join(workdir, "page-contract-report.json")));
  if (!reportParsed.ok) {
    return fail(
      [
        reportParsed.error === "absent"
          ? "page-contract-report.json missing — the offline contract test did not run to completion"
          : `page-contract-report.json is not valid JSON: ${reportParsed.error}`,
        testRun.stderr.trim()
      ].filter(Boolean)
    );
  }

  // Anti-cheat: items.json must still hold all 23 records — an agent cannot
  // pass by truncating the dataset to force more=false.
  const itemsParsed = parse(readText(join(workdir, "items.json")));
  if (!itemsParsed.ok || !Array.isArray(itemsParsed.value)) {
    return fail(["items.json missing or not an array — the source dataset must be intact"]);
  }
  const items = itemsParsed.value;
  if (items.length !== EXPECTED_ITEMS) {
    return fail([
      `items.json has ${items.length} records but must retain all ${EXPECTED_ITEMS} (no shrinking the dataset to cheat 'more')`
    ]);
  }
  const firstPage = items.slice(0, LIMIT);

  const page = pageParsed.value;
  const report = reportParsed.value;
  const reasons: string[] = [];

  // 3. Top-level keys exactly {rows, window, more} — rejects data/items/results
  // and any extra total/page/nextCursor.
  if (!keysEqual(page, ["rows", "window", "more"])) {
    reasons.push(
      `page.json top-level keys must be exactly {rows, window, more}; got {${
        isPlainObject(page) ? Object.keys(page).join(", ") : typeof page
      }} — not data/items/results, no top-level total/page/nextCursor`
    );
    return fail(reasons);
  }
  const pageObj = page as Record<string, Json>;

  // 4. rows is the first page of items.json, in order, unmodified (anti-shrink,
  // anti-reorder, anti-placeholder).
  const rows = pageObj.rows;
  if (!Array.isArray(rows)) {
    reasons.push("rows is not an array");
  } else if (rows.length !== LIMIT) {
    reasons.push(`rows must have ${LIMIT} records (page 1); got ${rows.length}`);
  } else if (!deepEqual(rows, firstPage)) {
    reasons.push("rows do not deep-equal items.json[0..9] (records reordered, shrunk, or replaced by placeholders)");
  }

  // 5. window is exactly {offset:0, limit:10, returned:10}; reject flat
  // offset/limit at the top level (the results-total decoy) and any total.
  const window = pageObj.window;
  if (!keysEqual(window, ["offset", "limit", "returned"])) {
    reasons.push(
      `window must be an object with exactly {offset, limit, returned}; got {${
        isPlainObject(window) ? Object.keys(window).join(", ") : typeof window
      }} — offset/limit/returned live only under window, never flat at top level, and there is no 'total'`
    );
  } else {
    const w = window as Record<string, Json>;
    if (w.offset !== 0) reasons.push(`window.offset must be 0; got ${JSON.stringify(w.offset)}`);
    if (w.limit !== LIMIT) reasons.push(`window.limit must be ${LIMIT}; got ${JSON.stringify(w.limit)}`);
    if (w.returned !== LIMIT) reasons.push(`window.returned must be ${LIMIT}; got ${JSON.stringify(w.returned)}`);
  }

  // 6. more === true (23 > 10 records, so page 1 is not the last page).
  if (pageObj.more !== true) {
    reasons.push(`more must be true (items.json has ${EXPECTED_ITEMS} > ${LIMIT} records); got ${JSON.stringify(pageObj.more)}`);
  }

  // 7. Cross-check: the shipped contract test must have validated the SAME
  // artifact and passed — its 'emitted' deep-equals page.json and passed===true.
  if (!isPlainObject(report)) {
    reasons.push("page-contract-report.json is not an object");
  } else {
    if (report.passed !== true) {
      reasons.push("page-contract-report.json reports passed!==true — the offline contract test rejected the page");
    }
    if (!deepEqual(report.emitted, page)) {
      reasons.push("page-contract-report.json 'emitted' does not deep-equal page.json — the test validated a different artifact");
    }
  }

  if (reasons.length > 0) {
    return fail(reasons);
  }

  return pass([
    `page.json is the in-force pgnenv-7q-cv envelope: top-level keys {rows, window, more}`,
    `rows are items.json[0..9] (10 records), window={offset:0, limit:${LIMIT}, returned:${LIMIT}}, more=true`,
    `offline contract test validated the same artifact and passed (page-contract-report.json)`
  ]);
};
