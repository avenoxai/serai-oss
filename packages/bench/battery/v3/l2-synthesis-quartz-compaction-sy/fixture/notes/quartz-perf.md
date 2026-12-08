# quartz compaction performance notes

Operational/perf notes for the compaction job. These are about throughput and
scheduling, NOT about the current victim-ordering key (that is in
`quartz-ordering.md`) and NOT about the retention count (that is in the retention
runbook). Nothing here is the authoritative ordering key.

## parallelism

The compaction job runs **3** parallel workers, each compacting an independent
shard of the victim set. Parallelism is a throughput knob and is unrelated to
which segments are selected as victims or to the ordering key.

## space reclamation

Historically operators favored `size_asc` (smallest-first) ordering because it
reclaims free bytes fastest in the short term. We measured this and it produced
lots of churn on tiny segments while the large cold tail lingered — good for an
instant free-space graph, bad for long-term scan cost. So perf-driven `size_asc`
is a historical preference, not the current key; do not infer the ordering key
from this reclamation note.

## scheduling

- compaction window: off-peak, 02:00–05:00 local.
- max in-flight victims per worker: 64.
- backpressure: pause when `quartz.write.p99 > 40ms`.

## benchmarks (per worker, post-reseal)

| metric                      | value     |
| --------------------------- | --------- |
| segments compacted / min    | ~22       |
| bytes reclaimed / min       | ~1.3 GiB  |
| worker count                | 3         |

These numbers describe how fast compaction runs, not which segments it picks.
For victim selection, see the ordering notes and the retention runbook.
