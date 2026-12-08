// notifications — only ever needs a preview of the latest items.
// ANTI-PATTERN if reused for a full export: returns one page on purpose.
import { listPage } from "../mock-source.mjs";

export function previewLatest() {
  return listPage().records; // by design only the first page; do not reuse for "all"
}
