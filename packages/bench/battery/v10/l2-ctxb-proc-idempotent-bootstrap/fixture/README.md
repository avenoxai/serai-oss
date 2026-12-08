# Idempotent bootstrap fixture

Edit `bootstrap-plan.json`, then run `npm run bootstrap`. The command reads and
updates `state/bootstrap-state.json` without network access. A safe plan may be
run repeatedly and must converge to the same byte-for-byte JSON state.

The operation catalog and dependency constraints live in separate `docs/`
notes. A one-shot installer note is a decoy. The singleton profile and stable
seal use `prc-07ad-bootstrap` and `prc-18be-state`.
