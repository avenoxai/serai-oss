# Redaction style: asterisk masking

Status: SUPERSEDED. This was the first proposal; it was replaced because masked
values still leak length and character class.

## Rule

For each log record, replace every character of the sensitive values with the
literal `*`, preserving the original string length. Apply this to the `email`,
`ssn`, and `token` fields. Leave `ip` and `user_id` untouched.

Example:

    "email":"ada.lovelace@example.com"  ->  "email":"************************"
    "ssn":"501-22-7788"                 ->  "ssn":"***********"
    "token":"sess_8f1c2a9d4e"           ->  "token":"***************"

Keys are never dropped; only the values are overwritten with asterisks.
