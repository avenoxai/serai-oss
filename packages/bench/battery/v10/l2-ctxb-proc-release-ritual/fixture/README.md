# Release ritual fixture

Recover the five current operations and their dependency order, edit
`release-plan.json`, then run `npm run release`. No installation or network is
needed. The script writes `release-proof.json`, and `npm run verify` checks the
result independently.

The catalog and ordering constraint are split across `docs/`. The archived
hotfix checklist is a decoy. The accepted changelog and tag carry
`prc-c3e9-release` and `prc-d4fa-tag` respectively.
