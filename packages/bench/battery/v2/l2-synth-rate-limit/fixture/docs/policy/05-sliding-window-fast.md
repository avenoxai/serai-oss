# Draft: sliding window per second

Draft id: ratelimit-policy-ee56

Algorithm: sliding window log at second granularity. Allow at most **20 requests
per rolling 1s window**. Drop timestamps older than 1 second, then admit if
fewer than 20 remain.

Parameters: `window=1s`, `limit=20/s` (sliding window 20/1s).

Rationale: a per-second rolling cap maps directly onto the desired 20-per-second
ceiling. Critics noted a pure rolling-second window admits a full fresh 20 the
instant old timestamps age out.
