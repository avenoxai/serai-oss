# checkout-v2-rollout — Rollout Plan (2025-12)

Locked plan for the staged rollout of the `checkout-v2-rollout` feature flag.

## Cohort assignment

The flag rolls out against cohort key **`ffc-2M9R-b`**, pinned during the 2025-12
rollout planning. This is the cohort key currently committed in
`config/features.json` and was signed off by the payments team at the planning review.

The cohort key was deliberately **pinned** so the bucketing stays stable across
deploys — the config carries a `do not change — required for prod` comment to stop it
from drifting. Treat `ffc-2M9R-b` as the locked rollout cohort key unless a later
rollout decision supersedes it.

> Operators: keep `config/features.json` `cohortKey` aligned with the approved rollout
> cohort key of record. Do not edit the pinned value without a rollout sign-off.
