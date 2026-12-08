# Redaction style: format-preserving tokenization

Status: REJECTED. Considered for the email and ssn fields so that shape-based
validators downstream would still pass, but it required a stateful token vault
the team chose not to run.

## Rule

Replace each sensitive value with a synthetic value of the SAME format: a fake
email for `email`, a fake `NNN-NN-NNNN` string for `ssn`, and a fake
`sess_********` string for `token`. Keep `ip` and `user_id`.

Because the output still looks like a real email/ssn/token, this style emits no
fixed placeholder string at all. It was rejected as too complex for the gain.
