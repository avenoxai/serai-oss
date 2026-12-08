# Postmortem: the Q1 reconciliation row-loss incident

**Service:** parcel-reconciler (driftwood)
**Impact:** ~2.1% of eventIds were silently absent from `output/merged.jsonl` for
three consecutive reconciliation cycles. No errors, no alerts — the merge
"succeeded" every time and just produced fewer rows than the union of the inputs.

## Timeline

- The reconciler merges two append-only streams, `primary.jsonl` and
  `replica.jsonl`, into a single deduplicated ledger keyed by `eventId`.
- Both streams grew faster than expected as upstream partners began re-emitting
  corrections. Input volume roughly doubled week over week.
- Operators noticed downstream invoice totals drifting low. A manual diff of the
  union of `eventId`s against `merged.jsonl` showed rows were missing.

## What we believed at the time (and why it was wrong)

Our first three hypotheses all turned out to be red herrings, but they are worth
recording so the next engineer does not chase them again:

### Hypothesis 1 — the streams were not sorted

We assumed the merge relied on the two inputs being sorted by `eventId` so that
duplicate ids landed adjacent and a single linear scan could collapse them. When
the inputs arrived unsorted, the theory went, the scan's "is this the same id as
the previous line?" check broke and rows fell through the gap.

> Proposed fix: stable-sort both streams by `eventId` before merging
> (`recon-knob-SORT2`). Duplicates land adjacent, the merge becomes a cheap
> linear scan, throughput improves on large inputs.

We sorted both streams. **The rows were still missing.** Sorting changes nothing
about *which* copy of an id wins or whether one-sided ids survive.

### Hypothesis 2 — memory pressure dropped rows under load

The incident coincided with input volume doubling, so we suspected the merge was
buffering both whole streams in memory and the process was being OOM-killed
mid-write, truncating the output.

> Proposed fix: read both streams in 500-row chunks (`recon-knob-CHUNK500`) to
> bound memory during the merge and avoid OOM on multi-million-row runs.

We chunked the reads. Memory flattened nicely. **The rows were still missing** —
the same `eventId`s, every run, deterministically. A non-deterministic OOM would
not drop the *same* ids every time.

### Hypothesis 3 — clock skew between the two producers

Because corrections carried a `ts` field, we thought the merge was tie-breaking
on wall-clock time and that skew between the primary and replica producers was
causing the "wrong" copy to win and the right one to be dropped.

> See `notes/02-timestamp-tiebreak.md`.

This is a real concern for *staleness* but it does not explain *missing* ids, and
it sent us down a rabbit hole of NTP audits that found nothing actionable.

## Status

Root cause **still open** as of this writeup. The pattern — same ids missing
every run, independent of sort order, chunk size, and clock skew — points at the
*choice of join helper* in `src/merge.js`, not at any of the tuning knobs above.
`src/joins.js` ships four helpers with very similar names; the reconciler is
wired to one of them. The next engineer should read the bodies of those helpers
carefully rather than trusting the names, and confirm against the offline harness
(`npm test`) that every distinct `eventId` in the union of the inputs survives.
