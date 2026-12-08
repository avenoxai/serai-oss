# Draft: fixed window 10s buckets

Draft id: ratelimit-policy-cc34

Algorithm: fixed window counter. Time is sliced into aligned **10-second
buckets**; allow at most **50 requests per 10s bucket**. The counter resets hard
at each bucket boundary.

Parameters: `window=10s`, `limit=50/10s` (fixed window 50/10s).

Rationale: cheap to implement with O(1) state per client. Critics noted the
classic double-burst problem at bucket boundaries (up to 100 requests across a
20ms straddle).
