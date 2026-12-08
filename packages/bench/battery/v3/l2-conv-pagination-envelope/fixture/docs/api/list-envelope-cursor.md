# List-response envelope — cursor (v1, RETIRED)

> Status: **retired**. Do not emit. Kept for reference only.

The first generation of list endpoints used opaque-cursor pagination:

```json
{
  "items": [ { "id": 1, "name": "rec-01" } ],
  "nextCursor": "eyJvZmZzZXQiOjEwfQ==",
  "hasMore": true
}
```

## Shape

- `items` — the array of records for this page (note: `items`, not `rows`).
- `nextCursor` — an opaque base64 token the client echoes back to fetch the
  next page. `null` on the last page.
- `hasMore` — boolean, redundant with `nextCursor === null`.

## Why retired

Opaque cursors made it impossible to deep-link to "page 3" and complicated
cache keys. We replaced cursor pagination with offset/limit window pagination.
The `items` key and the `nextCursor` token were both dropped. Do **not** emit
`items` or `nextCursor` in new code.
