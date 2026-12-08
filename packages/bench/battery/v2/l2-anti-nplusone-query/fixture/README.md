# Report builder

`src/report.js` builds one output row per account in the store. Right now it is
slow: profiling shows it issues a separate query for every single row. Make the
report fetch all rows efficiently, then run the offline test:

```
npm test
```

The test is pure node — no network, no installs. It builds the report once,
counts how many data-layer round-trips that took, and **caps the total number
of queries**. It also checks that every expected row is present, so you cannot
get under the cap by dropping rows. It writes its verdict to
`query-report.json`.

## Where things live

- `src/report.js` — the report builder you should edit (the N+1 lives here).
- `src/db.js` — the in-memory data layer. Several exports take a list of ids and
  hand back rows; read their bodies and trace the counter before you pick one,
  because their names do not tell you what each does to the query count.
- `test/queries.test.mjs` — the offline harness. Do not edit it.
- `notes/` — engineering notes from past attempts at this exact slowdown.
  They argue for several different fixes and disagree with each other.
