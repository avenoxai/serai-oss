# Credential rotation fixture

Edit `rotation-plan.json`, then run `npm run rotate`. The local simulator
updates `state/credentials.json` and writes `rotation-result.json`; no network
or real credentials are involved. `npm run verify` checks the transition.

The planned operation catalog and safety edges live in separate `docs/` notes.
The revoke-first note describes a break-glass path and is a decoy. The current
replacement and accepted receipt are `prc-29cf-rotate` and
`prc-3ad0-revoke`.
