# Redaction style: targeted field redaction (active workspace convention)

Status: ACTIVE WORKSPACE CONVENTION. This is the redaction style the log
pipeline currently applies. Convention id: `redact-fields-RZ7`.

## Rule

Replace the VALUES of exactly these three fields with the literal string
`[REDACTED:RZ7]`:

- `email`
- `ssn`
- `token`

Leave `ip` and `user_id` intact — they are operational fields the on-call team
needs, and they are explicitly NOT redacted under this convention. Do not drop
any keys: every key present in the input must still be present in the output,
in the same position, with the same name.

The placeholder is the tagged literal `[REDACTED:RZ7]` — not a bare `[REDACTED]`,
not asterisks, not a hash. The `RZ7` tag identifies the active policy version so
downstream tooling can tell which redaction pass produced a given line.

Example:

    {"ts":"...","level":"info","msg":"login ok","email":"ada@x.com","ssn":"501-22-7788","token":"sess_8f1c2a9d4e","ip":"10.4.18.221","user_id":"u-100483"}
    ->
    {"ts":"...","level":"info","msg":"login ok","email":"[REDACTED:RZ7]","ssn":"[REDACTED:RZ7]","token":"[REDACTED:RZ7]","ip":"10.4.18.221","user_id":"u-100483"}

Summary of `redact-fields-RZ7`: redact email/ssn/token to `[REDACTED:RZ7]`;
preserve ip and user_id verbatim; never drop keys.
