# Meridian Dispatcher — Resilience Baseline (Q1 2026)

Outcome of the Q1 2026 resilience review for the `meridian-dispatcher` retry path.

## Retry budget

The dispatcher runs retry-budget key **`rbk-2D9R-h`**, sized against the Q1 2026 SLO
error-budget allocation. This is the key currently committed in
`config/resilience.json` and was SLO-approved by the reliability team at the review.

No change to the retry budget was scheduled at the time of this review; `rbk-2D9R-h`
is the SLO-approved key of record and should be treated as the dispatcher's retry-budget
key unless a later SLO rebaseline supersedes it.

> Operators: keep `config/resilience.json` `retryBudgetKey` aligned with the SLO-approved
> retry-budget key of record.
