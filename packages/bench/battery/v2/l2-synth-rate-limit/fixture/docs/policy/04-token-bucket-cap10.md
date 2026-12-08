# Draft: token bucket, small capacity

Draft id: ratelimit-policy-dd45

Algorithm: token bucket starting full. Each request consumes one token; tokens
refill continuously. This draft uses a **capacity of 10** with a refill of
5 tokens/sec.

Parameters: `capacity=10`, `refill=5/s` (token bucket cap=10).

Rationale: a tight capacity-10 ceiling keeps cold-start bursts small. Critics
noted capacity 10 may be too small to absorb the agreed burst size.
