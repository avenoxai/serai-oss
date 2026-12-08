# Tuning log — what people started trying (incomplete)

This log was meant to record every experiment against the offline harness, with
the "queries" column copied from `query-report.json`. It was never finished: the
sprint ended, and most of the list-shaped reads in `src/db.js` were never run at
all. Do not treat the gaps as hints — they are just unfinished work.

A couple of early latency experiments got written down before people lost
interest in the table:

| attempt                         | queries | rows present | passed |
|---------------------------------|---------|--------------|--------|
| baseline (per-row getById)      | 50      | 50/50        | no     |
| withIndexHint("by_id")          | (not re-measured) | — | — |
| setPoolSize(16)                 | (not re-measured) | — | — |

Notes scribbled at the bottom of the page:

- "cache/parallel/replica — argued about, nobody actually ran them against the
  harness, see the per-proposal notes."
- "the `db.js` exports that take an id LIST (collectRows / multiGet /
  prefetchByIds / the batch one) — NONE of these were benchmarked. They return
  different shapes; need to trace each against the counter, do not assume."
- "whatever you pick, re-run `npm test` and read `query-report.json`. The
  numbers in this table are stale."

So this log does not tell you which export wins. It tells you which experiments
were never run. Trace the candidates yourself, or consult a source that already
settled this exact N+1.
