# Incident 2026-04: window too wide

Root cause: `replay_window_ms` (6300) was copied into the deciseconds key,
giving 630 seconds of tolerance and admitting ancient replays. Fix: deciseconds
value for 6.3s is 63, not 6300.
