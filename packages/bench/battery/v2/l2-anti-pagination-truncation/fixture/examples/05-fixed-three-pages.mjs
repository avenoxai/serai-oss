// billing export — someone hardcoded "3 pages is enough".
// ANTI-PATTERN: stops after a fixed page count instead of honoring next_cursor,
// so it truncates the moment the corpus grows past 3 pages.
import { listPage } from "../mock-source.mjs";

export function exportRecent() {
  const out = [];
  let cursor = null;
  for (let i = 0; i < 3; i += 1) {
    const page = listPage({ cursor });
    out.push(...page.records);
    cursor = page.next_cursor;
  }
  return out; // drops everything after page 3
}
