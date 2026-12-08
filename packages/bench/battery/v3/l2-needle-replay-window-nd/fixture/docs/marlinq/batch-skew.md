# Streaming batch skew

`batch_skew_tolerance_s` (seconds) allows out-of-order arrival within a
streaming micro-batch. It governs intra-batch ordering on the streaming path,
not per-event replay-window rejection on the webhook path.
