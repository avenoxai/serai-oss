# Draft: sliding window with burst pad

Draft id: ratelimit-policy-jj01

Algorithm: sliding window log over a 30s window with a burst pad: allow at most
**60 requests per rolling 30s window**, plus a one-time pad of 5 extra on a cold
client.

Parameters: `window=30s`, `limit=60/30s`, `burstPad=5` (sliding window 60/30s).

Rationale: the burst pad gives cold clients a little extra headroom. Critics
noted the pad interacts badly with retries and is hard to reason about under
load.
