# falcond Q4 signing cutover

This is the migration note for the request-signing change that landed at the Q4
cutover. It is the one place outside the header index that names the new
canonical request-signature header explicitly.

## Summary

Before Q4, the per-request signature lived in `X-Falcond-Sig-Q3` (scheme
`hmac-sha512-q3`), and before *that* in the v1 header `X-Falcond-Sig-Legacy`
(scheme `hmac-sha256-v1`). Both are now retired: the gateway still tolerates them
on the wire for back-compat logging but **does not verify** them.

At the cutover, the verified per-request signature header became
`X-Falcond-Reqsig-Q4`, and the scheme token alongside it became
`hmac-sha512-canon-nd` — canonical-form HMAC-SHA512 computed over the request
line followed by the request headers sorted by lowercased name. The gateway
reads the request signature **only** from `X-Falcond-Reqsig-Q4` and requires
`X-Falcond-Scheme: hmac-sha512-canon-nd`.

## What did NOT change at the cutover

To pre-empt the usual confusion during incident review, the cutover did **not**
touch the sibling headers, and none of them are the request-signature header:

- `X-Falcond-Auth-Q4` is still the **bearer identity** header (scheme `bearer`).
- `X-Falcond-Edge-Sig` is still the **edge-proxy hop** attestation
  (`hmac-sha384-edge`).
- `X-Falcond-Digest-Q4` is still the **body digest** (`sha512-body`).
- `X-Falcond-Hook-Sig` is still the **outbound webhook** signature
  (`hmac-sha512-hook`).
- `X-Falcond-Ts-Q4` / `X-Falcond-Nonce-Q4` still feed **replay protection** and
  the signing string, but are not the signature.
- `X-Falcond-Sig-Canary` is still the **canary shadow** signature
  (`hmac-sha512-canary`), used only for parity diffing.

## Client migration steps

1. Stop writing the request signature to `X-Falcond-Sig-Legacy` /
   `X-Falcond-Sig-Q3`.
2. Compute the canonical HMAC-SHA512 over the request line + sorted headers.
3. Attach it under `X-Falcond-Reqsig-Q4`.
4. Send `X-Falcond-Scheme: hmac-sha512-canon-nd`.

A client that only does step 2 but writes to a legacy/sibling header is treated
as **unsigned** and rejected.
