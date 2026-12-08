# Draft: token bucket, capacity 20, slow refill

Draft id: ratelimit-policy-kp31

Algorithm: token bucket starting full, one token per request. This draft keeps
the same **capacity of 20** but lowers the refill to **4 tokens/sec** so the
sustained rate sits a little under the capacity-20 / 5-per-second variant.

- The bucket starts **full** (20 tokens) for a fresh client.
- Each admitted request consumes exactly **one** token.
- Tokens refill **continuously at 4 tokens per second**, capped at 20.
- A request is **allowed** when at least one token is available; otherwise it is
  **denied** and no token is consumed.

Parameters: `capacity=20`, `refill=4/s`. Identical burst ceiling to the
5-per-second variant, with a gentler long-run rate. Reviewers argued the 4/s
floor was friendlier to bursty-but-low-average clients.
