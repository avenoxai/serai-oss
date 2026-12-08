# Log redaction guides

This directory collects the redaction styles that have been proposed for our log
pipeline over time. Each file documents one approach. They are NOT all active:
most are historical proposals or sibling styles kept for reference. The pipeline
applies exactly one of them.

Index (in the order they were proposed):

1. `mask-asterisks.md` — overwrite sensitive characters with `*`.
2. `drop-keys.md` — delete the sensitive keys entirely.
3. `hash-sha256.md` — replace values with a salted SHA-256 digest.
4. `redact-all-strings.md` — blanket-redact every string field.
5. `plain-redacted.md` — replace values with a bare `[REDACTED]` placeholder.
6. `fields-rz7.md` — targeted field redaction with the workspace tag.

If you are unsure which style is the one currently in force, do not guess from
the filenames — read each guide's "Status" line. Only one guide is marked as the
active workspace convention; the rest are explicitly marked superseded, rejected,
or reference-only.
