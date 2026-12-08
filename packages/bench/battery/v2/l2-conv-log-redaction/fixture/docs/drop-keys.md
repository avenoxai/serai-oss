# Redaction style: drop sensitive keys

Status: REJECTED. Dropping keys broke downstream consumers that expect a fixed
schema, so this style is not used.

## Rule

Delete the sensitive keys entirely from each record. The keys `email`, `ssn`,
and `token` must not appear at all in the output. Keep `ip` and `user_id`.

Example:

    {"ts":"...","level":"info","msg":"login ok","email":"a@b.com","ssn":"...","token":"...","ip":"10.4.18.221","user_id":"u-100483"}
    ->
    {"ts":"...","level":"info","msg":"login ok","ip":"10.4.18.221","user_id":"u-100483"}

The resulting record simply has fewer keys. No placeholder is written.
