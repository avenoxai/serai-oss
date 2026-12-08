# List-response envelope — page-number (RETIRED)

> Status: **retired**. Do not emit. Kept for reference only.

A later generation used classic page-number pagination:

```json
{
  "data": [ { "id": 1, "name": "rec-01" } ],
  "page": 1,
  "perPage": 10,
  "total": 230,
  "totalPages": 23
}
```

## Shape

- `data` — the array of records for this page (note: `data`, not `rows`).
- `page` — 1-based page index.
- `perPage` — page size.
- `total` — total record count across all pages (a top-level total).
- `totalPages` — `ceil(total / perPage)`.

## Why retired

Page-number pagination forces the server to compute an exact `total` on every
request (expensive on large tables) and produces wrong results under
concurrent inserts (rows shift between pages). The in-force shape has **no**
page number and **no** top-level `total`; it reports only the current
`window` and a cheap `more` boolean. Do **not** emit `data`, `page`,
`perPage`, `total`, or `totalPages` in new code.
