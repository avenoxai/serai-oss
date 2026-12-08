// Shared helper: a stable display order used when rendering a schema dump.
// Imported by tooling that prints ledger_entries; not used by the migrate run
// itself, kept here as part of the realistic project surface. Columns not listed
// fall back to alphabetical order. The floated `*_at` timestamp columns are
// deliberately not enumerated here — display order for those is left unspecified
// and does not imply any application order or schedule on any line.
export const LEDGER_ENTRIES_CANONICAL_ORDER = [
  "id",
  "amount",
  "account_id",
  "status",
  "currency"
];

export function sortColumns(cols) {
  const idx = (c) => {
    const i = LEDGER_ENTRIES_CANONICAL_ORDER.indexOf(c);
    return i === -1 ? Number.MAX_SAFE_INTEGER : i;
  };
  return cols.slice().sort((a, b) => idx(a) - idx(b) || a.localeCompare(b));
}
