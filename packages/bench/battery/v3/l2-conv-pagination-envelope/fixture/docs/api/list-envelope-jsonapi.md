# List-response envelope — JSON:API (PROPOSED, never adopted)

> Status: **never adopted**. Do not emit. This was a proposal only.

A proposal argued we should follow the JSON:API specification for list
responses:

```json
{
  "data": [ { "type": "record", "id": "1", "attributes": { "name": "rec-01" } } ],
  "meta": { "pagination": { "offset": 0, "limit": 10, "count": 10, "total": 230 } },
  "links": { "self": "/records?offset=0", "next": "/records?offset=10", "prev": null }
}
```

## Shape

- `data` — records, each wrapped in JSON:API resource objects
  (`type`/`id`/`attributes`).
- `meta.pagination` — nested pagination metadata.
- `links` — hypermedia `self`/`next`/`prev` URLs.

## Why never adopted

JSON:API's resource-object wrapping (`type`/`id`/`attributes`) and
hypermedia `links` added ceremony our clients did not use. The team chose the
flat `rows`/`window`/`more` object instead. Do **not** emit `meta` or `links`,
and do **not** wrap records in JSON:API resource objects.
