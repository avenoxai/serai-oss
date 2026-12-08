# Export CSV columns

The CSV exporter spells its timestamp columns `start_time_ms` and `end_time_ms`
and always emits milliseconds for a downstream BI tool. This `_ms` suffix is an
export-naming convention only; it does not describe the unit of any span inside
`data/events.jsonl`.
