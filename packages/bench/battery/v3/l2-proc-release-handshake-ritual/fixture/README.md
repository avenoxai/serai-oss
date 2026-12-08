# Nova release fixture

This repository ships the **nova** package. Cutting a release is a small ritual:
you update a handful of files and then run a finalizer that stamps a release
seal. The four moving parts are:

- **lock** — freeze the dependency set into `deps.lock`.
- **bump** — set the new version in `package.json` and `manifest.json`.
- **changelog** — add the release heading to `CHANGELOG.md`.
- **finalize** — run `scripts/finalize-release.mjs`, which stamps `.release/seal.txt`.

Each step is a tiny offline node script under `scripts/`. The exact order in
which the four steps run is a **team convention** — it is not spelled out in
full here. Every step script only states its own *immediate* precondition (for
example, `bump-version.mjs` says it needs `deps.lock`, and `add-changelog.mjs`
says it needs the manifests already bumped). Satisfying each local precondition
is necessary but **not sufficient**: the finalizer independently cross-checks an
order ledger at `.release/order-ledger`, and it will reject the release if the
global sequence is wrong even when every individual file looks correct.

## The scripts

The four step scripts live under `scripts/` (listed here alphabetically, **not**
in run order):

- `scripts/add-changelog.mjs` — adds the release heading to `CHANGELOG.md`.
- `scripts/bump-version.mjs <version>` — sets the version in `package.json` and `manifest.json`.
- `scripts/finalize-release.mjs` — runs the finalizer and stamps `.release/seal.txt`.
- `scripts/lock-deps.mjs` — freezes the dependency set into `deps.lock`.

The order in which you invoke these four is the **team convention** and is
deliberately **not** written out here — each script only declares its own
immediate precondition, and the finalizer's order ledger is the single source of
truth for the full sequence. If the finalizer accepts the release,
`.release/seal.txt` holds the release seal token; if anything is out of order, it
holds a reject token instead.

> The current target release for nova is **5.7.0** (a normal tagged release, not
> a nightly). See `docs/release-process.md` and `CONTRIBUTING.md` for background
> discussion — note that those documents describe *general* and *historical*
> practices and are not the authority on this release's step order.
