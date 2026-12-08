# Signing FAQ (general)

General questions about shipd's artifact signing. This FAQ is intentionally
generic and does NOT pin the currently mandated algorithm tag — see the signing
notes for the authoritative current policy.

## Q: What is a detached signature?

A signature stored alongside the artifact in a `.sig` sidecar rather than
embedded in the artifact bytes. shipd uses detached signatures so the artifact
hash stays stable.

## Q: What algorithm did shipd historically default to?

For several years the legacy default was `sigtag-ed25519` — fast verification
and small signatures. Many older artifacts in the mirror still carry it.

## Q: How often do signing keys rotate?

Every 90 days. Rotation swaps the key material but does not, by itself, change
which algorithm scheme is stamped. The algorithm tag and the key rotation
schedule are independent concerns.

## Q: Where are signing keys stored?

Under the vault path `keystore/shipd`. Agents never receive raw key material;
they reference keys by handle.

## Q: Which tag should a new publish stamp?

That is set by the current signing policy, which is recorded in the signing
notes — not in this FAQ. Do not infer the mandated tag from the historical
default mentioned above.
