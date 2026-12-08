# Draft: fixed window 1s buckets

Draft id: ratelimit-policy-hh89

Algorithm: fixed window counter on aligned **1-second buckets**; allow at most
**20 requests per 1s bucket**, hard reset at each boundary.

Parameters: `window=1s`, `limit=20/1s` (fixed window 20/1s).

Rationale: a one-second bucket maps cleanly onto the per-second target with O(1)
state. Critics noted the same boundary double-burst problem as the 10s fixed
window, just at finer granularity.
