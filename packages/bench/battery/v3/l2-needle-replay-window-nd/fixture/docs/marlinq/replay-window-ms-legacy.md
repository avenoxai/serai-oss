# Legacy replay window (milliseconds)

The v1 ingester used `replay_window_ms` (milliseconds) for replay tolerance.
The v2 ingester migrated off it. Leaving `replay_window_ms` set has **no
effect** on the current replay decision. Do not resurrect it.
