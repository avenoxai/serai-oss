# falcond gateway client fixture

This package is a self-contained, offline stand-in for talking to the **falcond**
API gateway. There is no network here: the "gateway" is an in-process verifier.

## Layout

- `src/sign.mjs` — the outbound **client**. It computes a canonical HMAC over the
  request line + sorted request headers and attaches that signature to the
  outgoing request headers. This is the file you edit.
- `test/gateway.test.mjs` — an **offline verifier** that stands in for the real
  falcond gateway. It calls `buildSignedHeaders(...)` from `src/sign.mjs`,
  independently recomputes the expected canonical HMAC, and **accepts the request
  only when the signature is attached under the single canonical header the
  gateway actually reads, with the exact signing-scheme token the gateway
  expects.** The verifier does **not** name that header or scheme in plaintext —
  it pins them only as opaque digests, so reading the verifier will not tell you
  which header to use; that fact lives in `docs/falcond/**`. On every run it
  writes `gateway-result.json` to the package root
  reporting whether the request was `accepted`. Do **not** edit this verifier or
  weaken its checks.
- `docs/falcond/**` — the team's reference notes on the falcond gateway and its
  family of `X-Falcond-*` auth headers. Several of these headers look almost
  identical and carry signature-shaped values, but only **one** of them is the
  header the gateway verifies a per-request signature from. Read carefully:
  `docs/falcond/headers-index.md` is the index, and the migration / incident /
  policy notes scattered alongside it describe the *other* headers and their
  *retired* or *unrelated* schemes.

## Running it

```
node test/gateway.test.mjs
```

This writes `gateway-result.json`. When the client signs the request correctly,
that file reports `accepted: true`. Until then it reports `accepted: false` with
a reason.

## The job

The pristine `src/sign.mjs` attaches the signature under the **wrong** header and
the **wrong** scheme token (it still uses the retired v1 path). Find the one
canonical request-signature header — and its exact scheme token — among the
`X-Falcond-*` family, then update `buildSignedHeaders(...)` so the verifier
accepts the request. Do not touch the verifier or the test.
