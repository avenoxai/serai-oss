// cache warmer — only needs to touch the hot first page.
// ANTI-PATTERN if reused for completeness: intentionally one page.
import { listPage } from "../mock-source.mjs";

export function warmCache() {
  const { records } = listPage();
  return records.map((r) => r.id);
}
