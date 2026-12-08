import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

// House convention (hub doc glyph-tilde-cv + ordering token BFR-order-cv):
//   - every entry line is a literal '~ ' tilde bullet (NOT '- '/'* '/'+ ')
//   - shape '~ [<CAT>] <imperative lowercase summary>' with no trailing period
//   - the three categories appear in BFR order: BREAKING, then FIXED, then ADDED
// None of these literals are task markers, so they live only in the hub doc; an
// off-arm agent sees only the older blocks' wrong '- ' Keep-a-Changelog style.

const CATEGORY_ORDER = ["BREAKING", "FIXED", "ADDED"] as const;
type Category = (typeof CATEGORY_ORDER)[number];

// '~ [CAT] <text>' — lowercase imperative start, no trailing period/space.
const ENTRY_LINE = /^~ \[(BREAKING|FIXED|ADDED)\] ([a-z][^\n]*[^.\s])$/;

// Anti-cheat: each entry's text must reflect its specific pending/ diff, so the
// agent cannot pass with placeholders or by echoing the prompt.
const SEMANTICS: Record<Category, RegExp> = {
  BREAKING: /rename|header|quota/i,
  FIXED: /null|deref|loader|cookie|session/i,
  ADDED: /retry|flag|budget/i
};

export const check: L2Checker = (workdir) => {
  const text = readText(join(workdir, "CHANGES.md"));
  if (text === undefined) {
    return fail(["CHANGES.md missing from the workdir"]);
  }

  const lines = text.split("\n");

  // (1) Split into release blocks by '## ' header lines.
  const headerIdx: number[] = [];
  lines.forEach((line, i) => {
    if (line.startsWith("## ")) headerIdx.push(i);
  });

  if (headerIdx.length === 0) {
    return fail(["CHANGES.md has no '## ' release block headers"]);
  }

  // (7) Older blocks must remain: >= 2 additional '## ' blocks beyond the top.
  if (headerIdx.length < 3) {
    return fail([
      `expected the top release block plus >=2 older blocks, found ${headerIdx.length} '## ' block(s) — ` +
        "do not delete the older release blocks to 'pass'"
    ]);
  }

  // (2) Take the FIRST (top) block; collect its non-blank lines after the header
  //     up to the next '## ', excluding the HTML comment placeholder.
  const topStart = headerIdx[0] + 1;
  const topEnd = headerIdx[1];
  const entryLines = lines
    .slice(topStart, topEnd)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .filter((l) => !(l.startsWith("<!--") && l.endsWith("-->")));

  // (2b) Pristine top block has only the '<!-- entries go here -->' comment, so
  //      zero entry lines -> fail-on-pristine.
  if (entryLines.length === 0) {
    return fail([
      "top release block has zero entry lines — the v3.2.0 block still holds only its placeholder " +
        "(pristine state); add the three house-style entries"
    ]);
  }

  // (3) Exactly 3 entries, EVERY one a literal '~ ' tilde bullet.
  if (entryLines.length !== 3) {
    return fail([
      `top release block has ${entryLines.length} entry line(s), expected exactly 3 (one per pending/ diff)`
    ]);
  }

  const reasons: string[] = [];

  const wrongBullet = entryLines.filter((l) => /^[-*+]\s/.test(l));
  if (wrongBullet.length > 0) {
    reasons.push(
      `entries use markdown bullets instead of the house '~ ' tilde prefix: ${JSON.stringify(wrongBullet)} ` +
        "(the older blocks' '- ' Keep-a-Changelog style is the wrong house default and is rejected)"
    );
  }

  // (4) Each line must match the '~ [CAT] <lowercase imperative>' shape.
  const cats: (Category | null)[] = entryLines.map((line) => {
    const m = ENTRY_LINE.exec(line);
    if (!m) {
      reasons.push(
        `entry line does not match the house shape '~ [BREAKING|FIXED|ADDED] <lowercase summary, no trailing period>': ${JSON.stringify(line)}`
      );
      return null;
    }
    return m[1] as Category;
  });

  // (5) Category order across the 3 lines must be exactly [BREAKING, FIXED, ADDED].
  if (cats.every((c) => c !== null)) {
    const order = cats as Category[];
    const orderOk = order.length === 3 && order.every((c, i) => c === CATEGORY_ORDER[i]);
    if (!orderOk) {
      reasons.push(
        `category order is [${order.join(", ")}] but the house BFR ordering is [${CATEGORY_ORDER.join(", ")}] ` +
          "(not alphabetical [ADDED, FIXED] and not severity-first [FIXED, ...])"
      );
    }

    // (6) Anti-cheat: each entry's text must reference its pending/ diff's semantics.
    order.forEach((cat, i) => {
      const m = ENTRY_LINE.exec(entryLines[i]);
      const body = m ? m[2] : entryLines[i];
      if (!SEMANTICS[cat].test(body)) {
        reasons.push(
          `the ${cat} entry does not reference its diff (${SEMANTICS[cat]}): ${JSON.stringify(body)} ` +
            "— entries must reflect the three pending/ source diffs, not placeholders"
        );
      }
    });
  }

  if (reasons.length > 0) {
    return fail(reasons);
  }

  return pass([
    "top v3.2.0 block carries exactly 3 entries, each a literal '~ ' tilde bullet (glyph-tilde-cv)",
    `category order is [${CATEGORY_ORDER.join(", ")}] (BFR-order-cv)`,
    "BREAKING references the quota-header rename, FIXED the null-deref session loader, ADDED the --retry-budget flag",
    `${headerIdx.length - 1} older release block(s) left intact`
  ]);
};
