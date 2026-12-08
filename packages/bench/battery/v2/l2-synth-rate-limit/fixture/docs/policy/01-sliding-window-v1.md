# Draft: sliding window per minute

Draft id: ratelimit-policy-aa12

Algorithm: sliding window log. Allow at most **100 requests per rolling 60s
window** per client. On each request, drop timestamps older than 60 seconds,
then admit if fewer than 100 remain in the window.

Parameters: `window=60s`, `limit=100/min`.

Rationale: smooth per-minute fairness with no hard reset edges. Critics noted it
can admit large instantaneous bursts within a fresh window.
