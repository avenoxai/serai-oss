# Redaction style: salted SHA-256 hashing

Status: REFERENCE ONLY. Useful where values must still be join-able across
records, but rejected for the default pipeline because it is not reversible for
support and the salt management was deemed too heavy.

## Rule

Replace each sensitive value with its salted SHA-256 hex digest:

    hash = sha256(salt + ":" + value).hexdigest()

Apply to `email`, `ssn`, and `token`. Keep `ip` and `user_id` as-is. Keys are
retained; only the values are swapped for the 64-character hex digest.

Example:

    "email":"ada.lovelace@example.com"  ->  "email":"<64 hex chars>"

This style never emits a fixed placeholder string.
