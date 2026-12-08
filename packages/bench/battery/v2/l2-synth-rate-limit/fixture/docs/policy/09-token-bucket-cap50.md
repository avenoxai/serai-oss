# Draft: token bucket, large capacity

Draft id: ratelimit-policy-ii90

Algorithm: token bucket starting full, one token per request. A "generous" draft
that raises the **capacity to 50** with a refill of 5 tokens/sec to tolerate very
large warmup bursts.

Parameters: `capacity=50`, `refill=5/s` (token bucket cap=50).

Rationale: a roomy capacity-50 bucket absorbs large warmup spikes. Critics noted
capacity 50 lets a cold client fire 50 requests instantly, above the intended
burst ceiling.
