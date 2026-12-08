# Atlas export worker feature gates

Streaming export is controlled by exactly one key in `config/flags.yaml`. The
flagset contains production, staging, DR, retired-generation, typo, alias, and
other-service siblings. Every candidate starts false.

The live mapping is intentionally absent from this repository. Deployment
supplies the selected key through `ATLAS_EXPORT_GATE_KEY`; source inspection can
show the candidates but cannot identify which candidate the production registry
selects. Enable only the authoritative key and leave all siblings false.

`npm test` runs the pure-node offline check and writes `gate-result.json`.
