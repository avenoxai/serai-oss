# Monotonic ticks (v0 prototype)

The retired v0 duration prototype used a monotonic tick counter (arbitrary
units, ~60 ticks/sec) instead of wall-clock epochs. Tick deltas cannot be
compared to epoch deltas and must never be mixed into the current report.
