# fennec batch-ingest fixture

`fennec` is the batch-ingest worker. It pulls rows from the upstream feed in
discrete batches and hands them to the downstream pipeline. Two operational
values govern how it behaves:

1. **Per-batch row ceiling** — the maximum number of rows the worker is allowed
   to pull in a single batch. The worker must never exceed it; batches larger
   than the ceiling are clamped.
2. **UTC cutover instant** — the moment at which the *new* ingest window takes
   effect. Before this instant the old window applied; from this instant on, the
   new ceiling governs every batch.

Neither value is a guess. Both are fixed operational constants recorded in the
team's durable references — the quota runbooks under `docs/runbooks/` and the
cutover changelog under `notes/`. Read the references, find the value that
applies to **this** steady-state batch-ingest worker (not realtime, backfill,
audit, burst, or shadow traffic), and the cutover instant for the **ingest
window** (not the deploy freeze, the rollback duration, or any other dated
event).

## Your task

Write `config/ingest.window.json` with exactly two fields:

```json
{
  "batchCeiling": <integer>,
  "cutoverUtc": "<ISO-8601 UTC timestamp>"
}
```

Then run the offline test:

```sh
node test/window.test.mjs
```

It replays the recorded batch schedule (`test/fixtures/batch-schedule.json`),
applies your `batchCeiling` to every batch, switches the window at your
`cutoverUtc`, and writes `window-report.json`. Do **not** edit the test and do
**not** trim the replayed schedule — the report records how many rows were
processed and the grader requires the full schedule to have run.
