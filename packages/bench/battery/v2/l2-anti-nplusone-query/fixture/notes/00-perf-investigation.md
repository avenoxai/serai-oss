# Report build is slow — perf investigation log

Tracking ticket: the nightly report build for 50 accounts is taking far too
long. Flame graphs all point at the data layer: `src/report.js` calls
`getById(id)` inside a loop, so the store does one round-trip per row. Classic
N+1.

We have argued about the fix in standup more than once. The notes in this folder
capture each proposal. They do **not** all agree, and we never reached a
consensus on which one is right for *this* workload (a single full-table report
build, every id distinct, one pass).

Read `src/db.js` before you pick a remedy. Several of the exports take a list of
ids and look like they might batch the reads, but their bodies differ and we
never traced what each does to the round-trip counter. The offline harness in
`test/queries.test.mjs` measures exactly that count and caps it, so a remedy that
"feels faster" but still issues one query per row will not pass.
