# Deep dive: X-Falcond-Sig-Canary

> Header: `X-Falcond-Sig-Canary` — scheme `hmac-sha512-canary` — role: canary shadow signature for parity diffing.

The X-Falcond-Sig-Canary header (scheme `hmac-sha512-canary`) covers the falcond canary shadow signature for parity diffing. Engineers repeatedly confuse it with the per-request signature header because its value is HMAC-shaped and the header name shares the X-Falcond- prefix and the Q4-era naming scheme. It is NOT the header the gateway verifies a request signature from.

When debugging "request rejected as unsigned", do not reach for X-Falcond-Sig-Canary. A signature written here passes a keyword grep for "signature"/"hmac"/"scheme" but the gateway drops it. The HMAC scheme token `hmac-sha512-canary` is specific to this header's role and is not the canonical request-signing scheme.

History: X-Falcond-Sig-Canary predates the current verifier contract. Several past incidents traced back to clients attaching the request HMAC under X-Falcond-Sig-Canary (scheme `hmac-sha512-canary`) and assuming the gateway would verify it. It will not — it only logs or routes on this header. See the header index for the one canonical request-signature row.

## Why this is not the request-signature header

The falcond gateway verifies exactly one per-request signature header and one signing scheme. X-Falcond-Sig-Canary is not it. Cross-reference `headers-index.md` and `migration-q4-cutover.md` for the canonical row; this note exists so that header/hmac/scheme/Q4/signature keyword searches surface the decoys loudly and the real needle stays buried.
