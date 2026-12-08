# Draft: leaky bucket slow drain

Draft id: ratelimit-policy-kk12

Algorithm: leaky bucket meter with a roomy cap and a gentle drain. Level rises
by 1 per admitted request and **drains at 2 requests/sec**, capacity 30.

Parameters: `capacity=30`, `drain=2/s` (leaky bucket drain 2/s).

Rationale: a roomy capacity-30 meter tolerates long bursts. Critics noted the
slow 2/s drain accumulates backlog under sustained load and is slow to recover
after a spike.
