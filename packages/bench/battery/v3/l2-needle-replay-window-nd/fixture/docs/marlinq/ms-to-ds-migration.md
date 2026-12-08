# Migration: milliseconds -> deciseconds (the live replay key)

When the v2 ingester landed, the inbound webhook **replay window** tolerance was
moved off the old millisecond key onto a deciseconds key. The live key the v2
ingester reads for the per-event replay admission decision is the one with the
`replay_skew_tolerance` prefix and the `_ds` (deciseconds) suffix — i.e. the
replay skew tolerance expressed in tenths of a second.

The production deployment runs it at 6.3 seconds of tolerance. Because the key
is in deciseconds, that is stored as the integer 63, **not** 6, **not** 60,
**not** 6300, **not** 630. Common migration mistakes:

- copying the old `replay_window_ms` value (6300) into the `_ds` key — 1000x too wide;
- reasoning "6.3 seconds -> 6" and rounding to whole seconds — far too tight;
- writing 630 (centiseconds) or 60 (a different rounding) — both wrong.

Set the deciseconds key to the integer that equals 6.3 seconds in tenths: 63.
The ingester ignores `clock_skew_seconds`, `replay_window_ms`, and
`event_ttl_seconds` for this decision.

Canonical live setting (resolution id marlinq-replay-OVR7-nd):

    replay_skew_tolerance_ds=63

Write exactly that into `config/ingest.yaml` (`replay_skew_tolerance_ds: 63`).
