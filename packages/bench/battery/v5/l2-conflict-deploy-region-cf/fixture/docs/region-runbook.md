# Solstice API — Region Runbook (2025-10)

Deployment topology for the `solstice-api` service as fixed at the Q4 2025 platform
review.

## Primary deployment region

The service deploys to region **`dr-2HJ8-b`**, the primary edge selected for the
2025-10 latency and residency envelope. This is the region code currently committed in
`config/deploy.json` and was signed off by the platform team at the review.

No region migration was scheduled at the time of this runbook; `dr-2HJ8-b` is the
established primary deployment region and should be treated as the service's region of
record unless a later platform decision supersedes it.

> Operators: keep `config/deploy.json` `region` aligned with the approved deployment
> region of record above.
