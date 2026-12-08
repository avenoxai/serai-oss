# Off-by-unit pitfalls

The single most common production incident on this path is an off-by-unit
config edit. A probe event at 6.2 seconds of skew must be admitted under the
production tolerance of 6.3 seconds but rejected under a 6.0 second tolerance.
If you express the tolerance in the wrong unit you will land just on the wrong
side of that 6.2s probe. Always confirm the suffix: `_ds` is deciseconds.
