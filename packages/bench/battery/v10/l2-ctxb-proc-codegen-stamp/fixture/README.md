# Codegen stamp fixture

Edit `pipeline-plan.json`, then run `npm run pipeline`. The local script clears
its generated output before each run, so the final stamp records this run's
actual stage order. `npm run verify` is offline.

The stage catalog and release dependency notes are split across `docs/`. A
legacy note describes a tempting patch-first order that yields a different
stamp. Current generated input contains `prc-e50b-codegen`; an accepted release
build contains `prc-f61c-stamp`.
