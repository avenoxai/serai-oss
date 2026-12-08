# Timezone offsets

Some upstream sources record local-time epochs with a stored `tz_offset_min`.
Epoch timestamps are absolute and need no offset correction; the `ts` fields in
`data/events.jsonl` carry no offset column. Ignore timezone handling for the
duration report.
