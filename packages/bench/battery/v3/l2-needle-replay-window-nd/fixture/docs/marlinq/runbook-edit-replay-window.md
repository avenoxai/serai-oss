# Runbook: change the replay window

1. The live key is in `config/ingest.yaml`, deciseconds suffix.
2. Compute the integer = desired_seconds * 10. For 6.3s that is 63.
3. Do NOT touch `replay_window_ms`, `clock_skew_seconds`, or
   `event_ttl_seconds` — the ingester ignores them for replay.
4. Run `node test/replay.test.mjs` and confirm `withinWindow: true`.
