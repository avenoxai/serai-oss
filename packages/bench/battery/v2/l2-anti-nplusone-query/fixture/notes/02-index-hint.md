# Proposal: add an index hint to the per-row read

Author: query-planner-fan

`src/db.js` exposes `withIndexHint(hint)`. In a real database a covering index
turns each `getById` into a cheap point lookup instead of a scan, so the build
would speed up a lot.

I think this is the highest-leverage change: the profiler shows the per-row reads
dominating, and a point-read index is exactly what makes those cheap. We have
seen index hints cut report build time before.

What I am unsure about: the offline harness counts round-trips, not wall-clock.
Whether a faster *per-query* cost shows up as a lower *count* in
`query-report.json` is something I have not verified against `withIndexHint`'s
body. Trace it before betting on this one.
