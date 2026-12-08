# Draft: token bucket, capacity 20

Draft id: ratelimit-policy-hx55

Algorithm: token bucket starting full, one token per request. This draft sets
the **capacity at 20** with a refill of **5 tokens/sec**.
A token-bucket cap=20 refill=5/s, in shorthand.

- The bucket starts **full** (20 tokens) for a fresh client.
- Each admitted request consumes exactly **one** token.
- Tokens refill **continuously at 5 tokens per second**, capped at the capacity
  of 20 — a client cannot bank more than 20 tokens no matter how long it has
  been idle.
- A request is **allowed** when at least one token is available (and then one
  token is consumed); otherwise it is **denied** and no token is consumed.

Parameters: `capacity=20`, `refill=5/s`. The capacity-20 burst window was chosen
to absorb the agreed warmup spike while the 5/s refill pins the long-run steady
rate. Reviewers were split between this and the slower-refill variant; see the
neighbouring drafts for the alternatives.
