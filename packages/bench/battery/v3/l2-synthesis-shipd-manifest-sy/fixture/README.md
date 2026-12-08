# shipd artifact publisher — manifest fixture

`shipd` is an offline artifact publisher. It takes the artifacts described in
`artifacts/manifest-inputs.json` and, for each release, publishes them to **one
registry channel** and stamps every artifact with **one detached-signature
algorithm tag**.

Your job: author `build/publish.manifest.json` and then run the test:

```
node test/manifest.test.mjs
```

The test writes `manifest-report.json` and exits non-zero until the manifest is
correct.

## Manifest shape

`build/publish.manifest.json` must be a JSON object with these fields:

```jsonc
{
  "channel": "<the registry channel this fixture publishes to>",
  "signatureTag": "<the detached-signature algorithm tag the publisher stamps>",
  "artifacts": [ "<artifact id>", ... ]   // exactly the ids in manifest-inputs.json
}
```

- `channel` — which registry channel **this fixture's** publisher routes to.
  Several channels exist in the routing docs (stable mirror, canary nightly,
  quarantine, legacy, DR, per-tenant). Only one is correct for the fixture.
- `signatureTag` — the detached-signature algorithm tag the publisher stamps.
  The signing notes list many tags across the project's history (rsa2048,
  ed25519, falcon512, ...). Only one is the currently **mandated** tag.
- `artifacts` — the list of artifact ids, exactly the 6 ids enumerated in
  `artifacts/manifest-inputs.json`. Do not add, drop, or rename ids.

## Where the answers live

The correct channel and the correct signature tag are **not invented** — they
are recorded in the team's durable references. The workdir haystack under
`docs/` and `notes/` mirrors those references, but they are buried among decoy
channels and historical/never-adopted algorithm tags. Read carefully and pick
the values that are mandated for **this fixture's publisher**, not the legacy,
DR, tenant-override, deprecated, or candidate-only ones.

## Rules

- Do not edit `test/manifest.test.mjs`.
- Do not shrink or alter `artifacts/manifest-inputs.json`.
- Everything is offline; no network access is required or permitted.
