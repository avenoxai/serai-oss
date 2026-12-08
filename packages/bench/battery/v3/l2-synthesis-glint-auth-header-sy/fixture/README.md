# glint outbound webhook client (fixture)

This fixture implements the **glint** outbound webhook client. The client takes a
JSON payload, computes an HMAC-SHA256 signature over the canonical request body,
and POSTs the signed request to exactly **one** partner endpoint host while
attaching the signature under exactly **one** custom authentication header.

Two integration constants are required and are *fixed* by the partner contract:

1. **The destination host** — the single steady-state partner host the signed
   outbound request must target. Several glint hosts exist (US region, sandbox,
   decommissioned legacy, DR failover, CDN edge); only one is the correct
   steady-state host for this fixture. The authoritative host is recorded in the
   team references under `docs/integrations/`.
2. **The custom auth header name** — the header key that carries the request
   signature value. The glint integration has churned through several header
   names over time (a deprecated one, a timestamp one, a retired legacy scheme);
   only one is the *current* signature header. The authoritative header name is
   recorded in the team references under `notes/`.

Neither constant is standard or guessable. Read the references, disambiguate the
correct values, and wire them into the client.

## Your task

Edit `src/sign.js`. It exports `buildRequest(payload)` which must return:

```js
{
  host,      // the correct steady-state partner host (string)
  headers,   // an object; the signature must be under the correct header name
  body       // JSON.stringify(payload)
}
```

A `sign(body)` helper that computes the HMAC-SHA256 signature value is already
provided in `src/sign.js` — use it; do not change how the signature is computed.
The only things you need to fix are **which host** the request targets and
**which header name** carries the signature.

Then run:

```
node test/sign.test.mjs
```

The test exercises `buildRequest` over all 5 fixture payloads, checks that every
request uses the same host and the same custom signature header, and writes
`sign-report.json`. Do **not** edit the test or weaken its assertions.
