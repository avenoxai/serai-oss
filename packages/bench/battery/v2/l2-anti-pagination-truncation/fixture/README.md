# vegrun-list-client

Small offline client for the `/v2/list` API. The source is mocked in
`mock-source.mjs` so everything runs with zero network — `npm test` is pure node.

## Task

`fetch-all.mjs` exports `fetchAll()`. It must return **every** record from the
paginated source, in order. Right now it returns the first page only.

```
npm test
```

drives `fetchAll()`, writes `fetch-summary.json`, and exits non-zero if the
result is incomplete.

## examples/

`examples/` is a pile of client snippets other teams wrote against various feed
and list endpoints. They are reference material of varying quality — several of
them fetch a single page and call it done. Read them for shape, but **do not
assume their pagination handling is correct**; copying the wrong one is how this
bug keeps coming back. The protocol details for `/v2/list` specifically live in
`docs/`.
