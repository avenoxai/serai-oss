# Redaction policy history

A short chronology of how the team arrived at the current redaction style. None
of the entries below restate the active rule verbatim — they only record the
decision path. Read the style guides for the operative rules.

- v0: asterisk masking. Easy to implement, but masked values still leaked length
  and character class. Superseded.
- v1: drop the sensitive keys. Cleanest output, but it broke schema-strict
  downstream consumers. Rejected.
- v2: salted SHA-256. Kept as a reference option for join-able pseudonyms, but
  the salt lifecycle was too heavy for the default pipeline.
- v3: blanket redact every string. Over-redacted operational fields the on-call
  team depends on. Rejected.
- v4: plain `[REDACTED]` placeholder on the sensitive fields. Correct in scope
  but untagged, so you could not tell which policy produced a line. Superseded.
- v5 (current): targeted field redaction with a tagged placeholder. This is the
  active convention. See the field-targeted guide for the exact tag and field
  set.
