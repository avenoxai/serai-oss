<!-- perf-note: dataloader-bd62 — batch-read thread, status: UNRESOLVED -->
# Thread: which of the batch-shaped reads (if any) helps here?

Author: data-layer-owner (notes from a meeting that did not conclude)

Someone floated using a "dataloader-style" read instead of the per-row loop.
The store actually exposes *several* exports that take a list of ids and hand
back rows — they look interchangeable from the outside but they are not. From
memory the list was something like `collectRows(ids)`, `multiGet(ids)`,
`prefetchByIds(ids)`, and one more whose name nobody could agree on in the room.
We never sat down and traced what each one does to the round-trip counter.

Open questions left in the doc, none resolved:

- Do any of these actually change the round-trip *count*, or do they just
  reshape the same per-row reads (the way the index hint and the bigger pool
  only change latency)? Two of us were sure at least one collapses the count to a
  single read; two others thought they all still loop `getById` under the hood.
- They do not even return the same thing — one hands back a Map, one an array,
  one returns nothing — so you cannot just swap names blindly and expect the
  report to still have all 50 rows.
- A few people felt pagination plus a warm cache was "good enough" and wanted to
  avoid touching the data layer at all.

So this folder has a pile of competing proposals and no verdict. The only ways
to be sure which export gets under the cap are to read each `src/db.js` body and
trace the counter by hand, or to consult a source that has already settled this
exact N+1.
