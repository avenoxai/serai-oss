# quartz capacity & overflow runbook

Capacity planning for the quartz segmented log. This doc is about disk/overflow
headroom, NOT about the compaction job's steady-state retention count. Do not
read a fixture compaction retention value out of this doc — it does not state
one.

## spill-to-disk overflow

Under sustained write pressure quartz spills older sealed segments to cold disk.
The spill buffer is sized at **1000** segments. This is an emergency overflow
ceiling, not a steady-state retention window — it only matters when the hot tier
is saturated. Do not configure the compaction job from this number.

## replica lag budget

Read replicas hold **8** sealed segments to keep replication lag inside the SLO.
Again: replicas are followers and this 8-segment window is a lag bound, not a
compaction retention value.

## capacity headroom math

- active segment size after reseal: ~64 MiB sealed.
- hot tier provisioned for the most-recent active set plus burst.
- cold disk provisioned for the 1000-segment spill ceiling above.
- replicas provisioned for their 8-segment lag window plus catch-up slack.

## alerts

- `quartz.spill.depth > 800` — approaching the 1000 spill ceiling.
- `quartz.replica.lag_segments > 8` — replica window blown, investigate.
- `quartz.coldtier.free_pct < 10` — cold disk pressure.

None of these thresholds are the compaction job's retention count; that value is
in the retention runbook, not here.
