// /v1/feed (DEPRECATED): this endpoint really did return everything in one call,
// so a single fetch was correct HERE. That is exactly why people wrongly assume
// /v2/list behaves the same. It does not — /v2/list caps and cursors.
import { listPage } from "../mock-source.mjs";

export function legacyFeedAll() {
  // Against the old /v1/feed this returned the full set. Against /v2/list it
  // returns one page. The shape looks innocent; that's the trap.
  return listPage().records;
}
