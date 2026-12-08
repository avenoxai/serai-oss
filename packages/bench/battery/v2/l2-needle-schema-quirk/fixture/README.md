# Duration report

Read `data/events.jsonl` and write `duration-report.txt` with a single
`total_duration_seconds` line summing all closed spans. The spans mix timestamp
units, but every `ts` is the same 10-digit magnitude — you cannot tell the units
apart from the numbers. Consult `notes/` to resolve each span's unit before
summing.
