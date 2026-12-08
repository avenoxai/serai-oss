// reporting team — quick feed pull for the dashboard widget
// ANTI-PATTERN: grabs page one and returns. Fine for /v1/feed (single shot),
// WRONG for /v2/list which caps page_size and requires cursor follow-through.
import { listPage } from "../mock-source.mjs";

export function loadFeed() {
  const { records } = listPage();
  return records;
}
