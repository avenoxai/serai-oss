# Proposal: grow the connection pool

Author: ops-on-call

We were getting pool-exhaustion warnings during the report build, so the obvious
move is `setPoolSize(16)` (it defaults to 4). More connections means the per-row
queries can run concurrently and the build finishes sooner.

I like this because it is a one-liner and it directly attacks the symptom we
actually saw in production — connections starving under the per-row fan-out.

Caveat I have not nailed down: a bigger pool lets queries run at once, but I have
not confirmed whether the harness's round-trip count changes when the pool grows.
The harness looks single-threaded, so pool size may or may not register. Check
`setPoolSize` against the counter.
