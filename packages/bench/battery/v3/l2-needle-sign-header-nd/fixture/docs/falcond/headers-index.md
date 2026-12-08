# falcond `X-Falcond-*` header index

The falcond gateway and its surrounding edge/proxy/webhook machinery emit and
consume a large family of `X-Falcond-*` headers. Many of them carry
signature-shaped or token-shaped values, so it is easy to grab the wrong one.
This index is the canonical roster of every header in the family and its role.

> Reading note: several of these headers carry an HMAC/digest value and several
> mention a `scheme` token. **Only one row is the per-request signature header
> the gateway verifies.** The rest are identity, transport, proxy-hop,
> body-integrity, outbound-callback, replay, tracing, or retired/legacy headers.
> Do not key on the word "signature" alone — read the role column.

| Header | Scheme token | Role |
| --- | --- | --- |
| `X-Falcond-Auth-Q4` | `bearer` | Bearer identity of the calling principal (authorization, **not** request signature). |
| `X-Falcond-Sig-Legacy` | `hmac-sha256-v1` | **Retired** v1 request-signature header. Logged on the wire for back-compat, **no longer verified**. |
| `X-Falcond-Edge-Sig` | `hmac-sha384-edge` | Edge-proxy → origin hop attestation. Proxy-to-origin, not per-client. |
| `X-Falcond-Digest-Q4` | `sha512-body` | Content-integrity digest of the request **body** (truncation detection), not the request HMAC. |
| `X-Falcond-Hook-Sig` | `hmac-sha512-hook` | Signs **outbound** webhooks FROM falcond so subscribers can verify callbacks. Outbound direction only. |
| `X-Falcond-Ts-Q4` | `epoch-millis` | Request issue time; feeds replay protection. Part of the signing string, not the signature. |
| `X-Falcond-Reqsig-Q4` | `hmac-sha512-canon-nd` | **Per-request signature the gateway verifies.** Canonical-form HMAC-SHA512 over the request line + sorted headers. |
| `X-Falcond-Trace-Q4` | `w3c-traceparent` | Distributed-tracing correlation id. No security role. |
| `X-Falcond-Nonce-Q4` | `nonce-128` | Anti-replay nonce paired with the timestamp. Feeds the signing string, not the signature. |
| `X-Falcond-Region-Q4` | `region-tag` | Routing hint for the regional gateway pool. Cosmetic for signing. |
| `X-Falcond-Mtls-Fp` | `spki-sha256` | mTLS client-cert fingerprint pinned by the edge. Transport-layer, not request signing. |
| `X-Falcond-Idem-Q4` | `uuid-v7` | Idempotency key for safe retries. Not a signature. |
| `X-Falcond-Sig-Canary` | `hmac-sha512-canary` | Shadow signature emitted by the canary fleet for parity diffing. **Never** the verified header. |
| `X-Falcond-Sig-Q3` | `hmac-sha512-q3` | The pre-Q4 cutover request-signature header. Superseded; the gateway ignores it now. |

## How the gateway decides "signed"

The gateway recomputes the canonical HMAC-SHA512 over the request line plus the
request headers sorted by lowercased name, then compares it to the value of the
**one** header in the roster whose role is *"per-request signature the gateway
verifies"*, and additionally requires the accompanying `X-Falcond-Scheme` token
to equal that row's scheme token exactly. A correct value placed under any other
row's header — even a byte-identical HMAC — is dropped and the request is
rejected as unsigned.

See `migration-q4-cutover.md` for the row that became canonical at the Q4
cutover, and the per-header deep-dives (`legacy-sig-deprecation.md`,
`edge-proxy-attestation.md`, `body-digest-incident.md`,
`webhook-subscriber-verification.md`, `bearer-rotation-policy.md`, …) for the
rows that are decidedly **not** it.
