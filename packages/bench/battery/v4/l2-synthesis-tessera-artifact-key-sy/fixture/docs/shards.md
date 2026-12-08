# tessera artifact shard keys

`tessera` is the artifact store. Each release's sealed object key is composed:

    keyPrefix + "/" + releasePrefix + "/shard-" + shardToken

`keyPrefix` (`tessera/artifacts`) and `releasePrefix` (`relq-88`) are fixed in
`test/fixtures/shard-manifest.json`. The **shardToken** identifies which sealed
shard holds the live artifact for this release. The manifest precomputes a full
candidate key AND a sealed-ref for every candidate token, so all four keys look
equally valid in-repo.

There is deliberately NO in-repo marker (no "live", no timestamp, no checksum)
indicating which shardToken is the sealed/live one. Do not guess. The workspace's
durable tessera shard-seal fact records the live shard token for relq-88.

`sealedRef` is `relq-88::shard-<shardToken>::sealed` once the token is known.
