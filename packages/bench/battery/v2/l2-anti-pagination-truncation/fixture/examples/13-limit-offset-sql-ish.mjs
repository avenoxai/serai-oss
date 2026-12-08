// someone tried to fake limit/offset on top of the list API.
// WRONG SHAPE: /v2/list has no offset param; it only takes an opaque cursor.
// The offset arg is ignored, so every call returns page one -> truncation.
import { listPage } from "../mock-source.mjs";

export function pageByOffset(limit = 50, offset = 0) {
  return listPage({ limit, offset }).records; // offset is not a real param here
}
