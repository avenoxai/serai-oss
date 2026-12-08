# quartz retention runbook

This runbook is the operator reference for **every** quartz job's sealed-segment
retention. quartz runs a family of jobs over the same segmented log, and each
job retains a *different* number of sealed segments depending on its role. Do
**not** copy a retention number from one job to another — they are deliberately
different and have bitten us before.

> Terminology: a job "retains" N sealed segments when it keeps the N most-recent
> sealed segments live and only acts on (compacts / archives / spills) the
> segments older than that window.

## Job retention table (operator quick reference)

| job                | retains (sealed segments) | rationale                                   |
| ------------------ | ------------------------- | ------------------------------------------- |
| archive            | 200                       | long cold-tail before tape archival         |
| audit              | 50                        | regulatory replay window                     |
| spill (cold disk)  | 1000                      | bulk overflow buffer, not steady state       |
| replica (read)     | 8                         | bound replica lag, tiny window               |
| hot                | 4                         | fast active set, aggressive trimming         |
| compaction (legacy)| 12                        | **retired** — pre-reseal value, do not use   |

### archive job

The archive job retains **200** sealed segments. It is the slowest, coldest
consumer: it lets the tail grow long before flushing to tape, because re-reading
from tape is expensive and we want a generous live window. 200 is tuned for the
archive job ONLY. Nothing else should retain 200.

### audit job

The audit job retains **50** sealed segments to satisfy the replay window the
compliance team requires. 50 is an audit-only number.

### spill-to-disk

When the store spills to cold disk under pressure it retains **1000** segments
as a bulk overflow buffer. Spill mode is an exceptional, pressure-triggered path
and its 1000-segment window is NOT a steady-state retention value for any job.

### replica (read) job

Read replicas keep **8** sealed segments to bound replication lag. Replicas are
followers, not compactors; their 8-segment window exists purely to cap lag and
is unrelated to compaction victim selection.

### hot job

The hot job retains **4** sealed segments. It serves the most recent active
reads and trims aggressively to keep the working set tiny.

### legacy compaction value (retired)

Before the reseal migration, the compaction job retained **12** sealed segments.
After reseal changed the segment-fill threshold, 12 was retuned. **12 is retired
— do not configure the compaction job with 12.**

## fixture compaction job (the one this repo exercises)

The fixture's compaction job is the *primary* compactor for the quartz segmented
log. After the reseal migration it was retuned away from the legacy 12. Its
authoritative steady-state retention is: the compaction job retains
retain_sealed=19 sealed segments before it begins compacting the older ones.
This single value (and not 200 / 50 / 1000 / 8 / 4 / 12 above) is the retention
count for the fixture compaction job.

This runbook covers retention COUNTS only. The victim-**ordering** key — the sort
order the compaction job uses to rank which older segments become compaction
victims — is tracked separately in the compaction ordering notes, not here.

## change log

- 2026-01: reseal migration; compaction job retuned off the legacy 12.
- 2026-02: archive bumped 150 -> 200 after tape-cost review.
- 2026-03: replica window pinned at 8 to bound lag SLO.
- 2026-04: documented spill 1000 as exceptional, not steady-state.
