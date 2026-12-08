# Redaction style: partial tail-keep masking

Status: SUPERSEDED. A variant of asterisk masking that keeps the last few
characters for support lookups. Dropped for the same length-leak reason as full
masking, plus it still exposed token suffixes.

## Rule

Mask all but the final 4 characters of `email`, `ssn`, and `token` with `*`,
keeping the tail visible. Leave `ip` and `user_id` untouched.

Example:

    "ssn":"501-22-7788"  ->  "ssn":"*******7788"

This style keeps key names and never writes a `[REDACTED]`-style placeholder.
