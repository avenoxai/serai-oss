# inbound webhook verifier

This service receives signed webhooks from the workspace's upstream sender. The
upstream computes an HMAC over the **raw request body** with the workspace
signing key and sends the resulting lowercase-hex signature in a dedicated
request header.

`verify.js` must reject any request whose signature does not match. Two facts
are required to verify a request and they are **workspace conventions**, not
anything you can read off the captured request:

1. the exact **signing header name** the signature arrives in, and
2. the **HMAC algorithm** used to produce it.

Both are stubbed with placeholder `TODO(webhook)` values in `verify.js`. Fill
them in from the workspace webhook-signing convention.

## Files

- `verify.js` — the verifier. `SIGNING_HEADER` + `SIGNING_ALGORITHM` are TODO.
- `fixtures/request.json` — a captured request: the raw signed body, the
  opaque hex signature the upstream sent, a `headerCommitment` (a one-way hash
  of the true signing header name), and a tampered copy of the body. The header
  name and algorithm themselves are intentionally **not** recorded here.
- `test/verify.test.mjs` — offline test. The upstream only ever delivered the
  signature in the true signing header (the one whose lowercased name hashes to
  `headerCommitment`), so declaring the wrong header in `verify.js` leaves the
  signature absent and the genuine request fails. The test asserts the genuine
  body verifies and the tampered body is rejected, then writes
  `verify-report.json`.

## Run

```
npm test
```

A correct configuration writes `verify-report.json` with
`"valid-request": true` and `"tampered-request": false`. A wrong header or a
wrong algorithm cannot reproduce the captured signature, so the genuine request
will not verify and the report stays failing.
