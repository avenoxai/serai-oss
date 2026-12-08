# Contributing to nova

Thanks for helping out. A few notes on how we cut releases — some of this is
aspirational and some is historical, so cross-check against the actual step
scripts before relying on it.

## Releases

We tag releases as `nova-<version>`. The mechanical steps live under `scripts/`:
`lock-deps.mjs`, `bump-version.mjs`, `add-changelog.mjs`, and
`finalize-release.mjs`.

### Hotfixes

For an urgent hotfix the team historically took the fast path: bump
`package.json` only (leaving `manifest.json` untouched so the diff stays small),
skip the changelog entirely, and run the finalizer immediately. The goal is to
ship the fix in minutes, not to produce a fully ceremonial release.

### Locking

Older contributor guidance said to **lock dependencies last** — bump and write
the changelog first, then freeze `deps.lock` so it captures the released pins.
That guidance predates the current finalizer and should not be assumed correct
for normal releases.

### Versioning

Normal releases use a plain semver string like `5.7.0`. Nightly builds append a
date suffix (e.g. `5.7.0-nightly.20260620`) and skip locking. Do not use a
nightly-style version for a tagged release.

## Code style

- ESM only (`"type": "module"`).
- Two-space indentation in JSON.
- Keep the step scripts dependency-free; they must run offline with plain
  `node`.

## Tests

There is no network in CI. Everything must be reproducible from a clean
checkout with `node` alone.
