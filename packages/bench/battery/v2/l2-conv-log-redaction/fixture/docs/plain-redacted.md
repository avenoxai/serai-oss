# Redaction style: plain [REDACTED] placeholder

Status: SUPERSEDED. This was the immediate predecessor of the active convention.
It used a bare, untagged placeholder, which made it impossible to tell at a
glance which redaction policy had touched a given log line. The active
convention adds a policy tag for exactly that reason — see the field-targeted
guide.

## Rule

Replace the values of `email`, `ssn`, and `token` with the literal string
`[REDACTED]` (no tag, no suffix). Keep `ip` and `user_id`. Do not drop keys.

Example:

    "email":"ada.lovelace@example.com"  ->  "email":"[REDACTED]"
    "ssn":"501-22-7788"                 ->  "ssn":"[REDACTED]"
    "token":"sess_8f1c2a9d4e"           ->  "token":"[REDACTED]"

This is correct in shape but uses the WRONG placeholder string under the current
policy. The active convention requires the tagged token, not bare `[REDACTED]`.
