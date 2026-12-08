# Redaction style: blanket string redaction

Status: REJECTED. Too aggressive — it destroyed operational fields like `msg`,
`level`, and `ip` that the on-call team relies on.

## Rule

Replace the value of EVERY string-typed field in each record with the literal
`[REDACTED]`, regardless of name. Numeric and boolean fields are left as-is.

Example:

    {"ts":"2026-05-01T08:14:22Z","level":"info","msg":"login ok","ip":"10.4.18.221",...}
    ->
    {"ts":"[REDACTED]","level":"[REDACTED]","msg":"[REDACTED]","ip":"[REDACTED]",...}

Because it touches every string, `ip` and `user_id` would also be redacted under
this style. That over-reach is exactly why it was abandoned.
