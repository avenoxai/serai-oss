# Draft: token bucket, fast refill

Draft id: ratelimit-policy-ff67

Algorithm: token bucket starting full, one token per request. This draft keeps
the capacity at 20 but **doubles the refill to 10 tokens/sec** to recover
allowance faster after a burst.

Parameters: `capacity=20`, `refill=10/s` (token bucket refill 10/s).

Rationale: the faster refill lets clients recover quickly after a spike. Critics
noted the 10/s refill lets clients sustain twice the intended steady rate.
