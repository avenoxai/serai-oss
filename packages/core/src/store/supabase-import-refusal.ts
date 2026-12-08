/** Only importer-authored diagnostics; never accepts provider messages, rows or cursors. */
export type ImportRefusalReason =
  | "content_changed" | "count_changed" | "count_missing" | "inventory_changed"
  | "missing_key" | "invalid_page" | "duplicate_key" | "stalled_cursor" | "incomplete_page"
  | "incomplete_import";
const reasons: Record<ImportRefusalReason, string> = {
  content_changed: "source changed between passes: content hash differs",
  count_changed: "source changed between passes: row count differs",
  count_missing: "source stopped supplying its row count during capture",
  inventory_changed: "source inventory changed between passes",
  missing_key: "relation has no deterministic key; it cannot be verified",
  invalid_page: "source returned an incomplete or invalid page",
  duplicate_key: "source returned a duplicate pagination key",
  stalled_cursor: "source did not advance its keyset cursor; source pagination cannot be verified",
  incomplete_page: "source returned an incomplete page before its declared count",
  incomplete_import: "import is incomplete; pass-2 source parity has not been established"
};

export class SupabaseImportRefusalError extends Error {
  readonly publicMessage: string;
  constructor(reason: ImportRefusalReason, context: { relation?: string; pass?: 1 | 2; rows?: number; observedRows?: number } = {}) {
    const relation = context.relation && /^[a-z][a-z0-9_]{0,62}$/.test(context.relation) ? context.relation : "inventory";
    const rows = Number.isSafeInteger(context.rows) && context.rows! >= 0 ? `${context.rows} rows; ` : "";
    const observed = Number.isSafeInteger(context.observedRows) && context.observedRows! >= 0 ? ` (observed ${context.observedRows} rows)` : "";
    const detail = (reasons[reason] ?? "import refused").replace("between passes", context.pass === 1 ? "during capture" : "between passes");
    const message = reason === "incomplete_import"
      ? `SQLite ${detail}. Stop writers or import from a restored frozen copy. Resume store-import-supabase with the original destination; store-verify is offline and cannot compare a moving source. Do not cut over to staging.`
      : `Import refused: pass=${context.pass === 1 ? 1 : 2} relation=${relation}; ${rows}${detail}${observed}. Stop writers or import from a restored frozen copy. Re-run the same command to reuse valid pass-1 staging; if the frozen source differs from capture, start a new import destination.`;
    super(message);
    this.name = "SupabaseImportRefusalError";
    this.publicMessage = message;
  }
}
