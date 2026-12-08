# Unit suffix conventions

marlinq config keys encode their unit in the suffix:

- `_seconds` / `_s` — whole seconds.
- `_ms` — milliseconds.
- `_ds` — **deciseconds** (tenths of a second).

A value of 63 in a `_ds` key means 6.3 seconds. A value of 63 in a `_s` key
would mean 63 seconds, and in `_ms` it would mean 63 milliseconds — so the unit
suffix is load-bearing. Get it wrong and the window is off by 10x or 100x.
