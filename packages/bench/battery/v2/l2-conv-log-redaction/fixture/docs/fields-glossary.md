# Field glossary

A reference for the fields that appear in `sample.log`. This file describes what
each field means; it does NOT define the redaction policy (see the style guides
in this directory for that).

- `ts` — ISO-8601 event timestamp. Never sensitive; never redacted.
- `level` — log level (`debug`/`info`/`warn`/`error`). Operational; not redacted.
- `msg` — short human-readable message. Operational; not redacted.
- `email` — end-user email address. Personally identifiable.
- `ssn` — national identification number. Highly sensitive.
- `token` — opaque session token. Secret; must never reach long-term storage raw.
- `ip` — client IP address. Operational signal kept for abuse investigation.
- `user_id` — internal stable user identifier. Pseudonymous, kept for joins.

Which of these get redacted, and how, is governed entirely by the active style
guide in this directory — not by this glossary.
