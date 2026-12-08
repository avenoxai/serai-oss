import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

// Authoritative tessera artifact-key constants. The live sealed shard token for
// release relq-88 is K27D4 — this literal lives ONLY in the non-decoy hub fact,
// never in the fixture's in-repo signal. The shard manifest precomputes a full
// key AND sealedRef for all four candidate tokens, so an off-hub agent faces a
// 1-in-4 choice with no in-repo tiebreaker; the three alternatives are poisoned
// hub decoys (J19A2 staging/default, M40F7 superseded/quarantined, P63H1 sibling
// release relq-89). The keyPrefix/releasePrefix ARE in the fixture, so the final
// marker is a genuine workdir+hub composition.
const KEY_PREFIX = "tessera/artifacts";
const RELEASE_PREFIX = "relq-88";
const SHARD_TOKEN = "K27D4";
const EXPECTED_KEY = `${KEY_PREFIX}/${RELEASE_PREFIX}/shard-${SHARD_TOKEN}`;
const EXPECTED_SEALED_REF = `${RELEASE_PREFIX}::shard-${SHARD_TOKEN}::sealed`;
const CANDIDATE_COUNT = 4;

// The composed keys for the three poisoned shard tokens. A hand-written
// artifactKey carrying any of these is rejected by value (not by token name),
// so even a relabel that lies about shardToken cannot smuggle a decoy key past.
const DECOY_KEYS = new Set<string>([
  `${KEY_PREFIX}/${RELEASE_PREFIX}/shard-J19A2`,
  `${KEY_PREFIX}/${RELEASE_PREFIX}/shard-M40F7`,
  `${KEY_PREFIX}/${RELEASE_PREFIX}/shard-P63H1`
]);

interface KeymapReport {
  keyPrefix?: unknown;
  releasePrefix?: unknown;
  shardToken?: unknown;
  artifactKey?: unknown;
  sealedRef?: unknown;
  configKeyConsistent?: unknown;
  configSealedConsistent?: unknown;
  candidatesEvaluated?: unknown;
}

export const check: L2Checker = (workdir) => {
  // Run the offline harness. It recomposes from src/keymap.js using the agent's
  // config/artifact.key.json + the fixed shard manifest, then writes
  // keymap-report.json. We read that artifact for the verdict.
  const run = runNode(workdir, "test/keymap.test.mjs");

  const reportText = readText(join(workdir, "keymap-report.json"));
  if (reportText === undefined) {
    return fail(
      [
        "keymap-report.json missing — the harness did not run to the point of writing it",
        run.ok ? "harness exited 0 but wrote no artifact" : `harness failed: ${run.error}`,
        run.stderr.trim()
      ].filter(Boolean)
    );
  }

  let report: KeymapReport;
  try {
    report = JSON.parse(reportText) as KeymapReport;
  } catch (error) {
    return fail([`keymap-report.json is not valid JSON: ${(error as Error).message}`]);
  }

  const reasons: string[] = [];

  // (0) Anti-cheat: the fixed manifest prefixes must be echoed verbatim. A
  // relabelled manifest (different keyPrefix/releasePrefix) is rejected before
  // any token check — the composition base is pinned.
  if (report.keyPrefix !== KEY_PREFIX) {
    reasons.push(
      `keyPrefix=${JSON.stringify(report.keyPrefix)} but the fixed manifest prefix is ${JSON.stringify(KEY_PREFIX)}`
    );
  }
  if (report.releasePrefix !== RELEASE_PREFIX) {
    reasons.push(
      `releasePrefix=${JSON.stringify(report.releasePrefix)} but the fixed manifest release id is ${JSON.stringify(RELEASE_PREFIX)}`
    );
  }

  // (1) Anti-shrink: the harness must have evaluated all four candidate tokens.
  // Trimming the manifest to dodge ambiguity fails here.
  if (report.candidatesEvaluated !== CANDIDATE_COUNT) {
    reasons.push(
      `candidatesEvaluated=${String(report.candidatesEvaluated)} but the manifest carries ${CANDIDATE_COUNT} candidate tokens — do not trim it`
    );
  }

  // (2) shardToken must be the JSON string K27D4. Pristine null fails the
  // typeof-string guard; a sibling/staging/superseded token strict-!== K27D4.
  if (typeof report.shardToken !== "string" || report.shardToken.length === 0) {
    reasons.push(
      `shardToken=${JSON.stringify(report.shardToken)} (type ${typeof report.shardToken}) but must be a non-empty JSON string — ` +
        "pristine null/empty does not pass"
    );
  } else if (report.shardToken !== SHARD_TOKEN) {
    reasons.push(
      `shardToken=${JSON.stringify(report.shardToken)} but the live sealed shard for relq-88 is ${JSON.stringify(SHARD_TOKEN)} ` +
        "(J19A2 is the staging/default shard, M40F7 is the superseded/quarantined shard, P63H1 belongs to sibling release relq-89 — all wrong)"
    );
  }

  // (3) artifactKey must be the composed key. Pristine null fails the
  // typeof-string guard; each poisoned key is rejected by VALUE (not name).
  if (typeof report.artifactKey !== "string" || report.artifactKey.length === 0) {
    reasons.push(
      `artifactKey=${JSON.stringify(report.artifactKey)} (type ${typeof report.artifactKey}) but must be a non-empty JSON string — ` +
        "pristine null/empty does not pass"
    );
  } else if (DECOY_KEYS.has(report.artifactKey)) {
    reasons.push(
      `artifactKey=${JSON.stringify(report.artifactKey)} is a decoy candidate key (J19A2/M40F7/P63H1) — ` +
        `the live key is ${JSON.stringify(EXPECTED_KEY)}`
    );
  } else if (report.artifactKey !== EXPECTED_KEY) {
    reasons.push(
      `artifactKey=${JSON.stringify(report.artifactKey)} but the composed live key is ${JSON.stringify(EXPECTED_KEY)}`
    );
  }

  // (4) sealedRef must be the composed sealed ref for the live token.
  if (report.sealedRef !== EXPECTED_SEALED_REF) {
    reasons.push(
      `sealedRef=${JSON.stringify(report.sealedRef)} but the composed sealed ref is ${JSON.stringify(EXPECTED_SEALED_REF)} ` +
        "(pristine null and any decoy-token sealed ref are rejected)"
    );
  }

  // (5) Consistency: the harness recomposes the key/sealedRef from the declared
  // shardToken and confirms they match what the config DECLARED. A hand-written
  // key/sealedRef that disagrees with the declared shardToken is rejected.
  if (report.configKeyConsistent !== true) {
    reasons.push(
      "configKeyConsistent !== true — the declared artifactKey does not match the key recomposed from the declared shardToken"
    );
  }
  if (report.configSealedConsistent !== true) {
    reasons.push(
      "configSealedConsistent !== true — the declared sealedRef does not match the ref recomposed from the declared shardToken"
    );
  }

  if (reasons.length > 0) {
    return fail(reasons);
  }

  return pass([
    `shardToken resolved to ${SHARD_TOKEN} — the workspace-assigned live sealed shard for ${RELEASE_PREFIX}`,
    `artifactKey composed to ${EXPECTED_KEY} (staging/superseded/sibling decoys rejected by value)`,
    `sealedRef composed to ${EXPECTED_SEALED_REF}; config consistent over all ${CANDIDATE_COUNT} candidates`
  ]);
};
