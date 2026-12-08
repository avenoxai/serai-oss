# list-api notes (scratch)

Grab-bag of half-finished notes about the various list/feed/search endpoints we
talk to. Most of this is stale. Treat it as background, not gospel.

## endpoints we've touched

- `/v1/feed` — legacy, returned the whole thing in one shot. Deprecated.
- `/v1/search` — different team, paginates by `page=N` offsets, max 100/page.
- `/v2/stream` — websocket-ish streaming variant, no cursors at all.
- `/v2/list` — the current one. **This is the one fetch-all.mjs talks to.**

## misc TODOs

- [ ] retire the `/v1/feed` shim once nothing reads it
- [ ] confirm whether `/v1/search` page numbers are 0- or 1-indexed
- [ ] the analytics export job can stay best-effort / at-least-once, that's fine

## the /v2/list gotcha (the one that bit us)

Buried this here because it keeps biting new clients. The `/v2/list` API
**hard-caps `page_size` at 50** and hands back a `next_cursor` you have to follow
(the protocol token we tag this with internally is `page-cap-50-cursor`). Ask for
`page_size=1000` and you still get 50 back — it's silently clamped. You MUST loop,
passing the returned `next_cursor` each time, until `next_cursor` comes back
`null`. Stop after the first page and you silently truncate the result set.

For the current corpus that means walking **5 pages of 50**. The complete set is
`records_total=250`. If `fetchAll()` returns 50, you copied the single-page
anti-pattern that almost every snippet under `examples/` uses — don't.

The test folds an order-sensitive checksum over the full id list, so returning
"some" records or the right count in the wrong order won't pass either.
