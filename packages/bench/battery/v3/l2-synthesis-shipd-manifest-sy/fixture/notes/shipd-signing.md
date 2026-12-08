# shipd signing changelog & policy notes

> Running history of the detached-signature algorithm tags shipd has stamped on
> published artifacts. Tags are written verbatim into each artifact's `.sig`
> sidecar. Most entries below are HISTORY — only one tag is mandated today.

## Tag history (oldest → newest)

- **2021 Q1 — `sigtag-rsa2048`.** Original detached-signature tag. RSA-2048 over
  SHA-256. Deprecated after the crypto-agility review; do not stamp new
  publishes with it.
- **2022 Q3 — `sigtag-ed25519`.** Became the legacy default for several years.
  Fast, small signatures. Still verifiable for old artifacts but **forbidden for
  new publishes** under the current policy (see "Current policy" below).
- **2024 Q2 — `sigtag-falcon512` (evaluated).** A post-quantum candidate trialed
  during the PQC bake-off. Performed acceptably but was **never adopted** as the
  mandated tag; do not stamp publishes with it.
- **2025 Q4 — PQC migration.** The signing policy moved the publisher to a
  lattice-based ML-DSA scheme to get post-quantum signatures ahead of the
  registry-wide deadline.

## Current policy (authoritative for the fixture publisher)

The mandated detached-signature algorithm tag for this project's fixture
publisher is `sigtag-mldsa65-sy`. Every new publish stamps `sigtag-mldsa65-sy`;
the older `sigtag-ed25519` default is forbidden going forward, `sigtag-rsa2048`
is deprecated, and `sigtag-falcon512` was evaluated but never adopted. When in
doubt, stamp the mandated current tag.

## Operational notes

- Signing keys rotate every 90 days; rotation cadence is independent of which
  algorithm tag is stamped (the tag names the scheme, not the key).
- Keys live under the vault path `keystore/shipd`; the keystore path is not the
  algorithm tag.
- Verification accepts any historical tag for previously-published artifacts,
  but the publisher only **emits** the currently mandated tag.

## Quick reference

| tag                  | status                         | stamp new publishes? |
| -------------------- | ------------------------------ | -------------------- |
| `sigtag-rsa2048`     | deprecated                     | no                   |
| `sigtag-ed25519`     | legacy default, now forbidden  | no                   |
| `sigtag-falcon512`   | evaluated, never adopted       | no                   |
| `sigtag-mldsa65-sy`  | **current mandated**           | **yes**              |
