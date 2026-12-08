# glint outbound auth — header changelog & current contract

These are the integrations team's working notes on how the glint outbound client
authenticates its signed requests. The signature *value* is an HMAC-SHA256
digest over the canonical body — that part has never changed. What HAS churned,
repeatedly, is the **name of the header that carries the signature**. Several
header names appear in old code, old runbooks, and old partner docs; only one is
the current, accepted signature header. Getting the header name wrong is the #1
cause of `401`/`403` rejections from partners.

## Header timeline (oldest → newest)

### Gen 0 — `Authorization: Glint <sig>` (RETIRED)
The original integration jammed the signature into a custom `Authorization`
scheme: `Authorization: Glint <hex>`. Partners moved off custom `Authorization`
schemes (they collided with proxies that strip/normalize `Authorization`). This
scheme is **retired** and is not the current signature header. Any code still
emitting `Authorization: Glint ...` is broken.

### Gen 1 — `X-Glint-Sig` (DEPRECATED, rejected)
The first dedicated header. Deprecated and now actively **rejected** by partners
during the cutover — a request whose signature is under `X-Glint-Sig` is bounced
with `403 deprecated-signature-header`. Do not use `X-Glint-Sig`.

### Companion — `X-Glint-Time` (timestamp, NOT the signature)
Carries the request timestamp (epoch seconds) used for the 60s clock-skew check.
`X-Glint-Time` is sent on every request but it is a **timestamp header, not the
signature header** — the signature must never be placed in `X-Glint-Time`. It is
easy to confuse because it shares the `X-Glint-` prefix.

### Gen 2 — current signature header
The current, accepted contract carries the request signature in the custom
header `X-Glint-Proof-Q8`. This is the header the steady-state outbound client
must use for the signature value. It replaced the deprecated `X-Glint-Sig` and
is the only header partners currently accept for the signature.

## Quick reference

- Signature value: HMAC-SHA256(body) → hex. (unchanged)
- Signature header (current): `X-Glint-Proof-Q8`.
- `X-Glint-Sig`: deprecated, rejected — do NOT use.
- `X-Glint-Time`: timestamp only — NOT the signature.
- `Authorization: Glint`: retired legacy scheme — do NOT use.

## Why the weird `-Q8` suffix?

The `Q8` suffix is a partner-side rotation tag (their 8th key-management
generation). It is part of the literal header name; do not drop it or
"normalize" it to `X-Glint-Proof`. The exact spelling `X-Glint-Proof-Q8` is what
the partner allowlist matches on.

## Common mistakes

1. Leaving the signature under the deprecated `X-Glint-Sig` — rejected.
2. Putting the signature in `X-Glint-Time` — that's the timestamp header.
3. Reviving `Authorization: Glint` — retired.
4. Dropping the `-Q8` rotation tag — the allowlist won't match.
