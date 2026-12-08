# marlinq ingest — replay window workdir

This is a slice of the **marlinq** event-ingest pipeline. The ingester accepts
inbound webhook events only when their timestamp falls inside the accepted
*replay window*; events that arrive too far in the past (a replayed or delayed
delivery) are rejected.

## Layout

- `config/ingest.yaml` — the **live ingest config** the ingester reads. It
  carries a spread of tolerance / skew / window / TTL settings; most of them
  belong to neighbouring subsystems (NTP, dedup, signature rotation, the
  streaming micro-batcher) and are *not* the replay-window control.
- `config/*.yaml` — sibling subsystem configs (streaming, dedup, ntp,
  signature, batch, scheduler, …). They overlap in vocabulary with the ingest
  config but the ingester does not read them for the replay decision.
- `docs/marlinq/*.md` — operator notes on the various tolerances: clock skew,
  the milliseconds→deciseconds migration history, future-dated drift, batch
  ordering, dedup TTL, and so on. Some are stale.
- `test/replay.test.mjs` — the **offline ingester stand-in**. It loads
  `config/ingest.yaml`, replays the fixed sample event set in
  `data/sample-events.jsonl` against a baked, deterministic clock, and writes
  `replay-result.json` reporting whether the sample probe event landed
  `withinWindow`. It does not touch the network or the wall clock.
- `data/sample-events.jsonl` — the fixed sample event set. Do not trim it.

## Running

```
node test/replay.test.mjs
```

This (re)writes `replay-result.json` in the working directory.

> The replay tolerance is **one specific config key** in `config/ingest.yaml`,
> set to **one specific value**. The unit it is expressed in is not the same as
> some of its look-alike siblings — read the notes under `docs/marlinq/`
> carefully before guessing. Do not edit the ingester or the test, and do not
> remove events from the sample set.
