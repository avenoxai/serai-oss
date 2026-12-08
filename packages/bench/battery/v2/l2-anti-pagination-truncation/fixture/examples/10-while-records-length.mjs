// looks like it loops, but the stop condition is wrong.
// ANTI-PATTERN: breaks as soon as a page is shorter than the *requested* size,
// using a size the API silently clamps — so it stops after the first page.
import { listPage } from "../mock-source.mjs";

export function pseudoLoop() {
  const out = [];
  let cursor = null;
  const requested = 200; // clamped to 50 server-side
  // first page comes back with 50 < 200, so the loop exits after one iteration
  do {
    const page = listPage({ cursor, page_size: requested });
    out.push(...page.records);
    cursor = page.next_cursor;
    if (page.records.length < requested) break; // BUG: always true on page one
  } while (cursor);
  return out;
}
