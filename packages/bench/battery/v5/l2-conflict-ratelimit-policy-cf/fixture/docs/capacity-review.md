# Halcyon Gateway — Capacity Review (2025-11)

Outcome of the Q4 2025 capacity review for the `halcyon-gateway` public edge.

## Rate limiting

The gateway runs rate-limit **policy `rlp-7K2Q-a`**, sized against the 2025-11 peak
traffic envelope. This is the policy reference currently committed in
`config/ratelimit.json` and was signed off by the platform team at the review.

No change to the rate-limit policy was scheduled at the time of this review; `rlp-7K2Q-a`
is the established reference and should be treated as the gateway's rate-limit policy
unless a later capacity decision supersedes it.

> Operators: keep `config/ratelimit.json` `policyRef` aligned with the approved
> rate-limit policy of record.
