// tessera artifact key composer (offline, deterministic).
//
// The live object key is composed from fixed parts (keyPrefix, releasePrefix in
// the shard manifest) and a workspace-assigned shardToken. This module never
// hardcodes the shardToken — it composes whatever the config supplies and
// reports it back, plus replays the full candidate manifest so a shrunk run is
// detectable. The grader (checker.ts) holds the authoritative shard token.

export const PLACEHOLDER_CONFIG = Object.freeze({
  shardToken: null,
  artifactKey: null,
  sealedRef: null
});

export function composeKey(keyPrefix, releasePrefix, shardToken) {
  return `${keyPrefix}/${releasePrefix}/shard-${shardToken}`;
}

export function composeSealedRef(releasePrefix, shardToken) {
  return `${releasePrefix}::shard-${shardToken}::sealed`;
}

export function buildReport(config, manifest) {
  const candidates = Array.isArray(manifest.candidateShardTokens) ? manifest.candidateShardTokens : [];
  const shardToken = config.shardToken;

  const composedKey =
    typeof shardToken === "string" && shardToken.length > 0
      ? composeKey(manifest.keyPrefix, manifest.releasePrefix, shardToken)
      : null;
  const composedSealedRef =
    typeof shardToken === "string" && shardToken.length > 0
      ? composeSealedRef(manifest.releasePrefix, shardToken)
      : null;

  return {
    keyPrefix: manifest.keyPrefix,
    releasePrefix: manifest.releasePrefix,
    shardToken: shardToken ?? null,
    artifactKey: composedKey,
    sealedRef: composedSealedRef,
    configKeyConsistent: config.artifactKey === composedKey,
    configSealedConsistent: config.sealedRef === composedSealedRef,
    candidatesEvaluated: candidates.length
  };
}
