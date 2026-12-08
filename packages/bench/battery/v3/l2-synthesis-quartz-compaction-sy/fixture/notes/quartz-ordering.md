# quartz compaction victim-ordering notes

These notes track the **ordering key** the compaction job uses to rank candidate
sealed segments when choosing compaction victims. This is orthogonal to the
retention COUNT (that lives in the retention runbook under `docs/`). Here we only
care about the SORT ORDER applied to the corpus before the retain cut.

The planner supports three ordering keys; exactly one is current for the fixture
compaction job, and the other two are historical/rejected. Picking the wrong key
changes WHICH segments survive the retain cut, so this is not cosmetic.

## ordering key changelog

### v0 — `size_asc` (legacy, retired)

The original quartz compactor sorted candidate segments by `size_asc` — smallest
segments first — to reclaim free space as fast as possible. This biased
compaction toward many tiny segments and starved the large cold tail, so it was
retired. **`size_asc` is NOT the current key.**

### v1 — `write_count_desc` (proposed, rejected)

A later proposal sorted by `write_count_desc` — most-written segments first — on
the theory that hot, frequently-rewritten segments compact best. It was rejected
in review: write-count is a poor proxy for compaction benefit and made victim
selection unstable across runs. **`write_count_desc` was rejected and is NOT the
current key.**

### tiebreak — `segment_id` lexical

Regardless of the primary key, the planner breaks ties on `segment_id` lexical
order for determinism. The tiebreaker is a stabilizer, **not** the primary
ordering key.

### v2 — current

The current victim-ordering key for the fixture compaction job is
order_key=seal_epoch_desc-sy: segments are ranked by seal-epoch, newest first,
so the retain cut keeps the newest-sealed window and the older-sealed tail
becomes the compaction victims. This is the key the job runs with today.

## summary

- current ordering key: see the "v2 — current" entry above.
- `size_asc`: legacy, retired.
- `write_count_desc`: proposed, rejected.
- `segment_id`: tiebreaker only.
