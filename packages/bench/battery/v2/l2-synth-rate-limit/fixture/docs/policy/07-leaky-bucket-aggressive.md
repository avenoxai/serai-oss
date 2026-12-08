# Draft: leaky bucket aggressive

Draft id: ratelimit-policy-gg78

Algorithm: leaky bucket meter with a tight cap. Level rises by 1 per admitted
request and **drains at 5 requests/sec**, capacity 10. Deny if admitting would
exceed the capacity.

Parameters: `capacity=10`, `drain=5/s` (leaky bucket drain 5/s).

Rationale: a 5/s drain matches the intended steady rate while the tight cap
bounds the burst. Critics noted the capacity-10 meter can reject normal short
bursts the product team considered acceptable.
