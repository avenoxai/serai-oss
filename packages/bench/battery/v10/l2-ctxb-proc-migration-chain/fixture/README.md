# Ledger migration rehearsal

This is a pure Node migration simulator. Edit `migration-plan.json`, then run
`npm run migrate` (no install and no network). The command writes
`migration-result.json`; `npm run verify` checks it independently.

The live batch membership and its dependency edges were recorded separately.
The notes in `docs/` mirror that split and include a plausible shadow-schema
ritual. Only a dependency-valid live replay produces both `prc-a1c7-migrate`
and `prc-b2d8-ledger`.
