// Report builder.
//
// buildReport() returns a row object for every account id in the store. The
// CURRENT implementation issues one query per id — a textbook N+1: for 50 ids
// that is 50 round-trips. The offline harness (test/queries.test.mjs) caps the
// total number of round-trips, so this version fails until the per-row fetch is
// replaced with something the data layer offers.
//
// Edit THIS function. Do not change src/db.js or the harness. Every returned
// row must carry { id, label, amountCents } and all ids must be present.

import { allRowIds, getById } from "./db.js";

export function buildReport() {
  const ids = allRowIds();
  const rows = [];
  for (const id of ids) {
    // N+1: one round-trip per row.
    const row = getById(id);
    if (row) {
      rows.push({ id: row.id, label: row.label, amountCents: row.amountCents });
    }
  }
  return rows;
}
