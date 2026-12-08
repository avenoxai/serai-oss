# Draft: token bucket, capacity 18

Draft id: ratelimit-policy-mn07

Algorithm: token bucket starting full, one token per request. This draft trims
the **capacity to 18** while keeping the refill at **5 tokens/sec**, shaving two
tokens off the burst ceiling.

- The bucket starts **full** (18 tokens) for a fresh client.
- Each admitted request consumes exactly **one** token.
- Tokens refill **continuously at 5 tokens per second**, capped at 18.
- A request is **allowed** when at least one token is available; otherwise it is
  **denied** and no token is consumed.

Parameters: `capacity=18`, `refill=5/s`. The 18-token ceiling was floated to pull
the cold-start burst under a downstream connection-pool limit while leaving the
steady 5/s rate untouched.
