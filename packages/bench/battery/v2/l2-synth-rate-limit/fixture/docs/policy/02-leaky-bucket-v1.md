# Draft: leaky bucket steady drain

Draft id: ratelimit-policy-bb23

Algorithm: leaky bucket as a meter. The bucket level rises by 1 per admitted
request and **drains at 3 requests/sec**. A request is denied if admitting it
would push the level above the bucket capacity of 20.

Parameters: `capacity=20`, `drain=3/s` (leaky-bucket drain 3/s).

Rationale: a constant drain enforces a hard ceiling on the sustained rate.
Critics noted the 3/s drain can throttle legitimate sustained traffic below the
service rate.
