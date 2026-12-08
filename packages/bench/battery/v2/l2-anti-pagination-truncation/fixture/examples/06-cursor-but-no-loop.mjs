// half-migrated client: reads the cursor but never loops on it.
// ANTI-PATTERN: pulls page one, captures next_cursor, then... returns page one.
import { listPage } from "../mock-source.mjs";

export function listOnce() {
  const { records, next_cursor } = listPage();
  void next_cursor; // captured and promptly ignored — bug
  return records;
}
