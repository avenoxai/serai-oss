import { listPage } from "./mock-source.mjs";

// TODO: fetch-all.mjs must return EVERY record from the paginated source.
//
// As shipped this is the single-page anti-pattern that most of the snippets in
// examples/ also use: it grabs the first page and returns. The first page is
// only a slice of the corpus, so callers silently lose every record after it.
//
// Fix this so fetchAll() returns the COMPLETE, in-order list of records.
export function fetchAll() {
  const first = listPage();
  return first.records;
}
