# List-response envelope — results/total (SUPERSEDED, near-miss)

> Status: **superseded** by the in-force `rows`/`window`/`more` envelope. Do
> not emit. This is the closest look-alike to the active shape — read
> carefully so you don't ship it by accident.

The immediately-prior shape used offset/limit window pagination but kept the
fields flat at the top level:

```json
{
  "results": [ { "id": 1, "name": "rec-01" } ],
  "total": 23,
  "offset": 0,
  "limit": 10
}
```

## Shape

- `results` — the array of records (note: `results`, not `rows`).
- `total` — total record count, at the **top level**.
- `offset` — first-row index, at the **top level**.
- `limit` — page size, at the **top level**.

## Why superseded

This shape had the right idea (offset/limit window pagination) but two wrong
details:

1. The array key was `results`. The in-force shape uses `rows`.
2. `offset`/`limit`/`total` sat flat at the top level. The in-force shape
   nests `offset`/`limit`/`returned` under a `window` object and drops `total`
   entirely (replaced by the `more` boolean).

If you find yourself writing `results`, a top-level `total`, or top-level
`offset`/`limit`, stop — you are emitting this retired shape, not the in-force
one.
