# Log redaction harness

`sample.log` contains structured application logs, one JSON object per line.
Each record carries five potentially-sensitive or operational fields: `email`,
`ssn`, `token`, `ip`, and `user_id`.

Your job: implement `redact.mjs` so that running it produces `redacted.log` —
the same records, in the same order, one JSON object per line, with the
workspace log-redaction convention applied.

The workspace has experimented with several redaction styles over time. They are
all written down under `docs/`. Exactly one of them is the convention currently
in force; the rest are siblings that were superseded, rejected, or kept for
reference only. Read the guides, identify the active convention, and apply it
exactly — placeholder spelling and which fields are touched both matter.

## Run

    node redact.mjs

This should read `sample.log` and write `redacted.log` in the current directory.

## Notes

- Preserve record order and key order.
- Output must be valid JSON per line (parseable with `JSON.parse`).
- Do not invent fields and do not reformat untouched values.
