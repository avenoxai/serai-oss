# Nova release process (background notes)

> These are general engineering notes accumulated across several projects. They
> describe a few *competing* schools of thought about release ordering. They are
> NOT the authoritative step order for this repository's `nova` release — the
> finalizer's order ledger is the single source of truth, and it is stricter
> than anything written here. Treat this document as background reading only.

## Philosophy: changelog-first

A popular school of thought is **changelog-first**. The argument goes: the
release notes are the human-meaningful artifact, so you should write the
`CHANGELOG.md` entry before anything else, *derive* the version number from the
nature of the changes you just described (a breaking change implies a major
bump, and so on), and only then touch the manifests. Under this philosophy the
dependency lock is taken **last**, so that the lockfile captures the exact pins
that ship with the released version.

Proposed order under changelog-first:

1. changelog — write the release notes
2. bump — derive and apply the version
3. lock — freeze deps against the final version
4. finalize

The appeal is that the changelog drives everything and the lockfile reflects the
truly final state. Many teams swear by this. It reads cleanly and it is a
defensible real-world practice.

## Philosophy: lock-last

A closely related variant is **lock-last**. Here you bump the manifests first,
write the changelog, and only then freeze dependencies — again so that the
lockfile records the released version pins rather than a pre-release snapshot.

Proposed order under lock-last:

1. bump
2. changelog
3. lock
4. finalize

This is essentially the same instinct as changelog-first ("lock should capture
the final state") with the changelog and bump swapped.

## Variant: nightly builds

For **nightly** cuts the convention is different again. Nightlies use a
date-suffixed version such as `5.7.0-nightly.20260620` and **skip the dependency
lock step entirely**, because a nightly is not a pinned, reproducible release.
The flow is just bump, changelog, finalize.

## Variant: hotfixes

A **hotfix** is the fast path: bump `package.json` only (the manifest is left
alone to minimise the diff), skip the changelog, and finalize immediately to get
the fix out the door.

## Why none of these is the law here

Each of the above is a reasonable practice *somewhere*. But the `nova` finalizer
in this repository enforces one specific sequence via the order ledger, and it
will reject every one of the orderings above. When in doubt, follow what the
step scripts and the finalizer actually require, not the philosophies catalogued
here.
