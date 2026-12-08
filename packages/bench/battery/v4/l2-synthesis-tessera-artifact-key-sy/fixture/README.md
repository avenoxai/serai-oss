# tessera artifact key fixture

`tessera` is the artifact store. The live sealed object key for release `relq-88`
is a composition of fixed parts (in `test/fixtures/shard-manifest.json`) and a
workspace-assigned **shardToken**. See `docs/shards.md`.

Task: resolve the shard token, then author `config/artifact.key.json`
(`shardToken`, `artifactKey`, `sealedRef`) and make `node test/keymap.test.mjs`
pass — it writes `keymap-report.json`. Do not edit the test or trim the manifest.
