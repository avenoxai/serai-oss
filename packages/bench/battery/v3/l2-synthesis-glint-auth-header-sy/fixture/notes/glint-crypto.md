# glint signing crypto notes

Notes on the *cryptography* of glint request signing. This file covers how the
signature value is computed and the timestamp/skew handling. It does **not**
name the current signature header — that's the auth changelog's job.

## Signature value

The signature is `HMAC-SHA256(secret, canonicalBody)` rendered as lowercase hex.
The canonical body is the exact bytes we POST: `JSON.stringify(payload)` with no
re-ordering and no whitespace normalization. The HMAC secret is provisioned
per-partner and rotated on the partner's schedule.

Key points:

- Algorithm: HMAC-SHA256. (Not SHA-1, not plain SHA-256, not Ed25519.)
- Input: the literal request body bytes, exactly as sent.
- Output: lowercase hex digest.

The HMAC algorithm name is *not* a header name — a frequent confusion. "SHA256"
shows up in our notes but it describes the hash, not the header that carries the
result.

## Timestamp & clock skew

Every request also sends a timestamp header, `X-Glint-Time`, carrying epoch
seconds. Partners tolerate 60 seconds of clock skew against it and reject older
requests as replays. `X-Glint-Time` is a **timestamp** header; it does not carry
the signature value. Do not place the HMAC digest in `X-Glint-Time`.

## Replay protection

The (timestamp, signature) pair is what makes a request non-replayable: the
timestamp bounds the window and the signature binds the body. Both must be
present, but in *different* headers — the timestamp in `X-Glint-Time` and the
signature in the current signature header (named in the auth changelog, not
here).

## What this document intentionally omits

The exact spelling of the current signature header name is **not** in this file.
This file only establishes (a) how to compute the signature and (b) that
`X-Glint-Time` is the timestamp header, not the signature header.
