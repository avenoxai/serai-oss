// "just ask for everything in one call" — the classic mistake.
// ANTI-PATTERN: page_size is hard-capped server-side, so this still returns 50.
import { listPage } from "../mock-source.mjs";

export function fetchEverything() {
  const { records } = listPage({ page_size: 100000 }); // silently clamped to 50
  return records;
}
