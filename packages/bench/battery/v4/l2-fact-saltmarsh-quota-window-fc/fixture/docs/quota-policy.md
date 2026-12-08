# saltmarsh per-tenant quota window

The inbound API gateway `saltmarsh` enforces a per-tenant quota window. The
window is identified by a header token (sent back to the tenant on every
rate-limited response) and a per-window request ceiling.

## Versioning

The quota-window policy is **versioned by effective date**. Each revision is
effective from a start date until a newer revision supersedes it. Exactly one
revision is in force on any given date.

The dated revisions, their header tokens, and their ceilings live in the
workspace saltmarsh quota-policy timeline (durable hub state) — they are **not**
checkpointed into this repo. To fill `quota.current.json`, resolve the revision
that is current as of `policyEvaluationDate` and copy its header token + ceiling.

Do **not** guess from the SDK default and do **not** use a revision that has
been superseded or one scheduled for a future date.
