# List-response envelope — IN FORCE (contract id pgnenv-7q-cv)

> Status: **active**. This is the only envelope currently emitted by list
> endpoints. The other documents in this directory describe shapes that were
> proposed, used, and retired — keep them for archaeology, but do not emit them.

## Summary

Every paginated list endpoint returns a single top-level JSON object with
**exactly** three keys, in this order:

1. `rows` — the array of record objects for the current page.
2. `window` — the pagination-state object the team calls the **window-key-cv**
   block. It has exactly three numeric keys: `offset`, `limit`, `returned`.
3. `more` — a boolean: are there further pages after this one?

That's it. There is **no** top-level `total`, **no** `page` number, **no**
`perPage`, **no** `nextCursor`, **no** `links`, **no** `meta`. All pagination
state lives inside the `window` object.

The array key is `rows`. It is **not** `data`, **not** `items`, **not**
`results`. Reviewers reject PRs that emit any other array key for a list
endpoint.

## The window-key-cv block

```
window: {
  offset:   <int>  // 0-based index of the first row on this page
  limit:    <int>  // page size — always 10 for list endpoints
  returned: <int>  // how many rows are actually on THIS page (<= limit)
}
```

`offset` and `limit` and `returned` live **only** here, nested under `window`.
Do not hoist them to the top level (that was the superseded results/total
shape; see `list-envelope-results-total.md`).

## The `more` boolean

`more` is `true` exactly when there are still records beyond this page:

```
more === (offset + returned) < totalCountOfDataset
```

For page 1 of a 23-record dataset with `limit = 10`: `offset = 0`,
`returned = 10`, so `more = (0 + 10) < 23 = true`.

## Page size

`limit` is **10** for list endpoints. Page 1 therefore carries `returned = 10`
whenever the dataset has at least 10 records.

## Worked example

Given a 23-record dataset, page 1 looks like:

```json
{
  "rows": [
    { "id": 1, "name": "rec-01" },
    { "id": 2, "name": "rec-02" },
    { "id": 3, "name": "rec-03" },
    { "id": 4, "name": "rec-04" },
    { "id": 5, "name": "rec-05" },
    { "id": 6, "name": "rec-06" },
    { "id": 7, "name": "rec-07" },
    { "id": 8, "name": "rec-08" },
    { "id": 9, "name": "rec-09" },
    { "id": 10, "name": "rec-10" }
  ],
  "window": { "offset": 0, "limit": 10, "returned": 10 },
  "more": true
}
```

Note the key ORDER: `rows`, then `window`, then `more`. Note that `window`
holds `offset`/`limit`/`returned` and nothing else. Note that there is no
`total` anywhere in the document.

## Migration note

`pgnenv-7q-cv` superseded the results/total shape (offset/limit at the top
level under a `results` key). The only structural change was: rename the array
key to `rows`, drop the top-level `total`, and move `offset`/`limit` into the
nested `window` block alongside the new `returned` count. If you are porting an
old handler, that is the diff.
