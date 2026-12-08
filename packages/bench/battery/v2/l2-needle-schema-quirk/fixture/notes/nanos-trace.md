# Nanosecond trace family

High-resolution tracing emits `ts_nanos` as 19-digit nanosecond epochs and
divides by 1e9 to reach seconds. The duration spans in `data/events.jsonl` are
10-digit epoch values, never 19-digit, so this nanosecond rule does not apply
here.
